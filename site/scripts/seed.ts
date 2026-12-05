/**
 * Seeds the system user, every environment in envs.json and its house bots (active at the default
 * rating, no blob: the harness resolves `house:<name>` from installed packages). Idempotent.
 *
 *   npx tsx scripts/seed.ts      (uses DATABASE_URL, else the local PGlite in site/.pglite)
 */
import { and, eq } from "drizzle-orm";
import type { Db } from "@/lib/db";
import { bots, botVersions, environments, users } from "@/lib/db/schema";
import { envs } from "@/lib/envs";
import { DEFAULT_MU, DEFAULT_SIGMA } from "@/lib/rating";

/** GitHub ids start at 1, so 0 never collides with a real account. */
export const SYSTEM_GITHUB_ID = 0;
/** GitHub logins cannot contain "_", so no real account can ever have this one. */
export const SYSTEM_LOGIN = "arenabots_house";

export async function seed(db: Db): Promise<void> {
  const [sys] = await db
    .insert(users)
    .values({ githubId: SYSTEM_GITHUB_ID, login: SYSTEM_LOGIN, isSystem: true })
    .onConflictDoUpdate({ target: users.githubId, set: { login: SYSTEM_LOGIN, isSystem: true } })
    .returning();
  for (const e of envs()) {
    await db
      .insert(environments)
      .values({ name: e.name, version: e.version, config: e.config })
      .onConflictDoUpdate({ target: environments.name, set: { version: e.version, config: e.config } });
    for (const house of e.house_bots) {
      const houseRef = `house:${house}`;
      let [bot] = await db
        .select()
        .from(bots)
        .where(and(eq(bots.userId, sys.id), eq(bots.env, e.name), eq(bots.isHouse, true), eq(bots.houseRef, houseRef)));
      if (!bot) {
        [bot] = await db.insert(bots).values({ userId: sys.id, env: e.name, name: house, isHouse: true, houseRef }).returning();
      }
      if (bot.activeVersionId) continue;
      let [version] = await db.select().from(botVersions).where(eq(botVersions.botId, bot.id)).orderBy(botVersions.number).limit(1);
      if (!version) {
        [version] = await db
          .insert(botVersions)
          .values({ botId: bot.id, number: 1, blobPath: null, state: "active", mu: DEFAULT_MU, sigma: DEFAULT_SIGMA })
          .returning();
      }
      await db.update(bots).set({ activeVersionId: version.id }).where(eq(bots.id, bot.id));
    }
  }
}

const invoked = (process.argv[1] ?? "").replace(/\\/g, "/").endsWith("scripts/seed.ts");
if (invoked) {
  (async () => {
    const { getDb } = await import("@/lib/db");
    await seed(await getDb());
    console.log(`seeded ${envs().length} environment(s)`);
    process.exit(0);
  })().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
