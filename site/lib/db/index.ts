import * as schema from "./schema";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";

export type Db = PgDatabase<PgQueryResultHKT, typeof schema>;

let cached: Db | undefined;

/** Neon (Pool, transactions + SKIP LOCKED) when DATABASE_URL is set; else a persisted PGlite (local dev). */
export async function getDb(): Promise<Db> {
  if (cached) return cached;
  if (process.env.DATABASE_URL) {
    const { Pool, neonConfig } = await import("@neondatabase/serverless");
    const { drizzle } = await import("drizzle-orm/neon-serverless");
    if (typeof WebSocket === "undefined") {
      const ws = (await import("ws")).default;
      neonConfig.webSocketConstructor = ws as unknown as typeof WebSocket;
    }
    const pool = new Pool({ connectionString: process.env.DATABASE_URL });
    cached = drizzle(pool, { schema }) as unknown as Db;
  } else {
    const { makeTestDb } = await import("./test-db");
    cached = (await makeTestDb(".pglite")) as unknown as Db;
  }
  return cached;
}
