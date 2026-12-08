// The cleanup policy: registration (finish) and one sweep step per job.
// Every check that can keep a job queued throws Hold with a readable reason.
import fs from "node:fs";
import path from "node:path";

export class Hold extends Error {}
/** A tool (git, gh, docker, wsl) exited non-zero or timed out. */
export class ToolError extends Error {
  readonly exitCode: number | null;
  constructor(message: string, exitCode: number | null) {
    super(message);
    this.exitCode = exitCode;
  }
}

export function check(condition: unknown, reason: string): asserts condition {
  if (!condition) throw new Hold(reason);
}

export const GENERATED = [
  "node_modules", ".nx", ".angular", ".next", "coverage", "dist", ".turbo",
  ".gradle", ".fallow", "__pycache__", ".pytest_cache", "playwright-report", "test-results",
];
const OPERATIONS = [
  "index.lock", "locked", "MERGE_HEAD", "REBASE_HEAD", "CHERRY_PICK_HEAD",
  "REVERT_HEAD", "rebase-apply", "rebase-merge", "sequencer", "BISECT_START",
];
const NEW_WORK_EVENTS = new Set([
  "client/turn/requested", "client/turn/steer", "turn/input/accepted",
  "turn/started", "system/thread/interrupted", "turn/failed", "turn/cancelled",
]);
export const THREAD_ID = /^thr_[a-z0-9_-]+$/;
export const PR_URL = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/([1-9]\d*)\/?$/;

export type Phase = "waiting" | "retiring" | "docker-pending" | "done" | "cancelled";
export type Kind = "bb" | "git" | "primary";

export interface Checkout {
  path: string;
  primary: string;
  sha: string;
  branch: string;
  env: string;
}
export interface ChildProof {
  env: string | null;
  cursor: number | string;
  checkout?: Checkout;
}
export interface Job {
  /** Only automatically discovered jobs depend on a continuing project opt-in. */
  autoProjectId?: string;
  thread: string;
  revision?: string;
  env: string;
  path: string;
  primary: string;
  kind: Kind;
  direct: boolean;
  sha: string;
  branch: string;
  url: string;
  /** Latest thread event seq at registration (older queues: a prompt id). */
  prompt: number | string;
  phase: Phase;
  children: Record<string, ChildProof>;
  dockerJob?: string;
  /** Docker context and its engine endpoint, recorded at registration. */
  dockerContext?: string;
  dockerEndpoint?: string;
  dockerDone?: boolean;
  trimAttempt?: string;
  message?: string;
  checked?: string;
}

export interface Environment {
  id: string;
  hostId: string;
  managed: boolean;
  heldBy: string | null;
  environmentProviderId: string | null;
  additionalPaths: readonly unknown[];
  path: string | null;
  status: string;
  lifecycle?: { teardown?: { message?: string } | null } | null;
}
export interface ThreadRow {
  projectId: string;
  statusChangedAt: number;
  id: string;
  parentThreadId: string | null;
  lifecycleOwnerThreadId: string | null;
  archivedAt: number | null;
  status: string;
  queuedWork: string;
  hasPendingInteraction: boolean;
  activity: Record<string, number> | null;
  environmentId: string | null;
  environmentPath: string | null;
  environmentHostId: string | null;
}
export interface ThreadDetail {
  projectId: string;
  environmentId: string | null;
  archivedAt: number | null;
  queuedMessageCount: number;
}
export interface EventRow {
  seq: number;
  type: string;
  data: unknown;
}

/** The bb reads and the one bb write the policy needs. */
export interface BbPort {
  thread(threadId: string): Promise<ThreadDetail>;
  hasPendingTodos(threadId: string): Promise<boolean>;
  environment(environmentId: string): Promise<Environment>;
  /** Every thread, hidden and archived included. */
  threads(): Promise<Map<string, ThreadRow>>;
  events(threadId: string, afterSeq: number, limit: number): Promise<EventRow[]>;
  latestEventSeq(threadId: string): Promise<number | null>;
  latestPromptId(threadId: string): Promise<string | null>;
  /** Returns the archived thread ids bb reports. */
  archive(threadId: string): Promise<string[]>;
}

export type ToolName = "git" | "gh" | "docker" | "wsl";
export type Run = (
  tool: ToolName,
  args: string[],
  options?: { timeoutMs?: number; encoding?: "utf8" | "utf16le" },
) => Promise<string>;

