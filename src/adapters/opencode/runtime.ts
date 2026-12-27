import { randomUUID } from "node:crypto"
import { realpathSync } from "node:fs"
import type { AgentDescriptor } from "../../workflow/validator.js"
import type {
  ExecutionSnapshot,
  HarnessAdapter,
  HarnessCapabilities,
  PendingPermissions,
  SessionRecoveryState,
  SessionRef,
  SessionReuseState,
  SubmissionState,
} from "../../execution/harness.js"
import { auditFromMessages, hasProviderAccounting, latestIdle, usageFromSession } from "./results.js"
import {
  classifySessionInfo,
  classifySessionMetadata,
  type RunScopeGuard,
} from "./run-scope-guard.js"
import type { SessionMessage } from "./types.js"

export type OpenCodeModelRef = { providerID: string; id: string; variant?: string }

export type OpenCodeAgentInfo = {
  id: string
  name: string
  mode: "subagent" | "primary" | "all"
  hidden: boolean
  model?: OpenCodeModelRef
  description?: string
}

export type OpenCodeSessionInfo = {
  id: string
  location?: { directory: string }
  parentID?: string
  agent?: string
  model?: OpenCodeModelRef
  metadata?: Record<string, unknown>
  time?: { created?: number; updated?: number; busy?: number; idle?: number }
  outcome?: "succeeded" | "failed" | "interrupted"
  cost?: number
  tokens?: {
    input?: number
    output?: number
    reasoning?: number
    cache?: { read?: number; write?: number }
  }
}

export type OpenCodePermissionRequest = {
  id: string
  action: string
  resources: string[]
  message?: string
}

export type OpenCodeSessionCreateInput = {
  id?: string | null
  parentID?: string | null
  title?: string | null
  agent?: string | null
  model?: OpenCodeModelRef | null
  location?: { directory: string } | null
  metadata?: Record<string, unknown> | null
  permissions?: readonly { action: string; resource: string; effect: "allow" | "deny" | "ask" }[] | null
}

export type OpenCodePromptInput = {
  sessionID: string
  id?: string | null
  text: string
  metadata?: Record<string, unknown>
}

type LocationInput = { location: { directory: string } }

/**
 * Structural subset of the host's OpenCode connection used by the harness
 * adapter. A plugin Context is assignable to this type; direct hosts can
 * supply their own client wrapper without installing the plugin SDK.
 */
export type OpenCodeConnection = {
  readonly app: { readonly version: string }
  readonly location?: {
    readonly directory: string
    readonly project?: { readonly directory?: string; readonly canonical?: string; readonly id?: string }
  }
  readonly options?: Readonly<Record<string, unknown>>
  readonly agent: {
    list(input?: LocationInput): Promise<{ data: readonly OpenCodeAgentInfo[] }>
  }
  readonly model: {
    default(input?: LocationInput): Promise<unknown>
    list(input?: LocationInput): Promise<{ data: readonly OpenCodeModelRef[] }>
  }
  readonly session: {
    create(input?: OpenCodeSessionCreateInput): Promise<OpenCodeSessionInfo>
    get(input: { sessionID: string }): Promise<OpenCodeSessionInfo>
    prompt(input: OpenCodePromptInput): Promise<unknown>
    interrupt(input: { sessionID: string; resume?: boolean }): Promise<{ interrupted: boolean }>
    context(input: { sessionID: string }): Promise<readonly unknown[]>
  }
  readonly permission: {
    list(input: { sessionID: string }): Promise<readonly OpenCodePermissionRequest[]>
  }
  readonly event?: {
    subscribe?(input?: { types?: readonly string[]; signal?: AbortSignal }): AsyncIterable<unknown>
  }
}

/** Structural alias kept for existing adapter tests and plugin call sites. */
export type OpenCodePluginContext = OpenCodeConnection

