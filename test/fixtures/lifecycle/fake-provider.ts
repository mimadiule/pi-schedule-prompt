// Fake model provider for lifecycle integration tests. Shared by the probe
// extension (loaded by pi's own loader) and the test's parent runtime; both
// write to one globalThis log so the test can see what pi actually did.
import { createAssistantMessageEventStream } from "@oh-my-pi/pi-ai";

interface ProbeState {
  log: string[];
  active: number;
}

function probeState(): ProbeState {
  const g = globalThis as any;
  if (!g.__piSchedulePromptProbe) g.__piSchedulePromptProbe = { log: [], active: 0 };
  return g.__piSchedulePromptProbe;
}

export function probeLog(): string[] {
  return probeState().log;
}

export function probeActive(): number {
  return probeState().active;
}

export function probeStarted(): void {
  probeState().active++;
}

export function probeStopped(): void {
  probeState().active--;
}

const usage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function streamSimple(model: any, _context: any, options?: { signal?: AbortSignal }) {
  if (process.env.PROBE_MODEL_ERROR) throw new Error("boom");
  probeLog().push("model_called");
  const stream = createAssistantMessageEventStream();
  if (process.env.PROBE_SLOW_MODEL) {
    options?.signal?.addEventListener(
      "abort",
      () => {
        probeLog().push("model_aborted");
        stream.end();
      },
      { once: true },
    );
    return stream;
  }
  const message: any = {
    role: "assistant",
    content: [{ type: "text", text: "hello" }],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage,
    stopReason: "stop",
    timestamp: Date.now(),
  };
  queueMicrotask(() => {
    stream.push({ type: "start", partial: message } as any);
    stream.push({ type: "done", reason: "stop", message } as any);
    stream.end();
  });
  return stream;
}

export const fakeProviderConfig: any = {
  baseUrl: "http://127.0.0.1:9",
  apiKey: "dummy",
  api: "fake-api",
  models: [
    {
      id: "m",
      name: "m",
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 8000,
      maxTokens: 100,
    },
  ],
  streamSimple,
};
