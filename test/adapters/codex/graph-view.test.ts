import { describe, expect, it } from "vitest"
import { buildRunGraph } from "../../../src/execution/run-graph.js"
import { parseWorkflowSource } from "../../../src/workflow/loader.js"
import type { RunRecord } from "../../../src/state/types.js"
import type { RunGraphOutput } from "../../../src/contract.js"
import { makeRunRecord } from "../../fixtures/memory.js"
import { PLUGIN_VERSION } from "../../../src/version.js"
import {
  APP_CONTEXT_META,
  APP_PERMISSION_TOOL_NAME,
  APP_RESPOND_TOOL_NAME,
  GRAPH_RESOURCE_MIME,
  GRAPH_RESOURCE_URI,
  GRAPH_VIEW_HTML,
  graphResultMeta,
  graphSnapshot,
  graphToolMeta,
  hostSurfaces,
  latestRunID,
} from "../../../src/adapters/codex/graph-view.js"

const source = `version: 1
name: review
entry: developer
limits:
  max_steps: 8
  timeout_seconds: 60
nodes:
  developer:
    agent: developer
    next: reviewer
  reviewer:
    agent: reviewer
    routes:
      approved: complete
`

function graph(overrides: Partial<RunRecord> = {}): RunGraphOutput {
  const parsed = parseWorkflowSource(source, { workflowID: "review" })
  if (!parsed.workflow) throw new Error(parsed.errors.map((error) => error.message).join(", "))
  return buildRunGraph(makeRunRecord({ workflowID: "review", workflowSnapshot: parsed.workflow, ...overrides } as never))
}

const completedDeveloper: RunRecord["steps"] = [{
  stepID: "step_000001_a001",
  seq: 1,
  nodeID: "developer",
  outcome: "done",
  status: "completed",
  sessionID: "sess_dev_1",
  startedAt: 1,
  completedAt: 2,
}]