export type OpenCodeAdapterConfig = {
  /** Direct host mode omits workflow result capabilities and plugin enforcement claims. */
  direct?: boolean
  workspace?: string
  /** Host options merged over connection.options for coordinatorModel/background options. */
  options?: Readonly<Record<string, unknown>>
  /** Plugin-mode run-scope registry; direct mode never registers a grouping session. */
  runScopes?: Pick<RunScopeGuard, "registerRoot">
}

const MAX_DIRECT_ANCESTRY = 32

type ModelRef = { providerID: string; id: string; variant?: string }

function modelOption(value: unknown): ModelRef | undefined {
  if (typeof value === "string") {
    const [ref, variant] = value.split("#", 2)
    const slash = ref.indexOf("/")
    if (slash <= 0 || slash === ref.length - 1) return undefined
    return { providerID: ref.slice(0, slash), id: ref.slice(slash + 1), ...(variant ? { variant } : {}) }
  }
  if (!value || typeof value !== "object") return undefined
  const record = value as Record<string, unknown>
  const providerID = typeof record.providerID === "string" ? record.providerID : undefined
  const id =
    typeof record.id === "string"
      ? record.id
      : typeof record.modelID === "string"
        ? record.modelID
        : typeof record.model === "string"
          ? record.model
          : undefined
  if (!providerID || !id) return undefined
  return {
    providerID,
    id,
    ...(typeof record.variant === "string" && record.variant.length > 0 ? { variant: record.variant } : {}),
  }
}

const SESSION_CHANGE_EVENTS = [
  "session.idle",
  "session.status",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
] as const

function sessionChangeID(event: unknown): SessionRef | undefined {
  if (!event || typeof event !== "object") return undefined
  const record = event as {
    type?: unknown
    location?: { directory?: unknown }
    data?: { sessionID?: unknown; status?: { type?: unknown } }
  }
  if (typeof record.data?.sessionID !== "string") return undefined
  if (record.type === "session.status" && record.data.status?.type !== "idle") return undefined
  if (!(SESSION_CHANGE_EVENTS as readonly unknown[]).includes(record.type)) return undefined
  if (record.location?.directory !== undefined && typeof record.location.directory !== "string") return undefined
  return record.data.sessionID
}

function epoch(value: unknown): number {
  if (typeof value === "number") return value
  if (value && typeof value === "object" && "epochMilliseconds" in value) {
    const millis = (value as { epochMilliseconds: unknown }).epochMilliseconds
    if (typeof millis === "number") return millis
  }
  return 0
}

function notFound(error: unknown): boolean {
  const { _tag, type, status, statusCode } = (error ?? {}) as { _tag?: string; type?: string; status?: number; statusCode?: number }
  return status === 404 || statusCode === 404 ||
    [_tag, type].some((tag) => tag === "SessionNotFound" || tag === "SessionNotFoundError")
}

function sameDirectory(a: string, b: string): boolean {
  if (a === b) return true
  try {
    return realpathSync(a) === realpathSync(b)
  } catch {
    return false
  }
}

function sameModel(expected: ModelRef | undefined, actual: ModelRef | undefined): boolean {
  if (expected === undefined && actual === undefined) return true
  if (expected === undefined || actual === undefined) return false
  if (expected.providerID !== actual.providerID || expected.id !== actual.id) return false
  const expectedVariant = expected.variant ?? "default"
  return expectedVariant === (actual.variant ?? "default")
}

function latestSubmission(messages: readonly SessionMessage[]): string | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!
    if (message.type === "user" && typeof message.id === "string" && message.id.length > 0) return message.id
  }
  return undefined
}

function normalizeMessages(messages: readonly unknown[]): SessionMessage[] {
  return (messages as SessionMessage[]).map((message) => ({
    ...message,
    time: { ...message.time, created: epoch(message.time?.created) },
  }))
}

function assistantSummary(messages: readonly SessionMessage[]): string | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!
    if (message.type !== "assistant") continue
    const text = (message.content ?? [])
      .filter((part) => part.type === "text" && typeof part.text === "string")
      .map((part) => part.text!)
      .join("")
    if (text.trim().length > 0) return text
  }
  return undefined
}

