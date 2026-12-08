import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { PR_URL, THREAD_ID } from "./policy.ts";
import { LEGACY_REVISION } from "./queue.ts";

export const QUEUE_CHANGED = "queueChanged";
// Accept BB-generated IDs and the wider ID format supported by existing imports.
export const threadIdInput = z.string().regex(THREAD_ID);
const revision = z.union([z.uuidv4(), z.literal(LEGACY_REVISION)]);
const id = z.string().min(1).max(200);

const count = z.number().int().nonnegative();
const sweepOutput = z.object({
  dryRun: z.boolean(),
  active: count,
  errors: count,
  pruned: count,
  lines: z.array(z.string()),
});

export const rpcContract = defineRpcContract({
  markReady: {
    input: z.strictObject({ threadId: threadIdInput, environmentId: id, projectId: id }),
    output: z.object({ message: z.string() }),
  },
  projects: {
    input: z.null(), output: z.array(z.object({ id, name: z.string(), automatic: z.boolean() })),
  },
  setAutomatic: {
    input: z.strictObject({ projectId: id, enabled: z.boolean() }), output: z.null(),
  },
  setSchedule: {
    input: z.strictObject({ enabled: z.boolean() }), output: z.null(),
  },
  list: {
    input: z.null(),
    output: z.object({
      schedule: z.object({ enabled: z.boolean(), intervalMinutes: z.number(), dryRun: z.boolean() }),
      lastSweep: z.object({
        finishedAt: z.string(),
        dryRun: z.boolean(),
        errors: count,
        error: z.string().nullable(),
        pruned: count,
      }).nullable(),
      active: count,
      jobs: z.array(z.object({
        thread: z.string().regex(THREAD_ID),
        revision,
        automatic: z.boolean().optional(),
        phase: z.enum(["waiting", "retiring", "docker-pending", "done", "cancelled"]),
        prUrl: z.string().regex(PR_URL).nullable(),
        reason: z.string().nullable(),
        checked: z.string().nullable(),
      })),
    }),
  },
  previewSweep: { input: z.null(), output: sweepOutput },
  sweep: { input: z.null(), output: sweepOutput },
  cancel: { input: z.strictObject({ threadId: threadIdInput, revision }), output: z.object({ message: z.string() }) },
});
