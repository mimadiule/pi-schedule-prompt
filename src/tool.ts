import type { ToolDefinition } from "@oh-my-pi/pi-coding-agent";
import { nanoid } from "nanoid";
import { CronScheduler, displaySchedule, formatLocal } from "./scheduler.js";
import type { JobScope, ScheduleSettings } from "./settings.js";
import type { CronStorage } from "./storage.js";
import type { CronJob, CronJobType, CronToolDetails } from "./types.js";
import { CronToolParams } from "./types.js";

/**
 * Create the heartbeat_prompt tool definition.
 * `getDefaultScope` is a getter so live setting toggles affect the next `add`.
 */
export function createCronTool(
  getStorage: () => CronStorage,
  getScheduler: () => CronScheduler,
  getDefaultScope: () => JobScope = () => "session",
  getSettings: () => ScheduleSettings = () => ({}),
): ToolDefinition<typeof CronToolParams, CronToolDetails> {
  return {
    name: "heartbeat_prompt",
    label: "Heartbeat Prompt",
    description:
      "Schedule a prompt to run later, triggered by time or by user inactivity. Use it when the user wants something to happen at a time ('every morning', 'in 10 minutes', 'at 5pm') or after they have been inactive ('if I'm away for 15 minutes'). To do work now or in parallel, do it directly instead of scheduling it a few seconds out.\n" +
      "This tool is provided by the omp-heartbeat extension (formerly schedule_prompt). Call it directly for scheduling, reminders, deferrals, and idle tasks (action='list' to inspect jobs, action='add' to create one); do not inspect project files to learn how to use it.\n" +
      "IMPORTANT: action='add' requires 'schedule' and 'prompt', and 'type' must match the schedule's format: 'cron' (default) takes a 6-field cron expression ('0 0 9 * * *' = 9am daily); 'once' takes a relative time ('+10m') or ISO timestamp; 'interval' and 'idle' take a duration ('5m').\n" +
      "When a job fires without 'model', its prompt arrives in this chat as a user message for you to act on. With 'model', it runs in a separate session that cannot see this chat. Jobs fire only while pi is running. You cannot add jobs while a scheduled prompt is among the last few messages of this chat (prevents loops); ask the user to retry after the next exchange.\n" +
      "Scope: 'session' binds the job to this pi session; 'workdir' lets every pi in this cwd schedule it. Non-idle workdir jobs are singleton only when singleton=true (or the defaultSingleton setting is on): sessions race through claim files so each due time fires once. Without singleton, every session fires duplicates; singletonPreferTui=false drops the brief TUI preference window.\n" +
      "Actions: add (schedule+prompt); list (shows jobs and their IDs); update (jobId; changes any field except 'type'; to change type, remove and re-add); enable/disable/remove (jobId); cleanup (deletes all disabled jobs).",
    parameters: CronToolParams,

    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const storage = getStorage();
      const scheduler = getScheduler();
      const settings = getSettings();
      
      // Prevent recursive scheduling from within scheduled prompts
      if (params.action === "add") {
        const entries = ctx.sessionManager.getEntries();
        const recentEntries = entries.slice(-10); // Check last 10 entries
        const hasScheduledPrompt = recentEntries.some(
          (entry) => entry.type === "custom" && entry.customType === "scheduled_prompt"
        );
        
        if (hasScheduledPrompt) {
          throw new Error(
            "Cannot create scheduled prompts from within a scheduled prompt execution. This prevents infinite loops."
          );
        }
      }
      
      const action = params.action;
      const details: CronToolDetails = {
        action,
        jobs: [],
      };

      try {
        switch (action) {
          case "add": {
            if (!params.schedule || !params.prompt) {
              const missing = [];
              if (!params.schedule) missing.push("'schedule'");
              if (!params.prompt) missing.push("'prompt'");
              throw new Error(
                `Missing required parameters for add action: ${missing.join(" and ")}. You must provide both schedule (e.g., '+10s', '*/5 * * * * *') and prompt (the text to execute). Set 'type' to match the schedule: 'once' for '+10s' or ISO, 'interval'/'idle' for '5m', 'cron' for 6-field cron.`
              );
            }
            // Defense-in-depth — tool callers can bypass the schema by passing params directly.
            if (params.model !== undefined && params.model.length === 0) {
              throw new Error(
                "'model' must be a non-empty string. Omit the field for inline (no-model) jobs."
              );
            }
            if (params.model !== undefined && settings.disableSubagents === true) {
              throw new Error(
                "'model' was given but Subagents are disabled in schedule-prompts settings; omit 'model' to run inline or enable subagents first."
              );
            }

            // Generate name if not provided
            const jobName = params.name || `job-${nanoid(6)}`;

            // Check for duplicate names
            if (storage.hasJobWithName(jobName)) {
              throw new Error(
                `A job named "${jobName}" already exists. Please use a different name or remove the existing job first.`
              );
            }

            const type = (params.type || "cron") as CronJobType;
            if (params.maxRuns !== undefined && (!Number.isInteger(params.maxRuns) || params.maxRuns < 1)) {
              throw new Error("'maxRuns' must be a positive integer (e.g. 5).");
            }
            const validated = CronScheduler.validateSchedule(type, params.schedule);
            if (!validated.ok) throw new Error(validated.error);
            const schedule = validated.schedule;
            const intervalMs = validated.intervalMs;

            const explicitScope = params.scope;
            let scope: JobScope = explicitScope ?? getDefaultScope();
            const defaultSingleton = settings.defaultSingleton === true;
            if (params.singleton === true && explicitScope === "session") {
              throw new Error("'singleton' applies only to workdir jobs; use scope='workdir' or drop 'singleton'.");
            }
            if (params.singleton === true && type === "idle") {
              throw new Error("'singleton' is not supported for idle jobs.");
            }
            if (params.singleton === true) {
              // A singleton job cannot be session-bound: promote the defaulted scope.
              scope = "workdir";
            } else if (
              explicitScope === undefined &&
              defaultSingleton &&
              scope === "session" &&
              params.singleton === undefined
            ) {
              // defaultSingleton makes new jobs shared workdir singletons unless
              // the caller explicitly picked session scope.
              scope = "workdir";
            }
            const session =
              scope === "session" ? ctx.sessionManager.getSessionId() : undefined;
            const singleton =
              scope === "workdir" && type !== "idle" && params.singleton !== false &&
              (params.singleton === true || defaultSingleton)
                ? true
                : undefined;
            if (params.singletonPreferTui !== undefined && singleton !== true) {
              throw new Error("'singletonPreferTui' applies only to singleton jobs; set 'singleton': true first.");
            }
            const now = new Date().toISOString();
            const job: CronJob = {
              id: nanoid(10),
              name: jobName,
              schedule,
              prompt: params.prompt,
              enabled: true,
              type,
              intervalMs,
              createdAt: now,
              runCount: 0,
              description: params.description,
              model: params.model,
              notify: params.notify,
              extensions: params.extensions,
              skills: params.skills,
              maxRuns: params.maxRuns,
              session,
              singleton,
              singletonPreferTui: singleton === true ? params.singletonPreferTui : undefined,
            };

            storage.addJob(job);
            scheduler.addJob(job);
            details.jobs = [job];
            details.jobId = job.id;
            details.jobName = job.name;

            const modelLine = job.model
              ? `\nModel: ${job.model} (runs in separate session${job.notify ? ", notifies parent" : ""}${job.extensions ? ", extensions" : ""}${job.skills ? ", skills" : ""})`
              : "";
            const maxRunsLine = job.maxRuns !== undefined ? `\nMax runs: ${job.maxRuns}` : "";
            const scopeLine = `\nScope: ${job.session ? "session-bound" : "workdir"}${job.singleton ? " (singleton)" : ""}`;
            return {
              content: [
                {
                  type: "text",
                  text: `✓ Created cron job "${job.name}" (${job.id})\nType: ${job.type}\nSchedule: ${displaySchedule(job)}\nPrompt: ${job.prompt}${modelLine}${scopeLine}${maxRunsLine}`,
                },
              ],
              details,
            };
          }

          case "remove": {
            if (!params.jobId) {
              throw new Error("jobId is required for remove action");
            }

            const job = storage.getJob(params.jobId);
            if (!job) {
              throw new Error(`Job not found: ${params.jobId}`);
            }

            const removed = storage.removeJob(params.jobId);
            if (removed) {
              scheduler.removeJob(params.jobId);
              details.jobId = params.jobId;
              details.jobName = job.name;

              return {
                content: [
                  {
                    type: "text",
                    text: `✓ Removed cron job "${job.name}" (${params.jobId})`,
                  },
                ],
                details,
              };
            }
            throw new Error(`Failed to remove job: ${params.jobId}`);
          }

          case "enable":
          case "disable": {
            if (!params.jobId) {
              throw new Error(`jobId is required for ${action} action`);
            }

            const job = storage.getJob(params.jobId);
            if (!job) {
              throw new Error(`Job not found: ${params.jobId}`);
            }

            const enabled = action === "enable";
            storage.updateJob(params.jobId, { enabled });
            const updated = { ...job, enabled };
            scheduler.updateJob(params.jobId, updated);

            details.jobs = [updated];
            details.jobId = params.jobId;
            details.jobName = job.name;

            return {
              content: [
                {
                  type: "text",
                  text: `✓ ${enabled ? "Enabled" : "Disabled"} cron job "${job.name}" (${params.jobId})`,
                },
              ],
              details,
            };
          }

          case "cleanup": {
            // Only touch jobs this session can see — foreign-session jobs are
            // owned by other pis. Unbound disabled jobs are fair game.
            const mySessionId = ctx.sessionManager.getSessionId();
            const disabledJobs = storage
              .getAllJobs()
              .filter((j) => !j.enabled && CronScheduler.isLoadedFor(j, mySessionId));

            if (disabledJobs.length === 0) {
              details.jobs = [];
              return {
                content: [
                  {
                    type: "text",
                    text: "No disabled jobs to clean up",
                  },
                ],
                details,
              };
            }

            for (const job of disabledJobs) {
              storage.removeJob(job.id);
              scheduler.removeJob(job.id);
            }

            details.jobs = disabledJobs;

            return {
              content: [
                {
                  type: "text",
                  text: `✓ Removed ${disabledJobs.length} disabled job(s):\n${disabledJobs.map((j) => `  - ${j.name} (${j.id})`).join("\n")}`,
                },
              ],
              details,
            };
          }

          case "update": {
            if (!params.jobId) {
              throw new Error("jobId is required for update action");
            }

            const job = storage.getJob(params.jobId);
            if (!job) {
              throw new Error(`Job not found: ${params.jobId}`);
            }

            // Reject empty-string model (schema also enforces minLength: 1).
            // To switch a job from separate-session → inline mode, remove and
            // re-add it without `model` — there's no in-place clearing.
            if (params.model !== undefined && params.model.length === 0) {
              throw new Error(
                "'model' must be a non-empty string. To switch a job back to inline, remove and re-add it without 'model'."
              );
            }
            if (params.model !== undefined && settings.disableSubagents === true) {
              throw new Error(
                "'model' was given but Subagents are disabled in schedule-prompts settings; enable subagents first."
              );
            }

            const updates: Partial<CronJob> = {};
            if (params.name && params.name !== job.name) {
              if (storage.hasJobWithName(params.name)) {
                throw new Error(
                  `A job named "${params.name}" already exists. Please use a different name.`
                );
              }
              updates.name = params.name;
            }
            if (params.prompt) updates.prompt = params.prompt;
            if (params.description !== undefined) updates.description = params.description;
            if (params.model !== undefined) updates.model = params.model;
            if (params.notify !== undefined) updates.notify = params.notify;
            if (params.extensions !== undefined) updates.extensions = params.extensions;
            if (params.skills !== undefined) updates.skills = params.skills;
            if (params.maxRuns !== undefined) {
              if (!Number.isInteger(params.maxRuns) || params.maxRuns < 1) {
                throw new Error("'maxRuns' must be a positive integer (e.g. 5).");
              }
              updates.maxRuns = params.maxRuns;
            }

            if (params.schedule) {
              // Same resolution rules as `add`: relative time (`+5m`) → ISO,
              // ISO accepted as-is, cron validated by croner.
              const validated = CronScheduler.validateSchedule(job.type, params.schedule);
              if (!validated.ok) throw new Error(validated.error);
              updates.schedule = validated.schedule;
              if (validated.intervalMs !== undefined) updates.intervalMs = validated.intervalMs;
            }

            const nextSession =
              params.scope === undefined
                ? job.session
                : params.scope === "session"
                  ? ctx.sessionManager.getSessionId()
                  : undefined;
            const nextSingleton =
              params.singleton === true
                ? true
                : params.singleton === false
                  ? false
                  : job.singleton === true;
            if (nextSingleton && nextSession) {
              throw new Error("'singleton' applies only to workdir jobs; use scope='workdir' or set singleton=false.");
            }
            if (nextSingleton && job.type === "idle") {
              throw new Error("'singleton' is not supported for idle jobs.");
            }
            if (params.singletonPreferTui !== undefined && !nextSingleton) {
              throw new Error("'singletonPreferTui' applies only to singleton jobs; enable 'singleton' first.");
            }
            if (params.scope !== undefined) updates.session = nextSession;
            if (params.scope !== undefined || params.singleton !== undefined) {
              updates.singleton = nextSingleton ? true : undefined;
            }
            if (params.singletonPreferTui !== undefined) {
              updates.singletonPreferTui = params.singletonPreferTui;
            } else if (params.singleton === false) {
              updates.singletonPreferTui = undefined;
            }

            storage.updateJob(params.jobId, updates);
            const updated = { ...job, ...updates };
            scheduler.updateJob(params.jobId, updated);

            details.jobs = [updated];
            details.jobId = params.jobId;
            details.jobName = updated.name;

            return {
              content: [
                {
                  type: "text",
                  text: `✓ Updated cron job "${updated.name}" (${params.jobId})`,
                },
              ],
              details,
            };
          }

          case "list": {
            const mySessionId = ctx.sessionManager.getSessionId();
            const jobs = storage
              .getAllJobs()
              .filter((j) => CronScheduler.isLoadedFor(j, mySessionId));
            details.jobs = jobs;

            if (jobs.length === 0) {
              return {
                content: [{ type: "text", text: "No cron jobs configured." }],
                details,
              };
            }

            const lines = ["Configured cron jobs:", ""];
            for (const job of jobs) {
              const status = job.enabled ? "✓" : "✗";
              const nextRun = scheduler.getNextRun(job.id);
              const nextStr = nextRun ? `Next: ${formatLocal(nextRun)}` : "";
              const lastStr = job.lastRun ? `Last: ${formatLocal(job.lastRun)}` : "Never run";

              lines.push(`${status} ${job.name} (${job.id})`);
              lines.push(`  Type: ${job.type} | Schedule: ${displaySchedule(job)}`);
              if (job.model) {
                lines.push(`  Model: ${job.model} (runs in separate session${job.notify ? ", notifies parent" : ""}${job.extensions ? ", extensions" : ""}${job.skills ? ", skills" : ""})`);
              }
              const scopeStr = job.session
                ? "session-bound"
                : job.type === "idle"
                  ? "workdir"
                  : job.singleton === true
                    ? "workdir (singleton)"
                    : "workdir (duplicates allowed)";
              lines.push(`  Scope: ${scopeStr}`);
              lines.push(`  Prompt: ${job.prompt}`);
              lines.push(`  ${lastStr} ${nextStr ? `| ${nextStr}` : ""}`);
              const maxRunsStr = job.maxRuns !== undefined ? `/${job.maxRuns}` : "";
              lines.push(`  Runs: ${job.runCount}${maxRunsStr} | Status: ${job.lastStatus || "pending"}`);
              if (job.description) {
                lines.push(`  Description: ${job.description}`);
              }
              lines.push("");
            }

            return {
              content: [{ type: "text", text: lines.join("\n") }],
              details,
            };
          }

          default:
            throw new Error(`Unknown action: ${action}`);
        }
      } catch (error) {
        details.error = error instanceof Error ? error.message : String(error);
        return {
          content: [
            {
              type: "text",
              text: `✗ Error: ${details.error}`,
            },
          ],
          details,
        };
      }
    },

    renderCall(params, _options, theme) {
      const action = params.action;
      const name = params.name || params.jobId || "";
      const actionText = theme.fg("accent", action);
      const nameText = theme.fg("text", name);

      let text: string;
      switch (action) {
        case "add":
          text = `Adding cron job: ${nameText}`;
          break;
        case "remove":
          text = `Removing cron job: ${nameText}`;
          break;
        case "enable":
        case "disable":
          text = `${actionText.charAt(0).toUpperCase() + actionText.slice(1)} job: ${nameText}`;
          break;
        case "update":
          text = `Updating cron job: ${nameText}`;
          break;
        case "list":
          text = `Listing all cron jobs`;
          break;
        default:
          text = `${actionText} cron job`;
      }
      return { render: () => [text] };
    },

    renderResult(result, _options, theme) {
      if (!result.details) {
        const text = result.content.map((c) => (c.type === "text" ? c.text : "")).join("\n");
        return { render: () => [text] };
      }

      const details = result.details;
      const lines: string[] = [];

      // Show action result
      if (details.error) {
        lines.push(theme.fg("error", `✗ Error: ${details.error}`));
      } else {
        const action = details.action;
        const jobName = details.jobName || details.jobId || "";
        lines.push(theme.fg("success", `✓ ${action} ${jobName}`));
      }

      // Show job table for list action
      if (details.action === "list" && details.jobs.length > 0) {
        lines.push("");
        lines.push(theme.bold("Cron Jobs:"));
        for (const job of details.jobs) {
          const status = job.enabled ? theme.fg("success", "✓") : theme.fg("muted", "✗");
          lines.push(`${status} ${theme.fg("text", job.name)} ${theme.fg("dim", `(${job.id})`)}`);
          lines.push(
            `  ${theme.fg("dim", "Type:")} ${job.type} ${theme.fg("dim", "| Schedule:")} ${displaySchedule(job)}`
          );
          const scopeStr = job.session
            ? "session-bound"
            : job.type === "idle"
              ? "workdir"
              : job.singleton === true
                ? "workdir (singleton)"
                : "workdir (duplicates allowed)";
          lines.push(`  ${theme.fg("dim", "Scope:")} ${scopeStr}`);
          if (job.model) {
            const subagentTag = job.notify ? "(subagent, notifies parent)" : "(subagent)";
            const tags = [];
            if (job.extensions) tags.push("extensions");
            if (job.skills) tags.push("skills");
            const tagStr = tags.length ? ", " + tags.join(" + ") : "";
            lines.push(`  ${theme.fg("dim", "Model:")} ${job.model} ${theme.fg("dim", subagentTag)}${tagStr}`);
          }
          lines.push(`  ${theme.fg("dim", "Prompt:")} ${job.prompt}`);
          if (job.lastRun) {
            lines.push(`  ${theme.fg("dim", "Last run:")} ${formatLocal(job.lastRun)}`);
          }
          const maxRunsStr = job.maxRuns !== undefined ? `/${job.maxRuns}` : "";
          lines.push(`  ${theme.fg("dim", "Runs:")} ${job.runCount}${maxRunsStr}`);
        }
      }

      return { render: () => lines };
    },
  };
}