function descriptor(
  agent: {
    id: string
    name: string
    mode: "subagent" | "primary" | "all"
    hidden: boolean
    model?: { providerID: string; id: string; variant?: string }
    description?: string
  },
  hasDefaultModel: boolean,
): AgentDescriptor {
  const selectable = !agent.hidden && agent.mode !== "subagent" && (agent.model !== undefined || hasDefaultModel)
  const reason = agent.hidden
    ? {
        code: "hidden_agent",
        message: `agent "${agent.id}" is hidden and cannot be selected by workflows`,
      }
    : agent.mode === "subagent"
      ? {
          code: "subagent_agent_not_selectable",
          message:
            `agent "${agent.id}" is mode "subagent". Workflow nodes select agents directly; ` +
            `change the native agent to mode "all" or "primary" to use it in a workflow.`,
        }
      : agent.model === undefined && !hasDefaultModel
        ? {
            code: "agent_missing_model",
            message:
              `agent "${agent.id}" has no model and no default model is configured; ` +
              `set a model on the agent or set "model" in opencode.json(c).`,
          }
        : undefined

  return {
    id: agent.id,
    name: agent.name,
    selectable,
    ...(reason === undefined ? {} : { reason }),
    mode: agent.mode,
    hidden: agent.hidden,
    ...(agent.model === undefined ? {} : { model: agent.model }),
    ...(agent.description === undefined ? {} : { description: agent.description }),
  }
}

export class OpenCodeAdapter implements HarnessAdapter {
  readonly capabilities: HarnessCapabilities
  private readonly options: Readonly<Record<string, unknown>>
  private readonly workspaceOverride?: string
  private readonly direct: boolean
  private readonly runScopes?: Pick<RunScopeGuard, "registerRoot">

  constructor(
    private readonly ctx: OpenCodeConnection,
    config: OpenCodeAdapterConfig = {},
  ) {
    this.options = { ...(ctx.options ?? {}), ...(config.options ?? {}) }
    this.workspaceOverride = config.workspace
    const direct = config.direct === true
    this.direct = direct
    this.runScopes = config.runScopes
    this.capabilities = {
      id: "opencode",
      displayName: "OpenCode",
      version: ctx.app.version,
      agents: { discovery: "native" },
      sessions: { runScope: !direct, adoptLegacyRuns: !direct, reuse: true },
      results: direct
        ? { mechanism: "none", corrections: false }
        : { mechanism: "native_tool", corrections: true },
      // shortcut: pending requests surviving a restart is unproven without a real binary; upgrade to true once verified.
      permissions: { survivesRestart: false, approval: "native" },
      security: {
        nativePermissions: true,
        // Plugin mode intercepts known file tools and inspects shell heuristically; direct mode installs no hooks.
        protectedPaths: direct ? "none" : "best_effort",
        // Plugin mode can reject background work in its tool hook; direct mode cannot observe it.
        backgroundWork:
          direct || this.options.allowBackgroundWork === true ? "unobservable" : "blocked",
      },
      usage: { tokens: true, cost: true },
      audit: true,
    }
  }

  private locationInput(): LocationInput | undefined {
    return this.workspaceOverride === undefined
      ? undefined
      : { location: { directory: this.workspaceOverride } }
  }

  private async getDefaultModel(): Promise<{ providerID: string; id: string } | undefined> {
    const result = (await this.ctx.model.default(this.locationInput())) as unknown
    const model = result && typeof result === "object" && "data" in result ? result.data : result
    if (!model || typeof model !== "object") return undefined
    const record = model as { providerID?: unknown; id?: unknown; modelID?: unknown }
    const id = typeof record.id === "string" ? record.id : typeof record.modelID === "string" ? record.modelID : undefined
    if (typeof record.providerID !== "string" || id === undefined) return undefined
    return { providerID: record.providerID, id }
  }

  async listAgents(): Promise<AgentDescriptor[]> {
    const [result, defaultModel] = await Promise.all([
      this.ctx.agent.list(this.locationInput()),
      this.getDefaultModel().catch(() => undefined),
    ])
    return result.data.map((agent) => descriptor(agent, defaultModel !== undefined))
  }

