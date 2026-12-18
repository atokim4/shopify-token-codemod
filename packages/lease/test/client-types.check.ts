// Compile-only: real generated Prisma clients and real Redis clients must fit the structural interfaces.
import { Redis } from "ioredis";
import { createClient } from "redis";
import { fromIoredis, fromNodeRedis, prismaLease, prismaSessionStore } from "../src/index.js";
import { PrismaClient as SqliteClient } from "./prisma/generated-sqlite/index.js";
import { PrismaClient as PgClient } from "./prisma/generated-postgresql/index.js";

declare const sqlite: SqliteClient;
declare const pg: PgClient;
prismaSessionStore(sqlite.session);
prismaLease(sqlite.shopifyTokenLease);
prismaSessionStore(pg.session);
prismaLease(pg.shopifyTokenLease);
fromIoredis(new Redis());
fromNodeRedis(createClient());
