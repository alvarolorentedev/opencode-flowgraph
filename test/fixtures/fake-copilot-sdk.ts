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
  sendError?: Error | ((session: FakeSession, options: { prompt: string; clientTurnId?: string }) => Error)
  eventsError?: Error
  pendingPermissionsError?: Error
  pendingRequests?: Array<{ requestId: string; request: Record<string, any> }> | ((session: FakeSession) => Array<{ requestId: string; request: Record<string, any> }>)
  abortFails?: boolean
  onSend?: (context: FakeSendContext) => Promise<void> | void
  autoSend?: boolean
  now?: () => number
}

export type FakeCopilotRuntime = {
  config: FakeRuntimeConfig
  clientOptions: Array<Record<string, unknown>>
  createdConfigs: Array<Record<string, any>>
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
    }
  }
  tool(name: string): FakeTool | undefined
}

function createFakeSession(runtime: FakeCopilotRuntime, messageIdPrefix: () => string): (config: Record<string, any>, sessionId: string) => FakeSession {
  return (config, sessionId) => {
    let counter = 0
    const toolList = Array.isArray(config.tools) ? config.tools as FakeTool[] : []
    const customAgents = Array.isArray(config.customAgents) ? config.customAgents as Array<{ name?: string; id?: string }> : []
    const initial = typeof config.agent === "string" && config.agent.length > 0
      ? { id: customAgents.find((agent) => agent.name === config.agent)?.id ?? config.agent, name: config.agent }
      : null
    const session: FakeSession = {
      sessionId,
      config,
      events: [],
      listeners: new Set(),
      sent: [],
      currentAgent: initial,
      pendingRequests: [],
      disconnected: false,
      aborted: false,
      emit(event, delayMs = 0) {
        const full: FakeEvent = { ...event, timestamp: event.timestamp ?? new Date(runtime.config.now?.() ?? Date.now()).toISOString() }
        const dispatch = () => {
          if (session.disconnected) return
          session.events.push(full)
          for (const listener of [...session.listeners]) listener(full)
          if (full.type === "permission.requested" && typeof full.data?.requestId === "string") {
            const request = full.data.promptRequest ?? full.data.permissionRequest ?? {}
            session.pendingRequests.push({ requestId: full.data.requestId, request })
          }
          if (full.type === "permission.completed" && typeof full.data?.requestId === "string") {
            session.pendingRequests = session.pendingRequests.filter((item) => item.requestId !== full.data!.requestId)
          }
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
          runtime.timers.delete(timer)
          dispatch()
        }, delayMs)
        timer.unref?.()
        runtime.timers.add(timer)
      },
      on(handler) {
        session.listeners.add(handler)
        return () => { session.listeners.delete(handler) }
      },
      async send(options) {
        if (runtime.config.sendError) {
          throw typeof runtime.config.sendError === "function" ? runtime.config.sendError(session, options) : runtime.config.sendError
        }
        const messageId = messageIdPrefix()
        session.sent.push({ prompt: options.prompt, ...(options.clientTurnId === undefined ? {} : { clientTurnId: options.clientTurnId }), messageId })
        runtime.sends.push({ sessionId, prompt: options.prompt, ...(options.clientTurnId === undefined ? {} : { clientTurnId: options.clientTurnId }) })
        if (runtime.config.onSend) {
          await runtime.config.onSend({ session, options, messageId, emit: (event, delayMs) => session.emit(event, delayMs) })
        } else if (runtime.config.autoSend !== false) {
          session.emit({
            type: "user.message",
            data: { clientTurnId: options.clientTurnId, messageId, content: options.prompt },
          })
        }
        return messageId
      },
      async abort() {
        if (runtime.config.abortFails) throw new Error("abort rejected")
        session.aborted = true
        session.emit({ type: "abort", data: { reason: "user_abort" } }, -1)
        session.emit({ type: "session.idle", data: { aborted: true } }, -1)
      },
      async disconnect() {
        session.disconnected = true
      },
      async getEvents() {
        if (runtime.config.eventsError) throw runtime.config.eventsError
        return [...session.events]
      },
      rpc: {
        agent: {
          async select(input) {
            const found = customAgents.find((agent) => agent.name === input.name || agent.id === input.name)
            if (!found) throw new Error(`unknown custom agent: ${input.name}`)
            session.currentAgent = { ...(found.id === undefined ? {} : { id: found.id }), name: String(found.name ?? input.name) }
            runtime.selectedAgents.push({ sessionId, name: session.currentAgent.name })
            return { agent: session.currentAgent }
          },
          async getCurrent() {
            return { agent: session.currentAgent }
          },
          async deselect() {
            session.currentAgent = null
          },
        },
        permissions: {
          async pendingRequests() {
            if (runtime.config.pendingPermissionsError) throw runtime.config.pendingPermissionsError
            const configured = typeof runtime.config.pendingRequests === "function"
              ? runtime.config.pendingRequests(session)
              : runtime.config.pendingRequests ?? []
            const items = new Map<string, { requestId: string; request: Record<string, any> }>()
            for (const item of [...session.pendingRequests, ...configured]) items.set(item.requestId, item)
            return { items: [...items.values()] }
          },
        },
      },
      tool(name) {
        return toolList.find((tool) => tool.name === name)
      },
    }
    return session
  }
}

export function createFakeCopilotSdk(initial: FakeRuntimeConfig = {}): { sdk: CopilotSdk; runtime: FakeCopilotRuntime } {
  const runtime: FakeCopilotRuntime = {
    config: { auth: { isAuthenticated: true, login: "tester" }, discoveryAvailable: true, discoveryAgents: [], ...initial },
    clientOptions: [],
    createdConfigs: [],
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
  let sessionCounter = 0
  let messageCounter = 0
  const makeSession = createFakeSession(runtime, () => `msg_fake_${++messageCounter}`)

  class FakeCopilotClient {
    private started = false
    constructor(options: Record<string, unknown>) {
      runtime.clientOptions.push(options)
      runtime.config = runtime.config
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
      for (const session of runtime.sessions.values()) session.disconnected = true
      return []
    }
    async forceStop() {
      runtime.forceStopCalls += 1
      for (const timer of runtime.timers) clearTimeout(timer)
      runtime.timers.clear()
      for (const session of runtime.sessions.values()) session.disconnected = true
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
        : `fake_session_${++sessionCounter}`
      runtime.createdConfigs.push(config)
      const session = makeSession(config, sessionId)
      runtime.sessions.set(sessionId, session)
      return session
    }
  }

  const sdk = {
    CopilotClient: FakeCopilotClient,
    defineTool: (name: string, config: Record<string, any>): FakeTool => ({ name, ...config }),
  } as unknown as CopilotSdk
  return { sdk, runtime }
}
