import { useCallback, useEffect, useId, useRef, useState } from "react";
import {
  definePluginApp, experimental_showErrorToast, experimental_THREAD_ACTION_GROUPS, UrlLink,
  useBbNavigate, useRealtime, useRealtimeConnectionState, useRpc,
} from "@get-bb/plugin-sdk/app";
import type { PluginRpcResult } from "@get-bb/plugin-sdk";
import type { rpcContract } from "./src/rpc.ts";
import { Button } from "@/components/ui/button";
import { SettingsList, SettingsListItem, SettingsListMessage } from "@/components/ui/settings-section";
import "./app.css";

type Snapshot = PluginRpcResult<(typeof rpcContract)["list"]>;
type SweepResult = PluginRpcResult<(typeof rpcContract)["previewSweep"]>;
type Job = Snapshot["jobs"][number];
type Projects = PluginRpcResult<(typeof rpcContract)["projects"]>;
type Confirmation = { kind: "sweep" } | { kind: "cancel"; thread: string; revision: string };
type Action = Confirmation | { kind: "preview" };

const phases = {
  waiting: "Waiting",
  retiring: "Retiring",
  "docker-pending": "Docker pending",
  done: "Done",
  cancelled: "Cancelled",
} satisfies Record<Job["phase"], string>;
const linkClass = "[overflow-wrap:anywhere] underline underline-offset-2 focus-visible:rounded-sm focus-visible:outline-2 focus-visible:outline-ring";

function isFinished(job: Job) {
  return job.phase === "done" || job.phase === "cancelled";
}

