#!/usr/bin/env node
import { randomUUID } from "node:crypto"
import { promises as fs, realpathSync } from "node:fs"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { setTimeout as sleep } from "node:timers/promises"
import { parseArgs as nodeParseArgs, type ParseArgsOptionsConfig } from "node:util"
import { buildRunGraph } from "./execution/run-graph.js"
import { activeSteps, blockersOf } from "./execution/checkpoint.js"
import { isTerminalStatus } from "./execution/lifecycle.js"
import { terminalLabel } from "./workflow/graph.js"
import { STOP_RECONCILIATION_MS } from "./execution/runner.js"
import {
  HarnessCapabilitiesSchema,
  type HarnessAdapter,
} from "./execution/harness.js"
import {
  AmbiguousResumeError,
  InvalidHumanResponseError,
  NotResumableError,
  PermissionPendingError,
  RunNotFoundError,
  type HumanDecision,
} from "./execution/runner.js"
import { createFlowgraphRuntime, type FlowgraphRuntime, type HarnessAdapterContext } from "./runtime/create.js"
import { InvalidWorkflowError, WorkflowNotFoundError } from "./service.js"
import { FileSystemStoragePort, StorageKeyError, StorageValueTooLargeError } from "./storage/index.js"
import {
  RevisionConflictError,
  StateCorruptionError,
  WorkflowStore,
} from "./state/store.js"
import { summaryOf, type ProjectIdentity, type RunRecord } from "./state/types.js"
import { errorMessage } from "./util/redact.js"
import { sha256 } from "./util/hash.js"
import { PLUGIN_VERSION } from "./version.js"
import { WorkflowFileError, WorkflowRepository } from "./workflow/loader.js"
import { listWorkflowSummaries, validateWorkflowTree, type WorkflowSummary } from "./workflow/catalog.js"
import { isInside, resolvePhysicalPath } from "./workflow/root.js"
import type { Diagnostic } from "./workflow/graph.js"
import { objectiveLabel } from "./server-command.js"
import { harnessId } from "./ui/harness.js"
import { renderRunGraphDiagram, type GraphTone } from "./ui/graph.js"

const HELP = `Usage: flowgraph [options] <command> [args]

Commands:
  list                             List workflows
  validate <workflow-id>           Validate a workflow
  show <workflow-id>               Print a workflow's YAML
  setup                            Create missing Copilot starter files
  run <workflow-id> "<objective>"  Run a workflow in the foreground
  runs                             List runs in CLI state
  graph <run-id>                   Show a run's workflow graph
  pause <run-id>                   Pause a run
  resume <run-id>                  Resume a run
  cancel <run-id>                  Cancel a run
  respond <run-id> --outcome <outcome>  Answer a human step
  retire-context <context-id>      Deactivate native session reuse for a task context

Options:
  --project <directory>        Project directory (default: cwd)
  --workflow-dir <directory>   Explicit workflow directory inside the project
  --state-dir <directory>      Runtime state directory inside the project (default ".flowgraph/state"; must be a subdirectory)
  --harness <name>             Built-in harness adapter (supported: copilot)
  --copilot-permission-policy <policy>  Copilot permissions: deny (default) or workspace
  --adapter-module <path>      Trusted local module exporting createHarnessAdapter
  --context-id <id>            Opaque task context identity for native session reuse
  --json                       Machine-readable output
  --confirm-retry              Resume an ambiguous node after confirming it stopped
  --node <id>                  Human step to answer when several are waiting
  --feedback <text>            Feedback for a human decision
  --memory-context-id <id>     Opaque task context identity shared across authorized runs
  -h, --help                   Show this help
  -v, --version                Show the version

Exit codes: 0 ok/blocked/cancelled, 1 invalid/not-found/rejected, 2 usage, 3 adapter.
Inspection works without an adapter. Setup requires --harness copilot. Execution commands require --harness copilot or --adapter-module.`

const POLL_MS = 50

export class UsageError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "UsageError"
  }
}

export class AdapterError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "AdapterError"
  }
}

class CliRunNotFoundError extends RunNotFoundError {
  constructor(runID: string) {
    super(runID)
    this.message =
      `workflow run not found in CLI state: ${runID}. ` +
      "Runs started by another harness are not visible to the CLI; use /flowgraph runs or RPC."
  }
}

export type CliIO = {
  stdout: (text: string) => void
  stderr: (text: string) => void
  isTTY: boolean
}

export type CliOptions = {
  cwd?: string
  io?: Partial<CliIO>
  handleSignals?: boolean
  abortSignal?: AbortSignal
}

type Flags = {
  project?: string
  workflowDir?: string
  stateDir?: string
  harness?: string
  copilotPermissionPolicy?: string
  adapterModule?: string
  contextId?: string
  outcome?: string
  node?: string
  feedback?: string
  memoryContextID?: string
  json: boolean
  confirmRetry: boolean
  help: boolean
  version: boolean
}

type Parsed = {
  command?: string
  positionals: string[]
  flags: Flags
}

type Context = {
  io: CliIO
  cwd: string
  command?: string
  positionals: string[]
  flags: Flags
  project: ProjectIdentity
  stateDir: string
  repo: WorkflowRepository
  interrupts: Interrupts
}

type Interrupts = {
  attach: (shutdown: () => Promise<void>) => void
  signal: () => NodeJS.Signals | undefined
  settle: () => Promise<void>
  dispose: () => void
}

const CLI_OPTIONS = {
  project: { type: "string" },
  "workflow-dir": { type: "string" },
  "state-dir": { type: "string" },
  harness: { type: "string" },
  "copilot-permission-policy": { type: "string" },
  "adapter-module": { type: "string" },
  "context-id": { type: "string" },
  outcome: { type: "string" },
  node: { type: "string" },
  feedback: { type: "string" },
  "memory-context-id": { type: "string" },
  json: { type: "boolean" },
  "confirm-retry": { type: "boolean" },
  help: { type: "boolean", short: "h" },
  version: { type: "boolean", short: "v" },
} satisfies ParseArgsOptionsConfig

