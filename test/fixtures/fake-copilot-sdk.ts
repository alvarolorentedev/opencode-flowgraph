import type { CopilotSdk } from "../../src/adapters/copilot/sdk.js"

export type FakeAgentInfo = {
  id?: string
  name?: string
  displayName?: string
  description?: string
  path?: string
  source?: string
  userInvocable?: boolean
  tools?: string[]
  model?: string
  models?: string[]
  modelPolicy?: string
  reasoningEffort?: string
  mcpServers?: Record<string, unknown>
  skills?: string[]
  prompt?: string
  hooks?: Record<string, Record<string, unknown>[]>
}

export type FakeEvent = {
  type: string
  id?: string
  timestamp?: string
  agentId?: string
  ephemeral?: boolean
  data?: Record<string, any>
}

export type FakeTool = {
  name: string
  description?: string
  parameters?: unknown
  skipPermission?: boolean
  handler?: (args: unknown, invocation: { sessionId: string; toolCallId: string; toolName?: string; agentId?: string }) => Promise<unknown> | unknown
}

export type FakeSendContext = {
  session: FakeSession
  options: { prompt: string; clientTurnId?: string }
  messageId: string
  emit: (event: Omit<FakeEvent, "timestamp"> & { timestamp?: string }, delayMs?: number) => void
}

export type FakeRuntimeConfig = {
  auth?: { isAuthenticated: boolean; statusMessage?: string; login?: string; authType?: string }
  authError?: Error
  startError?: Error
  discoveryAvailable?: boolean
  discoveryAgents?: FakeAgentInfo[]
  discoveryError?: Error
  skills?: Array<{ name: string; path?: string; enabled?: boolean }>
  createSessionError?: Error
  resumeSessionError?: Error | ((sessionId: string) => Error)
  getMetadataError?: Error
  listSessionsError?: Error
  sendError?: Error | ((session: FakeSession, options: { prompt: string; clientTurnId?: string }) => Error)
  eventsError?: Error
  pendingPermissionsError?: Error
  handlePermissionError?: Error | ((requestId: string) => Error)
  pendingRequests?: Array<{ requestId: string; request: Record<string, any> }> | ((session: FakeSession) => Array<{ requestId: string; request: Record<string, any> }>)
  metrics?: Record<string, any>
  metricsError?: Error
  abortFails?: boolean
  abortWithoutIdle?: boolean
  onSend?: (context: FakeSendContext) => Promise<void> | void
  autoSend?: boolean
  now?: () => number
}

export type FakePersistedSession = {
  sessionId: string
  config: Record<string, any>
  workingDirectory?: string
  events: FakeEvent[]
  sent: Array<{ prompt: string; clientTurnId?: string; messageId: string }>
  currentAgent: { id?: string; name: string } | null
  pendingRequests: Array<{ requestId: string; request: Record<string, any> }>
  resolvedPermissionIds: Set<string>
  aborted: boolean
}

export type FakeCopilotPersistence = {
  sessions: Map<string, FakePersistedSession>
  messageCounter: number
  sessionCounter: number
}

export type FakeCopilotRuntime = {
  config: FakeRuntimeConfig
  persistence: FakeCopilotPersistence
  clientOptions: Array<Record<string, unknown>>
  createdConfigs: Array<Record<string, any>>
  resumedConfigs: Array<{ sessionId: string; config: Record<string, any> }>
  permissionDecisions: Array<{ sessionId: string; requestId: string; result: unknown }>
  sends: Array<{ sessionId: string; prompt: string; clientTurnId?: string }>
  sessions: Map<string, FakeSession>
  startCalls: number
  stopCalls: number
  forceStopCalls: number
  authChecks: number
  selectedAgents: Array<{ sessionId: string; name: string }>
  timers: Set<ReturnType<typeof setTimeout>>
  update(patch: Partial<FakeRuntimeConfig>): void
}

export type FakeSession = {
  sessionId: string
  config: Record<string, any>
  events: FakeEvent[]
  listeners: Set<(event: FakeEvent) => void>
  sent: Array<{ prompt: string; clientTurnId?: string; messageId: string }>
  currentAgent: { id?: string; name: string } | null
  pendingRequests: Array<{ requestId: string; request: Record<string, any> }>
  disconnected: boolean
  aborted: boolean
  emit(event: Omit<FakeEvent, "timestamp"> & { timestamp?: string }, delayMs?: number): void
  on(handler: (event: FakeEvent) => void): () => void
  send(options: { prompt: string; clientTurnId?: string }): Promise<string>
  abort(): Promise<void>
  disconnect(): Promise<void>
  getEvents(): Promise<FakeEvent[]>
  rpc: {
    agent: {
      select(input: { name: string }): Promise<{ agent: { id?: string; name: string } }>
      getCurrent(): Promise<{ agent: { id?: string; name: string } | null }>
      deselect(): Promise<void>
    }
    permissions: {
      pendingRequests(): Promise<{ items: Array<{ requestId: string; request: Record<string, any> }> }>
      handlePendingPermissionRequest(input: { requestId: string; result: unknown }): Promise<{ success: boolean }>
    }
    model: {
      getCurrent(): Promise<{ modelId?: string }>
    }
    usage: {
      getMetrics(): Promise<Record<string, any>>
    }
  }
  tool(name: string): FakeTool | undefined
}

