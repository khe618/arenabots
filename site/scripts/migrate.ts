/**
 * Applies the SQL migrations in drizzle/ to the Neon database at DATABASE_URL. Idempotent: drizzle
 * records applied migrations in drizzle.__drizzle_migrations. Refuses to run without DATABASE_URL
 * (local PGlite migrates itself on first use).
 *
 *   DATABASE_URL=postgres://... npm run db:migrate
 */
import { Pool, neonConfig } from "@neondatabase/serverless";
import { drizzle } from "drizzle-orm/neon-serverless";
import { migrate } from "drizzle-orm/neon-serverless/migrator";
import path from "node:path";
import ws from "ws";
import { siteRoot } from "@/lib/db/site-root";

const migrationsFolder = path.join(siteRoot(), "drizzle");

async function main(): Promise<void> {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is not set: refusing to migrate (local PGlite migrates itself)");
  if (typeof WebSocket === "undefined") neonConfig.webSocketConstructor = ws as unknown as typeof WebSocket;
  const pool = new Pool({ connectionString: url });
  try {
    await migrate(drizzle(pool), { migrationsFolder });
    console.log(`migrations in ${migrationsFolder} applied`);
  } finally {
    await pool.end();
  }
}

main().then(
  () => process.exit(0),
  (e) => {
    console.error(e);
    process.exit(1);
  },
);
