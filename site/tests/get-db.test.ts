import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getDb, resetDbCacheForTests } from "@/lib/db";

afterEach(() => {
  vi.unstubAllEnvs();
  resetDbCacheForTests();
});

describe("getDb", () => {
  it("refuses PGlite in production without DATABASE_URL", async () => {
    vi.stubEnv("DATABASE_URL", "");
    vi.stubEnv("NODE_ENV", "production");
    await expect(getDb()).rejects.toThrow("DATABASE_URL is not set");
    vi.stubEnv("NODE_ENV", "test");
    vi.stubEnv("VERCEL", "1");
    await expect(getDb()).rejects.toThrow("DATABASE_URL is not set");
  });

  it("concurrent first calls share one instance", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pglite-"));
    vi.stubEnv("DATABASE_URL", "");
    vi.stubEnv("VERCEL", "");
    vi.stubEnv("PGLITE_DIR", dir);
    const [a, b] = await Promise.all([getDb(), getDb()]);
    expect(a).toBe(b);
  });
});
