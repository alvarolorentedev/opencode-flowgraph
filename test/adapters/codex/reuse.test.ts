import { randomUUID } from "node:crypto"
import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { CodexHarness } from "../../../src/adapters/codex/harness.js"
import { FileSystemStoragePort } from "../../../src/storage/index.js"
import { createFlowgraphRuntime } from "../../../src/runtime/create.js"

const roots: string[] = []
afterEach(async () => Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true }))))

async function setup() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "flowgraph-codex-reuse-"))
  roots.push(root)
  const project = path.join(root, "project")
  const agents = path.join(project, ".codex", "agents")
  const workflows = path.join(project, ".flowgraph")
  const state = path.join(root, "state")
  const protectedState = path.join(root, "protected-state")
  const sessions = path.join(protectedState, "sessions")
  const calls = path.join(root, "calls.jsonl")
  const threads = path.join(root, "threads.json")
  await fs.mkdir(agents, { recursive: true })
  await fs.mkdir(workflows, { recursive: true })
  await fs.mkdir(protectedState, { recursive: true })
  await fs.writeFile(path.join(agents, "developer.toml"), 'name = "developer"\ndescription = "Developer"\ndeveloper_instructions = "Implement the objective."\n')
  await fs.writeFile(path.join(workflows, "sample.yaml"), [
    "version: 1", "name: sample", "entry: developer", "limits: { max_steps: 1 }",
    "nodes:", "  developer:", "    agent: developer", "    routes: { done: complete }", "",
  ].join("\n"))
  const fakeCodex = path.join(root, "codex")
  const fakeServer = path.join(root, "app-server.mjs")
  await fs.writeFile(fakeCodex, `#!/bin/sh\nexec node ${JSON.stringify(fakeServer)}\n`)
  await fs.chmod(fakeCodex, 0o755)
  await fs.writeFile(fakeServer, `#!/usr/bin/env node
import fs from "node:fs"
import readline from "node:readline"
const callsPath = ${JSON.stringify(calls)}
const statePath = ${JSON.stringify(threads)}
const load = () => { try { return JSON.parse(fs.readFileSync(statePath, "utf8")) } catch { return { nextThread: 0, threads: {} } } }
const save = (state) => fs.writeFileSync(statePath, JSON.stringify(state))
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line)
  fs.appendFileSync(callsPath, JSON.stringify(message) + String.fromCharCode(10))
  const reply = (result) => process.stdout.write(JSON.stringify({ id: message.id, result }) + String.fromCharCode(10))
  const fail = (text) => process.stdout.write(JSON.stringify({ id: message.id, error: { code: -32602, message: text } }) + String.fromCharCode(10))
  if (message.method === "initialize") reply({ serverInfo: { name: "fake", version: "test" } })
  if (message.method === "thread/start") {
    const state = load()
    const id = "thread_" + (++state.nextThread)
    state.threads[id] = { id, turns: [] }
    save(state)
    reply({ thread: { id }, activePermissionProfile: { id: "flowgraph_worker" } })
  }
  if (message.method === "turn/start") {
    const state = load()
    const thread = state.threads[message.params?.threadId]
    if (!thread) { fail("unknown thread"); return }
    const number = thread.turns.length + 1
    const turnID = "turn_" + thread.id + "_" + number
    const turn = {
      id: turnID,
      clientUserMessageId: message.params.clientUserMessageId,
      status: "completed",
      completedAt: Math.ceil(Date.now() / 1000) + 5,
      itemsView: "full",
      items: [{ id: "message_" + turnID, type: "agentMessage", text: JSON.stringify({ outcome: "done", summary: "turn " + number, feedback: "", evidence: [] }) }],
    }
    thread.turns.push(turn)
    save(state)
    reply({ turn: { id: turnID, status: "inProgress" } })
    setTimeout(() => process.stdout.write(JSON.stringify({ method: "turn/completed", params: { threadId: thread.id, turn } }) + String.fromCharCode(10)), 10)
  }
  if (message.method === "thread/resume") reply({ thread: { id: message.params?.threadId } })
  if (message.method === "thread/read") {
    const state = load()
    reply({ thread: { id: message.params?.threadId, turns: state.threads[message.params?.threadId]?.turns ?? [] } })
  }
  if (message.method === "turn/interrupt") reply({})
})
`)

  const open = async () => {
    let adapter: CodexHarness | undefined
    const runtime = await createFlowgraphRuntime({
      project: { id: "codex_fixture", canonical: project, directory: project },
      workflowRoot: workflows,
      storage: new FileSystemStoragePort({ directory: state }),
      options: { pollIntervalMs: 5, recoverOnStart: false },
      harness: async (context) => {
        adapter = new CodexHarness({
          project, agentDirectory: agents, sessionDirectory: sessions, protectedStateDirectory: protectedState,
          codexHome: root, codex: fakeCodex, pluginID: "flowgraph@flowgraph-local",
          intake: context.intake, invocations: context.invocations,
        })
        await adapter.start()
        return adapter
      },
    })
    return { runtime, getAdapter: () => adapter }
  }
  const callLog = async () => {
    const raw = await fs.readFile(calls, "utf8").catch(() => "")
    return raw.trim().length === 0 ? [] : raw.trim().split("\n").map((line) => JSON.parse(line))
  }
  return { open, callLog, agents }
}

