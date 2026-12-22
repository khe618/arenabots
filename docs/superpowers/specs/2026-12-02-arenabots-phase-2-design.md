# Arenabots phase 2: the public ladder (design)

Status: approved by the owner 2026-12-04. This is an addendum to
`2026-11-21-arenabots-design.md` (the main spec), which stays the source of truth
for intent, goals, anti-goals, the ladder rules (section 6), watching (7),
architecture (8) and trust (9). This note records the phase-2 scope and the calls
made for it. Where this note and the main spec differ, this note wins and says why.

## 1. Intent

Phase 1 shipped everything local: SDK, Tanks, CLI (`guide/envs/new/run/eval/check/view`),
viewer, PPO example and guides. Phase 2 puts the ladder online: a player signs in with
GitHub, gets a CLI token, runs `arenabots submit`, and within ~10 minutes their bot has
a provisional rating on a public ladder whose matches can be watched as replays. The
owner wants this to cost $0 on Vercel Hobby and to stay environment-generic.

Phase 2 is done when the owner, from a fresh terminal, can sign in, create a token,
submit a bot, see it placed within 10 minutes, watch its matches on a phone, and see
background matches keep the ladder moving without anyone touching it.

## 2. Scope

**In:**
- Site + API (Next.js on Vercel Hobby) in this repo under `site/`.
- GitHub sign-in, API tokens, profiles.
- CLI `login`, `submit`, `status` in the SDK package.
- Match runner on Vercel Sandbox, with placement, background matchmaking, rating and
  the monthly budget governor.
- Pages: home (minimal), environment + ladder, bot, user, match (replay viewer), tokens, a
  budget/status line.
- House bots on each ladder; replay retention.

**Out (phase 3 or later):**
- Polished landing, docs pages on the site, `llms.txt`.
- PyPI publishing and splitting the packages into a public MIT repo. Until then players
  install from source; phase-2 testing is by the owner.
- Seasons; tooling for bumping an environment version (the schema stores versions so it
  can be added later); a second environment.

## 3. Key decisions

1. **The sandbox has no network at all; the site drives it from outside.**
   - A Vercel function creates the sandbox with `networkPolicy: deny-all`, writes the job
     (bot files, a job description) into it through the Sandbox SDK, runs the job
     command, reads the results and replays back out, and stops it.
   - Rejected: the main spec's design, where the sandbox posts results back with a
     single-use job token.
   - Why: strangers' code gets no egress at all, and there is no callback endpoint to
     protect. "Accept a result once, from the right job" becomes a database update the
     function makes itself.
2. **Sandbox base = a snapshot, built by a script, with no expiry.**
   - `site/scripts/build-runner-snapshot` starts a sandbox with network access, installs
     Python, numpy, onnxruntime, mujoco and the repo's `packages/*`, creates the
     unprivileged bot users, snapshots it, and prints the snapshot id. The id goes in a
     project env var.
   - The script is rerun whenever the packages change; the env version and a package
     hash are recorded in the snapshot's tags.
   - Rejected: a custom container image, which needs a registry push and Docker in the
     loop. The builder may switch to an image if snapshot storage turns out to be billed
     on Hobby.
