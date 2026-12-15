import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { ReportTool } from "../../../src/adapters/opencode/report-tool.js"
import { createOpenCodeMemoryTool } from "../../../src/adapters/opencode/memory-tool.js"
import { createFlowgraphRuntime, type FlowgraphRuntime } from "../../../src/runtime/create.js"
import { FakeHarness } from "../../fixtures/fake-harness.js"
import { MemoryStorage } from "../../fixtures/memory.js"
import type { OpenCodePluginContext } from "../../../src/adapters/opencode/plugin-context.js"

const dirs: string[] = []
const runtimes: FlowgraphRuntime[] = []

afterEach(async () => {
  await Promise.all(runtimes.splice(0).map((runtime) => runtime.shutdown()))
  await Promise.all(dirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })))
})

type RegisteredTool = {
  name: string
  description: string
  input: unknown
  options?: Record<string, unknown>
  execute: (input: unknown, context: {
    sessionID: string
    messageID: string
    id: string
    signal: AbortSignal
  }) => Promise<{ content: string }>
}

function fakePluginContext() {
  let namespace: { name: string; description: string } | undefined
  const tools: RegisteredTool[] = []
  const ctx = {
    tool: {
      transform: async (callback: (editor: {
        namespace: (value: { name: string; description: string }) => void
        add: (definition: RegisteredTool) => void
      }) => void) => {
        callback({
          namespace: (value) => { namespace = value },
          add: (definition) => { tools.push(definition) },
        })
      },
      list: async () => tools.map((tool) => ({ id: `flowgraph_${tool.name}`, name: tool.name })),
    },
  } as unknown as OpenCodePluginContext
  return { ctx, tools, namespace: () => namespace }
}

async function activeRuntime() {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "awf-opencode-memory-"))
  dirs.push(directory)
  await fs.mkdir(path.join(directory, ".flowgraph"), { recursive: true })
  await fs.writeFile(path.join(directory, ".flowgraph", "single.yaml"), `version: 1
name: single
entry: reviewer
limits: { max_steps: 2, timeout_seconds: 60 }
nodes:
  reviewer:
    agent: reviewer
    routes:
      approved: complete
      blocked: fail
`)
  const project = { id: "prj_opencode_memory", canonical: directory, directory }
  const storage = new MemoryStorage()
  const runtime = await createFlowgraphRuntime({
    project,
    storage,
    workflowRoot: path.join(directory, ".flowgraph"),
    harness: (context) => new FakeHarness(context.intake, () => ({
      delayMs: 500,
      report: { outcome: "approved", summary: "finished", feedback: "", evidence: [] },
    })),
    options: { recoverOnStart: false, pollIntervalMs: 5, recoveryGraceMs: 20, memory: { revision: () => "rev-opencode" } },
    instanceID: "inst_opencode_memory",
    now: () => 10_000,
  })
  runtimes.push(runtime)
  await runtime.start()
  const started = await runtime.service.startRun("single", "use opencode memory", "opencode-memory")
  const deadline = Date.now() + 3_000
  while (Date.now() < deadline) {
    const run = await runtime.store.getRun(project.id, started.runID)
    const active = run?.execution?.branches.find((branch) => branch.active)?.active
    if (active && runtime.invocations.get(active.sessionID)) {
      return { runtime, directory, project, routine: started.runID, sessionID: active.sessionID }
    }
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error("timed out waiting for active OpenCode fixture invocation")
}

describe("OpenCode flowgraph_memory tool", () => {
  it("registers both flowgraph tools in one namespace and executes through server binding", async () => {
    const { runtime, sessionID } = await activeRuntime()
    const plugin = fakePluginContext()
    const tool = new ReportTool(plugin.ctx, runtime.intake, runtime.invocations, createOpenCodeMemoryTool(runtime.memoryTools))
    await tool.register()
    expect(plugin.namespace()).toMatchObject({ name: "flowgraph" })
    expect(plugin.tools.map((item) => item.name)).toEqual(["report", "memory"])
    expect(plugin.tools.find((item) => item.name === "report")?.input).toBeDefined()
    expect(plugin.tools.find((item) => item.name === "memory")?.options).toEqual({ namespace: "flowgraph", codemode: false })
    await expect(tool.requireTool()).resolves.toBeUndefined()

    const memory = plugin.tools.find((item) => item.name === "memory")!
    const context = { sessionID, messageID: "msg", id: "call", signal: new AbortController().signal }
    const saved = await memory.execute({
      action: "save",
      kind: "verification",
      title: "OpenCode tool result",
      body: "Saved through the native tool adapter",
    }, context)
    const savedValue = JSON.parse(saved.content) as { action: string; entry: { id: string; provenance: { author: string } } }
    expect(savedValue.action).toBe("save")
    expect(savedValue.entry.provenance.author).toBe("reviewer")

    const got = JSON.parse((await memory.execute({ action: "get", id: savedValue.entry.id }, context)).content)
    expect(got.entry.title).toBe("OpenCode tool result")

    await expect(memory.execute({ action: "list" }, { ...context, sessionID: "sess_external" }))
      .rejects.toThrow(/active workflow node session/)
    const aborted = new AbortController()
    aborted.abort()
    await expect(memory.execute({ action: "list" }, { ...context, signal: aborted.signal }))
      .rejects.toThrow(/cancelled/)
    await expect(memory.execute({ action: "list", author: "impostor" }, context))
      .rejects.toThrow(/invalid memory tool input/)
  })

  it("requires flowgraph_memory when the memory executor is configured", async () => {
    const { runtime } = await activeRuntime()
    const plugin = fakePluginContext()
    const ctx = {
      ...plugin.ctx,
      tool: {
        ...plugin.ctx.tool,
        list: async () => [{ id: "flowgraph_report", name: "report" }],
      },
    } as unknown as OpenCodePluginContext
    const tool = new ReportTool(ctx, runtime.intake, runtime.invocations, createOpenCodeMemoryTool(runtime.memoryTools))
    await expect(tool.requireTool()).rejects.toThrow(/flowgraph_memory tool was not registered/)
  })
})
