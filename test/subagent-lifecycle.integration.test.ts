// Subagent lifecycle against the real (unmocked) pi runtime: a probe extension
// loaded by pi's own loader, a fake provider, and a real parent ModelRegistry.

import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { discoverAuthStorage, ModelRegistry } from "@oh-my-pi/pi-coding-agent";
import { getAgentDir, setAgentDir } from "@oh-my-pi/pi-utils";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import extension, { waitForTeardowns } from "../src/index.js";
import { CronScheduler } from "../src/scheduler.js";
import { runSubagentOnce } from "../src/subagent.js";
import type { CronJob } from "../src/types.js";
import { fakeProviderConfig, probeActive, probeLog } from "./fixtures/lifecycle/fake-provider.js";

// Temp dir lives under the project so the copied probe can resolve node_modules.
const dir = mkdtempSync(join(__dirname, "..", ".tmp-lifecycle-"));
const prevAgentDir = getAgentDir();
const probeExtension = join(dir, "agent/extensions/probe.ts");
const extensionPaths = () => [probeExtension];

async function makeCtx() {
  const authStorage = await discoverAuthStorage(join(dir, "agent"));
  const modelRegistry = new ModelRegistry(authStorage, null);
  modelRegistry.registerProvider("fake", fakeProviderConfig);
  return {
    cwd: join(dir, "cwd"),
    modelRegistry,
    sessionManager: { getSessionId: () => "s" },
  } as any;
}

