import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { getAgentDir } from "@oh-my-pi/pi-coding-agent";
import { projectKey } from "./storage.js";
import type { CronJob } from "./types.js";

/** How long claim files are kept before pruning. */
export const CLAIM_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

const HOUR_MS = 60 * 60 * 1000;

function shortHash(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 16);
}

/** Root directory holding one project's singleton claims. */
export function claimRoot(cwd: string): string {
  return path.join(getAgentDir(), "schedule-prompts", "claims", projectKey(cwd));
}

/**
 * The occurrence key a singleton job competes for. Every session must derive
 * the same value for the same scheduled tick:
 * - `interval`: epoch-aligned ticks, so sessions started at different times
 *   compete for the same tick.
 * - `cron`: the second the tick fired.
 * - `once`: the scheduled timestamp itself.
 */
export function claimOccurrence(
  job: Pick<CronJob, "type" | "intervalMs" | "schedule">,
  now = Date.now(),
): number {
  if (job.type === "interval" && job.intervalMs) {
    return Math.floor(now / job.intervalMs) * job.intervalMs;
  }
  if (job.type === "once") {
    const at = Date.parse(job.schedule);
    if (!Number.isNaN(at)) return Math.floor(at / 1000) * 1000;
  }
  return Math.floor(now / 1000) * 1000;
}

/**
 * Claim file for a job occurrence, bucketed by UTC hour so no directory grows
 * without bound.
 */
export function claimFilePath(
  cwd: string,
  job: Pick<CronJob, "id">,
  occurrenceAt: number,
): string {
  const hourBucket = new Date(Math.floor(occurrenceAt / HOUR_MS) * HOUR_MS)
    .toISOString()
    .slice(0, 13);
  return path.join(
    claimRoot(cwd),
    shortHash(job.id),
    hourBucket,
    `${shortHash(`${job.id}:${occurrenceAt}`)}.claim`,
  );
}

/**
 * Try to win this job occurrence for `sessionId`. Returns true only for the
 * single caller that created the claim file; false when another session
 * already claimed it or the claim could not be written (fail closed: better
 * to skip a run than to double-fire a shared job).
 */
export function tryClaim(
  cwd: string,
  job: Pick<CronJob, "id">,
  sessionId: string | undefined,
  occurrenceAt: number,
): boolean {
  const file = claimFilePath(cwd, job, occurrenceAt);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(
      file,
      JSON.stringify({
        jobId: job.id,
        sessionId,
        claimedAt: occurrenceAt,
        pid: process.pid,
        writtenAt: new Date().toISOString(),
      }),
      { encoding: "utf-8", flag: "wx" },
    );
    return true;
  } catch {
    return false;
  }
}

/**
 * Delete claim files older than `maxAgeMs` and remove directories left empty.
 * Returns the number of claim files removed.
 */
export function pruneClaims(
  cwd: string,
  now = Date.now(),
  maxAgeMs = CLAIM_RETENTION_MS,
): number {
  const root = claimRoot(cwd);
  let removed = 0;

  const walk = (dir: string): boolean => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return false;
    }
    let empty = true;
    for (const entry of entries) {
      const entryPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (walk(entryPath)) {
          try {
            fs.rmdirSync(entryPath);
          } catch {
            empty = false;
          }
        } else {
          empty = false;
        }
        continue;
      }
      try {
        const stat = fs.statSync(entryPath);
        if (now - stat.mtimeMs >= maxAgeMs) {
          fs.unlinkSync(entryPath);
          removed++;
          continue;
        }
      } catch {
        // Race with another process pruning; treat as handled.
        continue;
      }
      empty = false;
    }
    return empty;
  };

  walk(root);
  return removed;
}
