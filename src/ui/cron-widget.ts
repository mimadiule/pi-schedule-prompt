/**
 * CronWidget — displays scheduled prompts below the editor
 *
 * Shows a table with status, name, schedule, next run, last run, and run count
 * Auto-refreshes every 30 seconds to update relative times
 */

import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { CronScheduler, formatISOShort, humanizeCron } from "../scheduler.js";
import type { CronStorage } from "../storage.js";

const WIDGET_ID = "schedule-prompts";

/**
 * Format relative time (e.g., "in 5m", "2h ago")
 */
function formatRelativeTime(date: Date | string): string {
  const now = Date.now();
  const target = typeof date === "string" ? new Date(date).getTime() : date.getTime();
  const diff = target - now;
  const absDiff = Math.abs(diff);

  const seconds = Math.floor(absDiff / 1000);
  const minutes = Math.floor(seconds / 60);
  const hours = Math.floor(minutes / 60);
  const days = Math.floor(hours / 24);

  let timeStr: string;
  if (days > 0) {
    timeStr = `${days}d`;
  } else if (hours > 0) {
    timeStr = `${hours}h`;
  } else if (minutes > 0) {
    timeStr = `${minutes}m`;
  } else {
    timeStr = `${seconds}s`;
  }

  return diff > 0 ? `in ${timeStr}` : `${timeStr} ago`;
}

/**
 * Create and manage the cron widget
 */
export class CronWidget {
  private refreshInterval?: NodeJS.Timeout;
  private ctx?: any;
  private unsubscribe: () => void;

  constructor(
    private storage: CronStorage,
    private scheduler: CronScheduler,
    private pi: ExtensionAPI,
    private isVisible: () => boolean,
    private sessionId: string | undefined = undefined,
  ) {
    // Re-render on add/remove/update/fire/error so the row count, status icons,
    // and counters stay current without waiting for the 30s tick.
    this.unsubscribe = this.pi.events.on("cron:change", () => this.refresh());

    // The timer runs for the widget's whole lifetime (not only while mounted):
    // if the widget was hidden (empty list / jobs rebound to another session)
    // and a cron:change event is missed, the 30s tick still re-mounts it. It
    // also advances the relative-time labels ("in 5m").
    this.refreshInterval = setInterval(() => this.refresh(), 30000);
  }

  /** Jobs this session loads — same predicate as the scheduler. */
  private loadedJobs() {
    return this.storage
      .getAllJobs()
      .filter((j) => CronScheduler.isLoadedFor(j, this.sessionId));
  }

  show(ctx: any): void {
    this.ctx = ctx;
    // Hosts like Tern snapshot a placeholder session id at startup and attach
    // the resumed session later without a new session_start; always read the
    // live id so jobs bound to the resumed session load.
    this.sessionId = ctx.sessionManager?.getSessionId?.() ?? this.sessionId;
    const jobs = this.loadedJobs();

    if (!this.isVisible() || jobs.length === 0) {
      this.unmount(ctx);
      return;
    }

    // Plain string lines (no component factory): component factories are
    // ignored by RPC hosts; string arrays render everywhere.
    // "aboveEditor" because hosts like Tern crop the area below the editor,
    // where a belowEditor widget is invisible.
    ctx.ui.setWidget(WIDGET_ID, this.renderLines(), { placement: "aboveEditor" });

    // Also surface a compact count in the footer/status bar.
    if (typeof ctx.ui.setStatus === "function") {
      const active = jobs.filter((j) => j.enabled && j.lastStatus !== "running").length;
      ctx.ui.setStatus(WIDGET_ID, `⏰ ${jobs.length} scheduled${active < jobs.length ? ` (${active} active)` : ""}`);
    }
  }

  /** Remove the widget from the host without stopping the refresh timer. */
  private unmount(ctx: { ui: { setWidget: (key: string, content: unknown) => void; setStatus?: (key: string, text: string | undefined) => void } }): void {
    ctx.ui.setWidget(WIDGET_ID, undefined);
    if (typeof ctx.ui.setStatus === "function") ctx.ui.setStatus(WIDGET_ID, undefined);
  }

