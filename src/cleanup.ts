import type { CronStorage } from "./storage.js";
import type { CronJob } from "./types.js";

/** Failed disabled jobs are kept this long so the user can read the error. */
export const FAILED_JOB_RETENTION_MS = 15 * 60 * 1000;

/** How often a running session sweeps expired failed jobs. */
export const FAILED_JOB_SWEEP_INTERVAL_MS = 60 * 1000;

/** A disabled job whose last run failed at least `retentionMs` ago. */
export function isExpiredFailedJob(
  job: CronJob,
  now = Date.now(),
  retentionMs = FAILED_JOB_RETENTION_MS,
): boolean {
  if (job.enabled) return false;
  if (job.lastStatus !== "error") return false;
  if (!job.lastRun) return false;
  const lastRun = Date.parse(job.lastRun);
  if (Number.isNaN(lastRun)) return false;
  return now - lastRun >= retentionMs;
}

/**
 * Jobs safe to delete for `sessionId`: disabled, visible to this session
 * (bound to it or unbound), and either not failed or failed past the
 * retention window. Enabled jobs and foreign-session jobs are never selected.
 */
export function selectJobsToCleanup(
  jobs: CronJob[],
  sessionId: string | undefined,
  now = Date.now(),
): CronJob[] {
  return jobs.filter((job) => {
    if (job.enabled) return false;
    if (job.session && job.session !== sessionId) return false;
    if (job.lastStatus === "error" && !isExpiredFailedJob(job, now)) return false;
    return true;
  });
}

/** Remove selected jobs from storage and the in-memory scheduler. */
export function sweepExpiredFailedJobs(
  storage: Pick<CronStorage, "getAllJobs" | "removeJob">,
  scheduler: { removeJob(id: string): void },
  sessionId: string | undefined,
  now = Date.now(),
): string[] {
  const targets = selectJobsToCleanup(storage.getAllJobs(), sessionId, now);
  const removed: string[] = [];
  for (const job of targets) {
    storage.removeJob(job.id);
    scheduler.removeJob(job.id);
    removed.push(job.id);
  }
  return removed;
}
