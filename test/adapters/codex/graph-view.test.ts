import { describe, expect, it } from "vitest"
import { buildRunGraph } from "../../../src/execution/run-graph.js"
import { parseWorkflowSource } from "../../../src/workflow/loader.js"
import type { RunRecord } from "../../../src/state/types.js"
import type { RunGraphOutput } from "../../../src/contract.js"
import { makeRunRecord } from "../../fixtures/memory.js"
import { PLUGIN_VERSION } from "../../../src/version.js"
import {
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
    expect(snapshot.activeNode).toBe("reviewer")
    expect(snapshot.terminal).toBe(false)
    expect(snapshot.failure).toBeNull()
    expect(snapshot.nodes.find((node) => node.nodeID === "developer")?.state).toBe("completed")
    expect(snapshot.nodes.find((node) => node.nodeID === "reviewer")?.state).toBe("active")
    expect(snapshot.nodes.every((node) => !("sessionIDs" in node))).toBe(true)
    expect(snapshot.edges.some((edge) => edge.from === "developer" && edge.to === "reviewer")).toBe(true)
    expect(snapshot.diagramText).toContain("✓ Developer · developer")
    expect(snapshot.diagramText).toContain("▶ Reviewer · reviewer")
    expect(snapshot.mermaid).toContain("flowchart TD")
  })

  it("marks terminal graph states", () => {
    const snapshot = graphSnapshot(graph({ status: "completed", stepCount: 2 }))
    expect(snapshot.terminal).toBe(true)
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
    expect(graphResultMeta({ inline: false, thread: true })).toBeUndefined()
  })

  it("ships the complete MCP Apps bridge and resource metadata", () => {
    expect(GRAPH_RESOURCE_URI).toBe("ui://flowgraph/graph.html")
    expect(GRAPH_RESOURCE_MIME).toBe("text/html;profile=mcp-app")
    expect(GRAPH_VIEW_HTML).toContain("ui/initialize")
    expect(GRAPH_VIEW_HTML).toContain("ui/notifications/initialized")
    expect(GRAPH_VIEW_HTML).toContain("ui/notifications/tool-result")
    expect(GRAPH_VIEW_HTML).toContain("tools/call")
    expect(GRAPH_VIEW_HTML).toContain("flowgraph_status")
    expect(GRAPH_VIEW_HTML).toContain("pagehide")
    expect(GRAPH_VIEW_HTML).toContain("visibilitychange")
    expect(GRAPH_VIEW_HTML).toContain("node-label")
    expect(GRAPH_VIEW_HTML).toContain("edge-label")
    expect(GRAPH_VIEW_HTML).toContain("marker-end")
    expect(GRAPH_VIEW_HTML).toContain(PLUGIN_VERSION)
    expect(GRAPH_VIEW_HTML).not.toContain("__VERSION__")
    expect(GRAPH_VIEW_HTML).not.toContain("innerHTML")
  })
})
