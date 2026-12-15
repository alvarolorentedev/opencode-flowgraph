import type { NativeHarnessAdapter } from "./index.js"
import {
  OpenCodeAdapter,
  type OpenCodeAgentInfo,
  type OpenCodeConnection,
  type OpenCodeModelRef,
  type OpenCodePermissionRequest,
  type OpenCodePromptInput,
  type OpenCodeSessionCreateInput,
  type OpenCodeSessionInfo,
} from "../adapters/opencode/runtime.js"

export type {
  OpenCodeAgentInfo,
  OpenCodeConnection,
  OpenCodeModelRef,
  OpenCodePermissionRequest,
  OpenCodePromptInput,
  OpenCodeSessionCreateInput,
  OpenCodeSessionInfo,
}

export type CreateOpenCodeHarnessAdapterInput = {
  /** Host-provided structural OpenCode connection; a plugin Context is assignable. */
  connection: OpenCodeConnection
  /** Explicit workspace override used for native session calls, verification, and event filtering. */
  workspace?: string
  /** Host options merged over connection.options. */
  options?: Readonly<Record<string, unknown>>
}

export function createOpenCodeHarnessAdapter(input: CreateOpenCodeHarnessAdapterInput): NativeHarnessAdapter {
  const workspace = input.workspace ?? input.connection.location?.directory
  if (typeof workspace !== "string" || workspace.length === 0) {
    throw new Error("createOpenCodeHarnessAdapter requires workspace or connection.location.directory")
  }
  const adapter = new OpenCodeAdapter(input.connection, {
    direct: true,
    ...(input.workspace === undefined ? {} : { workspace: input.workspace }),
    ...(input.options === undefined ? {} : { options: input.options }),
  })
  return {
    capabilities: adapter.capabilities,
    reserveSessionRef: () => adapter.reserveSessionRef(),
    recoverSession: (sessionInput) => adapter.recoverSession(sessionInput),
    listAgents: () => adapter.listAgents(),
    resolveAgent: (agentRef) => adapter.resolveAgent(agentRef),
    createRunScope: (scopeInput) => adapter.createRunScope(scopeInput),
    createSession: (sessionInput) => adapter.createSession(sessionInput),
    submit: (submitInput) => adapter.submit(submitInput),
    inspect: (session) => adapter.inspect(session),
    pendingPermissions: (session) => adapter.pendingPermissions(session),
    cancel: (session) => adapter.cancel(session),
    submissionState: (session, submission) => adapter.submissionState(session, submission),
    observeSessionChanges: (listener) => adapter.observeSessionChanges(listener),
  }
}
