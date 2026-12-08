// bb-plugin-post-merge-cleanup: registers finished PR jobs and retires their
// thread, worktree and Docker job resources once GitHub confirms the merge.
// The safety policy lives in src/policy.ts; this file wires bb surfaces to it.
import path from "node:path";
import { PluginCliError, cliCommand, defineCli, experimental_PluginRpcRefusal, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { makeRun } from "./src/exec.ts";
import { GENERATED, Hold, PR_URL, buildJob, type BbPort, type Config, type Ctx, type ThreadRow } from "./src/policy.ts";
import { DEFAULT_RETENTION_DAYS, LEGACY_REVISION, MAX_RETENTION_DAYS, Queue, isFinished, sweep, type SweepResult } from "./src/queue.ts";
import { QUEUE_CHANGED, rpcContract, threadIdInput } from "./src/rpc.ts";

type Sdk = BbPluginApi["sdk"];

const MAX_LINES = 200;
const MAX_FIELD = 300;
const clip = (s: string) => (s.length > MAX_FIELD ? `${s.slice(0, MAX_FIELD - 1)}…` : s);
const words = (s: string) => s.split(/[\s,]+/).filter(Boolean);
const listSchema = (pattern: RegExp, what: string) =>
  z.string().max(8192).refine((v) => words(v).every((w) => pattern.test(w)), `Each entry must be ${what}`);

interface LastSweep {
  startedAt: string;
  finishedAt: string;
  trigger: "schedule" | "cli" | "rpc";
  dryRun: boolean;
  active: number;
  errors: number;
  pruned?: number;
  /** The first error lines, when any job failed with a tool or bb error. */
  error: string | null;
}

function sweepOutput({ lines, active, errors, pruned }: SweepResult) {
  const shown = lines.slice(0, MAX_LINES).map(clip);
  if (lines.length > MAX_LINES) shown.push(`… ${lines.length - MAX_LINES} more lines`);
  return { active, errors, pruned, lines: shown };
}

function sweepSummary({ active, errors, pruned }: SweepResult, dry: boolean) {
  return `Sweep: ${active} active, ${errors} errors, ${pruneSummary(pruned, dry)}.`;
}

function pruneSummary(pruned: number, dry: boolean) {
  return `${pruned} finished ${pruned === 1 ? "job" : "jobs"} ${dry ? "would be pruned" : "pruned"}`;
}

function bbPort(sdk: Sdk): BbPort {
  return {
    async thread(threadId) {
      const t = await sdk.threads.get({ threadId });
      return { projectId: t.projectId, environmentId: t.environmentId, archivedAt: t.archivedAt, queuedMessageCount: t.queuedMessageCount };
    },
    async hasPendingTodos(threadId) {
      try {
        return (await sdk.threads.experimental_headState({ threadId })).pendingTodos != null;
      } catch (error) {
        if ((error as { status?: number }).status === 404) return false;
        throw error;
      }
    },
    environment: (environmentId) => sdk.environments.get({ environmentId }),
    async threads() {
      const rows = new Map<string, ThreadRow>();
      for (let offset = 0; offset < 1_000_000; offset += 200) {
        // Leaving `archived` unset lists archived and live threads, as `bb thread list --include-archived` does.
        const page = await sdk.threads.list({ includeHidden: true, limit: 200, offset });
        for (const row of page) rows.set(row.id, row);
        if (page.length < 200) return rows;
      }
      throw new Hold("thread inventory incomplete");
    },
    async events(threadId, afterSeq, limit) {
      return sdk.threads.events.list({ threadId, afterSeq: String(afterSeq), limit: String(limit), order: "asc" });
    },
    async latestEventSeq(threadId) {
      return (await sdk.threads.events.list({ threadId, order: "desc", limit: "1" }))[0]?.seq ?? null;
    },
    async latestPromptId(threadId) {
      return (await sdk.threads.promptHistory({ threadId, limit: "1" }))[0]?.id ?? null;
    },
    async archive(threadId) {
      return (await sdk.threads.archive({ threadId })).archivedThreadIds;
    },
  };
}

export default async function plugin(bb: BbPluginApi) {
  const settings = bb.settings.define({
    enabled: {
      type: "boolean", default: false,
      label: "Run the scheduled sweep",
      description: "Master switch for the background sweep. Commands keep working when it is off.",
    },
    sweepIntervalMinutes: {
      type: "number", default: 20, label: "Sweep interval (minutes)",
      description: "How often the scheduled sweep checks the queue.",
      experimental_schema: z.number().int().min(1).max(1440),
    },
    dryRun: {
      type: "boolean", default: false, label: "Dry-run mode",
      description: "Scheduled sweeps only report what they would do and change nothing.",
    },
    retentionDays: {
      type: "number", default: DEFAULT_RETENTION_DAYS, label: "Keep finished jobs for N days",
      description: `Whole days from 0 to ${MAX_RETENTION_DAYS}. Use 0 to prune finished jobs on the next real sweep.`,
      experimental_schema: z.number().int().min(0).max(MAX_RETENTION_DAYS),
    },
    archiveThreads: {
      type: "boolean", default: true, label: "Archive threads after merge",
      description: "Archive the thread (bb then removes its managed worktree) and remove registered Git worktrees. When off, merged jobs stay queued and their checkouts are kept.",
    },
    mergeDelayMinutes: {
      type: "number", default: 0, label: "Delay after merge (minutes)",
      description: "Wait this long after GitHub reports the merge before cleaning up.",
      experimental_schema: z.number().int().min(0).max(10080),
    },
    repoAllowlist: {
      type: "string", default: "", experimental_multiline: true, label: "Repository allowlist",
      description: "owner/repo per line. Only pull requests into these repositories are registered and cleaned up. Empty allows all.",
      experimental_schema: listSchema(/^[\w.-]+\/[\w.-]+$/, "owner/repo"),
    },
    extraIgnoredDirs: {
      type: "string", default: "", experimental_multiline: true, label: "Extra generated directory names",
      description: `Ignored directories that may be deleted with a worktree, in addition to: ${GENERATED.join(", ")}. One name per line.`,
      experimental_schema: listSchema(/^(?!\.{1,2}$)(?!\.git$)[^/\\]+$/, "a single directory name"),
    },
    dockerCleanup: {
      type: "boolean", default: true, label: "Docker cleanup",
      description: "Remove the job's Compose containers, networks, disposable volumes and Buildx builder.",
    },
    dockerContext: {
      type: "string", default: "desktop-linux", label: "Docker context",
      description: "Docker context to clean up in. It must point at a local engine (npipe:// or unix://).",
      experimental_schema: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/, "Use a Docker context name"),
    },
    dockerJobPrefix: {
      type: "string", default: "bbjob", label: "Docker job-name prefix",
      description: "Job names must be <prefix>-<thread id without thr_>-<8 to 32 hex digits>.",
      experimental_schema: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,31}$/, "Use lowercase letters, digits, - and _"),
    },
    dockerTrim: {
      type: "boolean", default: false, label: "Trim the Docker Desktop disk (Windows)",
      description: "After Docker cleanup, run fstrim on Docker Desktop's WSL data disk so Windows can reclaim space.",
    },
    gitPath: { type: "string", default: "", label: "git executable", description: "Leave empty to find git on PATH." },
    ghPath: { type: "string", default: "", label: "gh executable", description: "Leave empty to find the GitHub CLI on PATH." },
    dockerPath: { type: "string", default: "", label: "docker executable", description: "Leave empty to find docker on PATH." },
  });

  const kv = bb.storage.kv;
  const queue = new Queue(kv);
  const autoPrefix = "autoProject:";
  const autoProjects = async () => new Set((await kv.list(autoPrefix)).map((key) => key.slice(autoPrefix.length)));
  bb.events.on("thread.deleted", async ({ thread }) => { await kv.delete(`skipAuto:${thread.id}`); });
  const invalidate = () => bb.realtime.publish(QUEUE_CHANGED, null);
  settings.onChange(invalidate);
  type Settings = Awaited<ReturnType<typeof settings.get>>;

  async function context(s: Settings): Promise<Ctx> {
    const hostId = (await bb.sdk.system.config()).primaryHostId;
    if (!hostId) throw new Hold("the bb server's machine identity is not available yet");
    const cfg: Config = {
      hostId,
      managedWorktreeRoot: path.join(bb.server.experimental_dataDir, "plugins", "environment-git-worktree", "host-data", "worktrees"),
      generated: new Set([...GENERATED, ...words(s.extraIgnoredDirs)]),
      repoAllowlist: words(s.repoAllowlist).map((r) => r.toLowerCase()),
      archive: s.archiveThreads,
      docker: s.dockerCleanup,
      dockerContext: s.dockerContext,
      dockerPrefix: s.dockerJobPrefix,
      dockerTrim: s.dockerTrim,
      mergeDelayMs: s.mergeDelayMinutes * 60_000,
      now: Date.now,
    };
    const run = makeRun({
      git: s.gitPath || "git", gh: s.ghPath || "gh", docker: s.dockerPath || "docker", wsl: "wsl.exe",
    });
    return { bb: bbPort(bb.sdk), run, cfg };
  }

  let sweeping = false;
  async function withSweep<T>(run: () => Promise<T>): Promise<T> {
    if (sweeping) throw new Hold("a sweep is already running");
    sweeping = true;
    try {
      return await run();
    } finally {
      sweeping = false;
    }
  }

  async function legacyScheduledSweep() {
    const last = await kv.get<LastSweep>("lastSweep");
    return last?.trigger === "schedule" ? last : null;
  }

  async function recordSweep(last: LastSweep) {
    if (last.trigger === "schedule") {
      await kv.set("lastScheduledSweep", last);
    } else if (!await kv.get<LastSweep>("lastScheduledSweep")) {
      // Preserve a pre-upgrade scheduled outcome before a manual sweep overwrites it.
      const legacy = await legacyScheduledSweep();
      if (legacy) await kv.set("lastScheduledSweep", legacy);
    }
    await kv.set("lastSweep", last);
  }

  async function runSweep(s: Settings, dry: boolean, trigger: LastSweep["trigger"]): Promise<SweepResult> {
    const preview = dry && trigger !== "schedule";
    const startedAt = new Date().toISOString();
    try {
      const result = await sweep(await context(s), queue, dry, s.retentionDays, await autoProjects());
      if (preview) return result;
      const prefix = dry ? "[dry-run] " : "";
      for (const line of result.lines) bb.log.info(prefix + clip(line));
      bb.log.info(prefix + sweepSummary(result, dry));
      await recordSweep({
        startedAt, finishedAt: new Date().toISOString(), trigger, dryRun: dry,
        active: result.active, errors: result.errors, pruned: result.pruned,
        error: result.errors ? clip(result.failures.join("; ")) : null,
      });
      return result;
    } catch (error) {
      if (!preview) {
        const message = clip((error as Error).message);
        bb.log.warn(`Sweep failed: ${message}`);
        await recordSweep({
          startedAt, finishedAt: new Date().toISOString(), trigger, dryRun: dry, active: 0, errors: 1, pruned: 0,
          error: message,
        });
      }
      throw error;
    } finally {
      if (!preview) invalidate();
    }
  }

  async function finish(request: Parameters<typeof buildJob>[1]): Promise<string> {
    const job = await buildJob(await context(await settings.get()), request);
    await queue.register(job);
    invalidate();
    return `Post-merge cleanup registered for ${job.url}`;
  }

  async function cancel(threadId: string, revision?: string): Promise<string> {
    const message = await queue.cancel(threadId, revision);
    invalidate();
    return message;
  }

  async function queueSnapshot() {
    const [jobs, last, s] = await Promise.all([queue.all(), kv.get<LastSweep>("lastSweep"), settings.get()]);
    return {
      jobs, last,
      active: jobs.filter((job) => !isFinished(job)).length,
      schedule: { enabled: s.enabled, intervalMinutes: s.sweepIntervalMinutes, dryRun: s.dryRun },
    };
  }

  const manualSweep = (dry: boolean, trigger: "cli" | "rpc") =>
    withSweep(async () => runSweep(await settings.get(), dry, trigger));

  async function reportScheduledError() {
    const previous = await kv.get<LastSweep>("lastScheduledSweep") ?? await legacyScheduledSweep();
    if (previous?.errors) throw new Error(`last sweep ${previous.startedAt}: ${previous.error || "sweep had errors"}`);
  }

  // The schedule ticks every minute; the interval setting decides when a sweep is due,
  // so changing it needs no reload. bb plugin list shows the last tick's status.
  bb.background.schedule("sweep", "* * * * *", async () => {
    const s = await settings.get();
    if (!s.enabled) return;
    if (sweeping) return reportScheduledError();
    await withSweep(async () => {
      const last = await kv.get<number>("lastScheduledAt");
      if (last && Date.now() - last < s.sweepIntervalMinutes * 60_000 - 30_000) {
        return reportScheduledError();
      }
      await kv.set("lastScheduledAt", Date.now());
      const result = await runSweep(s, s.dryRun, "schedule");
      if (result.errors) throw new Error((await kv.get<LastSweep>("lastScheduledSweep"))?.error || "sweep had errors");
    });
  });

  const rpcFail = (error: unknown): never => {
    if (error instanceof Hold) throw new experimental_PluginRpcRefusal({ code: "conflict", message: error.message });
    throw error;
  };
  bb.rpc.register(rpcContract, {
    async markReady({ threadId, environmentId, projectId }) {
      return { message: await finish({ threadId, target: { environmentId, projectId } }).catch(rpcFail) };
    },
    async projects() {
      const [projects, automatic] = await Promise.all([bb.sdk.projects.list({ includePersonal: true }), autoProjects()]);
      return projects.map(({ id, name }) => ({ id, name, automatic: automatic.has(id) }));
    },
    async setAutomatic({ projectId, enabled }) {
      // Serialize opt-out with cleanup so a successful response takes effect before the next deletion.
      await withSweep(async () => {
        if (enabled) {
          await bb.sdk.projects.get({ projectId });
          await kv.set(autoPrefix + projectId, true);
        } else {
          await kv.delete(autoPrefix + projectId);
        }
        invalidate();
      }).catch(rpcFail);
      return null;
    },
    async setSchedule({ enabled }) {
      await settings.experimental_set({ enabled });
      return null;
    },
    async list() {
      const { jobs, last, active, schedule } = await queueSnapshot();
      return {
        schedule, active,
        lastSweep: last ? {
          finishedAt: last.finishedAt, dryRun: last.dryRun, errors: last.errors,
          error: last.error, pruned: last.pruned ?? 0,
        } : null,
        jobs: jobs.map((job) => ({
          thread: job.thread, phase: job.phase, revision: job.revision ?? LEGACY_REVISION,
          ...(job.autoProjectId && { automatic: true }),
          prUrl: typeof job.url === "string" && job.url.length <= MAX_FIELD && PR_URL.test(job.url) ? job.url : null,
          reason: job.message ? clip(job.message) : null, checked: job.checked ?? null,
        })),
      };
    },
    async previewSweep() {
      return { dryRun: true, ...sweepOutput(await manualSweep(true, "rpc").catch(rpcFail)) };
    },
    async sweep() {
      return { dryRun: false, ...sweepOutput(await manualSweep(false, "rpc").catch(rpcFail)) };
    },
    async cancel({ threadId, revision }) {
      return { message: await cancel(threadId, revision).catch(rpcFail) };
    },
  });

  const fail = (error: unknown): never => {
    if (error instanceof Hold) throw new PluginCliError(error.message, { code: "held" });
    throw error;
  };
  const json = { type: "boolean", description: "Emit machine-readable JSON" } as const;

  bb.cli.register(defineCli({
    name: "post-merge-cleanup",
    summary: "Clean up a PR job's thread, worktree and Docker resources after the merge",
    commands: {
      finish: cliCommand({
        summary: "Register this thread's final pushed commit for cleanup after its PR merges",
        description: "Run from the thread that produced the PR, after the work and reviews are finished. Run again after new work.",
        positionals: [{ name: "pr-url", description: "https://github.com/<owner>/<repo>/pull/<n>", required: true }],
        options: {
          worktree: { type: "string", description: "Checkout root to retire; defaults to the current directory" },
          "docker-job": { type: "string", description: "Job-owned Docker Compose project / Buildx builder name: <prefix>-<thread id without thr_>-<8-32 hex>" },
          thread: { type: "string", description: "Owning thread id; defaults to the calling thread" },
        },
        async run(input, ctx) {
          const worktree = input.options.worktree ?? ctx.cwd;
          const text = await finish({
            threadId: input.options.thread ?? ctx.threadId,
            pr: input.positionals["pr-url"],
            worktree: worktree === undefined ? undefined : path.resolve(ctx.cwd ?? "", worktree),
            dockerJob: input.options["docker-job"],
          }).catch(fail);
          return { exitCode: 0, stdout: text };
        },
      }),
      sweep: cliCommand({
        summary: "Check every queued job now and clean up the ones that are merged and safe",
        options: { "dry-run": { type: "boolean", description: "Report only; change nothing" }, json },
        async run(input) {
          const dry = !!input.options["dry-run"];
          const result = await manualSweep(dry, "cli").catch(fail);
          const output = sweepOutput(result);
          const stdout = input.options.json
            ? JSON.stringify(output)
            : [sweepSummary(result, dry), ...output.lines].join("\n");
          return { exitCode: result.errors ? 1 : 0, stdout };
        },
      }),
      list: cliCommand({
        summary: "List queued jobs with their state and reason, and the last sweep",
        options: { all: { type: "boolean", description: "Include done and cancelled jobs" }, json },
        async run(input) {
          const { jobs: all, last, schedule } = await queueSnapshot();
          const jobs = input.options.all ? all : all.filter((j) => !isFinished(j));
          // JSON lists every job with capped fields; text shows the first MAX_LINES.
          const rows = jobs.map((j) => ({
            thread: j.thread, phase: j.phase, kind: j.kind, url: clip(j.url),
            dockerJob: j.dockerJob ?? null, docker: j.trimAttempt ? clip(j.trimAttempt) : null,
            message: clip(j.message ?? ""), checked: j.checked ?? null,
          }));
          if (input.options.json) {
            return { exitCode: 0, stdout: JSON.stringify({ scheduleEnabled: schedule.enabled, lastSweep: last ?? null, total: jobs.length, jobs: rows }) };
          }
          const head = [
            `Scheduled sweep: ${schedule.enabled ? `on, every ${schedule.intervalMinutes} min${schedule.dryRun ? " (dry-run)" : ""}` : "off"}`,
            last
              ? `Last sweep: ${last.finishedAt} (${last.trigger}${last.dryRun ? ", dry-run" : ""}) ${last.active} active, ${last.errors} errors, ${pruneSummary(last.pruned ?? 0, last.dryRun)}${last.error ? ` — ${last.error}` : ""}`
              : "Last sweep: never",
            `${jobs.length} ${input.options.all ? "" : "active "}jobs`,
          ];
          const body = rows.slice(0, MAX_LINES).map((r) =>
            `${r.thread}  ${r.phase.padEnd(14)} ${r.url}\n    ${r.message || "(not checked yet)"}${r.docker ? `\n    Docker: ${r.docker}` : ""}`);
          if (jobs.length > MAX_LINES) body.push(`… ${jobs.length - MAX_LINES} more; use --json`);
          return { exitCode: 0, stdout: [...head, ...body].join("\n") };
        },
      }),
      cancel: cliCommand({
        summary: "Stop cleaning up a thread's job; it stays in the list as cancelled",
        positionals: [{ name: "thread", description: "Thread id (thr_…)", required: true }],
        async run(input) {
          const request = threadIdInput.safeParse(input.positionals.thread);
          if (!request.success) throw new PluginCliError("Use a valid bb thread ID (thr_…)", { code: "invalid" });
          return { exitCode: 0, stdout: await cancel(request.data).catch(fail) };
        },
      }),
      import: cliCommand({
        summary: "Import jobs from the standalone cleanup script's jobs/ directory",
        description: "The directory is read on the bb server's machine. Existing jobs are kept unless --replace is given. Stop the script's sweep before the final import.",
        positionals: [{ name: "dir", description: "Path of the jobs directory", required: true }],
        options: { replace: { type: "boolean", description: "Overwrite jobs already queued in the plugin with the files' current state" } },
        async run(input, ctx) {
          const dir = path.resolve(ctx.cwd ?? "", input.positionals.dir);
          const { imported, skipped } = await queue.importDirectory(dir, !!input.options.replace);
          if (imported.length) invalidate();
          return {
            exitCode: 0,
            stdout: [`Imported ${imported.length} jobs.`, ...skipped.slice(0, MAX_LINES).map((s) => `skipped ${s}`)].join("\n"),
          };
        },
      }),
    },
  }));
}
