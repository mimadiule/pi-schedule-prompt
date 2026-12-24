import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CronStorage } from "../src/storage.js";
import { withStoreLock } from "../src/storage-lock.js";
import type { CronJob } from "../src/types.js";

vi.mock("@oh-my-pi/pi-coding-agent", () => ({
  getAgentDir: () => process.env.PI_CODING_AGENT_DIR ?? "/tmp/agent",
}));
vi.mock("@oh-my-pi/pi-utils", () => ({ CONFIG_DIR_NAME: ".omp" }));

function exampleJob(overrides: Partial<CronJob> = {}): CronJob {
  return {
    id: "job-1",
    name: "demo",
    schedule: "+10s",
    prompt: "do the thing",
    enabled: true,
    type: "once",
    createdAt: new Date().toISOString(),
    runCount: 0,
    ...overrides,
  };
}

describe("withStoreLock", () => {
  let root: string;
  let lockDir: string;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "pi-schedule-lock-")));
    lockDir = join(root, "store.json.lock");
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("creates the lock, runs the body, and releases it", () => {
    const result = withStoreLock(lockDir, () => {
      expect(existsSync(lockDir)).toBe(true);
      return 42;
    });
    expect(result).toBe(42);
    expect(existsSync(lockDir)).toBe(false);
  });

  it("releases the lock when the body throws", () => {
    expect(() =>
      withStoreLock(lockDir, () => {
        throw new Error("boom");
      }),
    ).toThrow("boom");
    expect(existsSync(lockDir)).toBe(false);
  });

  it("times out instead of entering while a fresh live lock is held", () => {
    mkdirSync(lockDir, { recursive: true });
    writeFileSync(
      join(lockDir, "owner.json"),
      JSON.stringify({ pid: process.pid, createdAt: Date.now() }),
    );

    expect(() => withStoreLock(lockDir, () => "never", { timeoutMs: 60 })).toThrow(
      /Timed out waiting for schedule store lock/,
    );
    // The holder's lock must be left alone.
    expect(existsSync(lockDir)).toBe(true);
  });

  it("reclaims a lock whose owner process is dead", () => {
    mkdirSync(lockDir, { recursive: true });
    writeFileSync(
      join(lockDir, "owner.json"),
      JSON.stringify({ pid: 2_000_000_000, createdAt: Date.now() }),
    );

    expect(withStoreLock(lockDir, () => "reclaimed", { timeoutMs: 500 })).toBe("reclaimed");
    expect(existsSync(lockDir)).toBe(false);
  });

  it("reclaims a lock older than staleMs even if the recorded pid is alive", () => {
    mkdirSync(lockDir, { recursive: true });
    writeFileSync(
      join(lockDir, "owner.json"),
      JSON.stringify({ pid: process.pid, createdAt: Date.now() - 60_000 }),
    );

    expect(
      withStoreLock(lockDir, () => "reclaimed-by-age", { timeoutMs: 500, staleMs: 1_000 }),
    ).toBe("reclaimed-by-age");
  });

  it("reclaims an orphaned lock directory with no owner file once it is stale", () => {
    mkdirSync(lockDir, { recursive: true });

    expect(
      withStoreLock(lockDir, () => "reclaimed-orphan", { timeoutMs: 500, staleMs: 0 }),
    ).toBe("reclaimed-orphan");
  });
});

describe("CronStorage — locked mutations and unique temp files", () => {
  let root: string;
  let agentDir: string;
  let cwd: string;
  let previousAgentDir: string | undefined;

  beforeEach(() => {
    previousAgentDir = process.env.PI_CODING_AGENT_DIR;
    root = realpathSync(mkdtempSync(join(tmpdir(), "pi-schedule-storage-lock-")));
    agentDir = join(root, "agent");
    cwd = join(root, "proj");
    mkdirSync(cwd);
    process.env.PI_CODING_AGENT_DIR = agentDir;
  });

  afterEach(() => {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(root, { recursive: true, force: true });
  });

  it("writes through a unique temp file, not a shared fixed `.tmp` path", () => {
    const storage = new CronStorage(cwd);
    // Occupy the fixed legacy temp path with a directory: a fixed-temp writer fails with EISDIR.
    mkdirSync(`${storage.getStorePath()}.tmp`, { recursive: true });

    expect(() => storage.addJob(exampleJob())).not.toThrow();
    expect(storage.getAllJobs().map((j) => j.id)).toEqual(["job-1"]);
  });

  it("leaves no lock directory or temp files behind after mutations", () => {
    const storage = new CronStorage(cwd);
    storage.addJob(exampleJob());
    storage.updateJob("job-1", { prompt: "changed" });
    storage.removeJob("job-1");

    const dir = join(agentDir, "schedule-prompts", "projects");
    const entries = readdirSync(dir);
    expect(entries.filter((e) => e.includes(".lock"))).toEqual([]);
    expect(entries.filter((e) => e.endsWith(".tmp"))).toEqual([]);
    expect(existsSync(storage.getStorePath())).toBe(true);
  });

  it("recovers from a stale lock left by a crashed writer without losing existing jobs", () => {
    const storage = new CronStorage(cwd);
    storage.addJob(exampleJob({ id: "existing", name: "existing" }));
    const lockDir = `${storage.getStorePath()}.lock`;
    mkdirSync(lockDir, { recursive: true });
    writeFileSync(
      join(lockDir, "owner.json"),
      JSON.stringify({ pid: 2_000_000_000, createdAt: Date.now() }),
    );

    storage.addJob(exampleJob({ id: "new", name: "new" }));
    expect(storage.getAllJobs().map((j) => j.id)).toEqual(["existing", "new"]);
    expect(existsSync(lockDir)).toBe(false);
  });

  it("updateJob reads under the lock: an update to one job keeps another job's fields intact", () => {
    const a = new CronStorage(cwd);
    const b = new CronStorage(cwd);
    a.addJob(exampleJob({ id: "j1", name: "one", runCount: 3 }));
    b.addJob(exampleJob({ id: "j2", name: "two" }));

    b.updateJob("j1", { lastStatus: "success" });
    expect(a.getJob("j1")).toMatchObject({ runCount: 3, lastStatus: "success" });
    expect(a.getJob("j2")).toBeDefined();
  });

  it("incrementRunCount increments atomically across storage instances", () => {
    const a = new CronStorage(cwd);
    const b = new CronStorage(cwd);
    a.addJob(exampleJob({ runCount: 0 }));

    expect(a.incrementRunCount("job-1", "2030-01-01T00:00:00.000Z")?.runCount).toBe(1);
    const second = b.incrementRunCount("job-1", "2030-01-01T00:00:00.000Z");
    expect(second?.runCount).toBe(2);
    expect(second?.nextRun).toBe("2030-01-01T00:00:00.000Z");
    expect(a.getJob("job-1")?.runCount).toBe(2);
  });

  it("incrementRunCount returns undefined for an unknown job and writes nothing", () => {
    const storage = new CronStorage(cwd);
    storage.addJob(exampleJob());
    const before = readFileSync(storage.getStorePath(), "utf-8");

    expect(storage.incrementRunCount("missing")).toBeUndefined();
    expect(readFileSync(storage.getStorePath(), "utf-8")).toBe(before);
  });

  it("incrementRunCount leaves nextRun untouched when not supplied", () => {
    const storage = new CronStorage(cwd);
    storage.addJob(exampleJob({ nextRun: "2030-01-01T00:00:00.000Z" }));

    const updated = storage.incrementRunCount("job-1");
    expect(updated?.runCount).toBe(1);
    expect(updated?.nextRun).toBe("2030-01-01T00:00:00.000Z");
  });
});
