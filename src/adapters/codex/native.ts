import { randomUUID } from "node:crypto"
import { promises as fs } from "node:fs"
import path from "node:path"
import { parse as parseToml } from "smol-toml"
import { PLUGIN_VERSION } from "../../version.js"
import type { SessionReuseState } from "../../execution/harness.js"
import { sha256 } from "../../util/hash.js"
import { startAppServer } from "./app-server.js"

export type CodexProfile = {
  id: string
  name: string
  description: string
  instructions: string
  codexModel?: string
  effort?: string
  selectable: true
  mode: "all"
  hidden: false
}

export type CodexAuditEntry = {
  name: string
  status: "completed" | "running" | "error"
  at: number
  mutating: boolean
  nativeID?: string
}

export type CodexAudit = {
  toolCalls: CodexAuditEntry[]
  mutatingToolCalls: number
}

type PendingRequest = {
  method: string
  params: Record<string, unknown>
  reply: (id: string | number, result?: unknown, error?: { code: number; message: string }) => void
}

export type CodexSession = {
  ref: string
  profile: CodexProfile
  continuityKey?: string
  turnID?: string
  submission?: string
  state: "starting" | "running" | "succeeded" | "failed" | "interrupted" | "unknown"
  finishedAt?: number
  lastReadAt?: number
  result?: unknown
  summary?: string
  error?: string
  audit?: CodexAudit
  pending: Map<string | number, PendingRequest>
}

export type CodexNativeOptions = {
  workspace: string
  agentDirectory: string
  sessionDirectory: string
  protectedStateDirectory: string
  codexHome: string
  codex: string
  pluginID: string
  env?: NodeJS.ProcessEnv
}

export type CodexCapabilities = {
  id: string
  displayName: string
  version: string
  agents: { discovery: "native" | "configured" }
  sessions: { runScope: boolean; adoptLegacyRuns: boolean; reuse?: boolean }
  results: { mechanism: "native_tool" | "structured_output" | "mcp_tool" | "none"; corrections: boolean }
  permissions: { survivesRestart: boolean; approval: "native" | "host" | "none" }
  security: {
    nativePermissions: boolean
    protectedPaths: "tool_hook" | "approval_hook" | "best_effort" | "none"
    backgroundWork: "blocked" | "unobservable"
  }
  usage: { tokens: boolean; cost: boolean }
  audit: boolean
}

type SubmitInput = {
  session: string
  submission: string
  text: string
  metadata?: Record<string, string>
  workspace?: string
}

type Subscription = (session: string) => void

const APPROVALS = new Set([
  "item/commandExecution/requestApproval", "item/fileChange/requestApproval",
  "item/permissions/requestApproval", "applyPatchApproval", "execCommandApproval",
])

type SessionRecord = {
  profileID: string
  profileFingerprint?: string
  project?: string
  continuityKey?: string
  submission?: string
  turnID?: string
}

function profileFingerprint(profile: CodexProfile): string {
  return sha256(JSON.stringify([profile.id, profile.instructions, profile.codexModel ?? null, profile.effort ?? null]))
}

function nativeTime(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined
  // Codex App Server Turn.completedAt uses Unix seconds, while FlowGraph records milliseconds.
  return value < 100_000_000_000 ? value * 1_000 : value
}

function containsPath(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate)
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
}

function containsClientID(value: unknown, expected: string): boolean {
  if (!value || typeof value !== "object") return false
  if (Array.isArray(value)) return value.some((item) => containsClientID(item, expected))
  return Object.entries(value).some(([key, child]) =>
    ((key === "clientId" || key === "clientUserMessageId") && child === expected) || containsClientID(child, expected))
}

function agentMessageText(turn: unknown): string | undefined {
  const items = (turn as { items?: unknown } | undefined)?.items
  if (!Array.isArray(items)) return undefined
  const message = items.filter((item: any) => item?.type === "agentMessage").at(-1) as { text?: unknown } | undefined
  return typeof message?.text === "string" ? message.text : undefined
}

/**
 * Native Codex app-server session operations shared by the workflow harness
 * wrapper and the direct host adapter. This module owns no workflow result
 * schema, report intake, or graph state.
 */
