import path from "node:path"
import { fileURLToPath } from "node:url"

export const SANDBOX_STATE = "codex/sandbox-state"
export const SANDBOX_STATE_META = "codex/sandbox-state-meta"
export const SANDBOX_LAUNCHER = "codex/sandbox-launcher"

export const CODEX_MCP_CAPABILITIES = {
  tools: {},
  resources: {},
  experimental: {
    [SANDBOX_STATE]: {},
    [SANDBOX_STATE_META]: {},
  },
} as const

type Message = Record<string, any>

function record(value: unknown): Message | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Message : undefined
}

export function projectContextFromToolParams(params: unknown): { projectPath: string; codexExecutable: unknown } {
  const metadata = record(record(params)?._meta)
  const state = record(metadata?.[SANDBOX_STATE] ?? metadata?.[SANDBOX_STATE_META])
  if (!state) throw new Error("FlowGraph could not verify the open project. Update Codex CLI to version 0.172.0 or later and reopen the project.")
  const cwd = state.sandboxCwd
  if (typeof cwd !== "string") throw new Error("FlowGraph could not read the open project path from Codex. Reopen the project in Codex Desktop and try again.")
  if (cwd.startsWith("file:")) return { projectPath: fileURLToPath(cwd), codexExecutable: record(metadata?.[SANDBOX_LAUNCHER])?.codexExecutable }
  if (!path.isAbsolute(cwd)) throw new Error("FlowGraph received an unverified project path from Codex and stopped safely.")
  return { projectPath: path.normalize(cwd), codexExecutable: record(metadata?.[SANDBOX_LAUNCHER])?.codexExecutable }
}
