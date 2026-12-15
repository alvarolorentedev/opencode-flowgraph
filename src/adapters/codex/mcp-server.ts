#!/usr/bin/env node
import { randomUUID } from "node:crypto"
import { homedir } from "node:os"
import { constants as fsConstants, promises as fs } from "node:fs"
import path from "node:path"
import { z } from "zod"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js"
import { ErrorCode, McpError, type CallToolResult, type ElicitRequestFormParams, type ServerCapabilities } from "@modelcontextprotocol/sdk/types.js"
import { registerAppResource } from "@modelcontextprotocol/ext-apps/server"
import { FileSystemStoragePort } from "../../storage/index.js"
import { createFlowgraphRuntime, type FlowgraphRuntime } from "../../runtime/create.js"
import { sha256 } from "../../util/hash.js"
import { PLUGIN_VERSION } from "../../version.js"
import { CODEX_MCP_CAPABILITIES, projectContextFromToolParams } from "./mcp-context.js"
import { CodexHarness } from "./harness.js"
import {
  GRAPH_RESOURCE_MIME,
  GRAPH_RESOURCE_URI,
  GRAPH_TOOL_NAME,
  GRAPH_VIEW_HTML,
  graphResultMeta,
  graphSnapshot,
  graphToolMeta,
  hostSurfaces,
  latestRunID,
} from "./graph-view.js"

type Message = Record<string, any>
type ExecutionContext = { project: string; projectID: string; codex: string; codexHome: string }
const runtimes = new Map<string, Promise<FlowgraphRuntime>>()
let shuttingDown: Promise<void> | undefined

function text(value: unknown, isError = false): CallToolResult { return { content: [{ type: "text", text: JSON.stringify(value, null, 2) }], ...(isError ? { isError: true } : {}) } }
function toolResult(value: unknown, structuredContent?: unknown, meta?: Message): CallToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(value, null, 2) }],
    ...(structuredContent === undefined ? {} : { structuredContent: structuredContent as Record<string, unknown> }),
    ...(meta === undefined ? {} : { _meta: meta }),
  }
}

async function executionContext(params: unknown): Promise<ExecutionContext> {
  const { projectPath, codexExecutable } = projectContextFromToolParams(params)
  const codex = codexExecutable
  if (typeof codex !== "string" || !path.isAbsolute(codex)) {
    throw new Error("FlowGraph needs Codex 0.172.0 or later to provide its verified local runtime. Update Codex and reopen this project.")
  }
  const [project, codexRealPath] = await Promise.all([fs.realpath(projectPath), fs.realpath(codex)])
  await fs.access(codexRealPath, fsConstants.X_OK)
  const projectID = `codex_${sha256(project).slice(0, 32)}`
  const configuredHome = path.resolve(process.env.CODEX_HOME ?? path.join(homedir(), ".codex"))
  let codexHome: string
  try { codexHome = await fs.realpath(configuredHome) }
  catch { throw new Error("FlowGraph cannot locate Codex's signed-in data folder. Start Codex Desktop once, sign in, and reopen the project.") }
  await ensurePrivateDirectory(path.join(codexHome, "flowgraph"))
  return { project, projectID, codex: codexRealPath, codexHome }
}

async function ensurePrivateDirectory(directory: string): Promise<void> {
  await fs.mkdir(directory, { recursive: true, mode: 0o700 })
  const info = await fs.lstat(directory)
  if (info.isSymbolicLink() || !info.isDirectory()) throw new Error("FlowGraph storage must be a real directory inside Codex's data folder.")
  if (await fs.realpath(directory) !== directory) throw new Error("FlowGraph storage cannot follow a link outside Codex's data folder.")
  await fs.chmod(directory, 0o700)
}

