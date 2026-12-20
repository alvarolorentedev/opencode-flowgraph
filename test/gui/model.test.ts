import { afterEach, describe, expect, it, vi } from "vitest"
import {
  activeSessionOf,
  createFlowgraphRpc,
  decorateMermaid,
  directoryLabel,
  discoverLocations,
  emptyRunPickerMessage,
  errorDetail,
  graphControlTitle,
  harnessLines,
  harnessWarnings,
  listLocatedRuns,
  mermaidMarkdown,
  nodeDetail,
  nodeSession,
  nodeStateView,
  objectiveLabel,
  parseWorkflowCommand,
  readOnlyRun,
  RpcCallError,
  runPickerSuffix,
  runPickerTitle,
  stepLabel,
  unwrapRpcOutput,
  waitForRunSession,
  watchRunGraph,
  withTimeout,
  type HarnessCapabilities,
  type RunGraphOutput,
  type RunGraphNode,
  type RunSummary,
} from "../../gui/model.js"

afterEach(() => vi.useRealTimers())

const opencode: HarnessCapabilities = {
  id: "opencode",
  displayName: "OpenCode",
  version: "2.6.6",
  agents: { discovery: "native" },
  sessions: { runScope: true, adoptLegacyRuns: true },
  results: { mechanism: "native_tool", corrections: true },
  permissions: { survivesRestart: true, approval: "native" },
  security: { nativePermissions: true, protectedPaths: "best_effort", backgroundWork: "blocked" },
  usage: { tokens: true, cost: true },
  audit: true,
}

function node(overrides: Partial<RunGraphNode> = {}): RunGraphNode {
  return {
    nodeID: "developer",
    label: "Developer",
    agent: "developer",
    state: "completed",
    sessionIDs: ["ses_dev_1"],
    stepCount: 1,
    ...overrides,
  }
}

function graph(overrides: Partial<RunGraphOutput> = {}): RunGraphOutput {
  return {
    runID: "run_1",
    workflowID: "sample",
    revision: 2,
    status: "running",
    runSessionID: "ses_run",
    activeNode: "reviewer",
    activeSteps: [{ nodeID: "reviewer", sessionID: "ses_rev_1" }],
    blockers: [],
    currentNode: "reviewer",
    nodes: [
      node(),
      node({ nodeID: "reviewer", label: "Reviewer", agent: "reviewer", state: "active", sessionIDs: ["ses_rev_1"] }),
    ],
    edges: [],
    mermaid: 'flowchart TD\n    n0["Developer"]\n    n1["Reviewer"]\n    complete["Complete"]\n',
    mermaidNodes: [
      { nodeID: "developer", mermaidID: "n0" },
      { nodeID: "reviewer", mermaidID: "n1" },
    ],
    activeMermaidID: "n1",
    controls: {
      canPause: true,
      canResume: false,
      canRespond: false,
      canCancel: true,
      resumeRequiresConfirmation: false,
    },
    pendingPermissions: [],
    blocker: null,
    failure: null,
    ...overrides,
  }
}

function summary(overrides: Partial<RunSummary> = {}): RunSummary {
  return {
    runID: "run_1",
    workflowID: "sample",
    requestID: "request-1",
    project: { id: "prj_1", canonical: "/root", directory: "/root" },
    objective: "do it",
    status: "completed",
    revision: 1,
    currentNode: null,
    nextNode: null,
    stepCount: 1,
    maxSteps: 3,
    createdAt: 1,
    updatedAt: 1,
    runSessionID: "ses_run_1",
    blocker: null,
    failure: null,
    ...overrides,
  }
}

