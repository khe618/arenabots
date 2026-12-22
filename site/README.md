# Arenabots site

The public bot ladder: a Next.js app on Vercel with a Neon Postgres database and a private
Vercel Blob store. Users sign in with GitHub, create an API token, and submit bots with the
`arenabots` CLI. A runner plays placement and background series in a Vercel Sandbox (no
network, restored from a prebuilt snapshot), rates them, and stores replays in Blob.

Moving parts:

- `app/` - pages (ladder, bot, match, user) and API routes: submissions, `/api/runner/kick`
  (one runner pass, chained while work remains), `/api/cron/daily` (replay retention + a kick),
  `/api/replays/[matchId]`.
- `lib/runner/` - the runner: plan a job, run it through a driver (`sandbox.ts` in production,
  `local.ts` in development), record results, upload replays.
- `scripts/` - `migrate.ts`, `seed.ts`, `build-runner-snapshot.ts`.
- `../.github/workflows/heartbeat.yml` - kicks the runner every 30 minutes.

## Local development

No external services are needed: without `DATABASE_URL` the site uses a PGlite database in
`site/.pglite` (migrated on first use), and without `BLOB_READ_WRITE_TOKEN` an in-memory blob
store (uploads go to `/api/dev/blob-upload`). Neither fallback is allowed on Vercel or under
`NODE_ENV=production`.

```bash
# once, from the repo root: the Python packages the local runner uses
python -m venv .venv && .venv/Scripts/pip install -e packages/arenabots -e packages/arenabots-<env>  # every env package

cd site
npm install
npm run db:seed                         # system user, environments, house bots (idempotent)
```

Create `site/.env.local`:

```bash
AUTH_SECRET=<any random string>         # npx auth secret
AUTH_GITHUB_ID=<OAuth app client id>    # callback: http://localhost:3000/api/auth/callback/github
AUTH_GITHUB_SECRET=<OAuth app secret>
KICK_SECRET=dev-kick
RUNNER_DRIVER=local                     # run matches as a local subprocess (no isolation; dev only)
```

Then `npm run dev`. To play queued work, kick the runner:

```bash
curl -X POST -H "x-kick-secret: dev-kick" http://localhost:3000/api/runner/kick
```

Point the CLI at the dev server with `ARENABOTS_URL=http://localhost:3000`.

Tests: `npx vitest run` (the runner end-to-end test needs the repo `.venv`), `npx tsc --noEmit`,
`npm run lint`.

## Environment variables

| Variable | Where | What |
| --- | --- | --- |
| `DATABASE_URL` | Vercel, scripts | Neon Postgres connection string (pooled is fine). Required in production. |
| `BLOB_READ_WRITE_TOKEN` | Vercel | Private Vercel Blob store token (set by connecting a Blob store to the project). Required in production. |
| `AUTH_SECRET` | Vercel | Auth.js secret (`npx auth secret`). |
| `AUTH_GITHUB_ID`, `AUTH_GITHUB_SECRET` | Vercel | GitHub OAuth app. Callback URL: `https://<domain>/api/auth/callback/github`. |
| `AUTH_URL` | only off Vercel | Auth.js infers the URL on Vercel; set it when self-hosting behind a proxy. |
| `KICK_SECRET` | Vercel, GitHub | Shared secret for `POST /api/runner/kick` (`x-kick-secret` header). Without it nothing kicks the runner. |
| `CRON_SECRET` | Vercel | Vercel sends it as `Authorization: Bearer` to `/api/cron/daily` (`vercel.json`, 06:00 UTC). |
| `RUNNER_SNAPSHOT_ID` | Vercel | Sandbox snapshot built by `scripts/build-runner-snapshot.ts`. Without it (and without `RUNNER_DRIVER=local`) the kick route answers 503. |
| `RUNNER_DRIVER` | dev only | `local` runs the harness as a local subprocess. Refused on Vercel / in production. |
| `RUNNER_PYTHON` | dev only | Python for the local driver (default: the repo `.venv`). |
| `SITE_URL` | Vercel | Public base URL (e.g. `https://arenabots.example`) that runner kicks are sent to. Defaults to `https://$VERCEL_PROJECT_PRODUCTION_URL`; in development, the request's origin. Set it when using a custom domain or preview deployments. |
| `SANDBOX_CPU_MS_MONTH` | Vercel | Monthly sandbox CPU allowance in ms (default 18,000,000 = 5 CPU-hours). |
| `SANDBOX_CREATIONS_MONTH` | Vercel | Monthly sandbox creations allowance (default 5000). |
| `VERCEL_TOKEN`, `VERCEL_TEAM_ID`, `VERCEL_PROJECT_ID` | snapshot build | Credentials for `build-runner-snapshot.ts` when run outside Vercel. |

GitHub repository settings for the heartbeat workflow:

- secret `KICK_SECRET` - the same value as on Vercel;
- variable `ARENABOTS_URL` - the production URL, e.g. `https://arenabots.example` (no trailing slash).

## Deploying

1. **Create the stores.** A Neon database and a private Blob store, both connected to the Vercel
   project (this sets `DATABASE_URL` and `BLOB_READ_WRITE_TOKEN`). Set the other variables above.
2. **Migrate and seed** from your machine, against the production database:
   ```bash
   cd site
   DATABASE_URL=<neon url> npm run db:migrate
   DATABASE_URL=<neon url> npm run db:seed
   ```
   Re-run both after any schema change or new environment (both are idempotent).
3. **Build the runner snapshot** (installs the Python packages into a sandbox, runs the POSIX
   isolation tests as root, snapshots it):
   ```bash
   VERCEL_TOKEN=... VERCEL_TEAM_ID=... VERCEL_PROJECT_ID=... DATABASE_URL=<neon url> \
     npx tsx scripts/build-runner-snapshot.ts
   ```
   It prints the snapshot id and whether per-bot cgroups are available.
4. **Set `RUNNER_SNAPSHOT_ID`** to that id in the Vercel project (Production).
5. **Deploy** (`vercel --prod`, or push to the production branch). Then set the GitHub secret and
   variable for the heartbeat, and check one kick:
   ```bash
   curl -X POST -H "x-kick-secret: $KICK_SECRET" https://<domain>/api/runner/kick   # 202
   ```

Rebuild the snapshot (steps 3-4) whenever `packages/` changes: when an environment's version in
the site differs from the snapshot's, the harness refuses the job, the runner releases the jobs
without charging them, stops chaining kicks, and logs `the runner snapshot is stale - rebuild it`.
