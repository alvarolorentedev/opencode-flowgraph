import { promises as fs } from "node:fs"
import path from "node:path"
import type {
  CopilotClient,
  CopilotSession,
  PermissionRequestResult,
  SessionConfig,
} from "@github/copilot-sdk"
import { NodeResultJsonSchema, NodeResultSchema } from "../../workflow/schema.js"
import { syntheticReportRef, type InvocationRegistry, type ReportIntake } from "../../execution/report-intake.js"
import type {
  ExecutionSnapshot,
  ExecutionState,
  HarnessAdapter,
  PendingPermissions,
  SessionRef,
  SubmissionState,
} from "../../execution/harness.js"
import type { PermissionSummary, ToolAudit, ToolAuditEntry, TurnAccounting, UsageEstimate } from "../../state/types.js"
import type { AgentDescriptor } from "../../workflow/validator.js"
import { PLUGIN_VERSION } from "../../version.js"
import { sha256 } from "../../util/hash.js"
import { mergeAudit, mergeUsage, reconcileUsage, zeroUsage } from "../../execution/results.js"
import { loadCopilotSdk, type CopilotSdk } from "./sdk.js"
import { createCopilotPermissionHandler, type CopilotPermissionPolicy } from "./permissions.js"
import { discoverProjectProfiles, profilesFromDiscoveredAgents, type CopilotProfile } from "./profiles.js"

export type CopilotHarnessOptions = {
  project: string
  intake: ReportIntake
  invocations: InvocationRegistry
  permissionPolicy?: CopilotPermissionPolicy
  sdk?: CopilotSdk
  loadSdk?: () => Promise<CopilotSdk>
  /** Contract-test capability variants only; production defaults to corrections=true. */
  corrections?: boolean
}

type RawEvent = {
  type?: string
  id?: string
  timestamp?: string
  agentId?: string
  data?: Record<string, any>
}

type UsageReceipt = {
  usage: UsageEstimate
  complete: boolean
  apiCallId?: string
}

type TurnRecord = {
  turnID: string
  submission: string
  startedAt: number
  finishedAt?: number
  terminal: boolean
  usageReceipts: Map<string, UsageReceipt>
  expectedCalls: Set<string>
  audit: Map<string, ToolAuditEntry>
  mutatingKeys: Set<string>
}

type PermissionRecord = PermissionSummary

type SessionRecord = {
  ref: string
  native: CopilotSession
  profile: CopilotProfile
  metadata: Record<string, string>
  state: ExecutionState
  activeTurn: boolean
  submission?: string
  messageId?: string
  currentTurnMessageId?: string
  consumed: boolean
  cancelRequested: boolean
  abortObserved: boolean
  finishedAt?: number
  error?: { message: string; type?: string; retryAfterMs?: number }
  admissions: Map<string, SubmissionState>
  uncertainSubmission?: string
  pendingPermissions: Map<string, PermissionRecord>
  subscribed: boolean
  unsubscribe?: () => void
  turns: Map<string, TurnRecord>
  currentTurn?: TurnRecord
}

const TERMINAL_STATES: ReadonlySet<ExecutionState> = new Set(["succeeded", "failed", "interrupted", "cancelled"])
const REPORT_TOOL = "flowgraph_report"

function messageOf(error: unknown, fallback = "unknown error"): string {
  if (error instanceof Error) return (error.message || fallback).slice(0, 1_000)
  if (typeof error === "string") return error.slice(0, 1_000)
  if (error && typeof error === "object") {
    const message = (error as { message?: unknown }).message
    if (typeof message === "string" && message.length > 0) return message.slice(0, 1_000)
  }
  return fallback
}

function boundedRef(value: string, prefix: string): string {
  if (value.length >= 1 && value.length <= 128) return value
  return `${prefix}${sha256(value)}`
}

function eventTime(event: RawEvent, fallback = Date.now()): number {
  if (typeof event.timestamp !== "string") return Math.trunc(fallback)
  const parsed = Date.parse(event.timestamp)
  return Number.isFinite(parsed) && parsed >= 0 ? Math.trunc(parsed) : Math.trunc(fallback)
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined
}

