import { afterEach, describe, expect, it, vi } from "vitest";
import { handleKick } from "@/lib/runner/kick";

afterEach(() => vi.restoreAllMocks());

const req = (secret?: string) =>
  new Request("https://site.test/api/runner/kick", { method: "POST", headers: secret ? { "x-kick-secret": secret } : {} });

function deps(over: Partial<Parameters<typeof handleKick>[1]> = {}) {
  const scheduled: (() => Promise<void>)[] = [];
  const d = {
    secret: "s3cret",
    hasDriver: true,
    schedule: (fn: () => Promise<void>) => void scheduled.push(fn),
    run: vi.fn(async () => ({ ran: true, more: false })),
    kick: vi.fn(async () => {}),
    ...over,
  };
  return { d, scheduled };
}

describe("handleKick", () => {
  it("401 without or with a wrong secret, and schedules nothing", async () => {
    for (const r of [req(), req("nope")]) {
      const { d, scheduled } = deps();
      const res = handleKick(r, d);
      expect(res.status).toBe(401);
      expect(scheduled).toHaveLength(0);
    }
    const { d } = deps({ secret: undefined });
    expect(handleKick(req("s3cret"), d).status).toBe(401);
  });

  it("503 when no driver is configured", () => {
    const { d, scheduled } = deps({ hasDriver: false });
    expect(handleKick(req("s3cret"), d).status).toBe(503);
    expect(scheduled).toHaveLength(0);
  });

  it("returns 202 at once and runs the work after the response", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const run = vi.fn(async () => {
      await gate;
      return { ran: true, more: false };
    });
    const { d, scheduled } = deps({ run });
    const res = handleKick(req("s3cret"), d);
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ accepted: true });
    expect(run).not.toHaveBeenCalled();
    expect(scheduled).toHaveLength(1);
    const done = scheduled[0]();
    expect(run).toHaveBeenCalledTimes(1);
    release();
    await done;
    expect(d.kick).not.toHaveBeenCalled();
  });

  it("chains the next kick inside the deferred work when more remains", async () => {
    const { d, scheduled } = deps({ run: vi.fn(async () => ({ ran: true, more: true })) });
    handleKick(req("s3cret"), d);
    await scheduled[0]();
    expect(d.kick).toHaveBeenCalledWith("https://site.test", "s3cret");
  });

  it("chains to SITE_URL, never to the request's host, when configured", async () => {
    vi.stubEnv("SITE_URL", "https://arenabots.example");
    try {
      const { d, scheduled } = deps({ run: vi.fn(async () => ({ ran: true, more: true })) });
      handleKick(req("s3cret"), d);
      await scheduled[0]();
      expect(d.kick).toHaveBeenCalledWith("https://arenabots.example", "s3cret");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("does not chain in production without a configured base", async () => {
    vi.stubEnv("SITE_URL", "");
    vi.stubEnv("VERCEL_PROJECT_PRODUCTION_URL", "");
    vi.stubEnv("VERCEL", "1");
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const { d, scheduled } = deps({ run: vi.fn(async () => ({ ran: true, more: true })) });
      handleKick(req("s3cret"), d);
      await scheduled[0]();
      expect(d.kick).not.toHaveBeenCalled();
      expect(err).toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("logs and swallows a failure in the deferred work", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const { d, scheduled } = deps({ run: vi.fn(async () => Promise.reject(new Error("boom"))) });
    handleKick(req("s3cret"), d);
    await expect(scheduled[0]()).resolves.toBeUndefined();
    expect(err).toHaveBeenCalled();
    expect(d.kick).not.toHaveBeenCalled();
  });
});

describe("POST /api/runner/kick", () => {
  it("returns 202 and hands the run to after() without awaiting it", async () => {
    const deferred: (() => unknown)[] = [];
    vi.resetModules();
    vi.doMock("next/server", () => ({ after: (fn: () => unknown) => void deferred.push(fn) }));
    const runOnce = vi.fn(async () => ({ ran: true, more: false }));
    vi.doMock("@/lib/runner/run", () => ({ runOnce }));
    vi.doMock("@/lib/db", () => ({ getDb: async () => ({}) }));
    vi.stubEnv("KICK_SECRET", "k");
    vi.stubEnv("RUNNER_DRIVER", "local");
    try {
      const { POST } = await import("@/app/api/runner/kick/route");
      const res = await POST(new Request("http://x/api/runner/kick", { method: "POST", headers: { "x-kick-secret": "k" } }));
      expect(res.status).toBe(202);
      expect(runOnce).not.toHaveBeenCalled();
      expect(deferred).toHaveLength(1);
      await deferred[0]();
      expect(runOnce).toHaveBeenCalledTimes(1);
    } finally {
      vi.doUnmock("next/server");
      vi.doUnmock("@/lib/runner/run");
      vi.doUnmock("@/lib/db");
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  });
});
