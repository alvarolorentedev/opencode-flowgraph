// Presentation-only types and helpers for the native OpenCode Desktop GUI part.
// The FlowGraph server plugin owns execution, storage and the RPC contract.

export type RunStatus = "running" | "pausing" | "paused" | "blocked" | "completed" | "failed" | "cancelled"

export type StepSummary = {
  stepID: string
  seq: number
  nodeID: string
  workflowID?: string
  callPath?: string[]
  status: string
  sessionID: string
  startedAt?: number
  completedAt?: number
}

export type RunGraphNode = {
  nodeID: string
  label: string
  agent?: string
  human?: true
  workflow?: string
  join?: string
  childSteps?: StepSummary[]
  state: "pending" | "active" | "completed" | "failed" | "paused"
  routedBack?: boolean
  sessionIDs: string[]
  stepCount: number
  interruption?: { cause?: string; message?: string; detectedAt?: number }
}

export type RunGraphEdge = {
  from: string
  to: string
  outcome?: string
  kind: "next" | "route" | "fork"
  terminal: boolean
}

export type Blocker = {
  type: string
  message: string
  since?: number
  nodeID?: string
  stepID?: string
  outcomes?: string[]
}

export type RunGraphOutput = {
  runID: string
  workflowID: string
  revision: number
  status: RunStatus
  runSessionID: string | null
  activeNode: string | null
  activeSteps?: Array<{ sessionID?: string; nodeID?: string }>
  blockers?: Blocker[]
  currentNode: string | null
  nodes: RunGraphNode[]
  edges: RunGraphEdge[]
  mermaid: string
  mermaidNodes: Array<{ nodeID: string; mermaidID: string }>
  activeMermaidID: string | null
  controls: {
    canPause: boolean
    canResume: boolean
    canRespond: boolean
    canCancel: boolean
    resumeRequiresConfirmation: boolean
  }
  pendingPermissions: Array<{ requestID: string; action?: string; resources?: string[]; message?: string }>
  blocker: { type: string; message: string } | null
  failure: { code: string; message: string; nodeID?: string; stepID?: string } | null
  harness?: { id: string; version?: string }
  readOnly?: true
}

export type RunSummary = {
  runID: string
  workflowID: string
  requestID?: string
  project: { id: string; canonical: string; directory: string }
  objective: string
  status: RunStatus
  revision: number
  currentNode: string | null
  nextNode?: string | null
  stepCount: number
  maxSteps: number
  createdAt: number
  updatedAt: number
  completedAt?: number
  runSessionID: string | null
  blocker: Blocker | null
  failure: RunGraphOutput["failure"]
  harness?: { id: string; version?: string }
  readOnly?: true
}

export type WorkflowSummary = {
  id: string
  name?: string
  description?: string
  valid: boolean
  errors: Array<{ message?: string }>
  warnings: string[]
  hash?: string
}

export type ListWorkflowsOutput = {
  workflows: WorkflowSummary[]
  directory: string
}

export type ListRunsOutput = { runs: RunSummary[] }

export type StartRunOutput = {
  runID: string
  status: RunStatus
  revision: number
}

export type RunControlOutput = { run: RunSummary }

export type StartRunInput = {
  workflowID: string
  objective: string
  requestID: string
  contextID?: string
  memoryContextID?: string
}

export type ControlRunInput = {
  runID: string
  requestID: string
  expectedRevision: number
}

export type ResumeRunInput = ControlRunInput & { confirmRetry?: boolean }

export type RespondRunInput = ControlRunInput & {
  gateID?: string
  nodeID?: string
  outcome: string
  summary?: string
  feedback?: string
}

export type HarnessCapabilities = {
  id: string
  displayName: string
  version?: string
  agents: { discovery: "native" | "configured" }
  sessions: { runScope: boolean; adoptLegacyRuns: boolean; reuse?: boolean }
  results: { mechanism: "native_tool" | "structured_output" | "mcp_tool" | "none"; corrections: boolean }
  permissions: {
    survivesRestart: boolean
    approval: "native" | "host" | "none"
  }
  security: {
    nativePermissions: boolean
    protectedPaths: "tool_hook" | "approval_hook" | "best_effort" | "none"
    backgroundWork: "blocked" | "unobservable"
  }
  usage: { tokens: boolean; cost: boolean }
  audit: boolean
}

