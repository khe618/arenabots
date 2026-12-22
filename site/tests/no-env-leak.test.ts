import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";

const root = path.resolve(__dirname, "..");
const SKIP_DIRS = new Set(["node_modules", ".next", ".pglite"]);
const SKIP_REL = new Set(["public/viewer", "envs.json"]);
const SKIP_FILES = new Set(["package-lock.json", "yarn.lock", "pnpm-lock.yaml", "tsconfig.tsbuildinfo"]);

// Forbidden words are derived from envs.json (no literal here, or this file would flag itself).
function forbiddenWords(): string[] {
  const data = JSON.parse(fs.readFileSync(path.join(root, "envs.json"), "utf8"));
  const words = new Set<string>();
  for (const e of data.envs as { name: string }[]) {
    const n = e.name.toLowerCase();
    words.add(n);
    if (n.endsWith("s")) words.add(n.slice(0, -1));
  }
  return [...words];
}

function* walk(dir: string): Generator<string> {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    const rel = path.relative(root, full).split(path.sep).join("/");
    if (ent.isDirectory()) {
      if (SKIP_DIRS.has(ent.name) || SKIP_REL.has(rel)) continue;
      yield* walk(full);
    } else if (!SKIP_REL.has(rel) && !SKIP_FILES.has(ent.name)) {
      yield full;
    }
  }
}

describe("environment names never appear in site source", () => {
  it("has forbidden words to check", () => {
    expect(forbiddenWords().length).toBeGreaterThan(0);
  });
  it("no file under site/ mentions an environment name", () => {
    const words = forbiddenWords();
    const hits: string[] = [];
    for (const file of walk(root)) {
      const buf = fs.readFileSync(file);
      if (buf.includes(0)) continue; // binary
      const text = buf.toString("utf8").toLowerCase();
      for (const w of words) if (text.includes(w)) hits.push(`${path.relative(root, file)}: ${w}`);
    }
    expect(hits).toEqual([]);
  });
});
