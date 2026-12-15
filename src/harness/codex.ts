import path from "node:path"
import type { NativeHarnessAdapter } from "./index.js"
import { CodexNativeAdapter, type CodexNativeOptions } from "../adapters/codex/native.js"

export type CreateCodexHarnessAdapterOptions = {
  /** Open project workspace; Codex private state must stay outside it. */
  workspace: string
  /** Codex agent profile directory; defaults to `<workspace>/.codex/agents`. */
  agentDirectory?: string
  sessionDirectory: string
  protectedStateDirectory: string
  codexHome: string
  codex: string
  pluginID?: string
  /** Environment merged over process.env for the app-server child process. */
  env?: NodeJS.ProcessEnv
}

export async function createCodexHarnessAdapter(
  input: CreateCodexHarnessAdapterOptions,
): Promise<NativeHarnessAdapter & { close(): Promise<void> }> {
  if (typeof input.workspace !== "string" || input.workspace.length === 0) {
    throw new Error("createCodexHarnessAdapter requires a workspace")
  }
  const options: CodexNativeOptions = {
    workspace: input.workspace,
    agentDirectory: input.agentDirectory ?? path.join(input.workspace, ".codex", "agents"),
    sessionDirectory: input.sessionDirectory,
    protectedStateDirectory: input.protectedStateDirectory,
    codexHome: input.codexHome,
    codex: input.codex,
    pluginID: input.pluginID ?? "flowgraph@flowgraph-alpha",
    ...(input.env === undefined ? {} : { env: input.env }),
  }
  const adapter = new CodexNativeAdapter(options)
  try {
    await adapter.start()
    return adapter as NativeHarnessAdapter & { close(): Promise<void> }
  } catch (error) {
    await adapter.close().catch(() => undefined)
    throw error
  }
}
