// Probe extension: records lifecycle events. PROBE_SLOW_RESOURCES holds
// prompt preflight for 300ms; PROBE_MODEL_ERROR makes the fake model fail.
import { fakeProviderConfig, probeLog, probeStarted, probeStopped } from "../../fake-provider.ts";

export default function (pi: any) {
  let started = false;
  pi.registerProvider("fake", fakeProviderConfig);
  pi.on("session_start", () => {
    started = true;
    probeStarted();
    probeLog().push("session_start");
  });
  pi.on("session_shutdown", async () => {
    if (!started) return;
    await new Promise((r) => setTimeout(r, 50)); // async cleanup, like stopping an MCP server
    probeLog().push("session_shutdown_done");
    probeStopped();
  });
  pi.on("before_agent_start", async () => {
    // Holds prompt preflight for 300ms before the model call.
    if (process.env.PROBE_SLOW_RESOURCES) {
      probeLog().push("resources_waiting");
      await new Promise((r) => setTimeout(r, 300));
      probeLog().push("resources_done");
    }
  });
}