export interface Config {
  /** The bb server's own machine; only its environments are handled. */
  hostId: string;
  /** Where the git-worktree environment provider keeps bb-managed worktrees. */
  managedWorktreeRoot: string;
  generated: ReadonlySet<string>;
  /** Lowercase owner/repo; empty allows every repository. */
  repoAllowlist: readonly string[];
  archive: boolean;
  docker: boolean;
  dockerContext: string;
  dockerPrefix: string;
  dockerTrim: boolean;
  mergeDelayMs: number;
  now(): number;
}

export interface Ctx {
  bb: BbPort;
  run: Run;
  cfg: Config;
}

// ---- paths ---------------------------------------------------------------

/** Real path; for a missing path, the real path of its deepest existing ancestor plus the rest. */
function canon(p: string): string {
  const full = path.resolve(p);
  try {
    return fs.realpathSync.native(full);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
    const parent = path.dirname(full);
    return parent === full ? full : path.join(canon(parent), path.basename(full));
  }
}
function key(p: string): string {
  const c = canon(p);
  return process.platform === "win32" ? c.toLowerCase() : c;
}
export function same(a: string, b: string): boolean {
  return key(a) === key(b);
}
/** True when child is parent or inside it. */
export function within(child: string, parent: string): boolean {
  const rel = path.relative(canon(parent), canon(child));
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}
function realStrict(p: string): string {
  return fs.realpathSync.native(path.resolve(p));
}
function isDir(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

// ---- git -----------------------------------------------------------------

function git(ctx: Ctx, cwd: string, ...args: string[]): Promise<string> {
  return ctx.run("git", ["--no-optional-locks", "-c", "core.fsmonitor=false", "-C", cwd, ...args]);
}

/** Validates a checkout root and returns its primary (first) worktree. */
export async function repository(ctx: Ctx, p: string): Promise<string> {
  check(isDir(p) && same(await git(ctx, p, "rev-parse", "--show-toplevel"), p),
    "path must be the root of a Git checkout");
  const entries = (await git(ctx, p, "worktree", "list", "--porcelain", "-z")).split("\0\0");
  const roots = entries.filter((e) => e.startsWith("worktree "))
    .map((e) => canon(e.split("\0", 1)[0]!.slice(9)));
  check(roots.length > 0 && roots.some((r) => same(r, p)), "checkout is not in Git's worktree registry");
  check(!roots.some((r) => !same(r, p) && within(r, p)) || same(p, roots[0]!),
    "another registered worktree is nested in this one");
  return roots[0]!;
}

export async function checkoutGuard(ctx: Ctx, job: Checkout): Promise<void> {
  const p = job.path;
  check(same(await repository(ctx, p), job.primary), "primary checkout changed");
  check((await git(ctx, p, "rev-parse", "HEAD")) === job.sha, "worktree HEAD changed");
  check((await git(ctx, p, "rev-parse", "--abbrev-ref", "HEAD")) === job.branch, "branch changed");
  if (same(p, job.primary)) return;
  const gitdir = await git(ctx, p, "rev-parse", "--absolute-git-dir");
  check(!OPERATIONS.some((x) => fs.existsSync(path.join(gitdir, x))), "Git operation or worktree lock present");
  const tracked = await git(ctx, p, "ls-files", "-v", "-z");
  check(!tracked.split("\0").some((entry) => /^[a-zS] /.test(entry)),
    "tracked files are excluded from normal Git status checks");
  check(!(await git(ctx, p, "status", "--porcelain=v1", "-z", "--untracked-files=normal",
    "--ignore-submodules=none")), "checkout has local changes or untracked files");
  const ignored = await git(ctx, p, "ls-files", "--others", "--ignored", "--exclude-standard",
    "--directory", "-z");
  for (const name of ignored.split("\0").filter(Boolean)) {
    // Only directory components count: a file named like a generated directory needs review.
    // Git emits forward slashes on all platforms. Backslashes can be filename bytes on Unix.
    const dirs = name.split("/");
    dirs.pop();
    const generated = dirs.some((part) => ctx.cfg.generated.has(part));
    if (!generated && !name.endsWith(".tsbuildinfo")) {
      throw new Hold(`ignored local content needs review: ${name}`);
    }
  }
  check(!fs.existsSync(path.join(p, ".gitmodules")), "submodules need individual checkout review");
}

// ---- GitHub --------------------------------------------------------------

export interface PullRequest {
  merged: boolean;
  state: string;
  sha: string;
  branch: string;
  repo: string | null;
  base: string;
  mergedAt: string | null;
}

export async function prInfo(ctx: Ctx, url: string): Promise<PullRequest> {
  const match = PR_URL.exec(url);
  check(match, "expected a github.com pull request URL");
  const out = await ctx.run("gh", [
    "api", "--hostname", "github.com", `repos/${match[1]}/pulls/${match[2]}`, "--jq",
    "{merged, state, sha:.head.sha, branch:.head.ref, repo:.head.repo.full_name, base:.base.repo.full_name, mergedAt:.merged_at}",
  ]);
  return JSON.parse(out) as PullRequest;
}

export function repoAllowed(cfg: Config, pr: PullRequest): boolean {
  return cfg.repoAllowlist.length === 0 || cfg.repoAllowlist.includes(String(pr.base).toLowerCase());
}

async function githubOrigin(ctx: Ctx, checkout: string): Promise<string> {
  const origin = (await git(ctx, checkout, "remote", "get-url", "origin"))
    .replace(/\.git$/, "").replace(/\/+$/, "");
  const match = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+\/[\w.-]+)$/i.exec(origin);
  check(match, "checkout needs a github.com origin");
  return match[1]!.toLowerCase();
}