function parseUsageError(error: unknown): UsageError | undefined {
  if (!(error instanceof Error) || (error as NodeJS.ErrnoException).code?.startsWith("ERR_PARSE_ARGS_") !== true) {
    return undefined
  }
  const option = /Option '([^']+)'/u.exec(error.message)?.[1]?.split(/[ =]/u)[0]
  if (option !== undefined) {
    const suffix = error.message.includes("does not take an argument") ? "does not take a value" : "needs a value"
    return new UsageError(`${option} ${suffix}`)
  }
  const token = /Unknown option '([^']+)'/u.exec(error.message)?.[1] ?? ""
  return new UsageError(`unknown option ${token.startsWith("--") ? token.split("=")[0] : token}`)
}

export function parseArgs(argv: string[]): Parsed {
  let parsed
  try {
    parsed = nodeParseArgs({ args: argv, options: CLI_OPTIONS, allowPositionals: true })
  } catch (error) {
    throw parseUsageError(error) ?? error
  }
  const values = parsed.values
  if (values.harness !== undefined && values.harness !== "copilot") {
    throw new UsageError(`unknown harness "${values.harness}" (supported: copilot)`)
  }
  if (
    values["copilot-permission-policy"] !== undefined &&
    values["copilot-permission-policy"] !== "deny" &&
    values["copilot-permission-policy"] !== "workspace"
  ) {
    throw new UsageError(
      `unknown Copilot permission policy "${values["copilot-permission-policy"]}" (supported: deny, workspace)`,
    )
  }
  if (values.harness !== undefined && values["adapter-module"] !== undefined) {
    throw new UsageError("--harness cannot be combined with --adapter-module")
  }
  if (values["copilot-permission-policy"] !== undefined && values.harness !== "copilot") {
    throw new UsageError("--copilot-permission-policy requires --harness copilot")
  }
  const flags: Flags = {
    json: values.json === true,
    confirmRetry: values["confirm-retry"] === true,
    help: values.help === true,
    version: values.version === true,
    ...(values.project === undefined ? {} : { project: values.project }),
    ...(values["workflow-dir"] === undefined ? {} : { workflowDir: values["workflow-dir"] }),
    ...(values["state-dir"] === undefined ? {} : { stateDir: values["state-dir"] }),
    ...(values.harness === undefined ? {} : { harness: values.harness }),
    ...(values["copilot-permission-policy"] === undefined
      ? {}
      : { copilotPermissionPolicy: values["copilot-permission-policy"] }),
    ...(values["adapter-module"] === undefined ? {} : { adapterModule: values["adapter-module"] }),
    ...(values["context-id"] === undefined ? {} : { contextId: values["context-id"] }),
    ...(values.outcome === undefined ? {} : { outcome: values.outcome }),
    ...(values.node === undefined ? {} : { node: values.node }),
    ...(values.feedback === undefined ? {} : { feedback: values.feedback }),
    ...(values["memory-context-id"] === undefined ? {} : { memoryContextID: values["memory-context-id"] }),
  }
  const [command, ...rest] = parsed.positionals
  return {
    ...(command === undefined ? {} : { command }),
    positionals: rest,
    flags,
  }
}

function createInterrupts(options: CliOptions): Interrupts {
  let named: NodeJS.Signals | undefined
  let shutdown: (() => Promise<void>) | undefined
  let pending: Promise<void> | undefined

  const fire = (signal: NodeJS.Signals) => {
    if (named !== undefined) return
    named = signal
    if (shutdown) pending = shutdown().catch(() => undefined)
  }
  const onInt = () => {
    fire("SIGINT")
    // Read-only commands and adapter loading never attach a shutdown; without
    // this the installed handler would swallow the signal and leave the CLI
    // running. A run/control command attaches as soon as its runtime exists.
    if (!shutdown) process.exit(130)
  }
  const onTerm = () => {
    fire("SIGTERM")
    if (!shutdown) process.exit(143)
  }
  const onAbort = () => fire("SIGINT")

  if (options.handleSignals !== false) {
    process.once("SIGINT", onInt)
    process.once("SIGTERM", onTerm)
  }
  if (options.abortSignal) {
    if (options.abortSignal.aborted) fire("SIGINT")
    else options.abortSignal.addEventListener("abort", onAbort, { once: true })
  }

  return {
    attach(fn) {
      shutdown = fn
      if (named !== undefined) pending = fn().catch(() => undefined)
    },
    signal: () => named,
    async settle() {
      if (pending) await pending
    },
    dispose() {
      process.off("SIGINT", onInt)
      process.off("SIGTERM", onTerm)
      options.abortSignal?.removeEventListener("abort", onAbort)
    },
  }
}

async function createContext(parsed: Parsed, options: CliOptions, interrupts: Interrupts, io: CliIO): Promise<Context> {
  const cwd = path.resolve(options.cwd ?? process.cwd())
  const rawProject = parsed.flags.project ?? "."
  const projectDirectory = await fs.realpath(path.resolve(cwd, rawProject)).catch(() => {
    throw new UsageError(`project directory not found: ${path.resolve(cwd, rawProject)}`)
  })
  const info = await fs.stat(projectDirectory)
  if (!info.isDirectory()) throw new UsageError(`project is not a directory: ${projectDirectory}`)

  // Resolve symlinked ancestors before opening storage so a `.flowgraph` or
  // `--state-dir` symlink cannot move state outside the project.
  const stateDir = await resolvePhysicalPath(
    path.resolve(projectDirectory, parsed.flags.stateDir ?? path.join(".flowgraph", "state")),
  )
  if (!isInside(projectDirectory, stateDir)) {
    throw new UsageError(`State directory resolves outside the project: ${stateDir}`)
  }
  if (stateDir === projectDirectory) {
    throw new UsageError("State directory must be a subdirectory of the project, not the project root")
  }
  // A dangling symlink anywhere in the chain must fail closed as an unsafe
  // directory rather than creating state through the broken link.
  for (let probe = stateDir; probe !== projectDirectory; probe = path.dirname(probe)) {
    const info = await fs.lstat(probe).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined
      throw error
    })
    if (info !== undefined && info.isSymbolicLink()) {
      throw new UsageError(`State directory is not usable: dangling symlink at ${probe}`)
    }
  }

  const repo = new WorkflowRepository(
    projectDirectory,
    parsed.flags.workflowDir === undefined ? {} : { root: parsed.flags.workflowDir },
  )
  const project: ProjectIdentity = {
    id: `cli_${sha256(projectDirectory).slice(0, 32)}`,
    canonical: projectDirectory,
    directory: projectDirectory,
  }

  return {
    io,
    cwd,
    ...(parsed.command === undefined ? {} : { command: parsed.command }),
    positionals: parsed.positionals,
    flags: parsed.flags,
    project,
    stateDir,
    repo,
    interrupts,
  }
}