export class CodexNativeAdapter {
  readonly capabilities: CodexCapabilities = {
    id: "codex-app-server", displayName: "Codex App Server", version: PLUGIN_VERSION,
    agents: { discovery: "configured" as const }, sessions: { runScope: false, adoptLegacyRuns: false, reuse: true },
    results: { mechanism: "none" as const, corrections: false },
    permissions: { survivesRestart: false, approval: "none" as const },
    security: { nativePermissions: true, protectedPaths: "best_effort" as const, backgroundWork: "unobservable" as const },
    usage: { tokens: false, cost: false }, audit: true,
  }

  protected readonly sessions = new Map<string, CodexSession>()
  protected readonly changeListeners = new Set<Subscription>()
  protected app?: ReturnType<typeof startAppServer>

  constructor(protected readonly options: CodexNativeOptions) {}

  observeSessionChanges(listener: (session: string) => void): () => void {
    this.changeListeners.add(listener)
    return () => { this.changeListeners.delete(listener) }
  }

  protected notifySession(ref: string): void {
    for (const listener of this.changeListeners) {
      try { listener(ref) } catch { /* Hint listeners must not disrupt native handling. */ }
    }
  }

  protected recordPath(ref: string): string {
    if (!/^[A-Za-z0-9_-]{1,128}$/u.test(ref)) throw new Error("Codex returned an invalid session reference")
    return path.join(this.options.sessionDirectory, `${ref}.json`)
  }

  private agentDirectoryPath(): string {
    return path.resolve(this.options.workspace, this.options.agentDirectory)
  }

  private profilePath(profileID: string): string {
    if (!/^[a-z][a-z0-9_-]{0,63}$/u.test(profileID)) throw new Error(`invalid Codex agent name: ${profileID}`)
    return path.join(this.agentDirectoryPath(), `${profileID}.toml`)
  }

  protected async saveSession(session: CodexSession): Promise<void> {
    await fs.mkdir(this.options.sessionDirectory, { recursive: true, mode: 0o700 })
    const info = await fs.lstat(this.options.sessionDirectory)
    if (info.isSymbolicLink() || !info.isDirectory()) throw new Error("FlowGraph session storage must be a real directory")
    const protectedRoot = await fs.realpath(this.options.protectedStateDirectory)
    const sessionRoot = await fs.realpath(this.options.sessionDirectory)
    const relative = path.relative(protectedRoot, sessionRoot)
    if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw new Error("FlowGraph session storage cannot leave Codex's private data folder")
    await fs.chmod(this.options.sessionDirectory, 0o700)
    const target = this.recordPath(session.ref)
    const temporary = `${target}.${randomUUID()}.tmp`
    const record: SessionRecord = {
      profileID: session.profile.id,
      profileFingerprint: profileFingerprint(session.profile),
      project: this.options.workspace,
      ...(session.continuityKey === undefined ? {} : { continuityKey: session.continuityKey }),
      ...(session.submission === undefined ? {} : { submission: session.submission }),
      ...(session.turnID === undefined ? {} : { turnID: session.turnID }),
    }
    await fs.writeFile(temporary, JSON.stringify(record), { mode: 0o600 })
    await fs.rename(temporary, target)
  }

  protected async readSessionRecord(ref: string): Promise<SessionRecord | undefined> {
    let raw: string
    try {
      raw = await fs.readFile(this.recordPath(ref), "utf8")
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined
      throw error
    }
    const record = JSON.parse(raw) as Partial<SessionRecord>
    if (typeof record?.profileID !== "string" || record.profileID.length === 0) {
      throw new Error("Codex session record is invalid")
    }
    return record as SessionRecord
  }

  async start(): Promise<void> {
    const app = startAppServer({
      codex: this.options.codex,
      cwd: this.options.workspace,
      env: { ...process.env, ...(this.options.env ?? {}), CODEX_HOME: this.options.codexHome },
      onServerRequest: (request, reply) => {
        const session = this.sessions.get(String(request.params?.threadId ?? ""))
        if (!session || !APPROVALS.has(request.method)) {
          reply(request.id, undefined, { code: -32601, message: "unsupported or unowned Codex request, denied" })
          return
        }
        session.pending.set(request.id, { method: request.method, params: request.params ?? {}, reply })
      },
    })
    this.app = app
    await app.initialize()
  }