function PullRequestLink({ value }: { value: string | null }) {
  if (!value?.startsWith("https://github.com/")) {
    return <span>PR unavailable</span>;
  }
  const url = new URL(value);
  const label = url.pathname.slice(1).replace(/\/$/, "").replace("/pull/", "#");
  return <UrlLink className={linkClass} href={url.href}>{label}</UrlLink>;
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

function ProjectChoices() {
  const rpc = useRpc<typeof rpcContract>();
  const [projects, setProjects] = useState<Projects>([]);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const seq = useRef(0);
  const refresh = useCallback(async () => {
    const id = ++seq.current;
    try {
      const rows = await rpc.call("projects", null);
      if (id === seq.current) { setProjects(rows); setError(""); }
    } catch (e) {
      if (id === seq.current) setError(errorMessage(e));
    }
  }, [rpc]);
  useEffect(() => () => { seq.current++; }, []);
  useRealtime("queueChanged", refresh);
  const connection = useRealtimeConnectionState();
  useEffect(() => { void refresh(); }, [connection, refresh]);

  async function toggle(projectId: string, enabled: boolean) {
    setPending(true);
    try { await rpc.call("setAutomatic", { projectId, enabled }); await refresh(); }
    catch (e) { setError(errorMessage(e)); }
    finally { setPending(false); }
  }
  return <details className="rounded-md border p-3">
    <summary className="cursor-pointer font-medium">Automatic project cleanup ({projects.filter((p) => p.automatic).length})</summary>
    <p className="my-2 text-sm text-muted-foreground">Checked projects authorize sweeps to archive idle threads and remove their clean worktrees after the matching PR merges. For other projects, choose Clean up after merge in a thread’s menu.</p>
    {projects.map((p) => <label key={p.id} className="flex min-h-8 items-center gap-2">
      <input type="checkbox" checked={p.automatic} disabled={pending} onChange={(e) => void toggle(p.id, e.target.checked)} />
      <span className="min-w-0 [overflow-wrap:anywhere]">{p.name}</span>
    </label>)}
    {error && <p role="alert">{error} <button type="button" onClick={() => void refresh()}>Retry</button></p>}
  </details>;
}

function CleanupQueue() {
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useBbNavigate();
  const connection = useRealtimeConnectionState();
  const wasConnected = useRef(connection === "connected");
  const request = useRef(0);
  const dialog = useRef<HTMLDialogElement>(null);
  const dismiss = useRef<HTMLButtonElement>(null);
  const dialogId = useId();
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [loadError, setLoadError] = useState<string | null>(null);
  const [showFinished, setShowFinished] = useState(false);
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null);
  const [pending, setPending] = useState<Action["kind"] | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [result, setResult] = useState<SweepResult | null>(null);
  const [changingSchedule, setChangingSchedule] = useState(false);

  const refresh = useCallback(async () => {
    const id = ++request.current;
    try {
      const next = await rpc.call("list", null);
      if (id !== request.current) return;
      setSnapshot(next);
      setLoadError(null);
    } catch (error) {
      if (id === request.current) setLoadError(errorMessage(error));
    }
  }, [rpc]);

  useEffect(() => {
    void refresh();
    return () => { request.current++; };
  }, [refresh]);
  useRealtime("queueChanged", refresh);
  useEffect(() => {
    const connected = connection === "connected";
    if (connected && !wasConnected.current) void refresh();
    wasConnected.current = connected;
  }, [connection, refresh]);

  useEffect(() => {
    if (confirmation && dialog.current && !dialog.current.open) {
      dialog.current.showModal();
      dismiss.current?.focus();
    }
  }, [confirmation]);

  async function run(action: Action) {
    if (pending) return;
    setPending(action.kind);
    setActionError(null);
    setNotice(null);
    if (action.kind !== "cancel") setResult(null);
    try {
      if (action.kind === "cancel") {
        const { message } = await rpc.call("cancel", { threadId: action.thread, revision: action.revision });
        setNotice(message);
      } else {
        setResult(await rpc.call(action.kind === "preview" ? "previewSweep" : "sweep", null));
      }
    } catch (error) {
      const label = { preview: "Preview failed", sweep: "Sweep failed", cancel: "Cancellation failed" }[action.kind];
      setActionError(`${label}. ${errorMessage(error)}`);
    } finally {
      await refresh();
      setPending(null);
    }
  }

  const jobs = snapshot?.jobs.filter((job) => showFinished || !isFinished(job)) ?? [];
  const last = snapshot?.lastSweep;
  const schedule = snapshot?.schedule;
  const blocked = pending !== null || loadError !== null;

  return (
    <div className="min-w-0 space-y-3">
      <SettingsList label="Cleanup queue">
        {loadError !== null ? (
          <SettingsListItem
            title="Couldn’t load the cleanup queue"
            error={loadError}
            control={<Button type="button" size="sm" variant="outline" onClick={() => void refresh()}>Retry</Button>}
          />
        ) : null}
        {!snapshot && loadError === null ? <SettingsListMessage>Loading the cleanup queue…</SettingsListMessage> : null}
        {snapshot && schedule ? (
          <>
            <SettingsListItem
              title={schedule.enabled ? "Schedule on" : "Schedule off"}
              meta={schedule.enabled ? [`Every ${schedule.intervalMinutes} min`, schedule.dryRun && "Dry run"] : []}
              description={
                <div className="space-y-2">
                  <div className="space-y-0.5">
                    <div>
                      Last sweep{" "}
                      {last ? <><time dateTime={last.finishedAt}>{new Date(last.finishedAt).toLocaleString()}</time>{last.dryRun ? " (dry run)" : ""}</> : "—"}
                    </div>
                    <div className="flex flex-wrap gap-x-3 gap-y-0.5">
                      <span>Active jobs {snapshot.active}</span>
                      <span>Last sweep errors {last?.errors ?? "—"}</span>
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <Button type="button" size="sm" variant="outline" disabled={blocked || changingSchedule} onClick={async () => {
                      setChangingSchedule(true);
                      try { await rpc.call("setSchedule", { enabled: !schedule.enabled }); await refresh(); }
                      catch (e) { setActionError(errorMessage(e)); }
                      finally { setChangingSchedule(false); }
                    }}>{schedule.enabled ? "Pause schedule" : "Enable schedule"}</Button>
                    <Button type="button" size="sm" variant="outline" disabled={blocked} onClick={() => void run({ kind: "preview" })}>
                      Preview sweep
                    </Button>
                    <Button type="button" size="sm" variant="outline" disabled={blocked} onClick={() => setConfirmation({ kind: "sweep" })}>
                      Sweep now
                    </Button>
                  </div>
                  <label className="inline-flex min-h-6 cursor-pointer items-center gap-2 text-foreground">
                    <input type="checkbox" className="size-4 accent-primary focus-visible:outline-2 focus-visible:outline-ring" checked={showFinished} onChange={(event) => setShowFinished(event.target.checked)} />
                    Show done and cancelled
                  </label>
                </div>
              }
              error={last?.error ? <span className="[overflow-wrap:anywhere]">{last.error}</span> : undefined}
            />
            {pending && (
              <SettingsListMessage>
                {{ preview: "Running preview…", sweep: "Running sweep…", cancel: "Cancelling cleanup…" }[pending]}
              </SettingsListMessage>
            )}
            {actionError && <SettingsListMessage tone="error"><span className="[overflow-wrap:anywhere]">{actionError}</span></SettingsListMessage>}
            {notice && <SettingsListMessage><span className="[overflow-wrap:anywhere]">{notice}</span></SettingsListMessage>}
            {result && (
              <SettingsListItem
                title={result.dryRun ? "Preview result" : "Sweep result"}
                description={
                  <div className="space-y-1">
                    <p role="status">
                      {result.active} active checked · {result.errors} errors · {result.pruned} finished jobs {result.dryRun ? "would be pruned" : "pruned"}
                    </p>
                    {result.lines.length > 0 ? (
                      <details open>
                        <summary className="cursor-pointer focus-visible:outline-2 focus-visible:outline-ring">Details</summary>
                        <ul className="ml-4 list-disc space-y-1 pt-1 [overflow-wrap:anywhere]">
                          {result.lines.map((line, index) => <li key={index}>{line}</li>)}
                        </ul>
                      </details>
                    ) : <p>No job details reported.</p>}
                  </div>
                }
              />
            )}
            {jobs.length === 0 && (
              <SettingsListMessage>{showFinished ? "No cleanup jobs." : "No active cleanup jobs."}</SettingsListMessage>
            )}
            {jobs.map((job) => (
              <SettingsListItem
                key={job.thread}
                title={<a className={linkClass} href={navigate.experimental_threadHref(job.thread)}>{job.thread}</a>}
                badge={phases[job.phase]}
                meta={job.automatic ? ["Automatic project cleanup"] : []}
                description={
                  <div className="space-y-0.5">
                    <div><PullRequestLink value={job.prUrl} /></div>
                    {job.reason && <p className="[overflow-wrap:anywhere]">{job.reason}</p>}
                  </div>
                }
                control={isFinished(job) ? undefined : (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={blocked}
                    aria-label={`Cancel cleanup for ${job.thread}`}
                    onClick={() => setConfirmation({ kind: "cancel", thread: job.thread, revision: job.revision })}
                  >
                    Cancel
                  </Button>
                )}
              />
            ))}
          </>
        ) : null}
      </SettingsList>
      <dialog
        ref={dialog}
        className="post-merge-cleanup-confirmation fixed inset-0 m-auto max-h-[calc(100%-2rem)] w-[min(27rem,calc(100%-2rem))] overflow-auto rounded-lg border border-border bg-card p-4 text-foreground shadow-lg"
        aria-labelledby={`${dialogId}-title`}
        aria-describedby={`${dialogId}-description`}
        onClose={() => setConfirmation(null)}
      >
        {confirmation && (
          <div className="space-y-3">
            <h2 id={`${dialogId}-title`} className="text-sm font-semibold">
              {confirmation.kind === "sweep" ? "Run a real cleanup sweep?" : "Cancel this cleanup?"}
            </h2>
            <p id={`${dialogId}-description`} className="text-sm text-muted-foreground [overflow-wrap:anywhere]">
              {confirmation.kind === "sweep"
                ? "This checks marked jobs and automatically selected projects. Eligible threads can be archived and their worktrees removed. Explicit Docker jobs can release resources. This runs real cleanup even when the schedule is paused or in dry-run mode."
                : `Cancel cleanup for ${confirmation.thread}? Any cleanup already performed stays in effect.`}
            </p>
            <div className="flex flex-wrap justify-end gap-2">
              <Button ref={dismiss} type="button" variant="outline" onClick={() => dialog.current?.close()}>
                {confirmation.kind === "sweep" ? "Go back" : "Keep job"}
              </Button>
              <Button
                type="button"
                variant="destructive"
                disabled={blocked}
                onClick={() => {
                  dialog.current?.close();
                  void run(confirmation);
                }}
              >
                {confirmation.kind === "sweep" ? "Run cleanup sweep" : "Cancel cleanup"}
              </Button>
            </div>
          </div>
        )}
      </dialog>
    </div>
  );
}