async function createRuntime(context: ExecutionContext): Promise<FlowgraphRuntime> {
  const projectKey = context.projectID.slice("codex_".length)
  const stateRoot = path.join(context.codexHome, "flowgraph", "state", projectKey)
  const sessionDirectory = path.join(context.codexHome, "flowgraph", "sessions", projectKey)
  const pluginID = process.env.FLOWGRAPH_PLUGIN_ID ?? "flowgraph@flowgraph-alpha"
  let harness: CodexHarness | undefined
  const runtime = await createFlowgraphRuntime({
    project: { id: context.projectID, canonical: context.project, directory: context.project },
    storage: new FileSystemStoragePort({ directory: stateRoot }),
    harness: async (adapterContext) => {
      harness = new CodexHarness({
        project: context.project,
        agentDirectory: path.join(context.project, ".codex", "agents"),
        sessionDirectory,
        protectedStateDirectory: path.join(context.codexHome, "flowgraph"),
        codexHome: context.codexHome,
        codex: context.codex,
        pluginID,
        intake: adapterContext.intake,
        invocations: adapterContext.invocations,
      })
      await harness.start()
      return harness
    },
  })
  try {
    await runtime.start()
    return runtime
  } catch (error) {
    await Promise.allSettled([runtime.shutdown(), harness?.close()])
    throw error
  }
}

async function runtimeFor(params: unknown): Promise<FlowgraphRuntime> {
  const context = await executionContext(params)
  let pending = runtimes.get(context.projectID)
  if (!pending) {
    pending = createRuntime(context)
    runtimes.set(context.projectID, pending)
    pending.catch(() => runtimes.delete(context.projectID))
  }
  return pending
}

async function ensureStarterDirectories(project: string, workflowRoot: string): Promise<void> {
  const workflowDirectory = path.relative(project, workflowRoot)
  if (!workflowDirectory || workflowDirectory.startsWith("..") || path.isAbsolute(workflowDirectory)) {
    throw new Error("FlowGraph will not initialize a workflow directory outside this project.")
  }
  const workflowDirectories: string[] = []
  let current = ""
  for (const component of workflowDirectory.split(path.sep)) {
    current = path.join(current, component)
    workflowDirectories.push(current)
  }
  for (const relative of [".codex", ".codex/agents", ...workflowDirectories]) {
    const directory = path.join(project, relative)
    try {
      const info = await fs.lstat(directory)
      if (info.isSymbolicLink() || !info.isDirectory()) throw new Error(`FlowGraph will not initialize through a non-directory project path: ${relative}`)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
      await fs.mkdir(directory, { mode: 0o755 })
    }
    const realDirectory = await fs.realpath(directory)
    const relativeRealPath = path.relative(project, realDirectory)
    if (relativeRealPath.startsWith("..") || path.isAbsolute(relativeRealPath)) throw new Error(`FlowGraph will not write outside this project: ${relative}`)
  }
}

async function createIfMissing(project: string, relative: string, contents: string): Promise<"created" | "existing"> {
  const file = path.join(project, relative)
  try {
    const handle = await fs.open(file, "wx", 0o644)
    try { await handle.writeFile(contents, "utf8") } finally { await handle.close() }
    return "created"
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
    const info = await fs.lstat(file)
    if (info.isSymbolicLink() || !info.isFile()) throw new Error(`FlowGraph will not replace a non-file project entry: ${relative}`)
    return "existing"
  }
}

const starterFiles = [
  { path: ".codex/agents/developer.toml", contents: `name = "developer"\ndescription = "Implements the requested workflow objective in the project."\nmodel_reasoning_effort = "medium"\ndeveloper_instructions = "Implement the requested change in the current project. Follow repository instructions, work incrementally, and run relevant checks. Report concrete results using the FlowGraph output schema. Do not select workflow transitions."\n` },
  { path: ".codex/agents/reviewer.toml", contents: `name = "reviewer"\ndescription = "Reviews the implementation against the workflow objective."\nmodel_reasoning_effort = "medium"\ndeveloper_instructions = "Inspect the current project changes and verify them against the objective. Return changes_requested with specific findings if work remains. Return approved only when acceptance criteria are met. Never modify files or choose workflow transitions."\n` },
]
const starterWorkflow = [
  "version: 1",
  "name: development",
  "description: Developer and reviewer loop for a project objective",
  "",
  "entry: developer",
  "",
  "limits:",
  "  max_steps: 8",
  "  timeout_seconds: 1800",
  "  node_timeout_seconds: 600",
  "  max_result_retries: 2",
  "  max_recovery_attempts: 3",
  "  max_repeat_transitions: 4",
  "",
  "nodes:",
  "  developer:",
  "    agent: developer",
  "    next: reviewer",
  "",
  "  reviewer:",
  "    agent: reviewer",
  "    routes:",
  "      approved: complete",
  "      changes_requested: developer",
  "      blocked: fail",
  "",
].join("\n")

