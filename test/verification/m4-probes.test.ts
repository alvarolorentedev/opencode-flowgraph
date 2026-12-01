import { readFileSync } from "node:fs"
import path from "node:path"
import { describe, expect, it } from "vitest"

function source(file: string): string {
  return readFileSync(path.join(process.cwd(), "spikes/codex-m4/probe", file), "utf8")
}

describe("M4 feasibility probe invariants", () => {
  it("B3 uses a non-idempotent append counter and an MCP-host-owned native probe", () => {
    const b3 = source("native-threads.mjs")
    const mcp = source("mcp-server.mjs")
    expect(b3).toContain("append exactly one line")
    expect(b3).toContain("lineCount")
    expect(b3).toContain("terminal_reconciliation")
    expect(b3).not.toContain('canaryContent === "once"')
    expect(mcp).toContain("m4_native_thread_start")
    expect(mcp).toContain("native-threads.mjs")
  })

  it("B5 rejects invalid decisions, requires human elicitation, and covers all approval methods", () => {
    const approvals = source("approvals.mjs")
    const mcp = source("mcp-server.mjs")
    expect(approvals).toContain("decision must be exactly")
    expect(approvals).toContain('approvalCase === "file-change"')
    expect(approvals).toContain('["command", "file-change", "permissions"]')
    expect(mcp).toContain("human_interaction_unavailable")
    expect(mcp).toContain("Native FlowGraph approval request")
    expect(mcp).toContain("permission_")
    expect(mcp).not.toContain("decision: args.decision")
  })

  it("B6 applies disabledPluginIds to turns and cannot pass without an authorized-host boundary", () => {
    const isolation = source("isolation.mjs")
    const occurrences = isolation.match(/disabledPluginIds: \[id\]/gu) ?? []
    expect(occurrences.length).toBeGreaterThanOrEqual(2)
    expect(isolation).toContain("authorized_host_boundary")
    expect(isolation).toContain("shellExecuted")
    expect(isolation).toContain("mcpToolAttempted")
  })
})