async function loadHarnessAdapter(
  modulePath: string,
  cwd: string,
  context: HarnessAdapterContext,
): Promise<HarnessAdapter> {
  if (/^[a-z][a-z0-9+.-]*:\/\//iu.test(modulePath)) {
    throw new AdapterError(`Adapter module rejected: remote modules are not supported: ${modulePath}`)
  }
  const resolved = path.resolve(cwd, modulePath)
  let info
  try {
    info = await fs.lstat(resolved)
  } catch {
    throw new AdapterError(`Adapter module rejected: module not found: ${resolved}`)
  }
  if (info.isSymbolicLink() || !info.isFile()) {
    throw new AdapterError(`Adapter module rejected: not a regular file: ${resolved}`)
  }

  let imported: unknown
  try {
    imported = await import(pathToFileURL(resolved).href)
  } catch (error) {
    throw new AdapterError(`Adapter module rejected: ${errorMessage(error, "import failed")}`)
  }
  const factory = (imported as { createHarnessAdapter?: unknown }).createHarnessAdapter
  if (typeof factory !== "function") {
    throw new AdapterError("Adapter module rejected: no createHarnessAdapter(context) export")
  }

  let adapter: HarnessAdapter
  try {
    adapter = await factory(context) as HarnessAdapter
  } catch (error) {
    throw new AdapterError(`Adapter module rejected: ${errorMessage(error, "factory failed")}`)
  }
  if (adapter === null || typeof adapter !== "object") {
    throw new AdapterError("Adapter module rejected: factory did not return an adapter")
  }
  const capabilities = HarnessCapabilitiesSchema.safeParse(adapter.capabilities)
  if (!capabilities.success) {
    throw new AdapterError(`Adapter module rejected: invalid capabilities: ${capabilities.error.issues[0]?.message ?? "schema error"}`)
  }
  for (const method of ["listAgents", "resolveAgent", "createSession", "submit", "inspect", "pendingPermissions", "cancel"]) {
    if (typeof (adapter as unknown as Record<string, unknown>)[method] !== "function") {
      throw new AdapterError(`Adapter module rejected: missing ${method}()`)
    }
  }
  return adapter
}

function adapterSelected(context: Context): boolean {
  return context.flags.harness !== undefined || context.flags.adapterModule !== undefined
}

async function openRuntime(context: Context): Promise<FlowgraphRuntime> {
  if (!adapterSelected(context)) {
    throw new AdapterError(
      `No execution adapter configured: ${context.command ?? "this command"} needs --harness copilot ` +
        "or --adapter-module <path> exporting createHarnessAdapter(context). Inspection commands work without an adapter.",
    )
  }
  const storage = new FileSystemStoragePort({ directory: context.stateDir })
  if (context.flags.harness === "copilot") {
    const { CopilotHarness } = await import("./adapters/copilot/harness.js")
    const policy = context.flags.copilotPermissionPolicy === "workspace" ? "workspace" : "deny"
    return createFlowgraphRuntime({
      project: context.project,
      storage,
      ...(context.flags.workflowDir === undefined ? {} : { workflowRoot: context.flags.workflowDir }),
      harness: (deps) => new CopilotHarness({
        project: context.project.canonical,
        permissionPolicy: policy,
        intake: deps.intake,
        invocations: deps.invocations,
        storage: deps.storage,
      }),
      options: { recoverOnStart: false, pollIntervalMs: POLL_MS },
    })
  }
  const modulePath = context.flags.adapterModule
  if (modulePath === undefined) throw new AdapterError("No execution adapter configured")
  return createFlowgraphRuntime({
    project: context.project,
    storage,
    ...(context.flags.workflowDir === undefined ? {} : { workflowRoot: context.flags.workflowDir }),
    harness: (deps) => loadHarnessAdapter(modulePath, context.cwd, deps),
    options: { recoverOnStart: false, pollIntervalMs: POLL_MS },
  })
}

function write(context: Context, text: string): void {
  context.io.stdout(`${text}\n`)
}

function writeError(context: Context, text: string): void {
  context.io.stderr(`${text}\n`)
}

function jsonLine(context: Context, value: unknown): void {
  write(context, JSON.stringify(value))
}

function errorDiagnostics(error: unknown): Diagnostic[] | undefined {
  const diagnostics = (error as { diagnostics?: unknown } | null)?.diagnostics
  return Array.isArray(diagnostics) ? diagnostics as Diagnostic[] : undefined
}

/** CLI-facing wording for control errors that would otherwise use RPC names. */
function cliResumeMessages(error: unknown): string | undefined {
  if (error instanceof AmbiguousResumeError) {
    return "pass --confirm-retry to resume the ambiguous node"
  }
  if (error instanceof PermissionPendingError) {
    return "permission requests are pending; resolve them before resuming"
  }
  if (error instanceof NotResumableError) {
    if (error.message.includes("predates harness identity")) {
      return "the run was started by another harness and cannot be resumed by this one"
    }
    if (error.message.includes("the run is waiting for a human decision")) {
      return "the run is waiting for a human decision; use `flowgraph respond`"
    }
    if (error.message.includes("cannot confirm whether a permission request is pending")) {
      return "cannot confirm whether a permission request is pending; resolve it before resuming"
    }
  }
  return undefined
}

