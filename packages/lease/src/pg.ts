import type { LeaseBackend, ReauthMark, ReauthRegistry, StoredToken, TokenGrant, TokenStore } from "./types.js";

/** Anything with pg's `query(text, values)`: a pg Pool, a pg Client, or a thin wrapper around your driver. */
export interface Queryable {
  query(text: string, values?: unknown[]): Promise<{ rows: any[]; rowCount: number | null }>;
}

/** A pg Pool (needed only by the advisory-lock lease, which pins one connection per held lock). */
export interface ConnectablePool extends Queryable {
  connect(): Promise<Queryable & { release(destroy?: boolean | Error): void }>;
}

const ident = (name: string) => {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error(`Unsafe SQL identifier: ${name}`);
  return `"${name}"`;
};

export interface PgSessionStoreOptions {
  /** Default "Session" (the Prisma model in Shopify's app templates). */
  table?: string;
  /** Column names. Defaults match the template's Prisma schema. */
  columns?: Partial<Record<"id" | "shop" | "accessToken" | "expires" | "refreshToken" | "refreshTokenExpires", string>>;
  /**
   * How the expiry columns are typed. Prisma's DateTime is `timestamp(3)` without time zone holding UTC
   * ("utc-naive", default). Use "timestamptz" for tables you created with time zones.
   */
  timestamps?: "utc-naive" | "timestamptz";
  /** Offline session id for a shop. Default `offline_<shop>`, what the SDK uses. */
  offlineId?: (shop: string) => string;
}

/**
 * Reads and swaps the offline token straight in the session table, so the refresh token and the access
 * token always change in one UPDATE guarded by the old refresh token (no lost refresh token, no half write).
 */
export function pgSessionStore(db: Queryable, options: PgSessionStoreOptions = {}): TokenStore {
  const table = ident(options.table ?? "Session");
  const c = {
    id: ident(options.columns?.id ?? "id"),
    shop: ident(options.columns?.shop ?? "shop"),
    accessToken: ident(options.columns?.accessToken ?? "accessToken"),
    expires: ident(options.columns?.expires ?? "expires"),
    refreshToken: ident(options.columns?.refreshToken ?? "refreshToken"),
    refreshTokenExpires: ident(options.columns?.refreshTokenExpires ?? "refreshTokenExpires"),
  };
  const offlineId = options.offlineId ?? ((shop: string) => `offline_${shop}`);
  const naive = (options.timestamps ?? "utc-naive") === "utc-naive";
  // extract(epoch) reads a naive timestamp as UTC and a timestamptz as an instant: both give real epoch ms.
  const readMs = (col: string) => `(extract(epoch from ${col}) * 1000)::float8`;
  const writeTs = (param: string) =>
    naive ? `(to_timestamp(${param}::float8 / 1000) at time zone 'UTC')` : `to_timestamp(${param}::float8 / 1000)`;
  const toDate = (ms: unknown) => (ms === null || ms === undefined ? null : new Date(Number(ms)));
  const toMs = (d: Date | null) => (d ? d.getTime() : null);

  return {
    async load(shop) {
      const { rows } = await db.query(
        `select ${c.id} as id, ${c.shop} as shop, ${c.accessToken} as access_token,
                ${readMs(c.expires)} as expires_ms, ${c.refreshToken} as refresh_token,
                ${readMs(c.refreshTokenExpires)} as refresh_token_expires_ms
           from ${table} where ${c.id} = $1`,
        [offlineId(shop)],
      );
      const row = rows[0];
      if (!row) return null;
      return {
        id: row.id,
        shop: row.shop,
        accessToken: row.access_token,
        expires: toDate(row.expires_ms),
        refreshToken: row.refresh_token ?? null,
        refreshTokenExpires: toDate(row.refresh_token_expires_ms),
      } satisfies StoredToken;
    },

    async swap(current: StoredToken, next: TokenGrant) {
      const result = await db.query(
        `update ${table}
            set ${c.accessToken} = $2, ${c.expires} = ${writeTs("$3")},
                ${c.refreshToken} = $4, ${c.refreshTokenExpires} = ${writeTs("$5")}
          where ${c.id} = $1 and ${c.refreshToken} is not distinct from $6`,
        [current.id, next.accessToken, toMs(next.expires), next.refreshToken, toMs(next.refreshTokenExpires), current.refreshToken],
      );
      return result.rowCount === 1;
    },
  };
}

