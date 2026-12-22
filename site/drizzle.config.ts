import { defineConfig } from "drizzle-kit";

/** `npx drizzle-kit generate` needs no database; `migrate` / `studio` use DATABASE_URL (Neon). */
export default defineConfig({
  dialect: "postgresql",
  schema: "./lib/db/schema.ts",
  out: "./drizzle",
  ...(process.env.DATABASE_URL ? { dbCredentials: { url: process.env.DATABASE_URL } } : {}),
});