function isPersistedEvent(event: FakeEvent): boolean {
  if (event.ephemeral === true) return false
  return event.type !== "session.idle" &&
    event.type !== "assistant.usage" &&
    event.type !== "session.resume" &&
    event.type !== "session.background_tasks_changed"
}

class FakeSessionView implements FakeSession {
  readonly listeners = new Set<(event: FakeEvent) => void>()
  disconnected = false
  readonly rpc: FakeSession["rpc"]

  constructor(
    private readonly runtime: FakeCopilotRuntime,
    private readonly persisted: FakePersistedSession,
    public config: Record<string, any>,
  ) {
    const customAgents = Array.isArray(config.customAgents)
      ? config.customAgents as Array<{ name?: string; id?: string }>
      : []
    this.rpc = {
      agent: {
        select: async (input) => {
          const found = customAgents.find((agent) => agent.name === input.name || agent.id === input.name)
          if (!found) throw new Error(`unknown custom agent: ${input.name}`)
          this.persisted.currentAgent = { ...(found.id === undefined ? {} : { id: found.id }), name: String(found.name ?? input.name) }
          this.runtime.selectedAgents.push({ sessionId: this.sessionId, name: this.persisted.currentAgent.name })
          return { agent: { ...this.persisted.currentAgent } }
        },
        getCurrent: async () => ({ agent: this.persisted.currentAgent ? { ...this.persisted.currentAgent } : null }),
        deselect: async () => { this.persisted.currentAgent = null },
      },
      permissions: {
        pendingRequests: async () => {
          if (this.runtime.config.pendingPermissionsError) throw this.runtime.config.pendingPermissionsError
          const configured = typeof this.runtime.config.pendingRequests === "function"
            ? this.runtime.config.pendingRequests(this)
            : this.runtime.config.pendingRequests ?? []
          const items = new Map<string, { requestId: string; request: Record<string, any> }>()
          for (const item of [...this.persisted.pendingRequests, ...configured]) {
            if (!this.persisted.resolvedPermissionIds.has(item.requestId)) items.set(item.requestId, item)
          }
          return { items: [...items.values()] }
        },
        handlePendingPermissionRequest: async (input) => {
          const error = typeof this.runtime.config.handlePermissionError === "function"
            ? this.runtime.config.handlePermissionError(input.requestId)
            : this.runtime.config.handlePermissionError
          if (error) throw error
          this.runtime.permissionDecisions.push({
            sessionId: this.sessionId,
            requestId: input.requestId,
            result: input.result,
          })
          const configured = typeof this.runtime.config.pendingRequests === "function"
            ? this.runtime.config.pendingRequests(this)
            : this.runtime.config.pendingRequests ?? []
          const exists = this.persisted.pendingRequests.some((item) => item.requestId === input.requestId) ||
            configured.some((item) => item.requestId === input.requestId)
          if (!exists || this.persisted.resolvedPermissionIds.has(input.requestId)) return { success: false }
          this.persisted.resolvedPermissionIds.add(input.requestId)
          this.persisted.pendingRequests = this.persisted.pendingRequests.filter((item) => item.requestId !== input.requestId)
          this.emit({ type: "permission.completed", data: { requestId: input.requestId } }, -1)
          return { success: true }
        },
      },
      model: {
        getCurrent: async () => ({
          ...(typeof (this.config.model ?? this.persisted.config.model) === "string"
            ? { modelId: String(this.config.model ?? this.persisted.config.model) }
            : {}),
        }),
      },
      usage: {
        getMetrics: async () => {
          if (this.runtime.config.metricsError) throw this.runtime.config.metricsError
          if (this.runtime.config.metrics !== undefined) return this.runtime.config.metrics
          throw new Error("usage metrics unavailable")
        },
      },
    }
  }

  get sessionId(): string { return this.persisted.sessionId }
  get events(): FakeEvent[] { return this.persisted.events }
  get sent(): Array<{ prompt: string; clientTurnId?: string; messageId: string }> { return this.persisted.sent }
  get currentAgent(): { id?: string; name: string } | null { return this.persisted.currentAgent }
  set currentAgent(value: { id?: string; name: string } | null) { this.persisted.currentAgent = value }
  get pendingRequests(): Array<{ requestId: string; request: Record<string, any> }> { return this.persisted.pendingRequests }
  set pendingRequests(value: Array<{ requestId: string; request: Record<string, any> }>) { this.persisted.pendingRequests = value }
  get aborted(): boolean { return this.persisted.aborted }
  set aborted(value: boolean) { this.persisted.aborted = value }

