import { afterEach, describe, expect, it, vi } from "vitest";
import { driverFromEnv } from "@/lib/runner/from-env";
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
  it("is null without a snapshot id or with an unknown driver", () => {
    vi.stubEnv("RUNNER_DRIVER", "");
    vi.stubEnv("RUNNER_SNAPSHOT_ID", "");
    expect(driverFromEnv()).toBeNull();
    vi.stubEnv("RUNNER_DRIVER", "other");
    vi.stubEnv("RUNNER_SNAPSHOT_ID", "snap_1");
    expect(driverFromEnv()).toBeNull();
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
