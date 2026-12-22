import fs from "node:fs";
import path from "node:path";

/** Site root = nearest ancestor of cwd containing drizzle.config.ts (works from repo root or site/). */
export function siteRoot(): string {
  let dir = process.cwd();
  for (;;) {
    if (fs.existsSync(path.join(dir, "drizzle.config.ts"))) return dir;
    const sub = path.join(dir, "site");
    if (fs.existsSync(path.join(sub, "drizzle.config.ts"))) return sub;
    const up = path.dirname(dir);
    if (up === dir) return process.cwd();
    dir = up;
  }
}
