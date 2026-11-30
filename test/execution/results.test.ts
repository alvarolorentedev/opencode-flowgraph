import { describe, expect, it } from "vitest"
import { incompleteUsage, mergeAudit, mergeUsage, zeroUsage } from "../../src/execution/results.js"
import { addUsage, auditFromMessages } from "../../src/adapters/opencode/results.js"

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
    const usage = addUsage(zeroUsage(), {
      cost: 0.25,
      tokens: { input: 10, output: 20, reasoning: 5, cache: { read: 2, write: 3 } },
    })
    expect(usage.costUSD).toBe(0.25)
    expect(usage.input).toBe(10)
    expect(usage.output).toBe(20)
    expect(usage.estimated).toBe(true)
    expect(usage.enforced).toBe(false)
    expect(usage.complete).toBe(true)
  })

  it("propagates incomplete and legacy usage instead of confirming zero", () => {
    expect(incompleteUsage()).toMatchObject({ input: 0, complete: false })
    const legacy = { ...zeroUsage() }
    delete legacy.complete
    expect(mergeUsage(legacy, zeroUsage()).complete).toBeUndefined()
    expect(mergeUsage(zeroUsage(), incompleteUsage()).complete).toBe(false)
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
})