function classify(error: unknown): { exitCode: number; code: string; message: string; diagnostics?: Diagnostic[] } {
  const message = cliResumeMessages(error) ?? errorMessage(error, "command failed")
  const name = error instanceof Error ? error.name : ""
  if (error instanceof UsageError) return { exitCode: 2, code: "usage", message }
  if (error instanceof AdapterError) return { exitCode: 3, code: "adapter", message }
  if (error instanceof StorageValueTooLargeError) return { exitCode: 1, code: "storage_limit", message }
  if (error instanceof StorageKeyError) return { exitCode: 2, code: "invalid_key", message }
  if (error instanceof WorkflowFileError) {
    return error.code === "unsafe_path"
      ? { exitCode: 2, code: "unsafe_directory", message }
      : { exitCode: 1, code: error.code, message }
  }
  if (error instanceof InvalidWorkflowError) {
    return { exitCode: 1, code: "invalid_workflow", message, diagnostics: error.diagnostics }
  }
  if (error instanceof WorkflowNotFoundError || error instanceof RunNotFoundError) {
    return { exitCode: 1, code: "not_found", message }
  }
  if (error instanceof RevisionConflictError) return { exitCode: 1, code: "conflict", message }
  if (
    error instanceof NotResumableError ||
    error instanceof AmbiguousResumeError ||
    error instanceof InvalidHumanResponseError ||
    error instanceof PermissionPendingError
  ) {
    return { exitCode: 1, code: "rejected", message }
  }
  if (error instanceof StateCorruptionError) return { exitCode: 1, code: "corrupt_state", message }
  const diagnostics = errorDiagnostics(error)
  return {
    exitCode: 1,
    code: name === "Error" ? "error" : name.replace(/Error$/u, "").toLowerCase() || "error",
    message,
    ...(diagnostics === undefined ? {} : { diagnostics }),
  }
}

function reportError(context: Context, error: unknown): number {
  const result = classify(error)
  if (context.flags.json) {
    jsonLine(context, {
      error: {
        code: result.code,
        message: result.message,
        ...(result.diagnostics === undefined ? {} : { diagnostics: result.diagnostics }),
      },
    })
  } else {
    writeError(context, `flowgraph: ${result.message}`)
    for (const diagnostic of result.diagnostics ?? []) {
      writeError(context, `  ${diagnostic.path}: ${diagnostic.message}`)
    }
  }
  return result.exitCode
}

function cliSummary(run: RunRecord) {
  const summary = summaryOf(run)
  return {
    runID: summary.runID,
    workflowID: summary.workflowID,
    status: summary.status,
    revision: summary.revision,
    currentNode: summary.currentNode,
    nextNode: summary.nextNode,
    stepCount: summary.stepCount,
    maxSteps: summary.maxSteps,
    createdAt: summary.createdAt,
    updatedAt: summary.updatedAt,
    ...(summary.completedAt === undefined ? {} : { completedAt: summary.completedAt }),
    objective: summary.objective,
    blocker: summary.blocker,
    failure: summary.failure,
    usage: summary.usage,
  }
}

function cliGraph(graph: ReturnType<typeof buildRunGraph>) {
  return {
    runID: graph.runID,
    workflowID: graph.workflowID,
    revision: graph.revision,
    status: graph.status,
    activeNode: graph.activeNode,
    currentNode: graph.currentNode,
    nodes: graph.nodes.map((node) => ({
      nodeID: node.nodeID,
      label: node.label,
      state: node.state,
      ...(node.agent === undefined ? {} : { agent: node.agent }),
      ...(node.human === undefined ? {} : { human: true }),
      ...(node.workflow === undefined ? {} : { workflow: node.workflow }),
      ...(node.join === undefined ? {} : { join: node.join }),
      ...(node.routedBack === undefined ? {} : { routedBack: node.routedBack }),
      stepCount: node.stepCount,
    })),
    edges: graph.edges,
    blocker: graph.blocker,
    failure: graph.failure,
    mermaid: graph.mermaid,
    ...(graph.harness === undefined ? {} : { harness: graph.harness }),
    ...(graph.readOnly === undefined ? {} : { readOnly: graph.readOnly }),
  }
}

function graphLines(context: Context, graph: ReturnType<typeof buildRunGraph>): string[] {
  const done = graph.nodes.filter((node) => node.state === "completed").length
  const lines = [
    `Workflow ${graph.workflowID} · ${graph.status} · ${done}/${graph.nodes.length} nodes`,
    ansi(context, ANSI.dim, `Run ${graph.runID} · revision ${graph.revision}`),
  ]
  if (graph.activeNode) lines.push(ansi(context, ANSI.yellow, `Active node: ${graph.activeNode}`))
  if (graph.harness) lines.push(ansi(context, ANSI.dim, `Harness: ${harnessId(graph.harness.id)}`))
  else if (graph.readOnly) lines.push(ansi(context, ANSI.yellow, "Run is read-only in the CLI (harness identity unavailable)."))
  if (graph.blocker) lines.push(ansi(context, ANSI.yellow, `Blocked: ${graph.blocker.message}`))
  if (graph.failure) lines.push(ansi(context, ANSI.red, `Failed: ${graph.failure.code} — ${graph.failure.message}${graph.failure.nodeID ? ` (${graph.failure.nodeID}${graph.failure.stepID ? ` / ${graph.failure.stepID}` : ""})` : ""}`))
  if (graph.pendingPermissions.length > 0) {
    lines.push(ansi(context, ANSI.yellow, `Waiting for ${graph.pendingPermissions.length} native permission request(s)`))
  }
  return lines
}

const ANSI = {
  reset: "\x1b[0m",
  dim: "\x1b[2m",
  yellow: "\x1b[33m",
  green: "\x1b[32m",
  red: "\x1b[31m",
} as const