function safeSessionName(title: string | undefined): string | undefined {
  if (typeof title !== "string") return undefined
  const cleaned = title.replace(/[\u0000-\u001f\u007f"]/gu, " ").trim().slice(0, 100).trim()
  return cleaned.length > 0 ? cleaned : undefined
}

function isUnsupportedMethod(error: unknown): boolean {
  if (error && typeof error === "object") {
    const code = (error as { code?: unknown }).code
    if (code === -32601 || code === "METHOD_NOT_FOUND" || code === "UNSUPPORTED") return true
  }
  return /-32601|method not found|not supported|unsupported|unknown method|not implemented/iu.test(messageOf(error))
}

function isTerminal(state: ExecutionState): boolean {
  return TERMINAL_STATES.has(state)
}

function toolMutating(name: string, readOnly: unknown, fileEdits: unknown): boolean {
  if (readOnly === true) return false
  if (readOnly === false) return true
  if (Array.isArray(fileEdits) && fileEdits.length > 0) return true
  if (/(?:^|[_:-])(edit|write|create|delete|remove|move|rename|apply_patch|bash|shell|powershell|terminal|exec|run)(?:$|[_:-])/iu.test(name)) {
    return true
  }
  return false
}

function textField(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined
}

function summarizePermission(requestID: string, request: Record<string, any>): PermissionRecord {
  const kind = typeof request.kind === "string" && request.kind ? request.kind : "permission"
  const resources: string[] = []
  const add = (value: unknown) => {
    if (typeof value === "string" && value.trim().length > 0) resources.push(value.slice(0, 500))
  }
  let action = kind
  let message: string | undefined
  switch (kind) {
    case "shell":
    case "commands": {
      action = "shell"
      add(request.fullCommandText)
      add(request.command)
      const commands = Array.isArray(request.commands) ? request.commands : []
      if (resources.length === 0 && commands.length > 0) {
        add(typeof commands[0] === "string" ? commands[0] : commands[0]?.identifier ?? commands[0]?.fullCommandText)
      }
      message = textField(request.intention) ?? textField(request.warning)
      break
    }
    case "write":
      action = "write"
      add(request.fileName)
      add(request.resolvedPath)
      message = textField(request.intention)
      break
    case "read":
      action = "read"
      add(request.path)
      add(request.resolvedPath)
      message = textField(request.intention)
      break
    case "mcp":
      action = boundedRef(`mcp:${String(request.serverName ?? "mcp")}/${String(request.toolName ?? "tool")}`, "flowgraph:mcp:")
      add(request.serverName)
      add(request.toolName)
      message = textField(request.toolTitle)
      break
    case "url":
      action = "url"
      add(request.url)
      message = textField(request.intention)
      break
    case "memory":
      action = `memory${typeof request.action === "string" ? `:${request.action}` : ""}`
      add(request.fact)
      message = textField(request.subject)
      break
    case "custom-tool":
      action = boundedRef(`custom-tool:${String(request.toolName ?? "tool")}`, "flowgraph:tool:")
      add(request.toolName)
      message = textField(request.toolDescription)
      break
    case "hook":
      action = "hook"
      add(request.toolName)
      message = textField(request.hookMessage)
      break
    default:
      for (const key of ["path", "fileName", "url", "fullCommandText", "command", "toolName", "serverName", "operation", "extensionName"]) {
        add(request[key])
      }
      message = textField(request.intention) ?? textField(request.message)
  }
  return {
    requestID: boundedRef(requestID, "flowgraph:permission:"),
    action: (action || "permission").slice(0, 120),
    resources: [...new Set(resources)].slice(0, 20).map((item) => item.slice(0, 500)),
    ...(message === undefined ? {} : { message: message.slice(0, 500) }),
  }
}

export class CopilotHarness implements HarnessAdapter {
  private discoveryMode: "native" | "configured" = "configured"
  private readonly sessions = new Map<string, SessionRecord>()
  private readonly changeListeners = new Set<(session: SessionRef) => void>()
  private clientState?: Promise<{ client: CopilotClient; sdk: CopilotSdk }>
  private closed = false
  private readonly policy: CopilotPermissionPolicy

  constructor(private readonly input: CopilotHarnessOptions) {
    this.policy = input.permissionPolicy ?? "deny"
  }

  get capabilities() {
    return {
      id: "copilot",
      displayName: "GitHub Copilot",
      version: PLUGIN_VERSION,
      agents: { discovery: this.discoveryMode },
      sessions: { runScope: false, adoptLegacyRuns: false },
      results: { mechanism: "native_tool" as const, corrections: this.input.corrections ?? true },
      permissions: { survivesRestart: false, approval: "none" as const },
      security: { nativePermissions: true, protectedPaths: "none" as const, backgroundWork: "unobservable" as const },
      usage: { tokens: true, cost: false },
      audit: true,
    }
  }

  observeSessionChanges(listener: (session: SessionRef) => void): () => void {
    this.changeListeners.add(listener)
    return () => { this.changeListeners.delete(listener) }
  }

  private notifySession(ref: string): void {
    for (const listener of this.changeListeners) {
      try { listener(ref) } catch { /* Hints are not proof and must not disturb native handling. */ }
    }
  }

  private async canonicalProject(): Promise<string> {
    return await fs.realpath(this.input.project)
  }

  private async getClient(): Promise<{ client: CopilotClient; sdk: CopilotSdk }> {
    if (this.closed) throw new Error("Copilot adapter is closed")
    if (!this.clientState) {
      this.clientState = (async () => {
        const sdk = this.input.sdk ?? await (this.input.loadSdk ?? loadCopilotSdk)()
        if (!sdk || typeof sdk.CopilotClient !== "function") {
          throw new Error("The Copilot SDK did not expose CopilotClient")
        }
        const client = new sdk.CopilotClient({
          mode: "copilot-cli",
          useLoggedInUser: true,
          workingDirectory: await this.canonicalProject(),
        })
        try {
          await client.start()
        } catch (error) {
          try { await client.stop?.() } catch { /* best effort cleanup */ }
          throw new Error(`Could not start the Copilot runtime: ${messageOf(error)}`)
        }
        return { client, sdk }
      })()
      this.clientState.catch(() => { this.clientState = undefined })
    }
    return await this.clientState
  }

  private async requireAuth(): Promise<void> {
    const { client } = await this.getClient()
    let auth
    try {
      auth = await client.getAuthStatus()
    } catch (error) {
      throw new Error(`Could not verify GitHub Copilot authentication: ${messageOf(error)}`)
    }
    if (!auth || auth.isAuthenticated !== true) {
      const detail = auth?.statusMessage ? `: ${auth.statusMessage}` : ""
      const login = auth?.login ? ` (${auth.login})` : ""
      throw new Error(
        `GitHub Copilot is not authenticated${login}${detail}. ` +
          "Sign in with the existing Copilot CLI or GitHub CLI; FlowGraph does not store a second credential.",
      )
    }
  }

  private async listProfiles(): Promise<CopilotProfile[]> {
    const { client } = await this.getClient()
    const discover = client.rpc?.agents?.discover
    if (typeof discover !== "function") {
      this.discoveryMode = "configured"
      return await discoverProjectProfiles(await this.canonicalProject())
    }
    try {
      const result = await discover.call(client.rpc.agents, { projectPaths: [await this.canonicalProject()] })
      const profiles = await profilesFromDiscoveredAgents(
        ((result as { agents?: Parameters<typeof profilesFromDiscoveredAgents>[0] })?.agents ?? []),
        await this.canonicalProject(),
      )
      this.discoveryMode = "native"
      return profiles
    } catch (error) {
      if (!isUnsupportedMethod(error)) throw error
      this.discoveryMode = "configured"
      return await discoverProjectProfiles(await this.canonicalProject())
    }
  }

  async listAgents(): Promise<AgentDescriptor[]> {
    return (await this.listProfiles()).map((profile) => profile.descriptor)
  }

  async resolveAgent(agentRef: string): Promise<AgentDescriptor | undefined> {
    const profiles = await this.listProfiles()
    const matches = profiles.filter((profile) => profile.descriptor.id === agentRef || profile.selectName === agentRef)
    if (matches.length > 1) throw new Error(`ambiguous Copilot agent identity: "${agentRef}"`)
    return matches[0]?.descriptor
  }

  async createSession(input: {
    ref?: SessionRef
    agentRef: string
    title?: string
    metadata: Record<string, string>
    parent?: SessionRef
  }): Promise<{ ref: SessionRef }> {
    if (input.ref !== undefined && (input.ref.length < 1 || input.ref.length > 128)) {
      throw new Error("Copilot session reference must be 1-128 characters")
    }
    const profiles = await this.listProfiles()
    const matches = profiles.filter((profile) => profile.descriptor.id === input.agentRef || profile.selectName === input.agentRef)
    if (matches.length === 0) throw new Error(`Copilot agent "${input.agentRef}" was not found`)
    if (matches.length > 1) throw new Error(`ambiguous Copilot agent identity: "${input.agentRef}"`)
    const profile = matches[0]!
    if (!profile.descriptor.selectable) {
      throw new Error(profile.descriptor.reason?.message ?? `Copilot agent "${input.agentRef}" is not selectable`)
    }
    if (!profile.config.prompt.trim()) {
      throw new Error(`Copilot agent "${input.agentRef}" has no prompt and cannot be selected`)
    }
    const { client, sdk } = await this.getClient()
    await this.requireAuth()
    const project = await this.canonicalProject()
    const customAgents = profiles
      .filter((candidate) => candidate.descriptor.selectable && candidate.config.prompt.trim().length > 0)
      .map((candidate) => candidate.config)
    if (!customAgents.some((agent) => agent.name === profile.selectName)) customAgents.push(profile.config)
    const requiredSkills = new Set(customAgents.flatMap((agent) => agent.skills ?? []))
    let skillDirectories: string[] | undefined
    if (requiredSkills.size > 0) {
      const skillsRpc = (client.rpc as unknown as {
        skills?: { discover?: (input: { projectPaths: string[] }) => Promise<{ skills?: Array<{ name?: string; path?: string }> }> }
      })?.skills
      if (typeof skillsRpc?.discover !== "function") {
        throw new Error("Copilot agent requires skills but SDK skill discovery is unavailable")
      }
      const listed = await skillsRpc.discover({ projectPaths: [project] })
      const directories = new Set<string>()
      for (const skillName of requiredSkills) {
        const matches = (listed?.skills ?? []).filter((skill) => skill.name === skillName)
        const skillPath = matches.length === 1 && typeof matches[0]?.path === "string" ? matches[0].path : undefined
        if (!skillPath) {
          throw new Error(`Copilot agent requires skill "${skillName}", which was not uniquely discovered`)
        }
        const realPath = await fs.realpath(skillPath)
        const info = await fs.stat(realPath)
        if (!info.isFile()) throw new Error(`Copilot skill "${skillName}" is not a file: ${skillPath}`)
        directories.add(path.dirname(realPath))
      }
      skillDirectories = [...directories]
    }
    const reportTool = this.reportTool(sdk)
    const permissionHandler = createCopilotPermissionHandler(this.policy, project)
    const name = safeSessionName(input.title)
    const config: SessionConfig = {
      workingDirectory: project,
      trustWorkingDirectory: "session",
      agent: profile.selectName,
      ...(profile.config.model === undefined ? {} : { model: profile.config.model }),
      customAgents,
      tools: [reportTool],
      onPermissionRequest: permissionHandler,
      customAgentsLocalOnly: true,
      includedBuiltinAgents: [],
      autopilot: { continuationEnabled: false, maxContinues: 0 },
      ...(skillDirectories === undefined ? {} : { skillDirectories, enableSkills: true }),
      ...(name === undefined ? {} : { name }),
      ...(input.ref === undefined ? {} : { sessionId: input.ref }),
    }
    let native: CopilotSession
    try {
      native = await client.createSession(config)
    } catch (error) {
      throw new Error(`Could not create Copilot session for agent "${profile.descriptor.id}": ${messageOf(error)}`)
    }
    const ref = native?.sessionId
    if (typeof ref !== "string" || ref.length < 1 || ref.length > 128) {
      try { await native?.disconnect?.() } catch { /* best effort cleanup */ }
      throw new Error("Copilot returned an invalid session reference")
    }
    if (input.ref !== undefined && ref !== input.ref) {
      try { await native.disconnect?.() } catch { /* best effort cleanup */ }
      throw new Error("Copilot changed the requested session identity")
    }
    try {
      const agentRpc = (native as unknown as { rpc?: { agent?: { select?: unknown; getCurrent?: unknown } } }).rpc?.agent
      if (typeof agentRpc?.select !== "function" || typeof agentRpc?.getCurrent !== "function") {
        throw new Error("Copilot runtime does not expose session agent selection and verification")
      }
      await (agentRpc.select as (params: { name: string }) => Promise<unknown>)({ name: profile.selectName })
      const currentResult = await (agentRpc.getCurrent as () => Promise<{ agent?: { id?: string; name?: string } | null }>)()
      const current = currentResult?.agent
      if (!current || (current.id === undefined && current.name === undefined)) {
        throw new Error("Copilot reported no selected agent after selection")
      }
      if (current.id !== undefined && current.id !== profile.descriptor.id) {
        throw new Error(`Copilot selected a different agent identity (${current.id})`)
      }
      if (current.name !== undefined && current.name !== profile.selectName) {
        throw new Error(`Copilot selected a different agent name (${current.name})`)
      }
    } catch (error) {
      try { await native.disconnect?.() } catch { /* best effort cleanup */ }
      throw new Error(`Could not select Copilot agent "${profile.descriptor.id}": ${messageOf(error)}`)
    }

    const session: SessionRecord = {
      ref,
      native,
      profile,
      metadata: input.metadata,
      state: "starting",
      activeTurn: false,
      consumed: false,
      cancelRequested: false,
      abortObserved: false,
      admissions: new Map(),
      pendingPermissions: new Map(),
      subscribed: false,
      turns: new Map(),
    }
    this.sessions.set(ref, session)
    try {
      this.subscribe(session)
    } catch (error) {
      this.sessions.delete(ref)
      try { await native.disconnect?.() } catch { /* best effort cleanup */ }
      throw new Error(`Could not subscribe to the Copilot session before prompting: ${messageOf(error)}`)
    }
    this.notifySession(ref)
    return { ref }
  }

  private subscribe(session: SessionRecord): void {
    if (session.subscribed) return
    if (typeof session.native.on !== "function") {
      throw new Error("Copilot session does not support event subscriptions")
    }
    const unsubscribe = session.native.on((event) => { this.handleEvent(session, event as unknown as RawEvent) })
    session.subscribed = true
    if (typeof unsubscribe === "function") session.unsubscribe = unsubscribe
  }

  private reportTool(sdk: CopilotSdk): ReturnType<CopilotSdk["defineTool"]> {
    return sdk.defineTool(REPORT_TOOL, {
      description:
        "Report the structured result of the current FlowGraph workflow node. " +
        "Call this exactly once when the node is finished. The orchestrator, not the agent, chooses the next node.",
      parameters: NodeResultJsonSchema,
      skipPermission: true,
      handler: async (args: unknown, invocation: {
        sessionId: string
        toolCallId: string
        agentId?: string
      }) => {
        if (typeof invocation.agentId === "string" && invocation.agentId.length > 0) {
          throw new Error("flowgraph_report must be called by the selected root agent, not a sub-agent")
        }
        const session = this.sessions.get(invocation.sessionId)
        if (!session) throw new Error("flowgraph_report is not available outside an active FlowGraph Copilot session")
        if (!session.submission) throw new Error("flowgraph_report is only available during an active workflow node turn")
        if (session.state !== "running" && session.state !== "starting") {
          throw new Error("flowgraph_report requires an active Copilot turn")
        }
        const result = NodeResultSchema.parse(args)
        const nativeToolCallId = typeof invocation.toolCallId === "string" ? invocation.toolCallId : ""
        const messageRef = boundedRef(
          session.messageId ?? session.currentTurnMessageId ?? (nativeToolCallId || `turn:${session.submission}`),
          "flowgraph:message:",
        )
        let toolCallRef: string
        if (nativeToolCallId.length >= 1 && nativeToolCallId.length <= 128) {
          toolCallRef = nativeToolCallId
        } else {
          const active = this.input.invocations.get(session.ref)
          toolCallRef = active
            ? syntheticReportRef(active.runID, active.stepID, session.ref, active.attempt)
            : boundedRef(nativeToolCallId || `${session.submission}:report`, "flowgraph:tool:")
        }
        await this.input.intake.submit({
          session: session.ref,
          messageRef,
          toolCallRef,
          result,
        })
        return "Workflow outcome recorded. Finish your response without repeating completed work."
      },
    })
  }

  async submit(input: {
    session: SessionRef
    submission: string
    text: string
    metadata?: Record<string, string>
  }): Promise<void> {
    const session = this.sessions.get(input.session)
    if (!session) {
      throw new Error("Copilot session is unknown; refusing to submit without a live native session")
    }
    if (input.submission.length < 1 || input.submission.length > 128) {
      throw new Error("Copilot submission reference must be 1-128 characters")
    }
    if (session.activeTurn) throw new Error("Copilot session already has an active turn")
    const canStart = session.submission === undefined && session.state === "starting"
    const canCorrect = session.state === "succeeded" && session.submission !== undefined
    if (!canStart && !canCorrect) {
      throw new Error(`Copilot session cannot accept a prompt while it is ${session.state}`)
    }
    session.activeTurn = true
    try {
      this.subscribe(session)
      await this.requireAuth()
    } catch (error) {
      session.activeTurn = false
      session.admissions.set(input.submission, "not_admitted")
      throw new Error(`Copilot prompt was not admitted: ${messageOf(error)}`)
    }

    const currentTurn = session.currentTurn
    if (currentTurn && !currentTurn.terminal) currentTurn.terminal = true
    const turnID = boundedRef(input.submission, "flowgraph:turn:")
    const turn: TurnRecord = {
      turnID,
      submission: input.submission,
      startedAt: Date.now(),
      terminal: false,
      usageReceipts: new Map(),
      expectedCalls: new Set(),
      audit: new Map(),
      mutatingKeys: new Set(),
    }
    session.turns.set(turnID, turn)
    session.currentTurn = turn
    session.currentTurnMessageId = undefined
    session.submission = input.submission
    session.messageId = undefined
    session.consumed = false
    session.cancelRequested = false
    session.abortObserved = false
    session.finishedAt = undefined
    session.error = undefined
    session.uncertainSubmission = undefined
    session.state = "starting"
    session.admissions.delete(input.submission)

    let messageId: string
    try {
      messageId = await session.native.send({ prompt: input.text, clientTurnId: input.submission })
    } catch (error) {
      if (session.admissions.get(input.submission) === "admitted") {
        if (!isTerminal(session.state)) session.activeTurn = true
        return
      }
      session.uncertainSubmission = input.submission
      session.activeTurn = false
      if (!isTerminal(session.state)) session.state = "unknown"
      this.notifySession(session.ref)
      throw new Error(`Copilot prompt admission could not be confirmed: ${messageOf(error)}`)
    }
    if (typeof messageId !== "string" || messageId.length === 0) {
      session.uncertainSubmission = input.submission
      session.activeTurn = false
      if (!isTerminal(session.state)) session.state = "unknown"
      this.notifySession(session.ref)
      throw new Error("Copilot SDK send() returned no admission message ID")
    }
    session.messageId = messageId
    session.admissions.set(input.submission, "admitted")
    if (session.uncertainSubmission === input.submission) session.uncertainSubmission = undefined
    if (session.state === "starting") session.state = "running"
    this.notifySession(session.ref)
  }

  async submissionState(ref: string, submission: string): Promise<SubmissionState> {
    const session = this.sessions.get(ref)
    if (!session) return "unknown"
    const recorded = session.admissions.get(submission)
    if (recorded) return recorded
    if (session.submission === submission && session.messageId) return "admitted"
    if (session.activeTurn) return "unknown"
    if (typeof session.native.getEvents === "function") {
      try {
        const events = await session.native.getEvents()
        const found = events.some((raw) => {
          const event = raw as unknown as RawEvent
          if (event.type !== "user.message" || (event.agentId !== undefined && event.agentId.length > 0)) return false
          const data = event.data ?? {}
          return data.clientTurnId === submission || data.messageId === submission
        })
        if (found) return "admitted"
        if (historyProvesAbsence(session, events)) return "not_admitted"
      } catch {
        return "unknown"
      }
    } else {
      return "unknown"
    }
    return "unknown"
  }

  async pendingPermissions(ref: string): Promise<PendingPermissions> {
    const session = this.sessions.get(ref)
    if (!session || session.state === "unknown") return { state: "unknown" }
    let rpcItems: PermissionRecord[] | undefined
    const permissionsRpc = (session.native as unknown as {
      rpc?: { permissions?: { pendingRequests?: () => Promise<{ items?: Array<{ requestId?: string; request?: Record<string, any> }> }> } }
    }).rpc?.permissions?.pendingRequests
    if (typeof permissionsRpc !== "function") {
      return session.pendingPermissions.size > 0
        ? { state: "pending", items: [...session.pendingPermissions.values()].slice(0, 50) }
        : { state: "unknown" }
    }
    try {
      const result = await permissionsRpc()
      if (!result || !Array.isArray(result.items)) return { state: "unknown" }
      rpcItems = result.items.map((item) =>
        summarizePermission(
          typeof item.requestId === "string" && item.requestId ? item.requestId : "permission",
          item.request && typeof item.request === "object" ? item.request : {},
        ))
    } catch {
      return session.pendingPermissions.size > 0
        ? { state: "pending", items: [...session.pendingPermissions.values()].slice(0, 50) }
        : { state: "unknown" }
    }
    const combined = new Map<string, PermissionRecord>()
    for (const item of rpcItems) combined.set(item.requestID, item)
    for (const [id, item] of session.pendingPermissions) {
      if (!combined.has(id) && !combined.has(item.requestID)) combined.set(id, item)
    }
    if (combined.size === 0) return { state: "none" }
    return { state: "pending", items: [...combined.values()].slice(0, 50) }
  }

  async cancel(ref: string): Promise<boolean> {
    const session = this.sessions.get(ref)
    if (!session) return false
    if (isTerminal(session.state) || session.state === "unknown") return false
    if (!session.activeTurn) return false
    if (typeof session.native.abort !== "function") return false
    session.cancelRequested = true
    try {
      await session.native.abort()
      return true
    } catch {
      session.cancelRequested = false
      return false
    }
  }

  async inspect(ref: string): Promise<ExecutionSnapshot> {
    const session = this.sessions.get(ref)
    if (!session) {
      return { sessionRef: ref, state: "unknown", backgroundWork: { state: "unknown" } }
    }
    const accounting = this.accountingSnapshot(session)
    return {
      sessionRef: ref,
      state: session.state,
      ...(isTerminal(session.state) && session.finishedAt !== undefined ? { finishedAt: session.finishedAt } : {}),
      ...(accounting.usage === undefined ? {} : { usage: accounting.usage }),
      ...(accounting.audit === undefined ? {} : { audit: accounting.audit }),
      ...(accounting.turns.length === 0 ? {} : { turnAccounting: accounting.turns }),
      backgroundWork: { state: "unknown" },
      ...(session.error === undefined ? {} : { error: session.error }),
    }
  }

  private accountingSnapshot(session: SessionRecord): {
    usage?: UsageEstimate
    audit?: ToolAudit
    turns: TurnAccounting[]
  } {
    const records = [...session.turns.values()].slice(-8)
    if (records.length === 0) return { turns: [] }
    const turns: TurnAccounting[] = []
    let aggregateUsage: UsageEstimate | undefined
    let aggregateAudit: ToolAudit | undefined
    let hasReceipts = false
    for (const record of records) {
      const turnUsage = this.turnUsage(record)
      const turnAudit = this.turnAudit(record)
      if (record.usageReceipts.size > 0) {
        hasReceipts = true
        aggregateUsage = aggregateUsage === undefined ? turnUsage : mergeUsage(aggregateUsage, turnUsage)
      }
      aggregateAudit = aggregateAudit === undefined ? turnAudit : mergeAudit(aggregateAudit, turnAudit)
      turns.push({
        turnID: record.turnID,
        usage: record.usageReceipts.size > 0 ? turnUsage : { ...zeroUsage(), complete: false },
        audit: turnAudit,
      })
    }
    if (aggregateUsage !== undefined && records.some((record) => record.usageReceipts.size === 0 || !this.turnUsageComplete(record))) {
      aggregateUsage = { ...aggregateUsage, complete: false }
    } else if (aggregateUsage !== undefined) {
      aggregateUsage = { ...aggregateUsage, complete: records.every((record) => this.turnUsageComplete(record)) }
    }
    return {
      ...(hasReceipts && aggregateUsage !== undefined ? { usage: aggregateUsage } : {}),
      ...(aggregateAudit === undefined ? {} : { audit: aggregateAudit }),
      turns,
    }
  }

  private turnUsage(record: TurnRecord): UsageEstimate {
    let usage: UsageEstimate | undefined
    for (const receipt of record.usageReceipts.values()) {
      usage = usage === undefined ? receipt.usage : mergeUsage(usage, receipt.usage)
    }
    return usage ?? { ...zeroUsage(), complete: false }
  }

  private turnUsageComplete(record: TurnRecord): boolean {
    if (!record.terminal) return false
    if (record.expectedCalls.size === 0) return false
    for (const expected of record.expectedCalls) {
      const accounted = [...record.usageReceipts.values()].some((receipt) => receipt.apiCallId === expected)
      if (!accounted) return false
    }
    if (record.usageReceipts.size === 0) return false
    return [...record.usageReceipts.values()].every((receipt) => receipt.complete)
  }

  private turnAudit(record: TurnRecord): ToolAudit {
    const entries = [...record.audit.values()]
    const retained = entries.slice(-200)
    return {
      toolCalls: retained,
      mutatingToolCalls: record.mutatingKeys.size,
    }
  }

  private startTurnIfNeeded(session: SessionRecord, at: number): TurnRecord | undefined {
    if (session.currentTurn) return session.currentTurn
    if (!session.submission) return undefined
    const turnID = boundedRef(session.submission, "flowgraph:turn:")
    const turn: TurnRecord = {
      turnID,
      submission: session.submission,
      startedAt: at,
      terminal: false,
      usageReceipts: new Map(),
      expectedCalls: new Set(),
      audit: new Map(),
      mutatingKeys: new Set(),
    }
    session.turns.set(turnID, turn)
    session.currentTurn = turn
    return turn
  }

  private handleEvent(session: SessionRecord, event: RawEvent): void {
    const type = event.type
    if (!type) return
    const root = event.agentId === undefined || event.agentId.length === 0
    const data = event.data ?? {}
    const at = eventTime(event)
    let changed = true
    switch (type) {
      case "user.message": {
        if (!root) break
        const clientTurnId = typeof data.clientTurnId === "string" ? data.clientTurnId : undefined
        const messageId = typeof data.messageId === "string" ? data.messageId : undefined
        if (clientTurnId !== undefined) session.admissions.set(clientTurnId, "admitted")
        const matches = session.submission !== undefined &&
          (clientTurnId === session.submission || (messageId !== undefined && messageId === session.messageId))
        if (matches) {
          session.consumed = true
          if (messageId !== undefined) {
            session.currentTurnMessageId = messageId
            if (session.messageId === undefined) session.messageId = messageId
          }
          session.admissions.set(session.submission!, "admitted")
          if (session.uncertainSubmission === session.submission) session.uncertainSubmission = undefined
          if (session.state === "starting") session.state = "running"
          if (!isTerminal(session.state)) session.activeTurn = true
          this.startTurnIfNeeded(session, at)
        }
        break
      }
      case "assistant.message": {
        const turn = this.startTurnIfNeeded(session, at)
        const apiCallId = typeof data.apiCallId === "string" && data.apiCallId ? data.apiCallId : undefined
        if (turn && apiCallId !== undefined) turn.expectedCalls.add(apiCallId)
        break
      }
      case "assistant.usage": {
        const turn = this.startTurnIfNeeded(session, at)
        if (!turn) break
        const input = finiteNumber(data.inputTokens)
        const output = finiteNumber(data.outputTokens)
        const reasoning = finiteNumber(data.reasoningTokens)
        const cacheRead = finiteNumber(data.cacheReadTokens)
        const cacheWrite = finiteNumber(data.cacheWriteTokens)
        if (input === undefined && output === undefined && reasoning === undefined && cacheRead === undefined && cacheWrite === undefined) {
          break
        }
        const complete = input !== undefined && output !== undefined
        const apiCallId = typeof data.apiCallId === "string" && data.apiCallId ? data.apiCallId : undefined
        const key = (typeof data.accounting?.usageId === "string" && data.accounting.usageId) || apiCallId || event.id || `${turn.turnID}:usage:${turn.usageReceipts.size}`
        const incoming: UsageEstimate = {
          input: input ?? 0,
          output: output ?? 0,
          reasoning: reasoning ?? 0,
          cacheRead: cacheRead ?? 0,
          cacheWrite: cacheWrite ?? 0,
          costUSD: 0,
          estimated: true,
          enforced: false,
          source: "provider_reported",
          complete,
        }
        const existing = turn.usageReceipts.get(key)
        turn.usageReceipts.set(key, {
          usage: existing === undefined ? incoming : reconcileUsage(existing.usage, incoming),
          complete,
          ...(apiCallId === undefined ? {} : { apiCallId }),
        })
        break
      }
      case "assistant.turn_start":
      case "assistant.message_start":
      case "assistant.turn_end":
      case "assistant.idle":
      case "session.start":
      case "session.resume":
      case "tool.execution_partial_result":
      case "tool.execution_progress":
      case "tool.shell_output":
        break
      case "tool.execution_start": {
        const toolCallId = typeof data.toolCallId === "string" && data.toolCallId ? data.toolCallId : undefined
        if (!toolCallId) break
        const turn = this.startTurnIfNeeded(session, at)
        if (!turn) break
        const key = `${event.agentId ?? ""}:${toolCallId}`
        const name = textField(data.toolName) ?? "tool"
        const mutating = toolMutating(name, data.readOnly, undefined)
        const entry: ToolAuditEntry = {
          name: name.slice(0, 120),
          status: "running",
          at: Math.max(0, Math.trunc(at)),
          mutating,
          nativeID: boundedRef(toolCallId, "flowgraph:tool:"),
        }
        turn.audit.set(key, entry)
        if (mutating) turn.mutatingKeys.add(key)
        break
      }
      case "tool.execution_complete": {
        const toolCallId = typeof data.toolCallId === "string" && data.toolCallId ? data.toolCallId : undefined
        if (!toolCallId) break
        const turn = this.startTurnIfNeeded(session, at)
        if (!turn) break
        const key = `${event.agentId ?? ""}:${toolCallId}`
        const existing = turn.audit.get(key)
        const name = existing?.name ?? textField(data.toolName) ?? "tool"
        const mutating = existing?.mutating ?? toolMutating(name, undefined, data.fileEdits)
        const entry: ToolAuditEntry = {
          name,
          status: data.success === false ? "error" : "completed",
          at: Math.max(0, Math.trunc(at)),
          mutating,
          nativeID: boundedRef(toolCallId, "flowgraph:tool:"),
        }
        turn.audit.set(key, entry)
        if (mutating) turn.mutatingKeys.add(key)
        break
      }
      case "permission.requested": {
        if (data.resolvedByHook === true) break
        const requestId = typeof data.requestId === "string" && data.requestId ? data.requestId : undefined
        if (!requestId) break
        const request = data.promptRequest && typeof data.promptRequest === "object"
          ? data.promptRequest as Record<string, any>
          : data.permissionRequest && typeof data.permissionRequest === "object"
            ? data.permissionRequest as Record<string, any>
            : {}
        session.pendingPermissions.set(requestId, summarizePermission(requestId, request))
        break
      }
      case "permission.completed": {
        if (typeof data.requestId === "string" && data.requestId) session.pendingPermissions.delete(data.requestId)
        break
      }
      case "session.idle": {
        if (!root) { changed = false; break }
        if (isTerminal(session.state)) break
        if (!session.submission) {
          session.state = "unknown"
          session.activeTurn = false
          break
        }
        const admitted = session.admissions.get(session.submission) === "admitted"
        if (data.aborted === true) {
          if (!admitted && !session.consumed) {
            session.state = "unknown"
          } else {
            session.state = session.cancelRequested || session.abortObserved ? "cancelled" : "interrupted"
          }
          session.finishedAt = at
          session.activeTurn = false
          this.finishCurrentTurn(session, at)
          break
        }
        if (!admitted || !session.consumed) {
          session.state = "unknown"
          session.activeTurn = false
          break
        }
        session.state = "succeeded"
        session.finishedAt = at
        session.activeTurn = false
        this.finishCurrentTurn(session, at)
        break
      }
      case "abort": {
        if (!root) break
        session.abortObserved = true
        break
      }
      case "session.error": {
        if (!root) break
        if (isTerminal(session.state)) break
        const originating = typeof data.originatingMessageId === "string" ? data.originatingMessageId : undefined
        if (originating !== undefined && session.messageId !== undefined && originating !== session.messageId) break
        const errorType = textField(data.errorType) ?? "copilot_error"
        const errorCode = textField(data.errorCode)
        const base = textField(data.message) ?? "Copilot execution failed"
        const suffix = [errorCode, finiteNumber(data.statusCode) === undefined ? undefined : `status ${data.statusCode}`]
          .filter((item): item is string => item !== undefined)
          .join(", ")
        const retryAfterMs = finiteNumber(data.retryAfterMs) ??
          (finiteNumber(data.retryAfterSeconds) === undefined ? undefined : Math.ceil(finiteNumber(data.retryAfterSeconds)! * 1_000))
        session.error = {
          message: (suffix ? `${base} [${suffix}]` : base).slice(0, 1_000),
          type: errorType.slice(0, 120),
          ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
        }
        session.state = "failed"
        session.finishedAt = at
        session.activeTurn = false
        this.finishCurrentTurn(session, at)
        break
      }
      case "session.shutdown": {
        if (!root) { changed = false; break }
        if (isTerminal(session.state)) break
        if (session.state === "starting" || session.state === "running") {
          if (data.shutdownType === "error") {
            const reason = textField(data.errorReason) ?? "Copilot session shut down with an error"
            session.error = { message: reason.slice(0, 1_000), type: "copilot_shutdown" }
            session.state = "failed"
          } else {
            session.state = "unknown"
          }
          session.finishedAt = at
          session.activeTurn = false
          this.finishCurrentTurn(session, at)
        }
        break
      }
      default:
        changed = false
    }
    if (changed) this.notifySession(session.ref)
  }

  private finishCurrentTurn(session: SessionRecord, at: number): void {
    const turn = session.currentTurn
    if (!turn) return
    turn.terminal = true
    turn.finishedAt = at
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    for (const session of this.sessions.values()) {
      try { session.unsubscribe?.() } catch { /* best effort */ }
    }
    const state = await this.clientState?.catch(() => undefined)
    if (!state) return
    try {
      await state.client.stop()
    } catch (error) {
      try {
        await state.client.forceStop?.()
      } catch {
        throw error
      }
    }
  }

  completionInstruction(input: { nodeID: string; allowedOutcomes: string[] }): string {
    const outcomes = input.allowedOutcomes.length > 0 ? input.allowedOutcomes.join(", ") : "the declared outcome"
    return `Call the flowgraph_report tool exactly once when the node is finished, with one declared outcome: ${outcomes}. ` +
      "Do not return the result as prose and do not choose a next node."
  }
}

function historyProvesAbsence(session: SessionRecord, events: unknown[]): boolean {
  if (session.activeTurn || session.uncertainSubmission !== undefined) return false
  return events.every((raw) => {
    const event = raw as RawEvent
    return event.type !== "user.message"
  })
}