async function findPr(ctx: Ctx, checkout: string, sha: string, branch: string): Promise<string> {
  const repo = await githubOrigin(ctx, checkout);
  // A squash merge can leave the original head outside the default branch's history.
  const endpoint = branch === "HEAD" ? `repos/${repo}/commits/${sha}/pulls?per_page=100` :
    `repos/${repo}/pulls?state=all&head=${encodeURIComponent(repo.split("/")[0] + ":" + branch)}&per_page=100`;
  const output = await ctx.run("gh", ["api", "--hostname", "github.com", "--paginate", endpoint, "--jq",
    '.[] | select(.state == "open" or .merged_at != null) | {url:.html_url, sha:.head.sha, branch:.head.ref}']);
  const urls = new Set<string>();
  for (const line of output.split(/\r?\n/).filter(Boolean)) {
    const pr = JSON.parse(line);
    if (pr.sha === sha && (branch === "HEAD" || pr.branch === branch) && PR_URL.test(pr.url)) urls.add(pr.url);
  }
  check(urls.size === 1, urls.size ? "multiple PRs match this commit; select the PR with the finish command" : "no open or merged PR matches this checkout's HEAD");
  return [...urls][0]!;
}

export async function verifyPr(ctx: Ctx, job: Job, pr: PullRequest): Promise<void> {
  check(pr.sha === job.sha && (job.branch === pr.branch || job.branch === "HEAD"),
    "the PR head does not match the registered worktree");
  check(repoAllowed(ctx.cfg, pr), `repository ${pr.base} is not in the allowlist`);
  check([pr.repo, pr.base].map((r) => String(r).toLowerCase()).includes(await githubOrigin(ctx, job.path)),
    "checkout origin and PR repository do not match");
}

// ---- thread state --------------------------------------------------------

async function latestSeq(ctx: Ctx, threadId: string): Promise<number> {
  const seq = await ctx.bb.latestEventSeq(threadId);
  check(seq !== null, "could not identify the latest thread event");
  return seq;
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>) : null;
}

/** True when nothing new happened in the thread after the registered cursor. */
export async function sameTurn(ctx: Ctx, threadId: string, cursor: number | string): Promise<boolean> {
  if (typeof cursor !== "number") return (await ctx.bb.latestPromptId(threadId)) === cursor;
  for (;;) {
    const page = await ctx.bb.events(threadId, cursor, 64);
    for (const event of page) {
      if (NEW_WORK_EVENTS.has(event.type)) return false;
      const data = record(event.data);
      const turn = record(data?.turn);
      if (turn && ["failed", "interrupted", "cancelled"].includes(String(turn.status))) return false;
      const item = record(data?.item);
      if (item && ["userMessage", "user_message"].includes(String(item.type))) return false;
    }
    if (page.length < 64) return true;
    cursor = page[page.length - 1]!.seq;
  }
}