export default definePluginApp((app) => {
  app.slots.experimental_threadAction({
    id: "mark-ready", title: "Clean up after merge", icon: "GitMerge", group: experimental_THREAD_ACTION_GROUPS.lifecycle,
    useData: () => useRpc<typeof rpcContract>(),
    item({ thread, data: rpc, navigate }) {
      const env = thread.environment;
      if (thread.archivedAt || !env?.path) return null;
      return { label: "Clean up after merge", icon: "GitMerge", disabled: thread.status !== "idle",
        detail: "Register this worktree’s pushed commit for cleanup", async run() {
          try {
            await rpc.call("markReady", { threadId: thread.id, environmentId: env.id, projectId: thread.projectId });
            navigate.toPluginPanel("worktrees");
          } catch (error) {
            experimental_showErrorToast({ error, fallbackMessage: "Couldn’t register this worktree" });
          }
        },
      };
    },
  });
  app.slots.navPanel({ id: "worktrees", path: "worktrees", title: "Worktree cleanup", icon: "GitMerge",
    component: () => <main aria-label="Worktree cleanup" tabIndex={0} className="h-full min-h-0 w-full min-w-0 overflow-y-auto overscroll-y-contain p-4 md:p-5">
      <div className="mx-auto w-full max-w-3xl space-y-4">
        <ProjectChoices />
        <CleanupQueue />
      </div>
    </main>,
  });
  app.slots.settingsSection({ id: "cleanup-queue", title: "Cleanup queue", component: function QueueSettings() {
    const navigate = useBbNavigate();
    return <div className="space-y-3">
      <Button type="button" size="sm" variant="outline" onClick={() => navigate.toPluginPanel("worktrees")}>Open worktree cleanup</Button>
      <CleanupQueue />
    </div>;
  } });
});
