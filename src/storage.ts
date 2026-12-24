import { createHash, randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { getAgentDir } from "@oh-my-pi/pi-coding-agent";
import { CONFIG_DIR_NAME } from "@oh-my-pi/pi-utils";
import { withStoreLock } from "./storage-lock.js";
import type { CronJob, CronStore } from "./types.js";

const LEGACY_FILE = "schedule-prompts.json";

/**
 * The real path of `cwd`, so a symlinked path and its target share one store.
 * Falls back to the resolved path when it cannot be resolved (e.g. deleted dir).
 */
export function canonicalProjectPath(cwd: string): string {
  const resolved = path.resolve(cwd);
  try {
    return fs.realpathSync.native(resolved);
  } catch {
    return resolved;
  }
}

/** Store key for a project: sha256 of its canonical path (same scheme as pi-subagents' missions). */
export function projectKey(cwd: string): string {
  return createHash("sha256").update(canonicalProjectPath(cwd)).digest("hex");
}

/** Outcome of a legacy-store migration attempt, for the caller to report. */
export type LegacyMigration = "none" | "migrated" | "untrusted" | "failed";

/**
 * Persists scheduled prompts as per-project runtime state in the pi agent dir:
 * `<agentDir>/schedule-prompts/projects/<sha256(realpath(cwd))>.json`.
 *
 * `getAgentDir()` honors `PI_CODING_AGENT_DIR`, so each pi profile has its own
 * store, and the per-project key keeps one project's jobs from loading in
 * another. The project path is written into the file so it can be identified
 * when browsing or hand-editing.
 */
export class CronStorage {
  private readonly storePath: string;
  private readonly storeDir: string;
  private readonly lockDir: string;
  private readonly projectPath: string;
  private readonly legacyStorePath: string;

  constructor(cwd: string) {
    this.projectPath = canonicalProjectPath(cwd);
    this.storeDir = path.join(getAgentDir(), "schedule-prompts", "projects");
    this.storePath = path.join(this.storeDir, `${projectKey(cwd)}.json`);
    this.lockDir = `${this.storePath}.lock`;
    this.legacyStorePath = path.join(cwd, CONFIG_DIR_NAME, LEGACY_FILE);
  }

  /**
   * One-time import of a pre-0.5 `<cwd>/.pi/schedule-prompts.json`, gated on
   * pi's project-trust decision (`ctx.isProjectTrusted()`). The legacy file is
   * left in place as a backup.
   *
   * The import is recorded as `legacyImported` in the store, not inferred from
   * the store existing: a project that was untrusted at first can gain a store
   * (the user adds a job) and still import its legacy jobs once trusted. Legacy
   * jobs are merged by id, so jobs already in the store win.
   */
  migrateLegacy(trusted: boolean): LegacyMigration {
    if (!fs.existsSync(this.legacyStorePath)) return "none";
    // Refuse before creating the lock directory, so an untrusted project
    // leaves no trace in the agent dir.
    if (!trusted) return "untrusted";
    try {
      return withStoreLock(this.lockDir, () => {
        let current: CronStore = { jobs: [], version: 1 };
        if (fs.existsSync(this.storePath)) {
          // Parse directly rather than via load(): a corrupt store must fail the
          // import, not be overwritten with the legacy jobs.
          current = JSON.parse(fs.readFileSync(this.storePath, "utf-8")) as CronStore;
          if (current.legacyImported) return "none";
        }
        const legacy = JSON.parse(fs.readFileSync(this.legacyStorePath, "utf-8")) as Partial<CronStore>;
        if (!Array.isArray(legacy.jobs)) throw new Error("missing jobs array");
        const known = new Set(current.jobs.map((j) => j.id));
        const imported = legacy.jobs.filter((j) => !known.has(j.id));
        this.saveUnlocked({
          ...current,
          version: current.version ?? legacy.version ?? 1,
          jobs: [...current.jobs, ...imported],
          legacyImported: true,
        });
        return "migrated";
      });
    } catch (error) {
      console.error(`Failed to migrate legacy scheduled prompts from ${this.legacyStorePath}:`, error);
      return "failed";
    }
  }

  /**
   * Load scheduled prompts from disk
   */
  load(): CronStore {
    try {
      if (fs.existsSync(this.storePath)) {
        const data = fs.readFileSync(this.storePath, "utf-8");
        const store = JSON.parse(data) as CronStore;
        return store;
      }
    } catch (error) {
      console.error("Failed to load scheduled prompts:", error);
    }

    // Return empty store if file doesn't exist or is corrupted
    return { jobs: [], version: 1 };
  }

  /**
   * Save scheduled prompts to disk (read-modify-write callers must hold the
   * lock; direct callers go through the locked `save`).
   */
  save(store: CronStore): void {
    withStoreLock(this.lockDir, () => this.saveUnlocked(store));
  }

  private saveUnlocked(store: CronStore): void {
    // Write atomically using a per-writer temp file: a fixed temp path would
    // let two processes overwrite/rename each other's half-written snapshot.
    // `cwd` goes first so a hand-editor sees which project the file belongs to.
    const tempPath = `${this.storePath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
    try {
      fs.mkdirSync(this.storeDir, { recursive: true });
      const data: CronStore = {
        cwd: this.projectPath,
        version: store.version,
        ...(store.legacyImported ? { legacyImported: true } : {}),
        jobs: store.jobs,
      };
      fs.writeFileSync(tempPath, JSON.stringify(data, null, 2), "utf-8");
      fs.renameSync(tempPath, this.storePath);
    } catch (error) {
      try {
        fs.unlinkSync(tempPath);
      } catch {
        // Temp file may not exist if the failure was before the write.
      }
      console.error("Failed to save scheduled prompts:", error);
      throw error;
    }
  }

  /**
   * Check if a job name already exists
   */
  hasJobWithName(name: string): boolean {
    const store = this.load();
    return store.jobs.some((j) => j.name === name);
  }

  /**
   * Add a new job
   */
  addJob(job: CronJob): void {
    withStoreLock(this.lockDir, () => {
      const store = this.load();
      store.jobs.push(job);
      this.saveUnlocked(store);
    });
  }

  /**
   * Remove a job by ID
   */
  removeJob(id: string): boolean {
    return withStoreLock(this.lockDir, () => {
      const store = this.load();
      const initialLength = store.jobs.length;
      store.jobs = store.jobs.filter((j) => j.id !== id);

      if (store.jobs.length < initialLength) {
        this.saveUnlocked(store);
        return true;
      }
      return false;
    });
  }

  /**
   * Update a job by ID
   */
  updateJob(id: string, partial: Partial<CronJob>): boolean {
    return withStoreLock(this.lockDir, () => {
      const store = this.load();
      const job = store.jobs.find((j) => j.id === id);

      if (job) {
        Object.assign(job, partial);
        this.saveUnlocked(store);
        return true;
      }
      return false;
    });
  }

  /**
   * Atomically increment a job's `runCount` (and optionally set `nextRun`).
   * Reads the count under the store lock, so two sessions firing the same
   * shared job cannot lose an increment. Returns the updated job, or undefined
   * when the job no longer exists.
   */
  incrementRunCount(id: string, nextRun?: string): CronJob | undefined {
    return withStoreLock(this.lockDir, () => {
      const store = this.load();
      const job = store.jobs.find((j) => j.id === id);
      if (!job) return undefined;
      job.runCount = (job.runCount ?? 0) + 1;
      if (nextRun !== undefined) job.nextRun = nextRun;
      this.saveUnlocked(store);
      return job;
    });
  }

  /**
   * Watch this store file for external changes (another pi process, a hand
   * edit). `onChange` is debounced so an atomic rename shows up once. Returns
   * a stop function.
   */
  watch(onChange: () => void, onError?: (error: unknown) => void): () => void {
    const base = path.basename(this.storePath);
    let stopped = false;
    let debounce: NodeJS.Timeout | undefined;
    let watcher: fs.FSWatcher;
    try {
      fs.mkdirSync(this.storeDir, { recursive: true });
      watcher = fs.watch(this.storeDir, (_event, filename) => {
        if (stopped) return;
        if (filename && filename.toString() !== base) return;
        if (debounce) clearTimeout(debounce);
        debounce = setTimeout(() => {
          debounce = undefined;
          if (!stopped) onChange();
        }, 50);
        debounce.unref?.();
      });
    } catch (error) {
      onError?.(error);
      return () => {};
    }
    watcher.on("error", (error) => {
      if (!stopped) onError?.(error);
    });
    return () => {
      stopped = true;
      clearTimeout(debounce);
      watcher.close();
    };
  }

  /**
   * Get a single job by ID
   */
  getJob(id: string): CronJob | undefined {
    const store = this.load();
    return store.jobs.find((j) => j.id === id);
  }

  /**
   * Get all jobs
   */
  getAllJobs(): CronJob[] {
    const store = this.load();
    return store.jobs;
  }

  /**
   * Get storage file path
   */
  getStorePath(): string {
    return this.storePath;
  }
}
