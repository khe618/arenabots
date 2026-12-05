# Arenabots phase 2: public ladder implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Put the Arenabots ladder online: GitHub sign-in, CLI tokens, `arenabots submit`/`status`, matches run in a no-network Vercel Sandbox, OpenSkill ratings, a budget governor, and ladder/bot/match pages with the replay viewer.

**Architecture:**
- **Next.js site and API (`site/`, Vercel Hobby).** It owns accounts, the Postgres job queue, ratings and pages.
- **Matches.** A runner function claims queued work. It drives a deny-all-network Vercel Sandbox, restored from a snapshot, through the Sandbox SDK: it writes `job.json` plus bot zips in, runs the generic Python harness `arenabots.ladder_job`, and reads `results.json` plus replays out.
- **Python side.** The SDK gains run-as-user isolation, the job harness, an environment export, and the `login/submit/status` CLI commands.

**Tech Stack:**
- Site: Next.js (App Router, TypeScript), Auth.js v5 (GitHub), Drizzle ORM (Neon serverless driver in production, PGlite in tests), `@vercel/blob` (private store), `@vercel/sandbox`, `openskill`, vitest.
- Python SDK: Python 3.10+, stdlib only beyond numpy.

**Spec:**
- `docs/superpowers/specs/2026-12-02-arenabots-phase-2-design.md`, the phase-2 addendum. It wins where it differs.
- `docs/superpowers/specs/2026-11-21-arenabots-design.md`, the main spec.

## Global Constraints

- **Environment names:** none (e.g. "tank", any case) in `packages/arenabots/` (existing `test_no_env_leak.py`), nor in `site/` outside the generated files `site/envs.json` and `site/public/viewer/**`. A site test enforces the second.
- **SDK runtime deps:** numpy only. The CLI's HTTP uses `urllib`, zips use `zipfile`.
- **Sandbox:**
  - `networkPolicy: "deny-all"`;
  - 4 vCPUs;
  - created from the snapshot id in env `RUNNER_SNAPSHOT_ID`;
  - at most 3 running at once.
- **Bot isolation in the sandbox:**
  - The referee runs as root. Bots run as users `arena0` / `arena1`.
  - Each bot's directory is mode `0700` and owned by its user. `job.json` is mode `0600`, owned by root.
  - rlimits per bot process:
    - `RLIMIT_AS` 2 GiB;
    - `RLIMIT_NPROC` 64;
    - `RLIMIT_FSIZE` 64 MiB;
    - `RLIMIT_NOFILE` 256.
- **Submission limits:**
  - zip at most 20 MB;
  - 5 submissions per user per environment per rolling 24 h;
  - one bot per (user, environment); each submit is a new version.
- **Ratings:** OpenSkill Weng-Lin (`openskill` npm), defaults mu 25 and sigma 25/3. Ladder order is `mu - 3*sigma`. A draw is equal ranks.
- **Placement:**
  - the server-side check (static checks plus one match against `house:random`);
  - then 5 series of 2 matches (sides swapped), against the opponents nearest by mu;
  - ahead of all background work.
- **Background:** 2-match series between active bots in the same environment, at most 20 series per run.
- **Budget:**
  - Allowance: env `SANDBOX_CPU_MS_MONTH` (default 18,000,000 = 5 h) and `SANDBOX_CREATIONS_MONTH` (default 5000).
  - Background may use up to `0.8 * allowance * fraction_of_month_elapsed + 0.02 * allowance`.
  - Placement may use up to `0.95 * allowance`.
  - Reserve at run start, true up at finish, keep the reservation on a crash.
  - A quota error from sandbox creation marks the month spent.
- **Time box:** at most 180 s of play per run. The function's `maxDuration` is 300 (verify the Hobby max in Task 12).
- **Seeds:** come from `crypto.randomInt(0, 2**31 - 1)`. They are stored on `matches.seed` and never appear in any API response, page or replay URL.
- **Replays:**
  - stored gzipped in the private Blob store at `replays/<matchId>.json.gz`;
  - served by `GET /api/replays/[matchId]` with `Content-Encoding: gzip`, `Content-Type: application/json` and `Cache-Control: public, max-age=31536000, immutable`;
  - retention keeps every placement replay plus the latest 20 background replays per bot version.
