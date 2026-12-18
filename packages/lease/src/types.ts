/** The offline token pair as it sits in storage. */
export interface StoredToken {
  /** Session id, `offline_<shop>` for SDK-made offline sessions. */
  id: string;
  shop: string;
  accessToken: string;
  /** Access token expiry. `null` means a legacy non-expiring token: nothing to refresh. */
  expires: Date | null;
  refreshToken: string | null;
  refreshTokenExpires: Date | null;
}

/** What a successful refresh returns. */
export interface TokenGrant {
  accessToken: string;
  expires: Date;
  refreshToken: string;
  refreshTokenExpires: Date | null;
  scope?: string;
}

/** Reads and atomically replaces the stored pair. */
export interface TokenStore {
  load(shop: string): Promise<StoredToken | null>;
  /**
   * Write all four token fields in one statement, but only if the stored refresh token is still
   * `current.refreshToken`. Returns false when another writer got there first.
   */
  swap(current: StoredToken, next: TokenGrant): Promise<boolean>;
}

/** A per-shop mutual exclusion with a time limit, so a crashed holder cannot block a shop forever. */
export interface LeaseBackend {
  tryAcquire(shop: string, holder: string, ttlMs: number): Promise<boolean>;
  release(shop: string, holder: string): Promise<void>;
}

export interface ReauthMark {
  reason: string;
  /** sha256 prefix of the refresh token that was rejected. A different stored token means the shop re-authed. */
  refreshTokenHash: string;
  at: Date;
}

/** Remembers shops whose refresh token was rejected, so we stop hammering the token endpoint. */
export interface ReauthRegistry {
  mark(shop: string, mark: ReauthMark): Promise<void>;
  get(shop: string): Promise<ReauthMark | null>;
  clear(shop: string): Promise<void>;
}

export type RefreshFn = (shop: string, refreshToken: string) => Promise<TokenGrant>;

export type KeeperEvent =
  | { type: "refresh_started"; shop: string }
  | { type: "refresh_succeeded"; shop: string }
  | { type: "refresh_rejected"; shop: string; code: string }
  | { type: "swap_lost"; shop: string }
  | { type: "refreshed_elsewhere"; shop: string }
  | { type: "reauth_marked"; shop: string; reason: string }
  | { type: "waited"; shop: string; ms: number };