export type HarnessCapabilityState =
  | { status: "loading" }
  | { status: "ready"; capabilities: HarnessCapabilities }
  | { status: "error" }

export type SupervisionAttention = {
  kind: "human_input" | "failure" | "recovery" | "permission"
  key: string
  message: string
  since: number
  nodeID?: string
  stepID?: string
  sessionID?: string
  notifiable: boolean
}

export type SupervisionActiveStep = {
  nodeID: string
  label: string
  agentID: string
  sessionID: string
  attempt: number
  startedAt: number
}

export type SupervisionExecution = {
  runID: string
  workflowID: string
  objective: string
  project: { id: string; canonical: string; directory: string }
  status: RunStatus
  revision: number
  currentNode: string | null
  activeSteps: SupervisionActiveStep[]
  completedSteps: number
  attention: SupervisionAttention[]
  runSessionID: string | null
  startedAt: number
  createdAt: number
  updatedAt: number
  completedAt?: number
  elapsedMs: number
  failureMessage?: string
  blockerMessage?: string
}

export type SupervisionOutput = {
  generatedAt: number
  project: { id: string; canonical: string; directory: string }
  executions: SupervisionExecution[]
}

export type LocatedRun = {
  run: RunSummary
  directory: string
}

export type RpcResponse<T = unknown> = {
  ok: boolean
  status: number
  json?: unknown
  text?: string
  error?: string
}

export type RpcOptions = {
  server?: string
  directory?: string
  headers?: Record<string, string>
  timeout?: number
}

export type RpcSend = (
  rpcId: string,
  method: string,
  input?: unknown,
  options?: RpcOptions,
) => Promise<RpcResponse>

export type HttpMethod = "GET" | "HEAD" | "POST" | "PUT" | "PATCH" | "DELETE"

export type HttpSend = (
  method: HttpMethod,
  path: string,
  body?: unknown,
  options?: RpcOptions,
) => Promise<RpcResponse>

export type FlowgraphRpcClient = ReturnType<typeof createFlowgraphRpc>

export class RpcCallError extends Error {
  type?: string
  data?: unknown

  constructor(message: string, extra: { type?: string; data?: unknown } = {}) {
    super(message)
    this.name = "RpcCallError"
    this.type = extra.type
    this.data = extra.data
  }
}

export class TimeoutError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "TimeoutError"
  }
}

const REDACT_PATTERNS: Array<[RegExp, string]> = [
  [/\b(Bearer)\s+[A-Za-z0-9._~+/=-]+/giu, "$1 [redacted]"],
  [/\b(?:sk|rk|pk)-[A-Za-z0-9_-]{8,}/gu, "[redacted]"],
  [/\bgh[pousr]_[A-Za-z0-9]{8,}/gu, "[redacted]"],
  [/\b(Api[-_]?Key|Token|Secret|Password)\s*[:=]\s*[^\s,;]+/giu, "$1=[redacted]"],
  [/([?&](?:token|key|secret|password)=)[^&\s]+/giu, "$1[redacted]"],
  [/https?:\/\/[^\s/@]+:[^\s/@]+@/gu, "https://[redacted]@"],
]

export function redactText(value: string): string {
  let result = value
  for (const [pattern, replacement] of REDACT_PATTERNS) result = result.replace(pattern, replacement)
  return result.slice(0, 1_000)
}

export function errorMessage(error: unknown, fallback = "unknown error"): string {
  if (error instanceof Error) return redactText(error.message || fallback)
  if (typeof error === "string") return redactText(error)
  if (error !== null && typeof error === "object") {
    const message = (error as { message?: unknown }).message
    if (typeof message === "string" && message.length > 0) return redactText(message)
  }
  return fallback
}

export function errorDetail(error: unknown, fallback = "unknown error"): string {
  const message = errorMessage(error, fallback)
  if (error === null || typeof error !== "object") return message
  const data = (error as { data?: unknown }).data
  if (data === null || typeof data !== "object") return message
  const diagnostics = (data as { diagnostics?: unknown }).diagnostics
  if (!Array.isArray(diagnostics) || diagnostics.length === 0) return message
  const first = diagnostics[0]
  if (first === null || typeof first !== "object") return message
  const detail = (first as { message?: unknown }).message
  return typeof detail === "string" && detail.length > 0 ? redactText(`${message}: ${detail}`) : message
}

