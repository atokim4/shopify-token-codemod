import { ShopNeedsReauthError } from "./errors.js";
import type { TokenKeeper } from "./keeper.js";
import type { StoredToken, TokenGrant, TokenStore } from "./types.js";

/** The parts of @shopify/shopify-api's Session we touch (structural, so this package has no SDK dependency). */
export interface SdkSessionLike {
  id: string;
  shop: string;
  isOnline: boolean;
  accessToken?: string;
  expires?: Date;
  refreshToken?: string;
  refreshTokenExpires?: Date;
}

/** @shopify/shopify-app-session-storage's SessionStorage interface. */
export interface SdkSessionStorage<S extends SdkSessionLike = SdkSessionLike> {
  storeSession(session: S): Promise<boolean>;
  loadSession(id: string): Promise<S | undefined>;
  deleteSession(id: string): Promise<boolean>;
  deleteSessions(ids: string[]): Promise<boolean>;
  findSessionsByShop(shop: string): Promise<S[]>;
}

export interface WithRefreshLeaseOptions {
  offlinePrefix?: string;
  /** Called when the keeper fails for a reason other than re-auth (network, lease wait timeout). */
  onError?: (error: unknown, shop: string) => void;
}

/**
 * Wraps the app's sessionStorage so every SDK path that loads an offline session (authenticate.admin,
 * authenticate.webhook, unauthenticated.admin, flow, fulfillment service...) first lets the keeper refresh
 * it under the per-shop lease. The SDK then finds a token with more than its 5 minute window left and
 * does not start its own refresh. A shop whose refresh token was rejected loads as "no session", which is
 * what makes authenticate.admin run token exchange and gives webhooks a session-less context.
 *
 * The keeper must read and write the *unwrapped* storage or table, never this wrapper.
 */
export function withRefreshLease<T extends SdkSessionStorage<any>>(
  storage: T,
  keeper: TokenKeeper,
  options: WithRefreshLeaseOptions = {},
): T {
  const prefix = options.offlinePrefix ?? "offline_";
  const loadSession = async (id: string) => {
    if (id.startsWith(prefix)) {
      const shop = id.slice(prefix.length);
      try {
        await keeper.ensureFresh(shop);
      } catch (error) {
        if (error instanceof ShopNeedsReauthError) return undefined;
        options.onError?.(error, shop);
      }
    }
    return storage.loadSession(id);
  };
  return new Proxy(storage, {
    get(target, property, receiver) {
      if (property === "loadSession") return loadSession;
      const value = Reflect.get(target, property, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/**
 * TokenStore on top of any SDK session storage (Mongo, Redis, DynamoDB adapters...). The swap is a
 * check-then-write, not atomic: under the lease that is enough, but prefer pgSessionStore / a store
 * with a real conditional update when your database has one.
 */
export function sdkStorageTokenStore<S extends SdkSessionLike>(
  storage: SdkSessionStorage<S>,
  offlineId: (shop: string) => string = (shop) => `offline_${shop}`,
): TokenStore {
  const toStored = (session: S): StoredToken => ({
    id: session.id,
    shop: session.shop,
    accessToken: session.accessToken ?? "",
    expires: session.expires ?? null,
    refreshToken: session.refreshToken ?? null,
    refreshTokenExpires: session.refreshTokenExpires ?? null,
  });
  return {
    async load(shop) {
      const session = await storage.loadSession(offlineId(shop));
      return session ? toStored(session) : null;
    },
    async swap(current: StoredToken, next: TokenGrant) {
      const session = await storage.loadSession(current.id);
      if (!session || (session.refreshToken ?? null) !== current.refreshToken) return false;
      session.accessToken = next.accessToken;
      session.expires = next.expires;
      session.refreshToken = next.refreshToken;
      session.refreshTokenExpires = next.refreshTokenExpires ?? undefined;
      return storage.storeSession(session);
    },
  };
}
