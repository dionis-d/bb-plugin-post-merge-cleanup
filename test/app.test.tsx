import { fireEvent, waitFor, within } from "@testing-library/react";
import { loadPluginApp, renderSlot, type RenderSlotOptions, type RenderedSlot } from "@get-bb/plugin-sdk/testing/app";
import { afterEach, describe, expect, it } from "vitest";
import type { PluginRpcResult } from "@get-bb/plugin-sdk";
import type { rpcContract } from "../src/rpc.ts";

const app = await loadPluginApp(() => import("../app.tsx"));
type Snapshot = PluginRpcResult<(typeof rpcContract)["list"]>;
const thread = "thr_fixture";
const waiting: Snapshot["jobs"][number] = {
  thread, revision: "legacy", phase: "waiting", prUrl: "https://github.com/example/fixture/pull/42", reason: "PR open", checked: null,
};
const initial: Snapshot = {
  schedule: { enabled: true, intervalMinutes: 20, dryRun: true },
  lastSweep: null,
  active: 1,
  jobs: [waiting],
};
const sweepResult = { dryRun: false, active: 1, errors: 0, pruned: 0, lines: [] };

// jsdom lacks the native modal methods. Keep DOM visibility and the close event
// so the harness can test the controls and RPCs that consume them.
Object.defineProperties(HTMLDialogElement.prototype, {
  showModal: { value(this: HTMLDialogElement) { this.open = true; } },
  close: { value(this: HTMLDialogElement) {
    this.open = false;
    this.dispatchEvent(new Event("close"));
  } },
});

let slot: RenderedSlot;
function mount(rpc: NonNullable<RenderSlotOptions["rpc"]>, realtimeConnectionState: "connecting" | "connected" | "reconnecting" = "connected") {
  slot = renderSlot(app.settingsSections[0]!, {}, { rpc, realtimeConnectionState });
  return slot;
}

afterEach(() => slot?.lifecycle.unmount());

