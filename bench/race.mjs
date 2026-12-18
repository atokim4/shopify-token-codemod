// Race scenarios against the real @shopify/shopify-app-react-router 4.0.6 (future.expiringOfflineAccessTokens),
// with a stub of Shopify's token endpoint (strict rotation: a refresh token works once, then 401 invalid_grant).
// Variants: the stock SDK, and the same app with sessionStorage wrapped by withRefreshLease().
// "2 instances" = two shopifyApp() objects (two keepers) sharing one session table and one lease backend,
// the way two app servers share Postgres/Redis. Prints the table and writes every cell to bench/results.json.
// Scenario shapes, seeds and timings are the ones from the shopify-token-race-measure harness.
import { createHmac } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { TokenStub } from './token-stub.mjs';
import { MemorySessionStorage } from './memory-storage.mjs';
import { prng } from './prng.mjs';

let currentStub = null;
// The SDK's web-api adapter captures the global fetch at import time, so route it before importing.
globalThis.fetch = (input, init) => currentStub.fetch(input, init);

const { shopifyApp, AppDistribution, ApiVersion, LogSeverity, Session } = await import('@shopify/shopify-app-react-router/server');
const { createTokenKeeper, MemoryLease, MemoryReauthRegistry, sdkStorageTokenStore, shopifyTokenEndpoint, withRefreshLease } =
  await import('shopify-token-lease');

const SHOP = 'race-test.myshopify.com';
const SECRET = 'stub-secret-not-real';
const SESSION_ID = `offline_${SHOP}`;
const GRID_MS = 25;
const RUNS = Number(process.env.RUNS ?? 100);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const SCENARIOS = [
  { id: 'admin2', callers: ['admin', 'admin'], arrival: 'same' },
  { id: 'admin5', callers: Array(5).fill('admin'), arrival: 'same' },
  { id: 'admin5-jitter', callers: Array(5).fill('admin'), arrival: 'jitter', latency: 'spread' },
  { id: 'cron+webhook', callers: ['admin', 'webhook'], arrival: 'same' },
  { id: 'cron+webhook-slowwrite', callers: ['admin', 'webhook'], arrival: 'same', writeMs: 150 },
  { id: 'webhook5-jitter', callers: Array(5).fill('webhook'), arrival: 'jitter', latency: 'spread' },
  { id: 'expired-admin5', callers: Array(5).fill('admin'), arrival: 'same', expiresInMs: -60_000 },
];
const VARIANTS = [
  { id: 'stock', instances: 1, lease: false },
  { id: 'stock, 2 instances', instances: 2, lease: false },
  { id: 'withRefreshLease', instances: 1, lease: true },
  { id: 'withRefreshLease, 2 instances', instances: 2, lease: true },
];
const DEFAULTS = { tokenDelayMs: 50, jitterMs: 250, readMs: 2, writeMs: 5, expiresInMs: 2 * 60 * 1000 };

function signedWebhook(n) {
  const body = JSON.stringify({ id: n, note: 'synthetic order' });
  const hmac = createHmac('sha256', SECRET).update(body, 'utf8').digest('base64');
  return new Request('https://app.example.test/webhooks', {
    method: 'POST',
    body,
    headers: {
      'Content-Type': 'application/json',
      'X-Shopify-Hmac-Sha256': hmac,
      'X-Shopify-Topic': 'orders/create',
      'X-Shopify-Shop-Domain': SHOP,
      'X-Shopify-API-Version': '2026-10',
      'X-Shopify-Webhook-Id': `wh-${n}`,
    },
  });
}

