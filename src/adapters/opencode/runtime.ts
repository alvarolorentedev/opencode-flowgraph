import { randomUUID } from "node:crypto"
import { Agent, Plugin } from "@opencode/plugin"
import type { AgentDescriptor } from "../../workflow/validator.js"
import type {
  ExecutionSnapshot,
  HarnessAdapter,
  HarnessCapabilities,
  PendingPermissions,
  SessionRef,
  SubmissionState,
} from "../../execution/harness.js"
import { auditFromMessages, hasProviderAccounting, latestIdle, usageFromSession } from "./results.js"
import type { SessionMessage } from "./types.js"

export type OpenCodePluginContext = Parameters<Parameters<typeof Plugin.define>[0]["setup"]>[0]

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

  constructor(private readonly ctx: OpenCodePluginContext) {
    this.capabilities = {
      id: "opencode",
      displayName: "OpenCode",
      version: ctx.app.version,
      agents: { discovery: "native" },
      sessions: { runScope: true, adoptLegacyRuns: true },
      results: { mechanism: "native_tool", corrections: true },
      // shortcut: pending requests surviving a restart is unproven without a real binary; upgrade to true once verified.
      permissions: { survivesRestart: false, approval: "native" },
      security: {
        nativePermissions: true,
        // Known file tools are intercepted; shell commands are inspected heuristically, not sandboxed.
        protectedPaths: "best_effort",
        // The tool hook only rejects background work unless the option opts out.
        backgroundWork: ctx.options.allowBackgroundWork === true ? "unobservable" : "blocked",
      },
      usage: { tokens: true, cost: true },
      audit: true,
    }
  }

  private async getDefaultModel(): Promise<{ providerID: string; id: string } | undefined> {
    const result = (await this.ctx.model.default()) as unknown
    const model = result && typeof result === "object" && "data" in result ? result.data : result
    if (!model || typeof model !== "object") return undefined
    const record = model as { providerID?: unknown; id?: unknown; modelID?: unknown }
    const id = typeof record.id === "string" ? record.id : typeof record.modelID === "string" ? record.modelID : undefined
    if (typeof record.providerID !== "string" || id === undefined) return undefined
    return { providerID: record.providerID, id }
  }

  async listAgents(): Promise<AgentDescriptor[]> {
    const [result, defaultModel] = await Promise.all([
      this.ctx.agent.list(),
      this.getDefaultModel().catch(() => undefined),
    ])
    return result.data.map((agent) => descriptor(agent, defaultModel !== undefined))
  }

  async resolveAgent(agentID: string): Promise<AgentDescriptor | undefined> {
    return (await this.listAgents()).find((agent) => agent.id === agentID)
  }

  reserveSessionRef(): SessionRef | undefined {
    if (!/^v?2\.(?:3\.2|4\.4)$/u.test(this.ctx.app.version)) return
    return `ses_${randomUUID().replaceAll("-", "")}`
  }

  private async coordinatorModel(): Promise<ModelRef | undefined> {
    const model = modelOption(this.ctx.options.coordinatorModel)
    if (model === undefined) {
      if (this.ctx.options.coordinatorModel !== undefined) {
        console.warn("flowgraph: coordinatorModel must be a provider/model string or a model object; ignoring it.")
      }
      return undefined
    }
    try {
      const available = (await this.ctx.model.list()).data.some(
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
  }): Promise<{ ref: SessionRef }> {
    const model = await this.coordinatorModel()
    const session = await this.ctx.session.create({
      ...(input.ref === undefined ? {} : { id: input.ref as never }),
      ...(input.title === undefined ? {} : { title: input.title }),
      metadata: input.metadata,
      ...(model === undefined ? {} : { model }),
    })
    this.verifyCreatedSession(session, input)
    return { ref: session.id }
  }

  async createSession(input: {
    ref?: SessionRef
    agentRef: string
    title?: string
    metadata: Record<string, string>
    parent?: SessionRef
  }): Promise<{ ref: SessionRef }> {
    const agent = await this.resolveAgent(input.agentRef)
    if (!agent) throw new Error(`agent "${input.agentRef}" is unavailable`)
    if (agent.selectable === false) {
      throw new Error(agent.reason?.message ?? `agent "${input.agentRef}" is not selectable`)
    }
    const model = agent.model ?? (await this.getDefaultModel())
    const available =
      model !== undefined &&
      (await this.ctx.model.list()).data.some(
        (candidate) => candidate.providerID === model.providerID && candidate.id === model.id,
      )
    const session = await this.ctx.session.create({
      ...(input.ref === undefined ? {} : { id: input.ref as never }),
      ...(input.parent === undefined ? {} : { parentID: input.parent as never }),
      agent: Agent.ID.make(input.agentRef),
      ...(input.title === undefined ? {} : { title: input.title }),
      // Keep native parent/child grouping for navigation and conservative restart
      // recovery. OpenCode has no supported way to stop a child completion from
      // waking its parent, so the run scope's optional coordinatorModel controls
      // that turn instead.
      metadata:
        input.parent === undefined ? input.metadata : { ...input.metadata, runSessionID: input.parent },
      // Leave unavailable models unset so OpenCode can use its normal model fallback.
      ...(available && model !== undefined ? { model } : {}),
    })
    this.verifyCreatedSession(session, input)
    return { ref: session.id }
  }

  private verifyCreatedSession(
    session: Awaited<ReturnType<OpenCodePluginContext["session"]["create"]>>,
    input: { ref?: SessionRef; metadata: Record<string, string>; parent?: SessionRef },
  ): void {
    if (input.ref === undefined) return
    if (session.id !== input.ref || session.location.directory !== this.ctx.location.directory ||
        session.parentID !== input.parent ||
        Object.entries(input.metadata).some(([key, value]) => session.metadata?.[key] !== value)) {
      throw new Error("OpenCode returned a session outside the reserved execution identity")
    }
  }

  async recoverSession(input: { ref: SessionRef; metadata: Record<string, string>; parent?: SessionRef }): Promise<"created" | "missing" | "unknown"> {
    let session: Awaited<ReturnType<OpenCodePluginContext["session"]["get"]>>
    try {
      session = await this.ctx.session.get({ sessionID: input.ref as never })
    } catch (error) {
      const { _tag, type, status, statusCode } = (error ?? {}) as { _tag?: string; type?: string; status?: number; statusCode?: number }
      return status === 404 || statusCode === 404 ||
        [_tag, type].some((tag) => tag === "SessionNotFound" || tag === "SessionNotFoundError") ? "missing" : "unknown"
    }
    this.verifyCreatedSession(session, input)
    return "created"
  }

  async submit(input: {
    session: SessionRef
    submission: string
    text: string
    metadata?: Record<string, string>
  }): Promise<void> {
    await this.ctx.session.prompt({
      sessionID: input.session as never,
      id: input.submission as never,
      text: input.text,
      ...(input.metadata === undefined ? {} : { metadata: input.metadata }),
    })
  }

  async inspect(sessionID: SessionRef): Promise<ExecutionSnapshot> {
    const session = await this.ctx.session.get({ sessionID: sessionID as never })
    const idle = session.time.idle === undefined ? undefined : epoch(session.time.idle)
    const busy = session.time.busy === undefined ? undefined : epoch(session.time.busy)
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

    const accountingAvailable = hasProviderAccounting(session)
    const snapshot: ExecutionSnapshot = {
      sessionRef: session.id,
      state,
      // A running session only exposes a partial snapshot. Terminal accounting is
      // complete only when the provider actually returned final totals. Missing
      // totals are omitted rather than reported as confirmed zero usage.
      ...(accountingAvailable ? { usage: usageFromSession(session, !running) } : {}),
      ...(running ? {} : { finishedAt: idle }),
    }
    if (running) return snapshot

    const messages = await this.ctx.session.context({ sessionID: sessionID as never }).catch(() => [])
    const normalized = (messages as unknown as SessionMessage[]).map((message) => ({
      ...message,
      time: { ...message.time, created: epoch(message.time?.created) },
    }))
    const error = session.outcome === "failed" ? latestIdle(normalized)?.error : undefined
    return {
      ...snapshot,
      audit: auditFromMessages(normalized),
      ...(error === undefined ? {} : { error: {
        message: error.message, type: error.type,
        ...([408, 429, 500, 502, 503, 504].includes(error.status ?? 0)
          ? { retryAfterMs: Math.max(0, error.retryAfterMs ?? 5_000) } : {}),
      } }),
    }
  }

  async pendingPermissions(sessionID: SessionRef): Promise<PendingPermissions> {
    try {
      const requests = await this.ctx.permission.list({ sessionID: sessionID as never })
      const items = requests.map((request) => ({
        requestID: request.id,
        action: request.action,
        resources: request.resources,
        ...(request.message === undefined ? {} : { message: request.message }),
      }))
      return items.length === 0 ? { state: "none" } : { state: "pending", items }
    } catch {
      return { state: "unknown" }
    }
  }

  async cancel(sessionID: SessionRef): Promise<boolean> {
    const result = await this.ctx.session.interrupt({ sessionID: sessionID as never, resume: false })
    return result.interrupted
  }

  observeSessionChanges(listener: (session: SessionRef) => void): () => void {
    const subscribe = this.ctx.event?.subscribe
    if (typeof subscribe !== "function") return () => undefined
    const controller = new AbortController()
    const directory = this.ctx.location?.directory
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
    const messages = await this.ctx.session.context({ sessionID: sessionID as never }).catch(() => undefined)
    if (messages === undefined) return "unknown"
    if (messages.some((message) => message.type === "user" && message.id === submission)) return "admitted"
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


