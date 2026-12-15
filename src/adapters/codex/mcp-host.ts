import { homedir } from "node:os"
import { constants as fsConstants, promises as fs } from "node:fs"
import path from "node:path"
import { FileSystemStoragePort } from "../../storage/index.js"
import { createFlowgraphRuntime, type FlowgraphRuntime } from "../../runtime/create.js"
import { sha256 } from "../../util/hash.js"
import { projectContextFromToolParams } from "./mcp-context.js"
import { CodexHarness } from "./harness.js"
import { setupStarterFiles } from "../mcp/setup.js"

export type CodexMcpContext = {
  kind: "codex"
  project: string
  projectID: string
  codex: string
  codexHome: string
}

export async function codexExecutionContext(params: unknown, _args: Record<string, unknown>): Promise<CodexMcpContext> {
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
  return { kind: "codex", project, projectID, codex: codexRealPath, codexHome }
}

async function ensurePrivateDirectory(directory: string): Promise<void> {
  await fs.mkdir(directory, { recursive: true, mode: 0o700 })
  const info = await fs.lstat(directory)
  if (info.isSymbolicLink() || !info.isDirectory()) throw new Error("FlowGraph storage must be a real directory inside Codex's data folder.")
  if (await fs.realpath(directory) !== directory) throw new Error("FlowGraph storage cannot follow a link outside Codex's data folder.")
  await fs.chmod(directory, 0o700)
}

export async function createCodexMcpRuntime(context: CodexMcpContext): Promise<FlowgraphRuntime> {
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

export async function setupCodexStarter(_context: CodexMcpContext, runtime: FlowgraphRuntime): Promise<Record<string, unknown>> {
  return await setupStarterFiles(runtime, {
    profileDirectories: [".codex", ".codex/agents"],
    starterFiles,
    starterWorkflow,
    validationPrefix: "The starter workflow is not ready because its Codex profiles or project configuration are invalid: ",
    validate: (source) => runtime.service.validateWorkflowSource(source, "development"),
  })
}