  async close(): Promise<void> {
    for (const session of this.sessions.values()) {
      for (const [id, request] of session.pending) {
        request.reply(id, undefined, { code: -32601, message: "FlowGraph host closed, permission denied" })
      }
    }
    await this.app?.close()
  }

  async listAgents(): Promise<CodexProfile[]> {
    if (!await this.agentDirectoryExists()) return []
    const directory = this.agentDirectoryPath()
    try {
      const entries = await fs.readdir(directory, { withFileTypes: true })
      const profiles = await Promise.all(entries.filter((entry) => entry.isFile() && entry.name.endsWith(".toml")).map((entry) => this.readProfile(path.join(directory, entry.name))))
      const ids = new Set<string>()
      for (const profile of profiles) {
        if (ids.has(profile.id)) throw new Error(`duplicate Codex agent profile: ${profile.id}`)
        ids.add(profile.id)
      }
      return profiles
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return []
      throw error
    }
  }

  private async agentDirectoryExists(): Promise<boolean> {
    const directory = this.agentDirectoryPath()
    const relativePath = path.relative(this.options.workspace, directory)
    if (relativePath === "" || relativePath === ".." || relativePath.startsWith(`..${path.sep}`) || path.isAbsolute(relativePath)) {
      throw new Error("FlowGraph will not load Codex profiles outside the open project")
    }
    let current = this.options.workspace
    for (const part of relativePath.split(path.sep).filter(Boolean)) {
      current = path.join(current, part)
      let info
      try { info = await fs.lstat(current) }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return false
        throw error
      }
      if (info.isSymbolicLink() || !info.isDirectory()) {
        throw new Error(`FlowGraph will not load Codex profiles through a non-directory project path: ${relativePath}`)
      }
    }
    const projectRoot = await fs.realpath(this.options.workspace)
    const resolved = await fs.realpath(directory)
    if (!containsPath(projectRoot, resolved) || resolved === projectRoot) {
      throw new Error(`FlowGraph will not load Codex profiles outside the open project: ${relativePath}`)
    }
    return true
  }

  protected async readProfile(file: string): Promise<CodexProfile> {
    await this.agentDirectoryExists()
    const info = await fs.lstat(file)
    if (info.isSymbolicLink() || !info.isFile()) throw new Error(`Codex agent profile must be a regular project file: ${path.basename(file)}`)
    const parsed = parseToml(await fs.readFile(file, "utf8")) as Record<string, unknown>
    const name = typeof parsed.name === "string" ? parsed.name : path.basename(file, ".toml")
    if (!/^[a-z][a-z0-9_-]{0,63}$/u.test(name)) throw new Error(`invalid Codex agent name in ${path.basename(file)}`)
    if (typeof parsed.description !== "string" || !parsed.description.trim()) throw new Error(`Codex agent ${name} needs a description`)
    if (typeof parsed.developer_instructions !== "string" || !parsed.developer_instructions.trim()) throw new Error(`Codex agent ${name} needs developer_instructions`)
    if (path.basename(file, ".toml") !== name) throw new Error(`Codex agent file must be named ${name}.toml`)
    if (parsed.model_reasoning_effort !== undefined && !["minimal", "low", "medium", "high", "xhigh", "ultra"].includes(String(parsed.model_reasoning_effort))) {
      throw new Error(`Codex agent ${name} has an unsupported model_reasoning_effort`)
    }
    return {
      id: name, name, description: parsed.description, instructions: parsed.developer_instructions,
      ...(typeof parsed.model === "string" ? { codexModel: parsed.model } : {}),
      ...(typeof parsed.model_reasoning_effort === "string" ? { effort: parsed.model_reasoning_effort } : {}),
      selectable: true, mode: "all", hidden: false,
    }
  }

  async resolveAgent(agentRef: string): Promise<CodexProfile | undefined> {
    const profiles = await this.listAgents()
    const found = profiles.filter((profile) => profile.id === agentRef)
    if (found.length > 1) throw new Error(`duplicate Codex agent profile: ${agentRef}`)
    return found[0]
  }

  async createSession(input: {
    agentRef: string
    title?: string
    metadata: Record<string, string>
    ref?: string
    workspace?: string
  }): Promise<{ ref: string }> {
    if (!this.app) throw new Error("Codex App Server is not initialized")
    if (input.ref !== undefined) throw new Error("Codex sessions use native thread IDs and cannot reuse a reserved reference")
    const profile = await this.readProfile(this.profilePath(input.agentRef))
    const workspace = input.workspace ?? this.options.workspace
    const [projectRoot, protectedRoot] = await Promise.all([
      fs.realpath(workspace),
      fs.realpath(this.options.protectedStateDirectory),
    ])
    if (containsPath(projectRoot, protectedRoot) || containsPath(protectedRoot, projectRoot)) {
      throw new Error("FlowGraph private state must be outside the open project. Start Codex with its user data folder outside this project.")
    }
    const filesystem: Record<string, "read" | "write" | "deny"> = {
      ":minimal": "read",
      [workspace]: "write",
    }
    for (const relative of [".flowgraph", ".codex", ".opencode", ".git", ".github", "AGENTS.md", "opencode.json", "opencode.jsonc"]) {
      filesystem[path.join(workspace, relative)] = "read"
    }
    filesystem[protectedRoot] = "deny"
    const correctionFilesystem: Record<string, "read" | "write" | "deny"> = {
      ...filesystem,
      [workspace]: "read",
    }
    const started = await this.app.send("thread/start", {
      cwd: workspace, serviceName: "flowgraph", developerInstructions: profile.instructions,
      ephemeral: false, permissions: "flowgraph_worker", approvalPolicy: "on-request",
      config: {
        default_permissions: "flowgraph_worker",
        permissions: {
          flowgraph_worker: { filesystem, network: { enabled: false } },
          flowgraph_correction: { filesystem: correctionFilesystem, network: { enabled: false } },
        },
        features: { apps: false, plugins: false, hooks: false, memories: false, multi_agent: false },
        agents: { enabled: false },
        web_search: "disabled",
        mcp_servers: {},
      },
      disabledPluginIds: [this.options.pluginID],
      ...(profile.codexModel ? { model: profile.codexModel } : {}),
    })
    const ref = started.thread?.id
    if (typeof ref !== "string" || !ref) throw new Error("Codex thread/start returned no thread ID")
    if (started.activePermissionProfile?.id !== "flowgraph_worker") {
      throw new Error("Codex did not activate FlowGraph's restricted project profile. The workflow step was not started.")
    }
    const session: CodexSession = {
      ref, profile, state: "starting", pending: new Map(),
      ...(typeof input.metadata?.continuityKey === "string" ? { continuityKey: input.metadata.continuityKey } : {}),
    }
    this.sessions.set(ref, session)
    await this.saveSession(session)
    return { ref }
  }

  /**
   * Prove a persisted thread may accept another turn in this task context.
   * Never starts a turn; only "reusable" permits continuation.
   */
  async resumeSession(input: {
    ref: string
    agentRef: string
    metadata: Record<string, string>
    parent?: string
  }): Promise<SessionReuseState> {
    if (!this.app) return "unknown"
    let record: SessionRecord | undefined
    try {
      record = await this.readSessionRecord(input.ref)
    } catch {
      return "incompatible"
    }
    if (record === undefined) return "missing"
    const continuityKey = input.metadata.continuityKey
    if (!continuityKey || record.continuityKey !== continuityKey) return "incompatible"
    if (record.profileID !== input.agentRef) return "incompatible"
    if (record.project !== this.options.workspace) return "incompatible"
    let profile: CodexProfile
    try {
      profile = await this.readProfile(this.profilePath(input.agentRef))
    } catch {
      return "incompatible"
    }
    if (record.profileFingerprint !== profileFingerprint(profile)) return "incompatible"

    const existing = this.sessions.get(input.ref)
    if (existing && existing.pending.size > 0) return "active"
    if (existing && (existing.state === "running" || existing.state === "starting")) return "active"

    let resumed: any
    let thread: any
    try {
      resumed = await this.app.send("thread/resume", { threadId: input.ref })
      if (resumed?.thread?.id !== input.ref) return "unknown"
      thread = await this.app.send("thread/read", { threadId: input.ref, includeTurns: true })
    } catch {
      return "unknown"
    }
    const turns = thread?.thread?.turns ?? []
    if (turns.some((turn: any) => turn.status === "inProgress")) return "active"
    const recordedSubmission = record.submission
    const target = record.turnID
      ? turns.find((turn: any) => turn.id === record.turnID)
      : recordedSubmission
        ? turns.find((turn: any) => containsClientID(turn, recordedSubmission))
        : undefined
    if (!target) return "unknown"
    if (target.status === "completed") {
      this.sessions.set(input.ref, {
        ref: input.ref,
        profile,
        state: "succeeded",
        pending: new Map(),
        turnID: target.id,
        finishedAt: nativeTime(target.completedAt) ?? Date.now(),
        ...(record.continuityKey === undefined ? {} : { continuityKey: record.continuityKey }),
        ...(record.submission === undefined ? {} : { submission: record.submission }),
        ...(existing?.audit === undefined ? {} : { audit: existing.audit }),
      })
      return "reusable"
    }
    if (target.status === "interrupted" || target.status === "failed") return "incompatible"
    return "unknown"
  }

  protected turnStartOptions(_input: { correction: boolean; session: CodexSession; input: SubmitInput }): Record<string, unknown> {
    return { approvalPolicy: "on-request", permissions: "flowgraph_worker" }
  }

  async submit(input: SubmitInput): Promise<void> {
    const session = await this.session(input.session)
    if (!this.app) throw new Error("Codex App Server is not initialized")
    if (session.pending.size > 0) throw new Error("Codex session is waiting for a permission decision")
    if (session.state === "running") throw new Error("Codex session already has an active turn")
    if (session.state === "unknown") throw new Error("Codex session state is unknown; inspect and recover it before continuing")
    const correction = input.metadata?.correction === "true"
    session.submission = input.submission
    session.state = "running"
    delete session.turnID
    delete session.finishedAt
    delete session.result
    delete session.summary
    delete session.error
    await this.saveSession(session)
    const response = await this.app.send("turn/start", {
      threadId: session.ref, clientUserMessageId: input.submission,
      disabledPluginIds: [this.options.pluginID],
      input: [{ type: "text", text: input.text }],
      ...this.turnStartOptions({ correction, session, input }),
      ...(session.profile.codexModel ? { model: session.profile.codexModel } : {}),
      ...(session.profile.effort ? { effort: session.profile.effort } : {}),
    })
    session.turnID = response.turn?.id
    if (!session.turnID) { session.state = "unknown"; throw new Error("Codex turn/start returned no turn ID") }
    await this.saveSession(session)
    void this.monitor(session, session.turnID)
  }

  protected async session(ref: string): Promise<CodexSession> {
    const existing = this.sessions.get(ref)
    if (existing) return existing
    if (!this.app) throw new Error("Codex App Server is not initialized")
    const record = JSON.parse(await fs.readFile(this.recordPath(ref), "utf8")) as { profileID: string; submission?: string; turnID?: string }
    const resumed = await this.app.send("thread/resume", { threadId: ref })
    const thread = await this.app.send("thread/read", { threadId: ref, includeTurns: true })
    const turns = thread.thread?.turns ?? []
    const profile = await this.readProfile(this.profilePath(record.profileID))
    const submission = record.submission
    const associated = submission ? turns.find((turn: any) => containsClientID(turn, submission)) : undefined
    const last = submission === undefined ? turns.at(-1) : associated
    const session: CodexSession = {
      ref, profile, state: "unknown", pending: new Map(),
      ...(resumed?.thread?.id === ref && last?.id ? { turnID: last.id } : {}),
      ...(record.submission ? { submission: record.submission } : {}),
      ...(last?.status === "completed" ? { state: "succeeded" as const, finishedAt: nativeTime(last.completedAt) ?? Date.now() } : {}),
      ...(last?.status === "interrupted" ? { state: "interrupted" as const, finishedAt: Date.now() } : {}),
      ...(last?.status === "failed" ? { state: "failed" as const, finishedAt: Date.now() } : {}),
      ...(last?.status === "inProgress" ? { state: "running" as const } : {}),
    }
    if (resumed?.thread?.id !== ref || !last) session.state = "unknown"
    this.sessions.set(ref, session)
    if (session.state === "succeeded") await this.onRecoveredCompletedTurn(session, last)
    return session
  }

  protected async onRecoveredCompletedTurn(session: CodexSession, turn: any): Promise<void> {
    const text = agentMessageText(turn)
    if (text !== undefined) session.summary = text
    if (session.finishedAt !== undefined) session.audit = this.auditFromItems(turn?.items ?? [], session.finishedAt)
    session.state = "succeeded"
  }

  protected auditFromItems(items: readonly any[], at: number): CodexAudit {
    const calls = items
      .filter((item) => item.type === "commandExecution" || item.type === "fileChange" || item.type === "mcpToolCall")
      .map((item) => ({
        name: item.type === "commandExecution" ? "shell" : item.type === "fileChange" ? "apply_patch" : `mcp:${item.server}/${item.tool}`.slice(0, 120),
        status: item.status === "completed" ? "completed" as const : item.status === "inProgress" ? "running" as const : "error" as const,
        at,
        mutating: item.type === "fileChange" || (item.type === "mcpToolCall" && item.readOnlyHint !== true),
        nativeID: item.id,
      }))
    return {
      toolCalls: calls,
      mutatingToolCalls: calls.filter((call) => call.mutating).length,
    }
  }

  protected async consumeTurn(
    session: CodexSession,
    _turn: any,
    items: readonly any[],
    message: string | undefined,
  ): Promise<void> {
    session.audit = this.auditFromItems(items, session.finishedAt ?? Date.now())
    if (typeof message === "string") session.summary = message
    session.state = "succeeded"
  }

  protected async monitor(session: CodexSession, turnID: string): Promise<void> {
    try {
      const event = await this.app!.waitFor("turn/completed", 3_600_000, (note) => note.params?.threadId === session.ref && note.params?.turn?.id === turnID)
      await this.finish(session, event.params.turn)
    } catch (error) {
      session.state = "unknown"
      session.error = error instanceof Error ? error.message : String(error)
      this.notifySession(session.ref)
    }
  }

  protected async finish(session: CodexSession, turn: any): Promise<void> {
    if (session.state !== "running") return
    try {
      await this.finishTurn(session, turn)
    } finally {
      this.notifySession(session.ref)
    }
  }

  protected async finishTurn(session: CodexSession, turn: any): Promise<void> {
    session.finishedAt = nativeTime(turn.completedAt) ?? Date.now()
    if (turn.status !== "completed") {
      session.state = turn.status === "interrupted" ? "interrupted" : "failed"
      session.error = turn.error?.message ?? `Codex turn ended ${turn.status}`
      return
    }
    let items = turn.items ?? []
    const completedItems = this.app!.takeNotifications("item/completed", (note) =>
      note.params?.threadId === session.ref && note.params?.turnId === session.turnID,
    ).map((note) => note.params.item)
    items = [...new Map([...items, ...completedItems].map((item: any) => [item.id, item])).values()]
    if (turn.itemsView !== "full" || !items.some((item: any) => item.type === "agentMessage")) {
      const history = await this.app!.send("thread/read", { threadId: session.ref, includeTurns: true })
      const historyItems = history.thread?.turns?.find((item: any) => item.id === session.turnID)?.items ?? []
      items = [...new Map([...items, ...historyItems].map((item: any) => [item.id, item])).values()]
    }
    const message = items.filter((item: any) => item.type === "agentMessage").at(-1)?.text
    await this.consumeTurn(session, turn, items, typeof message === "string" ? message : undefined)
  }

  protected async reconcile(session: CodexSession): Promise<void> {
    if (!this.app || (session.state !== "running" && session.state !== "unknown") ||
        (!session.turnID && !session.submission) || Date.now() - (session.lastReadAt ?? 0) < 1_000) return
    session.lastReadAt = Date.now()
    const history = await this.app.send("thread/read", { threadId: session.ref, includeTurns: true }).catch(() => undefined)
    const turns = history?.thread?.turns ?? []
    const turn = turns.find((item: any) => session.turnID ? item.id === session.turnID :
      Boolean(session.submission && containsClientID(item, session.submission)))
    if (turn?.status === "completed" || turn?.status === "interrupted" || turn?.status === "failed") {
      session.turnID = turn.id
      session.state = "running"
      await this.finish(session, turn)
    }
  }

  async inspect(ref: string) {
    const session = await this.session(ref)
    await this.reconcile(session)
    return {
      sessionRef: ref, state: session.state,
      ...(session.submission === undefined ? {} : { submission: session.submission }),
      ...(session.turnID === undefined ? {} : { turnID: session.turnID }),
      ...(session.finishedAt ? { finishedAt: session.finishedAt } : {}),
      ...(session.summary === undefined ? {} : { summary: session.summary }),
      ...(session.audit ? { audit: session.audit } : {}),
      ...(session.error ? { error: { message: session.error, type: "codex_app_server" } } : {}),
      backgroundWork: { state: "unknown" as const },
    }
  }

  async pendingPermissions(ref: string) {
    const session = await this.session(ref)
    const items = [...session.pending].map(([id, request]) => ({
      requestID: String(id), action: request.method,
      resources: [request.params.command].filter((value): value is string => typeof value === "string").slice(0, 20),
      ...(typeof request.params.reason === "string" ? { message: request.params.reason.slice(0, 500) } : {}),
    }))
    return items.length ? { state: "pending" as const, items } : { state: session.state === "unknown" ? "unknown" as const : "none" as const }
  }

  async cancel(ref: string): Promise<boolean> {
    const session = await this.session(ref)
    if (!this.app || !session.turnID || (session.state !== "running" && session.state !== "unknown")) return session.state === "interrupted"
    try {
      await this.app.send("turn/interrupt", { threadId: ref, turnId: session.turnID })
      for (const [id, request] of session.pending) request.reply(id, undefined, { code: -32601, message: "FlowGraph cancelled the turn, permission denied" })
      session.pending.clear()
      return true
    } catch { return false }
  }

  async submissionState(ref: string, submission: string) {
    const session = await this.session(ref)
    if (session.submission === submission && session.turnID) return "admitted" as const
    if (!this.app) return "unknown" as const
    const history = await this.app.send("thread/read", { threadId: ref, includeTurns: true }).catch(() => undefined)
    const seen: string[] = []
    const collect = (value: unknown): void => {
      if (!value || typeof value !== "object") return
      if (Array.isArray(value)) { value.forEach(collect); return }
      for (const [key, child] of Object.entries(value)) {
        if ((key === "clientId" || key === "clientUserMessageId") && child === submission) seen.push(submission)
        collect(child)
      }
    }
    collect(history?.thread)
    if (seen.length) return "admitted" as const
    const record = JSON.parse(await fs.readFile(this.recordPath(ref), "utf8").catch(() => "{}")) as { submission?: string }
    return record.submission && record.submission !== submission ? "not_admitted" as const : "unknown" as const
  }

  async recoverSession(input: {
    ref: string
    metadata: Record<string, string>
    parent?: string
    workspace?: string
  }): Promise<"created" | "missing" | "unknown"> {
    if (!this.app || input.parent !== undefined) return "unknown"
    if (!/^[A-Za-z0-9_-]{1,128}$/u.test(input.ref)) return "unknown"
    let record: { profileID?: unknown }
    try {
      record = JSON.parse(await fs.readFile(this.recordPath(input.ref), "utf8")) as { profileID?: unknown }
    } catch {
      return "unknown"
    }
    if (typeof record.profileID !== "string") return "unknown"
    try {
      await this.readProfile(this.profilePath(record.profileID))
    } catch {
      return "unknown"
    }
    try {
      const resumed = await this.app.send("thread/resume", { threadId: input.ref })
      return resumed?.thread?.id === input.ref ? "created" : "unknown"
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return /\bnot found\b|unknown thread|does not exist|no such thread/iu.test(message) ? "missing" : "unknown"
    }
  }
}
