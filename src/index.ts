/**
 * pi-schedule-prompt — A pi extension for scheduling agent prompts
 *
 * Provides:
 * - A `heartbeat_prompt` tool for managing scheduled prompts
 * - A widget displaying all scheduled prompts with status
 * - /schedule-prompt command for interactive management
 * - Persistence: jobs in <agentDir>/schedule-prompts/projects/<sha256(cwd)>.json; settings in
 *   <agentDir>/schedule-prompts-settings.json (global) and .pi/schedule-prompts-settings.json (project, trusted only)
 */

import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { FAILED_JOB_SWEEP_INTERVAL_MS, sweepExpiredFailedJobs } from "./cleanup.js";
import { CronScheduler } from "./scheduler.js";
import { loadSettings, type ScheduleSettings, saveSettings } from "./settings.js";
import { CronStorage } from "./storage.js";
import { createCronTool } from "./tool.js";
import { runAddFlow } from "./ui/add-flow.js";
import { CronWidget } from "./ui/cron-widget.js";
import { JobsView } from "./ui/jobs-view.js";

/** Longest pi quit waits for in-flight subagent teardown. */
const SHUTDOWN_TEARDOWN_TIMEOUT_MS = 10_000;

/** Resolve when all `pending` settle or after `ms`, whichever is first. */
export async function waitForTeardowns(pending: Set<Promise<void>>, ms: number): Promise<void> {
  if (pending.size === 0) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), ms);
  });
  const outcome = await Promise.race([
    Promise.allSettled([...pending]).then(() => "done" as const),
    timeout,
  ]);
  clearTimeout(timer);
  if (outcome === "timeout") {
    console.warn(
      `[pi-schedule-prompt] Subagent teardown did not finish within ${ms}ms of shutdown; exiting anyway.`,
    );
  }
}