export function descendants(root: string, rows: Map<string, ThreadRow>): string[] {
  const family = new Set([root]);
  for (;;) {
    const more = [...rows.values()].filter((t) =>
      (t.parentThreadId !== null && family.has(t.parentThreadId)) ||
      (t.lifecycleOwnerThreadId !== null && family.has(t.lifecycleOwnerThreadId))).map((t) => t.id);
    if (more.every((id) => family.has(id))) {
      return [...family].filter((id) => id !== root && !rows.get(id)?.archivedAt);
    }
    for (const id of more) family.add(id);
  }
}

export function busy(row: ThreadRow): boolean {
  return row.status !== "idle" || row.queuedWork !== "none" || row.hasPendingInteraction ||
    Object.values(row.activity ?? {}).some(Boolean);
}

function sharedOnlyByThisThread(env: Environment): boolean {
  return env.environmentProviderId === "git-worktree" && !env.heldBy && env.additionalPaths.length === 0;
}

async function childCheckout(ctx: Ctx, row: ThreadRow, job: Job): Promise<Checkout> {
  const env = await ctx.bb.environment(row.environmentId!);
  check(env.hostId === ctx.cfg.hostId && env.managed && sharedOnlyByThisThread(env),
    "child has an independent environment");
  check(env.path, "child environment has no checkout");
  const p = realStrict(env.path);
  check(!same(p, job.primary) && same(await repository(ctx, p), job.primary),
    "child belongs to another repository");
  const child: Checkout = {
    path: p, primary: job.primary, sha: await git(ctx, p, "rev-parse", "HEAD"),
    branch: await git(ctx, p, "rev-parse", "--abbrev-ref", "HEAD"), env: env.id,
  };
  await checkoutGuard(ctx, child);
  // A parent archive cascades. A child's own commits must be in this exact PR.
  try {
    await git(ctx, p, "merge-base", "--is-ancestor", child.sha, job.sha);
  } catch (error) {
    if (error instanceof ToolError && error.exitCode === 1) {
      throw new Hold("a child's commits are not included in the registered PR commit");
    }
    throw error;
  }
  return child;
}

function sameCheckout(a: Checkout, b: Checkout | undefined): boolean {
  return !!b && same(a.path, b.path) && same(a.primary, b.primary) && a.sha === b.sha &&
    a.branch === b.branch && a.env === b.env;
}

async function familyReady(ctx: Ctx, job: Job, rows: Map<string, ThreadRow>): Promise<void> {
  for (const id of descendants(job.thread, rows)) {
    check(!job.autoProjectId, "automatic cleanup waits for child threads to close");
    const info = job.children[id];
    const row = rows.get(id)!;
    check(info && !busy(row) && row.environmentId === info.env && !await ctx.bb.hasPendingTodos(id) && await sameTurn(ctx, id, info.cursor),
      "a child has independent or newer work and needs its own closeout");
    if (info.env !== job.env) {
      check(sameCheckout(await childCheckout(ctx, row, job), info.checkout), "child checkout changed");
    }
  }
}

// ---- finish --------------------------------------------------------------

export interface FinishRequest {
  threadId: string | undefined;
  pr?: string | undefined;
  /** Bind a UI click or discovery to the displayed thread environment and project. */
  target?: { environmentId: string; projectId: string; automatic?: boolean };
  /** Checkout root; defaults to the thread's environment path. */
  worktree?: string | undefined;
  dockerJob?: string | undefined;
}

