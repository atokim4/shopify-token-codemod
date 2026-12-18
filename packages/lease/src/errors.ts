/** The token endpoint refused the refresh token (invalid_grant, invalid_request...). Retrying will not help. */
export class RefreshRejectedError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(code: string, status: number) {
    super(`Shopify rejected the refresh token: ${status} ${code}`);
    this.name = "RefreshRejectedError";
    this.code = code;
    this.status = status;
  }
}

/** Network error, 429 or 5xx from the token endpoint. Safe to retry later. */
export class TransientRefreshError extends Error {
  readonly status: number | null;
  constructor(message: string, status: number | null, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "TransientRefreshError";
    this.status = status;
  }
}

/** The shop has no usable refresh token. The merchant has to open the app (token exchange) or reinstall. */
export class ShopNeedsReauthError extends Error {
  readonly shop: string;
  readonly reason: string;
  constructor(shop: string, reason: string) {
    super(`${shop} needs re-authentication: ${reason}`);
    this.name = "ShopNeedsReauthError";
    this.shop = shop;
    this.reason = reason;
  }
}

/** Another worker held the lease for longer than we were willing to wait and our token is not usable. */
export class LeaseWaitTimeoutError extends Error {
  readonly shop: string;
  constructor(shop: string, waitedMs: number) {
    super(`Gave up after ${waitedMs} ms waiting for the token refresh of ${shop}`);
    this.name = "LeaseWaitTimeoutError";
    this.shop = shop;
  }
}