async function oneRun(sc, variant, runIndex, scIndex) {
  const cfg = { ...DEFAULTS, ...sc };
  const rand = prng(scIndex * 100003 + runIndex);
  const delayMs = cfg.latency === 'spread' ? () => cfg.tokenDelayMs + GRID_MS * Math.floor(rand() * 5) : cfg.tokenDelayMs;
  const storage = new MemorySessionStorage({ readMs: cfg.readMs, writeMs: cfg.writeMs });
  const stub = new TokenStub({ shop: SHOP, mode: 'strict', delayMs, initial: { access: 'shpat_stub_0', refresh: 'shprt_stub_0' } });
  currentStub = stub;
  storage.rows.set(SESSION_ID, new Session({
    id: SESSION_ID, shop: SHOP, state: '', isOnline: false, scope: 'read_products', accessToken: 'shpat_stub_0',
    expires: new Date(Date.now() + cfg.expiresInMs), refreshToken: 'shprt_stub_0', refreshTokenExpires: new Date(Date.now() + 90 * 86400e3),
  }).toObject());

  const sharedLease = new MemoryLease();
  const sharedReauth = new MemoryReauthRegistry();
  const keeperErrors = [];
  const apps = Array.from({ length: variant.instances }, () => {
    let sessionStorage = storage;
    if (variant.lease) {
      const keeper = createTokenKeeper({
        store: sdkStorageTokenStore(storage),
        lease: sharedLease,
        reauth: sharedReauth,
        refresh: shopifyTokenEndpoint({ apiKey: 'stub-key', apiSecretKey: SECRET }),
        pollMs: 10,
      });
      sessionStorage = withRefreshLease(storage, keeper, { onError: (e) => keeperErrors.push(String(e)) });
    }
    return shopifyApp({
      apiKey: 'stub-key', apiSecretKey: SECRET, appUrl: 'https://app.example.test', scopes: ['read_products'],
      sessionStorage, apiVersion: ApiVersion.October26, distribution: AppDistribution.AppStore,
      future: { expiringOfflineAccessTokens: true }, logger: { level: LogSeverity.Error, log: () => {} },
    });
  });

  const offsets = cfg.callers.map(() => (cfg.arrival === 'jitter' ? GRID_MS * Math.floor(rand() * (cfg.jitterMs / GRID_MS)) : 0));
  const callOne = async (kind, i) => {
    const app = apps[i % apps.length];
    if (offsets[i] > 0) await sleep(offsets[i]);
    try {
      if (kind === 'admin') {
        const { session } = await app.unauthenticated.admin(SHOP);
        stub.useAccessToken(session.accessToken);
        return session.expires.getTime() > Date.now() ? 'ok' : 'expired-token';
      }
      const ctx = await app.authenticate.webhook(signedWebhook(i));
      if (!ctx.session) return 'sessionless';
      stub.useAccessToken(ctx.session.accessToken);
      return 'ok';
    } catch (error) {
      return error instanceof Response ? `throw ${error.status}` : `throw ${error?.constructor?.name ?? 'error'}`;
    }
  };

  const outcomes = await Promise.all(cfg.callers.map(callOne));
  const stored = storage.peek(SESSION_ID);
  return {
    refreshCalls: stub.calls.length,
    invalidGrant: stub.calls.filter((c) => c.error === 'invalid_grant').length,
    outcomes: cfg.callers.map((kind, i) => `${kind}:${outcomes[i]}`),
    storedDead: !stored?.refreshToken || !stub.wouldAccept(stored.refreshToken),
    keeperErrors: keeperErrors.length,
  };
}

const count = (arr) => arr.reduce((m, k) => ((m[k] = (m[k] ?? 0) + 1), m), {});
const out = { sdk: '@shopify/shopify-app-react-router 4.0.6', runs: RUNS, results: {} };
for (const variant of VARIANTS) {
  for (const [scIndex, sc] of SCENARIOS.entries()) {
    const results = [];
    for (let run = 0; run < RUNS; run++) results.push(await oneRun(sc, variant, run, scIndex));
    const failed = results.flatMap((r) => r.outcomes).filter((o) => !o.endsWith(':ok'));
    out.results[`${variant.id} | ${sc.id}`] = {
      runsWithDuplicateRefresh: results.filter((r) => r.refreshCalls > 1).length,
      refreshCallsPerRun: count(results.map((r) => r.refreshCalls)),
      invalidGrant: results.reduce((s, r) => s + r.invalidGrant, 0),
      failedCallers: failed.length,
      totalCallers: results.length * sc.callers.length,
      failures: count(failed),
      runsWithFailedCaller: results.filter((r) => r.outcomes.some((o) => !o.endsWith(':ok'))).length,
      runsLostRefreshToken: results.filter((r) => r.storedDead).length,
      keeperErrors: results.reduce((s, r) => s + r.keeperErrors, 0),
    };
  }
}

const rows = Object.entries(out.results).map(([k, v]) => {
  const [variant, sc] = k.split(' | ');
  return `| ${variant} | ${sc} | ${v.runsWithDuplicateRefresh}/${RUNS} | ${v.invalidGrant} | ${v.failedCallers}/${v.totalCallers} | ${v.runsLostRefreshToken}/${RUNS} |`;
});
process.stdout.write(`# Race bench (${out.sdk}, ${RUNS} seeded runs per cell, ${new Date().toISOString().slice(0, 10)})

Stored offline token has 2 minutes left (inside the SDK's 5 minute refresh window), except expired-admin5 (expired 1 minute ago).
Token endpoint stub: strict rotation, 50 ms (+0-100 ms for "spread"), storage reads 2 ms / writes 5 ms.

| variant | scenario | runs with >1 refresh call | invalid_grant replies | callers that failed | runs where the stored refresh token is dead |
|---|---|---|---|---|---|
${rows.join('\n')}
`);
writeFileSync(new URL('./results.json', import.meta.url), `${JSON.stringify(out, null, 1)}\n`);