async function waitForLog(entry: string) {
  const deadline = Date.now() + 10_000;
  while (!probeLog().includes(entry)) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${entry}`);
    await new Promise((r) => setTimeout(r, 2));
  }
}

describe("subagent lifecycle (real pi)", () => {
  beforeAll(() => {
    cpSync(join(__dirname, "fixtures/lifecycle"), dir, { recursive: true });
    cpSync(join(dir, "agent"), join(dir, "cwd"), { recursive: true }); // cwd must exist
    rmSync(join(dir, "cwd/extensions"), { recursive: true, force: true });
    setAgentDir(join(dir, "agent"));
  });
  afterAll(() => {
    setAgentDir(prevAgentDir);
    delete process.env.PROBE_SLOW_RESOURCES;
    delete process.env.PROBE_MODEL_ERROR;
    delete process.env.PROBE_SLOW_MODEL;
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      // Windows keeps module handles open for imported fixture files; OS temp cleanup can catch up.
    }
  });
  beforeEach(async () => {
    // Wait for any aborted prior run to finish its async extension cleanup.
    const deadline = Date.now() + 5_000;
    while (probeActive() > 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 5));
    }
    probeLog().length = 0;
    delete process.env.PROBE_SLOW_RESOURCES;
    delete process.env.PROBE_MODEL_ERROR;
    delete process.env.PROBE_SLOW_MODEL;
  });

  it("runs an extension job end to end: session_start, model call, session_shutdown", async () => {
    const result = await runSubagentOnce(await makeCtx(), "hi", "fake/m", undefined, {
      extensions: true,
      extensionPaths: extensionPaths(),
    });

    expect(result).toEqual({ ok: true, text: "hello" });
    expect(probeLog()).toEqual(["session_start", "model_called", "session_shutdown_done"]);
  });

  it("does not call the model when aborted during prompt preflight", async () => {
    process.env.PROBE_SLOW_RESOURCES = "1";
    const controller = new AbortController();
    const pending = runSubagentOnce(await makeCtx(), "hi", "fake/m", controller.signal, {
      extensions: true,
      extensionPaths: extensionPaths(),
    });
    await waitForLog("resources_waiting");
    controller.abort();

    expect(await pending).toEqual({ ok: false, error: "Subagent aborted" });
    await waitForLog("resources_done");
    expect(probeLog()).not.toContain("model_called");
    expect(probeLog()).toContain("session_shutdown_done");
  });

  it("does not emit session_start when aborted before extensions start", async () => {
    // Abort as soon as the session wires its cancel handler: after creation,
    // before extensions receive session_start.
    let aborted = false;
    const signal = {
      get aborted() {
        return aborted;
      },
      addEventListener() {
        aborted = true;
      },
      removeEventListener() {},
    } as any;

    const result = await runSubagentOnce(await makeCtx(), "hi", "fake/m", signal, {
      extensions: true,
      extensionPaths: extensionPaths(),
    });

    expect(result.ok).toBe(false);
    expect(probeLog()).not.toContain("session_start");
  });

  it("scheduler.stop() aborts an in-flight subagent model call and settles", async () => {
    process.env.PROBE_SLOW_MODEL = "1";
    const job = {
      id: "j",
      name: "demo",
      schedule: "+10s",
      prompt: "hi",
      enabled: true,
      type: "once",
      createdAt: new Date().toISOString(),
      runCount: 0,
      model: "fake/m",
    } as CronJob;
    const jobs = new Map([[job.id, job]]);
    const storage = {
      getJob: (id: string) => jobs.get(id),
      getAllJobs: () => [...jobs.values()],
      updateJob: (id: string, p: Partial<CronJob>) => {
        Object.assign(jobs.get(id) as CronJob, p);
        return true;
      },
    } as any;
    const pi = { sendMessage() {}, sendUserMessage() {}, events: { emit() {}, on() {} } } as any;
    const scheduler = new CronScheduler(storage, pi, await makeCtx());

    (scheduler as any).executeJobInSubagent(job);
    await waitForLog("model_called");
    await scheduler.stop();

    expect(probeLog()).toContain("model_aborted");
  });

  it("tears down the extension when the model stream fails after session_start", async () => {
    process.env.PROBE_MODEL_ERROR = "1";

    await runSubagentOnce(await makeCtx(), "hi", "fake/m", undefined, {
      extensions: true,
      extensionPaths: extensionPaths(),
    });

    expect(probeLog()).toEqual(["session_start", "session_shutdown_done"]);
  });

  // Defensive path: pi >=1.5 always emits session_shutdown before a replacement,
  // but the extension also handles a bare repeated session_start.
  it("on quit, also aborts runs from a scheduler replaced by a bare repeated session_start", async () => {
    process.env.PROBE_SLOW_MODEL = "1";
    const cwd = join(dir, "cwd-restart");
    mkdirSync(join(cwd, ".omp"), { recursive: true });
    const job = {
      id: "j",
      name: "demo",
      type: "once",
      schedule: new Date(Date.now() + 300).toISOString(),
      prompt: "hi",
      enabled: true,
      createdAt: new Date().toISOString(),
      runCount: 0,
      model: "fake/m",
    };
    writeFileSync(join(cwd, ".omp/schedule-prompts.json"), JSON.stringify({ version: 1, jobs: [job] }));

    const handlers: Record<string, Array<(e: any, c: any) => unknown>> = {};
    const pi = {
      on: (e: string, h: any) => {
        if (!handlers[e]) handlers[e] = [];
        handlers[e].push(h);
      },
      registerTool() {},
      registerCommand() {},
      registerMessageRenderer() {},
      sendMessage() {},
      sendUserMessage() {},
      events: { emit() {}, on: () => () => {} },
    } as any;
    await extension(pi);
    const ui = { setWidget() {}, notify() {}, select: async () => undefined, custom: async () => undefined };
    // Trusted, so session_start imports the legacy .omp/schedule-prompts.json written above.
    const ctx = { ...(await makeCtx()), cwd, hasUI: false, ui, isProjectTrusted: () => true };
    const fire = async (event: string, payload: any) => {
      for (const h of handlers[event] ?? []) await h(payload, ctx);
    };
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    await fire("session_start", { type: "session_start", reason: "startup" });
    await waitForLog("model_called");
    await fire("session_start", { type: "session_start", reason: "resume" });
    await fire("session_shutdown", { type: "session_shutdown", reason: "quit" });

    expect(probeLog()).toContain("model_aborted");
    log.mockRestore();
  });
});

describe("waitForTeardowns", () => {
  it("gives up after the timeout so pi quit cannot hang on a stuck subagent", async () => {
    vi.useFakeTimers();
    try {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      let settled = false;
      const waiting = waitForTeardowns(new Set([new Promise<void>(() => {})]), 10_000).then(() => {
        settled = true;
      });

      await vi.advanceTimersByTimeAsync(9_999);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await waiting;
      expect(settled).toBe(true);
      warn.mockRestore();
    } finally {
      vi.useRealTimers();
    }
  });

  it("resolves as soon as all teardowns settle", async () => {
    await expect(waitForTeardowns(new Set([Promise.resolve()]), 10_000)).resolves.toBeUndefined();
  });
});
