import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  claimFilePath,
  claimOccurrence,
  claimRoot,
  pruneClaims,
  tryClaim,
} from "../src/claims.js";
import type { CronJob } from "../src/types.js";

vi.mock("@oh-my-pi/pi-coding-agent", () => ({
  getAgentDir: () => process.env.PI_CODING_AGENT_DIR ?? "/tmp/agent",
}));
vi.mock("@oh-my-pi/pi-utils", () => ({ CONFIG_DIR_NAME: ".omp" }));

function job(overrides: Partial<CronJob> = {}): CronJob {
  return {
    id: "job-1",
    name: "demo",
    schedule: "0 * * * * *",
    prompt: "hi",
    enabled: true,
    type: "cron",
    createdAt: new Date().toISOString(),
    runCount: 0,
    singleton: true,
    ...overrides,
  };
}

describe("claims", () => {
  let root: string;
  let cwdA: string;
  let cwdB: string;
  let previousAgentDir: string | undefined;

  beforeEach(() => {
    previousAgentDir = process.env.PI_CODING_AGENT_DIR;
    root = realpathSync(mkdtempSync(join(tmpdir(), "pi-schedule-claims-")));
    process.env.PI_CODING_AGENT_DIR = join(root, "agent");
    cwdA = join(root, "a");
    cwdB = join(root, "b");
    mkdirSync(cwdA);
    mkdirSync(cwdB);
  });

  afterEach(() => {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(root, { recursive: true, force: true });
  });

  it("claimOccurrence aligns interval jobs to epoch boundaries", () => {
    const interval = 60_000;
    const now = 1_700_000_012_345;
    expect(claimOccurrence({ type: "interval", intervalMs: interval }, now)).toBe(
      Math.floor(now / interval) * interval,
    );
    expect(claimOccurrence({ type: "interval", intervalMs: interval }, now + 1)).not.toBe(
      claimOccurrence({ type: "interval", intervalMs: interval }, now + 60_000),
    );
  });

  it("claimOccurrence floors cron ticks to the second", () => {
    expect(claimOccurrence({ type: "cron" }, 1_700_000_012_345)).toBe(1_700_000_012_000);
  });

  it("claimOccurrence for once jobs is derived from the scheduled time, not 'now'", () => {
    const schedule = "2030-01-01T00:00:00.000Z";
    const a = claimOccurrence({ type: "once", schedule }, 1_000);
    const b = claimOccurrence({ type: "once", schedule }, 2_000);
    expect(a).toBe(Date.parse(schedule));
    expect(a).toBe(b);
  });

  it("tryClaim lets exactly one caller win per job occurrence", () => {
    const j = job();
    const at = 1_700_000_012_000;

    expect(tryClaim(cwdA, j, "session-a", at)).toBe(true);
    expect(tryClaim(cwdA, j, "session-b", at)).toBe(false);
    expect(tryClaim(cwdA, j, "session-a", at)).toBe(false);
  });

  it("writes claim metadata under the agent dir, keyed by project and job", () => {
    const j = job();
    const at = 1_700_000_012_000;
    expect(tryClaim(cwdA, j, "session-a", at)).toBe(true);

    const file = claimFilePath(cwdA, j, at);
    expect(file.startsWith(join(process.env.PI_CODING_AGENT_DIR!, "schedule-prompts", "claims"))).toBe(
      true,
    );
    expect(file.startsWith(claimRoot(cwdA))).toBe(true);
    const meta = JSON.parse(readFileSync(file, "utf-8"));
    expect(meta).toMatchObject({ jobId: j.id, sessionId: "session-a", claimedAt: at, pid: process.pid });
  });

  it("allows a new claim for a different occurrence, job, or project", () => {
    const j = job();
    const at = 1_700_000_012_000;
    expect(tryClaim(cwdA, j, "session-a", at)).toBe(true);

    expect(tryClaim(cwdA, j, "session-a", at + 60_000)).toBe(true);
    expect(tryClaim(cwdA, job({ id: "job-2" }), "session-a", at)).toBe(true);
    expect(tryClaim(cwdB, j, "session-a", at)).toBe(true);
  });

  it("fails closed when the claim path cannot be written", () => {
    const j = job();
    const at = 1_700_000_012_000;
    const file = claimFilePath(cwdA, j, at);
    // Occupy the claim file path with a directory so the 'wx' open fails.
    mkdirSync(file, { recursive: true });

    expect(tryClaim(cwdA, j, "session-a", at)).toBe(false);
  });

  it("pruneClaims removes claims older than the retention window and keeps fresh ones", () => {
    const j = job();
    const oldAt = 1_700_000_000_000;
    const newAt = 1_700_000_060_000;
    expect(tryClaim(cwdA, j, "s", oldAt)).toBe(true);
    expect(tryClaim(cwdA, j, "s", newAt)).toBe(true);
    const oldFile = claimFilePath(cwdA, j, oldAt);
    const newFile = claimFilePath(cwdA, j, newAt);
    const now = Date.now();
    const eightDaysAgo = (now - 8 * 24 * 60 * 60 * 1000) / 1000;
    utimesSync(oldFile, eightDaysAgo, eightDaysAgo);

    expect(pruneClaims(cwdA, now)).toBe(1);
    expect(existsSync(oldFile)).toBe(false);
    expect(existsSync(newFile)).toBe(true);
  });

  it("pruneClaims removes hour directories that become empty", () => {
    const j = job();
    const at = Date.parse("2020-01-01T00:00:00.000Z");
    expect(tryClaim(cwdA, j, "s", at)).toBe(true);
    const file = claimFilePath(cwdA, j, at);
    const now = Date.now();
    const eightDaysAgo = (now - 8 * 24 * 60 * 60 * 1000) / 1000;
    utimesSync(file, eightDaysAgo, eightDaysAgo);

    expect(pruneClaims(cwdA, now)).toBe(1);
    // Nothing left under the project's claim root.
    const remaining: string[] = [];
    const walk = (dir: string) => {
      if (!existsSync(dir)) return;
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const p = join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else remaining.push(p);
      }
    };
    walk(claimRoot(cwdA));
    expect(remaining).toEqual([]);
  });

  it("pruneClaims is a no-op when no claims exist", () => {
    expect(pruneClaims(cwdA)).toBe(0);
    expect(existsSync(claimRoot(cwdA))).toBe(false);
  });
});