export function errorType(error: unknown): string | undefined {
  if (!error || typeof error !== "object") return undefined
  const record = error as Record<string, unknown>
  const tag = record._tag ?? record.type ?? record.name
  return typeof tag === "string" ? tag.slice(0, 120) : undefined
}

export function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new TimeoutError(message)), ms)
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error) => {
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}

export function requestID(prefix = "gui"): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function rpcError(response: RpcResponse): RpcCallError {
  const body = isRecord(response.json) ? response.json : undefined
  const data = body && isRecord(body.data) ? body.data : undefined
  const rawMessage =
    (typeof body?.message === "string" && body.message) ||
    (typeof data?.message === "string" && data.message) ||
    (typeof body?.error === "string" && body.error) ||
    (typeof response.error === "string" && response.error) ||
    (typeof response.text === "string" && response.text) ||
    `Request failed (HTTP ${response.status})`
  const type =
    (typeof body?.type === "string" && body.type) ||
    (typeof body?._tag === "string" && body._tag) ||
    undefined
  const errorData = body?.data ?? (body && "diagnostics" in body ? body : undefined)
  return new RpcCallError(redactText(String(rawMessage)), { type, data: errorData })
}

export function unwrapRpcOutput<T>(response: RpcResponse): T {
  if (!response.ok) throw rpcError(response)
  const body = response.json
  if (isRecord(body)) {
    if (Object.prototype.hasOwnProperty.call(body, "output")) {
      if (body.output === undefined) throw new RpcCallError("Workflow RPC returned no output")
      return body.output as T
    }
    const data = body.data
    if (isRecord(data) && Object.prototype.hasOwnProperty.call(data, "output")) {
      if (data.output === undefined) throw new RpcCallError("Workflow RPC returned no output")
      return data.output as T
    }
  }
  if (body === undefined || body === null) throw new RpcCallError("Workflow RPC returned no output")
  return body as T
}

export function createFlowgraphRpc(send: RpcSend) {
  const call = <T>(method: string, input?: unknown, options?: RpcOptions) =>
    send("flowgraph", method, input, options).then((response) => unwrapRpcOutput<T>(response))

  return {
    harnessCapabilities: (options?: RpcOptions) =>
      call<HarnessCapabilities>("harnessCapabilities", undefined, options),
    supervision: (options?: RpcOptions) =>
      call<SupervisionOutput>("supervision", undefined, options),
    listWorkflows: (options?: RpcOptions) => call<ListWorkflowsOutput>("listWorkflows", undefined, options),
    startRun: (input: StartRunInput, options?: RpcOptions) =>
      call<StartRunOutput>("startRun", input, options),
    listRuns: (input: { status?: RunStatus; limit?: number }, options?: RpcOptions) =>
      call<ListRunsOutput>("listRuns", input, options),
    getRunGraph: (input: { runID: string }, options?: RpcOptions) =>
      call<RunGraphOutput>("getRunGraph", input, options),
    pauseRun: (input: ControlRunInput, options?: RpcOptions) =>
      call<RunControlOutput>("pauseRun", input, options),
    resumeRun: (input: ResumeRunInput, options?: RpcOptions) =>
      call<RunControlOutput>("resumeRun", input, options),
    respondRun: (input: RespondRunInput, options?: RpcOptions) =>
      call<RunControlOutput>("respondRun", input, options),
    cancelRun: (input: ControlRunInput, options?: RpcOptions) =>
      call<RunControlOutput>("cancelRun", input, options),
  }
}

/** Reads a raw API response body, accepting either a bare payload or `{ data: payload }`. */
export function jsonData(response: RpcResponse): unknown {
  const body = response.json
  if (isRecord(body) && Object.prototype.hasOwnProperty.call(body, "data")) return body.data
  return body
}

function listFromResponse(response: RpcResponse): unknown[] {
  const data = jsonData(response)
  if (Array.isArray(data)) return data
  if (isRecord(data) && Array.isArray(data.items)) return data.items
  return []
}

export function directoryLabel(directory: string): string {
  return directory.split(/[\\/]/u).filter(Boolean).at(-1) ?? directory
}

export function objectiveLabel(objective: string): string {
  const line = objective.replace(/\s+/gu, " ").trim()
  return line.length > 80 ? `${line.slice(0, 77)}…` : line
}