function ansi(context: Context, code: string, text: string): string {
  return context.io.isTTY && process.env.NO_COLOR === undefined ? `${code}${text}${ANSI.reset}` : text
}

function toneAnsi(tone: GraphTone | undefined): string | undefined {
  switch (tone) {
    case "active":
    case "paused":
      return ANSI.yellow
    case "completed":
      return ANSI.green
    case "failed":
    case "rejected":
      return ANSI.red
    case "pending":
    case "edge":
    case "edgeLabel":
      return ANSI.dim
    default:
      return undefined
  }
}

function paintTone(context: Context, tone: GraphTone | undefined, text: string): string {
  const code = toneAnsi(tone)
  return code === undefined ? text : ansi(context, code, text)
}

function nodeTone(node: ReturnType<typeof buildRunGraph>["nodes"][number]): GraphTone {
  if (node.state === "completed" && node.routedBack === true) return "failed"
  return node.state
}

function graphDiagramLines(context: Context, graph: ReturnType<typeof buildRunGraph>): string[] {
  const width = Math.max(40, Math.min(process.stdout.columns ?? 100, 160))
  let diagram: ReturnType<typeof renderRunGraphDiagram>
  try {
    diagram = renderRunGraphDiagram(graph, { width, maxLines: 200 })
  } catch (error) {
    return [ansi(context, ANSI.red, `Unable to draw the workflow graph: ${errorMessage(error)}`)]
  }
  if ("lines" in diagram) {
    return diagram.lines.map((line) => line.map((span) => paintTone(context, span.tone, span.text)).join(""))
  }
  const lines: string[] = []
  for (const node of graph.nodes) {
    const marker = node.state === "completed" && node.routedBack === true
      ? "✗"
      : node.state === "active"
        ? "▶"
        : node.state === "completed"
          ? "✓"
          : node.state === "failed"
            ? "✗"
            : node.state === "paused"
              ? "⏸"
              : "○"
    const detail = node.agent
      ? ` (${node.agent})`
      : node.workflow
        ? ` (${node.workflow})`
        : node.human
          ? " (human)"
          : node.join
            ? ` (join at ${node.join})`
            : ""
    lines.push(paintTone(context, nodeTone(node), `${marker} ${node.label}${detail} · ${node.stepCount} step(s)`))
    for (const edge of graph.edges.filter((item) => item.from === node.nodeID)) {
      lines.push(ansi(context, ANSI.dim, `    ${edge.outcome === undefined ? "→" : `${edge.outcome} →`} ${edge.terminal ? terminalLabel(edge.to) : edge.to}`))
    }
  }
  lines.push(ansi(context, ANSI.dim, `Compact view: ${diagram.reason}.`))
  return lines
}

function workflowLabel(id: string, description: string | undefined, state: string): string {
  return `- ${id}${description === undefined ? "" : ` — ${description}`} (${state})`
}

function renderWorkflowList(context: Context, workflows: WorkflowSummary[], directory: string, agentsChecked: boolean): number {
  if (context.flags.json) {
    jsonLine(context, { workflows, directory, agentsChecked })
    return 0
  }
  if (workflows.length === 0) {
    write(context, `No workflows found in ${directory}.`)
    return 0
  }
  write(context, `Workflows (${workflows.length}) — ${directory}`)
  for (const workflow of workflows) {
    const state = workflow.valid
      ? agentsChecked ? "valid" : "structurally valid; agents unchecked"
      : `invalid: ${workflow.errors[0]?.message ?? "see validate"}`
    write(context, workflowLabel(workflow.id, workflow.description, state))
  }
  return 0
}

async function listWorkflows(context: Context): Promise<number> {
  if (!adapterSelected(context)) {
    const workflows = await listWorkflowSummaries(
      context.repo,
      (workflow, bytes) => validateWorkflowTree(context.repo, workflow, bytes),
    )
    return renderWorkflowList(context, workflows, context.repo.relativeRoot, false)
  }
  const runtime = await openRuntime(context)
  try {
    const result = await runtime.service.listWorkflows()
    return renderWorkflowList(context, result.workflows, result.directory, true)
  } finally {
    await runtime.shutdown()
  }
}

async function validateWorkflow(context: Context): Promise<number> {
  const workflowID = context.positionals[0]
  if (workflowID === undefined) throw new UsageError("validate needs a workflow ID")
  const repo = context.repo

  if (!adapterSelected(context)) {
    const file = await repo.read(workflowID)
    if (!file.workflow) {
      const result = { valid: false, agentsChecked: false, errors: file.errors, warnings: file.warnings }
      if (context.flags.json) jsonLine(context, result)
      else {
        write(context, `Invalid workflow "${workflowID}":`)
        for (const error of file.errors) write(context, `${error.path}: ${error.message}`)
        for (const warning of file.warnings) writeError(context, `flowgraph: warning: ${warning}`)
      }
      return 1
    }
    const validation = await validateWorkflowTree(context.repo, file.workflow, file.size)
    const errors = [...file.errors, ...validation.errors]
    const warnings = [...file.warnings, ...validation.warnings]
    if (context.flags.json) {
      jsonLine(context, { valid: validation.valid, agentsChecked: false, errors, warnings })
      return validation.valid ? 0 : 1
    }
    for (const warning of warnings) writeError(context, `flowgraph: warning: ${warning}`)
    if (!validation.valid) {
      write(context, `Invalid workflow "${workflowID}":`)
      for (const error of errors) write(context, `${error.path}: ${error.message}`)
      return 1
    }
    write(context, "Structurally valid; agent compatibility not checked (no execution adapter).")
    return 0
  }

  const runtime = await openRuntime(context)
  try {
    const view = await runtime.service.getWorkflow(workflowID)
    if (context.flags.json) {
      jsonLine(context, {
        valid: view.valid,
        agentsChecked: true,
        errors: view.errors,
        warnings: view.warnings,
        agents: view.agents ?? [],
      })
      return view.valid ? 0 : 1
    }
    for (const warning of view.warnings) writeError(context, `flowgraph: warning: ${warning}`)
    if (!view.valid) {
      write(context, `Invalid workflow "${workflowID}":`)
      for (const error of view.errors) write(context, `${error.path}: ${error.message}`)
      return 1
    }
    const resolved = view.agents?.filter((agent) => agent.resolved).length ?? 0
    write(context, `Valid; agents resolved (${resolved}).`)
    return 0
  } finally {
    await runtime.shutdown()
  }
}

