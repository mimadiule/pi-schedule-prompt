import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  FAILED_JOB_RETENTION_MS,
  isExpiredFailedJob,
  selectJobsToCleanup,
  sweepExpiredFailedJobs,
} from "../src/cleanup.js";
import { CronStorage } from "../src/storage.js";
import type { CronJob } from "../src/types.js";

vi.mock("@oh-my-pi/pi-coding-agent", () => ({
  getAgentDir: () => process.env.PI_CODING_AGENT_DIR ?? "/tmp/agent",
}));
vi.mock("@oh-my-pi/pi-utils", () => ({ CONFIG_DIR_NAME: ".omp" }));

const NOW = Date.parse("2026-12-24T12:00:00.000Z");
const MIN = 60_000;
const ago = (ms: number) => new Date(NOW - ms).toISOString();

function job(overrides: Partial<CronJob> = {}): CronJob {
  return {
    id: "job-1",
    name: "demo",
    schedule: "0 * * * * *",
    prompt: "hi",
    enabled: false,
    type: "cron",
    createdAt: ago(3 * 60 * MIN),
    runCount: 1,
    ...overrides,
  };
}

describe("isExpiredFailedJob", () => {
  it("retains a failed job for 15 minutes", () => {
    expect(FAILED_JOB_RETENTION_MS).toBe(15 * MIN);
    expect(isExpiredFailedJob(job({ lastStatus: "error", lastRun: ago(14 * MIN) }), NOW)).toBe(false);
  });

  it("expires a disabled failed job once 15 minutes have passed", () => {
    expect(isExpiredFailedJob(job({ lastStatus: "error", lastRun: ago(16 * MIN) }), NOW)).toBe(true);
    expect(isExpiredFailedJob(job({ lastStatus: "error", lastRun: ago(15 * MIN) }), NOW)).toBe(true);
  });

  it("never expires an enabled job (it may still retry)", () => {
    expect(
      isExpiredFailedJob(job({ enabled: true, lastStatus: "error", lastRun: ago(60 * MIN) }), NOW),
    ).toBe(false);
  });

  it("never expires a non-error job", () => {
    expect(isExpiredFailedJob(job({ lastStatus: "success", lastRun: ago(60 * MIN) }), NOW)).toBe(false);
    expect(isExpiredFailedJob(job({ lastStatus: "running", lastRun: ago(60 * MIN) }), NOW)).toBe(false);
    expect(isExpiredFailedJob(job({ lastRun: ago(60 * MIN) }), NOW)).toBe(false);
  });

  it("does not guess when lastRun is missing or unparseable", () => {
    expect(isExpiredFailedJob(job({ lastStatus: "error" }), NOW)).toBe(false);
    expect(isExpiredFailedJob(job({ lastStatus: "error", lastRun: "not-a-date" }), NOW)).toBe(false);
  });
});

describe("selectJobsToCleanup", () => {
  it("removes disabled non-failed jobs immediately", () => {
    const j = job({ enabled: false, lastStatus: "success" });
    expect(selectJobsToCleanup([j], "me", NOW).map((x) => x.id)).toEqual(["job-1"]);
  });

  it("keeps a recently failed disabled job until the retention window passes", () => {
    const recent = job({ id: "recent", lastStatus: "error", lastRun: ago(5 * MIN) });
    const expired = job({ id: "expired", lastStatus: "error", lastRun: ago(20 * MIN) });
    expect(selectJobsToCleanup([recent, expired], "me", NOW).map((x) => x.id)).toEqual(["expired"]);
  });

  it("keeps enabled jobs and foreign-session jobs", () => {
    const enabled = job({ id: "enabled", enabled: true, lastStatus: "error", lastRun: ago(60 * MIN) });
    const foreign = job({
      id: "foreign",
      session: "other",
      lastStatus: "error",
      lastRun: ago(60 * MIN),
    });
    const unbound = job({ id: "unbound", lastStatus: "error", lastRun: ago(60 * MIN) });
    const mine = job({ id: "mine", session: "me", lastStatus: "error", lastRun: ago(60 * MIN) });
    expect(selectJobsToCleanup([enabled, foreign, unbound, mine], "me", NOW).map((x) => x.id)).toEqual(
      ["unbound", "mine"],
    );
  });
});

describe("sweepExpiredFailedJobs", () => {
  let root: string;
  let cwd: string;
  let previousAgentDir: string | undefined;

  beforeEach(() => {
    previousAgentDir = process.env.PI_CODING_AGENT_DIR;
    root = mkdtempSync(join(tmpdir(), "pi-schedule-cleanup-"));
    process.env.PI_CODING_AGENT_DIR = join(root, "agent");
    cwd = join(root, "proj");
    mkdirSync(cwd);
  });

  afterEach(() => {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(root, { recursive: true, force: true });
  });

  it("removes expired failed jobs from storage and scheduler, keeping the rest", () => {
    const storage = new CronStorage(cwd);
    storage.addJob(job({ id: "expired", lastStatus: "error", lastRun: ago(30 * MIN) }));
    storage.addJob(job({ id: "recent", lastStatus: "error", lastRun: ago(2 * MIN) }));
    storage.addJob(job({ id: "ok", lastStatus: "success", lastRun: ago(60 * MIN) }));
    const removedFromScheduler: string[] = [];
    const scheduler = {
      removeJob: (id: string) => removedFromScheduler.push(id),
    };

    const removed = sweepExpiredFailedJobs(storage, scheduler, "me", NOW);

    expect(removed.sort()).toEqual(["expired", "ok"]);
    expect(removedFromScheduler.sort()).toEqual(["expired", "ok"]);
    expect(storage.getAllJobs().map((j) => j.id)).toEqual(["recent"]);
  });
});