  async resolveAgent(agentID: string): Promise<AgentDescriptor | undefined> {
    return (await this.listAgents()).find((agent) => agent.id === agentID)
  }

  reserveSessionRef(): SessionRef | undefined {
    if (!/^v?2\.(?:3\.2|4\.4|6\.6)$/u.test(this.ctx.app.version)) return
    return `ses_${randomUUID().replaceAll("-", "")}`
  }

  private async coordinatorModel(): Promise<ModelRef | undefined> {
    const model = modelOption(this.options.coordinatorModel)
    if (model === undefined) {
      if (this.options.coordinatorModel !== undefined) {
        console.warn("flowgraph: coordinatorModel must be a provider/model string or a model object; ignoring it.")
      }
      return undefined
    }
    try {
      const available = (await this.ctx.model.list(this.locationInput())).data.some(
        (candidate) => candidate.providerID === model.providerID && candidate.id === model.id,
      )
      if (!available) {
        console.warn("flowgraph: coordinatorModel is not available; the run scope will use native model fallback.")
        return undefined
      }
    } catch {
      return undefined
    }
    return model
  }

  async createRunScope(input: {
    ref?: SessionRef
    title?: string
    metadata: Record<string, string>
    workspace?: string
  }): Promise<{ ref: SessionRef }> {
    if (this.direct) {
      throw new Error("direct OpenCode adapter cannot create run scopes without an execution guard")
    }
    const model = await this.coordinatorModel()
    const override = input.workspace ?? this.workspaceOverride
    const workspace = override ?? this.ctx.location?.directory
    const session = await this.ctx.session.create({
      ...(input.ref === undefined ? {} : { id: input.ref }),
      ...(input.title === undefined ? {} : { title: input.title }),
      ...(override === undefined ? {} : { location: { directory: override } }),
      metadata: input.metadata,
      ...(model === undefined ? {} : { model }),
    })
    this.verifyCreatedSession(session, input, workspace)
    this.runScopes?.registerRoot(session.id)
    return { ref: session.id }
  }

  async createSession(input: {
    ref?: SessionRef
    agentRef: string
    title?: string
    metadata: Record<string, string>
    parent?: SessionRef
    workspace?: string
  }): Promise<{ ref: SessionRef }> {
    const effectiveMetadata =
      input.parent === undefined ? input.metadata : { ...input.metadata, runSessionID: input.parent }
    if (this.direct) {
      await this.assertDirectProposedSession(input.metadata, effectiveMetadata, input.parent)
    }
    const agent = await this.resolveAgent(input.agentRef)
    if (!agent) throw new Error(`agent "${input.agentRef}" is unavailable`)
    if (agent.selectable === false) {
      throw new Error(agent.reason?.message ?? `agent "${input.agentRef}" is not selectable`)
    }
    const model = agent.model ?? (await this.getDefaultModel())
    const available =
      model !== undefined &&
      (await this.ctx.model.list(this.locationInput())).data.some(
        (candidate) => candidate.providerID === model.providerID && candidate.id === model.id,
      )
    const override = input.workspace ?? this.workspaceOverride
    const workspace = override ?? this.ctx.location?.directory
    const session = await this.ctx.session.create({
      ...(input.ref === undefined ? {} : { id: input.ref }),
      ...(input.parent === undefined ? {} : { parentID: input.parent }),
      agent: input.agentRef,
      ...(input.title === undefined ? {} : { title: input.title }),
      ...(override === undefined ? {} : { location: { directory: override } }),
      // Keep native parent/child grouping for navigation and conservative restart
      // recovery. OpenCode has no supported way to stop a child completion from
      // waking its parent, so the run scope's optional coordinatorModel controls
      // that turn instead.
      metadata: effectiveMetadata,
      // Leave unavailable models unset so OpenCode can use its normal model fallback.
      ...(available && model !== undefined ? { model } : {}),
    })
    this.verifyCreatedSession(session, { ...input, metadata: effectiveMetadata }, workspace)
    return { ref: session.id }
  }