async function showWorkflow(context: Context): Promise<number> {
  const workflowID = context.positionals[0]
  if (workflowID === undefined) throw new UsageError("show needs a workflow ID")
  const file = await context.repo.read(workflowID)
  if (context.flags.json) {
    jsonLine(context, { id: file.id, hash: file.hash, source: file.source })
    return 0
  }
  write(context, file.source.replace(/\n$/u, ""))
  for (const warning of file.warnings) writeError(context, `flowgraph: warning: ${warning}`)
  for (const error of file.errors) writeError(context, `flowgraph: ${error.path}: ${error.message}`)
  return 0
}

async function setupWorkflow(context: Context): Promise<number> {
  if (context.flags.harness !== "copilot") throw new UsageError("setup needs --harness copilot")
  if (context.positionals.length > 0) throw new UsageError("setup does not take a workflow ID or objective")
  const runtime = await openRuntime(context)
  try {
    await runtime.start()
    const { setupCopilotStarter } = await import("./adapters/copilot/setup.js")
    const result = await setupCopilotStarter(runtime)
    if (context.flags.json) {
      jsonLine(context, result)
      return 0
    }
    const created = Array.isArray(result.created) ? result.created.map(String) : []
    const present = Array.isArray(result.alreadyPresent) ? result.alreadyPresent.map(String) : []
    write(context, created.length === 0 ? "Setup complete; starter files already present." : `Setup complete. Created: ${created.join(", ")}`)
    if (created.length > 0 && present.length > 0) write(context, `Already present: ${present.join(", ")}`)
    return 0
  } finally {
    await runtime.shutdown()
  }
}

function storeFor(context: Context): WorkflowStore {
  return new WorkflowStore(new FileSystemStoragePort({ directory: context.stateDir }))
}

async function listRuns(context: Context): Promise<number> {
  const store = storeFor(context)
  const runs = (await store.listRuns(context.project.id))
    .filter((run) => run.project.canonical === context.project.canonical)
  if (context.flags.json) {
    jsonLine(context, { runs: runs.map(cliSummary) })
    return 0
  }
  if (runs.length === 0) {
    write(context, "No workflow runs in CLI state. Runs started in OpenCode are managed by the plugin; use /flowgraph runs or RPC.")
    return 0
  }
  write(context, `Runs (${runs.length}):`)
  for (const run of runs) {
    const owner = await store.getRunHarness(context.project.id, run.runID)
    const suffix = owner === undefined ? " · [read-only]" : ` · [${harnessId(owner.id)}]`
    write(context, `- ${run.runID} · ${run.workflowID} · ${run.status}${suffix} · ${objectiveLabel(run.objective)}`)
  }
  return 0
}

async function runGraph(context: Context): Promise<number> {
  const runID = context.positionals[0]
  if (runID === undefined) throw new UsageError("graph needs a run ID")
  const store = storeFor(context)
  const run = await store.getRun(context.project.id, runID)
  if (!run) throw new CliRunNotFoundError(runID)
  const owner = await store.getRunHarness(context.project.id, runID)
  // CLI state only holds runs started by the CLI; the harness is shown for
  // inspection but is not a foreign/read-only run.
  const graph = buildRunGraph(run, run.pendingPermissions, owner, false)
  if (context.flags.json) {
    jsonLine(context, cliGraph(graph))
    return 0
  }
  for (const line of graphLines(context, graph)) write(context, line)
  write(context, "")
  for (const line of graphDiagramLines(context, graph)) write(context, line)
  return 0
}

type Foreground = {
  announce: boolean
}

function adapterFlag(context: Context): string {
  if (context.flags.harness === "copilot") {
    const policy = context.flags.copilotPermissionPolicy === "workspace" ? "workspace" : "deny"
    return ` --harness copilot --copilot-permission-policy ${policy}`
  }
  if (context.flags.adapterModule === undefined) return ""
  const value = /\s/u.test(context.flags.adapterModule) ? JSON.stringify(context.flags.adapterModule) : context.flags.adapterModule
  return ` --adapter-module ${value}`
}

/** A fork can hold several branches with different blockers at once. */
function blockerGuidance(run: RunRecord) {
  const blockers = blockersOf(run)
  const permission = blockers.some((blocker) => blocker.type === "permission") || run.pendingPermissions.length > 0
  const humans = blockers.filter((blocker) => blocker.type === "human_input")
  return {
    permission,
    humans,
    retry: blockers.some((blocker) => blocker.type !== "permission" && blocker.type !== "human_input") || (!permission && humans.length === 0),
  }
}

/**
 * A native permission can appear only after the pause drain observes the
 * session. The drain cannot finish and a headless CLI cannot answer it, so stop
 * waiting with a nonzero exit and leave the run pausing for a later resume.
 */
function pauseDrainStopped(context: Context, run: RunRecord): number {
  const exitCode = 1
  if (context.flags.json) {
    jsonLine(context, { type: "result", run: cliSummary(run), exitCode })
    return exitCode
  }
  const blocker = blockersOf(run).find((item) => item.type === "permission")
  const at = blocker?.nodeID === undefined ? "" : ` at ${blocker.nodeID}`
  write(context, `Pause stopped${at}: ${blocker?.message ?? "a branch is waiting for a native permission decision"}`)
  write(context, `Resolve the pending native permission, then: flowgraph resume ${run.runID}${adapterFlag(context)}`)
  return exitCode
}

