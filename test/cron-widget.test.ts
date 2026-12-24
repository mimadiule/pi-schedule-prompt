import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CronScheduler } from "../src/scheduler.js";
import type { CronStorage } from "../src/storage.js";
import type { CronJob } from "../src/types.js";
import { CronWidget } from "../src/ui/cron-widget.js";

// omp's real entry module needs the Bun runtime; the widget only reaches
// storage/scheduler, which read these two helpers at import time.
vi.mock("@oh-my-pi/pi-coding-agent", () => ({
  getAgentDir: () => process.env.PI_CODING_AGENT_DIR ?? "/tmp/agent",
}));
vi.mock("@oh-my-pi/pi-utils", () => ({ CONFIG_DIR_NAME: ".omp" }));
// Scheduler imports the subagent runner; nothing here runs a subagent.
vi.mock("../src/subagent.js", () => ({ runSubagentOnce: vi.fn() }));

function makeStorage(jobs: CronJob[]): CronStorage {
  return {
    getJob: vi.fn((id: string) => jobs.find((j) => j.id === id)),
    getAllJobs: vi.fn(() => jobs),
    addJob: vi.fn(),
    removeJob: vi.fn(),
    updateJob: vi.fn(),
  } as any;
}

function makeScheduler(): CronScheduler {
  return {
    getNextRun: vi.fn(() => null),
    isLoadedFor: vi.fn((job: CronJob, sessionId?: string) => !job.session || job.session === sessionId),
  } as any;
}

function makePi(): ExtensionAPI {
  return {
    events: { on: vi.fn(() => () => {}) },
  } as any;
}

function makeCtx(sessionId = "test-session"): any {
  return {
    sessionManager: { getSessionId: () => sessionId },
    ui: {
      setWidget: vi.fn(),
      setStatus: vi.fn(),
    },
  };
}

function exampleJob(overrides: Partial<CronJob> = {}): CronJob {
  return {
    id: "test-1",
    name: "Test Job",
    schedule: "0 * * * * *",
    type: "cron",
    prompt: "say hello",
    enabled: true,
    ...overrides,
  } as CronJob;
}

describe("CronWidget — render", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("renders plain string lines above the editor and a footer count", () => {
    const job = exampleJob({ runCount: undefined });
    const ctx = makeCtx();
    const widget = new CronWidget(makeStorage([job]), makeScheduler(), makePi(), () => true, "test-session");
    try {
      widget.show(ctx);

      expect(ctx.ui.setWidget).toHaveBeenCalledTimes(1);
      const [key, content, options] = ctx.ui.setWidget.mock.calls[0];
      expect(key).toBe("schedule-prompts");
      expect(Array.isArray(content)).toBe(true);
      expect(content.every((line: unknown) => typeof line === "string")).toBe(true);
      expect(content[0]).toBe("Scheduled Prompts (1 jobs)");
      expect(content[1]).toContain("Test Job");
      expect(options).toEqual({ placement: "aboveEditor" });

      expect(ctx.ui.setStatus).toHaveBeenCalledWith("schedule-prompts", "⏰ 1 scheduled");
    } finally {
      widget.destroy();
    }
  });

  it("unmounts widget and footer when no jobs are visible", () => {
    const ctx = makeCtx();
    const widget = new CronWidget(makeStorage([]), makeScheduler(), makePi(), () => true, "test-session");
    try {
      widget.show(ctx);

      expect(ctx.ui.setWidget).toHaveBeenCalledWith("schedule-prompts", undefined);
      expect(ctx.ui.setStatus).toHaveBeenCalledWith("schedule-prompts", undefined);
    } finally {
      widget.destroy();
    }
  });

  it("reads the live session id from ctx instead of the constructor snapshot", () => {
    const job = exampleJob({ session: "resumed-session" });
    const ctx = makeCtx("resumed-session");
    // Hosts may hand the extension a placeholder id at startup and attach the
    // resumed session later without re-emitting session_start.
    const widget = new CronWidget(makeStorage([job]), makeScheduler(), makePi(), () => true, "placeholder");
    try {
      widget.show(ctx);

      const content = ctx.ui.setWidget.mock.calls[0][1];
      expect(content[0]).toBe("Scheduled Prompts (1 jobs)");
    } finally {
      widget.destroy();
    }
  });

  it("keeps refreshing every 30s while mounted and stops after destroy", () => {
    vi.useFakeTimers();
    const jobs: CronJob[] = [];
    const ctx = makeCtx();
    const widget = new CronWidget(makeStorage(jobs), makeScheduler(), makePi(), () => true, "test-session");

    widget.show(ctx);
    expect(ctx.ui.setWidget).toHaveBeenCalledWith("schedule-prompts", undefined);

    jobs.push(exampleJob());
    vi.advanceTimersByTime(30_000);
    expect(ctx.ui.setWidget.mock.calls.at(-1)?.[1]).toEqual(expect.any(Array));

    widget.destroy();
    ctx.ui.setWidget.mockClear();
    vi.advanceTimersByTime(60_000);
    expect(ctx.ui.setWidget).not.toHaveBeenCalled();
  });
});