/** Builds and validates a job; the caller stores it. */
export async function buildJob(ctx: Ctx, request: FinishRequest): Promise<Job> {
  const tid = request.threadId ?? "";
  check(THREAD_ID.test(tid), "run finish from the owning bb thread");
  const detail = await ctx.bb.thread(tid);
  const target = request.target;
  if (target) {
    check(!detail.archivedAt && detail.environmentId === target.environmentId && detail.projectId === target.projectId,
      "thread moved or was archived; refresh the thread");
  }
  check(detail.environmentId, "the thread has no environment");
  const cursor = await latestSeq(ctx, tid);
  const env = await ctx.bb.environment(detail.environmentId);
  check(env.hostId === ctx.cfg.hostId, "this plugin only cleans up checkouts on the bb server's own machine");
  check(env.path, "the thread's environment has no checkout path");
  const p = realStrict(request.worktree ?? env.path);
  const main = await repository(ctx, p);
  const direct = same(env.path, p);
  if (!direct) {
    const common = (cwd: string) => git(ctx, cwd, "rev-parse", "--path-format=absolute", "--git-common-dir");
    check(same(await common(env.path), await common(p)),
      "separate job worktree must belong to the thread's repository");
  }
  let kind: Kind = same(p, main) ? "primary" : "git";
  if (target) check(kind !== "primary", "primary checkout is always kept; select a worktree thread");
  if (direct && env.managed && kind !== "primary") {
    check(sharedOnlyByThisThread(env), "shared or multi-repository environment needs individual review");
    kind = "bb";
  }
  check(kind === "bb" || !within(p, ctx.cfg.managedWorktreeRoot), "worktree belongs to another managed environment");
  const sha = await git(ctx, p, "rev-parse", "HEAD");
  const branch = await git(ctx, p, "rev-parse", "--abbrev-ref", "HEAD");
  check(request.pr || target, "provide a GitHub PR URL");
  const job: Job = {
    thread: tid, env: env.id, path: p, primary: main, kind, direct,
    sha, branch, url: request.pr ?? await findPr(ctx, p, sha, branch),
    prompt: cursor, phase: "waiting", children: {},
    ...(target && { dockerDone: true }),
    ...(target?.automatic && { autoProjectId: target.projectId }),
  };
  if (request.dockerJob) {
    checkJobName(ctx.cfg, tid, request.dockerJob);
    job.dockerJob = request.dockerJob;
    job.dockerContext = ctx.cfg.dockerContext;
    job.dockerEndpoint = await localEndpoint(ctx, ctx.cfg.dockerContext);
  }
  const pr = await prInfo(ctx, job.url);
  if (target) check(pr.merged || pr.state === "open", "PR closed without merging");
  if (target?.automatic) check(pr.merged, "PR open");
  await verifyPr(ctx, job, pr);
  if (direct && kind !== "primary") {
    const rows = await ctx.bb.threads();
    if (target) {
      const row = rows.get(tid);
      check(row && !busy(row) && !row.archivedAt && row.projectId === target.projectId &&
        row.environmentId === target.environmentId && await sameTurn(ctx, tid, cursor), "thread changed or still has work");
      if (target.automatic) {
        check(row.statusChangedAt <= Date.parse(pr.mergedAt ?? ""), "thread was active after the merge");
        check(!descendants(tid, rows).length, "automatic cleanup waits for child threads to close");
      }
    }
    for (const id of descendants(tid, rows)) {
      const row = rows.get(id)!;
      if (busy(row)) continue;
      const proof: ChildProof = { env: row.environmentId, cursor: 0 };
      if (row.environmentId !== env.id) {
        try {
          proof.checkout = await childCheckout(ctx, row, job);
        } catch {
          continue; // left out: the sweep then holds until the child closes out itself
        }
      }
      proof.cursor = await latestSeq(ctx, id);
      job.children[id] = proof;
    }
  }
  return job;
}

/** Whether a new registration may replace the stored one. */
export function canReplace(old: Job | null, job: Job): boolean {
  return !old || old.phase === "done" || old.phase === "cancelled" ||
    (old.phase === "waiting" && same(old.path, job.path) && old.dockerJob === job.dockerJob);
}

// ---- Docker --------------------------------------------------------------

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\-]/g, "\\$&");

export function checkJobName(cfg: Config, threadId: string, name: string): void {
  const pattern = new RegExp(`^${escapeRe(cfg.dockerPrefix)}-${escapeRe(threadId.slice(4))}-[a-f0-9]{8,32}$`);
  check(THREAD_ID.test(threadId) && pattern.test(name),
    `Docker project must be ${cfg.dockerPrefix}-<own thread id without thr_>-<8 to 32 hex digits>`);
}

/** Jobs queued by the standalone script used Docker Desktop's Linux engine on Windows. */
const LEGACY_DOCKER = { context: "desktop-linux", endpoint: "npipe:////./pipe/dockerDesktopLinuxEngine" };

async function localEndpoint(ctx: Ctx, context: string): Promise<string> {
  const host = await ctx.run("docker", ["context", "inspect", context, "--format", "{{.Endpoints.docker.Host}}"]);
  // This machine's named pipe ("." host) or a unix socket; never a remote pipe or TCP.
  check(/^(npipe:\/\/\/\/\.\/pipe\/|unix:\/\/\/)/.test(host), `Docker context ${context} is not a local engine`);
  return host;
}

