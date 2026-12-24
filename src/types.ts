import { type } from "@oh-my-pi/omptype";

/**
 * Type of cron job
 */
export type CronJobType = "cron" | "once" | "interval" | "idle";

/**
 * Status of the last job execution
 */
export type CronJobStatus = "success" | "error" | "running";

/**
 * A scheduled cron job
 */
export interface CronJob {
  /** Unique identifier */
  id: string;
  /** Human-readable name */
  name: string;
  /** Cron expression, ISO timestamp, or interval description */
  schedule: string;
  /** The prompt to execute */
  prompt: string;
  /** Whether the job is enabled */
  enabled: boolean;
  /** Type of job */
  type: CronJobType;
  /** Duration in milliseconds: the period for `interval`, the idle threshold for `idle` */
  intervalMs?: number;
  /** When the job was created */
  createdAt: string;
  /** Last execution timestamp */
  lastRun?: string;
  /** Status of last execution */
  lastStatus?: CronJobStatus;
  /** Next scheduled run (computed) */
  nextRun?: string;
  /** Number of times executed */
  runCount: number;
  /** Optional cap on total executions; the job disables itself once runCount reaches this. */
  maxRuns?: number;
  /** Optional description */
  description?: string;
  /** If set, run the prompt in a separate in-process session under this model when the job fires, instead of injecting it into the current chat. */
  model?: string;
  /** Only for jobs with `model` set. If true, the parent session is woken up to react to the separate session's result. Default false (result lands in chat silently). */
  notify?: boolean;
  /** Only for jobs with `model` set. If true, loads all registered extensions. If an array of package names, only those extensions. Default undefined (none). */
  extensions?: boolean | string[];
  /** Only for jobs with `model` set. If true, loads all skills. If an array of skill names, only those skills. Default undefined (none). */
  skills?: boolean | string[];
  /** Session id this job is bound to. When absent, every pi in the cwd loads it. */
  session?: string;
  /**
   * Shared workdir job only: exactly one pi session fires each occurrence,
   * coordinated through claim files. Rejected for session-bound and idle jobs.
   */
  singleton?: boolean;
  /** Singleton only. Default true: non-TUI sessions wait briefly so an open TUI can win. */
  singletonPreferTui?: boolean;
}

/**
 * Persistent storage for cron jobs
 */
export interface CronStore {
  /** Canonical project path the store belongs to. Informational; the file name is the key. */
  cwd?: string;
  /** Set once the project's legacy `<cwd>/.pi/schedule-prompts.json` has been imported. */
  legacyImported?: boolean;
  jobs: CronJob[];
  version: number;
}

/**
 * Tool result details for LLM context
 */
export interface CronToolDetails {
  action: string;
  jobs: CronJob[];
  error?: string;
  jobId?: string;
  jobName?: string;
}

/**
 * Tool parameter schema
 */
export const CronToolParams = type({
  action: type("'add' | 'remove' | 'list' | 'enable' | 'disable' | 'update' | 'cleanup'").describe(
    "Action to perform. 'cleanup' deletes every disabled job.",
  ),
  "name?": type("string").describe("Job name, unique among jobs. Auto-generated if omitted."),
  "schedule?": type("string").describe(
    "Required for add. Format depends on 'type': cron = 6 fields 'sec min hour day month weekday' in local time ('0 */5 * * * *' = every 5 minutes); once = relative '+N' plus s/m/h/d ('+10m', '+2h') or an ISO timestamp at least 5s in the future; interval/idle = N plus s/m/h/d ('30s', '1h'), max 24d. On update, the new schedule must fit the job's existing type.",
  ),
  "prompt?": type("string").describe(
    "Required for add. The instruction to run when the job fires. Without 'model' it arrives in this chat as a user message, so write it as an instruction to yourself. With 'model' it is the whole task for a session that has no chat history, so include every detail it needs.",
  ),
  "jobId?": type("string").describe(
    "Job ID from the add or list output. Required for remove, enable, disable and update.",
  ),
  "type?": type("'cron' | 'once' | 'interval' | 'idle'").describe(
    "Job type; must match the schedule's format. 'cron' (default): recurring, 6-field cron. 'once': a single run at a relative ('+10s') or ISO time. 'interval': repeats every duration ('5m'). 'idle': fires once after the user has been inactive for the duration ('10m') and your current turn has finished; it re-arms only after new user activity. Cannot be changed by update.",
  ),
  "description?": type("string").describe("Optional job description"),
  "model?": type("string").describe(
    "Optional. When the job fires, run its prompt in a separate session under this model (e.g. 'haiku', 'sonnet', or 'provider/model-id') instead of sending it to this chat. That session works in the same directory with bash/read/edit/write/grep/find/ls, but cannot see this conversation; a snippet of its reply is posted to this chat. Must be a non-empty string; to switch a job back to inline, remove and re-add it without 'model'.",
  ),
  "notify?": type("boolean").describe(
    "Only for jobs with 'model' set. If true, the separate session's result is sent to you as a new message so you can react to it. Default false: the result is shown in chat without interrupting you. Use only for low-frequency jobs.",
  ),
  "extensions?": type("boolean | string[]").describe(
    "Only for jobs with 'model' set. Boolean: load all registered extensions; string array: load only these extension package names. Either way the full builtin toolset is available.",
  ),
  "skills?": type("boolean | string[]").describe(
    "Only for jobs with 'model' set. Boolean: load all skills; string array: load only these skill names.",
  ),
  "maxRuns?": type("number").describe(
    "Optional. Maximum number of total executions before the job disables itself (positive integer, e.g. 5 = fire 5 times then stop). Works with cron, interval and idle jobs.",
  ),
  "scope?": type("'session' | 'workdir'").describe(
    "Job scope for add/update. 'session' binds the job to this pi session; 'workdir' shares it across every pi in this cwd. Defaults to the schedule-prompts defaultJobScope setting.",
  ),
  "singleton?": type("boolean").describe(
    "Shared workdir jobs only. If true, exactly one pi session fires each occurrence (others skip it) via cross-process claim files. Rejected for 'session' scope and 'idle' jobs.",
  ),
  "singletonPreferTui?": type("boolean").describe(
    "Only for singleton jobs. Default true: non-TUI sessions wait ~1.5s before claiming so an open TUI wins. Set false so all sessions claim immediately.",
  ),
});

export type CronToolParamsType = typeof CronToolParams.infer;

/**
 * Event emitted when a job is added, removed, or updated
 */
export interface CronChangeEvent {
  type: "add" | "remove" | "update" | "fire" | "error";
  job?: CronJob;
  jobId?: string;
  error?: string;
}
