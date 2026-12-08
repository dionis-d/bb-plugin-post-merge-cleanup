// Safety-policy tests. Git runs for real in temporary repositories; bb, gh and
// docker are fakes. All ids, names and URLs are fixtures.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { makeRun } from "../src/exec.ts";
import {
  GENERATED, Hold, buildJob, checkJobName, lifecycle,
  type BbPort, type Config, type Ctx, type Environment, type EventRow, type Job, type PullRequest, type ThreadRow,
} from "../src/policy.ts";
import { Queue, sweep } from "../src/queue.ts";

const TID = "thr_test1";
const HOST = "host_test";
const URL = "https://github.com/acme/widgets/pull/7";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=fixture", "-c", "user.email=", "-c", "commit.gpgsign=false", ...args], {
    cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function row(id: string, extra: Partial<ThreadRow> = {}): ThreadRow {
  return {
    id, projectId: "project_fixture", statusChangedAt: 0, parentThreadId: null, lifecycleOwnerThreadId: null, archivedAt: null, status: "idle",
    queuedWork: "none", hasPendingInteraction: false, activity: {}, environmentId: "env_1",
    environmentPath: null, environmentHostId: HOST, ...extra,
  };
}

interface World {
  root: string;
  main: string;
  wt: string;
  sha: string;
  env: Environment;
  envs: Record<string, Environment>;
  rows: Map<string, ThreadRow>;
  events: EventRow[];
  pr: PullRequest;
  archived: string[];
  docker: string[][];
  dockerHost: string;
  cfg: Config;
  ctx: Ctx;
}

let w: World;

beforeEach(() => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "pmc-")));
  const main = path.join(root, "main");
  fs.mkdirSync(main);
  git(main, "init", "-q", "-b", "trunk");
  fs.writeFileSync(path.join(main, ".gitignore"), "node_modules/\ntmp/\n");
  fs.writeFileSync(path.join(main, "README.md"), "fixture\n");
  git(main, "add", ".");
  git(main, "commit", "-q", "-m", "init");
  git(main, "remote", "add", "origin", "https://github.com/acme/widgets.git");
  const wt = path.join(root, "wt");
  git(main, "worktree", "add", "-q", "-b", "feature", wt);
  fs.writeFileSync(path.join(wt, "change.txt"), "work\n");
  git(wt, "add", ".");
  git(wt, "commit", "-q", "-m", "work");
  const sha = git(wt, "rev-parse", "HEAD");
  const env: Environment = {
    id: "env_1", hostId: HOST, managed: true, heldBy: null, environmentProviderId: "git-worktree",
    additionalPaths: [], path: wt, status: "ready", lifecycle: null,
  };
  const world = {
    root, main, wt, sha, env, envs: {} as Record<string, Environment>, events: [] as EventRow[], archived: [] as string[], docker: [] as string[][],
    rows: new Map([[TID, row(TID, { environmentPath: wt })]]),
    pr: { merged: true, state: "closed", sha, branch: "feature", repo: "acme/widgets", base: "acme/widgets", mergedAt: new Date(0).toISOString() },
    dockerHost: "npipe:////./pipe/dockerDesktopLinuxEngine",
  } as World;
  world.cfg = {
    hostId: HOST, managedWorktreeRoot: path.join(root, "managed"), generated: new Set(GENERATED),
    repoAllowlist: [], archive: true, docker: true, dockerContext: "desktop-linux", dockerPrefix: "bbjob",
    dockerTrim: false, mergeDelayMs: 0, now: Date.now,
  };
  const bb: BbPort = {
    thread: async () => ({ projectId: "project_fixture", environmentId: world.env.id, archivedAt: null, queuedMessageCount: 0 }),
    hasPendingTodos: async () => false,
    environment: async (id) => (id === world.env.id ? world.env : world.envs[id]!),
    threads: async () => world.rows,
    events: async (_id, after, limit) => world.events.filter((e) => e.seq > after).slice(0, limit),
    latestEventSeq: async () => 10,
    latestPromptId: async () => "prompt_1",
    archive: async (id) => (world.archived.push(id), [id]),
  };
  const realGit = makeRun({ git: "git", gh: "gh", docker: "docker", wsl: "wsl.exe" });
  world.ctx = {
    bb, cfg: world.cfg,
    run: async (tool, args, options) => {
      if (tool === "git") return realGit(tool, args, options);
      if (tool === "gh") return args.includes("--paginate") ?
        JSON.stringify({ url: URL, sha: world.pr.sha, branch: world.pr.branch }) : JSON.stringify(world.pr);
      if (tool === "docker") {
        world.docker.push(args);
        if (args[0] === "context") return world.dockerHost;
        return "";
      }
      throw new Error(`unexpected ${tool}`);
    },
  };
  w = world;
});

