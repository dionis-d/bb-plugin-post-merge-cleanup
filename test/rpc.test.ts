import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import type { PluginRpcResult } from "@get-bb/plugin-sdk";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import plugin from "../server.ts";
import type { Job } from "../src/policy.ts";
import { QUEUE_CHANGED, type rpcContract } from "../src/rpc.ts";

const THREAD = "thr_demo000001";
const LEGACY_THREAD = "thr_fixture-old_1";
const PR = "https://github.com/fixture/repo/pull/1";
const CHECKED = "2020-01-02T00:00:00.123456+00:00";
type Snapshot = PluginRpcResult<(typeof rpcContract)["list"]>;

async function fixture(
  t: TestContext,
  config = async () => ({ primaryHostId: "host_fixture" }),
  getThread = async () => makeThreadResponse({ environmentId: "env_moved" }),
) {
  const project = { id: "project_fixture", kind: "standard" as const, name: "Widgets",
    createdAt: 0, updatedAt: 0, gitRemoteUrl: null, sources: [] };
  const { bb, harness } = createFakePluginHost({
    settings: { enabled: true, retentionDays: 0 },
    sdk: {
      system: { config },
      threads: { get: getThread },
      projects: { list: async () => [project], get: async ({ projectId }) => {
        assert.equal(projectId, project.id);
        return project;
      } },
    },
  });
  t.after(() => harness.lifecycle.dispose());
  await plugin(bb);
  const job = (thread: string, extra: Partial<Job> = {}) =>
    bb.storage.kv.set(`job:${thread}`, {
      thread, env: "env_fixture", path: "fixture-private-checkout", primary: "fixture-private-primary",
      kind: "bb", direct: true, sha: "a".repeat(40), branch: "fixture-private-branch",
      url: PR, prompt: 1, phase: "done", children: {}, checked: CHECKED, ...extra,
    } satisfies Job);
  return { harness, kv: bb.storage.kv, job, ...harness.behavior };
}

test("project opt-in is independent of the schedule and does not register any checkout", async (t) => {
  const { callRpc, kv } = await fixture(t);
  const p = { id: "project_fixture", name: "Widgets" };
  assert.deepEqual(await callRpc("projects"), [{ ...p, automatic: false }]);
  await callRpc("setSchedule", { enabled: false });
  await callRpc("setAutomatic", { projectId: p.id, enabled: true });
  assert.deepEqual(await callRpc("projects"), [{ ...p, automatic: true }]);
  assert.equal((await callRpc("list") as Snapshot).schedule.enabled, false);
  await callRpc("setAutomatic", { projectId: p.id, enabled: false });
  assert.deepEqual(await callRpc("projects"), [{ ...p, automatic: false }]);
  await assert.rejects(callRpc("markReady", { threadId: THREAD, projectId: p.id, environmentId: "env_old" }), { code: "conflict" });
  assert.deepEqual(await kv.list("job:"), []);
});

test("RPC validates real and legacy thread IDs and returns a queue projection", async (t) => {
  const { callRpc, runCli, setSettings, job, harness } = await fixture(t);
  await job(THREAD, { phase: "waiting", message: "PR open" });
  await job(LEGACY_THREAD, { phase: "waiting", url: "javascript:alert(1)" });
  assert.deepEqual(await callRpc("list"), {
    schedule: { enabled: true, intervalMinutes: 20, dryRun: false },
    lastSweep: null,
    active: 2,
    jobs: [
      { thread: THREAD, revision: "legacy", phase: "waiting", prUrl: PR, reason: "PR open", checked: CHECKED },
      { thread: LEGACY_THREAD, revision: "legacy", phase: "waiting", prUrl: null, reason: null, checked: CHECKED },
    ],
  });
  for (const method of ["list", "previewSweep", "sweep"]) {
    await assert.rejects(callRpc(method, { dryRun: false }), { code: "invalid_input" });
  }
  for (const threadId of ["thr_", "../thr_fixture", "thr_a/b", "thr_upperCase", "thr_fixture\n", 12]) {
    await assert.rejects(callRpc("cancel", { threadId, revision: "legacy" }), { code: "invalid_input" });
  }
  await assert.rejects(callRpc("cancel", { threadId: THREAD }), { code: "invalid_input" });
  await assert.rejects(callRpc("cancel", { threadId: THREAD, revision: "anything" }), { code: "invalid_input" });
  await assert.rejects(callRpc("cancel", { threadId: THREAD, revision: "legacy", extra: true }), { code: "invalid_input" });
  for (const retentionDays of [-1, 1.5, 3651, "30"]) {
    await assert.rejects(setSettings({ retentionDays }));
  }
  assert.deepEqual(harness.realtimeSignals, []);
  assert.deepEqual(await callRpc("cancel", { threadId: LEGACY_THREAD, revision: "legacy" }), {
    message: `Cancelled the cleanup for ${LEGACY_THREAD}`,
  });
  assert.equal((await runCli(["cancel", THREAD])).exitCode, 0);
  assert.deepEqual(harness.realtimeSignals, Array(2).fill({ channel: QUEUE_CHANGED, payload: null }));
});

