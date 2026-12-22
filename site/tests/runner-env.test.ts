import { afterEach, describe, expect, it, vi } from "vitest";
import { driverFromEnv } from "@/lib/runner/from-env";
import { kickBase } from "@/lib/runner/kick";
import { getBlob } from "@/lib/blob";
import { bearerOk, secretOk } from "@/lib/secret";

afterEach(() => vi.unstubAllEnvs());

describe("driverFromEnv", () => {
  it("uses the local driver when RUNNER_DRIVER=local", () => {
    vi.stubEnv("RUNNER_DRIVER", "local");
    vi.stubEnv("RUNNER_PYTHON", "/nope/python");
    expect(driverFromEnv()).toMatchObject({ kind: "local" });
  });
  it("uses the sandbox driver when RUNNER_DRIVER is unset and a snapshot is configured", () => {
    vi.stubEnv("RUNNER_DRIVER", "");
    vi.stubEnv("RUNNER_SNAPSHOT_ID", "snap_1");
    expect(driverFromEnv()).toMatchObject({ kind: "sandbox" });
  });
  it("refuses the local driver in production", () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubEnv("RUNNER_DRIVER", "local");
    vi.stubEnv("NODE_ENV", "production");
    expect(driverFromEnv()).toBeNull();
    vi.stubEnv("NODE_ENV", "test");
    vi.stubEnv("VERCEL", "1");
    expect(driverFromEnv()).toBeNull();
    err.mockRestore();
  });
  it("is null without a snapshot id or with an unknown driver", () => {
    vi.stubEnv("RUNNER_DRIVER", "");
    vi.stubEnv("RUNNER_SNAPSHOT_ID", "");
    expect(driverFromEnv()).toBeNull();
    vi.stubEnv("RUNNER_DRIVER", "other");
    vi.stubEnv("RUNNER_SNAPSHOT_ID", "snap_1");
    expect(driverFromEnv()).toBeNull();
  });
});

describe("getBlob", () => {
  it("refuses the in-memory store in production without BLOB_READ_WRITE_TOKEN", () => {
    vi.stubEnv("BLOB_READ_WRITE_TOKEN", "");
    vi.stubEnv("NODE_ENV", "production");
    expect(() => getBlob()).toThrow("BLOB_READ_WRITE_TOKEN is not set");
    vi.stubEnv("NODE_ENV", "test");
    vi.stubEnv("VERCEL", "1");
    expect(() => getBlob()).toThrow("BLOB_READ_WRITE_TOKEN is not set");
    vi.stubEnv("VERCEL", "");
    expect(getBlob()).toBeTruthy();
  });
});

describe("kickBase", () => {
  it("uses SITE_URL, else the Vercel production URL, else (dev only) the request origin", () => {
    vi.stubEnv("SITE_URL", "");
    vi.stubEnv("VERCEL_PROJECT_PRODUCTION_URL", "");
    vi.stubEnv("VERCEL", "");
    expect(kickBase("http://localhost:3000/api/x?y")).toBe("http://localhost:3000");
    vi.stubEnv("VERCEL", "1");
    expect(kickBase("https://evil.test/api/x")).toBeNull();
    vi.stubEnv("VERCEL_PROJECT_PRODUCTION_URL", "arenabots.example");
    expect(kickBase("https://evil.test/api/x")).toBe("https://arenabots.example");
    vi.stubEnv("SITE_URL", "https://site.example");
    expect(kickBase("https://evil.test/api/x")).toBe("https://site.example");
  });
});

describe("secrets", () => {
  it("secretOk compares exactly and refuses empty values", () => {
    expect(secretOk("abc", "abc")).toBe(true);
    expect(secretOk("abd", "abc")).toBe(false);
    expect(secretOk("abc", undefined)).toBe(false);
    expect(secretOk(null, "abc")).toBe(false);
    expect(secretOk("", "")).toBe(false);
  });
  it("bearerOk needs 'Bearer <secret>'", () => {
    expect(bearerOk("Bearer s3", "s3")).toBe(true);
    expect(bearerOk("s3", "s3")).toBe(false);
    expect(bearerOk("Bearer s4", "s3")).toBe(false);
    expect(bearerOk(null, "s3")).toBe(false);
    expect(bearerOk("Bearer ", "")).toBe(false);
  });
});