3. **Many series per sandbox.**
   - Hobby allows 5,000 sandbox creations a month, and a Tanks match takes about 0.6 s
     wall locally. Starting a sandbox costs more than playing a match, so creations run
     out before CPU-hours do.
   - Each "run" therefore takes as many queued series as fit in a time box (default
     ~3 min of play, within the function's max duration).
   - Placement runs are never made to wait for background work to fill the box.
4. **Bots run as separate unprivileged users inside the sandbox.**
   - The job harness (Python, root) is the referee. Each bot host runs as its own user
     (`arena0`, `arena1`), with its directory `0700` and owned by that user, so it cannot
     read the other bot, the job file or the seeds.
   - Each bot process also gets resource limits: memory, process count, file size.
   - This needs a small, generic SDK change: `BotProcess` gains an optional POSIX
     `run_as` user plus rlimits. Local use is unchanged.
   - The sandbox gets 4 vCPUs, because the referee and both bots think at once (AGENTS.md:
     at least 3 cores per match).
5. **Scheduling = a Postgres job queue plus three triggers.**
   - Workers claim jobs with `FOR UPDATE SKIP LOCKED`.
   - Trigger 1: `submit` enqueues a placement job and kicks the runner at once.
   - Trigger 2: a finished run kicks the next one while work and budget remain, using
     `waitUntil` + `fetch` to the kick endpoint with a shared secret.
   - Trigger 3: a GitHub Actions scheduled workflow calls the kick endpoint every 30
     minutes as a heartbeat, about 1,440 Actions minutes a month, under the
     private-repo free 2,000.
   - A Vercel daily cron is a last-resort backup.
   - At most 3 sandboxes run at once.
6. **Ratings = OpenSkill (Weng-Lin), updated per match; the ladder ranks by `mu - 3*sigma`.**
   - It handles draws and uncertainty and has a maintained TypeScript implementation.
   - Rejected: Glicko-2, which needs rating periods and fits a batch-updated ladder
     less well.
   - Each bot version carries its own rating. A new version starts fresh at the default
     and is placed. When it goes active it takes over the bot's ladder slot; old versions
     keep their record and stay viewable.
7. **Storage = Neon Postgres (Drizzle ORM) and one private Vercel Blob store.**
   - Both are attached through the Vercel Marketplace / dashboard.
   - Submissions are private.
   - Replays are public content but live in the same private store. They are served
     through a site route with `Cache-Control: public, immutable`, so the CDN absorbs
     reads and Blob operations stay low.
   - Supabase is out because both of the owner's free projects are taken.
8. **The site knows environments only through generated data.**
   - A build step runs the Python registry and writes `site/envs.json` (per environment:
     name, version, title, house bots, viewer scene file, guide path). It also copies the
     shared viewer and each environment's scene module into `site/public/viewer/`.
   - Database, runner, CLI and site shell code never name an environment. A test like
     phase 1's `test_no_env_leak.py` enforces this for `site/` outside the generated
     files.

9. **Open sign-in from day one (owner decision, 2026-12-04).** Any GitHub account can
   sign in and submit; there is no allowlist. To make that safe:
   - Before the owner tests, the isolation is proven on the real sandbox by a
     hostile-probe bot. It tries to reach the network, read the other bot's files, the job
     file and the seeds, write outside its directory, and fork-bomb. A runner acceptance
     test checks that every attempt fails, and that test is part of the plan.
   - The per-user rate limits (section 4.1) and the budget governor are the abuse
     controls.
10. **One bot per user per environment (builder-check call).** `bots` is unique on
    (user, environment). Each `submit` is a new version of that bot; `--name` only sets
    or renames its display name. No retire action is needed.
11. **House bots are rated like any other bot** (builder-check call). They start active at the default rating (no placement run),
    and with only two of them they are also the first opponents for early players.
    They are flagged `house` on the ladder.

## 4. How it works

### 4.1 Submitting
- `arenabots login --token <t>` (token copied from `/settings/tokens`) stores it in a
  user config file; `ARENABOTS_URL` overrides the site URL. All three new commands are
  non-interactive and take `--json`, like phase 1.
- `arenabots submit <dir> --env <name> [--name <bot>]` uploads the bot:
  1. It runs the local `check` first and refuses on failure.
  2. It zips the directory (cap 20 MB).
  3. It asks the API for an upload. The API checks the token and limits (5 submissions
     per user per environment per day; one active bot per user per environment), creates
     a `bot_version` in state `uploaded`, and returns a Blob client-upload token scoped
     to one pathname and the size cap.
  4. It uploads straight to Blob (function bodies are capped at 4.5 MB) and calls
     `finalize`. Finalize checks the size and hash and enqueues placement.
- `arenabots status [--env <name>]` prints the user's bots: state, rating (provisional
  until placement completes), recent matches with replay URLs, and any check failure
  report.

### 4.2 Placement and background
- **Placement job, run ahead of all background work:**
  1. The server-side check: the same static checks plus one match against the house
     random bot. Failure moves the version to `failed` with the report.
  2. Then 5 series of 2 matches each (sides swapped), against opponents nearest the
     version's current rating, house bots included.
- Each match updates ratings as it is recorded. After placement the version becomes
  `active` and takes the bot's ladder slot; the previous active version becomes
  `retired`.
- **Background jobs:** while budget allows, pick a pair of active bots in the same
  environment:
  - weighted toward the top of the table and toward high `sigma`;
  - opponents within a rating window;
  - avoiding repeat pairs from the last day.
  - Each pair plays a 2-match series.
- **Seeds:** generated server-side with a CSPRNG per series. They are stored with the
  match for audit, never returned by any API or page, and passed only to the root
  referee process.

