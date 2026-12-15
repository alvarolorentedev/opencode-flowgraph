import { promises as fs } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { sha256 } from "../../util/hash.js"
import { isInside, resolvePhysicalPath } from "../../workflow/root.js"

/** Metadata key written by the plugin's trusted preMcpToolCall hook. */
export const COPILOT_WORKSPACE_META = "flowgraph/workspace"
/** Accepted alias for hosts that namespace plugin metadata under the Copilot extension id. */
export const COPILOT_WORKSPACE_META_ALIAS = "com.github.copilot/workspace"

export type CopilotMcpContext = {
  kind: "copilot"
  project: string
  projectID: string
  stateDirectory: string
}

type Message = Record<string, any>

const FORBIDDEN_ARG_KEYS = new Set([
  "workspace",
  "workspaceRoot",
  "workspaceFolder",
  "workspaceFolders",
  "project",
  "projectPath",
  "projectDir",
  "projectDirectory",
  "cwd",
  "directory",
  "root",
  "roots",
  "path",
])
const EXTRA_ROOT_KEYS = new Set(["roots", "workspaceRoots", "workspaceFolders", "projects", "folders"])

function record(value: unknown): Message | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Message : undefined
}

function hasOwn(value: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key)
}

function normalizeWorkspaceValue(value: unknown, label: string): string {
  if (typeof value === "string") {
    const trimmed = value.trim()
    if (trimmed.length === 0) throw new Error(`FlowGraph received an empty workspace from ${label} and stopped safely.`)
    if (trimmed.startsWith("file:")) return fileURLToPath(trimmed)
    return trimmed
  }
  const object = record(value)
  if (!object) throw new Error(`FlowGraph could not verify the open project from ${label}. Reopen the project and try again.`)
  if (hasOwn(object, "roots") || hasOwn(object, "workspaceFolders")) {
    throw new Error(`FlowGraph received ambiguous or extra workspace roots from ${label} and stopped safely.`)
  }
  const candidates: string[] = []
  for (const key of ["path", "cwd", "workspace", "projectPath", "directory"]) {
    if (!hasOwn(object, key) || object[key] === undefined) continue
    if (typeof object[key] !== "string" || object[key].trim().length === 0) {
      throw new Error(`FlowGraph received an invalid workspace from ${label} and stopped safely.`)
    }
    candidates.push(object[key].trim())
  }
  if (candidates.length === 0) throw new Error(`FlowGraph could not verify the open project from ${label}. Reopen the project and try again.`)
  const unique = new Set(candidates.map((item) => path.resolve(item)))
  if (unique.size > 1) throw new Error(`FlowGraph received ambiguous workspace roots from ${label} and stopped safely.`)
  return candidates[0]!
}

export function assertNoWorkspaceArguments(args: Message = {}): void {
  for (const key of Object.keys(args)) {
    if (FORBIDDEN_ARG_KEYS.has(key)) {
      throw new Error(`FlowGraph does not accept a model-supplied workspace argument (${key}); use the open project workspace.`)
    }
  }
}

export function copilotWorkspaceFromToolParams(params: unknown, args: Message = {}): string {
  assertNoWorkspaceArguments(args)
  const request = record(params)
  if (request && hasOwn(request, "roots")) {
    throw new Error("FlowGraph does not trust generic MCP roots; use the host-attested open project workspace.")
  }
  const metadata = record(request?._meta)
  if (!metadata) {
    throw new Error("FlowGraph could not verify the open project. Open the project in a trusted Copilot session and try again.")
  }
  for (const key of EXTRA_ROOT_KEYS) {
    if (hasOwn(metadata, key)) {
      throw new Error("FlowGraph received ambiguous or extra workspace roots and stopped safely.")
    }
  }
  const raw: string[] = []
  if (hasOwn(metadata, COPILOT_WORKSPACE_META)) {
    raw.push(normalizeWorkspaceValue(metadata[COPILOT_WORKSPACE_META], COPILOT_WORKSPACE_META))
  }
  if (hasOwn(metadata, COPILOT_WORKSPACE_META_ALIAS)) {
    raw.push(normalizeWorkspaceValue(metadata[COPILOT_WORKSPACE_META_ALIAS], COPILOT_WORKSPACE_META_ALIAS))
  }
  if (raw.length === 0) {
    throw new Error("FlowGraph could not verify the open project. Open the project in a trusted Copilot session and try again.")
  }
  const unique = new Set(raw.map((item) => path.resolve(item)))
  if (unique.size > 1) throw new Error("FlowGraph received ambiguous workspace roots and stopped safely.")
  return raw[0]!
}

async function resolveStateDirectory(project: string): Promise<string> {
  const stateDir = await resolvePhysicalPath(path.resolve(project, ".flowgraph", "state"))
  if (!isInside(project, stateDir)) {
    throw new Error(`FlowGraph state directory resolves outside the trusted workspace: ${stateDir}`)
  }
  if (stateDir === project) throw new Error("FlowGraph state directory must be a subdirectory of the trusted workspace.")
  for (let probe = stateDir; probe !== project; probe = path.dirname(probe)) {
    const info = await fs.lstat(probe).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined
      throw error
    })
    if (info !== undefined && info.isSymbolicLink()) {
      throw new Error(`FlowGraph state directory is not usable: dangling or linked path at ${probe}`)
    }
  }
  return stateDir
}

export async function copilotContextFromToolParams(params: unknown, args: Message = {}): Promise<CopilotMcpContext> {
  const raw = copilotWorkspaceFromToolParams(params, args)
  if (raw.includes("\u0000")) throw new Error("FlowGraph received an invalid workspace path and stopped safely.")
  if (!path.isAbsolute(raw)) {
    throw new Error("FlowGraph received an unverified project path and stopped safely.")
  }
  let info
  try {
    info = await fs.lstat(raw)
  } catch {
    throw new Error("FlowGraph could not locate the open project workspace.")
  }
  if (info.isSymbolicLink()) {
    throw new Error("FlowGraph will not follow a symlinked project workspace.")
  }
  if (!info.isDirectory()) throw new Error("FlowGraph open project path is not a directory.")
  const project = await fs.realpath(raw)
  if (project !== path.resolve(raw)) {
    const real = await fs.stat(project)
    if (!real.isDirectory()) throw new Error("FlowGraph open project path is not a directory.")
  }
  const stateDirectory = await resolveStateDirectory(project)
  const projectID = `cli_${sha256(project).slice(0, 32)}`
  return { kind: "copilot", project, projectID, stateDirectory }
}
