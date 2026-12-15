import { randomUUID } from "node:crypto"
import { promises as fs } from "node:fs"
import path from "node:path"
import { parse as parseToml } from "smol-toml"
import { NodeResultJsonSchema, NodeResultSchema } from "../../core.js"
import { syntheticReportRef, type InvocationRegistry, type ReportIntake } from "../../execution/report-intake.js"
import { PLUGIN_VERSION } from "../../version.js"
import type { HarnessAdapter, PendingPermissions, SessionReuseState } from "../../execution/harness.js"
import type { PermissionSummary, ToolAudit } from "../../state/types.js"
import type { AgentDescriptor } from "../../workflow/validator.js"
import { sha256 } from "../../util/hash.js"
import { startAppServer } from "./app-server.js"

type Profile = AgentDescriptor & { instructions: string; codexModel?: string; effort?: string }
type SessionState = "ready" | "starting" | "running" | "succeeded" | "failed" | "interrupted" | "unknown"
type Session = { ref: string; profile: Profile; continuityKey?: string; turnID?: string; submission?: string; state: SessionState; finishedAt?: number; lastReadAt?: number; result?: unknown; error?: string; audit?: ToolAudit; pending: Map<string | number, { method: string; params: Record<string, unknown>; reply: (id: string | number, result?: unknown, error?: { code: number; message: string }) => void }> }
type SessionRecord = {
  profileID: string
  profileFingerprint?: string
  project?: string
  continuityKey?: string
  submission?: string
  turnID?: string
}

function profileFingerprint(profile: Profile): string {
  return sha256(JSON.stringify([profile.id, profile.instructions, profile.codexModel ?? null, profile.effort ?? null]))
}

const APPROVALS = new Set([
  "item/commandExecution/requestApproval", "item/fileChange/requestApproval",
  "item/permissions/requestApproval", "applyPatchApproval", "execCommandApproval",
])

function nativeTime(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined
  // Codex App Server Turn.completedAt uses Unix seconds, while FlowGraph records milliseconds.
  return value < 100_000_000_000 ? value * 1_000 : value
}

function containsPath(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate)
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
}

export class CodexHarness implements HarnessAdapter {
  readonly capabilities = {
    id: "codex-app-server", displayName: "Codex App Server", version: PLUGIN_VERSION,
    agents: { discovery: "configured" as const }, sessions: { runScope: false, adoptLegacyRuns: false, reuse: true },
    results: { mechanism: "structured_output" as const, corrections: true },
    permissions: { survivesRestart: false, approval: "none" as const },
    security: { nativePermissions: true, protectedPaths: "best_effort" as const, backgroundWork: "unobservable" as const },
    usage: { tokens: false, cost: false }, audit: true,
  }

  private readonly sessions = new Map<string, Session>()
  private app?: ReturnType<typeof startAppServer>

  constructor(private readonly input: {
    project: string
    agentDirectory: string
    sessionDirectory: string
    protectedStateDirectory: string
    codexHome: string
    codex: string
    pluginID: string
    intake: ReportIntake
    invocations: InvocationRegistry
  }) {}

  private recordPath(ref: string): string {
    if (!/^[A-Za-z0-9_-]{1,128}$/u.test(ref)) throw new Error("Codex returned an invalid session reference")
    return path.join(this.input.sessionDirectory, `${ref}.json`)
  }

  private async saveSession(session: Session): Promise<void> {
    await fs.mkdir(this.input.sessionDirectory, { recursive: true, mode: 0o700 })
    const info = await fs.lstat(this.input.sessionDirectory)
    if (info.isSymbolicLink() || !info.isDirectory()) throw new Error("FlowGraph session storage must be a real directory")
    const protectedRoot = await fs.realpath(this.input.protectedStateDirectory)
    const sessionRoot = await fs.realpath(this.input.sessionDirectory)
    const relative = path.relative(protectedRoot, sessionRoot)
    if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw new Error("FlowGraph session storage cannot leave Codex's private data folder")
    await fs.chmod(this.input.sessionDirectory, 0o700)
    const target = this.recordPath(session.ref)
    const temporary = `${target}.${randomUUID()}.tmp`
    const record: SessionRecord = {
      profileID: session.profile.id,
      profileFingerprint: profileFingerprint(session.profile),
      project: this.input.project,
      ...(session.continuityKey === undefined ? {} : { continuityKey: session.continuityKey }),
      ...(session.submission === undefined ? {} : { submission: session.submission }),
      ...(session.turnID === undefined ? {} : { turnID: session.turnID }),
    }
    await fs.writeFile(temporary, JSON.stringify(record), { mode: 0o600 })
    await fs.rename(temporary, target)
  }

