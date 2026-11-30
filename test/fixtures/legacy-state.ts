import { zeroUsage } from "../../src/execution/results.js"
import { makeRunRecord } from "./memory.js"

/**
 * A representative record written before `UsageEstimate.complete`,
 * `ToolAuditEntry.nativeID`, `StepRecord.turnAccounting` and
 * `RunRecord.cancel.nativeStopConfirmed` existed.
 */
export function legacyRunRecord() {
  const run = structuredClone(makeRunRecord({ status: "blocked" }))
  delete run.usage.complete
  run.cancel = { requestedAt: 1_000, interruptAccepted: true }
  return run
}

export function legacyStepRecord(overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: 1,
    runID: "run_0000000001_abcdef",
    stepID: "step_000001_a001",
    seq: 1,
    nodeID: "developer",
    agentID: "developer",
    sessionID: "sess_node_1",
    promptMessageID: "msg_legacy_1",
    attempt: 1,
    status: "ambiguous",
    audit: {
      toolCalls: [{ name: "shell", status: "completed", at: 1_500, mutating: true }],
      mutatingToolCalls: 1,
    },
    usage: {
      input: 5,
      output: 2,
      reasoning: 0,
      cacheRead: 0,
      cacheWrite: 0,
      costUSD: 0.01,
      estimated: true,
      enforced: false,
      source: "provider_reported",
    },
    startedAt: 1_000,
    completedAt: 2_000,
    ...overrides,
  }
}

export function newStepRecord() {
  return {
    ...legacyStepRecord({ status: "completed" }),
    nativeOutcome: "succeeded",
    result: { outcome: "done", summary: "implemented", feedback: "", evidence: [] },
    audit: {
      toolCalls: [{ name: "shell", status: "completed", at: 1_500, mutating: true, nativeID: "step_000001_a001/item_1" }],
      mutatingToolCalls: 1,
    },
    usage: { ...zeroUsage(), input: 5, complete: false },
    turnAccounting: [
      {
        turnID: "turn_1",
        usage: { ...zeroUsage(), input: 5, complete: true },
        audit: {
          toolCalls: [{ name: "shell", status: "completed", at: 1_500, mutating: true, nativeID: "turn:turn_1/item_1" }],
          mutatingToolCalls: 1,
        },
      },
    ],
  }
}