async function setup(runtime: FlowgraphRuntime): Promise<Message> {
  const project = runtime.project.directory
  await ensureStarterDirectories(project, runtime.workflowRoot)
  const created: string[] = []
  const alreadyPresent: string[] = []
  for (const file of starterFiles) {
    const result = await createIfMissing(project, file.path, file.contents)
    ;(result === "created" ? created : alreadyPresent).push(file.path)
  }
  const workflowRelative = path.join(path.relative(project, runtime.workflowRoot), "development.yaml")
  const workflowPath = path.join(project, workflowRelative)
  let existingWorkflow: string | undefined
  try {
    const info = await fs.lstat(workflowPath)
    if (info.isSymbolicLink() || !info.isFile()) throw new Error(`FlowGraph will not replace a non-file project entry: ${workflowRelative}`)
    existingWorkflow = await fs.readFile(workflowPath, "utf8")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
  }
  const validation = await runtime.service.validateWorkflowSource(existingWorkflow ?? starterWorkflow, "development")
  if (!validation.valid) throw new Error(`The starter workflow is not ready because its Codex profiles or project configuration are invalid: ${validation.errors.map((error) => `${error.path}: ${error.message}`).join("; ")}`)
  const workflow = await createIfMissing(project, workflowRelative, starterWorkflow)
  if (workflow === "existing" && existingWorkflow === undefined) {
    const racedWorkflow = await fs.readFile(workflowPath, "utf8")
    const racedValidation = await runtime.service.validateWorkflowSource(racedWorkflow, "development")
    if (!racedValidation.valid) throw new Error(`A development workflow appeared during setup but is not ready: ${racedValidation.errors.map((error) => `${error.path}: ${error.message}`).join("; ")}`)
  }
  ;(workflow === "created" ? created : alreadyPresent).push(workflowRelative)
  return {
    workflowID: "development",
    created,
    alreadyPresent,
    ...(runtime.repo.warning === undefined ? {} : { warning: runtime.repo.warning }),
    next: "Ask FlowGraph to run development with your objective.",
  }
}

async function elicit(message: string, outcomes: string[]): Promise<string> {
  if (!server.server.getClientCapabilities()?.elicitation) throw new Error("Codex cannot collect a verified choice here. The run remains blocked until you answer in a supported Codex prompt.")
  let response
  try {
    response = await server.server.elicitInput({
      mode: "form",
      message,
      requestedSchema: {
        type: "object", properties: { outcome: { type: "string", title: "Choose an outcome", enum: outcomes } },
        required: ["outcome"], additionalProperties: false,
      } as unknown as ElicitRequestFormParams["requestedSchema"],
    }, { timeout: 120_000 })
  } catch (error) {
    if (error instanceof McpError && error.code === ErrorCode.RequestTimeout) throw new Error("user interaction timed out waiting for elicitation/create")
    throw error
  }
  const action = response.action
  const outcome = response.content?.outcome
  if (action !== "accept" || typeof outcome !== "string" || !outcomes.includes(outcome)) throw new Error("No verified choice was received. The run remains blocked.")
  return outcome
}

