// The job queue (one kv row per thread), per-job locking, and the sweep loop.
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { Hold, THREAD_ID, buildJob, busy, canReplace, lifecycle, type Ctx, type Job, type Phase } from "./policy.ts";

export const DEFAULT_RETENTION_DAYS = 30;
export const MAX_RETENTION_DAYS = 3650;
export const LEGACY_REVISION = "legacy";
const checkedTimestamp = z.iso.datetime({ offset: true });

function lastChange(job: Job): number {
  // The standalone queue also wrote ISO timestamps with numeric UTC offsets and microseconds.
  const checked = checkedTimestamp.safeParse(typeof job.checked === "string" ? job.checked.replace(" ", "T") : null);
  return checked.success ? Date.parse(checked.data) : NaN;
}

const checkoutSchema = z.object({
  path: z.string(), primary: z.string(), sha: z.string(), branch: z.string(), env: z.string(),
});
export const jobSchema = z.object({
  autoProjectId: z.string().optional(),
  thread: z.string().regex(THREAD_ID),
  env: z.string(),
  path: z.string(),
  primary: z.string(),
  kind: z.enum(["bb", "git", "primary"]),
  direct: z.boolean(),
  sha: z.string().regex(/^[0-9a-f]{40,64}$/),
  branch: z.string(),
  url: z.string(),
  prompt: z.union([z.number().int(), z.string()]),
  phase: z.enum(["waiting", "retiring", "docker-pending", "done", "cancelled"]),
  children: z.record(z.string(), z.object({
    env: z.string().nullable(), cursor: z.union([z.number().int(), z.string()]), checkout: checkoutSchema.optional(),
  })),
  dockerJob: z.string().optional(),
  dockerContext: z.string().optional(),
  dockerEndpoint: z.string().optional(),
  dockerDone: z.boolean().optional(),
  trimAttempt: z.string().optional(),
  message: z.string().optional(),
  checked: z.string().optional(),
});

export interface Kv {
  get<T>(key: string): Promise<T | null | undefined>;
  set(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<void>;
  list(prefix?: string): Promise<string[]>;
}

export function isFinished(job: Job): boolean {
  return job.phase === "done" || job.phase === "cancelled";
}

export class Queue {
  private readonly held = new Set<string>();
  private readonly kv: Kv;
  constructor(kv: Kv) {
    this.kv = kv;
  }

  async get(threadId: string): Promise<Job | null> {
    return (await this.kv.get<Job>(`job:${threadId}`)) ?? null;
  }
  async put(job: Job): Promise<void> {
    await this.kv.set(`job:${job.thread}`, job);
  }
  async pruneFinished(stored: Job, now: number, retentionDays: number, dry: boolean): Promise<boolean> {
    const threadId = stored.thread;
    const cutoff = now - retentionDays * 86_400_000;
    if (retentionDays > 0 && lastChange(stored) >= cutoff) return false;
    return this.locked(threadId, async () => {
      const current = await this.get(threadId);
      if (!current || current.thread !== threadId || !isFinished(current) || current.revision !== stored.revision) return false;
      if (retentionDays > 0) {
        const checked = lastChange(current);
        if (Number.isNaN(checked)) {
          if (!dry) await this.put({ ...current, checked: new Date(now).toISOString() });
          return false;
        }
        if (checked >= cutoff) return false;
      }
      if (!dry) {
        // History can expire while a thread is still present or later gets unarchived.
        await this.kv.set(`skipAuto:${threadId}`, current.sha);
        await this.kv.delete(`job:${threadId}`);
      }
      return true;
    });
  }
  async all(): Promise<Job[]> {
    const keys = (await this.kv.list("job:")).sort();
    const jobs = await Promise.all(keys.map((k) => this.kv.get<Job>(k)));
    return jobs.filter((j): j is Job => !!j);
  }
  /** Runs fn while holding the job's lock; a second holder fails at once. */
  async locked<T>(threadId: string, fn: () => Promise<T>): Promise<T> {
    if (this.held.has(threadId)) throw new Hold(`the job for ${threadId} is busy; try again shortly`);
    this.held.add(threadId);
    try {
      return await fn();
    } finally {
      this.held.delete(threadId);
    }
  }

  /** Stores a new registration unless another cleanup is outstanding. */
  async register(job: Job): Promise<void> {
    await this.locked(job.thread, async () => {
      if (!canReplace(await this.get(job.thread), job)) throw new Hold("another cleanup is outstanding");
      await this.put({ ...job, revision: randomUUID() });
    });
  }

  /** Never replace a manual registration or revive a previously closed job at the same SHA. */
  async acceptDiscovered(job: Job, dry: boolean): Promise<boolean> {
    return this.locked(job.thread, async () => {
      if (await this.get(job.thread) || await this.kv.get(`skipAuto:${job.thread}`) === job.sha) return false;
      if (!dry) await this.put({ ...job, revision: randomUUID() });
      return true;
    });
  }

