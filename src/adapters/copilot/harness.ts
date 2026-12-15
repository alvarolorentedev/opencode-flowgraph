import { randomUUID } from "node:crypto"
import { promises as fs } from "node:fs"
import path from "node:path"
import { z } from "zod"
import type {
  CopilotClient,
  CopilotSession,
  PermissionRequestResult,
  ResumeSessionConfig,
  SessionConfig,
} from "@github/copilot-sdk"
import { NodeResultJsonSchema, NodeResultSchema } from "../../workflow/schema.js"
import { syntheticReportRef, type InvocationRegistry, type ReportIntake } from "../../execution/report-intake.js"
import type {
  ExecutionSnapshot,
  ExecutionState,
  HarnessAdapter,
  PendingPermissions,
  SessionRecoveryState,
  SessionRef,
  SubmissionState,
} from "../../execution/harness.js"
import {
  PermissionSummarySchema,
  ToolAuditEntrySchema,
  UsageEstimateSchema,
  type PermissionSummary,
  type ToolAudit,
  type ToolAuditEntry,
  type TurnAccounting,
  type UsageEstimate,
} from "../../state/types.js"
import type { StoragePort } from "../../state/store.js"
import type { AgentDescriptor } from "../../workflow/validator.js"
import { PLUGIN_VERSION } from "../../version.js"
import { sha256 } from "../../util/hash.js"
import { safeSegment } from "../../util/ids.js"
import { mergeAudit, mergeUsage, reconcileUsage, zeroUsage } from "../../execution/results.js"
import { loadCopilotSdk, type CopilotSdk } from "./sdk.js"
import {
  createCopilotPermissionHandler,
  isElevatedPermissionRequest,
  type CopilotPermissionDecisionHandler,
  type CopilotPermissionPolicy,
} from "./permissions.js"
import { discoverProjectProfiles, profilesFromDiscoveredAgents, stripFlowgraphMcpServers, type CopilotProfile } from "./profiles.js"

export type CopilotHarnessOptions = {
  project: string
  intake: ReportIntake
  invocations: InvocationRegistry
  storage: StoragePort
  permissionPolicy?: CopilotPermissionPolicy
  /** Explicit host per-request permission decision; undefined falls back to the policy. */
  permissionDecision?: CopilotPermissionDecisionHandler
  sdk?: CopilotSdk
  loadSdk?: () => Promise<CopilotSdk>
  /** Contract-test capability variants only; production defaults to corrections=true. */
  corrections?: boolean
}

export type CopilotPermissionResolution = "approve-once" | "reject"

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

type StoredError = {
  message: string
  type?: string
  retryAfterMs?: number
}

const STORED_TERMINAL_STATES = ["succeeded", "failed", "interrupted", "cancelled"] as const
type StoredTerminalState = (typeof STORED_TERMINAL_STATES)[number]

const StoredErrorSchema: z.ZodType<StoredError> = z
  .object({
    message: z.string().min(1).max(1_000),
    type: z.string().min(1).max(120).optional(),
    retryAfterMs: z.number().nonnegative().optional(),
  })
  .strict()

const StoredTerminalSchema = z
  .object({
    state: z.enum(STORED_TERMINAL_STATES),
    finishedAt: z.number().int().nonnegative(),
    eventId: z.string().min(1).max(256).optional(),
    aborted: z.boolean().optional(),
    error: StoredErrorSchema.optional(),
  })
  .strict()
type StoredTerminal = z.infer<typeof StoredTerminalSchema>

const StoredSubmissionSchema = z
  .object({
    submission: z.string().min(1).max(128),
    turnID: z.string().min(1).max(128),
    state: z.enum(["intent", "admitted", "not_admitted", "unknown"]),
    startedAt: z.number().int().nonnegative().optional(),
    intentAt: z.number().int().nonnegative().optional(),
    admittedAt: z.number().int().nonnegative().optional(),
    messageId: z.string().min(1).max(512).optional(),
    terminal: StoredTerminalSchema.optional(),
  })
  .strict()
type StoredSubmission = z.infer<typeof StoredSubmissionSchema>

const StoredUsageReceiptSchema = z
  .object({
    key: z.string().min(1).max(512),
    usage: UsageEstimateSchema,
    complete: z.boolean(),
    apiCallId: z.string().min(1).max(512).optional(),
  })
  .strict()

const StoredTurnSchema = z
  .object({
    turnID: z.string().min(1).max(128),
    submission: z.string().min(1).max(128),
    startedAt: z.number().int().nonnegative(),
    finishedAt: z.number().int().nonnegative().optional(),
    terminal: z.boolean(),
    usageReceipts: z.array(StoredUsageReceiptSchema).max(200),
    expectedCalls: z.array(z.string().min(1).max(512)).max(200),
    audit: z.array(z.object({ key: z.string().min(1).max(1_024), entry: ToolAuditEntrySchema }).strict()).max(200),
    mutatingKeys: z.array(z.string().min(1).max(1_024)).max(500),
  })
  .strict()
type StoredTurn = z.infer<typeof StoredTurnSchema>

const StoredAgentSchema = z
  .object({
    id: z.string().min(1).max(128),
    selectName: z.string().min(1).max(128),
    model: z.string().min(1).max(256).optional(),
    profileHash: z.string().length(64),
  })
  .strict()

const StoredSessionSchema = z
  .object({
    schemaVersion: z.literal(1),
    ref: z.string().min(1).max(128),
    project: z.string().min(1).max(4_096),
    workspace: z.string().min(1).max(4_096),
    metadata: z.record(z.string(), z.string()),
    parent: z.string().min(1).max(128).optional(),
    sessionName: z.string().min(1).max(100).optional(),
    agent: StoredAgentSchema,
    activeSubmission: z.string().min(1).max(128).optional(),
    submissions: z.record(z.string(), StoredSubmissionSchema),
    turns: z.array(StoredTurnSchema).max(8),
  })
  .strict()
type StoredSession = z.infer<typeof StoredSessionSchema>

type PendingRequestDetail = {
  summary: PermissionRecord
  request: Record<string, any>
}

type SessionRecord = {
  ref: string
  project: string
  workspace: string
  native: CopilotSession
  profile: CopilotProfile
  metadata: Record<string, string>
  parent?: string
  sessionName?: string
  agent: StoredSession["agent"]
  state: ExecutionState
  activeTurn: boolean
  submission?: string
  messageId?: string
  currentTurnMessageId?: string
  consumed: boolean
  cancelRequested: boolean
  abortObserved: boolean
  finishedAt?: number
  error?: StoredError
  submissions: Map<string, StoredSubmission>
  pendingPermissions: Map<string, PermissionRecord>
  pendingRequestDetails: Map<string, PendingRequestDetail>
  subscribed: boolean
  unsubscribe?: () => void
  turns: Map<string, TurnRecord>
  currentTurn?: TurnRecord
  replayTurn?: TurnRecord
  persistChain: Promise<void>
  persistFailed: boolean
  seenEvents: Set<string>
  foreignNewerActivity: boolean
  alreadyInUse: boolean
  pendingSubmit?: { submission: string; cancelled: boolean; aborted: boolean }
}

type AttachResult =
  | { status: "ok"; session: SessionRecord }
  | { status: "missing" }
  | { status: "unknown" }

type LoadedRecord =
  | { status: "ok"; record: StoredSession }
  | { status: "missing" }
  | { status: "unknown" }

const TERMINAL_STATES: ReadonlySet<ExecutionState> = new Set(["succeeded", "failed", "interrupted", "cancelled"])
const REPORT_TOOL = "flowgraph_report"
const WORKER_EXCLUDED_TOOLS = [
  "flowgraph_list",
  "flowgraph_setup",
  "flowgraph_validate",
  "flowgraph_run",
  "flowgraph_runs",
  "flowgraph_status",
  "flowgraph_graph",
  "flowgraph_pause",
  "flowgraph_resume",
  "flowgraph_cancel",
  "flowgraph_respond",
  "flowgraph_permission",
  "flowgraph_app_respond",
  "flowgraph_app_permission",
]
const STORAGE_ROOT = "v1/copilot-sessions"
const MAX_SUBMISSIONS = 100
const MAX_TURNS = 8
const MAX_ACCOUNTING_RECEIPTS = 200
const MAX_AUDIT_ENTRIES = 200
const MAX_MUTATING_KEYS = 500
const MAX_SEEN_EVENTS = 2_000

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