async function callTool(name: string, args: Message, runtime: FlowgraphRuntime): Promise<CallToolResult> {
  const api = runtime.service
  const surfaces = hostSurfaces(server.server.getClientCapabilities())
  switch (name) {
    case "flowgraph_list": {
      const [workflows, agents] = await Promise.all([api.listWorkflows(), runtime.harness.listAgents()])
      return text({
        ...workflows,
        agents,
        ...(runtime.repo.warning === undefined ? {} : { warning: runtime.repo.warning }),
        ...(workflows.workflows.length === 0 || agents.length === 0 ? { setupAvailable: true, guidance: "Ask FlowGraph to set up a starter developer and reviewer workflow for this project." } : {}),
      })
    }
    case "flowgraph_setup": return text(await setup(runtime))
    case "flowgraph_run": {
      const contextID = typeof args.contextID === "string" && args.contextID.length > 0 ? args.contextID : undefined
      const memoryContextID = typeof args.memoryContextID === "string" ? args.memoryContextID : undefined
      return text(await api.startRun(
        String(args.workflowID),
        String(args.objective),
        String(args.requestID),
        {
          ...(contextID === undefined ? {} : { contextID }),
          ...(memoryContextID === undefined ? {} : { memoryContextID }),
        },
      ))
    }
    case "flowgraph_status": {
      const detail = await api.getRun(String(args.runID))
      const graph = graphSnapshot(await api.getRunGraph(String(args.runID)))
      return toolResult({
        run: detail.run,
        currentSteps: detail.currentSteps ?? [],
        blockers: detail.blockers ?? [],
        pendingPermissions: detail.pendingPermissions,
        resumable: detail.resumable,
        diagram: graph.diagramText,
      }, graph)
    }
    case GRAPH_TOOL_NAME: {
      const requested = typeof args.runID === "string" && args.runID ? args.runID : undefined
      const runID = requested ?? await latestRunID(api)
      if (runID === undefined) {
        const empty = { empty: true, message: "No FlowGraph run is available. Start one with flowgraph_run." }
        return toolResult(empty, empty, graphResultMeta(surfaces))
      }
      const graph = graphSnapshot(await api.getRunGraph(runID))
      return toolResult({
        runID: graph.runID,
        workflowID: graph.workflowID,
        revision: graph.revision,
        status: graph.status,
        activeNode: graph.activeNode,
        blockers: graph.blockers,
        pendingPermissions: graph.pendingPermissions,
        failure: graph.failure,
        diagram: graph.diagramText,
      }, graph, graphResultMeta(surfaces))
    }
    case "flowgraph_pause": return text(await api.pauseRun(String(args.runID), randomUUID(), Number(args.expectedRevision)))
    case "flowgraph_resume": {
      const graph = await api.getRunGraph(String(args.runID))
      const confirmRetry = graph.controls.resumeRequiresConfirmation &&
        await elicit("The workflow checkpoint may repeat native work. Retry only after the previous task is confirmed stopped?", ["retry_confirmed", "keep_blocked"]) === "retry_confirmed"
      if (graph.controls.resumeRequiresConfirmation && !confirmRetry) throw new Error("The run remains blocked because retry was not confirmed.")
      return text(await api.resumeRun(String(args.runID), randomUUID(), Number(args.expectedRevision), confirmRetry))
    }
    case "flowgraph_cancel": return text(await api.cancelRun(String(args.runID), randomUUID(), Number(args.expectedRevision)))
    case "flowgraph_respond": {
      const detail = await api.getRun(String(args.runID))
      const blocker = detail.blockers?.find((item) => item.type === "human_input")
      const nodeID = blocker?.nodeID
      const outcomes = blocker?.outcomes ?? []
      if (!blocker || !nodeID || outcomes.length === 0) throw new Error("This run has no human decision awaiting a response.")
      const choice = await elicit(`Workflow decision for ${nodeID}. ${blocker.message}`, outcomes)
      return text(await api.respondRun(String(args.runID), randomUUID(), detail.run.revision, { nodeID, gateID: blocker.review?.gateID, outcome: choice }))
    }
    default: throw new Error(`Unknown FlowGraph tool ${name}`)
  }
}

function toolHandler(name: string) {
  return async (args: Message, extra: { _meta?: unknown }): Promise<CallToolResult> => {
    try {
      return await callTool(name, args ?? {}, await runtimeFor(extra))
    } catch (error) {
      return text({ error: error instanceof Error ? error.message : String(error) }, true)
    }
  }
}

