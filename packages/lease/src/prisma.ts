import type { LeaseBackend, ReauthMark, ReauthRegistry, StoredToken, TokenGrant, TokenStore } from "./types.js";

/**
 * The slice of a Prisma model delegate we use, typed structurally so this package does not depend on
 * @prisma/client and works with any generated client (Prisma 5, 6, 7; SQLite, Postgres, MySQL).
 */
export interface PrismaSessionDelegate {
  findUnique(args: { where: { id: string } }): Promise<PrismaSessionRow | null>;
  updateMany(args: { where: Record<string, unknown>; data: Record<string, unknown> }): Promise<{ count: number }>;
}

export interface PrismaSessionRow {
  id: string;
  shop: string;
  accessToken: string;
  expires: Date | null;
  refreshToken?: string | null;
  refreshTokenExpires?: Date | null;
}

export interface PrismaSessionStoreOptions {
  /** Offline session id for a shop. Default `offline_<shop>`, what the SDK uses. */
  offlineId?: (shop: string) => string;
}

/**
 * TokenStore on the template's `Session` model (prisma.session). The swap is one `updateMany` whose
 * WHERE includes the old refresh token, so it is a compare-and-swap on every database Prisma supports:
 * the access token and the refresh token always change together, and a stale writer changes nothing.
 */
export function prismaSessionStore(session: PrismaSessionDelegate, options: PrismaSessionStoreOptions = {}): TokenStore {
  const offlineId = options.offlineId ?? ((shop: string) => `offline_${shop}`);
  return {
    async load(shop) {
      const row = await session.findUnique({ where: { id: offlineId(shop) } });
      if (!row) return null;
      return {
        id: row.id,
        shop: row.shop,
        accessToken: row.accessToken,
        expires: row.expires ?? null,
        refreshToken: row.refreshToken ?? null,
        refreshTokenExpires: row.refreshTokenExpires ?? null,
      } satisfies StoredToken;
    },
    async swap(current: StoredToken, next: TokenGrant) {
      const { count } = await session.updateMany({
        where: { id: current.id, refreshToken: current.refreshToken },
        data: {
          accessToken: next.accessToken,
          expires: next.expires,
          refreshToken: next.refreshToken,
          refreshTokenExpires: next.refreshTokenExpires,
        },
      });
      return count === 1;
    },
  };
}

/** The lease model the codemod appends to schema.prisma. */
export const PRISMA_LEASE_MODEL = `model ShopifyTokenLease {
  shop            String    @id
  holder          String?
  leaseUntil      DateTime?
  reauthReason    String?
  reauthTokenHash String?
  reauthAt        DateTime?
}`;

export interface PrismaLeaseRow {
  shop: string;
  holder: string | null;
  leaseUntil: Date | null;
  reauthReason: string | null;
  reauthTokenHash: string | null;
  reauthAt: Date | null;
}

export interface PrismaLeaseCreate {
  shop: string;
  holder?: string | null;
  leaseUntil?: Date | null;
  reauthReason?: string | null;
  reauthTokenHash?: string | null;
  reauthAt?: Date | null;
}

export interface PrismaLeaseDelegate {
  findUnique(args: { where: { shop: string } }): Promise<PrismaLeaseRow | null>;
  updateMany(args: { where: Record<string, unknown>; data: Record<string, unknown> }): Promise<{ count: number }>;
  create(args: { data: PrismaLeaseCreate }): Promise<unknown>;
  upsert(args: { where: { shop: string }; create: PrismaLeaseCreate; update: Omit<PrismaLeaseCreate, "shop"> }): Promise<unknown>;
}

export interface PrismaLeaseOptions {
  /** Clock used for lease deadlines. Default Date.now. App servers should be NTP-synced: deadlines are app time. */
  now?: () => number;
}

const isUniqueViolation = (error: unknown) =>
  typeof error === "object" && error !== null && (error as { code?: unknown }).code === "P2002";

/**
 * Lease + re-auth registry on the `ShopifyTokenLease` model (prisma.shopifyTokenLease).
 * Claim = `updateMany` where the lease is free or expired (atomic single-row UPDATE on every dialect);
 * the first claim for a shop creates the row and a concurrent creator loses on the primary key (P2002).
 * Nothing is held open while the refresh call is in flight.
 */
export function prismaLease(model: PrismaLeaseDelegate, options: PrismaLeaseOptions = {}): LeaseBackend & ReauthRegistry {
  const now = options.now ?? Date.now;
  return {
    async tryAcquire(shop, holder, ttlMs) {
      const at = now();
      const leaseUntil = new Date(at + ttlMs);
      const { count } = await model.updateMany({
        where: { shop, OR: [{ leaseUntil: null }, { leaseUntil: { lte: new Date(at) } }] },
        data: { holder, leaseUntil },
      });
      if (count === 1) return true;
      try {
        await model.create({ data: { shop, holder, leaseUntil } });
        return true;
      } catch (error) {
        if (isUniqueViolation(error)) return false;
        throw error;
      }
    },
    async release(shop, holder) {
      await model.updateMany({ where: { shop, holder }, data: { holder: null, leaseUntil: null } });
    },
    async mark(shop, mark: ReauthMark) {
      const data = { reauthReason: mark.reason, reauthTokenHash: mark.refreshTokenHash, reauthAt: mark.at };
      try {
        await model.upsert({ where: { shop }, create: { shop, ...data }, update: data });
      } catch (error) {
        // Upsert is read-then-write on some dialects: a lease row created in between wins the insert.
        if (!isUniqueViolation(error)) throw error;
        await model.updateMany({ where: { shop }, data });
      }
    },
    async get(shop) {
      const row = await model.findUnique({ where: { shop } });
      if (!row?.reauthTokenHash) return null;
      return { reason: row.reauthReason ?? "", refreshTokenHash: row.reauthTokenHash, at: row.reauthAt ?? new Date(0) };
    },
    async clear(shop) {
      await model.updateMany({ where: { shop }, data: { reauthReason: null, reauthTokenHash: null, reauthAt: null } });
    },
  };
}