  private verifyCreatedSession(
    session: OpenCodeSessionInfo,
    input: { ref?: SessionRef; metadata: Record<string, string>; parent?: SessionRef },
    workspace: string | undefined,
  ): void {
    const metadata = session.metadata
    const invalidMetadata = metadata !== undefined &&
      (metadata === null || typeof metadata !== "object" || Array.isArray(metadata))
    const metadataMismatch = invalidMetadata ||
      Object.entries(input.metadata).some(([key, value]) =>
        metadata === null || typeof metadata !== "object" || Array.isArray(metadata)
          ? true
          : metadata[key] !== value)
    if (typeof session.id !== "string" || session.id.length === 0 ||
        (input.ref !== undefined && session.id !== input.ref) ||
        (workspace !== undefined &&
          (session.location?.directory === undefined || !sameDirectory(session.location.directory, workspace))) ||
        session.parentID !== input.parent ||
        metadataMismatch) {
      throw new Error("OpenCode returned a session outside the requested execution identity")
    }
  }

  private directMetadataRecord(metadata: unknown): Record<string, unknown> | undefined {
    if (metadata === undefined) return undefined
    if (metadata === null || typeof metadata !== "object" || Array.isArray(metadata)) {
      throw new Error("cannot verify direct OpenCode session metadata")
    }
    return metadata as Record<string, unknown>
  }

  private directSessionLinks(
    metadata: Record<string, unknown> | undefined,
    parentID: unknown,
    sessionID: string,
  ): { parentID?: string; runSessionID?: string; workflowNode: boolean } {
    if (parentID !== undefined && (typeof parentID !== "string" || parentID.length === 0)) {
      throw new Error(`cannot verify direct OpenCode parent relationship for session "${sessionID}"`)
    }
    const hasRunSessionID = metadata !== undefined && Object.prototype.hasOwnProperty.call(metadata, "runSessionID")
    let runSessionID: string | undefined
    if (hasRunSessionID) {
      const value = metadata!.runSessionID
      if (typeof value !== "string" || value.length === 0) {
        throw new Error(`cannot verify direct OpenCode runSessionID for session "${sessionID}"`)
      }
      if (typeof parentID !== "string" || value !== parentID) {
        throw new Error(`conflicting direct OpenCode runSessionID and parentID for session "${sessionID}"`)
      }
      runSessionID = value
    }
    const workflowNode = metadata?.plugin === "flowgraph" && metadata.kind === "workflow-node"
    if (workflowNode && (runSessionID === undefined || typeof parentID !== "string")) {
      throw new Error(`workflow-node session "${sessionID}" is missing a matching runSessionID association`)
    }
    return {
      ...(typeof parentID === "string" ? { parentID } : {}),
      ...(runSessionID === undefined ? {} : { runSessionID }),
      workflowNode,
    }
  }

  private async verifyDirectGraph(
    startID: string | undefined,
    parentID: string | undefined,
    initial?: OpenCodeSessionInfo,
  ): Promise<void> {
    const path = new Set<string>()
    const verified = new Set<string>()
    let fetched = 0

    const visit = async (sessionID: string, prefetched?: OpenCodeSessionInfo): Promise<void> => {
      if (path.has(sessionID)) {
        throw new Error(`direct OpenCode session ancestry contains a cycle at "${sessionID}"`)
      }
      if (verified.has(sessionID)) return
      if (fetched >= MAX_DIRECT_ANCESTRY) {
        throw new Error(`direct OpenCode session ancestry exceeds ${MAX_DIRECT_ANCESTRY} sessions at "${sessionID}"`)
      }
      let session = prefetched
      if (session === undefined) {
        try {
          session = await this.ctx.session.get({ sessionID })
        } catch {
          throw new Error(`cannot verify direct OpenCode session ancestry at "${sessionID}"`)
        }
      }
      fetched += 1
      const classification = classifySessionInfo(sessionID, session)
      if (classification === "run-scope") {
        throw new Error(`direct OpenCode mode cannot operate a session connected to workflow run-scope root "${sessionID}"`)
      }
      if (classification === "unknown") {
        throw new Error(`cannot verify direct OpenCode session classification for "${sessionID}"`)
      }
      const links = this.directSessionLinks(this.directMetadataRecord(session.metadata), session.parentID, sessionID)
      path.add(sessionID)
      try {
        const next = links.runSessionID ?? links.parentID
        if (next !== undefined) await visit(next)
        if (links.workflowNode) {
          throw new Error(
            `workflow-node session "${sessionID}" is not associated with a verified workflow run-scope root`,
          )
        }
      } finally {
        path.delete(sessionID)
      }
      verified.add(sessionID)
    }

    if (startID !== undefined) await visit(startID, initial)
    else if (parentID !== undefined) await visit(parentID)
  }

