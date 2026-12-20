import { describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { addBot, freshDb, ENV } from "./fixtures";
import { jobs } from "@/lib/db/schema";
import { claimJobs, startRun } from "@/lib/queue";
import { enqueueShowcase } from "@/scripts/showcase";

describe("enqueueShowcase", () => {
  it("queues background series between house bots only", async () => {
    const db = await freshDb();
    const h1 = await addBot(db, { name: "h1", isHouse: true });
    const h2 = await addBot(db, { name: "h2", isHouse: true });
    await addBot(db, { name: "player" });
    expect(await enqueueShowcase(db, ENV, 3)).toBe(3);
    const rows = await db.select().from(jobs);
    expect(rows).toHaveLength(3);
    const house = new Set([h1.version.id, h2.version.id]);
    for (const r of rows) {
      const p = r.payload as { versionA: string; versionB: string; showcase: boolean };
      expect(r.kind).toBe("background");
      expect(r.state).toBe("queued");
      expect(p.showcase).toBe(true);
      expect(house.has(p.versionA) && house.has(p.versionB) && p.versionA !== p.versionB).toBe(true);
    }
  });

  it("refuses while an earlier batch is queued or claimed, and allows another once it is done", async () => {
    const db = await freshDb();
    await addBot(db, { name: "h1", isHouse: true });
    await addBot(db, { name: "h2", isHouse: true });
    await enqueueShowcase(db, ENV, 1);
    await expect(enqueueShowcase(db, ENV, 1)).rejects.toThrow(/still queued or running/);
    const r = await startRun(db);
    await claimJobs(db, r!.runId, { maxMatches: 10 });
    await expect(enqueueShowcase(db, ENV, 1)).rejects.toThrow(/still queued or running/);
    await db.update(jobs).set({ state: "done" }).where(eq(jobs.state, "claimed"));
    expect(await enqueueShowcase(db, ENV, 1)).toBe(1);
  });

  it("needs two active house bots and a sane count", async () => {
    const db = await freshDb();
    await addBot(db, { name: "h1", isHouse: true });
    await addBot(db, { name: "h2", isHouse: true, state: "retired" });
    await expect(enqueueShowcase(db, ENV, 1)).rejects.toThrow(/need 2/);
    await expect(enqueueShowcase(db, ENV, 0)).rejects.toThrow(/series count/);
    await expect(enqueueShowcase(db, ENV, 21)).rejects.toThrow(/series count/);
  });
});