afterEach(() => fs.rmSync(w.root, { recursive: true, force: true }));

function job(extra: Partial<Job> = {}): Job {
  return {
    thread: TID, env: "env_1", path: w.wt, primary: w.main, kind: "bb", direct: true, sha: w.sha,
    branch: "feature", url: URL, prompt: 10, phase: "waiting", children: {}, ...extra,
  };
}
const step = (j: Job, dry = false) => lifecycle(w.ctx, j, async () => {}, dry);
async function held(j: Job, reason: RegExp, dry = true) {
  await assert.rejects(step(j, dry), (e: unknown) => e instanceof Hold && reason.test(e.message));
}

describe("merge and SHA check", () => {
  test("a merged, clean job is archived", async () => {
    assert.deepEqual(await step(job(), true), ["waiting", `would close bb job for ${URL}`]);
    assert.deepEqual(w.archived, []);
    const [phase, message] = await step(job());
    assert.equal(phase, "retiring");
    assert.match(message, /archived/);
    assert.deepEqual(w.archived, [TID]);
  });
  test("an open PR waits and a closed unmerged PR cancels", async () => {
    w.pr = { ...w.pr, merged: false, state: "open" };
    assert.deepEqual(await step(job(), true), ["waiting", "PR open"]);
    w.pr = { ...w.pr, merged: false, state: "closed" };
    assert.deepEqual(await step(job(), true), ["cancelled", "PR closed without merge"]);
  });
  test("a PR head that is not the registered commit holds", async () => {
    w.pr = { ...w.pr, sha: "0".repeat(40) };
    await held(job(), /PR head changed/);
  });
  test("a moved worktree HEAD holds", async () => {
    fs.writeFileSync(path.join(w.wt, "more.txt"), "x\n");
    git(w.wt, "add", ".");
    git(w.wt, "commit", "-q", "-m", "more");
    await held(job(), /worktree HEAD changed/);
  });
  test("an origin that is not the PR repository holds", async () => {
    git(w.main, "remote", "set-url", "origin", "https://github.com/other/repo.git");
    await held(job(), /origin and PR repository do not match/);
  });
  test("the repository allowlist holds other repositories", async () => {
    w.cfg.repoAllowlist = ["acme/other"];
    await held(job(), /not in the allowlist/);
    w.cfg.repoAllowlist = ["acme/widgets"];
    assert.equal((await step(job(), true))[0], "waiting");
  });
  test("the merge delay holds when GitHub reports no merge time", async () => {
    w.pr = { ...w.pr, mergedAt: null };
    w.cfg.mergeDelayMs = 60_000;
    await held(job(), /did not report when the PR merged/, false);
    assert.deepEqual(w.archived, []);
  });
  test("the merge delay defers cleanup", async () => {
    w.pr = { ...w.pr, mergedAt: new Date().toISOString() };
    w.cfg.mergeDelayMs = 10 * 60_000;
    const [, message] = await step(job());
    assert.match(message, /cleanup waits until/);
    assert.deepEqual(w.archived, []);
  });
});