async function finishRun(context: Context, run: RunRecord): Promise<number> {
  const exitCode = run.status === "failed" ? 1 : 0
  if (context.flags.json) {
    jsonLine(context, { type: "result", run: cliSummary(run), exitCode })
    return exitCode
  }
  if (run.status === "completed") {
    write(context, `Run ${run.runID} completed.`)
  } else if (run.status === "cancelled") {
    write(context, `Run ${run.runID} cancelled.`)
  } else if (run.status === "paused" || run.status === "pausing") {
    write(context, `Run ${run.runID} paused.`)
  } else if (run.status === "failed") {
    write(context, `Run ${run.runID} failed: ${run.failure?.code ?? "error"} — ${run.failure?.message ?? "unknown error"}`)
  } else if (run.status === "blocked") {
    const blockers = blockersOf(run)
    const node = blockers[0]?.nodeID ?? run.currentNode ?? run.activeStep?.nodeID ?? "workflow"
    write(context, `Blocked at ${node}: ${blockers[0]?.message ?? "run is blocked"}`)
    const adapter = adapterFlag(context)
    const guidance = blockerGuidance(run)
    if (guidance.permission) {
      write(context, `Resolve the pending native permission, then: flowgraph resume ${run.runID}${adapter}`)
    }
    if (guidance.humans.length > 0) {
      for (const nodeID of new Set(guidance.humans.map((blocker) => blocker.nodeID))) {
        const nodeFlag = nodeID ? ` --node ${nodeID}` : ""
        write(context, `Answer: flowgraph respond ${run.runID} --outcome <outcome>${nodeFlag}${adapter}`)
      }
    }
    if (guidance.retry) {
      write(context, `Resume: flowgraph resume ${run.runID} --confirm-retry${adapter}`)
    }
  } else {
    write(context, `Run ${run.runID} ${run.status}.`)
  }
  return exitCode
}

async function interruptedResult(
  context: Context,
  runID: string | undefined,
  signal: NodeJS.Signals,
  phase: "running" | "run-start" | "control" = "running",
): Promise<number> {
  await context.interrupts.settle()
  const exitCode = signal === "SIGTERM" ? 143 : 130
  if (context.flags.json) {
    jsonLine(context, { type: "interrupted", ...(runID === undefined ? {} : { runID }), signal, exitCode })
  } else if (phase === "run-start") {
    write(context, "Interrupted before the run started; no checkpoint was saved.")
  } else if (phase === "control") {
    write(context, "Interrupted before the action was applied; the run was not changed.")
  } else {
    write(context, "Interrupted; checkpoint saved.")
    if (runID !== undefined) write(context, `Resume with flowgraph resume ${runID}${adapterFlag(context)}.`)
  }
  return exitCode
}

async function foreground(context: Context, runtime: FlowgraphRuntime, initial: RunRecord, options: Foreground): Promise<number> {
  let revision = -1
  for (;;) {
    const interrupted = context.interrupts.signal()
    if (interrupted !== undefined) return interruptedResult(context, initial.runID, interrupted)

    const run = await runtime.store.getRun(runtime.project.id, initial.runID)
    if (!run) throw new RunNotFoundError(initial.runID)
    if (run.revision !== revision) {
      revision = run.revision
      if (context.flags.json) {
        jsonLine(context, {
          type: "status",
          runID: run.runID,
          status: run.status,
          revision: run.revision,
          currentNode: run.currentNode,
        })
      } else if (context.io.isTTY && options.announce) {
        const node = run.currentNode ?? run.nextNode
        write(context, `Node ${node ?? "—"} · ${run.status}`)
      }
    }
    // The pause drain is done when every branch is inactive; a "pausing" run
    // with no active step is not waiting for anything else to finish.
    const drained = run.status === "pausing" && !run.execution!.branches.some((branch) => branch.active)
    if (run.status === "pausing" && !drained && blockerGuidance(run).permission) {
      return pauseDrainStopped(context, run)
    }
    const active = activeSteps(run)
    const settling = active.some((step) => step.stopRequestedAt !== undefined &&
      Date.now() - step.stopRequestedAt < STOP_RECONCILIATION_MS)
    const reconciling = run.status === "blocked" && run.execution!.branches.some((branch) => branch.retryAt !== undefined)
    const settled = isTerminalStatus(run.status) || run.status === "blocked" || run.status === "paused"
    if ((!settling && !reconciling && settled) || drained) return finishRun(context, run)
    await sleep(POLL_MS)
  }
}

async function startRun(context: Context): Promise<number> {
  const workflowID = context.positionals[0]
  const objective = context.positionals.slice(1).join(" ").trim()
  if (workflowID === undefined || objective.length === 0) {
    throw new UsageError('run needs a workflow ID and an objective: flowgraph run <workflow-id> "<objective>"')
  }
  const runtime = await openRuntime(context)
  context.interrupts.attach(() => runtime.shutdown())
  try {
    const early = context.interrupts.signal()
    if (early !== undefined) return interruptedResult(context, undefined, early, "run-start")
    await runtime.start()
    const started = await runtime.service.startRun(
      workflowID,
      objective,
      randomUUID(),
      {
        ...(context.flags.contextId === undefined ? {} : { contextID: context.flags.contextId }),
        ...(context.flags.memoryContextID === undefined ? {} : { memoryContextID: context.flags.memoryContextID }),
      },
    )
    if (context.flags.json) {
      jsonLine(context, {
        type: "started",
        runID: started.runID,
        workflowID: started.workflowID,
        status: started.status,
        revision: started.revision,
      })
    } else {
      write(context, `Run ${started.runID} started · ${started.workflowID} · ${started.status}`)
    }
    return await foreground(context, runtime, await currentRun(runtime, started.runID), { announce: true })
  } finally {
    await runtime.shutdown()
  }
}

async function currentRun(runtime: FlowgraphRuntime, runID: string, control = false): Promise<RunRecord> {
  const run = await runtime.store.getRun(runtime.project.id, runID)
  if (!run) throw control ? new CliRunNotFoundError(runID) : new RunNotFoundError(runID)
  return run
}

