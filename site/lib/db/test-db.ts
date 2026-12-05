import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import * as schema from "./schema";
import { siteRoot } from "./site-root";

export const migrationsFolder = path.join(siteRoot(), "drizzle");

/** Fresh in-memory (or `dataDir`-persisted) migrated PGlite Drizzle db. */
export async function makeTestDb(dataDir?: string) {
  const client = new PGlite(dataDir);
  const db = drizzle(client, { schema });
  await migrate(db, { migrationsFolder });
  return db;
}
