import { describe, expect, it } from "vitest";
import { shopifyTokenEndpoint } from "../src/endpoint.js";
import { RefreshRejectedError, TransientRefreshError } from "../src/errors.js";

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

function endpointWith(reply: () => Response | Promise<Response>) {
  const requests: { url: string; body: any }[] = [];
  const fetch = (async (url: string, init: RequestInit) => {
    requests.push({ url, body: JSON.parse(String(init.body)) });
    return reply();
  }) as unknown as typeof globalThis.fetch;
  const refresh = shopifyTokenEndpoint({ apiKey: "key", apiSecretKey: "secret", fetch, now: () => 1_000_000 });
  return { refresh, requests };
}

describe("shopifyTokenEndpoint", () => {
  it("sends a refresh_token grant and parses the rotated pair", async () => {
    const { refresh, requests } = endpointWith(() =>
      json(200, { access_token: "shpat_new", expires_in: 3600, refresh_token: "shprt_new", refresh_token_expires_in: 7776000, scope: "read_products" }),
    );
    const grant = await refresh("a-shop.myshopify.com", "shprt_old");
    expect(requests[0]).toEqual({
      url: "https://a-shop.myshopify.com/admin/oauth/access_token",
      body: { client_id: "key", client_secret: "secret", grant_type: "refresh_token", refresh_token: "shprt_old" },
    });
    expect(grant).toEqual({
      accessToken: "shpat_new",
      expires: new Date(1_000_000 + 3_600_000),
      refreshToken: "shprt_new",
      refreshTokenExpires: new Date(1_000_000 + 7_776_000_000),
      scope: "read_products",
    });
  });

  it("401 invalid_grant is a rejection", async () => {
    const { refresh } = endpointWith(() => json(401, { error: "invalid_grant" }));
    const error = await refresh("a-shop.myshopify.com", "x").catch((e) => e);
    expect(error).toBeInstanceOf(RefreshRejectedError);
    expect(error.code).toBe("invalid_grant");
  });

  it("401 invalid_request (what shopify-app-js treats as a dead token) is a rejection", async () => {
    const { refresh } = endpointWith(() => json(401, { error: "invalid_request" }));
    await expect(refresh("a-shop.myshopify.com", "x")).rejects.toBeInstanceOf(RefreshRejectedError);
  });

  it.each([429, 500, 503])("%i is transient", async (status) => {
    const { refresh } = endpointWith(() => json(status, { errors: "busy" }));
    await expect(refresh("a-shop.myshopify.com", "x")).rejects.toBeInstanceOf(TransientRefreshError);
  });

  it("network failure is transient", async () => {
    const { refresh } = endpointWith(() => Promise.reject(new TypeError("fetch failed")));
    await expect(refresh("a-shop.myshopify.com", "x")).rejects.toBeInstanceOf(TransientRefreshError);
  });

  it("an incomplete 200 is not stored as a grant", async () => {
    const { refresh } = endpointWith(() => json(200, { access_token: "shpat_new" }));
    await expect(refresh("a-shop.myshopify.com", "x")).rejects.toBeInstanceOf(TransientRefreshError);
  });

  it("refuses non-myshopify hosts (no token sent to arbitrary URLs)", async () => {
    const { refresh, requests } = endpointWith(() => json(200, {}));
    await expect(refresh("evil.example.com/x?", "x")).rejects.toThrow(/myshopify/);
    expect(requests).toHaveLength(0);
  });
});
