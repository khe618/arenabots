import {
  index, uniqueIndex, boolean, integer, jsonb, pgEnum, pgTable, real, text, timestamp, unique, uuid, bigint,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";

const id = () => uuid("id").primaryKey().defaultRandom();
const createdAt = () => timestamp("created_at", { withTimezone: true }).notNull().defaultNow();

export const versionState = pgEnum("version_state", ["uploaded", "queued", "placing", "active", "failed", "retired"]);
export const seriesKind = pgEnum("series_kind", ["placement", "background"]);
export const jobKind = pgEnum("job_kind", ["placement", "background"]);
export const jobState = pgEnum("job_state", ["queued", "claimed", "done", "failed"]);
export const runState = pgEnum("run_state", ["running", "done", "crashed"]);

export const users = pgTable("users", {
  id: id(),
  githubId: bigint("github_id", { mode: "number" }).notNull().unique(),
  login: text("login").notNull(),
  avatarUrl: text("avatar_url"),
  isSystem: boolean("is_system").notNull().default(false),
  createdAt: createdAt(),
  /** Last GitHub sign-in (login refresh): a login another account once held resolves to the newest. */
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const apiTokens = pgTable("api_tokens", {
  id: id(),
  userId: uuid("user_id").notNull().references(() => users.id),
  label: text("label").notNull().default(""),
  tokenHash: text("token_hash").notNull().unique(),
  lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
  revokedAt: timestamp("revoked_at", { withTimezone: true }),
  createdAt: createdAt(),
});

export const environments = pgTable("environments", {
  name: text("name").primaryKey(),
  version: text("version").notNull(),
  config: jsonb("config").notNull().default({}),
  createdAt: createdAt(),
});

export const bots = pgTable("bots", {
  id: id(),
  userId: uuid("user_id").notNull().references(() => users.id),
  env: text("env").notNull(),
  name: text("name").notNull(),
  isHouse: boolean("is_house").notNull().default(false),
  houseRef: text("house_ref"),
  activeVersionId: uuid("active_version_id"),
  createdAt: createdAt(),
}, (t) => [
  // One bot per (user, env) for players; the system user owns several house bots per env.
  uniqueIndex("bots_user_env_unique").on(t.userId, t.env).where(sql`${t.isHouse} = false`),
  uniqueIndex("bots_env_house_ref_unique").on(t.env, t.houseRef).where(sql`${t.isHouse} = true`),
]);

export const botVersions = pgTable("bot_versions", {
  id: id(),
  botId: uuid("bot_id").notNull().references(() => bots.id),
  number: integer("number").notNull(),
  blobPath: text("blob_path"),
  size: integer("size").notNull().default(0),
  sha256: text("sha256"),
  state: versionState("state").notNull().default("uploaded"),
  checkReport: jsonb("check_report"),
  failReason: text("fail_reason"),
  mu: real("mu").notNull().default(25),
  sigma: real("sigma").notNull().default(25 / 3),
  games: integer("games").notNull().default(0),
  wins: integer("wins").notNull().default(0),
  draws: integer("draws").notNull().default(0),
  losses: integer("losses").notNull().default(0),
  createdAt: createdAt(),
}, (t) => [unique("bot_versions_bot_number_unique").on(t.botId, t.number)]);

export const series = pgTable("series", {
  id: id(),
  env: text("env").notNull(),
  envVersion: text("env_version").notNull(),
  kind: seriesKind("kind").notNull(),
  versionA: uuid("version_a").notNull().references(() => botVersions.id),
  versionB: uuid("version_b").notNull().references(() => botVersions.id),
  jobId: uuid("job_id"),
  createdAt: createdAt(),
});

export const matches = pgTable("matches", {
  id: id(),
  seriesId: uuid("series_id").notNull().references(() => series.id),
  k: integer("k").notNull(),
  versionA: uuid("version_a").notNull().references(() => botVersions.id),
  versionB: uuid("version_b").notNull().references(() => botVersions.id),
  seed: integer("seed").notNull(),
  winner: integer("winner"),
  reason: text("reason"),
  swapped: boolean("swapped").notNull().default(false),
  stats: jsonb("stats"),
  botTimeA: real("bot_time_a"),
  botTimeB: real("bot_time_b"),
  forfeitA: boolean("forfeit_a").notNull().default(false),
  forfeitB: boolean("forfeit_b").notNull().default(false),
  replayPath: text("replay_path"),
  envVersion: text("env_version").notNull(),
  replaySchema: text("replay_schema"),
  playedAt: timestamp("played_at", { withTimezone: true }).notNull().defaultNow(),
  createdAt: createdAt(),
});

export const ratingEvents = pgTable("rating_events", {
  id: id(),
  versionId: uuid("version_id").notNull().references(() => botVersions.id),
  matchId: uuid("match_id").notNull().references(() => matches.id),
  muBefore: real("mu_before").notNull(),
  sigmaBefore: real("sigma_before").notNull(),
  mu: real("mu").notNull(),
  sigma: real("sigma").notNull(),
  /** Insert order: created_at and matches.played_at tie inside one run's transaction. */
  seq: bigint("seq", { mode: "number" }).generatedAlwaysAsIdentity(),
  createdAt: createdAt(),
});

export const runs = pgTable("runs", {
  id: id(),
  startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
  finishedAt: timestamp("finished_at", { withTimezone: true }),
  state: runState("state").notNull().default("running"),
  reservedCpuMs: bigint("reserved_cpu_ms", { mode: "number" }).notNull().default(0),
  actualCpuMs: bigint("actual_cpu_ms", { mode: "number" }),
  sandboxId: text("sandbox_id"),
  createdAt: createdAt(),
});

export const jobs = pgTable("jobs", {
  id: id(),
  kind: jobKind("kind").notNull(),
  priority: integer("priority").notNull().default(1),
  env: text("env").notNull(),
  payload: jsonb("payload").notNull().default({}),
  state: jobState("state").notNull().default("queued"),
  attempts: integer("attempts").notNull().default(0),
  /** Times the job went back to the queue because the time box skipped its series. */
  requeues: integer("requeues").notNull().default(0),
  claimedAt: timestamp("claimed_at", { withTimezone: true }),
  runId: uuid("run_id").references(() => runs.id),
  error: text("error"),
  createdAt: createdAt(),
}, (t) => [index("jobs_claim_idx").on(t.state, t.priority, t.createdAt)]);

/**
 * A runner snapshot the harness refused (env versions out of date): no run starts while
 * RUNNER_SNAPSHOT_ID is still this id. Setting a new snapshot id lifts the halt.
 */
export const runnerHalts = pgTable("runner_halts", {
  snapshotId: text("snapshot_id").primaryKey(),
  reason: text("reason").notNull(),
  at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
});

export const budgetMonths = pgTable("budget_months", {
  month: text("month").primaryKey(), // 'YYYY-MM'
  cpuMs: bigint("cpu_ms", { mode: "number" }).notNull().default(0),
  creations: integer("creations").notNull().default(0),
  spentUntilReset: boolean("spent_until_reset").notNull().default(false),
  createdAt: createdAt(),
});
