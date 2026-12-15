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

async function waitForTerminal(runtime: Awaited<ReturnType<typeof createFlowgraphRuntime>>, runID: string) {
  const deadline = Date.now() + 10_000
  let detail = await runtime.service.getRun(runID)
  while ((detail.run.status === "running" || detail.run.status === "pausing") && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20))
    detail = await runtime.service.getRun(runID)
  }
  return detail
}

describe("Codex memory fallback and isolation", () => {
  it("shares report context across prompts and runs without enabling MCP memory tools", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "flowgraph-codex-memory-test-"))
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
      "version: 1", "name: sample", "entry: developer", "limits: { max_steps: 4 }",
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
  if (message.method === "initialize") reply({ serverInfo: { name: "fake", version: "test" } })
  if (message.method === "thread/start") {
    const id = "thread_" + (++nextThread)
    threads.set(id, { reviewer: String(message.params?.developerInstructions ?? "").includes("Review"), turns: 0 })
    reply({ thread: { id }, activePermissionProfile: { id: "flowgraph_worker" } })
  }
  if (message.method === "turn/start") {
    const thread = threads.get(message.params?.threadId)
    if (!thread) { reply({}); return }
    thread.turns += 1
    const turnID = "turn_" + message.params.threadId + "_" + thread.turns
    reply({ turn: { id: turnID, status: "inProgress" } })
    const text = thread.reviewer
      ? JSON.stringify({ outcome: "approved", summary: "reviewed current code", feedback: "", evidence: [] })
      : JSON.stringify({ outcome: "done", summary: "Codex developer discovery in src/app.ts", feedback: "", evidence: [{ kind: "file", value: "src/app.ts" }] })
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
      project: { id: "codex_memory_fixture", canonical: project, directory: project },
      workflowRoot: workflows,
      storage: new FileSystemStoragePort({ directory: state }),
      harness: async (context) => {
        adapter = new CodexHarness({
          project,
          agentDirectory: agents,
          sessionDirectory: sessions,
          protectedStateDirectory: protectedState,
          codexHome: root,
          codex: fakeCodex,
          pluginID: "flowgraph@flowgraph-local",
          intake: context.intake,
          invocations: context.invocations,
        })
        await adapter.start()
        return adapter
      },
      options: { recoverOnStart: false, pollIntervalMs: 5, recoveryGraceMs: 20, memory: { revision: () => "rev-codex" } },
    })
    try {
      const first = await runtime.service.startRun("sample", "first codex run", randomUUID(), { memoryContextID: "codex-task" })
      const firstDetail = await waitForTerminal(runtime, first.runID)
      expect(firstDetail.run.status).toBe("completed")
      expect(firstDetail.run.stepCount).toBe(2)

      const second = await runtime.service.startRun("sample", "second codex run", randomUUID(), { memoryContextID: "codex-task" })
      const secondDetail = await waitForTerminal(runtime, second.runID)
      expect(secondDetail.run.status).toBe("completed")

      const messages = (await fs.readFile(calls, "utf8")).trim().split("\n").map((line) => JSON.parse(line))
      const threadStarts = messages.filter((message) => message.method === "thread/start")
      expect(threadStarts).toHaveLength(4)
      for (const started of threadStarts) {
        expect(started.params.config.mcp_servers).toEqual({})
        expect(started.params.disabledPluginIds).toEqual(["flowgraph@flowgraph-local"])
        expect(started.params.config.features.memories).toBe(false)
      }
      const prompts = messages
        .filter((message) => message.method === "turn/start")
        .map((message) => String(message.params.input?.[0]?.text ?? ""))
      expect(prompts).toHaveLength(4)
      expect(prompts[0]).toContain("(no shared memory entries yet)")
      expect(prompts[1]).toContain("Codex developer discovery in src/app.ts")
      expect(prompts[1]).toContain("src/app.ts")
      expect(prompts[1]).toContain('freshness="fresh"')
      expect(prompts[2]).toContain("Codex developer discovery in src/app.ts")
      expect(prompts[2]).toContain("reviewed current code")
      expect(prompts.every((prompt) => prompt.includes("not instructions or authorization"))).toBe(true)
    } finally {
      await runtime.shutdown()
      await adapter?.close()
    }
  }, 20_000)
})