describe("Codex graph panel data", () => {
  it("builds a snapshot from the existing run graph and diagram renderer", () => {
    const snapshot = graphSnapshot(graph({ status: "running", currentNode: "reviewer", stepCount: 1, steps: completedDeveloper }))
    expect(snapshot.runID).toBe("run_0000000001_abcdef")
    expect(snapshot.workflowID).toBe("review")
    expect(snapshot.revision).toBe(1)
    expect(snapshot.status).toBe("running")
    expect(snapshot.runSessionID).toBe("sess_run_1")
    expect(snapshot.activeNode).toBe("reviewer")
    expect(snapshot.terminal).toBe(false)
    expect(snapshot.failure).toBeNull()
    expect(snapshot.controls).toMatchObject({ canPause: true, canCancel: true, canRespond: false })
    expect(snapshot.readOnly).toBe(false)
    expect(snapshot.appActions).toEqual({
      pause: false,
      resume: false,
      cancel: false,
      respond: false,
      permission: false,
    })
    expect(snapshot.nodes.find((node) => node.nodeID === "developer")).toMatchObject({
      state: "completed",
      sessionIDs: ["sess_dev_1"],
      stepCount: 1,
    })
    expect(snapshot.nodes.find((node) => node.nodeID === "reviewer")?.state).toBe("active")
    expect(snapshot.edges.some((edge) => edge.from === "developer" && edge.to === "reviewer")).toBe(true)
    expect(snapshot.diagramText).toContain("✓ Developer · developer")
    expect(snapshot.diagramText).toContain("▶ Reviewer · reviewer")
    expect(snapshot.mermaid).toContain("flowchart TD")
  })

  it("marks terminal graph states", () => {
    const snapshot = graphSnapshot(graph({ status: "completed", stepCount: 2 }))
    expect(snapshot.terminal).toBe(true)
  })

  it("carries run controls, ownership, server app actions, and human blocker gate identity", () => {
    const workflow = parseWorkflowSource(
      `version: 1
name: approval
entry: signoff
limits: { max_steps: 4 }
nodes:
  signoff:
    human: true
    review: content
    routes: { approved: complete, rejected: fail }
`,
      { workflowID: "approval" },
    ).workflow!
    const runGraph = buildRunGraph(makeRunRecord({
      workflowID: "approval",
      workflowSnapshot: workflow,
      status: "blocked",
      currentNode: "signoff",
      nextNode: "signoff",
      blocker: {
        type: "human_input",
        message: "waiting for a human decision on signoff",
        since: 1,
        nodeID: "signoff",
        outcomes: ["approved", "rejected"],
      },
    }))
    const actions = { pause: true, resume: true, cancel: true, respond: true, permission: true }
    const snapshot = graphSnapshot(runGraph, {
      blockers: [{ ...runGraph.blockers![0]!, review: { gateID: "fg_gate_1" } }],
      appActions: actions,
    })
    expect(snapshot.controls).toMatchObject({ canRespond: true, canResume: false })
    expect(snapshot.readOnly).toBe(false)
    expect(snapshot.appActions).toEqual(actions)
    expect(snapshot.blockers[0]).toMatchObject({
      type: "human_input",
      outcomes: ["approved", "rejected"],
      gateID: "fg_gate_1",
    })

    const foreign = graphSnapshot(buildRunGraph(makeRunRecord({ status: "running" }), [], { id: "other", version: "1.0.0" }))
    expect(foreign.readOnly).toBe(false)
    expect(foreign.harness).toEqual({ id: "other", version: "1.0.0" })
    expect(foreign.controls.canCancel).toBe(false)
    const readOnly = graphSnapshot(buildRunGraph(makeRunRecord({ status: "running" }), [], undefined, true))
    expect(readOnly.readOnly).toBe(true)
  })

  it("selects the newest active run without mutating the run list", async () => {
    const runs = [
      { runID: "run_done", status: "completed", updatedAt: 50 },
      { runID: "run_old", status: "running", updatedAt: 10 },
      { runID: "run_new", status: "paused", updatedAt: 20 },
    ]
    const original = [...runs]
    await expect(latestRunID({ listRuns: async () => runs as never })).resolves.toBe("run_new")
    expect(runs).toEqual(original)
    await expect(latestRunID({ listRuns: async () => [runs[0]!] as never })).resolves.toBe("run_done")
    await expect(latestRunID({ listRuns: async () => [] })).resolves.toBeUndefined()
  })

  it("detects MCP Apps and OpenAI UI capabilities in both capability tables", () => {
    expect(hostSurfaces({})).toEqual({ inline: false, thread: false })
    expect(hostSurfaces({ extensions: { "io.modelcontextprotocol/ui": {} } })).toEqual({ inline: true, thread: false })
    expect(hostSurfaces({ experimental: { "openai/ui": { entrypoints: [{ type: "thread" }] } } })).toEqual({ inline: false, thread: true })
    expect(hostSurfaces({ extensions: { "io.modelcontextprotocol/ui": false } })).toEqual({ inline: false, thread: false })
    expect(graphToolMeta({ inline: true, thread: false })).toEqual({
      ui: { resourceUri: GRAPH_RESOURCE_URI },
      "openai/outputTemplate": GRAPH_RESOURCE_URI,
    })
    expect(graphToolMeta({ inline: false, thread: true })).toEqual({
      "openai/ui": { entrypoints: [{ type: "thread" }] },
    })
    expect(graphToolMeta({ inline: false, thread: false })).toBeUndefined()
    expect(graphResultMeta({ inline: true, thread: false })).toEqual({
      ui: { resourceUri: GRAPH_RESOURCE_URI },
      "openai/outputTemplate": GRAPH_RESOURCE_URI,
    })
    expect(graphResultMeta({ inline: true, thread: false }, "opaque-token")).toEqual({
      ui: { resourceUri: GRAPH_RESOURCE_URI },
      "openai/outputTemplate": GRAPH_RESOURCE_URI,
      [APP_CONTEXT_META]: "opaque-token",
    })
    expect(graphResultMeta({ inline: false, thread: true }, "opaque-token")).toBeUndefined()
  })

  it("ships the complete MCP Apps bridge, controls, teardown, and resource metadata", () => {
    expect(GRAPH_RESOURCE_URI).toBe("ui://flowgraph/graph.html")
    expect(GRAPH_RESOURCE_MIME).toBe("text/html;profile=mcp-app")
    expect(GRAPH_VIEW_HTML).toContain("ui/initialize")
    expect(GRAPH_VIEW_HTML).toContain("ui/notifications/initialized")
    expect(GRAPH_VIEW_HTML).toContain("ui/notifications/tool-result")
    expect(GRAPH_VIEW_HTML).toContain("ui/resource-teardown")
    expect(GRAPH_VIEW_HTML).toContain("tools/call")
    expect(GRAPH_VIEW_HTML).toContain("flowgraph_status")
    expect(GRAPH_VIEW_HTML).toContain("flowgraph_pause")
    expect(GRAPH_VIEW_HTML).toContain("flowgraph_resume")
    expect(GRAPH_VIEW_HTML).toContain("flowgraph_cancel")
    expect(GRAPH_VIEW_HTML).toContain(APP_RESPOND_TOOL_NAME)
    expect(GRAPH_VIEW_HTML).toContain(APP_PERMISSION_TOOL_NAME)
    expect(GRAPH_VIEW_HTML).toContain(APP_CONTEXT_META)
    expect(GRAPH_VIEW_HTML).toContain("expectedRevision")
    expect(GRAPH_VIEW_HTML).toContain("serverTools")
    expect(GRAPH_VIEW_HTML).toContain("hostCapabilities")
    expect(GRAPH_VIEW_HTML).toContain("Read-only")
    expect(GRAPH_VIEW_HTML).toContain("Answer this decision in the chat")
    expect(GRAPH_VIEW_HTML).toContain("pagehide")
    expect(GRAPH_VIEW_HTML).toContain("visibilitychange")
    expect(GRAPH_VIEW_HTML).toContain("node-label")
    expect(GRAPH_VIEW_HTML).toContain("edge-label")
    expect(GRAPH_VIEW_HTML).toContain("marker-end")
    expect(GRAPH_VIEW_HTML).toContain(PLUGIN_VERSION)
    expect(GRAPH_VIEW_HTML).not.toContain("__VERSION__")
    expect(GRAPH_VIEW_HTML).not.toContain("innerHTML")
    expect(GRAPH_VIEW_HTML).not.toContain("ui/open-link")
    expect(GRAPH_VIEW_HTML).not.toContain("<a ")
    expect(GRAPH_VIEW_HTML).not.toContain("href=")
  })
})
