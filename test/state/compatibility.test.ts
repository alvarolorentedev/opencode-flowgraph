import { describe, expect, it } from "vitest"
import { z } from "zod"
import { WorkflowStore } from "../../src/state/store.js"
import {
  RunRecordSchema,
  StepRecordSchema,
  summaryOf,
} from "../../src/state/types.js"
import { mergeUsage, zeroUsage } from "../../src/execution/results.js"
import { MemoryStorage } from "../fixtures/memory.js"
import { legacyRunRecord, legacyStepRecord, newStepRecord } from "../fixtures/legacy-state.js"

describe("persisted state compatibility", () => {
  it("reads legacy runs without the new usage and cancel fields", () => {
    const parsed = RunRecordSchema.parse(legacyRunRecord())
    expect(parsed.usage.complete).toBeUndefined()
    expect(parsed.cancel).toEqual({ requestedAt: 1_000, interruptAccepted: true })
    expect(parsed.cancel?.nativeStopConfirmed).toBeUndefined()
    expect(summaryOf(parsed).usage.complete).toBeUndefined()
  })

  it("loads historical workflow snapshots that still contain the pause terminal", () => {
    const run = legacyRunRecord()
    const snapshot = structuredClone(run.workflowSnapshot)
    snapshot.nodes.reviewer = {
      agent: "reviewer",
      routes: { approved: "complete", blocked: "pause" },
    }
    snapshot.nodes.call = {
      workflow: "child",
      routes: { complete: "reviewer", pause: "fail" },
    }
    snapshot.nodes.fail = { agent: "developer", next: "complete" }
    const parsed = RunRecordSchema.parse({ ...run, workflowSnapshot: snapshot })
    expect(parsed.workflowSnapshot.nodes.reviewer).toMatchObject({ routes: { blocked: "pause" } })
    expect(parsed.workflowSnapshot.nodes.call).toMatchObject({ routes: { pause: "fail" } })
  })

  it("reads legacy steps without native audit IDs or turn accounting", () => {
    const parsed = StepRecordSchema.parse(legacyStepRecord())
    expect(parsed.usage.complete).toBeUndefined()
    expect(parsed.audit.toolCalls[0]?.nativeID).toBeUndefined()
    expect(parsed.turnAccounting).toBeUndefined()
    expect(mergeUsage(parsed.usage, zeroUsage()).complete).toBeUndefined()
  })

  it("serializes and reloads newly written fields", async () => {
    const storage = new MemoryStorage()
    const store = new WorkflowStore(storage)
    const run = await store.createRun(RunRecordSchema.parse({
      ...legacyRunRecord(),
      usage: { ...zeroUsage(), complete: false },
      cancel: { requestedAt: 1_000, interruptAccepted: false, nativeStopConfirmed: false },
    }))
    const step = await store.putStep("prj_1", StepRecordSchema.parse(newStepRecord()))

    const reloadedRun = await store.getRun("prj_1", run.runID)
    const reloadedStep = await store.getStep("prj_1", run.runID, step.stepID)
    expect(reloadedRun?.usage.complete).toBe(false)
    expect(reloadedRun?.cancel?.nativeStopConfirmed).toBe(false)
    expect(reloadedStep?.usage.complete).toBe(false)
    expect(reloadedStep?.audit.toolCalls[0]?.nativeID).toBe("step_000001_a001/item_1")
    expect(reloadedStep?.turnAccounting?.[0]?.turnID).toBe("turn_1")
  })

  it("documents the downgrade limitation of strict older schemas", () => {
    // Older strict schemas cannot ignore additive fields, so a downgrade must
    // read them with a newer build or the package version must not be rolled back.
    const oldStepSchema = z.object({
      schemaVersion: z.literal(1),
      runID: z.string(),
      stepID: z.string(),
      seq: z.number(),
      nodeID: z.string(),
      agentID: z.string(),
      sessionID: z.string(),
      promptMessageID: z.string(),
      attempt: z.number(),
      status: z.string(),
      audit: z.object({
        toolCalls: z.array(z.object({
          name: z.string(), status: z.string(), at: z.number(), mutating: z.boolean(),
        }).strict()),
        mutatingToolCalls: z.number(),
      }).strict(),
      usage: z.object({
        input: z.number(), output: z.number(), reasoning: z.number(), cacheRead: z.number(),
        cacheWrite: z.number(), costUSD: z.number(), estimated: z.literal(true),
        enforced: z.literal(false), source: z.literal("provider_reported"),
      }).strict(),
      startedAt: z.number(),
      completedAt: z.number(),
    }).strict()
    expect(oldStepSchema.safeParse(newStepRecord()).success).toBe(false)
    expect(oldStepSchema.safeParse(legacyStepRecord()).success).toBe(true)
  })
})
