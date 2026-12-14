import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"

export type FakeCodexBehavior = {
  finalText?: string
  autoComplete?: boolean
  notifyCompletion?: boolean
  completionDelayMs?: number
  interruptConfirms?: boolean
  requestApproval?: boolean
  turnStatus?: "completed" | "failed"
  turnError?: string
  threadStartProfile?: string
  threadStartError?: string
  turnStartError?: string
  resumeMode?: "ok" | "not_found" | "error" | "wrong"
}

export type CodexFixture = {
  root: string
  project: string
  agents: string
  protectedState: string
  sessions: string
  codexHome: string
  codex: string
  callsPath: string
  behaviorPath: string
  statePath: string
  setBehavior(behavior: FakeCodexBehavior): Promise<void>
  readCalls(): Promise<any[]>
  cleanup(): Promise<void>
}

export async function createCodexFixture(behavior: FakeCodexBehavior = {}): Promise<CodexFixture> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "flowgraph-direct-codex-"))
  const project = path.join(root, "project")
  const agents = path.join(project, ".codex", "agents")
  const protectedState = path.join(root, "protected-state")
  const sessions = path.join(protectedState, "sessions")
  const codexHome = path.join(root, "codex-home")
  const callsPath = path.join(root, "app-server-calls.jsonl")
  const behaviorPath = path.join(root, "behavior.json")
  const statePath = path.join(root, "server-state.json")
  const serverPath = path.join(root, "app-server.mjs")
  const codex = path.join(root, "codex")
  await fs.mkdir(agents, { recursive: true })
  await fs.mkdir(sessions, { recursive: true })
  await fs.mkdir(codexHome, { recursive: true })
  await fs.writeFile(
    path.join(agents, "developer.toml"),
    'name = "developer"\ndescription = "Developer"\ndeveloper_instructions = "Implement the objective."\n',
  )
  await fs.writeFile(
    path.join(agents, "reviewer.toml"),
    'name = "reviewer"\ndescription = "Reviewer"\ndeveloper_instructions = "Review the change."\n',
  )
  await fs.writeFile(behaviorPath, JSON.stringify(behavior))
  await fs.writeFile(codex, `#!/bin/sh\nexec node ${JSON.stringify(serverPath)}\n`)
  await fs.chmod(codex, 0o755)
  await fs.writeFile(serverPath, `#!/usr/bin/env node
import fs from "node:fs"
import readline from "node:readline"

const callsPath = ${JSON.stringify(callsPath)}
const behaviorPath = ${JSON.stringify(behaviorPath)}
const statePath = ${JSON.stringify(statePath)}
const behavior = () => JSON.parse(fs.readFileSync(behaviorPath, "utf8"))
const state = fs.existsSync(statePath)
  ? JSON.parse(fs.readFileSync(statePath, "utf8"))
  : { nextThread: 0, threads: {} }
const save = () => fs.writeFileSync(statePath, JSON.stringify(state))
const write = (message) => process.stdout.write(JSON.stringify(message) + String.fromCharCode(10))
const reply = (id, result) => write({ id, result })
const fail = (id, message) => write({ id, error: { code: -32602, message } })
const findTurn = (threadId, turnId) => state.threads[threadId]?.turns.find((turn) => turn.id === turnId)
const finish = (threadId, turn, status, error) => {
  turn.status = status
  turn.completedAt = Math.ceil(Date.now() / 1000) + 1
  if (error) turn.error = { message: error }
  save()
  if (behavior().notifyCompletion !== false) write({ method: "turn/completed", params: { threadId, turn } })
}

readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line)
  fs.appendFileSync(callsPath, JSON.stringify(message) + String.fromCharCode(10))
  if (!message.method) return
  if (message.method === "initialize") reply(message.id, { serverInfo: { name: "fake", version: "test" } })
  if (message.method === "thread/start") {
    if (behavior().threadStartError) { fail(message.id, behavior().threadStartError); return }
    const id = "thread_" + (++state.nextThread)
    state.threads[id] = { turns: [] }
    save()
    reply(message.id, { thread: { id }, activePermissionProfile: { id: behavior().threadStartProfile ?? "flowgraph_worker" } })
  }
  if (message.method === "thread/resume") {
    const mode = behavior().resumeMode ?? "ok"
    if (mode === "not_found") { fail(message.id, "thread not found"); return }
    if (mode === "error") { fail(message.id, "app server unavailable"); return }
    if (mode === "wrong") { reply(message.id, { thread: { id: "thread_wrong" } }); return }
    reply(message.id, { thread: { id: message.params.threadId } })
  }
  if (message.method === "thread/read") {
    const thread = state.threads[message.params.threadId] ?? { turns: [] }
    reply(message.id, { thread: { id: message.params.threadId, turns: thread.turns } })
  }
  if (message.method === "turn/start") {
    if (behavior().turnStartError) { fail(message.id, behavior().turnStartError); return }
    const thread = state.threads[message.params.threadId]
    if (!thread) { fail(message.id, "unknown thread"); return }
    const turnID = "turn_" + message.params.threadId + "_" + (thread.turns.length + 1)
    const turn = {
      id: turnID,
      clientUserMessageId: message.params.clientUserMessageId,
      status: "inProgress",
      itemsView: "full",
      items: [],
    }
    thread.turns.push(turn)
    save()
    reply(message.id, { turn: { id: turnID, status: "inProgress" } })
    const current = behavior()
    if (current.requestApproval) setTimeout(() => {
      write({
        id: "approval_1",
        method: "item/commandExecution/requestApproval",
        params: { threadId: message.params.threadId, command: "rm -rf tmp", reason: "needs approval" },
      })
    }, 5)
    if (current.autoComplete !== false) setTimeout(() => {
      const stored = findTurn(message.params.threadId, turnID)
      if (!stored || stored.status !== "inProgress") return
      stored.items = [
        { id: "message_" + turnID, type: "agentMessage", text: behavior().finalText ?? "assistant done" },
      ]
      const status = behavior().turnStatus ?? "completed"
      finish(message.params.threadId, stored, status, status === "failed" ? (behavior().turnError ?? "turn failed") : undefined)
    }, current.completionDelayMs ?? 15)
  }
  if (message.method === "turn/interrupt") {
    const turn = findTurn(message.params.threadId, message.params.turnId)
    if (turn && behavior().interruptConfirms !== false) {
      turn.items = turn.items ?? []
      finish(message.params.threadId, turn, "interrupted", "turn interrupted")
    }
    reply(message.id, {})
  }
})
`)
  return {
    root, project, agents, protectedState, sessions, codexHome, codex,
    callsPath, behaviorPath, statePath,
    setBehavior: (next) => fs.writeFile(behaviorPath, JSON.stringify(next)),
    readCalls: async () => {
      try {
        const data = await fs.readFile(callsPath, "utf8")
        return data.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line))
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return []
        throw error
      }
    },
    cleanup: () => fs.rm(root, { recursive: true, force: true }),
  }
}
