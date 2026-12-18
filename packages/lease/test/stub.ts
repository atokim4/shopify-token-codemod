import { RefreshRejectedError } from "../src/errors.js";
import type { RefreshFn, StoredToken } from "../src/types.js";

/**
 * Strict rotation model of Shopify's token endpoint: every refresh token works once; a second use of
 * the same token gets 401 invalid_grant (what shopify-app-js#3540 and community t/40675 show).
 */
export class StrictTokenEndpoint {
  calls = 0;
  rejected = 0;
  private seq = 0;
  private readonly live = new Set<string>();
  constructor(
    private readonly delayMs = 20,
    private readonly now: () => number = Date.now,
  ) {}

  issue(shop: string, expiresInMs: number): StoredToken {
    this.seq += 1;
    const refreshToken = `shprt_${this.seq}`;
    this.live.add(refreshToken);
    return {
      id: `offline_${shop}`,
      shop,
      accessToken: `shpat_${this.seq}`,
      expires: new Date(this.now() + expiresInMs),
      refreshToken,
      refreshTokenExpires: new Date(this.now() + 90 * 86_400_000),
    };
  }

  /** Simulates an unleased writer (or re-install) rotating the pair behind our back. */
  revoke(refreshToken: string) {
    this.live.delete(refreshToken);
  }

  readonly refresh: RefreshFn = async (shop, refreshToken) => {
    this.calls += 1;
    await new Promise((r) => setTimeout(r, this.delayMs));
    if (!this.live.delete(refreshToken)) {
      this.rejected += 1;
      throw new RefreshRejectedError("invalid_grant", 401);
    }
    const next = this.issue(shop, 3_600_000);
    return {
      accessToken: next.accessToken,
      expires: next.expires!,
      refreshToken: next.refreshToken!,
      refreshTokenExpires: next.refreshTokenExpires,
    };
  };
}
