import { RefreshRejectedError, TransientRefreshError } from "./errors.js";
import type { RefreshFn, TokenGrant } from "./types.js";

export interface TokenEndpointOptions {
  apiKey: string;
  apiSecretKey: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
  now?: () => number;
  /** Override for tests or a stub; default https://<shop>/admin/oauth/access_token */
  endpointUrl?: (shop: string) => string;
}

const SHOP_DOMAIN = /^[a-z0-9][a-z0-9-]*\.myshopify\.com$/i;

interface AccessTokenResponse {
  access_token?: unknown;
  expires_in?: unknown;
  refresh_token?: unknown;
  refresh_token_expires_in?: unknown;
  scope?: unknown;
  error?: unknown;
}

/**
 * Refresh call against Shopify's token endpoint (grant_type=refresh_token), the same request
 * @shopify/shopify-api 15 sends. Rejections (400/401 with an OAuth error) become RefreshRejectedError,
 * everything that may work on a retry becomes TransientRefreshError.
 */
export function shopifyTokenEndpoint(options: TokenEndpointOptions): RefreshFn {
  const {
    apiKey,
    apiSecretKey,
    fetch: fetchImpl = globalThis.fetch,
    timeoutMs = 10_000,
    now = Date.now,
    endpointUrl = (shop: string) => `https://${shop}/admin/oauth/access_token`,
  } = options;
  if (!apiKey || !apiSecretKey) throw new Error("apiKey and apiSecretKey are required");

  return async (shop, refreshToken) => {
    if (!SHOP_DOMAIN.test(shop)) throw new Error(`Not a myshopify.com domain: ${JSON.stringify(shop)}`);
    let response: Response;
    try {
      response = await fetchImpl(endpointUrl(shop), {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({
          client_id: apiKey,
          client_secret: apiSecretKey,
          grant_type: "refresh_token",
          refresh_token: refreshToken,
        }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (cause) {
      throw new TransientRefreshError(`Token endpoint unreachable for ${shop}`, null, { cause });
    }

    const body = (await response.json().catch(() => ({}))) as AccessTokenResponse;
    if (!response.ok) {
      const code = typeof body.error === "string" ? body.error : "";
      if ((response.status === 400 || response.status === 401) && code) {
        throw new RefreshRejectedError(code, response.status);
      }
      throw new TransientRefreshError(`Token endpoint answered ${response.status} for ${shop}`, response.status);
    }
    return parseGrant(body, now());
  };
}

function parseGrant(body: AccessTokenResponse, at: number): TokenGrant {
  const { access_token, expires_in, refresh_token, refresh_token_expires_in, scope } = body;
  if (typeof access_token !== "string" || typeof refresh_token !== "string" || typeof expires_in !== "number") {
    throw new TransientRefreshError("Token endpoint returned an incomplete grant", 200);
  }
  return {
    accessToken: access_token,
    expires: new Date(at + expires_in * 1000),
    refreshToken: refresh_token,
    refreshTokenExpires:
      typeof refresh_token_expires_in === "number" ? new Date(at + refresh_token_expires_in * 1000) : null,
    ...(typeof scope === "string" ? { scope } : {}),
  };
}
