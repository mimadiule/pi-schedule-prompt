import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CronJob } from "../src/types.js";

vi.mock("@oh-my-pi/pi-coding-agent", () => ({
  getAgentDir: () => process.env.PI_CODING_AGENT_DIR ?? "/tmp/agent",
}));
vi.mock("@oh-my-pi/pi-utils", () => ({ CONFIG_DIR_NAME: ".omp" }));
vi.mock("../src/subagent.js", () => ({ runSubagentOnce: vi.fn() }));
vi.mock("../src/claims.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/claims.js")>();
  return {
    ...actual,
    tryClaim: vi.fn(() => true),
    pruneClaims: vi.fn(() => 0),
  };
});

import { pruneClaims, tryClaim } from "../src/claims.js";
import { CronScheduler } from "../src/scheduler.js";
import { runSubagentOnce } from "../src/subagent.js";

const mockTryClaim = vi.mocked(tryClaim);
const mockPruneClaims = vi.mocked(pruneClaims);
const mockRunSubagentOnce = vi.mocked(runSubagentOnce);

function makeStorage(seedJobs: CronJob[] = []) {
  const jobs = new Map<string, CronJob>(seedJobs.map((j) => [j.id, j]));
  return {
    hasJobWithName: (name: string) => Array.from(jobs.values()).some((j) => j.name === name),
    addJob: (job: CronJob) => jobs.set(job.id, { ...job }),
    removeJob: (id: string) => jobs.delete(id),
    updateJob: (id: string, partial: Partial<CronJob>) => {
      const job = jobs.get(id);
      if (!job) return false;
      Object.assign(job, partial);
      return true;
    },
    incrementRunCount: (id: string, nextRun?: string) => {
      const job = jobs.get(id);
      if (!job) return undefined;
      job.runCount = (job.runCount ?? 0) + 1;
      if (nextRun !== undefined) job.nextRun = nextRun;
      return job;
    },
    getJob: (id: string) => jobs.get(id),
    getAllJobs: () => Array.from(jobs.values()),
    getStorePath: () => ":memory:",
  } as any;
}

function makePi() {
  return {
    sendMessage: vi.fn(),
    sendUserMessage: vi.fn(),
    events: { emit: vi.fn(), on: vi.fn() },
  } as any;
}

function makeCtx(opts: { sessionId?: string; hasUI?: boolean; cwd?: string } = {}) {
  return {
    cwd: opts.cwd ?? "/tmp/proj",
    hasUI: opts.hasUI ?? false,
    ui: { notify: vi.fn() },
    modelRegistry: { find: () => undefined, getAvailable: () => [] },
    sessionManager: { getSessionId: () => opts.sessionId ?? "session-a" },
  } as any;
}