async function controlRun(context: Context, action: "pause" | "resume" | "cancel" | "respond"): Promise<number> {
  const runID = context.positionals[0]
  if (runID === undefined) throw new UsageError(`${action} needs a run ID`)
  if (action === "respond" && context.flags.outcome === undefined) {
    throw new UsageError("respond needs --outcome <outcome>")
  }
  const runtime = await openRuntime(context)
  context.interrupts.attach(() => runtime.shutdown())
  try {
    const early = context.interrupts.signal()
    if (early !== undefined) return interruptedResult(context, runID, early, "control")
    await runtime.start()
    const current = await currentRun(runtime, runID, true)
    if (action === "pause") {
      // A headless CLI cannot resolve a native permission or answer a human
      // step, so waiting in the drain loop would hang without a way forward.
      const guidance = blockerGuidance(current)
      if (guidance.permission) {
        throw new NotResumableError("a branch is waiting for a native permission decision; resolve it before pausing")
      }
      if (guidance.humans.length > 0) {
        throw new NotResumableError("a branch is waiting for a human decision; answer it instead of pausing")
      }
      const pausing = await runtime.service.pauseRun(runID, randomUUID(), current.revision)
      if (pausing.status === "pausing" && context.io.isTTY) {
        write(context, "Pausing; waiting for active nodes to finish. Press Ctrl-C to stop waiting.")
      }
      // The pause → paused transition is driven by the run loop (checkpoint.ts);
      // start it here in case the earlier start released the run.
      await runtime.runner.start(runtime.project.id, runID).catch(() => undefined)
    } else if (action === "cancel") {
      await runtime.service.cancelRun(runID, randomUUID(), current.revision)
    } else if (action === "resume") {
      await runtime.service.resumeRun(runID, randomUUID(), current.revision, context.flags.confirmRetry)
    } else {
      const decision: HumanDecision = {
        outcome: context.flags.outcome!,
        ...(context.flags.node === undefined ? {} : { nodeID: context.flags.node }),
        ...(context.flags.feedback === undefined ? {} : { feedback: context.flags.feedback }),
      }
      await runtime.service.respondRun(runID, randomUUID(), current.revision, decision)
    }
    return await foreground(context, runtime, await currentRun(runtime, runID, true), { announce: false })
  } finally {
    await runtime.shutdown()
  }
}

async function retireContext(context: Context): Promise<number> {
  const contextID = context.positionals[0] ?? context.flags.contextId
  if (contextID === undefined || contextID.length === 0) {
    throw new UsageError("retire-context needs a context ID")
  }
  if (contextID.length > 128) throw new UsageError("context ID must be at most 128 characters")
  const store = storeFor(context)
  await store.retireContext(context.project.id, sha256(contextID), Date.now())
  if (context.flags.json) jsonLine(context, { retired: true })
  else write(context, "Native session reuse retired for this task context.")
  return 0
}

async function dispatch(context: Context): Promise<number> {
  const command = context.command
  switch (command) {
    case "list": return listWorkflows(context)
    case "validate": return validateWorkflow(context)
    case "show": return showWorkflow(context)
    case "setup": return setupWorkflow(context)
    case "run": return startRun(context)
    case "runs": return listRuns(context)
    case "graph": return runGraph(context)
    case "retire-context": return retireContext(context)
    case "pause":
    case "resume":
    case "cancel":
    case "respond":
      return controlRun(context, command)
    default:
      throw new UsageError(command === undefined ? "missing command" : `unknown command ${command}`)
  }
}

function warningFor(context: Context): string | undefined {
  return context.repo.warning
}

function isPipeClosed(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === "EPIPE"
}

/** A closed downstream pipe (`flowgraph runs | head`) is normal termination. */
function guardWrite(write: (text: string) => void): (text: string) => void {
  return (text) => {
    try {
      write(text)
    } catch (error) {
      if (!isPipeClosed(error)) throw error
    }
  }
}

export async function main(argv: string[], options: CliOptions = {}): Promise<number> {
  const io: CliIO = {
    stdout: guardWrite(options.io?.stdout ?? ((text) => process.stdout.write(text))),
    stderr: guardWrite(options.io?.stderr ?? ((text) => process.stderr.write(text))),
    isTTY: options.io?.isTTY ?? process.stdout.isTTY === true,
  }
  const parsed = (() => {
    try {
      return parseArgs(argv)
    } catch (error) {
      const json = argv.some((argument) => argument === "--json" || argument === "--json=true")
      const message = errorMessage(error, "invalid arguments")
      if (json) io.stdout(`${JSON.stringify({ error: { code: "usage", message } })}\n`)
      else io.stderr(`flowgraph: ${message}\n`)
      return undefined
    }
  })()
  if (parsed === undefined) return 2

  if (parsed.flags.help || parsed.command === "help") {
    io.stdout(`${HELP}\n`)
    return 0
  }
  if (parsed.flags.version || parsed.command === "version") {
    io.stdout(`${PLUGIN_VERSION}\n`)
    return 0
  }

  const interrupts = createInterrupts(options)
  let context: Context | undefined
  try {
    context = await createContext(parsed, options, interrupts, io)
    const warning = warningFor(context)
    if (warning) io.stderr(`flowgraph: ${warning}\n`)
    return await dispatch(context)
  } catch (error) {
    if (context === undefined) {
      const result = classify(error)
      if (parsed.flags.json) io.stdout(`${JSON.stringify({ error: { code: result.code, message: result.message } })}\n`)
      else io.stderr(`flowgraph: ${result.message}\n`)
      return result.exitCode
    }
    return reportError(context, error)
  } finally {
    interrupts.dispose()
  }
}

function invokedAsScript(): boolean {
  const entry = process.argv[1]
  if (entry === undefined || entry.length === 0) return false
  try {
    // npm bin entries are symlinks; compare real paths so the CLI still runs.
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
}

if (invokedAsScript()) {
  for (const stream of [process.stdout, process.stderr]) {
    stream.on("error", (error: unknown) => {
      if (!isPipeClosed(error)) throw error
    })
  }
  void main(process.argv.slice(2)).then((code) => {
    process.exitCode = code
  })
}