  private async readSessionRecord(ref: string): Promise<SessionRecord | undefined> {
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
      codex: this.input.codex,
      cwd: this.input.project,
      env: { ...process.env, CODEX_HOME: this.input.codexHome },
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

  async listAgents(): Promise<AgentDescriptor[]> {
    if (!await this.agentDirectoryExists()) return []
    try {
      const entries = await fs.readdir(this.input.agentDirectory, { withFileTypes: true })
      const profiles = await Promise.all(entries.filter((entry) => entry.isFile() && entry.name.endsWith(".toml")).map((entry) => this.readProfile(path.join(this.input.agentDirectory, entry.name))))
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
    const projectRoot = await fs.realpath(this.input.project)
    for (const relative of [".codex", ".codex/agents"]) {
      const directory = path.join(this.input.project, relative)
      let info
      try { info = await fs.lstat(directory) }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return false
        throw error
      }
      if (info.isSymbolicLink() || !info.isDirectory()) throw new Error(`FlowGraph will not load Codex profiles through a non-directory project path: ${relative}`)
      const resolved = await fs.realpath(directory)
      const withinProject = path.relative(projectRoot, resolved)
      if (withinProject === ".." || withinProject.startsWith(`..${path.sep}`) || path.isAbsolute(withinProject)) throw new Error(`FlowGraph will not load Codex profiles outside the open project: ${relative}`)
    }
    return true
  }

  private async readProfile(file: string): Promise<Profile> {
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

  async resolveAgent(agentRef: string): Promise<AgentDescriptor | undefined> {
    const profiles = await this.listAgents()
    const found = profiles.filter((profile) => profile.id === agentRef)
    if (found.length > 1) throw new Error(`duplicate Codex agent profile: ${agentRef}`)
    return found[0]
  }

  async createSession(input: { agentRef: string; title: string; metadata: Record<string, string>; ref?: string; parent?: string }): Promise<{ ref: string }> {
    if (!this.app) throw new Error("Codex App Server is not initialized")
    const profile = await this.readProfile(path.join(this.input.agentDirectory, `${input.agentRef}.toml`))
    const [projectRoot, protectedRoot] = await Promise.all([
      fs.realpath(this.input.project),
      fs.realpath(this.input.protectedStateDirectory),
    ])
    if (containsPath(projectRoot, protectedRoot) || containsPath(protectedRoot, projectRoot)) {
      throw new Error("FlowGraph private state must be outside the open project. Start Codex with its user data folder outside this project.")
    }
    const filesystem: Record<string, "read" | "write" | "deny"> = {
      ":minimal": "read",
      [this.input.project]: "write",
    }
    for (const relative of [".flowgraph", ".codex", ".opencode", ".git", ".github", "AGENTS.md", "opencode.json", "opencode.jsonc"]) {
      filesystem[path.join(this.input.project, relative)] = "read"
    }
    filesystem[protectedRoot] = "deny"
    const correctionFilesystem: Record<string, "read" | "write" | "deny"> = {
      ...filesystem,
      [this.input.project]: "read",
    }
    const started = await this.app.send("thread/start", {
      cwd: this.input.project, serviceName: "flowgraph", developerInstructions: profile.instructions,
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
      disabledPluginIds: [this.input.pluginID],
      ...(profile.codexModel ? { model: profile.codexModel } : {}),
    })
    const ref = started.thread?.id
    if (typeof ref !== "string" || !ref) throw new Error("Codex thread/start returned no thread ID")
    if (started.activePermissionProfile?.id !== "flowgraph_worker") {
      throw new Error("Codex did not activate FlowGraph's restricted project profile. The workflow step was not started.")
    }
    const session: Session = {
      ref, profile, state: "ready", pending: new Map(),
      ...(typeof input.metadata?.continuityKey === "string" ? { continuityKey: input.metadata.continuityKey } : {}),
    }
    this.sessions.set(ref, session)
    await this.saveSession(session)
    return { ref }
  }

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
    if (record.project !== this.input.project) return "incompatible"
    let profile: Profile
    try {
      profile = await this.readProfile(path.join(this.input.agentDirectory, `${input.agentRef}.toml`))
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

  async submit(input: { session: string; submission: string; text: string; metadata?: Record<string, string> }): Promise<void> {
    const session = await this.session(input.session)
    if (!this.app) throw new Error("Codex App Server is not initialized")
    if (session.pending.size > 0) throw new Error("Codex session is waiting for a permission decision")
    if (session.state !== "ready" && session.state !== "succeeded") {
      throw new Error(`Codex session cannot accept a turn while ${session.state}`)
    }
    const correction = input.metadata?.correction === "true"
    session.submission = input.submission
    session.state = "running"
    delete session.turnID
    delete session.finishedAt
    delete session.result
    delete session.error
    await this.saveSession(session)
    let response: any
    try {
      response = await this.app.send("turn/start", {
        threadId: session.ref, clientUserMessageId: input.submission,
        disabledPluginIds: [this.input.pluginID],
        input: [{ type: "text", text: input.text }], outputSchema: NodeResultJsonSchema,
        approvalPolicy: correction ? "never" : "on-request",
        ...(correction ? { permissions: "flowgraph_correction" } : { permissions: "flowgraph_worker" }),
        ...(session.profile.codexModel ? { model: session.profile.codexModel } : {}),
        ...(session.profile.effort ? { effort: session.profile.effort } : {}),
      })
    } catch (error) {
      session.state = "unknown"
      session.error = error instanceof Error ? error.message : String(error)
      await this.saveSession(session).catch(() => undefined)
      throw error
    }
    session.turnID = response.turn?.id
    if (!session.turnID) { session.state = "unknown"; throw new Error("Codex turn/start returned no turn ID") }
    await this.saveSession(session)
    void this.monitor(session, session.turnID)
  }

  private async session(ref: string): Promise<Session> {
    const existing = this.sessions.get(ref)
    if (existing) return existing
    if (!this.app) throw new Error("Codex App Server is not initialized")
    const record = await this.readSessionRecord(ref)
    if (!record) throw new Error("Codex session record not found")
    const resumed = await this.app.send("thread/resume", { threadId: ref })
    const thread = await this.app.send("thread/read", { threadId: ref, includeTurns: true })
    const turns = thread.thread?.turns ?? []
    const profile = await this.readProfile(path.join(this.input.agentDirectory, `${record.profileID}.toml`))
    const submission = record.submission
    const last = record.turnID
      ? turns.find((turn: any) => turn.id === record.turnID)
      : submission
        ? turns.find((turn: any) => containsClientID(turn, submission))
        : undefined
    const session: Session = {
      ref, profile, state: "unknown", pending: new Map(),
      ...(record.continuityKey === undefined ? {} : { continuityKey: record.continuityKey }),
      ...(resumed?.thread?.id === ref && last?.id ? { turnID: last.id } : {}),
      ...(record.submission ? { submission: record.submission } : {}),
      ...(last?.status === "completed" ? { state: "succeeded" as const, finishedAt: nativeTime(last.completedAt) ?? Date.now() } : {}),
      ...(last?.status === "interrupted" ? { state: "interrupted" as const, finishedAt: Date.now() } : {}),
      ...(last?.status === "failed" ? { state: "failed" as const, finishedAt: Date.now() } : {}),
      ...(last?.status === "inProgress" ? { state: "running" as const } : {}),
    }
    if (resumed?.thread?.id !== ref || !last) session.state = "unknown"
    this.sessions.set(ref, session)
    if (session.state === "succeeded") await this.consumeCompleted(session, last)
    return session
  }

  private async consumeCompleted(session: Session, turn: any): Promise<void> {
    if (session.result || !session.submission) return
    const items = turn?.items ?? []
    const message = items.filter((item: any) => item.type === "agentMessage").at(-1)
    const invocation = this.input.invocations.getBySubmission(session.ref, session.submission)
    if (!invocation) return
    try {
      const parsed = NodeResultSchema.parse(JSON.parse(message?.text ?? ""))
      await this.input.intake.submit({
        session: session.ref,
        submission: invocation.submission,
        messageRef: message?.id ?? turn.id,
        toolCallRef: syntheticReportRef(invocation.runID, invocation.stepID, session.ref, invocation.attempt), result: parsed,
      })
      session.result = parsed
      session.state = "succeeded"
    } catch (error) {
      session.state = "unknown"
      session.error = error instanceof Error ? error.message : String(error)
    }
  }

  private async monitor(session: Session, turnID: string): Promise<void> {
    try {
      const event = await this.app!.waitFor("turn/completed", 3_600_000, (note) => note.params?.threadId === session.ref && note.params?.turn?.id === turnID)
      await this.finish(session, event.params.turn)
    } catch (error) {
      session.state = "unknown"
      session.error = error instanceof Error ? error.message : String(error)
    }
  }

  private async finish(session: Session, turn: any): Promise<void> {
    if (session.state !== "running") return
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
    let candidate: unknown
    try { candidate = JSON.parse(message ?? "") } catch { session.state = "succeeded"; session.error = "Codex output was not valid JSON"; return }
    const parsed = NodeResultSchema.safeParse(candidate)
    if (!parsed.success) { session.state = "succeeded"; session.error = "Codex output did not match the FlowGraph result schema"; return }
    await this.consumeCompleted(session, { ...turn, items })
    if (!session.result) return
    session.result = parsed.data
    const calls = items.filter((item: any) => item.type === "commandExecution" || item.type === "fileChange" || item.type === "mcpToolCall").map((item: any) => ({
      name: item.type === "commandExecution" ? "shell" : item.type === "fileChange" ? "apply_patch" : `mcp:${item.server}/${item.tool}`.slice(0, 120),
      status: item.status === "completed" ? "completed" : item.status === "inProgress" ? "running" : "error",
      at: session.finishedAt!,
      mutating: item.type === "fileChange" || (item.type === "mcpToolCall" && item.readOnlyHint !== true),
      nativeID: item.id,
    }))
    session.audit = {
      toolCalls: calls,
      mutatingToolCalls: calls.filter((call: ToolAudit["toolCalls"][number]) => call.mutating).length,
    }
    session.state = "succeeded"
  }

  private async reconcile(session: Session): Promise<void> {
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
      sessionRef: ref,
      state: session.state === "ready" ? "starting" as const : session.state,
      ...(session.submission === undefined ? {} : { submission: session.submission }),
      ...(session.turnID === undefined ? {} : { turnID: session.turnID }),
      ...(session.finishedAt ? { finishedAt: session.finishedAt } : {}),
      ...(session.audit ? { audit: session.audit } : {}),
      ...(session.error ? { error: { message: session.error, type: "codex_app_server" } } : {}),
      backgroundWork: { state: "unknown" as const },
    }
  }

  async pendingPermissions(ref: string): Promise<PendingPermissions> {
    const session = await this.session(ref)
    const items: PermissionSummary[] = [...session.pending].map(([id, request]) => ({
      requestID: String(id), action: request.method,
      resources: [request.params.command].filter((value): value is string => typeof value === "string").slice(0, 20),
      ...(typeof request.params.reason === "string" ? { message: request.params.reason.slice(0, 500) } : {}),
    }))
    return items.length ? { state: "pending", items } : { state: session.state === "unknown" ? "unknown" : "none" }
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
    const record = await this.readSessionRecord(ref).catch(() => undefined)
    return record?.submission && record.submission !== submission ? "not_admitted" as const : "unknown" as const
  }

  completionInstruction(input: { allowedOutcomes: string[] }): string {
    return `Return only JSON matching the provided schema. Use one declared outcome: ${input.allowedOutcomes.join(", ")}. Do not choose a next node.`
  }
}

function containsClientID(value: unknown, expected: string): boolean {
  if (!value || typeof value !== "object") return false
  if (Array.isArray(value)) return value.some((item) => containsClientID(item, expected))
  return Object.entries(value).some(([key, child]) =>
    ((key === "clientId" || key === "clientUserMessageId") && child === expected) || containsClientID(child, expected))
}
