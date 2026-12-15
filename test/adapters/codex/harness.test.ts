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

describe("Codex App Server adapter", () => {
  it("refuses to start child work when private FlowGraph state overlaps the project", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "flowgraph-codex-private-state-test-"))
    roots.push(root)
    const project = path.join(root, "project")
    const agents = path.join(project, ".codex", "agents")
    const protectedState = path.join(project, ".codex", "flowgraph")
    const calls = path.join(root, "app-server-calls.jsonl")
    await fs.mkdir(agents, { recursive: true })
    await fs.mkdir(protectedState, { recursive: true })
    await fs.writeFile(path.join(agents, "developer.toml"), 'name = "developer"\ndescription = "Developer"\ndeveloper_instructions = "Implement the objective."\n')

    const fakeServer = path.join(root, "app-server.mjs")
    const fakeCodex = path.join(root, "codex")
    await fs.writeFile(fakeCodex, `#!/bin/sh\nexec node ${JSON.stringify(fakeServer)}\n`)
    await fs.chmod(fakeCodex, 0o755)
    await fs.writeFile(fakeServer, `#!/usr/bin/env node
import fs from "node:fs"
import readline from "node:readline"
const callsPath = ${JSON.stringify(calls)}
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line)
  fs.appendFileSync(callsPath, JSON.stringify(message) + String.fromCharCode(10))
  if (message.method === "initialize") process.stdout.write(JSON.stringify({ id: message.id, result: { serverInfo: { name: "fake", version: "test" } } }) + String.fromCharCode(10))
})
`)

    const harness = new CodexHarness({
      project,
      agentDirectory: agents,
      sessionDirectory: path.join(protectedState, "sessions"),
      protectedStateDirectory: protectedState,
      codexHome: path.join(root, "codex-home"),
      codex: fakeCodex,
      pluginID: "flowgraph@flowgraph-local",
      intake: {} as never,
      invocations: {} as never,
    })
    try {
      await harness.start()
      await expect(harness.createSession({ agentRef: "developer", title: "test", metadata: {} })).rejects.toThrow("private state must be outside the open project")
      const messages = (await fs.readFile(calls, "utf8")).trim().split("\n").map((line) => JSON.parse(line))
      expect(messages.map((message) => message.method)).toEqual(["initialize", "initialized"])
    } finally {
      await harness.close()
    }
  })

  it.each([
    { name: "terminal notification", notifyCompletion: true },
    { name: "thread read when the terminal notification is missing", notifyCompletion: false },
  ])("runs a structured native turn through the shared workflow runtime with $name", async ({ notifyCompletion }) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "flowgraph-codex-test-"))
    roots.push(root)
    const project = path.join(root, "project")
    const agents = path.join(project, ".codex", "agents")
    const workflows = path.join(project, ".flowgraph")
    const state = path.join(root, "state")
    const protectedState = path.join(root, "protected-state")
    const sessions = path.join(protectedState, "sessions")
    const calls = path.join(root, "app-server-calls.jsonl")
    const appServerArgs = path.join(root, "app-server-args.txt")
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
    await fs.writeFile(fakeCodex, `#!/bin/sh
printf '%s\\n' "$@" > ${JSON.stringify(appServerArgs)}
exec node ${JSON.stringify(fakeServer)}
`)
    await fs.chmod(fakeCodex, 0o755)
    await fs.writeFile(fakeServer, `#!/usr/bin/env node
import fs from "node:fs"
import readline from "node:readline"
const rl = readline.createInterface({ input: process.stdin })
const notifyCompletion = ${notifyCompletion}
const callsPath = ${JSON.stringify(calls)}
let turn = 0
const turns = []
rl.on("line", (line) => {
  const message = JSON.parse(line)
  fs.appendFileSync(callsPath, JSON.stringify(message) + String.fromCharCode(10))
  const reply = (result) => process.stdout.write(JSON.stringify({ id: message.id, result }) + String.fromCharCode(10))
  if (message.method === "initialize") reply({ serverInfo: { name: "fake", version: "test" } })
  if (message.method === "thread/start") reply({ thread: { id: "thread_test" }, activePermissionProfile: { id: "flowgraph_worker" } })
  if (message.method === "turn/start") {
    turn += 1
    reply({ turn: { id: "turn_test_" + turn, status: "inProgress" } })
    const tool = { id: "tool_test_" + turn, type: "mcpToolCall", server: "node_repl", tool: "js", status: "completed", readOnlyHint: false }
    const agentMessage = { id: "message_test_" + turn, type: "agentMessage", text: JSON.stringify({ outcome: "done", summary: "native result", feedback: "", evidence: [] }) }
    const completed = { id: "turn_test_" + turn, status: "completed", completedAt: Math.ceil(Date.now() / 1000) + 5, itemsView: "full", items: [
      tool, agentMessage,
    ] }
    turns.push(completed)
    if (notifyCompletion) setTimeout(() => {
      process.stdout.write(JSON.stringify({ method: "item/completed", params: { threadId: "thread_test", turnId: completed.id, item: tool } }) + String.fromCharCode(10))
      process.stdout.write(JSON.stringify({ method: "turn/completed", params: { threadId: "thread_test", turn: { ...completed, itemsView: "summary", items: [agentMessage] } } }) + String.fromCharCode(10))
    }, 20)
  }
  if (message.method === "turn/interrupt") reply({})
  if (message.method === "thread/resume") reply({ thread: { id: "thread_test" } })
  if (message.method === "thread/read") reply({ thread: { id: "thread_test", turns } })
})
`)

    let adapter: CodexHarness | undefined
    const runtime = await createFlowgraphRuntime({
      project: { id: "codex_fixture", canonical: project, directory: project },
      workflowRoot: workflows,
      storage: new FileSystemStoragePort({ directory: state }),
      // The detected notification path must not depend on polling; the missing
      // notification path keeps polling/thread-read reconciliation.
      options: { pollIntervalMs: notifyCompletion ? 60_000 : 5, recoveryGraceMs: 50 },
      harness: async (context) => {
        adapter = new CodexHarness({ project, agentDirectory: agents, sessionDirectory: sessions, protectedStateDirectory: protectedState, codexHome: root, codex: fakeCodex, pluginID: "flowgraph@flowgraph-local", intake: context.intake, invocations: context.invocations })
        await adapter.start()
        return adapter
      },
    })
    const changed: string[] = []
    const unsubscribe = adapter!.observeSessionChanges((session) => changed.push(session))
    const objective = `任务🙂é ${"x".repeat(128 * 1024 + 1)}`
    try {
      expect((await runtime.harness.listAgents()).map((agent) => agent.id)).toEqual(["developer"])
      expect(adapter?.capabilities.security.protectedPaths).toBe("best_effort")
      const started = await runtime.service.startRun("sample", objective, randomUUID())
      const deadline = Date.now() + 5_000
      let detail = await runtime.service.getRun(started.runID)
      while (detail.run.status === "running" && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 20))
        detail = await runtime.service.getRun(started.runID)
      }
      expect(detail.run.status).toBe("completed")
      const finalStep = await runtime.service.getRunStep(started.runID, detail.run.lastStep!.stepID)
      expect(finalStep.result?.summary).toBe("native result")
      expect(finalStep.audit?.toolCalls).toEqual([{ name: "mcp:node_repl/js", status: "completed", at: finalStep.completedAt, mutating: true, nativeID: "tool_test_1" }])
      expect(finalStep.audit?.mutatingToolCalls).toBe(1)
      expect(detail.run.stepCount).toBe(1)
      expect(detail.run.objective).toBe(objective)
      expect(changed).toContain("thread_test")
      const callsRead = await fs.readFile(calls, "utf8")
      const messages = callsRead.trim().split("\n").map((line) => JSON.parse(line))
      const threadStart = messages.find((message) => message.method === "thread/start").params
      expect(threadStart.permissions).toBe("flowgraph_worker")
      expect(threadStart.config.default_permissions).toBe("flowgraph_worker")
      expect(threadStart.config.permissions.flowgraph_worker.filesystem[project]).toBe("write")
      expect(threadStart.config.permissions.flowgraph_worker.filesystem[path.join(project, ".flowgraph")]).toBe("read")
      expect(threadStart.config.permissions.flowgraph_worker.filesystem[await fs.realpath(path.join(root, "protected-state"))]).toBe("deny")
      expect(threadStart.config.permissions.flowgraph_worker.network.enabled).toBe(false)
      expect(threadStart.config.features.plugins).toBe(false)
      expect(threadStart.config.features.apps).toBe(false)
      expect(threadStart.disabledPluginIds).toEqual(["flowgraph@flowgraph-local"])
      const turnStart = messages.find((message) => message.method === "turn/start").params
      expect(turnStart.permissions).toBe("flowgraph_worker")
      expect(turnStart.sandboxPolicy).toBeUndefined()
      const promptText = turnStart.input[0].text as string
      expect(promptText).toContain(objective)
      expect(promptText).toContain("</objective>")
      expect(promptText).toContain("The orchestrator, not you, decides the next node.")
      expect(promptText).not.toContain("[truncated]")
      const argv = await fs.readFile(appServerArgs, "utf8")
      expect(argv).toContain("features.plugins=false")
      expect(argv).toContain("features.apps=false")
      expect(argv).toContain("features.hooks=false")
      expect(argv).toContain("agents.enabled=false")
      expect(argv).toContain('web_search="disabled"')
    } finally {
      unsubscribe()
      await runtime.shutdown()
      await adapter?.close()
    }
  }, 15_000)
})