export interface PgLeaseOptions {
  /** Default shopify_token_lease. */
  table?: string;
}

/** DDL for the lease + re-auth table. Run it in a migration, or call ensureSchema() once at boot. */
export function pgLeaseSchemaSql(table = "shopify_token_lease"): string {
  const t = ident(table);
  return `create table if not exists ${t} (
  shop text primary key,
  holder text,
  lease_until timestamptz,
  reauth_reason text,
  reauth_token_hash text,
  reauth_at timestamptz
);`;
}

/**
 * Row lease: one conditional upsert claims the shop if nobody holds it or the holder's time ran out.
 * Uses the database clock, so app servers with skewed clocks still agree. Holds no connection or row
 * lock while the refresh call is in flight (a FOR UPDATE row lock held across a 2 s token call blocked
 * 20 of 20 jobs and starved the pool in our Postgres measurement; the lease let 19 of 20 go on).
 */
export function pgLease(db: Queryable, options: PgLeaseOptions = {}): LeaseBackend & ReauthRegistry & {
  ensureSchema(): Promise<void>;
} {
  const t = ident(options.table ?? "shopify_token_lease");
  return {
    async ensureSchema() {
      await db.query(pgLeaseSchemaSql(options.table));
    },
    async tryAcquire(shop, holder, ttlMs) {
      const { rows } = await db.query(
        `insert into ${t} (shop, holder, lease_until)
         values ($1, $2, now() + $3::float8 * interval '1 millisecond')
         on conflict (shop) do update set holder = excluded.holder, lease_until = excluded.lease_until
          where ${t}.lease_until is null or ${t}.lease_until <= now()
         returning holder`,
        [shop, holder, ttlMs],
      );
      return rows[0]?.holder === holder;
    },
    async release(shop, holder) {
      await db.query(`update ${t} set holder = null, lease_until = null where shop = $1 and holder = $2`, [shop, holder]);
    },
    async mark(shop, mark: ReauthMark) {
      await db.query(
        `insert into ${t} (shop, reauth_reason, reauth_token_hash, reauth_at) values ($1, $2, $3, $4)
         on conflict (shop) do update set reauth_reason = excluded.reauth_reason,
           reauth_token_hash = excluded.reauth_token_hash, reauth_at = excluded.reauth_at`,
        [shop, mark.reason, mark.refreshTokenHash, mark.at],
      );
    },
    async get(shop) {
      const { rows } = await db.query(
        `select reauth_reason, reauth_token_hash, reauth_at from ${t} where shop = $1 and reauth_token_hash is not null`,
        [shop],
      );
      const row = rows[0];
      return row ? { reason: row.reauth_reason, refreshTokenHash: row.reauth_token_hash, at: new Date(row.reauth_at) } : null;
    },
    async clear(shop) {
      await db.query(
        `update ${t} set reauth_reason = null, reauth_token_hash = null, reauth_at = null where shop = $1`,
        [shop],
      );
    },
  };
}

/**
 * Advisory-lock lease: pg_try_advisory_lock on a connection that stays checked out until release.
 * No table needed, and the lock dies with the connection if the process crashes; the cost is one pool
 * connection per shop being refreshed. `ttlMs` is not enforced (the connection is the lifetime).
 */
export function pgAdvisoryLease(pool: ConnectablePool, namespace = "shopify-token"): LeaseBackend {
  const held = new Map<string, Awaited<ReturnType<ConnectablePool["connect"]>>>();
  const key = (shop: string) => `${namespace}:${shop}`;
  return {
    async tryAcquire(shop, holder) {
      const client = await pool.connect();
      try {
        const { rows } = await client.query(`select pg_try_advisory_lock(hashtextextended($1, 0)) as ok`, [key(shop)]);
        if (rows[0]?.ok === true) {
          held.set(holder, client);
          return true;
        }
        client.release();
        return false;
      } catch (error) {
        client.release(error instanceof Error ? error : true);
        throw error;
      }
    },
    async release(shop, holder) {
      const client = held.get(holder);
      if (!client) return;
      held.delete(holder);
      try {
        await client.query(`select pg_advisory_unlock(hashtextextended($1, 0))`, [key(shop)]);
        client.release();
      } catch (error) {
        // Destroying the connection drops the lock too.
        client.release(error instanceof Error ? error : true);
      }
    },
  };
}
