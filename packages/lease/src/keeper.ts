import { createHash, randomUUID } from "node:crypto";
import { LeaseWaitTimeoutError, RefreshRejectedError, ShopNeedsReauthError } from "./errors.js";
import type {
  KeeperEvent,
  LeaseBackend,
  ReauthRegistry,
  RefreshFn,
  StoredToken,
  TokenGrant,
  TokenStore,
} from "./types.js";

const MINUTE = 60_000;

export interface KeeperOptions {
  store: TokenStore;
  lease: LeaseBackend;
  refresh: RefreshFn;
  /** Where rejected refresh tokens are remembered. Without it every caller retries a dead token. */
  reauth?: ReauthRegistry;
  /**
   * Refresh once the access token has less than this left. Keep it above the SDK's own 5 minute window
   * (shopify-app-react-router WITHIN_MILLISECONDS_OF_EXPIRY) so the SDK finds a fresh token and never
   * starts a second, unleased refresh. Default 10 min.
   */
  refreshAheadMs?: number;
  /**
   * While another worker holds the lease, callers keep using the current token if it has more than this
   * left, instead of waiting. Default 5.5 min (just above the SDK window).
   */
  useCurrentAboveMs?: number;
  /** Lease length. A holder that dies frees the shop after this. Default 30 s. */
  leaseTtlMs?: number;
  /** Longest a caller waits for someone else's refresh. Default 15 s. */
  waitTimeoutMs?: number;
  /** Poll interval while waiting. Default 50 ms. */
  pollMs?: number;
  /**
   * After a rejected refresh, keep re-reading storage this long before declaring the shop dead: an
   * unleased writer (old deploy, SDK path you did not wrap) may have rotated the pair a moment earlier.
   * Re-reading once is not enough (both token replies arrive together). Default 1 s.
   */
  rejectedRecheckMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  onEvent?: (event: KeeperEvent) => void;
}

export interface TokenKeeper {
  /**
   * Returns the stored offline token for `shop`, refreshed first if it is close to expiry. At most one
   * refresh per shop runs at a time across every process that shares the lease backend.
   * Returns null when the shop has no offline session. Throws ShopNeedsReauthError when the refresh
   * token is gone or rejected.
   */
  ensureFresh(shop: string): Promise<StoredToken | null>;
}

export function hashRefreshToken(token: string): string {
  return createHash("sha256").update(token).digest("hex").slice(0, 16);
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function createTokenKeeper(options: KeeperOptions): TokenKeeper {
  const {
    store,
    lease,
    refresh,
    reauth,
    refreshAheadMs = 10 * MINUTE,
    useCurrentAboveMs = 5.5 * MINUTE,
    leaseTtlMs = 30_000,
    waitTimeoutMs = 15_000,
    pollMs = 50,
    rejectedRecheckMs = 1_000,
    now = Date.now,
    sleep = defaultSleep,
    onEvent,
  } = options;

  if (useCurrentAboveMs > refreshAheadMs) {
    throw new Error("useCurrentAboveMs must not be larger than refreshAheadMs");
  }

  const emit = (event: KeeperEvent) => onEvent?.(event);
  const remaining = (token: StoredToken) =>
    token.expires === null ? Number.POSITIVE_INFINITY : token.expires.getTime() - now();
  const needsRefresh = (token: StoredToken) => remaining(token) <= refreshAheadMs;

  async function assertNotMarked(token: StoredToken): Promise<void> {
    if (!reauth || !token.refreshToken) return;
    const mark = await reauth.get(token.shop);
    if (!mark) return;
    if (mark.refreshTokenHash === hashRefreshToken(token.refreshToken)) {
      throw new ShopNeedsReauthError(token.shop, mark.reason);
    }
    // A different refresh token is stored now: the merchant re-authed. Forget the old verdict.
    await reauth.clear(token.shop);
  }

  async function giveUp(token: StoredToken, reason: string): Promise<never> {
    if (reauth && token.refreshToken) {
      await reauth.mark(token.shop, {
        reason,
        refreshTokenHash: hashRefreshToken(token.refreshToken),
        at: new Date(now()),
      });
    }
    emit({ type: "reauth_marked", shop: token.shop, reason });
    throw new ShopNeedsReauthError(token.shop, reason);
  }

  /** Polls storage until the refresh token differs from `rejected`, or the time is up. */
  async function waitForRotation(shop: string, rejected: string, budgetMs: number) {
    const until = now() + budgetMs;
    for (;;) {
      const current = await store.load(shop);
      if (current?.refreshToken && current.refreshToken !== rejected) return current;
      if (now() >= until) return null;
      await sleep(pollMs);
    }
  }

  async function refreshUnderLease(seen: StoredToken): Promise<StoredToken> {
    // Re-read under the lease: the previous holder may have finished between our read and our claim.
    const token = (await store.load(seen.shop)) ?? seen;
    if (token.refreshToken !== seen.refreshToken || !needsRefresh(token)) {
      emit({ type: "refreshed_elsewhere", shop: token.shop });
      return token;
    }
    const refreshToken = token.refreshToken;
    if (!refreshToken) {
      if (remaining(token) > 0) return token;
      return giveUp(token, "no refresh token stored and the access token expired");
    }
    if (token.refreshTokenExpires && token.refreshTokenExpires.getTime() <= now()) {
      return giveUp(token, "refresh token expired");
    }

    emit({ type: "refresh_started", shop: token.shop });
    let grant: TokenGrant;
    try {
      grant = await refresh(token.shop, refreshToken);
    } catch (error) {
      if (!(error instanceof RefreshRejectedError)) throw error;
      emit({ type: "refresh_rejected", shop: token.shop, code: error.code });
      const rotated = await waitForRotation(token.shop, refreshToken, rejectedRecheckMs);
      if (rotated) {
        emit({ type: "refreshed_elsewhere", shop: token.shop });
        return rotated;
      }
      return giveUp(token, `refresh rejected: ${error.status} ${error.code}`);
    }

    if (await store.swap(token, grant)) {
      emit({ type: "refresh_succeeded", shop: token.shop });
      return { ...token, ...grant };
    }
    // Someone wrote another pair while we were at the endpoint (lease expired, or an unleased writer).
    // Theirs is what everybody else reads now, so use it rather than overwrite it.
    emit({ type: "swap_lost", shop: token.shop });
    return (await store.load(token.shop)) ?? { ...token, ...grant };
  }

  return {
    async ensureFresh(shop) {
      const started = now();
      let waited = false;
      for (;;) {
        const token = await store.load(shop);
        if (!token) return null;
        if (!needsRefresh(token)) {
          if (waited) emit({ type: "waited", shop, ms: now() - started });
          return token;
        }
        await assertNotMarked(token);

        const holder = randomUUID();
        if (await lease.tryAcquire(shop, holder, leaseTtlMs)) {
          try {
            return await refreshUnderLease(token);
          } finally {
            await lease.release(shop, holder);
          }
        }

        // Someone else is refreshing. Keep using the current token while it is comfortably valid.
        if (remaining(token) > useCurrentAboveMs) return token;
        if (now() - started >= waitTimeoutMs) {
          throw new LeaseWaitTimeoutError(shop, now() - started);
        }
        waited = true;
        await sleep(pollMs);
      }
    },
  };
}