describe("new work", () => {
  for (const event of [
    { seq: 11, type: "turn/started", data: {} },
    { seq: 11, type: "item/completed", data: { item: { type: "userMessage" } } },
    { seq: 11, type: "turn/completed", data: { turn: { status: "interrupted" } } },
  ]) {
    test(`${event.type} after registering cancels the job`, async () => {
      w.events = [{ seq: 5, type: "turn/started", data: {} }, event];
      assert.deepEqual(await step(job(), true), ["cancelled", "new work arrived; register again when finished"]);
    });
  }
  test("events before the cursor are ignored", async () => {
    w.events = [{ seq: 9, type: "turn/started", data: {} }];
    assert.equal((await step(job(), true))[0], "waiting");
  });
  test("a queued message that arrives during Docker cleanup stops the archive", async () => {
    let calls = 0;
    w.ctx.bb.thread = async () => ({ projectId: "project_fixture", environmentId: "env_1", archivedAt: null, queuedMessageCount: calls++ ? 1 : 0 });
    await held(job(), /thread received new work/, false);
    assert.deepEqual(w.archived, []);
  });
  test("a busy thread or child holds", async () => {
    w.rows.set(TID, row(TID, { status: "active" }));
    await held(job(), /thread still has work/);
    w.rows.set(TID, row(TID));
    w.rows.set("thr_child", row("thr_child", { parentThreadId: TID, queuedWork: "waiting" }));
    await held(job(), /child thread still has work/);
  });
  test("an idle child registered with a newer turn holds", async () => {
    w.rows.set("thr_child", row("thr_child", { parentThreadId: TID }));
    await held(job(), /child has independent or newer work/);
    w.events = [];
    assert.equal((await step(job({ children: { thr_child: { env: "env_1", cursor: 10 } } }), true))[0], "waiting");
    w.ctx.bb.hasPendingTodos = async (id) => id === "thr_child";
    await held(job({ children: { thr_child: { env: "env_1", cursor: 10 } } }), /child has independent or newer work/);
  });
});

describe("locks and in-progress operations", () => {
  test("index.lock holds", async () => {
    fs.writeFileSync(path.join(git(w.wt, "rev-parse", "--absolute-git-dir"), "index.lock"), "");
    await held(job(), /Git operation or worktree lock present/);
  });
  test("a locked worktree holds", async () => {
    git(w.main, "worktree", "lock", w.wt);
    await held(job(), /Git operation or worktree lock present/);
  });
});

