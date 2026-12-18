# shopify-token-codemod

Shopify app code that reads the offline access token straight out of the session table and calls the Admin
API with it worked fine for years, because offline tokens never expired. With expiring offline tokens (which
Shopify requires for public apps: new installs stop before the Jan 1 2027 delist, non-expiring tokens get 403
from Apr 1 2027) that token lives one hour. The SDK refreshes it on its own paths. Your
`prisma.session.findFirst(...)` in an app-proxy route, a webhook helper or a cron job does not, so it sends a
dead token on any store that hasn't opened the app in the last hour.

This repo has two parts:

- **`shopify-token-codemod`**: finds those reads in a Node Shopify app (React Router or Remix template,
  `@shopify/shopify-app-session-storage-prisma`), puts `await ensureFreshOfflineToken(shop)` in front of each
  one, generates the helper, and writes a report of everything it changed or could not change safely.
- **`shopify-token-lease`**: the runtime behind that helper. One refresh per shop at a time across every app
  instance, the access token and refresh token swapped in one guarded write, and a rejected refresh token
  remembered so the shop isn't hammered. Zero dependencies. Backends for Prisma (any dialect), Postgres
  (row lease or advisory lock) and Redis (ioredis or node-redis).

## Why the lease matters too

Shopify rotates refresh tokens: each one works once. When two requests refresh the same shop at the same
moment, one wins and the other gets `invalid_grant`. The stock SDK has no per-shop lock, so this happens
whenever a few requests for one shop land inside its 5-minute refresh window.

Measured with the real `@shopify/shopify-app-react-router` 4.0.6 and a stub token endpoint with strict
rotation, 100 seeded runs per row (`bench/race.mjs`, every cell in `bench/results.json`):

| scenario | stock SDK: runs with duplicate refresh | stock: callers that failed | with `withRefreshLease`: duplicate refresh | failed |
|---|---|---|---|---|
| 2 admin calls at once | 100/100 | 100/200 | 0/100 | 0/200 |
| 5 admin calls at once | 100/100 | 400/500 | 0/100 | 0/500 |
| 5 admin calls, jittered | 91/100 | 238/500 | 0/100 | 0/500 |
| cron + webhook | 100/100 | 100/200 | 0/100 | 0/200 |
| 5 webhooks, jittered | 91/100 | 210/500 | 0/100 | 0/500 |
| token already expired, 5 admin calls | 100/100 | 400/500 | 0/100 | 0/500 |

Same numbers with two app instances sharing storage and lease. The stored refresh token stayed valid in every
run of both variants, so with strict rotation the damage is failed requests, not a dead shop. The stub is a
model: Shopify documents rotation but not how it treats a refresh token that was used twice.

## What the codemod does to an app

End to end on the fixture app in `packages/codemod/test/fixture-app.ts` (template `shopify.server`, PrismaSessionStorage 11, Prisma 6 on SQLite,
two raw-token routes), stored token expired a minute ago, 8 concurrent calls (4 raw-read routes + 4
`unauthenticated.admin()`), 10 runs (`packages/codemod/test/e2e.test.ts`):

| | calls that failed | runs with a duplicate refresh | `invalid_grant` replies |
|---|---|---|---|
| before (flag on, raw reads untouched) | 70/80 | 10/10 | 30 |
| after `--write` | 0/80 | 0/10 | 0 |

On 18 real open-source apps from our census of Shopify app repos (11 that call the Admin API with a raw stored
token, 7 that only looked like they did):

- 10 reads in 5 apps rewritten, 9 inserted calls (one call can cover two reads in the same function). Every
  rewrite was read by hand; none adds a type or syntax error to the file it touches.
- No route or helper code touched in the 7 look-alikes (tokens from `authenticate.admin`,
  `unauthenticated.admin`, env vars or an existing refresh helper). They only get the `sessionStorage`
  wrap, which is the race fix above.
- 5 apps left for a human on purpose, each with the reason in the report: two `shopifyApp()` instances with
  different API keys sharing one session table, `PrismaSessionStorage` subclasses that override
  `storeSession()` (the keeper would skip their code), and custom storages.
- Ops scripts outside the app bundle and afterAuth copies of the token into other tables are flagged, never
  rewritten.

Those repos have no licence, so their code is not in this repo; the public tests use synthetic apps that
reproduce the same patterns.

## Use it

Not on npm yet. From a clone:

```sh
git clone https://github.com/atokim4/shopify-token-codemod
cd shopify-token-codemod
npm ci && npm run build

# dry run: report only, nothing changes
node packages/codemod/dist/cli.js ../my-shopify-app

# apply; --set-flag also turns on future.expiringOfflineAccessTokens
node packages/codemod/dist/cli.js ../my-shopify-app --write --set-flag
```

Then `npx prisma migrate dev --name shopify_token_lease` in the app (the report lists this and anything else
left to do). Run it on a clean git tree so the diff is easy to review.

What `--write` changes:

```diff
 // app/routes/apps.proxy.products.ts
 import prisma from "../db.server";
+import { ensureFreshOfflineToken } from "../shopify-token.server";
 ...
+  await ensureFreshOfflineToken(shop);
   const session = await prisma.session.findFirst({ where: { shop, isOnline: false } });
```

```diff
 // app/shopify.server.ts
+import { tokenKeeper, withRefreshLease } from "./shopify-token.server";
 ...
-  sessionStorage: new PrismaSessionStorage(prisma),
+  sessionStorage: withRefreshLease(new PrismaSessionStorage(prisma), tokenKeeper),
```

plus a generated `app/shopify-token.server.ts` (or `.js`), the runtime copied into
`app/shopify-token-lease/` (`--runtime npm` imports the package instead), the `ShopifyTokenLease` model and,
if missing, the `refreshToken` / `refreshTokenExpires` columns in `schema.prisma`.

The rules it follows:

- The app's own query stays exactly as written. The only new line in a route is the `await` before it.
- `ensureFreshOfflineToken()` never throws. If the shop has to re-install or the token endpoint is down,
  the read after it behaves the way it did before.
- It only inserts where the shop is a plain variable or property already in scope, the read is awaited, and
  the code is inside the app directory. Everything else goes in the report as a manual step.
- Running it twice changes nothing the second time.
- Wrapping `sessionStorage` sends the SDK's own paths (`authenticate.admin`, webhooks,
  `unauthenticated.admin`) through the same lease. The keeper refreshes 10 minutes before expiry, ahead of
  the SDK's 5-minute window, so the SDK finds a fresh token and does not start a second refresh.

`--fail-on-findings` exits 1 when anything is fixable or manual, for CI. `--json` writes the report as JSON.

## Runtime on its own

```ts
import { createTokenKeeper, prismaSessionStore, prismaLease, shopifyTokenEndpoint, withRefreshLease } from "shopify-token-lease";

const keeper = createTokenKeeper({
  store: prismaSessionStore(prisma.session),        // CAS on the old refresh token
  lease: prismaLease(prisma.shopifyTokenLease),     // or pgLease(pool), pgAdvisoryLease(pool), redisLease(fromIoredis(redis))
  reauth: prismaLease(prisma.shopifyTokenLease),    // remembers rejected refresh tokens
  refresh: shopifyTokenEndpoint({ apiKey, apiSecretKey }),
});

const token = await keeper.ensureFresh(shop);       // StoredToken | null, throws ShopNeedsReauthError
```

| backend | lease | where it is tested |
|---|---|---|
| `prismaLease` + `prismaSessionStore` | conditional `updateMany`, first claim by primary key | Prisma 6.19 on SQLite and Postgres 18, 2 clients x 10 callers: 1 refresh |
| `pgLease` + `pgSessionStore` | one upsert on the database clock | Postgres 18 with a non-UTC session time zone, 50 claims from 5 pools: 1 winner |
| `pgAdvisoryLease` | `pg_try_advisory_lock` on a pinned connection | Postgres 18 |
| `redisLease` | `SET NX PX` + compare-and-delete | Redis 7.4 via ioredis and node-redis, 40 claims over 4 connections: 1 winner |

`sdkStorageTokenStore` works over any SDK session storage (Mongo, DynamoDB...), with a check-then-write swap
that is safe under the lease.

## Tests

```sh
npm test            # 103 tests; Redis ones need redis-server on PATH (or REDIS_SERVER=/path)
npm run typecheck
npm run bench       # the race table above, ~11 minutes
```

The tests start a real Postgres 18 (embedded-postgres), push real Prisma schemas, type-check a transformed
app against the real SDK and Prisma types, and run the transformed app end to end.

## Limits

- Node apps on Prisma session storage get the full rewrite. Other storages get the report and the runtime,
  wiring is by hand.
- One `shopifyApp()` per session table. Apps that serve two API keys from one table need one keeper per app.
- The Prisma lease uses the app server's clock for deadlines; keep servers NTP-synced (the Postgres lease
  uses the database clock).
- Scripts outside `app/` are reported, not changed.

MIT licence.