function singletonJob(overrides: Partial<CronJob> = {}): CronJob {
  return {
    id: "job-s",
    name: "shared-singleton",
    schedule: "60s",
    intervalMs: 60_000,
    prompt: "tick",
    enabled: true,
    type: "interval",
    createdAt: new Date().toISOString(),
    runCount: 0,
    singleton: true,
    ...overrides,
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 4000, stepMs = 10): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for condition");
    await new Promise((r) => setTimeout(r, stepMs));
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("CronScheduler — singleton claims", () => {
  beforeEach(() => {
    mockTryClaim.mockReset();
    mockTryClaim.mockReturnValue(true);
    mockPruneClaims.mockReset();
    mockPruneClaims.mockReturnValue(0);
    mockRunSubagentOnce.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("start() prunes old claims for this project", () => {
    const scheduler = new CronScheduler(makeStorage(), makePi(), makeCtx());
    scheduler.start();
    expect(mockPruneClaims).toHaveBeenCalledWith("/tmp/proj");
    void scheduler.stop();
  });

  it("a TUI session claims and runs immediately", async () => {
    const job = singletonJob({ intervalMs: 50, schedule: "50ms" });
    const storage = makeStorage([job]);
    const pi = makePi();
    const scheduler = new CronScheduler(storage, pi, makeCtx({ hasUI: true }));
    scheduler.start();
    try {
      await waitFor(() => pi.sendUserMessage.mock.calls.length > 0, 2000);
      expect(mockTryClaim).toHaveBeenCalledTimes(1);
      const [cwd, claimedJob, sessionId] = mockTryClaim.mock.calls[0];
      expect(cwd).toBe("/tmp/proj");
      expect(claimedJob.id).toBe("job-s");
      expect(sessionId).toBe("session-a");
      expect(pi.sendUserMessage).toHaveBeenCalledWith("tick", { deliverAs: "followUp" });
      expect(storage.getJob("job-s").runCount).toBeGreaterThanOrEqual(1);
    } finally {
      await scheduler.stop();
    }
  });

  it("a lost claim skips execution entirely (no prompt, no storage stats)", async () => {
    mockTryClaim.mockReturnValue(false);
    const job = singletonJob({ type: "once", schedule: new Date(Date.now() + 300).toISOString() });
    const storage = makeStorage([job]);
    const pi = makePi();
    const scheduler = new CronScheduler(storage, pi, makeCtx({ hasUI: true }));
    scheduler.start();
    try {
      await waitFor(() => mockTryClaim.mock.calls.length > 0, 3000);
      await sleep(100);
      expect(pi.sendUserMessage).not.toHaveBeenCalled();
      expect(pi.sendMessage).not.toHaveBeenCalled();
      expect(storage.getJob("job-s").runCount).toBe(0);
      expect(storage.getJob("job-s").lastStatus).toBeUndefined();
      // A one-shot loser never disables the job out from under the winner.
      expect(storage.getJob("job-s").enabled).toBe(true);
    } finally {
      await scheduler.stop();
    }
  });

  it("a one-shot winner runs and disables the job", async () => {
    const job = singletonJob({ type: "once", schedule: new Date(Date.now() + 300).toISOString() });
    const storage = makeStorage([job]);
    const pi = makePi();
    const scheduler = new CronScheduler(storage, pi, makeCtx({ hasUI: true }));
    scheduler.start();
    try {
      await waitFor(() => storage.getJob("job-s").enabled === false, 4000);
      expect(pi.sendUserMessage).toHaveBeenCalledTimes(1);
      expect(storage.getJob("job-s").runCount).toBe(1);
    } finally {
      await scheduler.stop();
    }
  });

  it("a non-TUI session with preferTui (default) waits ~1.5s before claiming", async () => {
    let claimedAt = 0;
    mockTryClaim.mockImplementation(() => {
      claimedAt = Date.now();
      return true;
    });
    const job = singletonJob({ intervalMs: 50 });
    const storage = makeStorage([job]);
    const pi = makePi();
    const scheduler = new CronScheduler(storage, pi, makeCtx({ hasUI: false }));
    const startedAt = Date.now();
    scheduler.start();
    try {
      await sleep(600);
      expect(mockTryClaim).not.toHaveBeenCalled();
      await waitFor(() => pi.sendUserMessage.mock.calls.length > 0, 3000);
      expect(claimedAt - startedAt).toBeGreaterThanOrEqual(1400);
      expect(claimedAt - startedAt).toBeLessThan(2800);
    } finally {
      await scheduler.stop();
    }
  });

  it("a non-TUI session with singletonPreferTui=false claims immediately", async () => {
    const job = singletonJob({ intervalMs: 50, singletonPreferTui: false });
    const storage = makeStorage([job]);
    const pi = makePi();
    const scheduler = new CronScheduler(storage, pi, makeCtx({ hasUI: false }));
    scheduler.start();
    try {
      await waitFor(() => pi.sendUserMessage.mock.calls.length > 0, 1000);
      expect(mockTryClaim).toHaveBeenCalled();
    } finally {
      await scheduler.stop();
    }
  });

  it("a non-TUI session that loses the claim skips execution", async () => {
    mockTryClaim.mockReturnValue(false);
    const job = singletonJob({ intervalMs: 50, singletonPreferTui: false });
    const storage = makeStorage([job]);
    const pi = makePi();
    const scheduler = new CronScheduler(storage, pi, makeCtx({ hasUI: false }));
    scheduler.start();
    try {
      await waitFor(() => mockTryClaim.mock.calls.length > 0, 2000);
      await sleep(100);
      expect(pi.sendUserMessage).not.toHaveBeenCalled();
      expect(storage.getJob("job-s").runCount).toBe(0);
    } finally {
      await scheduler.stop();
    }
  });

  it("stop() cancels a pending claim wait so nothing runs afterwards", async () => {
    const job = singletonJob({ intervalMs: 50 });
    const storage = makeStorage([job]);
    const pi = makePi();
    const scheduler = new CronScheduler(storage, pi, makeCtx({ hasUI: false }));
    scheduler.start();
    await sleep(400);
    expect(mockTryClaim).not.toHaveBeenCalled();
    await scheduler.stop();
    await sleep(1600);
    expect(mockTryClaim).not.toHaveBeenCalled();
    expect(pi.sendUserMessage).not.toHaveBeenCalled();
    expect(storage.getJob("job-s").runCount).toBe(0);
  });

  it("unscheduling a job during the claim wait cancels its run", async () => {
    const job = singletonJob({ intervalMs: 50 });
    const storage = makeStorage([job]);
    const pi = makePi();
    const scheduler = new CronScheduler(storage, pi, makeCtx({ hasUI: false }));
    scheduler.start();
    await sleep(400);
    scheduler.removeJob("job-s");
    await sleep(1500);
    expect(mockTryClaim).not.toHaveBeenCalled();
    expect(pi.sendUserMessage).not.toHaveBeenCalled();
  });

  it("non-singleton jobs never claim", async () => {
    const job = singletonJob({ singleton: undefined, intervalMs: 50 });
    const storage = makeStorage([job]);
    const pi = makePi();
    const scheduler = new CronScheduler(storage, pi, makeCtx({ hasUI: true }));
    scheduler.start();
    try {
      await waitFor(() => pi.sendUserMessage.mock.calls.length > 0, 1000);
      expect(mockTryClaim).not.toHaveBeenCalled();
    } finally {
      await scheduler.stop();
    }
  });

  it("session-bound jobs with a hand-edited singleton flag never claim", async () => {
    const job = singletonJob({ session: "session-a", intervalMs: 50 });
    const storage = makeStorage([job]);
    const pi = makePi();
    const scheduler = new CronScheduler(storage, pi, makeCtx({ hasUI: true }));
    scheduler.start();
    try {
      await waitFor(() => pi.sendUserMessage.mock.calls.length > 0, 1000);
      expect(mockTryClaim).not.toHaveBeenCalled();
    } finally {
      await scheduler.stop();
    }
  });

  it("singleton interval jobs align to epoch boundaries, identical across sessions", () => {
    const hour = 3_600_000;
    const job = singletonJob({ intervalMs: hour, schedule: "1h" });
    const a = new CronScheduler(makeStorage([job]), makePi(), makeCtx({ sessionId: "a" }));
    const b = new CronScheduler(makeStorage([job]), makePi(), makeCtx({ sessionId: "b" }));
    const before = Date.now();
    a.start();
    b.start();
    try {
      const nextA = a.getNextRun("job-s")!.getTime();
      const nextB = b.getNextRun("job-s")!.getTime();
      expect(nextA).toBe(nextB);
      expect(nextA % hour).toBe(0);
      expect(nextA).toBeGreaterThan(before);
      expect(nextA).toBeLessThanOrEqual(before + hour + 50);
    } finally {
      void a.stop();
      void b.stop();
    }
  });

  it("non-singleton interval jobs are not aligned", () => {
    const interval = 3_607_000;
    const job = singletonJob({ singleton: undefined, intervalMs: interval, schedule: "1h" });
    const scheduler = new CronScheduler(makeStorage([job]), makePi(), makeCtx());
    const before = Date.now();
    scheduler.start();
    try {
      const next = scheduler.getNextRun("job-s")!.getTime();
      expect(next - before).toBeGreaterThanOrEqual(interval - 5);
      expect(next - before).toBeLessThanOrEqual(interval + 200);
    } finally {
      void scheduler.stop();
    }
  });

  it("recurring singleton interval re-arms after firing", async () => {
    const job = singletonJob({ intervalMs: 60, schedule: "60ms" });
    const pi = makePi();
    const scheduler = new CronScheduler(makeStorage([job]), pi, makeCtx({ hasUI: true }));
    scheduler.start();
    try {
      await waitFor(() => pi.sendUserMessage.mock.calls.length >= 2, 2000);
      expect(mockTryClaim.mock.calls.length).toBeGreaterThanOrEqual(2);
    } finally {
      await scheduler.stop();
    }
  });
});
