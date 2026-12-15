import path from "node:path"
import { promises as fs } from "node:fs"
import type { PermissionHandler, PermissionRequest, PermissionRequestResult } from "@github/copilot-sdk"
import { isInside, resolvePhysicalPath } from "../../workflow/root.js"

export type CopilotPermissionPolicy = "deny" | "workspace"

export type CopilotPermissionDecision = "approve-once" | "reject" | "pending"

export type CopilotPermissionDecisionInput = {
  session: string
  request: Record<string, unknown>
  toolCallId?: string
  agentId?: string
}

export type CopilotPermissionDecisionHandler = (
  input: CopilotPermissionDecisionInput,
) => CopilotPermissionDecision | undefined | Promise<CopilotPermissionDecision | undefined>

export function isElevatedPermissionRequest(
  request: Record<string, unknown>,
  invocation?: { promptRequest?: unknown },
): boolean {
  const managed = request.managedApprovalRequired === true ||
    (invocation?.promptRequest as { managedApprovalRequired?: boolean } | undefined)?.managedApprovalRequired === true
  if (managed) return true
  const elevated = request as {
    requestSandboxBypass?: boolean
    requestSandboxPermissive?: boolean
    sandboxPathGrant?: unknown
  }
  return elevated.requestSandboxBypass === true ||
    elevated.requestSandboxPermissive === true ||
    elevated.sandboxPathGrant !== undefined
}

const PROTECTED_PATHS = [
  ".flowgraph",
  ".github/agents",
  ".github/copilot",
  ".github/copilot-instructions.md",
  ".opencode",
  ".codex",
  ".git",
  ".copilot",
  "AGENTS.md",
  "CLAUDE.md",
  "opencode.json",
  "opencode.jsonc",
  "mcp.json",
  ".mcp.json",
]

function reject(feedback: string): PermissionRequestResult {
  return { kind: "reject", feedback: feedback.slice(0, 500) }
}

async function checkWorkspacePath(project: string, raw: string): Promise<{ allowed: true } | { allowed: false; kind: "outside" | "protected"; reason: string }> {
  const projectReal = await fs.realpath(project)
  const absolute = path.resolve(projectReal, raw)
  const resolved = await resolvePhysicalPath(absolute)
  if (!isInside(projectReal, resolved)) {
    return { allowed: false, kind: "outside", reason: `Path "${raw}" resolves outside the trusted workspace.` }
  }
  const relative = path.relative(projectReal, resolved).split(path.sep).join("/")
  for (const protectedPath of PROTECTED_PATHS) {
    if (relative === protectedPath || relative.startsWith(`${protectedPath}/`)) {
      return { allowed: false, kind: "protected", reason: `Path "${raw}" is protected by FlowGraph (${protectedPath}).` }
    }
  }
  return { allowed: true }
}

/**
 * Classification used by the Copilot plugin's workflow harness: workspace
 * read/write requests are approved once, protected paths are denied, and
 * non-workspace requests become pending for an explicit user decision.
 */
function shellTexts(raw: Record<string, unknown>): string[] {
  const texts: string[] = []
  const add = (value: unknown) => {
    if (typeof value === "string" && value.trim().length > 0) texts.push(value)
  }
  add(raw.fullCommandText)
  add(raw.command)
  if (Array.isArray(raw.commands)) {
    for (const item of raw.commands) {
      if (typeof item === "string") add(item)
      else if (item && typeof item === "object") {
        const entry = item as Record<string, unknown>
        add(entry.fullCommandText)
        add(entry.command)
        add(entry.identifier)
      }
    }
  }
  return texts
}

function shellTouchesProtectedPath(raw: Record<string, unknown>): boolean {
  const texts = shellTexts(raw).map((text) => text.replaceAll("\\", "/"))
  return texts.some((text) => PROTECTED_PATHS.some((protectedPath) => text.includes(protectedPath)))
}

export async function classifyCopilotWorkspacePermission(
  project: string,
  raw: Record<string, unknown>,
): Promise<"approve-once" | "reject" | "pending"> {
  if (isElevatedPermissionRequest(raw)) return "reject"
  if (raw.kind === "custom-tool" && raw.toolName === "flowgraph_report") return "approve-once"
  if ((raw.kind === "shell" || raw.kind === "commands") && shellTouchesProtectedPath(raw)) return "reject"
  if (raw.kind !== "read" && raw.kind !== "write") return "pending"
  const candidate = raw.kind === "read" ? raw.path : raw.fileName
  if (typeof candidate !== "string" || candidate.length === 0) return "reject"
  const checked = await checkWorkspacePath(project, candidate)
  if (checked.allowed) return "approve-once"
  return checked.kind === "protected" ? "reject" : "pending"
}

export function createWorkspacePluginPermissionDecision(project: string): CopilotPermissionDecisionHandler {
  return async ({ request }) => await classifyCopilotWorkspacePermission(project, request)
}

/**
 * Deny-by-default unless the user explicitly chooses the narrow workspace
 * policy. The workspace policy approves only one-shot file read/write requests
 * whose symlink-safe canonical path stays inside the workspace and outside
 * FlowGraph/harness protected paths. Shell, URL, MCP, memory, hooks and other
 * custom tools are always denied, as are managed/sandbox-bypass escalations.
 */
export function createCopilotPermissionHandler(
  policy: CopilotPermissionPolicy,
  project: string,
  decide?: CopilotPermissionDecisionHandler,
): PermissionHandler {
  return async (request: PermissionRequest, invocation): Promise<PermissionRequestResult> => {
    const raw = request as unknown as Record<string, unknown>
    if (raw.managedApprovalRequired === true ||
        (invocation.promptRequest as { managedApprovalRequired?: boolean } | undefined)?.managedApprovalRequired === true) {
      return reject("Managed approval is required for this request; FlowGraph will not auto-approve it.")
    }
    if (isElevatedPermissionRequest(raw, { promptRequest: invocation.promptRequest })) {
      return reject("Sandbox bypass and path escalation requests are not approved by FlowGraph.")
    }
    if (decide) {
      let decision: CopilotPermissionDecision | undefined
      try {
        decision = await decide({
          session: invocation.sessionId,
          request: raw,
          ...(typeof invocation.programToolCallId === "string" ? { toolCallId: invocation.programToolCallId } : {}),
        })
      } catch {
        return reject("Host permission decision failed; request denied by default.")
      }
      if (decision === "approve-once") return { kind: "approve-once" }
      if (decision === "reject") return reject("The host denied this permission request.")
      if (decision === "pending") return { kind: "no-result" }
    }
    if (policy === "deny") {
      return reject("FlowGraph's Copilot permission policy is deny-by-default; no tool permission was approved.")
    }
    if (request.kind === "read" || request.kind === "write") {
      const candidate = request.kind === "read" ? request.path : request.fileName
      const checked = await checkWorkspacePath(project, candidate)
      if (!checked.allowed) return reject(checked.reason)
      return { kind: "approve-once" }
    }
    if (request.kind === "custom-tool" && request.toolName === "flowgraph_report") {
      return { kind: "approve-once" }
    }
    return reject(
      `FlowGraph's workspace permission policy only approves workspace file reads and writes; denied ${request.kind} request.`,
    )
  }
}