test("import replacement refuses an old Settings confirmation and ignores imported revisions", async (t) => {
  const { callRpc, runCli, job, kv, harness } = await fixture(t);
  await job(THREAD, { phase: "waiting" });
  const key = `job:${THREAD}`;
  const original = await kv.get<Job>(key);
  const before = (await callRpc("list") as Snapshot).jobs[0];
  assert.deepEqual(await kv.get<Job>(key), original);
  const dir = mkdtempSync(path.join(tmpdir(), "pmc-import-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, `${THREAD}.json`);
  writeFileSync(file, JSON.stringify({ ...original, revision: "567b62fe-647e-4c43-bacf-a009ab3de9bb" }));
  assert.match((await runCli(["import", dir, "--replace"])).stdout, /Imported 1 jobs/);
  const imported = await kv.get<Job>(key);
  assert.ok(imported?.revision);
  assert.notEqual(imported.revision, "567b62fe-647e-4c43-bacf-a009ab3de9bb");

  writeFileSync(file, JSON.stringify({ ...imported, message: "replacement" }));
  assert.match((await runCli(["import", dir, "--replace"])).stdout, /Imported 1 jobs/);
  const replacement = await kv.get<Job>(key);
  const after = (await callRpc("list") as Snapshot).jobs[0];
  assert.notEqual(after.revision, imported.revision);
  for (const revision of [before.revision, imported.revision]) {
    await assert.rejects(callRpc("cancel", { threadId: THREAD, revision }), { code: "conflict" });
    assert.deepEqual(await kv.get<Job>(key), replacement);
  }
  assert.equal(harness.realtimeSignals.length, 2);
  await callRpc("cancel", { threadId: THREAD, revision: after.revision });
  assert.equal((await kv.get<Job>(key))?.phase, "cancelled");
  assert.equal((await kv.get<Job>(key))?.revision, after.revision);
});

test("preview leaves the queue, logs, status and realtime untouched", async (t) => {
  const { callRpc, runCli, job, kv, harness } = await fixture(t);
  await job(THREAD);
  await job(LEGACY_THREAD, { phase: "waiting" });
  assert.deepEqual(await callRpc("previewSweep"), {
    dryRun: true, active: 1, errors: 0, pruned: 1,
    lines: [`${LEGACY_THREAD} waiting thread moved to a different environment`],
  });
  assert.match((await runCli(["sweep", "--dry-run"])).stdout, /1 finished job would be pruned/);
  assert.equal((await kv.get<Job>(`job:${LEGACY_THREAD}`))?.message, undefined);
  assert.deepEqual((await kv.list()).sort(), [`job:${THREAD}`, `job:${LEGACY_THREAD}`].sort());
  assert.equal(harness.logEntries.length, 0);
  assert.deepEqual(harness.realtimeSignals, []);

  assert.deepEqual(await callRpc("sweep"), {
    dryRun: false, active: 1, errors: 0, pruned: 1,
    lines: [`${LEGACY_THREAD} waiting thread moved to a different environment`],
  });
  assert.equal(await kv.get(`job:${THREAD}`), undefined);
  assert.equal((await kv.get<{ pruned: number }>("lastSweep"))?.pruned, 1);
  assert.match(harness.logEntries.at(-1)?.message ?? "", /1 finished job pruned/);
  assert.deepEqual(harness.realtimeSignals, [{ channel: QUEUE_CHANGED, payload: null }]);
});

test("manual and scheduled sweeps share a lock and a busy tick stays due", async (t) => {
  let release!: () => void;
  let started!: () => void;
  const began = new Promise<void>((resolve) => { started = resolve; });
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const { callRpc, runSchedule, kv, job, harness } = await fixture(t, async () => {
    started();
    await gate;
    return { primaryHostId: "host_fixture" };
  });
  const manual = callRpc("sweep");
  try {
    await began;
    await runSchedule("sweep");
    await assert.rejects(callRpc("previewSweep"), { code: "conflict" });
    assert.equal(await kv.get("lastScheduledAt"), undefined);
  } finally {
    release();
    await manual;
  }
  await job(THREAD);
  await runSchedule("sweep");
  assert.equal(typeof await kv.get("lastScheduledAt"), "number");
  assert.equal(await kv.get(`job:${THREAD}`), undefined);
  assert.equal((await kv.get<{ trigger: string }>("lastSweep"))?.trigger, "schedule");
  assert.deepEqual(harness.realtimeSignals, Array(2).fill({ channel: QUEUE_CHANGED, payload: null }));
});

test("repeated failures retain a bounded scheduled error across manual success and skipped ticks", async (t) => {
  let failing = true;
  const { callRpc, runCli, runSchedule, kv, job, harness } = await fixture(t, undefined, async () => {
    if (failing) throw new Error(`fixture unavailable ${"x".repeat(500)}`);
    return makeThreadResponse({ environmentId: "env_moved" });
  });
  await job(THREAD, { phase: "waiting" });
  await assert.rejects(runSchedule("sweep"), /fixture unavailable/);
  const unchanged = await kv.get<Job>(`job:${THREAD}`);
  const logsBeforeRetry = harness.logEntries.length;
  await kv.set("lastScheduledAt", 1);
  await assert.rejects(runSchedule("sweep"), /fixture unavailable/);
  assert.deepEqual(await kv.get<Job>(`job:${THREAD}`), unchanged);
  assert.deepEqual(harness.logEntries.slice(logsBeforeRetry).map(({ message }) => message), [
    "Sweep: 1 active, 1 errors, 0 finished jobs pruned.",
  ]);
  const failed = (await callRpc("list") as Snapshot).lastSweep;
  assert.equal(failed?.errors, 1);
  assert.match(failed?.error ?? "", /fixture unavailable/);
  assert.equal(failed?.error?.length, 300);
  const scheduled = await kv.get("lastScheduledSweep");
  assert.deepEqual(await kv.list("lastScheduledSweep"), ["lastScheduledSweep"]);

  failing = false;
  await callRpc("sweep");
  const last = (await callRpc("list") as Snapshot).lastSweep;
  assert.equal(last?.errors, 0);
  assert.equal(last?.error, null);
  assert.match((await runCli(["list"])).stdout, /\(rpc\) 1 active, 0 errors/);
  await assert.rejects(runSchedule("sweep"), /last sweep .*fixture unavailable/);
  assert.deepEqual(await kv.get("lastScheduledSweep"), scheduled);
  assert.deepEqual((await callRpc("list") as Snapshot).lastSweep, last);

  await kv.set("lastScheduledAt", 1);
  await runSchedule("sweep");
  await runSchedule("sweep");
  assert.notDeepEqual(await kv.get("lastScheduledSweep"), scheduled);
  assert.equal((await callRpc("list") as Snapshot).lastSweep?.errors, 0);

  failing = true;
  await callRpc("sweep");
  assert.equal((await callRpc("list") as Snapshot).lastSweep?.errors, 1);
  await runSchedule("sweep");
});

test("legacy scheduled status survives the first manual sweep after upgrade", async (t) => {
  const { callRpc, runSchedule, kv } = await fixture(t);
  const legacy = {
    startedAt: CHECKED, finishedAt: CHECKED, trigger: "schedule", dryRun: false,
    active: 1, errors: 1, error: "legacy scheduled failure",
  };
  await kv.set("lastSweep", legacy);
  await kv.set("lastScheduledAt", Date.now());
  await assert.rejects(runSchedule("sweep"), /legacy scheduled failure/);
  assert.equal(await kv.get("lastScheduledSweep"), undefined);
  await callRpc("sweep");
  assert.deepEqual(await kv.get("lastScheduledSweep"), legacy);
  await assert.rejects(runSchedule("sweep"), /legacy scheduled failure/);
});