describe("untracked and ignored content", () => {
  test("an untracked file holds", async () => {
    fs.writeFileSync(path.join(w.wt, "notes.txt"), "keep me\n");
    await held(job(), /local changes or untracked files/);
  });
  test("a modified tracked file holds", async () => {
    fs.writeFileSync(path.join(w.wt, "README.md"), "edited\n");
    await held(job(), /local changes or untracked files/);
  });
  test("tracked files excluded from status hold cleanup", async () => {
    git(w.wt, "update-index", "--assume-unchanged", "README.md");
    await held(job(), /excluded from normal Git status/);
  });
  test("ignored content outside generated directories holds", async () => {
    fs.mkdirSync(path.join(w.wt, "tmp"));
    fs.writeFileSync(path.join(w.wt, "tmp", "data.db"), "x");
    await held(job(), /ignored local content needs review: tmp\//);
    w.cfg.generated = new Set([...GENERATED, "tmp"]);
    assert.equal((await step(job(), true))[0], "waiting");
  });
  test("a file named like a generated directory needs review", async () => {
    fs.writeFileSync(path.join(w.wt, ".gitignore"), "node_modules/\ntmp/\ndist\n");
    git(w.wt, "commit", "-q", "-am", "ignore dist");
    const sha = git(w.wt, "rev-parse", "HEAD");
    w.pr = { ...w.pr, sha };
    fs.writeFileSync(path.join(w.wt, "dist"), "a file, not a directory");
    await held(job({ sha }), /ignored local content needs review: dist$/);
  });
  test("generated directories are allowed", async () => {
    fs.mkdirSync(path.join(w.wt, "node_modules", "x"), { recursive: true });
    fs.writeFileSync(path.join(w.wt, "node_modules", "x", "index.js"), "");
    assert.equal((await step(job(), true))[0], "waiting");
  });
});

describe("shared worktrees", () => {
  test("another thread using a linked worktree holds", async () => {
    w.rows.set("thr_other", row("thr_other", { environmentId: "env_2", environmentPath: path.join(w.wt, "sub") }));
    await held(job({ kind: "git" }), /another thread owns this checkout/);
    await held(job({ kind: "bb" }), /another thread owns this checkout/);
  });
  test("a checkout used through another environment's additional path holds", async () => {
    w.rows.set("thr_other", row("thr_other", { environmentId: "env_2", environmentPath: path.join(w.root, "elsewhere") }));
    w.envs.env_2 = { ...w.env, id: "env_2", path: path.join(w.root, "elsewhere"), additionalPaths: [{ path: w.wt, replaces: null }] };
    await held(job({ kind: "git" }), /another thread owns this checkout/);
  });
  test("a child checkout with commits outside the PR holds", async () => {
    const childPath = path.join(w.root, "child");
    git(w.main, "worktree", "add", "-q", "-b", "child", childPath, "feature");
    const checkout = { path: childPath, primary: w.main, sha: git(childPath, "rev-parse", "HEAD"), branch: "child", env: "env_2" };
    w.envs.env_2 = { ...w.env, id: "env_2", path: childPath };
    w.rows.set("thr_child", row("thr_child", { parentThreadId: TID, environmentId: "env_2", environmentPath: childPath }));
    const children = { thr_child: { env: "env_2", cursor: 10, checkout } };
    assert.equal((await step(job({ children }), true))[0], "waiting");
    fs.writeFileSync(path.join(childPath, "extra.txt"), "x\n");
    git(childPath, "add", ".");
    git(childPath, "commit", "-q", "-m", "child-only work");
    await held(job({ children }), /commits are not included/);
  });
  test("a nested registered worktree holds", async () => {
    git(w.main, "worktree", "add", "-q", "-b", "nested", path.join(w.wt, "inner"));
    await held(job(), /nested in this one/);
  });
  test("an environment held or with extra paths holds", async () => {
    w.env = { ...w.env, heldBy: "user" };
    await held(job(), /environment ownership changed/);
    w.env = { ...w.env, heldBy: null, additionalPaths: [{ path: "x", replaces: null }] };
    await held(job(), /environment ownership changed/);
  });
  test("finish refuses a shared or multi-repository environment", async () => {
    w.env = { ...w.env, additionalPaths: [{ path: "x", replaces: null }] };
    await assert.rejects(buildJob(w.ctx, { threadId: TID, pr: URL }), /shared or multi-repository/);
  });
  test("finish refuses a worktree another managed environment owns", async () => {
    w.cfg.managedWorktreeRoot = w.root;
    w.env = { ...w.env, managed: false };
    await assert.rejects(buildJob(w.ctx, { threadId: TID, pr: URL }), /another managed environment/);
  });
  test("finish registers a clean managed worktree", async () => {
    const j = await buildJob(w.ctx, { threadId: TID, pr: URL, dockerJob: "bbjob-test1-0123abcd" });
    assert.equal(j.kind, "bb");
    assert.equal(j.sha, w.sha);
    assert.equal(j.prompt, 10);
    assert.equal(j.dockerJob, "bbjob-test1-0123abcd");
  });
  test("finish refuses a thread on another machine", async () => {
    w.env = { ...w.env, hostId: "host_elsewhere" };
    await assert.rejects(buildJob(w.ctx, { threadId: TID, pr: URL }), /bb server's own machine/);
  });
});

describe("Docker job names", () => {
  test("only <prefix>-<own thread id>-<hex> is accepted", () => {
    const cfg = { dockerPrefix: "bbjob" } as Config;
    checkJobName(cfg, TID, "bbjob-test1-0123abcd");
    checkJobName(cfg, TID, `bbjob-test1-${"a".repeat(32)}`);
    for (const bad of [
      "bbjob-test2-0123abcd", "bbjob-test1-0123abc", "bbjob-test1-0123ABCD", `bbjob-test1-${"a".repeat(33)}`,
      "other-test1-0123abcd", "bbjob-test1-0123abcd-x", "bbjob-test1", "bbjob.test1-0123abcd",
    ]) {
      assert.throws(() => checkJobName(cfg, TID, bad), Hold, bad);
    }
    assert.throws(() => checkJobName(cfg, "thr_TEST", "bbjob-TEST-0123abcd"), Hold);
    checkJobName({ dockerPrefix: "ci.job" } as Config, TID, "ci.job-test1-0123abcd");
    assert.throws(() => checkJobName({ dockerPrefix: "ci.job" } as Config, TID, "cixjob-test1-0123abcd"), Hold);
  });
  test("Docker cleanup refuses a remote context", async () => {
    w.dockerHost = "tcp://10.0.0.5:2375";
    const stored = job({ dockerJob: "bbjob-test1-0123abcd" });
    await step(stored);
    assert.equal(w.docker.length, 1); // only the context inspection ran
    assert.match(stored.trimAttempt ?? "", /not a local engine/);
    assert.equal(stored.dockerDone, undefined); // retried later as docker-pending
  });
  test("Docker engine commands use the recorded endpoint and the job's project label", async () => {
    await step(job({ dockerJob: "bbjob-test1-0123abcd" }));
    const engine = w.docker.filter((args) => args[0] === "--host");
    assert.ok(engine.length > 0);
    assert.ok(engine.every((args) => args[1] === "npipe:////./pipe/dockerDesktopLinuxEngine"));
    assert.ok(w.docker.every((args) => args[0] !== "--context" || (args[1] === "desktop-linux" && args[2] === "buildx")));
    assert.ok(w.docker.some((args) => args.includes("label=com.docker.compose.project=bbjob-test1-0123abcd")));
  });
  test("a remote named pipe is not a local engine", async () => {
    w.dockerHost = "npipe:////build-server/pipe/docker_engine";
    await assert.rejects(buildJob(w.ctx, { threadId: TID, pr: URL, dockerJob: "bbjob-test1-0123abcd" }), /not a local engine/);
  });
  test("turning Docker cleanup off defers it instead of waiving it", async () => {
    w.cfg.docker = false;
    const stored = job({ dockerJob: "bbjob-test1-0123abcd" });
    await step(stored);
    assert.deepEqual(w.docker, []);
    assert.match(stored.trimAttempt ?? "", /turned off/);
    assert.equal(stored.dockerDone, undefined);
    await held(job({ phase: "docker-pending", dockerJob: "bbjob-test1-0123abcd" }), /turned off/, false);
  });
  test("finish records the Docker engine and cleanup never follows a changed context", async () => {
    const registered = await buildJob(w.ctx, { threadId: TID, pr: URL, dockerJob: "bbjob-test1-0123abcd" });
    assert.equal(registered.dockerContext, "desktop-linux");
    assert.equal(registered.dockerEndpoint, w.dockerHost);
    w.cfg.dockerContext = "other";
    w.docker = [];
    await step(registered);
    assert.ok(w.docker.every((args) => args[0] === "context" ? args[2] === "desktop-linux"
      : args[0] === "--host" ? args[1] === registered.dockerEndpoint : args[1] === "desktop-linux"));
    w.dockerHost = "unix:///var/run/other.sock";
    w.docker = [];
    const moved = job({ dockerJob: "bbjob-test1-0123abcd", dockerContext: "desktop-linux", dockerEndpoint: "npipe:////./pipe/dockerDesktopLinuxEngine" });
    await step(moved);
    assert.match(moved.trimAttempt ?? "", /no longer points at the engine/);
    assert.equal(w.docker.length, 1);
  });
  test("a Docker retry rechecks the merge and the allowlist", async () => {
    const pending = () => job({ phase: "docker-pending", dockerJob: "bbjob-test1-0123abcd" });
    w.cfg.repoAllowlist = ["acme/other"];
    await held(pending(), /not in the allowlist/, false);
    w.cfg.repoAllowlist = [];
    w.pr = { ...w.pr, sha: "0".repeat(40) };
    await held(pending(), /no longer merged at the registered commit/, false);
    w.pr = { ...w.pr, sha: w.sha, mergedAt: new Date().toISOString() };
    w.cfg.mergeDelayMs = 60_000;
    assert.match((await step(pending()))[1], /cleanup waits until/);
    w.cfg.mergeDelayMs = 0;
    w.events = [{ seq: 11, type: "turn/started", data: {} }];
    assert.equal((await step(pending()))[0], "cancelled");
    assert.deepEqual(w.docker, []);
  });
});

describe("settings", () => {
  test("archiving off keeps the thread and checkout", async () => {
    w.cfg.archive = false;
    assert.match((await step(job(), true))[1], /archiving is turned off/);
    const [phase, message] = await step(job());
    assert.equal(phase, "waiting");
    assert.match(message, /archiving is turned off/);
    assert.deepEqual(w.archived, []);
  });
  test("a linked git worktree is removed after the archive grace", async () => {
    w.rows.set(TID, row(TID, { archivedAt: Date.now() - 120_000 }));
    w.ctx.bb.thread = async () => ({ projectId: "project_fixture", environmentId: "env_1", archivedAt: Date.now() - 120_000, queuedMessageCount: 0 });
    const [phase, message] = await step(job({ kind: "git", phase: "retiring", dockerDone: true }));
    assert.deepEqual([phase, message], ["done", "Git removed the registered worktree"]);
    assert.equal(fs.existsSync(w.wt), false);
  });
});

describe("queue", () => {
  function memoryKv() {
    const data = new Map<string, unknown>();
    return {
      get: async <T>(k: string) => structuredClone(data.get(k)) as T | undefined,
      set: async (k: string, v: unknown) => void data.set(k, structuredClone(v)),
      delete: async (k: string) => { data.delete(k); },
      list: async (prefix = "") => [...data.keys()].filter((k) => k.startsWith(prefix)),
    };
  }
  test("a second registration is refused while one is outstanding elsewhere", async () => {
    const q = new Queue(memoryKv());
    await q.register(job());
    await q.register(job()); // same checkout: replaces
    await assert.rejects(q.register(job({ path: w.main })), /another cleanup is outstanding/);
    await q.cancel(TID);
    await q.register(job({ path: w.main }));
  });
  const target = { projectId: "project_fixture", environmentId: "env_1" };
  const automatic = new Set([target.projectId]);
  test("a menu click registers an open PR and binds the selected environment", async () => {
    w.pr.merged = false;
    w.pr.state = "open";
    const marked = await buildJob(w.ctx, { threadId: TID, target });
    assert.equal(marked.url, URL);
    assert.equal(marked.sha, w.sha);
    assert.equal(marked.dockerDone, true);
    assert.equal(marked.autoProjectId, undefined);
    await assert.rejects(buildJob(w.ctx, { threadId: TID, target: { ...target, environmentId: "env_other" } }), /moved/);
  });
  test("only opted-in projects discover jobs; preview is read-only and manual registration wins", async () => {
    const q = new Queue(memoryKv());
    assert.equal((await sweep(w.ctx, q, true)).active, 0);
    assert.equal((await sweep(w.ctx, q, true, 30, new Set(["other"]))).active, 0);
    assert.match((await sweep(w.ctx, q, true, 30, automatic)).lines.join(" "), /would close bb job/);
    assert.equal(await q.get(TID), null);
    assert.deepEqual(w.archived, []);
    await q.register(await buildJob(w.ctx, { threadId: TID, target }));
    const stored = await q.get(TID);
    assert.equal((await sweep(w.ctx, q, false, 30, automatic)).active, 1);
    assert.equal((await q.get(TID))?.revision, stored?.revision);
    assert.deepEqual(w.archived, [TID]);
  });
  test("automatic cleanup skips open PRs, child threads and activity after merge", async () => {
    const q = new Queue(memoryKv());
    w.pr.merged = false;
    w.pr.state = "open";
    assert.equal((await sweep(w.ctx, q, false, 30, automatic)).active, 0);
    w.pr.merged = true;
    w.rows.set("thr_child", row("thr_child", { parentThreadId: TID }));
    assert.equal((await sweep(w.ctx, q, false, 30, automatic)).active, 0);
    w.rows.delete("thr_child");
    w.rows.get(TID)!.statusChangedAt = 1;
    assert.equal((await sweep(w.ctx, q, false, 30, automatic)).active, 0);
    assert.deepEqual(w.archived, []);
  });
  test("opt-out holds discovered jobs and a cancellation survives history pruning", async () => {
    const q = new Queue(memoryKv());
    fs.writeFileSync(path.join(w.wt, "notes.txt"), "keep");
    await sweep(w.ctx, q, false, 30, automatic);
    assert.equal((await q.get(TID))?.autoProjectId, target.projectId);
    fs.unlinkSync(path.join(w.wt, "notes.txt"));
    await sweep(w.ctx, q, false);
    assert.match((await q.get(TID))!.message!, /off for this project/);
    await q.cancel(TID);
    await sweep(w.ctx, q, false, 0, automatic);
    assert.equal((await sweep(w.ctx, q, false, 0, automatic)).active, 0);
    assert.deepEqual(w.archived, []);
    await q.register(await buildJob(w.ctx, { threadId: TID, target }));
    await sweep(w.ctx, q, false);
    assert.deepEqual(w.archived, [TID]);
  });
  test("an automatically discovered merged worktree runs once without touching Docker", async () => {
    const q = new Queue(memoryKv());
    const result = await sweep(w.ctx, q, false, 30, automatic);
    assert.equal(result.errors, 0);
    assert.equal((await q.get(TID))?.phase, "retiring");
    assert.deepEqual(w.archived, [TID]);
    assert.deepEqual(w.docker, []);
  });
  test("stale cancellation leaves a waiting or finished job's replacement intact", async () => {
    const q = new Queue(memoryKv());
    for (const finishFirst of [false, true]) {
      await q.register(job());
      const original = await q.get(TID);
      assert.ok(original?.revision);
      if (finishFirst) {
        w.pr = { ...w.pr, merged: false, state: "closed" };
        await sweep(w.ctx, q, false);
        const finished = await q.get(TID);
        assert.equal(finished?.phase, "cancelled");
        assert.equal(finished?.revision, original.revision);
      }
      await q.register(job());
      const replacement = await q.get(TID);
      assert.ok(replacement?.revision);
      assert.notEqual(replacement.revision, original.revision);
      await assert.rejects(q.cancel(TID, original.revision), /registration changed/);
      assert.deepEqual(await q.get(TID), replacement);
    }
  });
  test("sweep keeps held jobs queued with the reason and counts errors", async () => {
    const q = new Queue(memoryKv());
    await q.put(job());
    await q.put(job({ thread: "thr_test2", env: "env_9" }));
    fs.writeFileSync(path.join(w.wt, "notes.txt"), "keep\n");
    const result = await sweep(w.ctx, q, false);
    assert.equal(result.active, 2);
    assert.equal(result.errors, 0);
    assert.equal((await q.get(TID))?.message, "checkout has local changes or untracked files");
    assert.equal((await q.get(TID))?.phase, "waiting");
    w.ctx.bb.thread = async () => { throw new Error("bb unavailable"); };
    const failed = await sweep(w.ctx, q, false);
    assert.equal(failed.errors, 2);
    assert.match((await q.get(TID))?.message ?? "", /^retry: bb unavailable/);
  });
  test("a job cancelled after the sweep listed it is skipped", async () => {
    const kv = memoryKv();
    const q = new Queue(kv);
    await q.put(job());
    const all = q.all.bind(q);
    q.all = async () => {
      const snapshot = await all();
      await q.cancel(TID); // lands after the snapshot, before the per-job lock
      return snapshot;
    };
    const result = await sweep(w.ctx, q, false);
    assert.deepEqual(result.lines, []);
    assert.deepEqual(w.archived, []);
    assert.equal((await q.get(TID))?.phase, "cancelled");
  });
  test("dry-run changes nothing", async () => {
    const q = new Queue(memoryKv());
    await q.put(job());
    const result = await sweep(w.ctx, q, true);
    assert.deepEqual(result.lines, [`${TID} waiting would close bb job for ${URL}`]);
    assert.equal((await q.get(TID))?.message, undefined);
    assert.deepEqual(w.archived, []);
  });
  test("retention uses the last change of finished jobs only", async () => {
    const q = new Queue(memoryKv());
    const baseline = "2026-12-06T00:00:00.000Z";
    let now = Date.parse(baseline);
    w.cfg.now = () => now;
    const old = "2026-10-01T12:00:00.123456+00:00"; // standalone cleanup.py timestamp
    await q.put(job({ thread: "thr_old_done", phase: "done", checked: old }));
    await q.put(job({ thread: "thr_old_cancelled", phase: "cancelled", checked: old }));
    const recent = "2026-12-01 00:00:00.123456+00:00";
    await q.put(job({ thread: "thr_recent", phase: "cancelled", checked: recent }));
    await q.put(job({ thread: "thr_at_cutoff", phase: "done", checked: "2026-11-06T00:00:00Z" }));
    await q.put(job({ thread: "thr_undated", phase: "done" }));
    await q.put(job({ thread: "thr_invalid_date", phase: "done", checked: "2020" }));
    await q.put(job({ thread: "thr_waiting", phase: "waiting", checked: old, message: "held for fixture" }));
    await q.put(job({ thread: "thr_retiring", phase: "retiring", checked: "2020", message: "held for fixture" }));
    await q.put(job({ thread: "thr_docker_pending", phase: "docker-pending", message: "held for fixture" }));
    w.ctx.bb.thread = async () => { throw new Hold("held for fixture"); };
    w.ctx.run = async () => { throw new Hold("held for fixture"); };
    const before = await q.all();

    assert.equal((await sweep(w.ctx, q, true)).pruned, 2);
    assert.deepEqual(await q.all(), before);
    const result = await sweep(w.ctx, q, false);
    assert.equal(result.pruned, 2);
    assert.equal(result.active, 3);
    assert.deepEqual((await q.all()).filter((job) => job.phase === "done" || job.phase === "cancelled").map((job) => job.thread),
      ["thr_at_cutoff", "thr_invalid_date", "thr_recent", "thr_undated"]);
    assert.equal((await q.get("thr_recent"))?.checked, recent);
    assert.equal((await q.get("thr_undated"))?.checked, baseline);
    assert.equal((await q.get("thr_invalid_date"))?.checked, baseline);
    now += 30 * 86_400_000;
    assert.equal((await sweep(w.ctx, q, false)).pruned, 2);
    assert.equal((await q.get("thr_undated"))?.checked, baseline);
    now += 1;
    assert.equal((await sweep(w.ctx, q, false)).pruned, 2);
    assert.deepEqual(await q.all(), before.filter(({ phase }) => phase !== "done" && phase !== "cancelled"));
  });
  test("zero retention prunes only jobs finished when listed, including undated ones", async () => {
    const q = new Queue(memoryKv());
    await q.put(job({ thread: "thr_undated", phase: "done" }));
    await q.put(job());
    w.pr = { ...w.pr, merged: false, state: "closed" };
    assert.equal((await sweep(w.ctx, q, false, 0)).pruned, 1);
    assert.equal(await q.get("thr_undated"), null);
    assert.equal((await q.get(TID))?.phase, "cancelled");
  });
  test("retention rechecks the job under lock if replaced after listing", async () => {
    const q = new Queue(memoryKv());
    const original = job({ phase: "done" });
    await q.put(original);
    const replacement = job({ message: "held for fixture" });
    const all = q.all.bind(q);
    q.all = async () => {
      const snapshot = await all();
      await q.register(replacement);
      return snapshot;
    };
    for (const days of [30, 0]) {
      await q.put(original);
      assert.equal((await sweep(w.ctx, q, false, days)).pruned, 0);
      const stored = await q.get(TID);
      assert.ok(stored?.revision);
      assert.deepEqual(stored, { ...replacement, revision: stored.revision });
    }
  });
  test("import reads valid job files and skips the rest", async () => {
    const dir = path.join(w.root, "jobs");
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, `${TID}.json`), JSON.stringify(job()));
    fs.writeFileSync(path.join(dir, "thr_bad.json"), JSON.stringify({ thread: "thr_bad" }));
    fs.writeFileSync(path.join(dir, `${TID}.lock`), "0");
    const q = new Queue(memoryKv());
    const result = await q.importDirectory(dir);
    assert.deepEqual(result.imported, [TID]);
    assert.equal(result.skipped.length, 1);
    assert.deepEqual((await q.importDirectory(dir)).imported, []);
    fs.writeFileSync(path.join(dir, `${TID}.json`), JSON.stringify(job({ phase: "done" })));
    assert.deepEqual((await q.importDirectory(dir, true)).imported, [TID]);
    assert.equal((await q.get(TID))?.phase, "done");
  });
});
