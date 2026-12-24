import * as fs from "node:fs";
import * as path from "node:path";

export interface StoreLockOptions {
  /** Total time to wait for the lock before giving up. Default 5s. */
  timeoutMs?: number;
  /**
   * Age after which a lock is considered abandoned even if its pid looks
   * alive (crashed process with a reused pid, hung writer). Default 10s.
   */
  staleMs?: number;
  /** Sleep between acquisition attempts. Default 10ms. */
  pollMs?: number;
}

const DEFAULT_TIMEOUT_MS = 5_000;
const DEFAULT_STALE_MS = 10_000;
const DEFAULT_POLL_MS = 10;

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means the process exists but belongs to someone else.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Synchronous sleep so the store API can stay synchronous. */
function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function isStaleLock(lockDir: string, staleMs: number): boolean {
  const ownerPath = path.join(lockDir, "owner.json");
  try {
    const owner = JSON.parse(fs.readFileSync(ownerPath, "utf-8")) as {
      pid?: unknown;
      createdAt?: unknown;
    };
    if (typeof owner.pid === "number" && !isProcessAlive(owner.pid)) return true;
    if (typeof owner.createdAt === "number" && Date.now() - owner.createdAt >= staleMs) return true;
    return false;
  } catch {
    // Owner file missing (creator has not written it yet) or unreadable: fall
    // back to the lock directory's age.
    try {
      return Date.now() - fs.statSync(lockDir).mtimeMs >= staleMs;
    } catch {
      // The holder released it between our EEXIST and this check.
      return true;
    }
  }
}

/**
 * Run `fn` while holding a cross-process lock directory next to the store.
 *
 * The lock is an atomically created directory (`mkdir`) with an `owner.json`
 * (pid + createdAt). A contending process waits for the holder to release it,
 * or reclaims it when the owner is dead or the lock exceeded `staleMs`.
 *
 * Not re-entrant: never call a locked `CronStorage` method from inside `fn`.
 */
export function withStoreLock<T>(
  lockDir: string,
  fn: () => T,
  options: StoreLockOptions = {},
): T {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const staleMs = options.staleMs ?? DEFAULT_STALE_MS;
  const pollMs = options.pollMs ?? DEFAULT_POLL_MS;
  const startedAt = Date.now();
  fs.mkdirSync(path.dirname(lockDir), { recursive: true });

  while (true) {
    try {
      fs.mkdirSync(lockDir);
      try {
        fs.writeFileSync(
          path.join(lockDir, "owner.json"),
          JSON.stringify({ pid: process.pid, createdAt: Date.now() }),
          "utf-8",
        );
      } catch {
        // Owner metadata is advisory; the directory itself is the lock.
      }
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (isStaleLock(lockDir, staleMs)) {
        const moved = `${lockDir}.stale-${process.pid}-${Date.now()}`;
        try {
          fs.renameSync(lockDir, moved);
          fs.rmSync(moved, { recursive: true, force: true });
        } catch {
          // Another contender reclaimed it first; retry the mkdir.
        }
        continue;
      }
      if (Date.now() - startedAt >= timeoutMs) {
        throw new Error(`Timed out waiting for schedule store lock: ${lockDir}`);
      }
      sleepSync(pollMs);
    }
  }

  try {
    return fn();
  } finally {
    try {
      fs.rmSync(lockDir, { recursive: true, force: true });
    } catch {
      // Best effort — a leftover lock is reclaimed by the stale check.
    }
  }
}
