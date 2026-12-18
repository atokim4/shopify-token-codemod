// Stub of Shopify's POST https://{shop}/admin/oauth/access_token for grant_type=refresh_token.
//
// Two models of what Shopify does with a refresh token that was already exchanged:
//   strict: the old refresh token is rejected as soon as it has been exchanged once
//           (401 {"error":"invalid_grant"}), the shape reported in shopify-app-js#3540 and t/40675.
//   grace:  HYPOTHETICAL. The old refresh token keeps working until the pair it produced has been
//           used, and each successful exchange makes all earlier pairs stale. Shopify has not
//           documented this; it is here only to show what changes if replaced tokens linger.

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class TokenStub {
  constructor({ shop, mode = 'strict', delayMs = 50, initial }) {
    this.shop = shop;
    this.mode = mode;
    this.delayMs = delayMs;
    this.seq = 0;
    // every pair ever issued, in order; index 0 = the pair the store was seeded with
    this.pairs = [{ access: initial.access, refresh: initial.refresh, used: false, exchanged: false }];
    this.calls = []; // {refresh, outcome}
  }

  get current() {
    return this.pairs[this.pairs.length - 1];
  }

  /** Mark an access token as used by an Admin API call (only matters in grace mode). */
  useAccessToken(access) {
    const pair = this.pairs.find((p) => p.access === access);
    if (pair) pair.used = true;
    return Boolean(pair) && pair === this.current;
  }

  exchange(refresh) {
    const idx = this.pairs.findIndex((p) => p.refresh === refresh);
    if (idx === -1) return { status: 401, body: { error: 'invalid_grant', error_description: 'unknown refresh_token' } };
    const pair = this.pairs[idx];
    const successor = this.pairs[idx + 1];
    const replaced = pair.exchanged || Boolean(successor);
    if (replaced) {
      const reject = this.mode === 'strict' || this.pairs.slice(idx + 1).some((p) => p.used);
      if (reject) {
        return {
          status: 401,
          body: { error: 'invalid_grant', error_description: 'This request requires an active refresh_token' },
        };
      }
    }
    pair.exchanged = true;
    this.seq += 1;
    const next = { access: `shpat_stub_${this.seq}`, refresh: `shprt_stub_${this.seq}`, used: false, exchanged: false };
    this.pairs.push(next);
    return {
      status: 200,
      body: {
        access_token: next.access,
        scope: 'read_products',
        expires_in: 3600,
        refresh_token: next.refresh,
        refresh_token_expires_in: 7776000,
      },
    };
  }

  /** Would this refresh token be accepted right now? (no side effects) */
  wouldAccept(refresh) {
    const idx = this.pairs.findIndex((p) => p.refresh === refresh);
    if (idx === -1) return false;
    const replaced = this.pairs[idx].exchanged || idx < this.pairs.length - 1;
    if (!replaced) return true;
    return this.mode === 'grace' && !this.pairs.slice(idx + 1).some((p) => p.used);
  }

  /** A fetch() replacement. The decision is taken when the request arrives, the reply comes after delayMs. */
  fetch = async (input, init = {}) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    if (url.hostname !== this.shop || url.pathname !== '/admin/oauth/access_token') {
      throw new Error(`token stub: unexpected request ${url.href}`);
    }
    const body = JSON.parse(init.body ?? (await input.text()));
    if (body.grant_type !== 'refresh_token') throw new Error(`token stub: unexpected grant ${body.grant_type}`);
    const result = this.exchange(body.refresh_token);
    this.calls.push({ refresh: body.refresh_token, status: result.status, error: result.body.error });
    await sleep(typeof this.delayMs === 'function' ? this.delayMs() : this.delayMs);
    return new Response(JSON.stringify(result.body), {
      status: result.status,
      statusText: result.status === 200 ? 'OK' : 'Unauthorized',
      headers: { 'Content-Type': 'application/json' },
    });
  };
}
