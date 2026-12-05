import path from "node:path";
import * as schema from "./schema";
import { siteRoot } from "./site-root";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";

export type Db = PgDatabase<PgQueryResultHKT, typeof schema>;

const g = globalThis as unknown as { __arenabotsDb?: Promise<Db> };

async function create(): Promise<Db> {
  if (process.env.DATABASE_URL) {
    const { Pool, neonConfig } = await import("@neondatabase/serverless");
    const { drizzle } = await import("drizzle-orm/neon-serverless");
    if (typeof WebSocket === "undefined") {
      const ws = (await import("ws")).default;
      neonConfig.webSocketConstructor = ws as unknown as typeof WebSocket;
    }
    const pool = new Pool({ connectionString: process.env.DATABASE_URL });
    return drizzle(pool, { schema }) as unknown as Db;
  }
  const { makeTestDb } = await import("./test-db");
  const dir = process.env.PGLITE_DIR ?? path.join(siteRoot(), ".pglite");
  return (await makeTestDb(dir)) as unknown as Db;
}

/** Neon (Pool, transactions + SKIP LOCKED) when DATABASE_URL is set; else a persisted PGlite (local dev only). */
export function getDb(): Promise<Db> {
  if (!process.env.DATABASE_URL && (process.env.VERCEL || process.env.NODE_ENV === "production")) {
    return Promise.reject(new Error("DATABASE_URL is not set"));
  }
  if (!g.__arenabotsDb) {
    const p = create();
    g.__arenabotsDb = p;
    p.catch(() => {
      if (g.__arenabotsDb === p) g.__arenabotsDb = undefined;
    });
  }
  return g.__arenabotsDb;
}

export function resetDbCacheForTests() {
  g.__arenabotsDb = undefined;
}