describe("workflow command and presentation helpers", () => {
  it("parses workflow commands like the existing surfaces", () => {
    expect(parseWorkflowCommand(undefined)).toEqual({ type: "graph" })
    expect(parseWorkflowCommand("view")).toEqual({ type: "graph" })
    expect(parseWorkflowCommand("page")).toEqual({ type: "runs" })
    expect(parseWorkflowCommand("list")).toEqual({ type: "list" })
    expect(parseWorkflowCommand("start sample do the thing")).toEqual({
      type: "run",
      workflowID: "sample",
      objective: "do the thing",
    })
    expect(parseWorkflowCommand("sample")).toEqual({ type: "run", workflowID: "sample" })
  })

  it("labels directories, objectives and steps", () => {
    expect(directoryLabel("/work/project")).toBe("project")
    expect(directoryLabel("C:\\work\\project\\")).toBe("project")
    expect(objectiveLabel("  one\n two  ")).toBe("one two")
    expect(objectiveLabel("x".repeat(100))).toHaveLength(78)
    expect(
      stepLabel({
        stepID: "step_1",
        seq: 2,
        nodeID: "reviewer",
        callPath: ["outer", "inner"],
        status: "running",
        sessionID: "ses_1",
      }),
    ).toBe("inner / reviewer · step 2 · running")
  })

  it("shows node states, details and child summaries", () => {
    expect(nodeStateView(node())).toEqual({ label: "Completed", variant: "success" })
    expect(nodeStateView(node({ state: "completed", routedBack: true }))).toEqual({
      label: "Rejected",
      variant: "danger",
    })
    expect(nodeStateView(node({ state: "active" }))).toEqual({ label: "Active", variant: "accent" })
    expect(nodeStateView(node({ state: "failed" }))).toEqual({ label: "Failed", variant: "danger" })
    expect(nodeStateView(node({ state: "paused" }))).toEqual({ label: "Paused", variant: "warning" })
    expect(nodeStateView(node({ state: "pending" }))).toEqual({ label: "Pending", variant: "neutral" })
    expect(nodeDetail(node())).toBe("agent developer · 1 step")
    expect(nodeDetail(node({ human: true, stepCount: 2 }))).toBe("agent developer · human · 2 steps")
    expect(nodeSession(node({ sessionIDs: ["a", "b"] }))).toBe("b")
    expect(activeSessionOf(graph())).toBe("ses_rev_1")
    expect(activeSessionOf(graph({ activeSteps: undefined, activeNode: "developer" }))).toBe("ses_dev_1")
  })

  it("adds Mermaid state classes without changing the backend graph", () => {
    const decorated = decorateMermaid(graph({ status: "completed" }))
    expect(decorated).toContain('n0["Developer"]')
    expect(decorated).toContain("class n0 wfCompleted;")
    expect(decorated).toContain("class n1 wfActive;")
    expect(decorated).toContain("class complete wfCompleted;")
    const rejected = decorateMermaid(
      graph({
        nodes: [
          node({ state: "completed", routedBack: true }),
          node({ nodeID: "reviewer", state: "failed", sessionIDs: [] }),
        ],
      }),
    )
    expect(rejected).toContain("class n0 wfRejected;")
    expect(rejected).toContain("class n1 wfFailed;")
    expect(decorateMermaid(graph({ nodes: [node({ state: "pending" })], status: "running" }))).not.toContain("classDef")
    const markdown = mermaidMarkdown(graph({ status: "completed" }))
    expect(markdown).toMatch(/^```mermaid\n/u)
    expect(markdown).toContain("class n0 wfCompleted;")
    expect(markdown.endsWith("\n```")).toBe(true)
  })
})

describe("harness capability presentation", () => {
  it("renders loading, ready and unavailable states", () => {
    expect(harnessLines({ status: "loading" })).toEqual(["Active harness: loading…"])
    expect(harnessLines({ status: "error" })).toEqual(["Active harness capabilities unavailable."])
    expect(harnessLines({ status: "ready", capabilities: opencode })).toEqual([
      "Active harness: opencode 2.6.6",
      "Results native_tool · Permissions native · Paths best_effort · Background blocked",
    ])
  })

  it("warns about best-effort and unobservable guarantees", () => {
    expect(harnessWarnings({ status: "ready", capabilities: opencode })).toEqual([
      "Warning: protected paths are best-effort; shell checks are heuristic.",
      "Native permissions remain the security boundary.",
    ])
    expect(
      harnessWarnings({
        status: "ready",
        capabilities: {
          ...opencode,
          security: { ...opencode.security, nativePermissions: false, protectedPaths: "none", backgroundWork: "unobservable" },
        },
      }),
    ).toEqual([
      "Warning: background work can outlive this step (unobservable).",
      "Warning: protected paths are not intercepted (none).",
    ])
  })

  it("locks foreign and unadopted legacy runs", () => {
    expect(readOnlyRun({})).toBe(false)
    expect(readOnlyRun({ readOnly: true })).toBe(true)
    expect(readOnlyRun({ harness: { id: "other" } })).toBe(true)
    expect(graphControlTitle({ harness: { id: "other" } })).toBe("Unavailable for other runs")
    expect(graphControlTitle({ readOnly: true })).toBe("Read-only run")
    expect(runPickerSuffix({ harness: { id: "other" } })).toBe(" · other")
    expect(runPickerSuffix({ readOnly: true })).toBe(" · read-only")
    expect(runPickerSuffix({})).toBe("")
  })
})

describe("RPC presentation client", () => {
  it("unwraps output envelopes and surfaces declared errors with redaction", async () => {
    const send = vi.fn(async (_rpcId: string, method: string) => {
      if (method === "getRunGraph") return { ok: true, status: 200, json: { output: graph() } }
      if (method === "listRuns") return { ok: true, status: 200, json: { data: { output: { runs: [] } } } }
      return {
        ok: false,
        status: 400,
        json: {
          _tag: "RpcError",
          type: "stale_revision",
          message: "Bearer secret-token failed",
          data: { diagnostics: [{ message: "currentRevision 2" }] },
        },
      }
    })
    const rpc = createFlowgraphRpc(send)
    await expect(rpc.getRunGraph({ runID: "run_1" }, { directory: "/root", server: "local" })).resolves.toMatchObject({
      runID: "run_1",
    })
    expect(send).toHaveBeenCalledWith("flowgraph", "getRunGraph", { runID: "run_1" }, { directory: "/root", server: "local" })
    await expect(rpc.listRuns({ limit: 5 })).resolves.toEqual({ runs: [] })

    await expect(rpc.listWorkflows()).rejects.toMatchObject({
      name: "RpcCallError",
      type: "stale_revision",
    })
    try {
      await rpc.listWorkflows()
      throw new Error("expected rpc failure")
    } catch (error) {
      expect(error).toBeInstanceOf(RpcCallError)
      expect(errorDetail(error, "fallback")).toBe("Bearer [redacted] failed: currentRevision 2")
    }
    expect(() => unwrapRpcOutput({ ok: true, status: 200, json: { output: undefined } })).toThrow(/no output/u)
  })

  it("discovers projects and worktrees while tolerating unavailable locations", async () => {
    const request = vi.fn(async (_method: string, path: string) => {
      if (path === "/api/project") {
        return { ok: true, status: 200, json: [{ id: "prj_1", canonical: "/root" }, { id: "prj_2", canonical: "/other" }] }
      }
      if (path.includes("prj_1")) {
        return { ok: true, status: 200, json: { data: [{ directory: "/root-wt" }] } }
      }
      throw new Error("unsupported")
    })
    const locations = await discoverLocations(request as never, "/current", { server: "local" })
    expect(new Set(locations)).toEqual(new Set(["/current", "/root", "/root-wt", "/other"]))
  })

  it("lists, dedupes, sorts and reports unavailable runs", async () => {
    const request = vi.fn(async (_method: string, path: string) => {
      if (path === "/api/project") {
        return {
          ok: true,
          status: 200,
          json: [
            { id: "prj_1", canonical: "/root" },
            { id: "prj_broken", canonical: "/broken" },
          ],
        }
      }
      return { ok: true, status: 200, json: [] }
    })
    const rpc = {
      listRuns: async (_input: unknown, options: { directory: string }) => {
        if (options.directory === "/broken") throw new Error("not loaded")
        return {
          runs: [
            summary({
              runID: options.directory === "/root" ? "run_root" : "run_wt",
              project: { id: "prj_1", canonical: options.directory, directory: options.directory },
              status: options.directory === "/root" ? "running" : "completed",
              updatedAt: options.directory === "/root" ? 1 : 2,
            }),
          ],
        }
      },
    } as never
    const result = await listLocatedRuns({
      request: request as never,
      rpc,
      currentDirectory: "/wt",
      server: "local",
      limit: 10,
    })
    expect(result.unavailable).toEqual(["/broken"])
    expect(result.runs.map((item) => item.run.runID)).toEqual(["run_root", "run_wt"])
    expect(result.runs.map((item) => item.directory)).toEqual(["/root", "/wt"])
    expect(runPickerTitle(2)).toBe("Open workflow run · 2 location(s) unavailable")
    expect(emptyRunPickerMessage(1)).toBe("No workflow runs visible; 1 location(s) unavailable.")
  })

  it("waits for a run session and times out cleanly", async () => {
    let calls = 0
    const rpc = {
      getRunGraph: async () => {
        calls += 1
        return { runSessionID: calls === 1 ? null : "ses_ready" }
      },
    } as never
    expect(await waitForRunSession(rpc, "/root", "run_1", { server: "local", timeoutMs: 1_000 })).toBe("ses_ready")
    const timeout = withTimeout(new Promise(() => {}), 10, "timed out")
    await expect(timeout).rejects.toThrow("timed out")
  })

  it("refreshes matching events, polls every three seconds, and tears down both", () => {
    vi.useFakeTimers()
    const listeners = new Set<(event: { data: { runID: string } }) => void>()
    const rpc = {
      events: {
        on: (_name: string, listener: (event: { data: { runID: string } }) => void) => {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
      },
    } as never
    const refresh = vi.fn()
    const stop = watchRunGraph({
      runID: "run_1",
      refresh,
      subscribe: (listener) => {
        const handler = (event: { data: { runID: string } }) => listener(event.data.runID)
        listeners.add(handler)
        return () => listeners.delete(handler)
      },
    })
    expect(refresh).not.toHaveBeenCalled()
    for (const listener of listeners) listener({ data: { runID: "another-run" } })
    expect(refresh).not.toHaveBeenCalled()
    for (const listener of listeners) listener({ data: { runID: "run_1" } })
    expect(refresh).toHaveBeenCalledTimes(1)

    vi.advanceTimersByTime(2_999)
    expect(refresh).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(1)
    expect(refresh).toHaveBeenCalledTimes(2)

    stop()
    expect(listeners.size).toBe(0)
    for (const listener of listeners) listener({ data: { runID: "run_1" } })
    vi.advanceTimersByTime(6_000)
    expect(refresh).toHaveBeenCalledTimes(2)
    void rpc
  })
})