  /** Called on session teardown: unmount and stop refreshing. */
  hide(ctx: any): void {
    this.unmount(ctx);
    if (this.refreshInterval) {
      clearInterval(this.refreshInterval);
      this.refreshInterval = undefined;
    }
  }

  /** Re-mount the widget against the latest storage state. `show` handles the
   *  visibility / empty-list / first-mount cases uniformly. */
  private refresh(): void {
    if (this.ctx) this.show(this.ctx);
  }

  /**
   * Render the widget content as plain lines (ANSI-free so both the TUI and
   * RPC hosts render them identically).
   */
  private renderLines(): string[] {
    const jobs = this.loadedJobs();

    // Deduplicate jobs by ID (safeguard against rendering issues)
    const uniqueJobs = Array.from(
      new Map(jobs.map(job => [job.id, job])).values()
    );

    const lines: string[] = [`Scheduled Prompts (${uniqueJobs.length} jobs)`];

    // Job rows
    for (const job of uniqueJobs) {
      // Status icon
      let statusIcon: string;
      if (!job.enabled) {
        statusIcon = "✗";
      } else if (job.lastStatus === "running") {
        statusIcon = "⟳";
      } else if (job.lastStatus === "error") {
        statusIcon = "!";
      } else {
        statusIcon = "✓";
      }

      // Name (max 15 chars for column)
      const nameRaw = job.name.length > 15 ? job.name.substring(0, 12) + "..." : job.name;
      const namePadded = nameRaw.padEnd(15);

      // Schedule (max 15 chars for column, pad before coloring). The helpers
      // return full strings; we truncate at the column boundary here.
      let scheduleRaw: string;
      if (job.type === "cron") {
        scheduleRaw = humanizeCron(job.schedule);
      } else if (job.type === "idle") {
        scheduleRaw = CronScheduler.describeSchedule(job.type, job.schedule);
      } else if (job.type === "once" && job.schedule.includes("T")) {
        scheduleRaw = formatISOShort(job.schedule);
      } else {
        scheduleRaw = job.schedule;
      }
      if (scheduleRaw.length > 15) scheduleRaw = `${scheduleRaw.substring(0, 12)}...`;
      const schedulePadded = scheduleRaw.padEnd(15);

      // Prompt (max 25 chars)
      const promptRaw = job.prompt.length > 25 ? job.prompt.substring(0, 22) + "..." : job.prompt;
      const promptPadded = promptRaw.padEnd(25);

      // Next run (max 10 chars)
      const nextRun = this.scheduler.getNextRun(job.id);
      const nextRaw = nextRun ? formatRelativeTime(nextRun) : "-";
      const nextPadded = nextRaw.padEnd(10);

      // Last run (max 10 chars)
      const lastRaw = job.lastRun ? formatRelativeTime(job.lastRun) : "never";
      const lastPadded = lastRaw.padEnd(10);

      // Run count (pad to 3 chars for alignment)
      const countText = (job.runCount ?? 0).toString().padEnd(3);

      // Model badge (only for jobs that run in a subagent).
      // Trailing "!" marks jobs that wake the parent agent on completion (notify=true).
      const modelBadge = job.model
        ? " [" + `${job.model.length > 12 ? job.model.substring(0, 9) + "..." : job.model}${job.notify ? "!" : ""}]`
        : "";

      // Combine into a row with proper spacing
      lines.push(
        ` ${statusIcon} ${namePadded} ${schedulePadded} ${promptPadded} ${nextPadded} ${lastPadded} ${countText}${modelBadge}`
      );
    }

    return lines;
  }

  /**
   * Cleanup
   */
  destroy(): void {
    this.unsubscribe();
    if (this.refreshInterval) {
      clearInterval(this.refreshInterval);
    }
  }
}