  async cancel(threadId: string, revision?: string): Promise<string> {
    return this.locked(threadId, async () => {
      const job = await this.get(threadId);
      if (!job) throw new Hold(`no cleanup is registered for ${threadId}`);
      if (revision !== undefined && revision !== (job.revision ?? LEGACY_REVISION)) {
        throw new Hold("The cleanup registration changed. Review the current job before cancelling.");
      }
      if (isFinished(job)) return `${threadId} is already ${job.phase}`;
      Object.assign(job, { phase: "cancelled", message: "cancelled by user", checked: new Date().toISOString() });
      await this.put(job);
      return `Cancelled the cleanup for ${threadId}`;
    });
  }

  /** Imports `thr_*.json` jobs written by the standalone cleanup script. */
  async importDirectory(dir: string, replace = false): Promise<{ imported: string[]; skipped: string[] }> {
    const imported: string[] = [];
    const skipped: string[] = [];
    for (const name of fs.readdirSync(dir).filter((n) => /^thr_[a-z0-9_-]+\.json$/.test(n)).sort()) {
      let parsed;
      try {
        parsed = jobSchema.safeParse(JSON.parse(fs.readFileSync(path.join(dir, name), "utf8")));
      } catch (error) {
        skipped.push(`${name}: ${(error as Error).message}`);
        continue;
      }
      if (!parsed.success || `${parsed.data.thread}.json` !== name) {
        skipped.push(`${name}: not a valid job file`);
        continue;
      }
      const job = parsed.data as Job;
      const added = await this.locked(job.thread, async () => {
        if (!replace && await this.get(job.thread)) return false;
        await this.put({ ...job, revision: randomUUID() });
        return true;
      }).catch(() => false);
      if (added) imported.push(job.thread);
      else skipped.push(`${name}: already queued or busy`);
    }
    return { imported, skipped };
  }
}

export interface SweepResult {
  lines: string[];
  failures: string[];
  active: number;
  errors: number;
  pruned: number;
}

export async function sweep(ctx: Ctx, queue: Queue, dry: boolean, retentionDays = DEFAULT_RETENTION_DAYS,
  autoProjects: ReadonlySet<string> = new Set()): Promise<SweepResult> {
  const result: SweepResult = { lines: [], failures: [], active: 0, errors: 0, pruned: 0 };
  const startedAt = ctx.cfg.now();
  const recordFailure = (line: string) => {
    result.errors++;
    if (result.failures.length < 5) result.failures.push(line.slice(0, 300));
  };
  const jobs = await queue.all();
  const previews = new Set<Job>();
  if (autoProjects.size) {
    const registered = new Set(jobs.map((job) => job.thread));
    try {
      for (const row of (await ctx.bb.threads()).values()) {
        if (!autoProjects.has(row.projectId) || registered.has(row.id) || row.archivedAt || busy(row) ||
          row.environmentHostId !== ctx.cfg.hostId || !row.environmentId || !row.environmentPath) continue;
        try {
          if (!fs.statSync(path.join(row.environmentPath, ".git"), { throwIfNoEntry: false })?.isFile()) continue;
          const job = await buildJob(ctx, { threadId: row.id, target: {
            environmentId: row.environmentId, projectId: row.projectId, automatic: true,
          } });
          if (await queue.acceptDiscovered(job, dry)) {
            jobs.push(job);
            if (dry) previews.add(job);
          }
        } catch (error) {
          if (error instanceof Hold) continue;
          const message = `${row.id} discovery: ${(error as Error).message}`;
          recordFailure(message);
          result.lines.push(message);
        }
      }
    } catch (error) {
      const message = `Project discovery: ${(error as Error).message}`;
      recordFailure(message);
      result.lines.push(message);
    }
  }
  for (const stored of jobs) {
    try {
      if (isFinished(stored)) {
        if (await queue.pruneFinished(stored, startedAt, retentionDays, dry)) result.pruned++;
        continue;
      }
      result.active++;
      await queue.locked(stored.thread, async () => {
        // Re-read under the lock: a cancel may have landed since the listing.
        const job = await queue.get(stored.thread) ?? (previews.has(stored) ? stored : null);
        if (!job || isFinished(job)) return;
        const dockerBefore = job.trimAttempt;
        let phase: Phase = job.phase;
        let message: string;
        try {
          if (job.autoProjectId && !autoProjects.has(job.autoProjectId)) {
            message = "automatic cleanup is off for this project";
          } else {
            [phase, message] = await lifecycle(ctx, job, (j) => queue.put(j), dry);
          }
        } catch (error) {
          if (error instanceof Hold) {
            message = error.message;
          } else {
            message = `retry: ${(error as Error).message}`;
            recordFailure(`${job.thread} ${phase} ${message}`);
          }
        }
        if (job.trimAttempt !== dockerBefore) result.lines.push(`${job.thread} docker ${job.trimAttempt}`);
        if (dry || phase !== job.phase || message !== job.message) {
          result.lines.push(`${job.thread} ${phase} ${message}`);
          if (!dry) {
            Object.assign(job, { phase, message, checked: new Date(ctx.cfg.now()).toISOString() });
            await queue.put(job);
          }
        }
      });
    } catch (error) {
      const line = `${stored.thread} retry: ${(error as Error).message}`;
      recordFailure(line);
      result.lines.push(line);
    }
  }
  return result;
}
