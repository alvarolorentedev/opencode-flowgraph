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

describe("Codex correction turns", () => {
  it("corrects a missing structured result and completes through the reviewer", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "flowgraph-codex-correction-test-"))
    roots.push(root)
    const project = path.join(root, "project")
    const agents = path.join(project, ".codex", "agents")
    const workflows = path.join(project, ".flowgraph", "workflows")
    const state = path.join(root, "state")
    const protectedState = path.join(root, "protected-state")
    const sessions = path.join(protectedState, "sessions")
    const calls = path.join(root, "app-server-calls.jsonl")
    await fs.mkdir(agents, { recursive: true })
    await fs.mkdir(workflows, { recursive: true })
    await fs.mkdir(protectedState, { recursive: true })
    await fs.writeFile(path.join(agents, "developer.toml"), 'name = "developer"\ndescription = "Developer"\ndeveloper_instructions = "Implement the objective."\n')
    await fs.writeFile(path.join(agents, "reviewer.toml"), 'name = "reviewer"\ndescription = "Reviewer"\ndeveloper_instructions = "Review read-only and approve completed work."\n')
    await fs.writeFile(path.join(workflows, "sample.yaml"), [
      "version: 1", "name: sample", "entry: developer", "limits: { max_steps: 4, max_result_retries: 1 }",
      "nodes:",
      "  developer: { agent: developer, next: reviewer }",
      "  reviewer: { agent: reviewer, routes: { approved: complete } }", "",
    ].join("\n"))

    const fakeCodex = path.join(root, "codex")
    const fakeServer = path.join(root, "app-server.mjs")
    await fs.writeFile(fakeCodex, `#!/bin/sh\nexec node ${JSON.stringify(fakeServer)}\n`)
    await fs.chmod(fakeCodex, 0o755)
    await fs.writeFile(fakeServer, `#!/usr/bin/env node
import fs from "node:fs"
import readline from "node:readline"
const callsPath = ${JSON.stringify(calls)}
const threads = new Map()
let nextThread = 0
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line)
  fs.appendFileSync(callsPath, JSON.stringify(message) + String.fromCharCode(10))
  const reply = (result) => process.stdout.write(JSON.stringify({ id: message.id, result }) + String.fromCharCode(10))
  const fail = (text) => process.stdout.write(JSON.stringify({ id: message.id, error: { code: -32602, message: text } }) + String.fromCharCode(10))
  if (message.method === "initialize") reply({ serverInfo: { name: "fake", version: "test" } })
  if (message.method === "thread/start") {
    const id = "thread_" + (++nextThread)
    threads.set(id, {
      reviewer: String(message.params?.developerInstructions ?? "").includes("Review"),
      permissions: Object.keys(message.params?.config?.permissions ?? {}),
      turns: 0,
    })
    reply({ thread: { id }, activePermissionProfile: { id: "flowgraph_worker" } })
  }
  if (message.method === "turn/start") {
    const thread = threads.get(message.params?.threadId)
    if (!thread) { fail("unknown thread"); return }
    const selected = message.params?.permissions
    if (selected && !thread.permissions.includes(selected)) {
      fail("permission profile " + selected + " is not defined")
      return
    }
    thread.turns += 1
    const turnID = "turn_" + message.params.threadId + "_" + thread.turns
    reply({ turn: { id: turnID, status: "inProgress" } })
    const text = thread.reviewer
      ? JSON.stringify({ outcome: "approved", summary: "approved", feedback: "", evidence: [] })
      : thread.turns === 1
        ? "I changed the files but did not return the structured result."
        : JSON.stringify({ outcome: "implemented", summary: "implemented", feedback: "", evidence: [] })
    const item = { id: "message_" + turnID, type: "agentMessage", text }
    const completed = { id: turnID, status: "completed", completedAt: Math.ceil(Date.now() / 1000) + 5, itemsView: "full", items: [item] }
    setTimeout(() => process.stdout.write(JSON.stringify({ method: "turn/completed", params: { threadId: message.params.threadId, turn: completed } }) + String.fromCharCode(10)), 10)
  }
  if (message.method === "thread/resume") reply({ thread: { id: message.params.threadId } })
  if (message.method === "thread/read") reply({ thread: { id: message.params.threadId, turns: [] } })
  if (message.method === "turn/interrupt") reply({})
})
`)

    let adapter: CodexHarness | undefined
    const runtime = await createFlowgraphRuntime({
      project: { id: "codex_fixture", canonical: project, directory: project },
      workflowRoot: workflows,
      storage: new FileSystemStoragePort({ directory: state }),
      harness: async (context) => {
        adapter = new CodexHarness({ project, agentDirectory: agents, sessionDirectory: sessions, protectedStateDirectory: protectedState, codexHome: root, codex: fakeCodex, pluginID: "flowgraph@flowgraph-local", intake: context.intake, invocations: context.invocations })
        await adapter.start()
        return adapter
      },
    })
    try {
      const started = await runtime.service.startRun("sample", "implement and review the change", randomUUID())
      const deadline = Date.now() + 10_000
      let detail = await runtime.service.getRun(started.runID)
      while (detail.run.status === "running" && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 20))
        detail = await runtime.service.getRun(started.runID)
      }
      expect(detail.run.status).toBe("completed")
      expect(detail.run.stepCount).toBe(2)
      const reviewerStep = await runtime.service.getRunStep(started.runID, detail.run.lastStep!.stepID)
      expect(reviewerStep.nodeID).toBe("reviewer")
      expect(reviewerStep.result?.outcome).toBe("approved")

      const messages = (await fs.readFile(calls, "utf8")).trim().split("\n").map((line) => JSON.parse(line))
      const developerThread = messages.find((message) => message.method === "thread/start" && !String(message.params.developerInstructions).includes("Review"))
      expect(developerThread.params.config.permissions.flowgraph_correction.filesystem[project]).toBe("read")
      expect(developerThread.params.config.permissions.flowgraph_correction.filesystem[await fs.realpath(protectedState)]).toBe("deny")
      expect(developerThread.params.config.permissions.flowgraph_correction.network.enabled).toBe(false)
      const correctionTurn = messages.find((message) => message.method === "turn/start" && message.params.permissions === "flowgraph_correction")
      expect(correctionTurn).toBeDefined()
      expect(correctionTurn.params.approvalPolicy).toBe("never")
    } finally {
      await runtime.shutdown()
      await adapter?.close()
    }
  }, 15_000)
})