const server = new McpServer(
  { name: "flowgraph", version: PLUGIN_VERSION },
  { capabilities: CODEX_MCP_CAPABILITIES as ServerCapabilities },
)

const controlSchema = { runID: z.string(), expectedRevision: z.number().int().min(0) }

server.registerTool("flowgraph_list", {
  description: "Discover project workflows and Codex agent profiles.",
  inputSchema: {},
}, toolHandler("flowgraph_list"))
server.registerTool("flowgraph_setup", {
  description: "Create the FlowGraph starter workflow and missing developer and reviewer profiles without replacing existing files.",
  inputSchema: {},
}, toolHandler("flowgraph_setup"))
server.registerTool("flowgraph_run", {
  description: "Start a project workflow and return its run ID.",
  inputSchema: {
    workflowID: z.string().describe("Workflow name shown by flowgraph_list."),
    objective: z.string().describe("The result the workflow should deliver."),
    requestID: z.string().describe("A unique value for this start request."),
    contextID: z.string().optional().describe("Opaque stable task context identity for authorized session reuse across runs."),
    memoryContextID: z.string().optional().describe("Optional opaque task context identity shared by authorized runs for this task."),
  },
}, toolHandler("flowgraph_run"))
server.registerTool("flowgraph_status", {
  description: "Inspect workflow progress, results, blockers, and pending permissions.",
  inputSchema: { runID: z.string() },
}, toolHandler("flowgraph_status"))
const graphTool = server.registerTool(GRAPH_TOOL_NAME, {
  title: "FlowGraph",
  description: "Show the workflow graph, active node, node states, blockers, and pending permissions for a FlowGraph run. If runID is omitted, show the latest run. The FlowGraph conversation panel uses this data; calling the tool does not guarantee the panel is focused.",
  inputSchema: { runID: z.string().optional().describe("Run ID from flowgraph_run or flowgraph_status. Omit to use the latest run.") },
}, toolHandler(GRAPH_TOOL_NAME))
server.registerTool("flowgraph_pause", {
  description: "Pause a workflow after its active native turns drain.",
  inputSchema: controlSchema,
}, toolHandler("flowgraph_pause"))
server.registerTool("flowgraph_resume", {
  description: "Resume a paused workflow. Ambiguous work requires a verified user confirmation.",
  inputSchema: controlSchema,
}, toolHandler("flowgraph_resume"))
server.registerTool("flowgraph_cancel", {
  description: "Cancel a workflow and report whether native work stopped.",
  inputSchema: controlSchema,
}, toolHandler("flowgraph_cancel"))
server.registerTool("flowgraph_respond", {
  description: "Ask the user to choose an outcome for a blocked human workflow step.",
  inputSchema: { runID: z.string() },
}, toolHandler("flowgraph_respond"))

Object.defineProperty(graphTool, "_meta", {
  enumerable: true,
  configurable: true,
  get: () => graphToolMeta(hostSurfaces(server.server.getClientCapabilities())),
})

registerAppResource(server, "FlowGraph", GRAPH_RESOURCE_URI, {}, async () => ({
  contents: [{
    uri: GRAPH_RESOURCE_URI,
    mimeType: GRAPH_RESOURCE_MIME,
    text: GRAPH_VIEW_HTML,
    _meta: { ui: { prefersBorder: true } },
  }],
}))

function shutdown(): Promise<void> {
  shuttingDown ??= (async () => {
    await server.close().catch(() => undefined)
    const values = await Promise.allSettled([...runtimes.values()])
    await Promise.allSettled(values.flatMap((result) => result.status === "fulfilled" ? [result.value.shutdown(), (result.value.harness as CodexHarness).close()] : []))
    process.exit(0)
  })()
  return shuttingDown
}

process.stdin.once("end", () => { void shutdown() })
process.once("SIGTERM", () => { void shutdown() })
process.once("SIGINT", () => { void shutdown() })
await server.connect(new StdioServerTransport())