describe("Cleanup queue settings", () => {
  it("previews in place and requires explicit confirmation for a real sweep", async () => {
    mount({
      list: () => initial,
      previewSweep: () => ({ ...sweepResult, dryRun: true, pruned: 2, lines: [`${thread} waiting PR open`] }),
      sweep: () => sweepResult,
    });
    await slot.findByText("Schedule on");
    expect(slot.getByRole("link", { name: thread }).getAttribute("href")).toBe(`/threads/${thread}`);
    expect(slot.getByRole("link", { name: "example/fixture#42" }).getAttribute("href")).toBe(waiting.prUrl);
    fireEvent.click(slot.getByRole("button", { name: "Preview sweep" }));
    await slot.findByText("2 finished jobs would be pruned", { exact: false });
    expect(slot.getByText(`${thread} waiting PR open`)).toBeTruthy();
    expect(slot.inspection.rpcCalls.map(({ method }) => method)).toEqual(["list", "previewSweep", "list"]);

    fireEvent.click(slot.getByRole("button", { name: "Sweep now" }));
    const dialog = await slot.findByRole("dialog", { name: "Run a real cleanup sweep?" });
    expect(document.activeElement).toBe(within(dialog).getByRole("button", { name: "Go back" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Go back" }));
    expect(slot.inspection.rpcCalls.some(({ method }) => method === "sweep")).toBe(false);
    fireEvent.click(slot.getByRole("button", { name: "Sweep now" }));
    fireEvent.click(await slot.findByRole("button", { name: "Run cleanup sweep" }));
    await slot.findByText("Sweep result");
    await waitFor(() => expect(slot.inspection.rpcCalls.slice(-2)).toEqual([
      { method: "sweep", input: null }, { method: "list", input: null },
    ]));
  });

  it("requires confirmation to cancel and retains finished rows without controls", async () => {
    let snapshot = initial;
    let refused = true;
    mount({
      list: () => snapshot,
      cancel: () => {
        if (refused) throw new Error("Job is busy");
        snapshot = { ...initial, active: 0, jobs: [{ ...waiting, phase: "cancelled", reason: "cancelled by user" }] };
        return { message: `Cancelled ${thread}` };
      },
    });
    const cancelName = `Cancel cleanup for ${thread}`;
    fireEvent.click(await slot.findByRole("button", { name: cancelName }));
    fireEvent.click(await slot.findByRole("button", { name: "Keep job" }));
    expect(slot.inspection.rpcCalls.some(({ method }) => method === "cancel")).toBe(false);

    fireEvent.click(slot.getByRole("button", { name: cancelName }));
    fireEvent.click(await slot.findByRole("button", { name: "Cancel cleanup" }));
    await slot.findByRole("alert");
    expect(slot.getByRole("alert").textContent).toContain("Job is busy");
    await waitFor(() => expect(slot.getByRole("button", { name: cancelName }).hasAttribute("disabled")).toBe(false));

    refused = false;
    fireEvent.click(slot.getByRole("button", { name: cancelName }));
    fireEvent.click(await slot.findByRole("button", { name: "Cancel cleanup" }));
    await slot.findByText("No active cleanup jobs.");
    expect(slot.inspection.rpcCalls.filter(({ method }) => method === "cancel")).toEqual([
      { method: "cancel", input: { threadId: thread, revision: waiting.revision } },
      { method: "cancel", input: { threadId: thread, revision: waiting.revision } },
    ]);
    fireEvent.click(slot.getByRole("checkbox", { name: "Show done and cancelled" }));
    expect(slot.getByText("Cancelled", { exact: true })).toBeTruthy();
    expect(slot.getByText("cancelled by user")).toBeTruthy();
    expect(slot.queryByRole("button", { name: cancelName })).toBeNull();
  });

  it("submits the revision shown when Cancel opened and refreshes after a stale confirmation", async () => {
    let snapshot = initial;
    mount({
      list: () => snapshot,
      cancel: () => { throw new Error("The cleanup registration changed."); },
    });
    fireEvent.click(await slot.findByRole("button", { name: `Cancel cleanup for ${thread}` }));
    const replacement = { ...waiting, revision: "567b62fe-647e-4c43-bacf-a009ab3de9bb", reason: "New registration" };
    snapshot = { ...initial, jobs: [replacement] };
    await slot.behavior.emitRealtime("queueChanged", null);
    await slot.findByText("New registration");

    snapshot = { ...initial, jobs: [{ ...replacement, reason: "Replacement still queued" }] };
    fireEvent.click(await slot.findByRole("button", { name: "Cancel cleanup" }));
    expect((await slot.findByRole("alert")).textContent).toContain("The cleanup registration changed.");
    await slot.findByText("Replacement still queued");
    expect(slot.inspection.rpcCalls.slice(-2)).toEqual([
      { method: "cancel", input: { threadId: thread, revision: waiting.revision } },
      { method: "list", input: null },
    ]);
  });

  it("reconciles missed changes on first connection and reconnect and refreshes on queue events", async () => {
    let snapshot = initial;
    mount({ list: () => snapshot }, "connecting");
    await slot.findByText("PR open");
    snapshot = { ...initial, jobs: [{ ...waiting, reason: "Changed while connecting" }] };
    await slot.behavior.setRealtimeConnectionState("connected");
    await slot.findByText("Changed while connecting");

    snapshot = {
      ...initial,
      lastSweep: { finishedAt: "2026-12-01T12:00:00Z", dryRun: true, errors: 1, error: "Fixture error", pruned: 0 },
    };
    await slot.behavior.emitRealtime("queueChanged", null);
    await slot.findByText("Last sweep errors 1");
    expect(slot.getByRole("alert").textContent).toBe("Fixture error");

    await slot.behavior.setRealtimeConnectionState("reconnecting");
    snapshot = { ...snapshot, active: 0, jobs: [], schedule: { ...initial.schedule, enabled: false } };
    await slot.behavior.setRealtimeConnectionState("connected");
    await slot.findByText("Schedule off");
    expect(slot.getByText("No active cleanup jobs.")).toBeTruthy();
    expect(slot.inspection.rpcCalls).toHaveLength(4);
  });
});
