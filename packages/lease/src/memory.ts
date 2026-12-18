import type { LeaseBackend, ReauthMark, ReauthRegistry, StoredToken, TokenGrant, TokenStore } from "./types.js";

/** Single-process backends. Fine for tests and one-instance apps; use the Postgres/Redis ones otherwise. */
export class MemoryTokenStore implements TokenStore {
  readonly rows = new Map<string, StoredToken>();

  put(token: StoredToken): void {
    this.rows.set(token.shop, { ...token });
  }

  async load(shop: string) {
    const row = this.rows.get(shop);
    return row ? { ...row } : null;
  }

  async swap(current: StoredToken, next: TokenGrant) {
    const row = this.rows.get(current.shop);
    if (!row || row.refreshToken !== current.refreshToken) return false;
    this.rows.set(current.shop, {
      ...row,
      accessToken: next.accessToken,
      expires: next.expires,
      refreshToken: next.refreshToken,
      refreshTokenExpires: next.refreshTokenExpires,
    });
    return true;
  }
}

export class MemoryLease implements LeaseBackend {
  private readonly held = new Map<string, { holder: string; until: number }>();
  constructor(private readonly now: () => number = Date.now) {}

  async tryAcquire(shop: string, holder: string, ttlMs: number) {
    const current = this.held.get(shop);
    if (current && current.until > this.now()) return false;
    this.held.set(shop, { holder, until: this.now() + ttlMs });
    return true;
  }

  async release(shop: string, holder: string) {
    if (this.held.get(shop)?.holder === holder) this.held.delete(shop);
  }
}

export class MemoryReauthRegistry implements ReauthRegistry {
  readonly marks = new Map<string, ReauthMark>();
  async mark(shop: string, mark: ReauthMark) {
    this.marks.set(shop, mark);
  }
  async get(shop: string) {
    return this.marks.get(shop) ?? null;
  }
  async clear(shop: string) {
    this.marks.delete(shop);
  }
}