async function releaseDocker(ctx: Ctx, job: Job): Promise<string> {
  const { cfg } = ctx;
  const name = job.dockerJob;
  const result = name ? `Docker job ${name} released.` : "No Docker job registered.";
  if (name) {
    // Turning cleanup off defers it; the job stays docker-pending until it is turned on again.
    check(cfg.docker, `Docker cleanup is turned off; ${name} is left in place until it is turned on`);
    checkJobName(cfg, job.thread, name);
    // Always the engine recorded at registration, never whatever the settings name now.
    const context = job.dockerContext ?? LEGACY_DOCKER.context;
    check((await localEndpoint(ctx, context)) === (job.dockerEndpoint ?? LEGACY_DOCKER.endpoint),
      `Docker context ${context} no longer points at the engine recorded at registration`);
    const endpoint = job.dockerEndpoint ?? LEGACY_DOCKER.endpoint;
    // Engine commands go to the verified endpoint itself, so a context edit mid-cleanup cannot redirect them.
    const docker = (...args: string[]) => ctx.run("docker", ["--host", endpoint, ...args], { timeoutMs: 90_000 });
    // shortcut: buildx can only address a builder by context name, so a context edited between
    // this check and the call could redirect it; pin it once buildx accepts an endpoint.
    const buildx = async (...args: string[]) => {
      check((await localEndpoint(ctx, context)) === endpoint,
        `Docker context ${context} no longer points at the engine recorded at registration`);
      return ctx.run("docker", ["--context", context, "buildx", ...args], { timeoutMs: 90_000 });
    };
    const lines = (s: string) => s.split(/\r?\n/).filter(Boolean);
    const label = `label=com.docker.compose.project=${name}`;
    for (const id of lines(await docker("ps", "-aq", "--no-trunc", "--filter", label))) {
      await docker("stop", id);
      await docker("container", "rm", id);
    }
    for (const id of lines(await docker("network", "ls", "-q", "--filter", label))) {
      await docker("network", "rm", id);
    }
    for (const vol of lines(await docker("volume", "ls", "-q", "--filter", label, "--filter", "label=bb.cleanup.disposable=true"))) {
      const labels = (JSON.parse(await docker("volume", "inspect", vol, "--format", "{{json .Labels}}")) ?? {}) as Record<string, string>;
      if (labels["com.docker.compose.project"] === name && labels["bb.cleanup.disposable"] === "true") {
        await docker("volume", "rm", vol);
      }
    }
    if (lines(await buildx("ls", "--format", "{{.Name}}")).includes(name)) {
      const info = await buildx("inspect", name);
      const endpoints = [...info.matchAll(/^Endpoint:\s+(\S+)\s*$/gm)].map((m) => m[1]);
      check(endpoints.length === 1 && endpoints[0] === context && /^Driver:\s+docker-container\s*$/m.test(info),
        "builder is not local and job-private");
      await buildx("rm", name);
    }
  }
  if (!cfg.dockerTrim) return result;
  try {
    return `${result} ${await trim(ctx)}`;
  } catch (error) {
    return `${result} Live Docker trim unavailable: ${(error as Error).message}`;
  }
}

/** Docker Desktop on Windows (WSL 2): return freed blocks of the data disk. */
async function trim(ctx: Ctx): Promise<string> {
  if (process.platform !== "win32") return "Docker trim only applies to Docker Desktop on Windows.";
  const running = (await ctx.run("wsl", ["--list", "--running", "--quiet"], { encoding: "utf16le" })).replace(/^﻿/, "");
  if (!running.split(/\r?\n/).map((s) => s.trim()).includes("docker-desktop")) {
    return "Docker is stopped; Desktop handles offline reclamation on quit.";
  }
  // Check the exact mount first so an absent data disk never trims the root filesystem.
  await ctx.run("wsl", ["-d", "docker-desktop", "-u", "root", "--", "mountpoint", "-q", "/mnt/docker-desktop-disk"]);
  const disk = path.join(process.env.LOCALAPPDATA ?? "", "Docker/wsl/disk/docker_data.vhdx");
  const before = fs.statSync(disk).size;
  await ctx.run("wsl", ["-d", "docker-desktop", "-u", "root", "--", "fstrim", "/mnt/docker-desktop-disk"], { timeoutMs: 120_000 });
  const gib = (n: number) => (n / 2 ** 30).toFixed(2);
  return `Docker data disk trimmed; VHDX length ${gib(before)} -> ${gib(fs.statSync(disk).size)} GiB.`;
}