export default async function (pi: ExtensionAPI) {
  let storage: CronStorage;
  let scheduler: CronScheduler;
  let widget: CronWidget;
  let stopStorageWatch: (() => void) | undefined;
  let sweepTimer: ReturnType<typeof setInterval> | undefined;
  // Subagent teardowns still running, from every scheduler this extension has
  // created. pi (>=1.5) always emits session_shutdown before replacing a
  // session, but initializeSession also tears down defensively when a
  // session_start arrives without one; tracking here keeps that path from
  // dropping in-flight teardowns. Awaited, bounded, on session_shutdown.
  const pendingTeardowns = new Set<Promise<void>>();
  // Refreshed in initializeSession; mutated by Settings submenu. The tool and
  // widget read via closure so toggles take effect without re-registering.
  let settings: ScheduleSettings = {};
  const isWidgetVisible = () => settings.widgetVisible !== false;
  // ctx.isProjectTrusted() at session start. Project-local files (settings
  // override, legacy job store) are honored only for trusted projects.
  let projectTrusted = false;
  const notPersistedReason = () => (projectTrusted ? "failed to persist" : "project not trusted");

  // Register custom message renderer for scheduled prompts
  pi.registerMessageRenderer("scheduled_prompt", (message, _options, theme) => {
    const details = message.details as
      | {
          jobId: string;
          jobName: string;
          prompt: string;
          mode?: "subagent_start" | "subagent_done" | "subagent_error";
          model?: string;
          output?: string;
          error?: string;
        }
      | undefined;
    const jobName = details?.jobName || "Unknown";
    const prompt = details?.prompt || "";
    const model = details?.model;
    const tag = model ? ` (subagent: ${model})` : "";

    let line: string;
    switch (details?.mode) {
      case "subagent_start":
        line =
          theme.fg("accent", `🕐 Scheduled${tag}: ${jobName}`) +
          (prompt ? theme.fg("dim", ` → "${prompt}"`) : "");
        break;
      case "subagent_done":
        line =
          theme.fg("accent", `✓ Scheduled${tag} finished: ${jobName}`) +
          (details?.output ? theme.fg("dim", ` → ${details.output}`) : "");
        break;
      case "subagent_error":
        line =
          theme.fg("error", `✗ Scheduled${tag} failed: ${jobName}`) +
          (details?.error ? theme.fg("dim", ` → ${details.error}`) : "");
        break;
      default:
        line =
          theme.fg("accent", `🕐 Scheduled: ${jobName}`) +
          (prompt ? theme.fg("dim", ` → "${prompt}"`) : "");
    }

    return { render: () => [line] };
  });

  // Register the tool once with getter functions
  const tool = createCronTool(
    () => storage,
    () => scheduler,
    () => settings.defaultJobScope ?? "session",
    () => settings,
  );
  pi.registerTool(tool);

  // Tell the model the heartbeat tool is already mounted so it does not
  // mistake it for a CLI command or go looking through project files.
  const USAGE_HINT =
    "The omp-heartbeat extension is loaded with the `heartbeat_prompt` tool. " +
    "`heartbeat_prompt` is a registered tool, not a shell command (never run `heartbeat_prompt --help`, `which`, or `omp plugin list` for it). " +
    "When the user asks about heartbeat, scheduled prompts, reminders, deferrals, or idle tasks, use the `heartbeat_prompt` tool directly: action='list' to inspect jobs, action='add' to schedule one.";
  pi.on("before_agent_start", async (event) => {
    if (event.systemPrompt.some((part) => part.includes("The omp-heartbeat extension is loaded"))) return;
    return { systemPrompt: [...event.systemPrompt, USAGE_HINT] };
  });

  // --- Session initialization ---

  const initializeSession = (ctx: any) => {
    // Idempotent: tear down any prior instance before creating a new one.
    // Without this, every `session_start` (fires on reload/resume/fork too, not
    // only on fresh startup) leaks a live croner timer into the event loop,
    // accumulating duplicate fires for every recurring job over time.
    // The old runs' teardown finishes in the background (tracked in pendingTeardowns).
    cleanupSession(ctx);

    projectTrusted = ctx.isProjectTrusted?.() === true;
    settings = loadSettings(ctx.cwd, projectTrusted);
    storage = new CronStorage(ctx.cwd);
    const migration = storage.migrateLegacy(projectTrusted);
    if (migration === "untrusted") {
      ctx.ui?.notify?.(
        "Scheduled prompts in this project's .pi/schedule-prompts.json were not imported: the project is not trusted.",
        "warning",
      );
    } else if (migration === "failed") {
      ctx.ui?.notify?.(
        "Could not import this project's .pi/schedule-prompts.json; see the log.",
        "warning",
      );
    }
    // The tool holds `settings` by reference; the scheduler reads it through a
    // getter so subagent toggles apply without re-registering anything.
    scheduler = new CronScheduler(storage, pi, ctx, () => settings);
    widget = new CronWidget(storage, scheduler, pi, isWidgetVisible, ctx.sessionManager.getSessionId());

    scheduler.start();
    // Sweep disabled jobs (failed ones only after their 15-minute retention
    // window) while the session runs, without waiting for restart.
    if (sweepTimer) clearInterval(sweepTimer);
    sweepTimer = setInterval(() => autoCleanupDisabledJobs(ctx), FAILED_JOB_SWEEP_INTERVAL_MS);
    sweepTimer.unref?.();
    try {
      stopStorageWatch = storage.watch(
        () => scheduler.syncFromStorage(),
        (error) =>
          ctx.ui?.notify?.(
            `Scheduled prompts: failed to watch the job store (${error instanceof Error ? error.message : String(error)}); changes from other sessions won't apply live.`,
            "warning",
          ),
      );
    } catch {
      // watch() reports its own failure via onError; nothing else to do.
    }

    // Show widget
    if (isWidgetVisible()) {
      widget.show(ctx);
    }
  };

  const cleanupSession = (ctx: any): void => {
    if (sweepTimer) {
      clearInterval(sweepTimer);
      sweepTimer = undefined;
    }
    if (stopStorageWatch) {
      stopStorageWatch();
      stopStorageWatch = undefined;
    }
    // Stop scheduler (timers clear synchronously; subagent teardown settles later)
    if (scheduler) {
      const stopped = scheduler.stop();
      pendingTeardowns.add(stopped);
      void stopped.finally(() => pendingTeardowns.delete(stopped));
    }

    // Hide widget
    if (widget) {
      widget.hide(ctx);
      widget.destroy();
    }
  };

  const autoCleanupDisabledJobs = (ctx: any) => {
    // Only sweep our own (or unbound) disabled jobs — never another session's.
    // Failed jobs stay for their 15-minute retention window, then are swept.
    if (!storage) return;
    const mySessionId = ctx.sessionManager.getSessionId();
    const removed = sweepExpiredFailedJobs(
      storage,
      scheduler ?? { removeJob: () => {} },
      mySessionId,
    );
    if (removed.length > 0) {
      console.log(`Auto-cleanup: removed ${removed.length} disabled job(s)`);
    }
  };

  // --- Lifecycle events ---

  pi.on("session_start", async (_event, ctx) => {
    autoCleanupDisabledJobs(ctx);
    initializeSession(ctx);
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    autoCleanupDisabledJobs(ctx);
    cleanupSession(ctx);
    // pi exits right after session_shutdown handlers resolve, which would cut
    // off subagent extensions' cleanup (orphaning e.g. MCP child processes).
    // Wait for it, but bounded: a run stuck in setup (e.g. a hung extension
    // session_start) never settles, and quit must not hang on it.
    await waitForTeardowns(pendingTeardowns, SHUTDOWN_TEARDOWN_TIMEOUT_MS);
  });

  // --- Idle tracking for `idle` jobs ---
  // omp's `agent_end` can be a non-terminal settle (`willContinue` /
  // `awaitingAsyncWork` true); only a terminal settle marks the session idle.
  pi.on("agent_start", async (_event, ctx) => {
    scheduler?.syncSession();
    widget?.show(ctx);
    scheduler?.onBusy();
  });

  pi.on("agent_end", async (event) => {
    if (event.willContinue || event.awaitingAsyncWork) return;
    scheduler?.onSettled(false);
  });

  pi.on("input", async (event) => {
    // Our own scheduled prompts arrive as source "extension" and must not
    // start a new idle stretch, or an idle job would re-arm itself.
    if (event.source !== "extension") scheduler?.onUserInput();
  });

  pi.on("user_bash", async () => {
    scheduler?.onUserActivity();
  });

  // omp has no ui_prompt_start/ui_prompt_end extension events; the
  // /schedule-prompt command pauses/resumes idle jobs around the add flow.
  pi.on("user_python", async () => {
    scheduler?.onUserActivity();
  });

  // --- Register /schedule-prompt command ---

  pi.registerCommand("schedule-prompt", {
    description: "Manage scheduled prompts interactively",
    handler: async (_args, ctx) => {
      const mySessionId = ctx.sessionManager.getSessionId();

      const action = await ctx.ui.select("Scheduled Prompts", ["Jobs", "Settings"]);
      if (!action) return;

      switch (action) {
        case "Jobs": {
          // omp opens the add flow's dialogs in place of the editor and
          // closes/reopens the overlay around them, so pause idle jobs here
          // like any question dialog.
          const wrappedRunAdd = async () => {
            scheduler.pauseForDialog();
            try {
              await runAddFlow(ctx, storage, scheduler, settings, mySessionId);
            } finally {
              scheduler.resumeAfterDialog();
            }
          };
          await ctx.ui.custom<void>(
            (tui, theme, _kb, done) =>
              new JobsView(
                storage,
                scheduler,
                mySessionId,
                wrappedRunAdd,
                theme,
                () => tui.requestRender(),
                () => done(undefined),
              ),
            { overlay: true },
          );
          break;
        }

        case "Settings": {
          // Loop so the menu redraws with current state after each change —
          // the menu is the truth display; only persist failures need a toast.
          while (true) {
            const widgetState = isWidgetVisible() ? "shown" : "hidden";
            const bound = (settings.defaultJobScope ?? "session") === "session";
            const subagentsDisabled = settings.disableSubagents === true;
            const choice = await ctx.ui.select("Settings", [
              `Widget visibility: ${widgetState}`,
              `Bind new jobs to session: ${bound ? "yes" : "no"}`,
              `Disable subagent runs (all jobs inline): ${subagentsDisabled ? "yes" : "no"}`,
              "Back",
            ]);
            if (!choice || choice === "Back") return;
            if (choice.startsWith("Widget visibility:")) {
              const next = !isWidgetVisible();
              settings = { ...settings, widgetVisible: next };
              next ? widget.show(ctx) : widget.hide(ctx);
              const persisted = saveSettings(ctx.cwd, { widgetVisible: next }, projectTrusted);
              if (!persisted) {
                ctx.ui.notify(
                  `Widget ${next ? "shown" : "hidden"} (session only; ${notPersistedReason()})`,
                  "warning",
                );
              }
            } else if (choice.startsWith("Disable subagent runs")) {
              const next = !subagentsDisabled;
              settings = { ...settings, disableSubagents: next };
              // Jobs whose run mode (subagent vs inline) changed need their
              // timers re-armed so idle/interval scheduling matches the mode.
              scheduler.syncFromStorage();
              const persisted = saveSettings(ctx.cwd, { disableSubagents: next }, projectTrusted);
              if (!persisted) {
                ctx.ui.notify(
                  `Disable subagent runs: ${next ? "yes" : "no"} (session only; ${notPersistedReason()})`,
                  "warning",
                );
              }
            } else if (choice.startsWith("Bind new jobs to session:")) {
              // Affects newly-created jobs only; existing jobs keep their binding.
              const next = bound ? "workdir" : "session";
              settings = { ...settings, defaultJobScope: next };
              const persisted = saveSettings(ctx.cwd, { defaultJobScope: next }, projectTrusted);
              if (!persisted) {
                ctx.ui.notify(
                  `Bind new jobs to session: ${next === "session" ? "yes" : "no"} (session only; ${notPersistedReason()})`,
                  "warning",
                );
              }
            }
          }
        }
      }
    },
  });
}