export function nodeSession(node: RunGraphNode): string | undefined {
  return node.sessionIDs.at(-1)
}

export function nodeSessionInGraph(graph: RunGraphOutput, nodeID: string): string | undefined {
  const node = graph.nodes.find((candidate) => candidate.nodeID === nodeID)
  return node ? nodeSession(node) : undefined
}

export function activeSessionOf(graph: RunGraphOutput): string | undefined {
  return graph.activeSteps?.[0]?.sessionID ?? (graph.activeNode ? nodeSessionInGraph(graph, graph.activeNode) : undefined)
}

export function nodeStateView(node: RunGraphNode): {
  label: string
  variant: "neutral" | "accent" | "warning" | "danger" | "success"
} {
  if (node.state === "active") return { label: "Active", variant: "accent" }
  if (node.state === "completed") {
    return node.routedBack === true
      ? { label: "Rejected", variant: "danger" }
      : { label: "Completed", variant: "success" }
  }
  if (node.state === "failed") return { label: "Failed", variant: "danger" }
  if (node.state === "paused") return { label: "Paused", variant: "warning" }
  return { label: "Pending", variant: "neutral" }
}

export function nodeDetail(node: RunGraphNode): string {
  const parts: string[] = []
  if (node.agent) parts.push(`agent ${node.agent}`)
  if (node.human === true) parts.push("human")
  if (node.workflow) parts.push(`workflow ${node.workflow}`)
  if (node.join) parts.push(`join ${node.join}`)
  parts.push(`${node.stepCount} step${node.stepCount === 1 ? "" : "s"}`)
  if (node.interruption?.message) parts.push(node.interruption.message)
  return parts.join(" · ")
}

export function stepLabel(step: StepSummary): string {
  return `${step.callPath?.slice(1).concat(step.nodeID).join(" / ") ?? step.nodeID} · step ${step.seq} · ${step.status}`
}

export function childStepSummary(node: RunGraphNode): string {
  const completed = node.childSteps?.filter((step) => step.status === "completed").length ?? 0
  return `${node.label} · ${completed}/${node.stepCount} child steps completed`
}

/** Adds theme-safe state classes to the backend Mermaid source without touching the engine. */
export function decorateMermaid(graph: RunGraphOutput): string {
  const assignments = new Map<string, string>()
  for (const node of graph.nodes) {
    const mapped = graph.mermaidNodes.find((item) => item.nodeID === node.nodeID)?.mermaidID
    if (!mapped) continue
    let className: string | undefined
    if (node.state === "active") className = "wfActive"
    else if (node.state === "completed") className = node.routedBack === true ? "wfRejected" : "wfCompleted"
    else if (node.state === "failed") className = "wfFailed"
    else if (node.state === "paused") className = "wfPaused"
    if (className) assignments.set(mapped, className)
  }
  if (graph.status === "completed") assignments.set("complete", "wfCompleted")
  if (assignments.size === 0) return graph.mermaid

  const lines = [
    graph.mermaid.trimEnd(),
    "",
    "    classDef wfActive fill:#f4c95d,stroke:#8a5a00,stroke-width:2px,color:#1a202c;",
    "    classDef wfCompleted fill:#2f855a,stroke:#68d391,color:#f7fafc;",
    "    classDef wfRejected fill:#9b2c2c,stroke:#fc8181,color:#f7fafc;",
    "    classDef wfFailed fill:#9b2c2c,stroke:#fc8181,color:#f7fafc;",
    "    classDef wfPaused fill:#553c9a,stroke:#b794f4,color:#faf5ff;",
  ]
  for (const [id, className] of assignments) lines.push(`    class ${id} ${className};`)
  return `${lines.join("\n")}\n`
}

export function mermaidMarkdown(graph: RunGraphOutput): string {
  return ["```mermaid", decorateMermaid(graph).trimEnd(), "```"].join("\n")
}