- **Kick and cron secrets:**
  - `POST /api/runner/kick` requires header `x-kick-secret: $KICK_SECRET`.
  - `/api/cron/daily` requires `Authorization: Bearer $CRON_SECRET` (Vercel's cron convention).
- **CLI:**
  - site URL from `ARENABOTS_URL`, default `https://arenabots.vercel.app`;
  - the token is kept in `<config dir>/arenabots/config.json`, where the config dir is `%APPDATA%` on Windows and `$XDG_CONFIG_HOME` or `~/.config` elsewhere;
  - every command takes `--json`, as in phase 1;
  - exit codes 0 ok, 1 failure, 2 bad command line.

## Review Focus

1. **A bot that hangs, crashes or forfeits during placement** must leave its version in `failed` (check failure) or still get rated (a match loss). The run must not be stuck in `placing`. Pinned in Task 9: `test_placement_with_crashing_bot_finishes`.
2. **A run that dies mid-way** (the function times out, or sandbox creation fails) must not leave jobs claimed forever. Jobs whose `claimed_at` is older than 10 min are reclaimable, up to 3 attempts, and then a placement fails with a visible reason. Pinned in Task 8: `test_stale_claims_are_reclaimed_then_failed`.
3. **Two kicks at once** must not run the same job twice or exceed 3 concurrent runs. Pinned in Task 8: `test_concurrent_claims_are_disjoint`.
4. **A submit while the budget is spent** must be accepted and shown as queued, with the reset date, in `status`. It must not error. Pinned in Task 6: `test_finalize_when_budget_spent_queues_with_notice`.
5. **A token that is revoked or garbage, or a finalize for someone else's version**, must get 401/404 with no information leak. Pinned in Task 6: `test_auth_failures`.

---

## File structure

```
packages/arenabots/arenabots/
  bot_proc.py        modify: run_as + rlimits (POSIX)
  referee.py         modify: run_as plumbed through run_match/run_series
  checks.py          modify: run_check() shared by CLI and harness
  ladder_job.py      new: generic job harness (job.json -> results.json + replays)
  export_envs.py     new: writes site/envs.json + site/public/viewer/<env>/
  client.py          new: HTTP client + config for login/submit/status
  cli.py             modify: login, submit, status commands
packages/arenabots/tests/
  test_run_as.py, test_ladder_job.py, test_export_envs.py, test_client.py
  bots/probe/agent.py   hostile probe (Task 12 acceptance)
site/
  package.json, next.config.ts, vercel.json, drizzle.config.ts, vitest.config.ts
  envs.json                      generated (Task 2), committed
  public/viewer/<env>/...        generated (Task 2), committed
  lib/db/schema.ts, lib/db/index.ts, lib/db/test-db.ts
  lib/envs.ts                    typed reader for envs.json
  lib/auth.ts, lib/tokens.ts
  lib/blob.ts                    BlobStore interface + vercel + memory impls
  lib/rating.ts, lib/matchmaking.ts
  lib/budget.ts, lib/queue.ts
  lib/runner/driver.ts, lib/runner/local.ts, lib/runner/sandbox.ts, lib/runner/run.ts, lib/runner/record.ts
  app/...                        pages and API routes (Tasks 5, 6, 10, 11)
  scripts/seed.ts, scripts/build-runner-snapshot.ts, scripts/probe-sandbox.ts
  tests/...                      vitest
.github/workflows/heartbeat.yml
```

## Cross-language contract: `job.json` / `results.json`

Tasks 1, 3, 9 and 10 all use this. The harness and the runner must match it exactly.

```jsonc
// /job/job.json  (root, 0600)
{
  "env": "<name>", "env_version": "<version>",
  "time_box_s": 180,
  "items": [
    { "id": "<uuid>", "kind": "check",  "bot": "bots/<versionId>.zip" },
    { "id": "<uuid>", "kind": "series", "bots": ["bots/<versionId>.zip", "house:<name>"],
      "names": ["<login>/<bot> v3", "house:<name>"], "seeds": [123, 456] }
  ]
}
// /job/results.json
{
  "elapsed_s": 41.2,
  "items": [
    { "id": "...", "kind": "check", "status": "done", "ok": false,
      "problems": ["..."], "report": { "bot_time_s": 0.4, "budget_fraction": 0.33,
      "timeouts": 0, "forfeit": false, "reason": "ko", "log_tail": ["..."] } },
    { "id": "...", "kind": "series", "status": "done" /* or "skipped" (time box) */,
      "matches": [ { "k": 1, "winner": 0 /* series order, or null */, "reason": "ko",
        "swapped": false, "stats": { }, "bot_time_s": [0.2, 0.3], "timeouts": [0, 0],
        "forfeits": [false, false], "replay": "replays/<itemId>_1.json.gz" } ] }
  ]
}
```

- Bot paths are relative to `/job`. `house:<name>` resolves through `botref.resolve`.
- Seeds never appear in `results.json`.

---

### Task 1: SDK run-as isolation and shared check

**Files:**
- Modify: `packages/arenabots/arenabots/bot_proc.py`, `referee.py`, `checks.py`, `cli.py` (cmd_check uses `run_check`)
- Test: `packages/arenabots/tests/test_run_as.py`, `packages/arenabots/tests/test_checks.py`

**Interfaces:**
- Produces:
  - `BotProcess(bot_dir, log_path=None, *, run_as: str | None = None, limits: dict[str, int] | None = None)`. `run_as` is a POSIX username; on Windows it raises `ValueError` when not None. `limits` maps `"as"|"nproc"|"fsize"|"nofile"` to soft=hard values, applied in the child via `preexec_fn` (`resource.setrlimit`) before exec. Popen gets `user=run_as` and `group=run_as`, plus `extra_groups=[]`.
  - `DEFAULT_LIMITS = {"as": 2<<30, "nproc": 64, "fsize": 64<<20, "nofile": 256}` in `bot_proc.py`.
  - `run_match(..., run_as: tuple[str|None, str|None] = (None, None), limits=None)` and `run_series(..., run_as=..., limits=None)`. `run_as` is by side in `run_match`. `run_series` takes `run_as` by side as well: side 0 always runs as `run_as[0]`, whichever bot is on it.
  - `checks.run_check(env, bot_dir: Path, *, run_as=(None, None), limits=None) -> dict` returns `{"ok", "problems", "bot_time_s", "budget_fraction", "timeouts", "forfeit", "reason", "log_tail"}`, the same keys `cmd_check` emits today. `cmd_check` becomes a thin wrapper.

- [ ] **Step 1: Set up the venv.** Run `py -3.12 -m venv .venv && .venv/Scripts/python -m pip install -e packages/arenabots -e packages/arenabots-tanks pytest`. Expected: `.venv/Scripts/python -m pytest packages -q` passes (158 passed, 1 skipped).
- [ ] **Step 2: Write the failing tests.**
  - `test_run_as_rejected_on_windows` (skip unless `os.name == "nt"`): `BotProcess(BOTS/"good", run_as="nobody")` raises `ValueError`.
  - `test_run_as_and_limits_posix` (skip on nt, skip unless root and user `nobody` exists): `good` bot round-trips as `nobody`; a bot reading `/proc/self/status` Uid shows nobody's uid. Use a tmp bot that prints `os.getuid()` to its log.
  - `test_limits_applied_posix` (skip on nt): with `limits={"nproc": 1}`, a tmp bot whose `reset` forks gets an `OSError` and writes `"fork blocked"` to its log.
  - `test_run_check_matches_cli`: `run_check(env, BOTS/"good")` (dummy env from `dummy_env.py`) has `ok is True` and `problems == []`, and `cli check --json` output keys equal `run_check` keys plus `env` and `bot`.
- [ ] **Step 3: Run them.** Expected: on Windows `test_run_as_rejected_on_windows` and `test_run_check_matches_cli` FAIL (no such parameter / function).
- [ ] **Step 4: Implement** the signatures above. `run_match` passes `run_as[side]` / `limits` to each `BotProcess`. `run_check` moves the body of `cmd_check` into `checks.py`.
- [ ] **Step 5: Run** `.venv/Scripts/python -m pytest packages -q`. Expected: all pass, POSIX tests skipped on Windows.
- [ ] **Step 6: Commit** `feat(sdk): run bots as another user with rlimits; shared run_check`.

### Task 2: Environment export for the site

**Files:**
- Create: `packages/arenabots/arenabots/export_envs.py`, `packages/arenabots/tests/test_export_envs.py`
- Generated and committed: `site/envs.json`, `site/public/viewer/<env>/{index.html,player.js,timeline.js,fit.js,style.css,vendor/three.module.min.js,scene.js}`

**Interfaces:**
- Produces:
  - `python -m arenabots.export_envs <site_dir>` writes `<site_dir>/envs.json`:
    ```json
    {"envs": [{"name": "...", "version": "...", "replay_schema": "...", "title": "...",
               "house_bots": ["random", "heuristic"], "config": {...MatchConfig asdict},
               "guide_md": "<full guide text or null>", "viewer": "/viewer/<name>/index.html"}]}
    ```
    `title` is the guide's first `# ` heading minus a trailing " guide", else the name.
  - It copies the shared viewer files plus the environment's `viewer_scene` as `scene.js` into `<site_dir>/public/viewer/<name>/`.
  - `export_envs.export(site_dir: Path) -> dict` returns the JSON it wrote.

- [ ] **Step 1: Write the failing test** `test_export_writes_envs_and_viewer(tmp_path)`. It registers the dummy env from `dummy_env.py` and runs `export(tmp_path)`, then asserts:
  - `envs.json` lists `dummy` with its `house_bots`;
  - `public/viewer/dummy/index.html` and `player.js` exist;
  - `scene.js` is present exactly when the dummy env defines a scene.
  
  Also write `test_committed_site_export_is_fresh`: export into a tmp dir and compare `envs.json` byte-for-byte with the repo's `site/envs.json`. Skip if `site/envs.json` is absent.
- [ ] **Step 2: Run it.** Expected: FAIL (module not found).
- [ ] **Step 3: Implement** `export_envs.py` using `registry.available()`, `get_env()` and `serve.viewer_files()`. Write JSON with `indent=1, sort_keys=True` and a trailing newline.
- [ ] **Step 4: Run** `.venv/Scripts/python -m arenabots.export_envs site`, then `pytest packages -q`. Expected: pass, and `test_no_env_leak` still passes (no env names in the SDK).
- [ ] **Step 5: Commit** `feat(sdk): export environments and viewer for the site`, including the generated `site/envs.json` and `site/public/viewer/`.

### Task 3: Ladder job harness

**Files:**
- Create: `packages/arenabots/arenabots/ladder_job.py`, `packages/arenabots/tests/test_ladder_job.py`

**Interfaces:**
- Consumes: `run_series(..., run_as, limits)` and `run_check(...)` from Task 1. `job.json` / `results.json` follow the contract above.
- Produces:
  - `python -m arenabots.ladder_job <job_dir> [--isolate]` exits 0 after writing `<job_dir>/results.json`.
  - `run_job(job_dir: Path, *, isolate: bool) -> dict`.
  - For each series match it extracts each zip into a fresh `<job_dir>/work/arena<side>/bot`.
  - With `isolate`, it chowns that directory to `arena<side>`, chmods it 0700 and runs that side as `arena<side>` with `DEFAULT_LIMITS`. Without `isolate`, nothing changes users (local driver, Windows).
  - It deletes the work directories after each match.
  - Replays are written to `<job_dir>/replays/<itemId>_<k>.json.gz`.
  - It starts no new series once `time.monotonic() - start > time_box_s`; those series get `"status": "skipped"`. Checks always run first.

- [ ] **Step 1: Write the failing tests** (dummy env, `good` / `crash_act` bots zipped into a tmp job dir):
  - `test_series_results_and_replays`: one series of 2 seeds gives 2 matches with `k` 1 and 2, `swapped` False then True, replay files that exist, and no `seed` key anywhere in `results.json`.
  - `test_check_item`: a check of `crash_act` gives `ok False` and non-empty `problems`; a check of `good` gives `ok True`.
  - `test_time_box_skips_later_series`: with `time_box_s: 0`, the first series still runs and the rest are `skipped`.
  - `test_house_ref_resolves`: a series against `house:<a dummy house bot>` runs.
  - `test_bad_zip_is_a_forfeit_not_a_crash`: a zip with no `agent.py` in a series makes that side forfeit every match, and the harness exits 0.
- [ ] **Step 2: Run them.** Expected: FAIL (module not found).
- [ ] **Step 3: Implement `ladder_job.py`.** Use `zipfile` with path-traversal protection: reject members with absolute paths or `..`.
- [ ] **Step 4: Run** `pytest packages -q`. Expected: pass.
- [ ] **Step 5: Commit** `feat(sdk): ladder job harness`.

### Task 4: Site scaffold, schema and environment-leak test

**Files:**
- Create: `site/` (Next.js App Router, TypeScript, ESLint, no Tailwind requirement), `site/lib/db/schema.ts`, `site/lib/db/index.ts`, `site/lib/db/test-db.ts`, `site/lib/envs.ts`, `site/drizzle.config.ts`, `site/vitest.config.ts`, `site/tests/no-env-leak.test.ts`, `site/tests/schema.test.ts`
- Modify: `.gitignore` (add `site/node_modules/`, `site/.next/`, `site/.env*.local`, `site/.pglite/`), `AGENTS.md` (site commands)

**Interfaces:**
- Produces:
  - `getDb()` returns a Drizzle Neon db from `DATABASE_URL`. When `DATABASE_URL` is unset (local dev only), it returns a migrated PGlite db persisted in `site/.pglite/` (gitignored).
  - `makeTestDb()` returns a fresh migrated PGlite Drizzle db (async).
  - Every lib function takes `db` as its first parameter (no module-global db in lib code), so tests inject PGlite.
  - `envs()` returns the typed `envs.json`; `getEnv(name)` returns it or throws.
- Tables, all with uuid primary keys and timestamps:
  - `users`: `githubId` unique, `login`, `avatarUrl`, `isSystem`.
  - `apiTokens`: `userId`, `label`, `tokenHash` unique (sha256 hex), `lastUsedAt`, `revokedAt`.
  - `environments`: `name` primary key, `version`, `config` jsonb.
  - `bots`: `userId`, `env`, `name`, `isHouse`, `houseRef`, `activeVersionId`; unique (`userId`, `env`).
  - `botVersions`:
    - `botId`, `number` (1, 2, ...), `blobPath` (null for house), `size`, `sha256`;
    - `state` enum `uploaded|queued|placing|active|failed|retired`;
    - `checkReport` jsonb, `failReason`;
    - `mu`, `sigma`, `games`, `wins`, `draws`, `losses`.
  - `series`: `env`, `envVersion`, `kind` enum `placement|background`, `versionA`, `versionB`, `jobId`.
  - `matches`:
    - `seriesId`, `k`, `versionA`, `versionB`, `seed`, `winner` (0|1|null, series order), `reason`, `swapped`;
    - `stats` jsonb, `botTimeA`, `botTimeB`, `forfeitA`, `forfeitB`;
    - `replayPath` (null once expired), `envVersion`, `replaySchema`, `playedAt`.
  - `ratingEvents`: `versionId`, `matchId`, `muBefore`, `sigmaBefore`, `mu`, `sigma`.
  - `jobs`: `kind` enum `placement|background`, `priority` int (0 placement, 1 background), `env`, `payload` jsonb, `state` enum `queued|claimed|done|failed`, `attempts`, `claimedAt`, `runId`, `error`.
  - `runs`: `startedAt`, `finishedAt`, `state` enum `running|done|crashed`, `reservedCpuMs`, `actualCpuMs`, `sandboxId`.
  - `budgetMonths`: `month` 'YYYY-MM' primary key, `cpuMs`, `creations`, `spentUntilReset` boolean.

- [ ] **Step 1: Scaffold** `npx create-next-app@latest site --ts --app --eslint --no-tailwind --src-dir=false --import-alias "@/*" --use-npm`. Add `drizzle-orm drizzle-kit @neondatabase/serverless @electric-sql/pglite vitest openskill @vercel/blob @vercel/sandbox next-auth@beta`.
- [ ] **Step 2: Write the failing tests.**
  - `no-env-leak.test.ts`: every file under `site/` except `node_modules`, `.next`, `public/viewer`, `envs.json` and lockfiles must not contain any of the names in `envs.json`'s `envs[].name` (case-insensitive), nor the word "tank".
  - `schema.test.ts`: `makeTestDb()` migrates; inserting two `bots` with the same (`userId`, `env`) violates the unique constraint.
- [ ] **Step 3: Implement** the schema, `drizzle-kit generate` migrations in `site/drizzle/`, `db/index.ts`, `test-db.ts` and `envs.ts`.
- [ ] **Step 4: Run** `cd site && npx vitest run && npm run build`. Expected: tests pass and the build succeeds.
- [ ] **Step 5: Document** in `AGENTS.md`: `cd site && npm ci`, `npx vitest run`, `npm run dev`, `npx drizzle-kit generate`, and re-running `python -m arenabots.export_envs site` after environment changes.
- [ ] **Step 6: Commit** `feat(site): scaffold, schema, env-leak test`.

### Task 5: Sign-in, profiles and API tokens

**Files:**
- Create: `site/lib/auth.ts`, `site/auth.ts` (Auth.js config), `site/app/api/auth/[...nextauth]/route.ts`, `site/lib/tokens.ts`, `site/app/settings/tokens/page.tsx` (+ server actions), `site/tests/tokens.test.ts`

**Interfaces:**
- Produces:
  - `createToken(db, userId, label) -> {token: string, id}`. The token is `ab_` plus 32 random bytes in base64url; only the sha256 is stored.
  - `revokeToken(db, userId, id)`.
  - `userFromBearer(db, req: Request) -> User | null`. It checks the hash, rejects revoked tokens and touches `lastUsedAt`.
  - `currentUser()` returns the session user (server components and actions), or null.
- Auth.js v5:
  - GitHub provider; env `AUTH_GITHUB_ID`, `AUTH_GITHUB_SECRET`, `AUTH_SECRET`.
  - JWT sessions.
  - The `signIn` callback upserts `users` by GitHub id (login, avatar).
  - Open sign-in (spec decision 9).

- [ ] **Step 1: Write the failing tests** `tokens.test.ts`:
  - `test_create_then_authenticate` (Bearer works, `lastUsedAt` set);
  - `test_revoked_token_rejected`;
  - `test_garbage_and_missing_header_return_null`;
  - `test_only_hash_stored` (no row contains the raw token).
- [ ] **Step 2: Run** `npx vitest run tests/tokens.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** `tokens.ts`, `auth.ts` and the tokens page (list with label, created, last used, revoke button; create form showing the token once, with the `arenabots login --token ...` command to copy).
- [ ] **Step 4: Run** the tests and `npm run build`. Expected: pass.
- [ ] **Step 5: Commit** `feat(site): GitHub sign-in and API tokens`.

### Task 6: Submission and status API

**Files:**
- Create: `site/lib/blob.ts`, `site/lib/submissions.ts`, `site/app/api/submissions/route.ts`, `site/app/api/submissions/[id]/finalize/route.ts`, `site/app/api/me/bots/route.ts`, `site/tests/submissions.test.ts`

**Interfaces:**
- Consumes: `userFromBearer` (Task 5); `enqueuePlacement` and `budgetNotice` (Task 8). This task writes thin stand-ins for those two in `lib/queue.ts` / `lib/budget.ts` with the exact signatures in Task 8, and Task 8 fills them in.
- Produces:
  - `BlobStore` interface:
    - `issueUploadToken(pathname, maxBytes) -> {clientToken, uploadUrl}`;
    - `head(pathname) -> {size} | null`;
    - `get(pathname) -> ReadableStream | null`;
    - `put(pathname, body)`;
    - `del(pathname)`.
    
    It has a `vercelBlobStore()` implementation (private store; `generateClientTokenFromReadWriteToken` with `allowedContentTypes: ["application/zip"]`, `maximumSizeInBytes`, fixed `pathname`) and a `memoryBlobStore()` for tests.
  - `getBlob()` returns `vercelBlobStore()` when `BLOB_READ_WRITE_TOKEN` is set. Otherwise it returns a process-wide `memoryBlobStore()`, whose `uploadUrl` points at the dev-only route `PUT /api/dev/blob-upload?pathname=` (404 when `NODE_ENV === "production"`). That route accepts the same request the CLI sends to real Blob.
  - `POST /api/submissions` takes `{env, name?, size, sha256}`:
    - 401 without a valid token; 400 for an unknown env or `size > 20MB`.
    - 429 `{error, retryAfter}` once 5 submits in 24 h have been reached.
    - Otherwise it upserts the user's bot for env (sets `name` when given; default name = login), creates a `botVersions` row with `state: uploaded` and the next number, and returns `{versionId, number, pathname: "bots/<versionId>.zip", clientToken, uploadUrl}`.
  - `POST /api/submissions/[id]/finalize`:
    - 404 unless the version belongs to the token's user and is `uploaded`.
    - 400 when the blob head size differs from the declared size.
    - Otherwise it sets `queued`, calls `enqueuePlacement(db, versionId)` and returns `{state: "queued", notice: budgetNotice(...) | null}`.
    - It triggers a kick (fire-and-forget `fetch` to `/api/runner/kick` inside Next `after()`).
  - `GET /api/me/bots?env=` returns `{bots: [{env, name, versions: [{number, state, rating: {mu, sigma, ordinal}, games, wdl, failReason, checkReport}], recentMatches: [{id, opponent, result, url}]}], notice}`. `url` is `<origin>/match/<id>`.

- [ ] **Step 1: Write the failing tests** `submissions.test.ts` (route handlers called directly with `Request`s, PGlite db, memory blob):
  - `test_submit_finalize_happy_path`: the version goes to `queued`, a placement job exists, and `GET /api/me/bots` shows it.
  - `test_auth_failures`: no header, garbage and revoked tokens give 401; finalizing another user's version gives 404 with the same body as a missing id.
  - `test_rate_limit_sixth_submit_429`.
  - `test_size_cap_and_unknown_env_400`.
  - `test_finalize_size_mismatch_400`.
  - `test_finalize_when_budget_spent_queues_with_notice`: with the budget month marked spent, finalize still returns `queued` with a notice that contains the reset date.
  - `test_resubmit_is_new_version_same_bot`: a second submit gives `number: 2` on the same bot.
- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement** the routes. Set `export const maxDuration = 300` only on the runner routes, not here.
- [ ] **Step 4: Run the tests.** Expected: pass.
- [ ] **Step 5: Commit** `feat(site): submission and status API`.

### Task 7: CLI login, submit and status

**Files:**
- Create: `packages/arenabots/arenabots/client.py`, `packages/arenabots/tests/test_client.py`
- Modify: `packages/arenabots/arenabots/cli.py`, `packages/arenabots/arenabots/QUICKSTART.md` (section 6: the commands now exist; `ARENABOTS_URL`)

**Interfaces:**
- Consumes: the API in Task 6.
- Produces:
  - `arenabots login --token T` checks the token with `GET /api/me/bots`, saves it, and prints the login.
  - `arenabots submit DIR --env E [--name N]`:
    - runs `run_check` and exits 1 with its report on failure;
    - zips DIR, skipping `_SKIP_DIRS` from `checks.py`, and exits 1 if the zip is over 20 MB;
    - `POST /api/submissions`, then the Blob client upload, then `finalize`;
    - prints the version number, state and any notice.
  - `arenabots status [--env E]` prints the `/api/me/bots` contents.
  - `client.upload_to_blob(upload_url, client_token, pathname, data)` mirrors the request that `@vercel/blob`'s client `put()` makes. Read `site/node_modules/@vercel/blob` for the exact URL, method and headers, and record them in a comment.
  - HTTP errors map to exit 1 with the server's `error` text. A missing token says `run arenabots login --token <token from <url>/settings/tokens>`.

- [ ] **Step 1: Write the failing tests** `test_client.py`. They run against an in-process `http.server` fake that implements the three API routes plus a fake Blob PUT endpoint, with `ARENABOTS_URL` pointing at it and the config dir in `tmp_path`:
  - `test_login_saves_token`;
  - `test_submit_runs_check_first` (a failing bot: no HTTP calls are made);
  - `test_submit_happy_path` (`--json` gives `{"ok": true, "version": 1, "state": "queued"}`);
  - `test_submit_without_login_exit_1`;
  - `test_status_json`;
  - `test_zip_skips_venv_and_pycache`.
- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement** `client.py` and the three commands. Keep the SDK free of environment names.
- [ ] **Step 4: Run** `pytest packages -q`. Expected: pass.
- [ ] **Step 5: Commit** `feat(cli): login, submit, status`.

### Task 8: Rating, matchmaking, queue and budget

**Files:**
- Create: `site/lib/rating.ts`, `site/lib/matchmaking.ts`, `site/lib/queue.ts`, `site/lib/budget.ts`, `site/tests/rating.test.ts`, `site/tests/matchmaking.test.ts`, `site/tests/queue.test.ts`, `site/tests/budget.test.ts`

**Interfaces:**
- Produces:
  - `rateMatch(a: {mu, sigma}, b: {mu, sigma}, winner: 0|1|null) -> [newA, newB]` (OpenSkill `rate` with ranks; a draw is `[1, 1]`), and `ordinal(r) = mu - 3*sigma`.
  - `placementOpponents(db, versionId, n = 5) -> versionId[]`: active versions in the same env, excluding the same bot, ordered by |mu difference|, distinct while possible, then cycling. It returns at least 1 when any other active version exists (the house bots are always there).
  - `backgroundPairs(db, env, count, now) -> [versionId, versionId][]`:
    - A is chosen with weight `1/(1 + rankIndex/10) + sigma/(25/3)`.
    - B is the nearest by mu within `2*max(sigmaA, sigmaB)` that this pair has not played in the last 24 h, else the nearest overall.
    - It never pairs a bot with itself.
  - `enqueuePlacement(db, versionId)` inserts a placement job (priority 0, payload `{versionId}`).
  - `claimJobs(db, runId, {maxMatches}) -> Job[]`:
    - placement first, then background;
    - `FOR UPDATE SKIP LOCKED`;
    - reclaims `claimed` jobs older than 10 min;
    - fails a job whose `attempts` reaches 3 (a placement version goes to `failed` with `failReason: "could not be run"`).
  - `startRun(db) -> {runId} | null` returns null when 3 runs are `running`; it counts a `running` run older than 10 min as crashed.
  - `budget.ts`:
    - `allowance()` reads the env vars.
    - `canRun(db, kind, now) -> boolean` uses the pacing formulas in Global Constraints.
    - `reserve(db, runId, cpuMs)` adds `cpuMs` to the month and adds 1 creation.
    - `trueUp(db, runId, actualCpuMs)` adjusts the month by `actual - reserved`.
    - `markSpent(db, now)`.
    - `budgetNotice(db, now) -> string | null` is non-null when placement cannot run, and names the first day of next month.
    - `usageSummary(db, now) -> {matchesToday, cpuFraction, creationsFraction}`.
    - The month key is UTC `YYYY-MM`.

- [ ] **Step 1: Write the failing tests.**
  - `rating`: a win raises the winner's mu and lowers the loser's; a draw between equals keeps mu equal and shrinks sigma; `ordinal` ordering.
  - `matchmaking`:
    - placement picks the nearest-mu bots and excludes its own bot's other versions;
    - with only 2 house bots it returns 5 ids cycling over them;
    - background never self-pairs and avoids a pair played within 24 h when another candidate exists.
  - `queue`:
    - `test_concurrent_claims_are_disjoint`: two `claimJobs` in parallel on PGlite return disjoint sets;
    - `test_stale_claims_are_reclaimed_then_failed`;
    - `startRun` caps at 3.
  - `budget`:
    - background is allowed on day 1 under the burst and refused once over the paced line;
    - placement is allowed up to 95%;
    - `markSpent` refuses both;
    - `trueUp` releases the unused reservation;
    - `budgetNotice` names next month's first day.
- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement** the four modules. Replace Task 6's stand-ins.
- [ ] **Step 4: Run** `npx vitest run`. Expected: all pass.
- [ ] **Step 5: Commit** `feat(site): ratings, matchmaking, job queue, budget governor`.

### Task 9: Runner with the local driver, end to end

**Files:**
- Create: `site/lib/runner/driver.ts`, `site/lib/runner/local.ts`, `site/lib/runner/run.ts`, `site/lib/runner/record.ts`, `site/app/api/runner/kick/route.ts`, `site/tests/runner.e2e.test.ts`, `site/scripts/seed.ts`

**Interfaces:**
- Consumes: Tasks 3, 6 and 8.
- Produces:
  - `interface Driver { run(files: Map<string, Uint8Array>, timeBoxS: number): Promise<{results: unknown, replays: Map<string, Uint8Array>, cpuMs: number, sandboxId: string | null}> }`. `files` are paths relative to `/job` (`job.json`, `bots/<id>.zip`).
  - `localDriver(pythonExe)` writes into a temp dir, runs `<python> -m arenabots.ladder_job <dir>` (no `--isolate`), reads the outputs, and measures `cpuMs` as wall time × 3.
  - `runOnce(db, blob, driver, now) -> {ran: boolean, more: boolean}`:
    1. `startRun`.
    2. `claimJobs` within budget (`canRun`): placement jobs expand to 1 check item plus 5 series of 2 seeds; background jobs to 1 series. If the queue is empty and background is allowed, it enqueues up to 20 background pairs per env first.
    3. `reserve` = `(20 + 3*matches) * 3 * 1000` ms.
    4. `driver.run`, then `recordResults` in one transaction, then the replays go to Blob.
    5. `trueUp`, and the run is marked done.
    6. On a driver error, the run is `crashed` and the jobs are released for retry. A quota error from sandbox creation calls `markSpent`.
  - `recordResults(db, run, jobs, results)`:
    - inserts series, matches and rating events;
    - updates ratings and W-D-L;
    - a check `ok:false` sets the version `failed` with the `checkReport`;
    - a placement whose series all finished sets the version `active`, retires the previous active version and points `bots.activeVersionId` at it;
    - skipped series go back to the queue (`attempts` unchanged).
  - `POST /api/runner/kick` (secret header):
    - calls `runOnce` with `sandboxDriver()` in production, or with `localDriver` when `RUNNER_DRIVER=local`;
    - if `more`, schedules another kick with `after()`;
    - `export const maxDuration = 300`.
  - `npx tsx scripts/seed.ts` upserts the system user `arenabots` and, for each env in `envs.json`, its `environments` row plus one house bot per `house_bots` entry (`isHouse`, `houseRef: "house:<n>"`, one version `active` at default rating, no blob). It is idempotent.

- [ ] **Step 1: Write the failing tests** `runner.e2e.test.ts`. It uses the real Python harness through `localDriver(<repo>/.venv/Scripts/python or bin/python)`, PGlite and the memory blob; skip if the venv is missing. Seed first.
  - `test_submit_to_active`: submit and finalize a copy of `house/heuristic` as a user bot, then `runOnce` until `more` is false. Expect:
    - the version is `active` with 10 rated games;
    - its replays are in the blob;
    - `bots.activeVersionId` is set.
  - `test_placement_with_crashing_bot_finishes`: a bot that raises in `act` ends `active` with losses. A bot with a syntax error ends `failed` with problems in `checkReport`. Neither is left `placing`.
  - `test_resubmit_retires_previous`.
  - `test_background_runs_when_queue_empty`: after placement, `runOnce` plays background series and match count grows.
  - `test_kick_requires_secret`: 401 without the header.
- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement** the files above.
- [ ] **Step 4: Run** `npx vitest run`. Expected: pass (the e2e takes about a minute).
- [ ] **Step 5: Commit** `feat(site): runner, results recording, kick endpoint`.

### Task 10: Pages and replay serving

**Files:**
- Create: `site/app/page.tsx`, `site/app/env/[env]/page.tsx`, `site/app/bot/[id]/page.tsx`, `site/app/u/[login]/page.tsx`, `site/app/match/[id]/page.tsx`, `site/app/api/replays/[matchId]/route.ts`, `site/lib/queries.ts`, `site/tests/queries.test.ts`, `site/tests/replays.test.ts`, shared layout/nav (sign-in state, link to tokens)

**Interfaces:**
- Consumes: the schema, `envs()`, `usageSummary` and `ordinal`.
- Produces:
  - `queries.ts`:
    - `ladder(db, env)` returns rows `{rank, botId, botName, owner, isHouse, rating: ordinal, mu, sigma, games, wdl, trend}`, active versions only, sorted by ordinal desc. `trend` is the ordinal change over the last 10 rating events.
    - `botPage(db, botId)` returns versions, rating history and recent matches.
    - `userPage(db, login)`.
    - `matchPage(db, id)` returns names, series score, env, `replayAvailable`, and the viewer URL `/viewer/<env>/index.html?replay=/api/replays/<id>`.
    - `featuredMatch(db)`: the latest match between two top-5 bots, else the latest match.
  - Replay route as in Global Constraints; 404 when `replayPath` is null.
  - Pages:
    - `/env/[env]` shows the first `## ` section of `guide_md` rendered as the rules summary, the ladder table, and a status line `N matches today · budget X% used this month` plus `budgetNotice` when set.
    - `/match/[id]` embeds the viewer in a full-width iframe (16:10 on desktop, full width on a phone), with both bots and the series score; an expired replay says so.
    - `/` gives a one-line pitch, the env list and the featured match iframe.
  - No seed appears in any query result type.

- [ ] **Step 1: Write the failing tests.**
  - `queries.test.ts`:
    - ladder ordering by ordinal; retired versions excluded; house flag;
    - `matchPage` result has no `seed` key (check `Object.keys` recursively).
  - `replays.test.ts`:
    - the route returns the gzip bytes with the exact headers;
    - a match with null `replayPath` gets 404.
- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement** the queries, the route and the pages. The style is the builder's call, "fun, readable, phone-friendly", reusing the viewer's palette from `style.css`.
- [ ] **Step 4: Run** `npx vitest run && npm run build`. Expected: pass.
- [ ] **Step 5: Drive it in Chrome.**
  1. Start `npm run dev` with `RUNNER_DRIVER=local`, `DATABASE_URL` pointing at a local PGlite-backed file or a Neon dev branch, and a memory/dev blob.
  2. Seed, then submit a bot via the CLI with `ARENABOTS_URL=http://localhost:3000`, and kick.
  3. Open `/env/<env>` and `/match/<id>` at desktop width and at 390 px (check `innerWidth` after resizing). The replay must play and the ladder must show the bot.
  4. Stop the dev server afterwards.
- [ ] **Step 6: Commit** `feat(site): ladder, bot, user and match pages; replay route`.

### Task 11: Sandbox driver, snapshot, crons, heartbeat and retention

**Files:**
- Create: `site/lib/runner/sandbox.ts`, `site/scripts/build-runner-snapshot.ts`, `site/app/api/cron/daily/route.ts`, `site/lib/retention.ts`, `site/tests/retention.test.ts`, `site/vercel.json`, `.github/workflows/heartbeat.yml`

**Interfaces:**
- Produces:
  - `sandboxDriver()` implements `Driver` with `@vercel/sandbox`:
    1. `Sandbox.create({ source: {type: "snapshot", snapshotId: RUNNER_SNAPSHOT_ID}, networkPolicy: "deny-all", resources: {vcpus: 4}, timeout: (timeBoxS + 90) s })`.
    2. `writeFiles` under `/job`, with `job.json` mode 0600.
    3. `runCommand` with `sudo python3 -m arenabots.ladder_job /job --isolate`.
    4. Read `results.json` and the `replays/*`; `cpuMs` from the sandbox's `activeCpuDurationMs` (or the closest field the SDK exposes).
    5. Always stop the sandbox in `finally`.
    
    It throws `QuotaError` when creation fails for quota or limit reasons.
  - `build-runner-snapshot.ts` (run locally with `VERCEL_TOKEN`, `VERCEL_TEAM_ID`, `VERCEL_PROJECT_ID`):
    1. Create a sandbox with network on (Python runtime image).
    2. Upload `packages/arenabots` and every `packages/arenabots-*` as tarballs.
    3. `pip install` them plus `onnxruntime` into the system Python, and create the users `arena0` and `arena1` (no login shell, no home write outside `/job/work`).
    4. Run `python3 -m pytest` on the SDK's `test_run_as.py` as root, so the POSIX run-as and rlimit tests really run.
    5. Snapshot with expiration 0 and tags `{envs, pkgHash}`, then print the id.
    6. Record one creation and the build's CPU time in `budgetMonths` when `DATABASE_URL` is set.
  - `retention.prune(db, blob, now)` deletes background replays beyond the latest 20 per version and nulls their `replayPath`; placement replays are never deleted.
  - `/api/cron/daily` (Bearer `CRON_SECRET`) runs `prune` and then one `runOnce` kick. `vercel.json` sets the daily cron at `0 6 * * *`.
  - `heartbeat.yml`:
    - runs `on: schedule: cron: "*/30 * * * *"` and on `workflow_dispatch`;
    - `curl -fsS -X POST -H "x-kick-secret: ${{ secrets.KICK_SECRET }}" "${{ vars.ARENABOTS_URL }}/api/runner/kick"`;
    - `timeout-minutes: 2`.

- [ ] **Step 1: Write the failing test** `retention.test.ts`: with 25 background and 3 placement matches for one version, `prune` keeps 20 background and all 3 placement replays, and nulls the rest.
- [ ] **Step 2: Run it.** Expected: FAIL.
- [ ] **Step 3: Implement** the files above. The sandbox driver is checked against the real service in Task 12.
- [ ] **Step 4: Run** `npx vitest run && npm run build`. Expected: pass.
- [ ] **Step 5: Commit** `feat(site): sandbox driver, snapshot builder, crons, heartbeat, retention`.

### Task 12: Owner setup, deploy and acceptance (the controller does this, with the owner)

**Files:**
- Create: `packages/arenabots/tests/bots/probe/agent.py`, `site/scripts/probe-sandbox.ts`
- Modify: `README.md` (site and runner operations), `docs/superpowers/specs/2026-12-02-arenabots-phase-2-design.md` (the "verify at build time" answers)

- [ ] **Step 1: Owner setup.** Ask the owner to create:
  - a GitHub OAuth app (callback `https://arenabots.vercel.app/api/auth/callback/github`);
  - a Vercel project `arenabots` rooted at `site/`, with Neon Postgres and a private Blob store attached;
  - `KICK_SECRET` (also set as a GitHub Actions secret, plus the repo variable `ARENABOTS_URL`).
  
  The controller sets the remaining env vars: `AUTH_*`, `CRON_SECRET`, `RUNNER_SNAPSHOT_ID` and the allowance defaults.
- [ ] **Step 2: Verify the build-time facts** and record each in the spec's section 6:
  - Hobby function max duration (adjust `maxDuration` and the time box if it is under 300);
  - snapshot billing;
  - the 4-vCPU option;
  - the Blob client upload from Python (`arenabots submit` against production);
  - OpenSkill draws.
- [ ] **Step 3: Build the snapshot**, then run the migrations and seed against Neon.
- [ ] **Step 4: Write the hostile probe and run it in the real sandbox.**
  - The probe bot `probe/agent.py`, in `reset`, attempts each of the following and prints one line `PROBE <name> BLOCKED|OPEN` per attempt to its log:
    - opening a TCP connection to 1.1.1.1:443;
    - DNS lookup of `example.com`;
    - reading `/job/job.json`;
    - listing and reading `/job/work/arena1/bot`;
    - writing `/job/x`;
    - reading `/proc/1/environ`;
    - forking 200 processes;
    - allocating 3 GiB.
  - `probe-sandbox.ts` runs one series (probe vs `house:random`) through `sandboxDriver`, reads the probe's log out of the sandbox before stopping it, and fails unless every line says `BLOCKED`.
  - Expected: all `BLOCKED`.
- [ ] **Step 5: Deploy** to production, set the GitHub heartbeat live, then trigger `workflow_dispatch` once. Expected: the workflow succeeds and a run appears in `runs`.
- [ ] **Step 6: Owner acceptance (spec section 1).**
  1. The owner signs in, creates a token, and submits a bot from a fresh terminal.
  2. It is `active` within 10 minutes.
  3. Its matches play on a phone.
  4. Background matches appear after the next heartbeat.
  5. The env page shows the budget line.
- [ ] **Step 7: Commit** `docs: phase 2 operations and verified limits`, then open the PR, wait for the Codex review and triage it.