async function waitCompleted(runtime: Awaited<ReturnType<Awaited<ReturnType<typeof setup>>["open"]>>["runtime"], runID: string) {
  const deadline = Date.now() + 5_000
  let detail = await runtime.service.getRun(runID)
  while (detail.run.status === "running" && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10))
    detail = await runtime.service.getRun(runID)
  }
  return detail
}

describe("Codex native session reuse", () => {
  it("resumes a same-context thread across restart, does not re-consume old turns, and uses a fresh thread after a profile change", async () => {
    const fixture = await setup()
    let opened = await fixture.open()
    try {
      const first = await opened.runtime.service.startRun("sample", "first task", randomUUID(), { contextID: "ctx-codex" })
      const firstDetail = await waitCompleted(opened.runtime, first.runID)
      expect(firstDetail.run.status).toBe("completed")
      const firstStep = await opened.runtime.service.getRunStep(first.runID, firstDetail.run.lastStep!.stepID)
      expect(firstStep.result?.summary).toBe("turn 1")
      const threadID = firstStep.sessionID
      expect(threadID).toMatch(/^thread_/)

      await opened.runtime.shutdown()
      await opened.getAdapter()?.close()

      opened = await fixture.open()
      const second = await opened.runtime.service.startRun("sample", "second task", randomUUID(), { contextID: "ctx-codex" })
      const secondDetail = await waitCompleted(opened.runtime, second.runID)
      expect(secondDetail.run.status).toBe("completed")
      const secondStep = await opened.runtime.service.getRunStep(second.runID, secondDetail.run.lastStep!.stepID)
      // The new invocation receives turn 2, not the old completed turn 1.
      expect(secondStep.result?.summary).toBe("turn 2")
      expect(secondStep.sessionID).toBe(threadID)
      expect(secondDetail.run.stepCount).toBe(1)

      let messages = await fixture.callLog()
      expect(messages.filter((message) => message.method === "thread/start")).toHaveLength(1)
      const turns = messages.filter((message) => message.method === "turn/start")
      expect(turns).toHaveLength(2)
      expect(turns[0]!.params.threadId).toBe(threadID)
      expect(turns[1]!.params.threadId).toBe(threadID)
      expect(turns[0]!.params.clientUserMessageId).not.toBe(turns[1]!.params.clientUserMessageId)

      // Changing the agent profile invalidates the saved compatibility fingerprint.
      await fs.writeFile(
        path.join(fixture.agents, "developer.toml"),
        'name = "developer"\ndescription = "Developer"\ndeveloper_instructions = "Implement the objective carefully."\n',
      )
      const third = await opened.runtime.service.startRun("sample", "third task", randomUUID(), { contextID: "ctx-codex" })
      const thirdDetail = await waitCompleted(opened.runtime, third.runID)
      expect(thirdDetail.run.status).toBe("completed")
      const thirdStep = await opened.runtime.service.getRunStep(third.runID, thirdDetail.run.lastStep!.stepID)
      expect(thirdStep.sessionID).not.toBe(threadID)
      expect(thirdStep.result?.summary).toBe("turn 1")
      messages = await fixture.callLog()
      expect(messages.filter((message) => message.method === "thread/start")).toHaveLength(2)
    } finally {
      await opened.runtime.shutdown()
      await opened.getAdapter()?.close()
    }
  }, 15_000)
})