export function parseWorkflowCommand(input?: string):
  | { type: "graph" }
  | { type: "runs" }
  | { type: "list" }
  | { type: "run"; workflowID?: string; objective?: string } {
  const text = (input ?? "").trim()
  if (text.length === 0) return { type: "graph" }

  const [head, ...rest] = text.split(/\s+/u)
  const keyword = head!.toLowerCase()

  if (new Set(["graph", "visual", "visuals", "view"]).has(keyword)) return { type: "graph" }
  if (new Set(["runs", "all", "page"]).has(keyword)) return { type: "runs" }
  if (keyword === "list") return { type: "list" }
  if (new Set(["run", "start"]).has(keyword)) {
    const workflowID = rest.shift()
    const objective = rest.join(" ").trim()
    return {
      type: "run",
      ...(workflowID === undefined ? {} : { workflowID }),
      ...(objective.length === 0 ? {} : { objective }),
    }
  }

  const objective = rest.join(" ").trim()
  return {
    type: "run",
    workflowID: head,
    ...(objective.length === 0 ? {} : { objective }),
  }
}

export function harnessId(id: string): string {
  return id.length > 16 ? `${id.slice(0, 16)}…` : id
}

export function harnessLines(state: HarnessCapabilityState): string[] {
  if (state.status === "loading") return ["Active harness: loading…"]
  if (state.status === "error") return ["Active harness capabilities unavailable."]
  const { capabilities: value } = state
  return [
    `Active harness: ${harnessId(value.id)}${value.version === undefined ? "" : ` ${value.version}`}`,
    `Results ${value.results.mechanism} · Permissions ${value.permissions.approval} · ` +
      `Paths ${value.security.protectedPaths} · Background ${value.security.backgroundWork}`,
  ]
}

export function harnessWarnings(state: HarnessCapabilityState): string[] {
  if (state.status !== "ready") return []
  const { security } = state.capabilities
  return [
    ...(security.backgroundWork === "unobservable"
      ? ["Warning: background work can outlive this step (unobservable)."]
      : []),
    ...(security.protectedPaths === "none"
      ? ["Warning: protected paths are not intercepted (none)."]
      : []),
    ...(security.protectedPaths === "best_effort"
      ? [
          "Warning: protected paths are best-effort; shell checks are heuristic.",
          security.nativePermissions
            ? "Native permissions remain the security boundary."
            : "No native permission boundary is available.",
        ]
      : []),
  ]
}

export function graphControlTitle(value: { harness?: { id: string }; readOnly?: true }): string | undefined {
  if (value.harness !== undefined) return foreignControlTitle(value.harness.id)
  return value.readOnly === true ? legacyReadOnlyTitle : undefined
}

export function readOnlyRun(run: { harness?: { id: string }; readOnly?: true }): boolean {
  return run.harness !== undefined || run.readOnly === true
}

export const readOnlyNoHostToast =
  "Open a session first: the read-only graph opens in that session's Workflow panel."

export function foreignRunSuffix(harness: { id: string } | undefined): string {
  return harness === undefined ? "" : ` · [${harnessId(harness.id)}]`
}

export function runSuffix(run: { harness?: { id: string }; readOnly?: true }): string {
  if (run.harness !== undefined) return foreignRunSuffix(run.harness)
  return run.readOnly ? " · [read-only]" : ""
}

export function runPickerSuffix(run: { harness?: { id: string }; readOnly?: true }): string {
  if (run.harness !== undefined) return foreignPickerSuffix(run.harness)
  return run.readOnly ? " · read-only" : ""
}

export const legacyReadOnlyPanelLine = "Read-only in this client · harness identity unavailable"
export const legacyReadOnlyToast = "This run is read-only in this client because its harness identity is unavailable."
export const legacyReadOnlyTitle = "Read-only run"

export function foreignPickerSuffix(harness: { id: string } | undefined): string {
  return harness === undefined ? "" : ` · ${harnessId(harness.id)}`
}

export function foreignPanelLine(id: string): string {
  return `Harness ${harnessId(id)} · read-only in this client`
}

export function foreignControlToast(id: string): string {
  return (
    `This run belongs to the ${harnessId(id)} harness. ` +
    "Pause, resume, respond, and cancel are unavailable in this client."
  )
}

export function foreignSessionToast(id: string): string {
  return `Sessions for the ${harnessId(id)} harness open in its own client.`
}

export function foreignGuiLine(id: string): string {
  return (
    `Read-only: this run belongs to the ${harnessId(id)} harness. ` +
    "Native sessions and controls are unavailable in this client."
  )
}

export function foreignControlTitle(id: string): string {
  return `Unavailable for ${harnessId(id)} runs`
}