  private async verifyDirectProposedNode(
    metadata: unknown,
    parentID: string | undefined,
    label: string,
  ): Promise<void> {
    const classification = classifySessionMetadata(metadata)
    if (classification === "run-scope") {
      throw new Error(`direct OpenCode mode cannot create a root-like session using ${label} metadata`)
    }
    if (classification === "unknown") {
      throw new Error(`cannot verify direct OpenCode ${label} metadata`)
    }
    const links = this.directSessionLinks(this.directMetadataRecord(metadata), parentID, label)
    const next = links.runSessionID ?? links.parentID
    if (next !== undefined) await this.verifyDirectGraph(next, undefined)
    if (links.workflowNode) {
      throw new Error(`direct OpenCode mode cannot create workflow-node session ancestry with ${label} metadata`)
    }
  }

  private async assertDirectProposedSession(
    inputMetadata: Record<string, unknown>,
    effectiveMetadata: Record<string, unknown>,
    parentID: string | undefined,
  ): Promise<void> {
    await this.verifyDirectProposedNode(inputMetadata, parentID, "proposed session")
    if (effectiveMetadata !== inputMetadata) {
      await this.verifyDirectProposedNode(effectiveMetadata, parentID, "proposed session")
    }
  }

  async recoverSession(input: {
    ref: SessionRef
    metadata: Record<string, string>
    parent?: SessionRef
    workspace?: string
  }): Promise<SessionRecoveryState> {
    let session: OpenCodeSessionInfo
    try {
      session = await this.ctx.session.get({ sessionID: input.ref })
    } catch (error) {
      if (notFound(error)) {
        if (this.direct && input.parent !== undefined) {
          try {
            await this.verifyDirectGraph(undefined, input.parent)
          } catch {
            return "unknown"
          }
        }
        return "missing"
      }
      return "unknown"
    }
    // Legacy sessions created before continuityKey existed must still reconcile.
    const { continuityKey: _continuityKey, ...metadata } = input.metadata
    try {
      this.verifyCreatedSession(
        session,
        { ref: input.ref, metadata, ...(input.parent === undefined ? {} : { parent: input.parent }) },
        input.workspace ?? this.workspaceOverride ?? this.ctx.location?.directory,
      )
      if (this.direct) await this.verifyDirectGraph(input.ref, undefined, session)
    } catch {
      return "unknown"
    }
    if (!this.direct && classifySessionMetadata(session.metadata) === "run-scope") {
      this.runScopes?.registerRoot(input.ref)
    }
    return "created"
  }