  emit(event: Omit<FakeEvent, "timestamp"> & { timestamp?: string }, delayMs = 0): void {
    const full: FakeEvent = {
      ...event,
      timestamp: event.timestamp ?? new Date(this.runtime.config.now?.() ?? Date.now()).toISOString(),
    }
    const dispatch = () => {
      if (this.disconnected) return
      if (isPersistedEvent(full)) {
        this.persisted.events.push(full)
        if (full.type === "permission.requested" && typeof full.data?.requestId === "string") {
          const request = full.data.promptRequest ?? full.data.permissionRequest ?? {}
          if (!this.persisted.pendingRequests.some((item) => item.requestId === full.data!.requestId)) {
            this.persisted.pendingRequests.push({ requestId: full.data.requestId, request })
          }
          this.persisted.resolvedPermissionIds.delete(full.data.requestId)
        }
        if (full.type === "permission.completed" && typeof full.data?.requestId === "string") {
          this.persisted.pendingRequests = this.persisted.pendingRequests.filter((item) => item.requestId !== full.data!.requestId)
        }
      }
      for (const listener of [...this.listeners]) listener(full)
    }
    if (delayMs < 0) {
      dispatch()
      return
    }
    if (delayMs === 0) {
      queueMicrotask(dispatch)
      return
    }
    const timer = setTimeout(() => {
      this.runtime.timers.delete(timer)
      dispatch()
    }, delayMs)
    timer.unref?.()
    this.runtime.timers.add(timer)
  }

  on(handler: (event: FakeEvent) => void): () => void {
    this.listeners.add(handler)
    return () => { this.listeners.delete(handler) }
  }

  async send(options: { prompt: string; clientTurnId?: string }): Promise<string> {
    if (this.runtime.config.sendError) {
      throw typeof this.runtime.config.sendError === "function"
        ? this.runtime.config.sendError(this, options)
        : this.runtime.config.sendError
    }
    const messageId = `msg_fake_${++this.runtime.persistence.messageCounter}`
    this.persisted.sent.push({
      prompt: options.prompt,
      ...(options.clientTurnId === undefined ? {} : { clientTurnId: options.clientTurnId }),
      messageId,
    })
    this.runtime.sends.push({
      sessionId: this.sessionId,
      prompt: options.prompt,
      ...(options.clientTurnId === undefined ? {} : { clientTurnId: options.clientTurnId }),
    })
    if (this.runtime.config.onSend) {
      await this.runtime.config.onSend({
        session: this,
        options,
        messageId,
        emit: (event, delayMs) => this.emit(event, delayMs),
      })
    } else if (this.runtime.config.autoSend !== false) {
      this.emit({
        type: "user.message",
        data: { clientTurnId: options.clientTurnId, messageId, content: options.prompt },
      })
    }
    return messageId
  }

  async abort(): Promise<void> {
    if (this.runtime.config.abortFails) throw new Error("abort rejected")
    this.persisted.aborted = true
    this.emit({ type: "abort", data: { reason: "user_abort" } }, -1)
    if (!this.runtime.config.abortWithoutIdle) {
      this.emit({ type: "session.idle", data: { aborted: true } }, -1)
    }
  }

  async disconnect(): Promise<void> {
    this.disconnected = true
    this.listeners.clear()
  }

  async getEvents(): Promise<FakeEvent[]> {
    if (this.runtime.config.eventsError) throw this.runtime.config.eventsError
    return this.persisted.events.map((event) => ({ ...event }))
  }

  tool(name: string): FakeTool | undefined {
    const toolList = Array.isArray(this.config.tools) ? this.config.tools as FakeTool[] : []
    return toolList.find((tool) => tool.name === name)
  }
}

