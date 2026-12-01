import { describe, expect, it } from "vitest"
import {
  incompleteUsage,
  mergeAudit,
  mergeTurnAccounting,
  mergeUsage,
  reconcileUsage,
  scopeAudit,
  zeroUsage,
} from "../../src/execution/results.js"
import { auditFromMessages, hasProviderAccounting, usageFromSession } from "../../src/adapters/opencode/results.js"
import type { TurnAccounting } from "../../src/state/types.js"

function legacyUsage() {
  const usage = { ...zeroUsage() }
  delete usage.complete
  return usage
}

describe("result audit and usage", () => {
  it("separates observed mutating tools from agent-reported evidence", () => {
    const audit = auditFromMessages([
      {
        id: "msg_1",
        type: "assistant",
        time: { created: 1 },
        content: [
          { type: "text", text: "done" },
          { type: "tool", name: "read", executed: true, state: { status: "completed" } },
          { type: "tool", name: "shell", executed: true, state: { status: "completed" } },
          { type: "tool", name: "edit", executed: true, state: { status: "error" } },
        ],
      },
    ])
    expect(audit.toolCalls).toHaveLength(3)
    expect(audit.mutatingToolCalls).toBe(2)
    expect(audit.toolCalls.find((call) => call.name === "shell")?.mutating).toBe(true)
  })

  it("accumulates provider-reported usage without claiming it is enforced", () => {
    const usage = mergeUsage(zeroUsage(), usageFromSession({
      cost: 0.25,
      tokens: { input: 10, output: 20, reasoning: 5, cache: { read: 2, write: 3 } },
    }))
    expect(usage.costUSD).toBe(0.25)
    expect(usage.input).toBe(10)
    expect(usage.output).toBe(20)
    expect(usage.estimated).toBe(true)
    expect(usage.enforced).toBe(false)
    expect(usage.complete).toBe(true)
  })

  it("propagates completeness for every combination and merge order", () => {
    const complete = zeroUsage()
    const incomplete = incompleteUsage()
    const legacy = legacyUsage()
    const cases: Array<[string, typeof complete, typeof complete, boolean | undefined]> = [
      ["complete + complete", complete, complete, true],
      ["complete + incomplete", complete, incomplete, false],
      ["incomplete + complete", incomplete, complete, false],
      ["incomplete + incomplete", incomplete, incomplete, false],
      ["complete + legacy", complete, legacy, undefined],
      ["legacy + complete", legacy, complete, undefined],
      ["incomplete + legacy", incomplete, legacy, false],
      ["legacy + incomplete", legacy, incomplete, false],
      ["legacy + legacy", legacy, legacy, undefined],
    ]
    for (const [label, left, right, expected] of cases) {
      expect({ label, complete: mergeUsage(left, right).complete }).toEqual({ label, complete: expected })
      expect({ label, complete: mergeUsage(right, left).complete }).toEqual({ label, complete: expected })
    }
  })

  it("keeps an actually empty accumulator complete but not unavailable accounting", () => {
    expect(mergeUsage(zeroUsage(), zeroUsage())).toMatchObject({ input: 0, complete: true })
    expect(mergeUsage(incompleteUsage(), zeroUsage()).complete).toBe(false)
  })

  it("reconciles cumulative snapshots without downgrading known usage", () => {
    const partial = { ...zeroUsage(), input: 4, complete: false }
    const complete = { ...zeroUsage(), input: 11, complete: true }
    const legacy = legacyUsage()
    expect(reconcileUsage(partial, complete)).toEqual(complete)
    expect(reconcileUsage(complete, partial)).toEqual(complete)
    expect(reconcileUsage(partial, { ...zeroUsage(), input: 2, complete: false })).toMatchObject({ input: 4, complete: false })
    expect(reconcileUsage(undefined, legacy).complete).toBeUndefined()
    expect(reconcileUsage(legacy, { ...zeroUsage(), input: 7, complete: false })).toMatchObject({ input: 7, complete: false })
  })

  it("deduplicates native audit identity without double-counting mutations", () => {
    const call = { name: "shell", status: "completed" as const, at: 1, mutating: true, nativeID: "item_1" }
    const merged = mergeAudit(
      { toolCalls: [call], mutatingToolCalls: 1 },
      { toolCalls: [call, { ...call, nativeID: "item_2" }], mutatingToolCalls: 2 },
    )
    expect(merged.toolCalls.map((item) => item.nativeID)).toEqual(["item_1", "item_2"])
    expect(merged.mutatingToolCalls).toBe(2)
  })

  it("updates a repeated native item instead of appending a duplicate", () => {
    const running = { name: "shell", status: "running" as const, at: 1, mutating: true, nativeID: "item_1" }
    const completed = { ...running, status: "completed" as const, at: 2 }
    const merged = mergeAudit({ toolCalls: [running], mutatingToolCalls: 1 }, { toolCalls: [completed], mutatingToolCalls: 1 })
    expect(merged.toolCalls).toEqual([completed])
    expect(merged.mutatingToolCalls).toBe(1)
  })

  it("scopes native identities so identical item IDs in different contexts stay distinct", () => {
    const call = { name: "shell", status: "completed" as const, at: 1, mutating: true, nativeID: "item_1" }
    const first = scopeAudit({ toolCalls: [call], mutatingToolCalls: 1 }, "step_a")
    const second = scopeAudit({ toolCalls: [call], mutatingToolCalls: 1 }, "step_b")
    const merged = mergeAudit(first, second)
    expect(merged.toolCalls.map((item) => item.nativeID)).toEqual(["step_a/item_1", "step_b/item_1"])
    expect(merged.mutatingToolCalls).toBe(2)
  })

  it("does not inflate mutation counts when an old event is replayed after retention", () => {
    const calls = Array.from({ length: 200 }, (_, index) => ({
      name: index % 2 === 0 ? "shell" : "read",
      status: "completed" as const,
      at: index + 100,
      mutating: index % 2 === 0,
      nativeID: `item_${index}`,
    }))
    const full = { toolCalls: calls, mutatingToolCalls: 100 }
    const replayed = mergeAudit(full, { toolCalls: [{ ...calls[0]!, at: 0 }], mutatingToolCalls: 1 })
    expect(replayed.toolCalls).toHaveLength(200)
    expect(replayed.mutatingToolCalls).toBe(100)
  })

  it("preserves an aggregate mutation count beyond the retained history", () => {
    const calls = Array.from({ length: 250 }, (_, index) => ({
      name: "shell",
      status: "completed" as const,
      at: index + 100,
      mutating: true,
      nativeID: `item_${index}`,
    }))
    const base = { toolCalls: calls.slice(-200), mutatingToolCalls: 250 }
    const next = { name: "shell", status: "completed" as const, at: 10_000, mutating: true, nativeID: "item_next" }
    const merged = mergeAudit(base, { toolCalls: [next], mutatingToolCalls: 1 })
    expect(merged.toolCalls).toHaveLength(200)
    expect(merged.mutatingToolCalls).toBe(251)
    const replay = mergeAudit(merged, { toolCalls: [{ ...calls[0]!, at: 0 }], mutatingToolCalls: 1 })
    expect(replay.toolCalls).toHaveLength(200)
    expect(replay.mutatingToolCalls).toBe(251)
  })

  it("merges repeated cumulative turn snapshots idempotently", () => {
    const first: TurnAccounting = {
      turnID: "turn_1",
      usage: { ...zeroUsage(), input: 4, complete: false },
      audit: { toolCalls: [{ name: "shell", status: "completed", at: 1, mutating: true, nativeID: "item_1" }], mutatingToolCalls: 1 },
    }
    const later: TurnAccounting = {
      turnID: "turn_1",
      usage: { ...zeroUsage(), input: 9, complete: true },
      audit: {
        toolCalls: [
          { name: "shell", status: "completed", at: 1, mutating: true, nativeID: "item_1" },
          { name: "edit", status: "completed", at: 2, mutating: true, nativeID: "item_2" },
        ],
        mutatingToolCalls: 2,
      },
    }
    const merged = mergeTurnAccounting(mergeTurnAccounting([], [first]), [later, later])
    expect(merged).toHaveLength(1)
    expect(merged[0]!.usage).toMatchObject({ input: 9, complete: true })
    expect(merged[0]!.audit.toolCalls.map((call) => call.nativeID)).toEqual(["turn:turn_1/item_1", "turn:turn_1/item_2"])
    expect(merged[0]!.audit.mutatingToolCalls).toBe(2)
    const latePartial = mergeTurnAccounting(merged, [{
      ...later,
      usage: { ...zeroUsage(), input: 2, complete: false },
    }])
    expect(latePartial[0]!.usage).toMatchObject({ input: 9, complete: true })
  })

  it("does not mark a running snapshot complete and requires final provider totals", async () => {
    const session = {
      cost: 0.5,
      tokens: { input: 10, output: 20, reasoning: 5, cache: { read: 1, write: 2 } },
    }
    expect(hasProviderAccounting(session)).toBe(true)
    expect(usageFromSession(session, false).complete).toBe(false)
    expect(hasProviderAccounting({ ...session, cost: undefined })).toBe(false)
  })
})