  async resumeSession(input: {
    ref: SessionRef
    agentRef: string
    metadata: Record<string, string>
    parent?: SessionRef
  }): Promise<SessionReuseState> {
    let session: OpenCodeSessionInfo
    try {
      session = await this.ctx.session.get({ sessionID: input.ref })
    } catch (error) {
      if (notFound(error)) {
        if (this.direct && input.parent !== undefined) {
          try {
            await this.verifyDirectGraph(undefined, input.parent)
          } catch {
            return "unknown"
          }
        }
        return "missing"
      }
      return "unknown"
    }
    const workspace = this.workspaceOverride ?? this.ctx.location?.directory
    if (session.id !== input.ref ||
        (workspace !== undefined &&
          (session.location?.directory === undefined || !sameDirectory(session.location.directory, workspace)))) {
      return "incompatible"
    }
    if (this.direct) {
      try {
        await this.verifyDirectGraph(input.ref, undefined, session)
      } catch {
        return "unknown"
      }
    }
    const agent = await this.resolveAgent(input.agentRef).catch(() => undefined)
    if (!agent || agent.selectable === false || session.agent !== input.agentRef) return "incompatible"
    const expectedModel = agent.model ?? (await this.getDefaultModel().catch(() => undefined))
    const actualModel = session.model === undefined
      ? undefined
      : {
          providerID: session.model.providerID,
          id: session.model.id,
          ...(session.model.variant === undefined ? {} : { variant: session.model.variant }),
        }
    if (!sameModel(expectedModel, actualModel)) return "incompatible"
    if (session.metadata?.continuityKey !== input.metadata.continuityKey) return "incompatible"

    let permissions: readonly unknown[]
    try {
      permissions = await this.ctx.permission.list({ sessionID: input.ref })
    } catch {
      return "unknown"
    }
    if (permissions.length > 0) return "active"

    const idle = session.time?.idle === undefined ? undefined : epoch(session.time.idle)
    const busy = session.time?.busy === undefined ? undefined : epoch(session.time.busy)
    if (busy !== undefined && (idle === undefined || busy > idle)) return "active"
    if (idle === undefined) return busy === undefined && session.outcome === undefined ? "unknown" : "active"
    if (session.outcome === "succeeded") return "reusable"
    if (session.outcome === "failed" || session.outcome === "interrupted") return "incompatible"
    return "unknown"
  }

  async submit(input: {
    session: SessionRef
    submission: string
    text: string
    metadata?: Record<string, string>
    workspace?: string
  }): Promise<void> {
    // Fail closed rather than starting an overlapping turn in a reused session.
    let session: OpenCodeSessionInfo
    try {
      session = await this.ctx.session.get({ sessionID: input.session })
    } catch (error) {
      throw new Error(`cannot confirm the native session is idle before submitting: ${
        error instanceof Error ? error.message : String(error)
      }`)
    }
    if (this.direct) await this.verifyDirectGraph(input.session, undefined, session)
    const idle = session.time?.idle === undefined ? undefined : epoch(session.time.idle)
    const busy = session.time?.busy === undefined ? undefined : epoch(session.time.busy)
    if (busy !== undefined && (idle === undefined || busy > idle)) {
      throw new Error("OpenCode session already has a running turn")
    }
    if (idle === undefined) {
      if (busy !== undefined || session.outcome !== undefined) {
        throw new Error("OpenCode session state is unknown; refusing to start a duplicate turn")
      }
    } else if (session.outcome !== "succeeded") {
      throw new Error("OpenCode session is not in a reusable terminal state")
    }
    await this.ctx.session.prompt({
      sessionID: input.session,
      id: input.submission,
      text: input.text,
      ...(input.metadata === undefined ? {} : { metadata: input.metadata }),
    })
  }