function isNotFoundError(error: unknown): boolean {
  return /not found|does not exist|no such (?:session|thread)|unknown session|session not found/iu.test(messageOf(error))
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

function stableSort(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableSort)
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const child = (value as Record<string, unknown>)[key]
      if (child !== undefined) out[key] = stableSort(child)
    }
    return out
  }
  return value
}

function stableHash(value: unknown): string {
  return sha256(JSON.stringify(stableSort(value)))
}

function profileFingerprint(profile: CopilotProfile): string {
  return stableHash({
    id: profile.descriptor.id,
    selectName: profile.selectName,
    descriptor: {
      name: profile.descriptor.name,
      selectable: profile.descriptor.selectable,
      mode: profile.descriptor.mode,
      hidden: profile.descriptor.hidden,
      ...(profile.descriptor.description === undefined ? {} : { description: profile.descriptor.description }),
    },
    config: profile.config,
  })
}

function metadataMatches(left: Record<string, string>, right: Record<string, string>): boolean {
  const keys = new Set([...Object.keys(left), ...Object.keys(right)])
  for (const key of keys) {
    if (left[key] !== right[key]) return false
  }
  return true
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
  return PermissionSummarySchema.parse({
    requestID: boundedRef(requestID, "flowgraph:permission:"),
    action: (action || "permission").slice(0, 120),
    resources: [...new Set(resources)].slice(0, 20).map((item) => item.slice(0, 500)),
    ...(message === undefined ? {} : { message: message.slice(0, 500) }),
  })
}

type SessionBaseConfig = Omit<
  SessionConfig,
  "sessionId" | "name" | "trustWorkingDirectory" | "refreshCustomInstructions" | "cloud"
>

function matchingUserMessage(
  events: unknown[],
  submission: string,
  messageId?: string,
): { event: RawEvent; data: Record<string, any> } | undefined {
  for (const raw of events) {
    const event = raw as RawEvent
    if (event.type !== "user.message" || (event.agentId !== undefined && event.agentId.length > 0)) continue
    const data = event.data ?? {}
    if (data.clientTurnId === submission || data.messageId === submission ||
        (messageId !== undefined && data.messageId === messageId)) {
      return { event, data }
    }
  }
  return undefined
}

function storedTerminalFor(state: StoredTerminalState): ExecutionState {
  return state
}