export function createFakeCopilotSdk(
  initial: FakeRuntimeConfig = {},
  options: { persistence?: FakeCopilotPersistence } = {},
): { sdk: CopilotSdk; runtime: FakeCopilotRuntime } {
  const persistence: FakeCopilotPersistence = options.persistence ?? {
    sessions: new Map(),
    messageCounter: 0,
    sessionCounter: 0,
  }
  const runtime: FakeCopilotRuntime = {
    config: { auth: { isAuthenticated: true, login: "tester" }, discoveryAvailable: true, discoveryAgents: [], ...initial },
    persistence,
    clientOptions: [],
    createdConfigs: [],
    resumedConfigs: [],
    permissionDecisions: [],
    sends: [],
    sessions: new Map(),
    startCalls: 0,
    stopCalls: 0,
    forceStopCalls: 0,
    authChecks: 0,
    selectedAgents: [],
    timers: new Set(),
    update(patch) {
      Object.assign(runtime.config, patch)
    },
  }

  function createView(persisted: FakePersistedSession, config: Record<string, any>): FakeSessionView {
    const view = new FakeSessionView(runtime, persisted, config)
    runtime.sessions.set(persisted.sessionId, view)
    return view
  }

  function metadataFor(persisted: FakePersistedSession) {
    const startTime = persisted.config.startTime ? new Date(persisted.config.startTime) : new Date(0)
    return {
      sessionId: persisted.sessionId,
      startTime,
      modifiedTime: new Date(runtime.config.now?.() ?? Date.now()),
      isRemote: false,
      ...(persisted.workingDirectory === undefined
        ? {}
        : { context: { workingDirectory: persisted.workingDirectory } }),
    }
  }

  class FakeCopilotClient {
    private started = false
    constructor(options: Record<string, unknown>) {
      runtime.clientOptions.push(options)
    }
    async start() {
      runtime.startCalls += 1
      if (runtime.config.startError) throw runtime.config.startError
      this.started = true
    }
    async stop() {
      runtime.stopCalls += 1
      this.started = false
      for (const timer of runtime.timers) clearTimeout(timer)
      runtime.timers.clear()
      for (const session of runtime.sessions.values()) {
        session.disconnected = true
        session.listeners.clear()
      }
      return []
    }
    async forceStop() {
      runtime.forceStopCalls += 1
      for (const timer of runtime.timers) clearTimeout(timer)
      runtime.timers.clear()
      for (const session of runtime.sessions.values()) {
        session.disconnected = true
        session.listeners.clear()
      }
    }
    async getAuthStatus() {
      runtime.authChecks += 1
      if (runtime.config.authError) throw runtime.config.authError
      return runtime.config.auth ?? { isAuthenticated: false }
    }
    get rpc() {
      return {
        agents: runtime.config.discoveryAvailable === false ? undefined : {
          discover: async (_input?: { projectPaths?: string[] }) => {
            if (runtime.config.discoveryError) throw runtime.config.discoveryError
            return { agents: runtime.config.discoveryAgents ?? [] }
          },
        },
        skills: {
          discover: async (_input?: { projectPaths?: string[] }) => ({ skills: runtime.config.skills ?? [] }),
        },
      }
    }
    async createSession(config: Record<string, any>) {
      if (runtime.config.createSessionError) throw runtime.config.createSessionError
      const sessionId = typeof config.sessionId === "string" && config.sessionId.length > 0
        ? config.sessionId
        : `fake_session_${++persistence.sessionCounter}`
      if (persistence.sessions.has(sessionId)) throw new Error(`session already exists: ${sessionId}`)
      runtime.createdConfigs.push(config)
      const customAgents = Array.isArray(config.customAgents)
        ? config.customAgents as Array<{ name?: string; id?: string }>
        : []
      const initialAgent = typeof config.agent === "string" && config.agent.length > 0
        ? { id: customAgents.find((agent) => agent.name === config.agent)?.id ?? config.agent, name: config.agent }
        : null
      const persisted: FakePersistedSession = {
        sessionId,
        config,
        ...(typeof config.workingDirectory === "string" ? { workingDirectory: config.workingDirectory } : {}),
        events: [],
        sent: [],
        currentAgent: initialAgent,
        pendingRequests: [],
        resolvedPermissionIds: new Set(),
        aborted: false,
      }
      persistence.sessions.set(sessionId, persisted)
      return createView(persisted, config)
    }
    async resumeSession(sessionId: string, config: Record<string, any>) {
      if (runtime.config.resumeSessionError) {
        throw typeof runtime.config.resumeSessionError === "function"
          ? runtime.config.resumeSessionError(sessionId)
          : runtime.config.resumeSessionError
      }
      const persisted = persistence.sessions.get(sessionId)
      if (!persisted) throw new Error(`Session not found: ${sessionId}`)
      runtime.resumedConfigs.push({ sessionId, config })
      return createView(persisted, config)
    }
    async getSessionMetadata(sessionId: string) {
      if (runtime.config.getMetadataError) throw runtime.config.getMetadataError
      const persisted = persistence.sessions.get(sessionId)
      return persisted ? metadataFor(persisted) : undefined
    }
    async listSessions() {
      if (runtime.config.listSessionsError) throw runtime.config.listSessionsError
      return [...persistence.sessions.values()].map(metadataFor)
    }
  }

  const sdk = {
    CopilotClient: FakeCopilotClient,
    defineTool: (name: string, config: Record<string, any>): FakeTool => ({ name, ...config }),
  } as unknown as CopilotSdk
  return { sdk, runtime }
}