  async inspect(sessionID: SessionRef): Promise<ExecutionSnapshot> {
    const session = await this.ctx.session.get({ sessionID })
    const idle = session.time?.idle === undefined ? undefined : epoch(session.time.idle)
    const busy = session.time?.busy === undefined ? undefined : epoch(session.time.busy)
    const running = idle === undefined || (busy !== undefined && busy > idle)
    const state =
      running
        ? "running"
        : session.outcome === "succeeded"
          ? "succeeded"
          : session.outcome === "failed"
            ? "failed"
            : session.outcome === "interrupted"
              ? "interrupted"
              : "unknown"

    const messages = await this.ctx.session.context({ sessionID }).catch(() => [])
    const normalized = normalizeMessages(messages)
    const submission = latestSubmission(normalized)
    const accountingAvailable = hasProviderAccounting(session)
    const snapshot: ExecutionSnapshot = {
      sessionRef: session.id,
      state,
      ...(submission === undefined ? {} : { submission }),
      // A running session only exposes a partial snapshot. Terminal accounting is
      // complete only when the provider actually returned final totals. Missing
      // totals are omitted rather than reported as confirmed zero usage.
      ...(accountingAvailable
        ? { usage: usageFromSession(session as unknown as Parameters<typeof usageFromSession>[0], !running) }
        : {}),
      ...(running ? {} : { finishedAt: idle }),
    }
    if (running) return snapshot

    const error = session.outcome === "failed" || session.outcome === "interrupted" ? latestIdle(normalized)?.error : undefined
    const retryable = [408, 429, 500, 502, 503, 504].includes(error?.status ?? 0) || error?.retryAfterMs !== undefined
    const summary = assistantSummary(normalized)
    return {
      ...snapshot,
      audit: auditFromMessages(normalized),
      ...(summary === undefined ? {} : { summary }),
      ...(error === undefined ? {} : { error: {
        message: error.message, type: error.type,
        ...(retryable ? { retryAfterMs: Math.max(0, error.retryAfterMs ?? 5_000) } : {}),
      } }),
      ...(session.outcome === "interrupted" ? { interruption: {
        cause: retryable ? "transient_provider_failure" as const : "interrupted" as const,
        retryable,
        message: error?.message ?? "native session was interrupted",
        ...(error === undefined ? {} : { type: error.type }),
        ...(retryable ? { retryAfterMs: Math.max(0, error?.retryAfterMs ?? 5_000) } : {}),
      } } : {}),
    }
  }

  async pendingPermissions(sessionID: SessionRef): Promise<PendingPermissions> {
    try {
      const requests = await this.ctx.permission.list({ sessionID })
      const items = requests.map((request) => ({
        requestID: request.id,
        action: request.action,
        resources: [...request.resources],
        ...(request.message === undefined ? {} : { message: request.message }),
      }))
      return items.length === 0 ? { state: "none" } : { state: "pending", items }
    } catch {
      return { state: "unknown" }
    }
  }

  async cancel(sessionID: SessionRef): Promise<boolean> {
    const result = await this.ctx.session.interrupt({ sessionID, resume: false })
    return result.interrupted
  }

  observeSessionChanges(listener: (session: SessionRef) => void): () => void {
    const subscribe = this.ctx.event?.subscribe
    if (typeof subscribe !== "function") return () => undefined
    const controller = new AbortController()
    const directory = this.workspaceOverride ?? this.ctx.location?.directory
    const run = async () => {
      try {
        const events = subscribe.call(this.ctx.event, {
          types: [...SESSION_CHANGE_EVENTS],
          signal: controller.signal,
        })
        for await (const event of events) {
          if (controller.signal.aborted) break
          const record = event as unknown as { location?: { directory?: unknown } }
          if (directory !== undefined && record.location?.directory !== undefined && record.location.directory !== directory) continue
          const session = sessionChangeID(event)
          if (session !== undefined) {
            try { listener(session) } catch { /* Hint listeners must not disrupt native handling. */ }
          }
        }
      } catch {
        // Subscription failures fall back to the engine's bounded polling.
      }
    }
    void run()
    return () => controller.abort()
  }

  async submissionState(sessionID: SessionRef, submission: string): Promise<SubmissionState> {
    const messages = await this.ctx.session.context({ sessionID }).catch(() => undefined)
    if (messages === undefined) return "unknown"
    if ((messages as unknown as SessionMessage[]).some((message) => message.type === "user" && message.id === submission)) return "admitted"
    // An accepted prompt can still be queued and absent from the transcript.
    return "unknown"
  }

  completionInstruction(): string {
    return [
      "When you are finished, call the `flowgraph_report` tool exactly once with:",
      "   {",
      '     "outcome": "<outcome>",',
      '     "summary": "<concise summary of what you did or found>",',
      '     "feedback": "<actionable feedback for the next node, or empty>",',
      '     "evidence": [{ "kind": "file|command|url|note", "value": "<short reference>" }]',
      "   }",
    ].join("\n")
  }

}