export class CopilotHarness implements HarnessAdapter {
  private discoveryMode: "native" | "configured" = "configured"
  private readonly sessions = new Map<string, SessionRecord>()
  private readonly attaching = new Map<string, Promise<AttachResult>>()
  private readonly changeListeners = new Set<(session: SessionRef) => void>()
  private clientState?: Promise<{ client: CopilotClient; sdk: CopilotSdk }>
  private projectState?: Promise<string>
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
      permissions: { survivesRestart: false, approval: this.input.permissionDecision === undefined ? "none" as const : "host" as const },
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
    this.projectState ??= fs.realpath(this.input.project)
    return await this.projectState
  }

  reserveSessionRef(): SessionRef {
    return `copilot_${randomUUID().replaceAll("-", "")}`
  }

  private async storageKey(ref: string): Promise<string> {
    const project = await this.canonicalProject()
    return `${STORAGE_ROOT}/${safeSegment(sha256(project))}/${safeSegment(ref)}`
  }

  private async loadStoredRecord(ref: string): Promise<LoadedRecord> {
    if (typeof ref !== "string" || ref.length < 1 || ref.length > 128) return { status: "unknown" }
    let raw: unknown
    try {
      raw = await this.input.storage.get(await this.storageKey(ref))
    } catch {
      return { status: "unknown" }
    }
    if (raw === undefined) return { status: "missing" }
    const parsed = StoredSessionSchema.safeParse(raw)
    if (!parsed.success) return { status: "unknown" }
    let project: string
    try {
      project = await this.canonicalProject()
    } catch {
      return { status: "unknown" }
    }
    if (parsed.data.ref !== ref || parsed.data.project !== project || parsed.data.workspace !== project) {
      return { status: "unknown" }
    }
    for (const [key, value] of Object.entries(parsed.data.submissions)) {
      if (value.submission !== key) return { status: "unknown" }
    }
    return { status: "ok", record: parsed.data }
  }

  private snapshotSession(session: SessionRecord): StoredSession {
    const allSubmissions = [...session.submissions.values()].map((entry) => structuredClone(entry))
    const kept = allSubmissions.slice(-MAX_SUBMISSIONS)
    if (session.submission !== undefined && !kept.some((entry) => entry.submission === session.submission)) {
      const active = allSubmissions.find((entry) => entry.submission === session.submission)
      if (active) kept.push(active)
    }
    const turns: StoredTurn[] = [...session.turns.values()].slice(-MAX_TURNS).map((turn) => ({
      turnID: turn.turnID,
      submission: turn.submission,
      startedAt: turn.startedAt,
      ...(turn.finishedAt === undefined ? {} : { finishedAt: turn.finishedAt }),
      terminal: turn.terminal,
      usageReceipts: [...turn.usageReceipts.entries()].slice(-MAX_ACCOUNTING_RECEIPTS).map(([key, receipt]) => ({
        key: key.slice(0, 512),
        usage: receipt.usage,
        complete: receipt.complete,
        ...(receipt.apiCallId === undefined ? {} : { apiCallId: receipt.apiCallId.slice(0, 512) }),
      })),
      expectedCalls: [...turn.expectedCalls].slice(-MAX_ACCOUNTING_RECEIPTS).map((item) => item.slice(0, 512)),
      audit: [...turn.audit.entries()].slice(-MAX_AUDIT_ENTRIES).map(([key, entry]) => ({
        key: key.slice(0, 1_024),
        entry,
      })),
      mutatingKeys: [...turn.mutatingKeys].slice(-MAX_MUTATING_KEYS).map((key) => key.slice(0, 1_024)),
    }))
    return StoredSessionSchema.parse({
      schemaVersion: 1,
      ref: session.ref,
      project: session.project,
      workspace: session.workspace,
      metadata: session.metadata,
      ...(session.parent === undefined ? {} : { parent: session.parent }),
      ...(session.sessionName === undefined ? {} : { sessionName: session.sessionName }),
      agent: session.agent,
      ...(session.submission === undefined ? {} : { activeSubmission: session.submission }),
      submissions: Object.fromEntries(kept.map((entry) => [entry.submission, entry])),
      turns,
    })
  }

  private persistSession(session: SessionRecord, snapshot = this.snapshotSession(session)): Promise<void> {
    const run = async () => {
      const key = await this.storageKey(session.ref)
      await this.input.storage.set(key, snapshot as never)
    }
    const next = (session.persistChain ?? Promise.resolve()).catch(() => undefined).then(run)
    session.persistChain = next.then(() => undefined, () => undefined)
    return next
  }

  private persistLater(session: SessionRecord): void {
    void this.persistSession(session).catch(() => {
      session.persistFailed = true
      session.state = "unknown"
      session.activeTurn = false
    })
  }

  private async flush(session: SessionRecord): Promise<void> {
    await session.persistChain.catch(() => undefined)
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

  private async sessionBaseConfig(
    client: CopilotClient,
    sdk: CopilotSdk,
    profiles: CopilotProfile[],
    profile: CopilotProfile,
    project: string,
  ): Promise<SessionBaseConfig> {
    const sanitizeAgentConfig = (config: CopilotProfile["config"]): CopilotProfile["config"] => {
      const { mcpServers, ...rest } = config
      const stripped = stripFlowgraphMcpServers(mcpServers)
      return stripped === undefined ? rest : { ...rest, mcpServers: stripped }
    }
    const customAgents = profiles
      .filter((candidate) => candidate.descriptor.selectable && candidate.config.prompt.trim().length > 0)
      .map((candidate) => sanitizeAgentConfig(candidate.config))
    if (!customAgents.some((agent) => agent.name === profile.selectName)) customAgents.push(sanitizeAgentConfig(profile.config))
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
    return {
      workingDirectory: project,
      agent: profile.selectName,
      ...(profile.config.model === undefined ? {} : { model: profile.config.model }),
      customAgents,
      tools: [this.reportTool(sdk)],
      onPermissionRequest: createCopilotPermissionHandler(this.policy, project, this.input.permissionDecision),
      customAgentsLocalOnly: true,
      includedBuiltinAgents: [],
      enableConfigDiscovery: false,
      enableFileHooks: false,
      disabledMcpServers: ["flowgraph"],
      excludedTools: WORKER_EXCLUDED_TOOLS,
      autopilot: { continuationEnabled: false, maxContinues: 0 },
      ...(skillDirectories === undefined ? {} : { skillDirectories, enableSkills: true }),
    }
  }

  private async verifyAgentBinding(
    native: CopilotSession,
    profile: CopilotProfile,
    model: string | undefined,
    select: boolean,
  ): Promise<void> {
    const agentRpc = (native as unknown as { rpc?: { agent?: { select?: unknown; getCurrent?: unknown } } }).rpc?.agent
    if (typeof agentRpc?.select !== "function" || typeof agentRpc?.getCurrent !== "function") {
      throw new Error("Copilot runtime does not expose session agent selection and verification")
    }
    if (select) {
      await (agentRpc.select as (params: { name: string }) => Promise<unknown>)({ name: profile.selectName })
    }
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
    if (model !== undefined) {
      const modelRpc = (native as unknown as {
        rpc?: { model?: { getCurrent?: () => Promise<{ modelId?: unknown }> } }
      }).rpc?.model?.getCurrent
      if (typeof modelRpc !== "function") {
        throw new Error("Copilot runtime does not expose model verification")
      }
      const currentModel = await modelRpc.call(
        (native as unknown as { rpc: { model: unknown } }).rpc.model,
      )
      if (typeof currentModel?.modelId !== "string" || currentModel.modelId !== model) {
        throw new Error(`Copilot selected a different model (${String(currentModel?.modelId ?? "unknown")})`)
      }
    }
  }

  async createSession(input: {
    ref?: SessionRef
    agentRef: string
    title?: string
    metadata: Record<string, string>
    parent?: SessionRef
    workspace?: string
  }): Promise<{ ref: SessionRef }> {
    const ref = input.ref ?? this.reserveSessionRef()
    if (ref.length < 1 || ref.length > 128) {
      throw new Error("Copilot session reference must be 1-128 characters")
    }
    if (input.workspace !== undefined) {
      const requested = await fs.realpath(input.workspace).catch(() => path.resolve(input.workspace!))
      const project = await this.canonicalProject()
      if (requested !== project) {
        throw new Error("Copilot sessions must use the open project workspace")
      }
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
    const base = await this.sessionBaseConfig(client, sdk, profiles, profile, project)
    const agentRecord: StoredSession["agent"] = {
      id: profile.descriptor.id,
      selectName: profile.selectName,
      ...(profile.config.model === undefined ? {} : { model: profile.config.model }),
      profileHash: profileFingerprint(profile),
    }
    const name = safeSessionName(input.title) ?? safeSessionName(`flowgraph-${ref.slice(-16)}`)
    const sequence = async () => {
      const record = StoredSessionSchema.parse({
        schemaVersion: 1,
        ref,
        project,
        workspace: project,
        metadata: input.metadata,
        ...(input.parent === undefined ? {} : { parent: input.parent }),
        ...(name === undefined ? {} : { sessionName: name }),
        agent: agentRecord,
        submissions: {},
        turns: [],
      })
      const key = await this.storageKey(ref)
      await this.input.storage.set(key, record as never)
    }
    try {
      await sequence()
    } catch (error) {
      throw new Error(`Could not persist Copilot session identity before creation: ${messageOf(error)}`)
    }
    const config: SessionConfig = {
      ...base,
      workingDirectory: project,
      trustWorkingDirectory: "session",
      ...(name === undefined ? {} : { name }),
      sessionId: ref,
    }
    let native: CopilotSession
    try {
      native = await client.createSession(config)
    } catch (error) {
      throw new Error(`Could not create Copilot session for agent "${profile.descriptor.id}": ${messageOf(error)}`)
    }
    const returnedRef = native?.sessionId
    if (typeof returnedRef !== "string" || returnedRef.length < 1 || returnedRef.length > 128) {
      try { await native?.disconnect?.() } catch { /* best effort cleanup */ }
      throw new Error("Copilot returned an invalid session reference")
    }
    if (returnedRef !== ref) {
      try { await native.disconnect?.() } catch { /* best effort cleanup */ }
      throw new Error("Copilot changed the requested session identity")
    }
    try {
      await this.verifyAgentBinding(native, profile, profile.config.model, true)
    } catch (error) {
      try { await native.disconnect?.() } catch { /* best effort cleanup */ }
      throw new Error(`Could not select Copilot agent "${profile.descriptor.id}": ${messageOf(error)}`)
    }

    const session: SessionRecord = {
      ref,
      project,
      workspace: project,
      native,
      profile,
      metadata: { ...input.metadata },
      ...(input.parent === undefined ? {} : { parent: input.parent }),
      ...(name === undefined ? {} : { sessionName: name }),
      agent: agentRecord,
      state: "starting",
      activeTurn: false,
      consumed: false,
      cancelRequested: false,
      abortObserved: false,
      submissions: new Map(),
      pendingPermissions: new Map(),
      pendingRequestDetails: new Map(),
      subscribed: false,
      turns: new Map(),
      persistChain: Promise.resolve(),
      persistFailed: false,
      seenEvents: new Set(),
      foreignNewerActivity: false,
      alreadyInUse: false,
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

  private findProfileForRecord(profiles: CopilotProfile[], record: StoredSession): CopilotProfile | undefined {
    const matches = profiles.filter((profile) =>
      profile.descriptor.id === record.agent.id && profile.selectName === record.agent.selectName)
    if (matches.length !== 1) return undefined
    const profile = matches[0]!
    if (!profile.descriptor.selectable || !profile.config.prompt.trim()) return undefined
    if (profile.config.model !== record.agent.model) return undefined
    if (profileFingerprint(profile) !== record.agent.profileHash) return undefined
    return profile
  }

  private async recordMatchesInput(
    record: StoredSession,
    input: { ref: SessionRef; metadata: Record<string, string>; parent?: SessionRef; workspace?: string },
  ): Promise<boolean> {
    let project: string
    try {
      project = await this.canonicalProject()
    } catch {
      return false
    }
    if (record.project !== project || record.workspace !== project || record.ref !== input.ref) return false
    if (input.workspace !== undefined) {
      const resolved = await fs.realpath(input.workspace).catch(() => path.resolve(input.workspace!))
      if (resolved !== record.workspace) return false
    }
    if ((input.parent ?? undefined) !== (record.parent ?? undefined)) return false
    if (!metadataMatches(record.metadata, input.metadata)) return false
    return true
  }

  private async nativeMetadata(client: CopilotClient, ref: string): Promise<{ status: "ok" | "unknown"; metadata?: unknown }> {
    const opts = client as unknown as {
      getSessionMetadata?: (id: string) => Promise<unknown>
      listSessions?: () => Promise<unknown[]>
    }
    try {
      if (typeof opts.getSessionMetadata === "function") {
        return { status: "ok", metadata: await opts.getSessionMetadata(ref) }
      }
      if (typeof opts.listSessions === "function") {
        const listed = await opts.listSessions()
        if (!Array.isArray(listed)) return { status: "unknown" }
        return { status: "ok", metadata: listed.find((item) => (item as { sessionId?: unknown })?.sessionId === ref) }
      }
      return { status: "unknown" }
    } catch {
      return { status: "unknown" }
    }
  }

  private hydrateSession(record: StoredSession, native: CopilotSession, profile: CopilotProfile): SessionRecord {
    const submissions = new Map<string, StoredSubmission>()
    for (const [key, value] of Object.entries(record.submissions)) {
      submissions.set(key, structuredClone(value))
    }
    const turns = new Map<string, TurnRecord>()
    for (const stored of record.turns) {
      const usageReceipts = new Map<string, UsageReceipt>()
      for (const receipt of stored.usageReceipts) {
        usageReceipts.set(receipt.key, {
          usage: receipt.usage,
          complete: receipt.complete,
          ...(receipt.apiCallId === undefined ? {} : { apiCallId: receipt.apiCallId }),
        })
      }
      const audit = new Map<string, ToolAuditEntry>()
      for (const item of stored.audit) audit.set(item.key, item.entry)
      turns.set(stored.turnID, {
        turnID: stored.turnID,
        submission: stored.submission,
        startedAt: stored.startedAt,
        ...(stored.finishedAt === undefined ? {} : { finishedAt: stored.finishedAt }),
        terminal: stored.terminal,
        usageReceipts,
        expectedCalls: new Set(stored.expectedCalls),
        audit,
        mutatingKeys: new Set(stored.mutatingKeys),
      })
    }
    const session: SessionRecord = {
      ref: record.ref,
      project: record.project,
      workspace: record.workspace,
      native,
      profile,
      metadata: { ...record.metadata },
      ...(record.parent === undefined ? {} : { parent: record.parent }),
      ...(record.sessionName === undefined ? {} : { sessionName: record.sessionName }),
      agent: record.agent,
      state: "unknown",
      activeTurn: false,
      consumed: false,
      cancelRequested: false,
      abortObserved: false,
      submissions,
      pendingPermissions: new Map(),
      pendingRequestDetails: new Map(),
      subscribed: false,
      turns,
      persistChain: Promise.resolve(),
      persistFailed: false,
      seenEvents: new Set(),
      foreignNewerActivity: false,
      alreadyInUse: false,
    }
    if (record.activeSubmission !== undefined) {
      session.submission = record.activeSubmission
      const latest = submissions.get(record.activeSubmission)
      if (latest?.messageId !== undefined) session.messageId = latest.messageId
      if (latest) {
        session.currentTurn = turns.get(latest.turnID) ?? this.ensureTurn(session, latest.submission, latest.startedAt ?? Date.now())
      }
    }
    return session
  }

  private async attachRecord(record: StoredSession): Promise<AttachResult> {
    const live = this.sessions.get(record.ref)
    if (live) return { status: "ok", session: live }
    const pending = this.attaching.get(record.ref)
    if (pending) return await pending
    const promise = this.attachRecordInner(record)
      .finally(() => {
        if (this.attaching.get(record.ref) === promise) this.attaching.delete(record.ref)
      })
    this.attaching.set(record.ref, promise)
    return await promise
  }

  private async attachRecordInner(record: StoredSession): Promise<AttachResult> {
    if (this.closed) return { status: "unknown" }
    let project: string
    try {
      project = await this.canonicalProject()
    } catch {
      return { status: "unknown" }
    }
    if (record.project !== project || record.workspace !== project) return { status: "unknown" }
    let client: CopilotClient
    let sdk: CopilotSdk
    try {
      const state = await this.getClient()
      client = state.client
      sdk = state.sdk
    } catch {
      return { status: "unknown" }
    }
    let profiles: CopilotProfile[]
    try {
      profiles = await this.listProfiles()
    } catch {
      return { status: "unknown" }
    }
    const profile = this.findProfileForRecord(profiles, record)
    if (!profile) return { status: "unknown" }

    const metadataCheck = await this.nativeMetadata(client, record.ref)
    if (metadataCheck.status !== "ok") return { status: "unknown" }
    const metadata = metadataCheck.metadata as {
      sessionId?: unknown
      context?: { workingDirectory?: unknown }
    } | undefined
    if (metadata === undefined) return { status: "missing" }
    if (metadata.sessionId !== record.ref) return { status: "unknown" }
    if (metadata.context?.workingDirectory !== record.workspace) return { status: "unknown" }

    let base: SessionBaseConfig
    try {
      base = await this.sessionBaseConfig(client, sdk, profiles, profile, record.workspace)
    } catch {
      return { status: "unknown" }
    }
    const resumeConfig: ResumeSessionConfig = { ...base, continuePendingWork: false }
    let native: CopilotSession
    try {
      native = await client.resumeSession(record.ref, resumeConfig)
    } catch (error) {
      if (isNotFoundError(error) && Object.keys(record.submissions).length === 0) return { status: "missing" }
      return { status: "unknown" }
    }
    if (!native || native.sessionId !== record.ref) {
      try { await native?.disconnect?.() } catch { /* best effort cleanup */ }
      return { status: "unknown" }
    }
    try {
      await this.verifyAgentBinding(native, profile, record.agent.model, false)
    } catch {
      try { await native.disconnect?.() } catch { /* best effort cleanup */ }
      return { status: "unknown" }
    }

    const session = this.hydrateSession(record, native, profile)
    this.sessions.set(session.ref, session)
    try {
      this.subscribe(session)
    } catch {
      this.sessions.delete(session.ref)
      try { await native.disconnect?.() } catch { /* best effort cleanup */ }
      return { status: "unknown" }
    }
    if (typeof native.getEvents !== "function") {
      this.sessions.delete(session.ref)
      try { session.unsubscribe?.(); await native.disconnect?.() } catch { /* best effort cleanup */ }
      return { status: "unknown" }
    }
    let events: unknown[]
    try {
      events = (await native.getEvents()) as unknown[]
    } catch {
      this.sessions.delete(session.ref)
      try { session.unsubscribe?.(); await native.disconnect?.() } catch { /* best effort cleanup */ }
      return { status: "unknown" }
    }
    session.replayTurn = undefined
    for (const event of events) {
      this.handleEvent(session, event as RawEvent, true)
    }
    session.replayTurn = undefined
    this.finalizeRecoveredState(session)
    try {
      await this.persistSession(session)
    } catch {
      session.persistFailed = true
      session.state = "unknown"
      session.activeTurn = false
    }
    return { status: "ok", session }
  }

  private finalizeRecoveredState(session: SessionRecord): void {
    const latest = session.submission === undefined ? undefined : session.submissions.get(session.submission)
    if (!latest) {
      session.state = "starting"
      session.activeTurn = false
      delete session.finishedAt
      delete session.error
      return
    }
    session.currentTurn = session.turns.get(latest.turnID) ?? session.currentTurn
    if (latest.messageId !== undefined) session.messageId = latest.messageId
    const terminal = latest.terminal
    if (terminal && !session.foreignNewerActivity && !session.alreadyInUse) {
      session.state = storedTerminalFor(terminal.state)
      session.finishedAt = terminal.finishedAt
      session.activeTurn = false
      session.consumed = true
      if (terminal.error === undefined) delete session.error
      else session.error = terminal.error
      if (session.currentTurn) {
        session.currentTurn.terminal = true
        session.currentTurn.finishedAt = terminal.finishedAt
      }
      return
    }
    session.state = "unknown"
    session.activeTurn = false
    delete session.finishedAt
    delete session.error
  }

  private async attachByRef(ref: string): Promise<SessionRecord | undefined> {
    const live = this.sessions.get(ref)
    if (live) return live
    const loaded = await this.loadStoredRecord(ref)
    if (loaded.status !== "ok") return undefined
    const attached = await this.attachRecord(loaded.record)
    return attached.status === "ok" ? attached.session : undefined
  }

  async recoverSession(input: {
    ref: SessionRef
    metadata: Record<string, string>
    parent?: SessionRef
    workspace?: string
  }): Promise<SessionRecoveryState> {
    const loaded = await this.loadStoredRecord(input.ref)
    if (loaded.status !== "ok") return "unknown"
    if (!await this.recordMatchesInput(loaded.record, input)) return "unknown"
    const attached = await this.attachRecord(loaded.record)
    if (attached.status === "ok") return "created"
    if (attached.status === "missing") {
      return Object.keys(loaded.record.submissions).length === 0 ? "missing" : "unknown"
    }
    return "unknown"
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

  private ensureTurn(session: SessionRecord, submission: string, at: number): TurnRecord {
    const turnID = boundedRef(submission, "flowgraph:turn:")
    const existing = session.turns.get(turnID)
    if (existing) return existing
    const turn: TurnRecord = {
      turnID,
      submission,
      startedAt: at,
      terminal: false,
      usageReceipts: new Map(),
      expectedCalls: new Set(),
      audit: new Map(),
      mutatingKeys: new Set(),
    }
    session.turns.set(turnID, turn)
    while (session.turns.size > MAX_TURNS) {
      const oldest = session.turns.keys().next().value
      if (oldest === undefined) break
      session.turns.delete(oldest)
    }
    return turn
  }

  private pruneSubmissions(session: SessionRecord): void {
    while (session.submissions.size > MAX_SUBMISSIONS) {
      const oldest = session.submissions.keys().next().value
      if (oldest === undefined) break
      if (oldest === session.submission) break
      session.submissions.delete(oldest)
    }
  }

  private startTurnIfNeeded(session: SessionRecord, at: number): TurnRecord | undefined {
    if (session.currentTurn) return session.currentTurn
    if (!session.submission) return undefined
    return this.ensureTurn(session, session.submission, at)
  }

  private async rejectBeforeAdmission(
    session: SessionRecord,
    submission: string,
    reason: "cancelled" | "aborted",
    at: number,
    existing?: StoredSubmission,
  ): Promise<never> {
    const record = existing ?? {
      submission,
      turnID: boundedRef(submission, "flowgraph:turn:"),
      state: "not_admitted" as const,
      startedAt: at,
    }
    record.state = "not_admitted"
    delete record.intentAt
    session.submissions.set(submission, record)
    this.pruneSubmissions(session)
    session.submission = submission
    session.currentTurnMessageId = undefined
    session.consumed = false
    session.activeTurn = false
    if (session.currentTurn && !session.currentTurn.terminal) {
      session.currentTurn.terminal = true
      session.currentTurn.finishedAt = at
    }
    if (reason === "cancelled" || session.cancelRequested) {
      session.state = "cancelled"
      session.finishedAt = at
    } else if (!isTerminal(session.state)) {
      session.state = "unknown"
      delete session.finishedAt
    }
    await this.persistSession(session).catch(() => {
      session.persistFailed = true
      session.state = "unknown"
      session.activeTurn = false
    })
    this.notifySession(session.ref)
    throw new Error(`Copilot prompt was not admitted: ${reason} before send`)
  }

  async submit(input: {
    session: SessionRef
    submission: string
    text: string
    metadata?: Record<string, string>
    workspace?: string
  }): Promise<void> {
    const session = await this.attachByRef(input.session)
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
    const pendingSubmit = { submission: input.submission, cancelled: false, aborted: false }
    session.pendingSubmit = pendingSubmit
    try {
      try {
        this.subscribe(session)
        await this.requireAuth()
      } catch (error) {
        session.activeTurn = false
        const at = Date.now()
        session.submissions.set(input.submission, {
          submission: input.submission,
          turnID: boundedRef(input.submission, "flowgraph:turn:"),
          state: "not_admitted",
          startedAt: at,
        })
        this.pruneSubmissions(session)
        if (pendingSubmit.cancelled || session.cancelRequested) {
          session.state = "cancelled"
          session.finishedAt = at
        }
        await this.persistSession(session).catch(() => undefined)
        throw new Error(`Copilot prompt was not admitted: ${messageOf(error)}`)
      }
      if (pendingSubmit.cancelled || pendingSubmit.aborted) {
        await this.rejectBeforeAdmission(session, input.submission, pendingSubmit.cancelled ? "cancelled" : "aborted", Date.now())
      }

      const at = Date.now()
      if (session.currentTurn && !session.currentTurn.terminal) session.currentTurn.terminal = true
      const turnID = boundedRef(input.submission, "flowgraph:turn:")
      const turn: TurnRecord = {
        turnID,
        submission: input.submission,
        startedAt: at,
        terminal: false,
        usageReceipts: new Map(),
        expectedCalls: new Set(),
        audit: new Map(),
        mutatingKeys: new Set(),
      }
      session.turns.set(turnID, turn)
      while (session.turns.size > MAX_TURNS) {
        const oldest = session.turns.keys().next().value
        if (oldest === undefined) break
        session.turns.delete(oldest)
      }
      session.currentTurn = turn
      session.currentTurnMessageId = undefined
      session.submission = input.submission
      session.messageId = undefined
      session.consumed = false
      session.cancelRequested = false
      session.abortObserved = false
      delete session.finishedAt
      delete session.error
      session.state = "starting"
      const submissionRecord: StoredSubmission = {
        submission: input.submission,
        turnID,
        state: "intent",
        startedAt: at,
        intentAt: at,
      }
      session.submissions.set(input.submission, submissionRecord)
      this.pruneSubmissions(session)

      // Persist intent strictly before the native send so a crash before this
      // point provably never admitted the prompt.
      try {
        await this.persistSession(session)
      } catch (error) {
        submissionRecord.state = "unknown"
        session.activeTurn = false
        session.state = "unknown"
        throw new Error(`Copilot prompt was not admitted: could not persist admission intent: ${messageOf(error)}`)
      }
      if (pendingSubmit.cancelled || pendingSubmit.aborted) {
        await this.rejectBeforeAdmission(
          session,
          input.submission,
          pendingSubmit.cancelled ? "cancelled" : "aborted",
          Date.now(),
          submissionRecord,
        )
      }
      if (session.pendingSubmit === pendingSubmit) delete session.pendingSubmit

      let messageId: string
    try {
      messageId = await session.native.send({ prompt: input.text, clientTurnId: input.submission })
    } catch (error) {
      if (submissionRecord.state === "admitted") {
        if (!isTerminal(session.state)) session.activeTurn = true
        return
      }
      if (typeof session.native.getEvents === "function") {
        try {
          const events = await session.native.getEvents()
          const match = matchingUserMessage(
            events as unknown[],
            input.submission,
            submissionRecord.messageId ?? session.messageId,
          )
          if (match) {
            const matchMessageId = typeof match.data.messageId === "string" && match.data.messageId.length > 0
              ? match.data.messageId
              : undefined
            submissionRecord.state = "admitted"
            submissionRecord.admittedAt = eventTime(match.event)
            if (matchMessageId !== undefined) {
              submissionRecord.messageId = matchMessageId
              session.messageId = matchMessageId
              session.currentTurnMessageId = matchMessageId
            }
            session.consumed = true
            if (session.state === "starting" || session.state === "unknown") session.state = "running"
            session.activeTurn = true
            await this.persistSession(session).catch(() => {
              session.persistFailed = true
              session.state = "unknown"
              session.activeTurn = false
            })
            this.notifySession(session.ref)
            return
          }
        } catch { /* Unconfirmed history remains unknown. */ }
      }
      submissionRecord.state = "unknown"
      session.activeTurn = false
      if (!isTerminal(session.state)) session.state = "unknown"
      await this.persistSession(session).catch(() => undefined)
      this.notifySession(session.ref)
      throw new Error(`Copilot prompt admission could not be confirmed: ${messageOf(error)}`)
    }
    if (typeof messageId !== "string" || messageId.length === 0) {
      submissionRecord.state = "unknown"
      session.activeTurn = false
      if (!isTerminal(session.state)) session.state = "unknown"
      await this.persistSession(session).catch(() => undefined)
      this.notifySession(session.ref)
      throw new Error("Copilot SDK send() returned no admission message ID")
    }
    session.messageId = messageId
    submissionRecord.state = "admitted"
    submissionRecord.admittedAt = Date.now()
    submissionRecord.messageId = messageId
    if (session.state === "starting") session.state = "running"
    try {
      await this.persistSession(session)
    } catch (error) {
      session.persistFailed = true
      session.state = "unknown"
      session.activeTurn = false
      this.notifySession(session.ref)
      throw new Error(`Copilot prompt admission could not be persisted: ${messageOf(error)}`)
    }
      this.notifySession(session.ref)
    } finally {
      if (session.pendingSubmit === pendingSubmit) delete session.pendingSubmit
    }
  }

  async submissionState(ref: string, submission: string): Promise<SubmissionState> {
    if (submission.length < 1 || submission.length > 128) return "unknown"
    let session = this.sessions.get(ref)
    if (!session) {
      const loaded = await this.loadStoredRecord(ref)
      if (loaded.status !== "ok") return "unknown"
      const stored = loaded.record.submissions[submission]
      if (stored?.state === "admitted") return "admitted"
      if (stored?.state === "not_admitted") return "not_admitted"
      const attached = await this.attachRecord(loaded.record)
      if (attached.status !== "ok") return "unknown"
      session = attached.session
    }
    const recorded = session.submissions.get(submission)
    if (recorded?.state === "admitted") return "admitted"
    if (recorded?.state === "not_admitted") return "not_admitted"
    if (session.activeTurn) return "unknown"
    if (typeof session.native.getEvents !== "function") return "unknown"
    let events: unknown[]
    try {
      events = (await session.native.getEvents()) as unknown[]
    } catch {
      return "unknown"
    }
    const match = matchingUserMessage(events, submission, recorded?.messageId ?? session.messageId)
    if (match) {
      if (recorded) {
        recorded.state = "admitted"
        recorded.admittedAt ??= eventTime(match.event)
        if (typeof match.data.messageId === "string" && match.data.messageId.length > 0 && recorded.messageId === undefined) {
          recorded.messageId = match.data.messageId
        }
        this.persistLater(session)
        this.notifySession(session.ref)
      }
      return "admitted"
    }
    // A durable submission entry (intent/unknown) may still be in flight; an
    // empty transcript after a restart never turns it into not_admitted.
    if (recorded) return "unknown"
    if (historyProvesAbsence(session, events)) return "not_admitted"
    return "unknown"
  }

  async pendingPermissions(ref: string): Promise<PendingPermissions> {
    const session = await this.attachByRef(ref)
    if (!session) return { state: "unknown" }
    const permissionsRpc = (session.native as unknown as {
      rpc?: { permissions?: { pendingRequests?: () => Promise<{ items?: Array<{ requestId?: string; request?: Record<string, any> }> }> } }
    }).rpc?.permissions?.pendingRequests
    const localItems = () => session.pendingPermissions.size > 0
      ? { state: "pending" as const, items: [...session.pendingPermissions.values()].slice(0, 50) }
      : { state: "unknown" as const }
    if (typeof permissionsRpc !== "function") return localItems()
    let rpcItems: Array<{ nativeId: string; request: Record<string, any>; summary: PermissionRecord }>
    try {
      const result = await permissionsRpc.call(
        (session.native as unknown as { rpc: { permissions: unknown } }).rpc.permissions,
      )
      if (!result || !Array.isArray(result.items)) return localItems()
      rpcItems = result.items.map((item) => {
        const nativeId = typeof item.requestId === "string" && item.requestId ? item.requestId : "permission"
        const request = item.request && typeof item.request === "object" ? item.request : {}
        const summary = summarizePermission(nativeId, request)
        session.pendingRequestDetails.set(nativeId, { summary, request })
        return { nativeId, request, summary }
      })
    } catch {
      return localItems()
    }
    const combined = new Map<string, PermissionRecord>()
    for (const item of rpcItems) combined.set(item.summary.requestID, item.summary)
    for (const item of session.pendingPermissions.values()) {
      if (!combined.has(item.requestID)) combined.set(item.requestID, item)
    }
    if (combined.size === 0) return { state: "none" }
    return { state: "pending", items: [...combined.values()].slice(0, 50) }
  }

  async pendingPermissionRequest(ref: string, requestID: string): Promise<Record<string, any> | undefined> {
    if (typeof requestID !== "string" || requestID.length < 1 || requestID.length > 256) return undefined
    const session = await this.attachByRef(ref)
    if (!session) return undefined
    for (const [nativeID, detail] of session.pendingRequestDetails) {
      if (nativeID === requestID || detail.summary.requestID === requestID) return detail.request
    }
    const permissionsRpc = (session.native as unknown as {
      rpc?: { permissions?: { pendingRequests?: () => Promise<{ items?: Array<{ requestId?: string; request?: Record<string, any> }> }> } }
    }).rpc?.permissions
    if (typeof permissionsRpc?.pendingRequests !== "function") return undefined
    try {
      const listed = await permissionsRpc.pendingRequests.call(permissionsRpc)
      const item = listed?.items?.find((entry) => {
        const id = typeof entry.requestId === "string" && entry.requestId ? entry.requestId : "permission"
        return id === requestID || boundedRef(id, "flowgraph:permission:") === requestID
      })
      if (!item) return undefined
      const nativeID = typeof item.requestId === "string" && item.requestId ? item.requestId : "permission"
      const request = item.request && typeof item.request === "object" ? item.request : {}
      session.pendingRequestDetails.set(nativeID, { summary: summarizePermission(nativeID, request), request })
      return request
    } catch {
      return undefined
    }
  }

  async resolvePermission(
    ref: string,
    requestID: string,
    decision: CopilotPermissionResolution,
    feedback?: string,
  ): Promise<boolean> {
    if (decision !== "approve-once" && decision !== "reject") return false
    if (typeof requestID !== "string" || requestID.length < 1 || requestID.length > 256) return false
    const session = await this.attachByRef(ref)
    if (!session) return false
    const permissionsRpc = (session.native as unknown as {
      rpc?: {
        permissions?: {
          pendingRequests?: () => Promise<{ items?: Array<{ requestId?: string; request?: Record<string, any> }> }>
          handlePendingPermissionRequest?: (params: {
            requestId: string
            result: PermissionRequestResult
          }) => Promise<{ success?: boolean } | undefined>
        }
      }
    }).rpc?.permissions
    if (typeof permissionsRpc?.handlePendingPermissionRequest !== "function") return false
    let nativeId = [...session.pendingRequestDetails.values()].find((item) => item.summary.requestID === requestID)
      ? [...session.pendingRequestDetails.entries()].find(([, item]) => item.summary.requestID === requestID)?.[0]
      : undefined
    if (nativeId === undefined && session.pendingRequestDetails.has(requestID)) nativeId = requestID
    if (nativeId === undefined && session.pendingPermissions.has(requestID)) nativeId = requestID
    let requestDetail = nativeId === undefined ? undefined : session.pendingRequestDetails.get(nativeId)?.request
    if (nativeId === undefined && typeof permissionsRpc.pendingRequests === "function") {
      try {
        const listed = await permissionsRpc.pendingRequests.call(permissionsRpc)
        const item = listed?.items?.find((entry) => {
          const id = typeof entry.requestId === "string" && entry.requestId ? entry.requestId : "permission"
          return id === requestID || boundedRef(id, "flowgraph:permission:") === requestID
        })
        if (item) {
          nativeId = typeof item.requestId === "string" && item.requestId ? item.requestId : "permission"
          requestDetail = item.request && typeof item.request === "object" ? item.request : {}
          session.pendingRequestDetails.set(nativeId, {
            summary: summarizePermission(nativeId, requestDetail),
            request: requestDetail,
          })
        }
      } catch {
        return false
      }
    }
    if (nativeId === undefined) return false
    if (requestDetail && isElevatedPermissionRequest(requestDetail)) {
      decision = "reject"
      feedback = "Managed approval and sandbox escalation requests cannot be approved by a host decision."
    }
    const result: PermissionRequestResult = decision === "approve-once"
      ? { kind: "approve-once" }
      : { kind: "reject", feedback: (feedback ?? "The host denied this permission request.").slice(0, 500) }
    try {
      const applied = await permissionsRpc.handlePendingPermissionRequest.call(permissionsRpc, {
        requestId: nativeId,
        result,
      })
      if (applied?.success !== true) return false
      session.pendingPermissions.delete(nativeId)
      session.pendingRequestDetails.delete(nativeId)
      this.notifySession(session.ref)
      return true
    } catch {
      return false
    }
  }

  async cancel(ref: string): Promise<boolean> {
    const session = await this.attachByRef(ref)
    if (!session) return false
    if (session.pendingSubmit) {
      if (session.pendingSubmit.cancelled) return false
      session.pendingSubmit.cancelled = true
      session.cancelRequested = true
      session.state = "cancelled"
      session.finishedAt = Date.now()
      return true
    }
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
    const session = await this.attachByRef(ref)
    if (!session) {
      return { sessionRef: ref, state: "unknown", backgroundWork: { state: "unknown" } }
    }
    await this.flush(session)
    await this.captureUsageMetrics(session)
    const state = session.state
    const accounting = this.accountingSnapshot(session)
    return {
      sessionRef: ref,
      state,
      ...(isTerminal(state) && session.finishedAt !== undefined ? { finishedAt: session.finishedAt } : {}),
      ...(accounting.usage === undefined ? {} : { usage: accounting.usage }),
      ...(accounting.audit === undefined ? {} : { audit: accounting.audit }),
      ...(accounting.turns.length === 0 ? {} : { turnAccounting: accounting.turns }),
      backgroundWork: { state: "unknown" },
      ...(session.error === undefined ? {} : { error: session.error }),
    }
  }

  private async captureUsageMetrics(session: SessionRecord): Promise<void> {
    const turn = session.currentTurn
    if (!turn || !turn.terminal || turn.usageReceipts.size > 0 || session.turns.size !== 1) return
    const usageRpc = (session.native as unknown as {
      rpc?: { usage?: { getMetrics?: () => Promise<unknown> } }
    }).rpc?.usage
    if (typeof usageRpc?.getMetrics !== "function") return
    let result: {
      modelMetrics?: Record<string, { usage?: Record<string, unknown> } | undefined>
    } | undefined
    try {
      result = await usageRpc.getMetrics.call(usageRpc) as typeof result
    } catch {
      return
    }
    if (!result || !result.modelMetrics || typeof result.modelMetrics !== "object") return
    let input = 0
    let output = 0
    let reasoning = 0
    let cacheRead = 0
    let cacheWrite = 0
    let observed = false
    for (const metric of Object.values(result.modelMetrics)) {
      const usage = metric?.usage
      if (!usage) continue
      const values = [
        finiteNumber(usage.inputTokens),
        finiteNumber(usage.outputTokens),
        finiteNumber(usage.reasoningTokens) ?? 0,
        finiteNumber(usage.cacheReadTokens),
        finiteNumber(usage.cacheWriteTokens),
      ]
      if (values[0] === undefined || values[1] === undefined || values[3] === undefined || values[4] === undefined) continue
      input += values[0]
      output += values[1]
      reasoning += values[2]!
      cacheRead += values[3]
      cacheWrite += values[4]
      observed = true
    }
    if (!observed) return
    const receipt: UsageReceipt = {
      usage: {
        input,
        output,
        reasoning,
        cacheRead,
        cacheWrite,
        costUSD: 0,
        estimated: true,
        enforced: false,
        source: "provider_reported",
        complete: true,
      },
      complete: true,
    }
    turn.usageReceipts.set("session-metrics", receipt)
    this.persistLater(session)
  }

  private accountingSnapshot(session: SessionRecord): {
    usage?: UsageEstimate
    audit?: ToolAudit
    turns: TurnAccounting[]
  } {
    const records = [...session.turns.values()].slice(-MAX_TURNS)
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
    const retained = entries.slice(-MAX_AUDIT_ENTRIES)
    return {
      toolCalls: retained,
      mutatingToolCalls: record.mutatingKeys.size,
    }
  }

  private currentSubmissionRecord(session: SessionRecord): StoredSubmission | undefined {
    if (session.submission === undefined) return undefined
    return session.submissions.get(session.submission)
  }

  private findSubmissionForMessage(
    session: SessionRecord,
    clientTurnId: string | undefined,
    messageId: string | undefined,
  ): StoredSubmission | undefined {
    if (clientTurnId !== undefined) {
      const direct = session.submissions.get(clientTurnId)
      if (direct) return direct
    }
    if (messageId !== undefined) {
      for (const record of session.submissions.values()) {
        if (record.messageId === messageId || record.submission === messageId) return record
      }
    }
    return undefined
  }

  private setTerminal(
    session: SessionRecord,
    submission: string,
    state: StoredTerminalState,
    at: number,
    options: { eventId?: string; aborted?: boolean; error?: StoredError } = {},
  ): void {
    const record = session.submissions.get(submission)
    if (!record) return
    record.terminal = {
      state,
      finishedAt: at,
      ...(options.eventId === undefined ? {} : { eventId: options.eventId }),
      ...(options.aborted === undefined ? {} : { aborted: options.aborted }),
      ...(options.error === undefined ? {} : { error: options.error }),
    }
    const turn = session.turns.get(record.turnID)
    if (turn) {
      turn.terminal = true
      turn.finishedAt = at
    }
  }

  private handleEvent(session: SessionRecord, event: RawEvent, replay = false): void {
    const type = event.type
    if (!type) return
    const eventId = typeof event.id === "string" && event.id.length > 0 ? event.id : undefined
    if (eventId !== undefined) {
      if (session.seenEvents.has(eventId)) return
      session.seenEvents.add(eventId)
      if (session.seenEvents.size > MAX_SEEN_EVENTS) {
        const first = session.seenEvents.values().next().value
        if (first !== undefined) session.seenEvents.delete(first)
      }
    }
    const root = event.agentId === undefined || event.agentId.length === 0
    const data = event.data ?? {}
    const at = eventTime(event)
    let changed = true
    switch (type) {
      case "session.resume": {
        if (replay && data.alreadyInUse === true) session.alreadyInUse = true
        changed = false
        break
      }
      case "user.message": {
        if (!root) { changed = false; break }
        const clientTurnId = typeof data.clientTurnId === "string" ? data.clientTurnId : undefined
        const messageId = typeof data.messageId === "string" && data.messageId.length > 0 ? data.messageId : undefined
        if (replay) {
          const record = this.findSubmissionForMessage(session, clientTurnId, messageId)
          if (!record) {
            const latest = this.currentSubmissionRecord(session)
            if (latest) {
              const latestTerminalAt = latest.terminal?.finishedAt ?? latest.startedAt
              if (latestTerminalAt !== undefined && at > latestTerminalAt) session.foreignNewerActivity = true
            }
            changed = false
            break
          }
          if (record.state === "intent" || record.state === "unknown") {
            record.state = "admitted"
            record.admittedAt ??= at
          }
          if (messageId !== undefined && record.messageId === undefined) record.messageId = messageId
          const turn = this.ensureTurn(session, record.submission, record.startedAt ?? at)
          session.replayTurn = turn
          if (record.submission === session.submission) {
            session.consumed = true
            if (messageId !== undefined) {
              session.currentTurnMessageId = messageId
              session.messageId ??= messageId
            }
          } else if (record.startedAt !== undefined) {
            const latest = this.currentSubmissionRecord(session)
            if (latest?.startedAt !== undefined && record.startedAt > latest.startedAt) session.foreignNewerActivity = true
          }
          break
        }
        if (clientTurnId !== undefined) {
          const recorded = session.submissions.get(clientTurnId)
          if (recorded) {
            if (recorded.state === "intent" || recorded.state === "unknown") {
              recorded.state = "admitted"
              recorded.admittedAt ??= at
            }
            if (messageId !== undefined && recorded.messageId === undefined) recorded.messageId = messageId
          }
        }
        const matches = session.submission !== undefined &&
          (clientTurnId === session.submission || (messageId !== undefined && (messageId === session.messageId || messageId === session.currentTurnMessageId)))
        if (matches) {
          session.consumed = true
          if (messageId !== undefined) {
            session.currentTurnMessageId = messageId
            if (session.messageId === undefined) session.messageId = messageId
          }
          const recorded = session.submissions.get(session.submission!)
          if (recorded) {
            recorded.state = "admitted"
            recorded.admittedAt ??= at
            if (messageId !== undefined && recorded.messageId === undefined) recorded.messageId = messageId
          }
          if (session.state === "starting") session.state = "running"
          if (!isTerminal(session.state)) session.activeTurn = true
          this.startTurnIfNeeded(session, at)
        } else if (clientTurnId !== undefined && !session.submissions.has(clientTurnId)) {
          changed = false
        }
        break
      }
      case "assistant.message": {
        if (!replay && data.originatingMessageId !== undefined && session.messageId !== undefined &&
            data.originatingMessageId !== session.messageId) {
          changed = false
          break
        }
        const turn = replay ? session.replayTurn : this.startTurnIfNeeded(session, at)
        if (!turn) { changed = false; break }
        const apiCallId = typeof data.apiCallId === "string" && data.apiCallId ? data.apiCallId : undefined
        if (apiCallId !== undefined) turn.expectedCalls.add(apiCallId)
        break
      }
      case "assistant.usage": {
        const turn = replay ? session.replayTurn : this.startTurnIfNeeded(session, at)
        if (!turn) { changed = false; break }
        const input = finiteNumber(data.inputTokens)
        const output = finiteNumber(data.outputTokens)
        const reasoning = finiteNumber(data.reasoningTokens)
        const cacheRead = finiteNumber(data.cacheReadTokens)
        const cacheWrite = finiteNumber(data.cacheWriteTokens)
        if (input === undefined && output === undefined && reasoning === undefined && cacheRead === undefined && cacheWrite === undefined) {
          changed = false
          break
        }
        const complete = input !== undefined && output !== undefined
        const apiCallId = typeof data.apiCallId === "string" && data.apiCallId ? data.apiCallId : undefined
        const usageId = typeof data.accounting?.usageId === "string" && data.accounting.usageId ? data.accounting.usageId : undefined
        const contentKey = `content:${sha256(JSON.stringify(stableSort({ agentId: event.agentId ?? "", timestamp: event.timestamp ?? "", data })))}`
        const key = usageId || apiCallId || (eventId === undefined ? contentKey : `event:${eventId}`)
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
      case "tool.execution_partial_result":
      case "tool.execution_progress":
      case "tool.shell_output":
        changed = false
        break
      case "tool.execution_start": {
        const toolCallId = typeof data.toolCallId === "string" && data.toolCallId ? data.toolCallId : undefined
        if (!toolCallId) { changed = false; break }
        const turn = replay ? session.replayTurn : this.startTurnIfNeeded(session, at)
        if (!turn) { changed = false; break }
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
        if (!toolCallId) { changed = false; break }
        const turn = replay ? session.replayTurn : this.startTurnIfNeeded(session, at)
        if (!turn) { changed = false; break }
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
        if (data.resolvedByHook === true) { changed = false; break }
        const requestId = typeof data.requestId === "string" && data.requestId ? data.requestId : undefined
        if (!requestId) { changed = false; break }
        const request = data.promptRequest && typeof data.promptRequest === "object"
          ? data.promptRequest as Record<string, any>
          : data.permissionRequest && typeof data.permissionRequest === "object"
            ? data.permissionRequest as Record<string, any>
            : {}
        const summary = summarizePermission(requestId, request)
        session.pendingPermissions.set(requestId, summary)
        session.pendingRequestDetails.set(requestId, { summary, request })
        break
      }
      case "permission.completed": {
        const requestId = typeof data.requestId === "string" && data.requestId ? data.requestId : undefined
        if (requestId === undefined) { changed = false; break }
        session.pendingPermissions.delete(requestId)
        session.pendingRequestDetails.delete(requestId)
        break
      }
      case "session.idle": {
        if (replay || !root) { changed = false; break }
        if (data.aborted === true && session.pendingSubmit) session.pendingSubmit.aborted = true
        if (isTerminal(session.state)) { changed = false; break }
        if (!session.submission) {
          session.state = "unknown"
          session.activeTurn = false
          break
        }
        const current = this.currentSubmissionRecord(session)
        if (session.currentTurn && at < session.currentTurn.startedAt) {
          changed = false
          break
        }
        const admitted = current?.state === "admitted"
        if (data.aborted === true) {
          if (!admitted && !session.consumed) {
            session.state = "unknown"
          } else {
            session.state = session.cancelRequested || session.abortObserved ? "cancelled" : "interrupted"
            session.finishedAt = at
            session.activeTurn = false
            this.finishCurrentTurn(session, at)
            this.setTerminal(session, session.submission, session.state, at, {
              ...(eventId === undefined ? {} : { eventId }),
              aborted: true,
            })
          }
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
        this.setTerminal(session, session.submission, "succeeded", at, eventId === undefined ? {} : { eventId })
        break
      }
      case "abort": {
        if (replay || !root) { changed = false; break }
        if (session.pendingSubmit) session.pendingSubmit.aborted = true
        session.abortObserved = true
        break
      }
      case "session.error": {
        if (!root) { changed = false; break }
        const current = this.currentSubmissionRecord(session)
        if (replay) {
          if (!current || current.terminal) { changed = false; break }
          const originating = typeof data.originatingMessageId === "string" ? data.originatingMessageId : undefined
          if (originating !== undefined && (current.messageId === undefined || originating !== current.messageId)) {
            changed = false
            break
          }
          if (originating === undefined && current.startedAt !== undefined && at < current.startedAt) {
            changed = false
            break
          }
        } else {
          if (isTerminal(session.state)) { changed = false; break }
          const originating = typeof data.originatingMessageId === "string" ? data.originatingMessageId : undefined
          if (originating !== undefined && session.messageId !== undefined && originating !== session.messageId) {
            changed = false
            break
          }
          if (session.currentTurn && at < session.currentTurn.startedAt) {
            changed = false
            break
          }
        }
        const errorType = textField(data.errorType) ?? "copilot_error"
        const errorCode = textField(data.errorCode)
        const base = textField(data.message) ?? "Copilot execution failed"
        const suffix = [errorCode, finiteNumber(data.statusCode) === undefined ? undefined : `status ${data.statusCode}`]
          .filter((item): item is string => item !== undefined)
          .join(", ")
        const retryAfterMs = finiteNumber(data.retryAfterMs) ??
          (finiteNumber(data.retryAfterSeconds) === undefined ? undefined : Math.ceil(finiteNumber(data.retryAfterSeconds)! * 1_000))
        const error: StoredError = {
          message: (suffix ? `${base} [${suffix}]` : base).slice(0, 1_000),
          type: errorType.slice(0, 120),
          ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
        }
        session.error = error
        session.state = "failed"
        session.finishedAt = at
        session.activeTurn = false
        this.finishCurrentTurn(session, at)
        if (session.submission !== undefined) {
          this.setTerminal(session, session.submission, "failed", at, {
            ...(eventId === undefined ? {} : { eventId }),
            error,
          })
        }
        break
      }
      case "session.shutdown": {
        if (!root) { changed = false; break }
        const current = this.currentSubmissionRecord(session)
        if (replay) {
          if (!current || current.terminal) { changed = false; break }
          if (current.startedAt !== undefined && at < current.startedAt) { changed = false; break }
          if (data.shutdownType !== "error") { changed = false; break }
          const reason = textField(data.errorReason) ?? "Copilot session shut down with an error"
          const error: StoredError = { message: reason.slice(0, 1_000), type: "copilot_shutdown" }
          session.error = error
          session.state = "failed"
          session.finishedAt = at
          session.activeTurn = false
          this.finishCurrentTurn(session, at)
          this.setTerminal(session, current.submission, "failed", at, {
            ...(eventId === undefined ? {} : { eventId }),
            error,
          })
          break
        }
        if (isTerminal(session.state)) { changed = false; break }
        if (session.state === "starting" || session.state === "running") {
          if (data.shutdownType === "error") {
            const reason = textField(data.errorReason) ?? "Copilot session shut down with an error"
            const error: StoredError = { message: reason.slice(0, 1_000), type: "copilot_shutdown" }
            session.error = error
            session.state = "failed"
            this.finishCurrentTurn(session, at)
            if (session.submission !== undefined) {
              this.setTerminal(session, session.submission, "failed", at, {
                ...(eventId === undefined ? {} : { eventId }),
                error,
              })
            }
          } else {
            session.state = "unknown"
            this.finishCurrentTurn(session, at)
          }
          session.finishedAt = at
          session.activeTurn = false
        } else {
          changed = false
        }
        break
      }
      default:
        changed = false
    }
    if (changed && !replay) {
      this.persistLater(session)
      this.notifySession(session.ref)
    }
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
    await Promise.all([...this.sessions.values()].map((session) => this.flush(session)))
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
  if (session.activeTurn) return false
  const current = session.submission === undefined ? undefined : session.submissions.get(session.submission)
  if (current?.state === "intent" || current?.state === "unknown") return false
  return events.every((raw) => {
    const event = raw as RawEvent
    return event.type !== "user.message"
  })
}