// ---- sweep step ----------------------------------------------------------

type Step = [Phase, string];

/** A step that waits out the configured delay after the merge, or null when it has passed. */
function mergeDelay(cfg: Config, pr: PullRequest, phase: Phase): Step | null {
  if (cfg.mergeDelayMs <= 0) return null;
  const due = Date.parse(pr.mergedAt ?? "") + cfg.mergeDelayMs;
  check(Number.isFinite(due), "GitHub did not report when the PR merged; the merge delay cannot be applied");
  return cfg.now() < due ? [phase, `merged; cleanup waits until ${new Date(due).toISOString()}`] : null;
}

const ARCHIVE_OFF = "merged and checks passed; archiving is turned off, so the checkout stays";

/**
 * Whether a live thread on this machine, outside `family`, works in the checkout:
 * through its environment's main path or one of its additional paths.
 */
async function checkoutInUse(ctx: Ctx, rows: Map<string, ThreadRow>, p: string, family: Set<string>): Promise<boolean> {
  const envIds = new Set<string>();
  for (const [id, row] of rows) {
    if (family.has(id) || row.archivedAt || row.environmentHostId !== ctx.cfg.hostId) continue;
    if (row.environmentPath && within(row.environmentPath, p)) return true;
    if (row.environmentId) envIds.add(row.environmentId);
  }
  for (const envId of envIds) {
    const env = await ctx.bb.environment(envId);
    for (const extra of env.additionalPaths) {
      const extraPath = (extra as { path?: unknown }).path;
      if (typeof extraPath === "string" && within(extraPath, p)) return true;
    }
  }
  return false;
}

function completed(job: Job, message: string): Step {
  return [job.dockerDone ? "done" : "docker-pending", message];
}