export function compareLocatedRuns(a: LocatedRun, b: LocatedRun): number {
  const rank: Record<string, number> = { running: 0, pausing: 0, blocked: 1, paused: 2 }
  const statusRank = (status: string) => rank[status] ?? 3
  return (
    statusRank(a.run.status) - statusRank(b.run.status) ||
    b.run.updatedAt - a.run.updatedAt ||
    b.run.runID.localeCompare(a.run.runID)
  )
}

export async function discoverLocations(
  request: HttpSend,
  currentDirectory?: string,
  options?: RpcOptions,
): Promise<string[]> {
  const locations = new Set<string>()
  if (currentDirectory) locations.add(currentDirectory)

  let projects: Array<Record<string, unknown>>
  try {
    const response = await request("GET", "/api/project", null, options)
    if (!response.ok) return [...locations]
    projects = listFromResponse(response).filter(isRecord)
  } catch {
    return [...locations]
  }

  await Promise.all(
    projects.map(async (project) => {
      if (typeof project.canonical === "string" && project.canonical.length > 0) locations.add(project.canonical)
      if (typeof project.id !== "string" || project.id.length === 0) return
      try {
        const response = await request(
          "GET",
          `/api/worktree?projectID=${encodeURIComponent(project.id)}`,
          null,
          options,
        )
        if (!response.ok) return
        for (const item of listFromResponse(response)) {
          if (isRecord(item) && typeof item.directory === "string" && item.directory.length > 0) {
            locations.add(item.directory)
          }
        }
      } catch {
        // A project without worktree support still has its canonical root.
      }
    }),
  )

  return [...locations]
}

export async function listLocatedRuns(input: {
  request: HttpSend
  rpc: FlowgraphRpcClient
  currentDirectory?: string
  server?: string
  limit?: number
}): Promise<{ runs: LocatedRun[]; locations: string[]; unavailable: string[] }> {
  const requestOptions: RpcOptions = input.server ? { server: input.server } : {}
  const locations = await discoverLocations(input.request, input.currentDirectory, requestOptions)
  const unavailable: string[] = []

  const results = await Promise.all(
    locations.map(async (directory) => {
      try {
        const result = await input.rpc.listRuns(
          { limit: input.limit ?? 50 },
          { directory, ...(input.server ? { server: input.server } : {}) },
        )
        return result.runs
      } catch {
        unavailable.push(directory)
        return []
      }
    }),
  )

  const seen = new Set<string>()
  const runs: LocatedRun[] = []
  for (const run of results.flat()) {
    const key = `${run.project.id}\u0000${run.runID}`
    if (seen.has(key)) continue
    seen.add(key)
    runs.push({ run, directory: run.project.directory })
  }
  runs.sort(compareLocatedRuns)
  return { runs, locations, unavailable }
}

export function runPickerTitle(unavailable: number): string {
  return unavailable > 0 ? `Open workflow run · ${unavailable} location(s) unavailable` : "Open workflow run"
}

export function emptyRunPickerMessage(unavailable: number): string {
  return unavailable > 0
    ? `No workflow runs visible; ${unavailable} location(s) unavailable.`
    : "No workflow runs visible for this server."
}

export async function waitForRunSession(
  rpc: FlowgraphRpcClient,
  directory: string,
  runID: string,
  options: { server?: string; timeoutMs?: number } = {},
): Promise<string | undefined> {
  const deadline = Date.now() + (options.timeoutMs ?? 5_000)
  while (Date.now() < deadline) {
    const graph = await withTimeout(
      rpc.getRunGraph({ runID }, { directory, ...(options.server ? { server: options.server } : {}) }),
      2_000,
      "workflow run session lookup timed out",
    ).catch(() => undefined)
    if (graph?.runSessionID) return graph.runSessionID
    await new Promise<void>((resolve) => setTimeout(() => resolve(), 250))
  }
  return undefined
}

export function watchRunGraph(input: {
  runID: string
  refresh: () => void
  subscribe?: (listener: (runID: string | undefined) => void) => () => void
  intervalMs?: number
}): () => void {
  const unsubscribe = input.subscribe?.((runID) => {
    if (runID === input.runID) input.refresh()
  })
  const timer = setInterval(input.refresh, input.intervalMs ?? 3_000)
  return () => {
    unsubscribe?.()
    clearInterval(timer)
  }
}