### 4.3 The runner
- `site/lib/runner/` has a `Driver` interface with two implementations:
  - `sandbox`: the real one.
  - `local`: runs the same job harness as a local Python subprocess, with no isolation.
    It is for development and end-to-end tests.
- The job harness is generic Python in the SDK, `arenabots.ladder_job`:
  - It reads `job.json` (environment, environment version, a list of series: two bot
    directories plus seeds, and check requests).
  - It plays them with the existing referee.
  - It writes `results.json` (per match: winner, end reason, health, stats, bot times,
    forfeits) and one replay file per match.
  - It stops starting new series once the time box is spent; unplayed series go back to
    the queue.
- After each run the function records results and ratings in one transaction, uploads
  replays to Blob, and adds the sandbox's reported active CPU time and one creation to
  the month's meter.

### 4.4 Budget governor
- **Meters:** per calendar month, the sandbox active CPU ms and the number of sandbox
  creations. They are counted pessimistically (builder-check call), because the Hobby
  allowance belongs to the whole Vercel account, not to this project:
  - A run reserves its creation and its time box's worth of CPU when it starts; the
    reservation is trued up to the reported usage when it finishes.
  - Runs that crash keep their reservation.
  - Snapshot builds are metered too.
  - Where Vercel's usage API reports the account's real Sandbox usage, the governor
    uses whichever figure is larger.
  - If sandbox creation fails with a quota error, the governor treats the month as
    spent until it resets.
- **Caps:** 80% of the Hobby allowance (4 CPU-h, 4,000 creations), paced: background
  work may use only up to `cap x fraction of month elapsed + small burst`.
- **Placement** may go up to 95%. Beyond that, submissions are accepted but queue, and
  the site and `status` say so with the reset date. Nothing fails silently; nothing
  bills.
- A small status line on the environment page shows matches today and budget used this
  month.

### 4.5 Pages
- `/`: one-line pitch, the environment list, the latest top-ladder replay.
- `/env/[env]`: rules summary (from the guide), the ladder (rank, bot, owner, rating,
  W-D-L, trend), the budget/status line.
- `/bot/[id]`: versions and their states, rating history, recent matches.
- `/u/[login]`: a user's bots.
- `/match/[id]`: the replay viewer with both bots and the series score. It must play
  smoothly on a phone.
- `/settings/tokens`: create and revoke API tokens. Only a hash is stored; the token
  is shown once.
- Visual style: the builder's call, within "fun, readable, phone-friendly"; reuse the
  phase-1 viewer look.

### 4.6 Data model (shape, not schema)
- **Accounts:** `users` (GitHub id, login, avatar); `api_tokens` (hash, user, label,
  last used, revoked).
- **Environments:** `environments` (name, live version, config JSON).
- **Bots:** `bots` (user, environment, name, active version); `bot_versions` (blob path,
  hash, size, state, check report JSON, rating mu/sigma, games, W-D-L).
- **Play:** `series` and `matches` (versions on each side, seed, winner, reason,
  environment-defined stats JSON, replay path, env version, replay schema version);
  `rating_events` (for history).
- **Running:** `jobs` (kind, priority, payload JSON, state, attempts, claimed_at);
  `budget_months`.
- Environment-specific data only ever lives in JSON columns.
- House bots are `bots` owned by a system user and flagged `house`; their files come
  from the snapshot's installed packages, not Blob.

### 4.7 Retention
- Keep every placement replay and the latest 20 background replays per bot version.
- A daily Vercel cron prunes older ones (the match row stays and says the replay
  expired).

## 5. Owner setup (asked for when the plan reaches it)
- A GitHub OAuth app (callback on the Vercel domain).
- A Vercel project `arenabots` with Neon Postgres and a private Blob store attached.
- Sandbox access on the project.
- A secret for the kick endpoint, also set as a GitHub Actions secret.

## 6. Verify at build time
- Hobby function max duration, which sets the time box.
- Whether snapshot storage is billed on Hobby.
- Sandbox vCPU/memory options on Hobby.
- Whether Blob client uploads work from Python over plain HTTP. Fallback: chunked
  uploads of 4 MB or less through the API.
- The OpenSkill TypeScript package's draw handling.

## 7. Left to the builder
- Table and column names, migrations, API route shapes.
- The exact matchmaking weights, rating window and time box.
- Rlimit values.
- The visual design.
- Test tooling: vitest for site logic, pytest for the harness, an end-to-end run using
  the `local` driver, and a Chrome pass of the pages on phone and desktop widths.