/** One sweep step for one job. `save` persists mid-step progress. */
export async function lifecycle(ctx: Ctx, job: Job, save: (job: Job) => Promise<void>, dry: boolean): Promise<Step> {
  const { bb, cfg } = ctx;
  const tid = job.thread;
  if (job.phase === "docker-pending") {
    // The checkout may be gone; the PR facts and the allowlist still gate Docker removal.
    const pr = await prInfo(ctx, job.url);
    check(pr.merged && pr.sha === job.sha, "PR is no longer merged at the registered commit");
    check(repoAllowed(cfg, pr), `repository ${pr.base} is not in the allowlist`);
    if (!(await sameTurn(ctx, tid, job.prompt))) return ["cancelled", "new work arrived; register again when finished"];
    const wait = mergeDelay(cfg, pr, job.phase);
    if (wait) return wait;
    if (dry) return ["docker-pending", cfg.docker ? "would retry job-owned Docker cleanup" : "Docker cleanup is turned off"];
    return ["done", await releaseDocker(ctx, job)];
  }
  const thread = await bb.thread(tid);
  if (job.autoProjectId && thread.projectId !== job.autoProjectId) return ["cancelled", "thread moved to a different project"];
  check(thread.environmentId === job.env, "thread moved to a different environment");
  if (!(await sameTurn(ctx, tid, job.prompt))) return ["cancelled", "new work arrived; register again when finished"];
  const env = await bb.environment(job.env);
  check(env.hostId === cfg.hostId, "environment moved hosts");
  const p = job.path;
  if (job.kind === "bb") check(env.managed && sharedOnlyByThisThread(env), "environment ownership changed");
  if (job.phase === "retiring" && job.kind === "bb") {
    if (env.status === "destroyed" && !fs.existsSync(p)) return completed(job, "bb retired the managed worktree");
    check(thread.archivedAt, "thread was unarchived; cleanup deferred");
    return ["retiring", env.lifecycle?.teardown?.message || "waiting for bb retirement"];
  }
  if (job.direct && env.path) check(same(env.path, p), "environment checkout changed");
  const pr = await prInfo(ctx, job.url);
  if (!pr.merged) return pr.state === "closed" ? ["cancelled", "PR closed without merge"] : ["waiting", "PR open"];
  check(pr.sha === job.sha, "PR head changed; register the final commit");
  check(repoAllowed(cfg, pr), `repository ${pr.base} is not in the allowlist`);
  const wait = mergeDelay(cfg, pr, job.phase);
  if (wait) return wait;
  if (!fs.existsSync(p) && thread.archivedAt && job.kind !== "primary") return completed(job, "registered checkout already removed");
  if (job.phase === "retiring" && !fs.existsSync(p) && job.kind === "git") return completed(job, "worktree already removed");
  await verifyPr(ctx, job, pr);
  await checkoutGuard(ctx, job);
  let rows = await bb.threads();
  check(descendants(tid, rows).every((c) => !busy(rows.get(c)!)), "child thread still has work");
  const archived = !!thread.archivedAt;
  if (!archived) {
    const row = rows.get(tid);
    check(row && !busy(row) && !(await bb.hasPendingTodos(tid)) && !thread.queuedMessageCount, "thread still has work");
  }
  if (job.phase === "retiring" && job.direct && !archived) return ["cancelled", "thread was unarchived"];
  if (job.direct && job.kind !== "primary" && !archived) await familyReady(ctx, job, rows);
  if (job.kind !== "primary") {
    const family = job.direct && !archived ? new Set([tid, ...descendants(tid, rows)]) : new Set<string>();
    check(!(await checkoutInUse(ctx, rows, p, family)), "another thread owns this checkout");
  }
  if (dry) {
    if (job.kind !== "primary" && !cfg.archive) return [job.phase, ARCHIVE_OFF];
    return [job.phase, `would close ${job.kind} job for ${job.url}`];
  }
  if (!job.dockerDone) {
    try {
      job.trimAttempt = await releaseDocker(ctx, job);
      job.dockerDone = true;
    } catch (error) {
      job.trimAttempt = `Docker cleanup pending: ${(error as Error).message}`;
    }
    await save(job);
  }
  if (job.kind === "primary") return completed(job, "shared primary checkout retained");
  if (!cfg.archive) return [job.phase, ARCHIVE_OFF];
  if (job.direct && !archived) {
    // Docker cleanup can take minutes: re-read the thread, its environment and the
    // archive cascade right before archiving.
    const now = await bb.thread(tid);
    check(!job.autoProjectId || now.projectId === job.autoProjectId, "thread moved to a different project");
    check(!now.archivedAt, "thread was archived during cleanup; the next sweep continues");
    check(now.environmentId === job.env, "thread moved to a different environment");
    const envNow = await bb.environment(job.env);
    check(envNow.hostId === cfg.hostId && (!envNow.path || same(envNow.path, p)), "environment checkout changed");
    if (job.kind === "bb") check(envNow.managed && sharedOnlyByThisThread(envNow), "environment ownership changed");
    rows = await bb.threads();
    await familyReady(ctx, job, rows);
    check(!(await checkoutInUse(ctx, rows, p, new Set([tid, ...descendants(tid, rows)]))),
      "another thread owns this checkout");
    const row = rows.get(tid);
    check(row && !busy(row) && !now.queuedMessageCount && !(await bb.hasPendingTodos(tid)) &&
      await sameTurn(ctx, tid, job.prompt), "thread received new work");
    await checkoutGuard(ctx, job);
    check((await bb.archive(tid)).includes(tid), "bb did not confirm the requested archive");
  }
  if (job.kind === "bb") return ["retiring", "archived; waiting for bb retirement"];
  const archivedAt = thread.archivedAt;
  if (job.direct && (archivedAt === null || cfg.now() - archivedAt < 90_000)) {
    return ["retiring", "waiting for archived runtime to release the checkout"];
  }
  check(path.isAbsolute(p) && !same(p, job.primary) && same(await repository(ctx, p), job.primary),
    "linked worktree identity changed");
  check(await sameTurn(ctx, tid, job.prompt), "thread received new work");
  const latest = await bb.threads();
  const own = latest.get(tid);
  check(!job.autoProjectId || own?.projectId === job.autoProjectId, "thread moved to a different project");
  if (own && !own.archivedAt) check(!busy(own), "thread resumed during cleanup");
  check(!(await checkoutInUse(ctx, latest, p, new Set())), "a thread is using the worktree");
  await checkoutGuard(ctx, job);
  await git(ctx, job.primary, "worktree", "remove", "--", p);
  check(!fs.existsSync(p), "Git left a worktree directory");
  return completed(job, "Git removed the registered worktree");
}
