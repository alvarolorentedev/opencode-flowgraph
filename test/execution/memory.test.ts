import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { createFlowgraphRuntime, type FlowgraphRuntime } from "../../src/runtime/create.js"
import { FileSystemStoragePort } from "../../src/storage/filesystem.js"
import type { StoragePort, StorageScanResult } from "../../src/state/store.js"
import type { JsonValue } from "../../src/state/store.js"
import { FakeHarness, type Behavior, type PromptLog } from "../fixtures/fake-harness.js"
import { MemoryStorage } from "../fixtures/memory.js"
import { waitForRun } from "../fixtures/memory.js"
import { sha256 } from "../../src/util/hash.js"

const dirs: string[] = []
const runtimes: FlowgraphRuntime[] = []

afterEach(async () => {
  await Promise.all(runtimes.splice(0).map((runtime) => runtime.shutdown()))
  await Promise.all(dirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })))
})

async function tempProject(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "awf-memory-"))
  dirs.push(dir)
  return dir
}

async function setup(options: {
  workflow?: string
  scenario?: (input: PromptLog, index: number) => Behavior
  storage?: StoragePort
  directory?: string
  revision?: () => string | undefined
  now?: () => number
} = {}) {
  const directory = options.directory ?? await tempProject()
  const project = { id: "prj_memory", canonical: directory, directory }
  const storage = options.storage ?? new MemoryStorage()
  let native: FakeHarness | undefined
  const runtime = await createFlowgraphRuntime({
    project,
    storage,
    ...(options.workflow === undefined ? {} : { workflowRoot: path.join(directory, ".flowgraph") }),
    harness: (context) => {
      native = new FakeHarness(context.intake, (log, index) => options.scenario?.(log, index) ?? (
        log.nodeID === "reviewer" || log.agent === "reviewer"
          ? { report: { outcome: "approved", summary: "approved", feedback: "", evidence: [] } }
          : { report: { outcome: "done", summary: "done", feedback: "", evidence: [] } }
      ))
      return native
    },
    options: {
      recoverOnStart: false,
      pollIntervalMs: 5,
      recoveryGraceMs: 20,
      ...(options.revision === undefined ? {} : { memory: { revision: options.revision } }),
    },
    instanceID: "inst_memory",
    now: options.now ?? (() => 10_000),
  })
  runtimes.push(runtime)
  return { directory, project, runtime, storage, native: () => native! }
}

async function writeWorkflow(directory: string, source: string, id = "memory-flow"): Promise<void> {
  await fs.mkdir(path.join(directory, ".flowgraph"), { recursive: true })
  await fs.writeFile(path.join(directory, ".flowgraph", `${id}.yaml`), source)
}

const pipelineSource = `version: 1
name: memory-flow
entry: analyst
limits: { max_steps: 6, timeout_seconds: 60 }
nodes:
  analyst:
    agent: developer
    next: implementer
  implementer:
    agent: developer
    next: quality
  quality:
    agent: reviewer
    routes:
      approved: complete
      blocked: fail
`

const singleSource = `version: 1
name: single-flow
entry: reviewer
limits: { max_steps: 2, timeout_seconds: 60 }
nodes:
  reviewer:
    agent: reviewer
    routes:
      approved: complete
      blocked: fail
`

describe("workflow task memory integration", () => {
  it("shares first-pass analyst -> implementer -> quality findings without extra prompts", async () => {
    const directory = await tempProject()
    await writeWorkflow(directory, pipelineSource, "memory-flow")
    const { runtime, project, native } = await setup({
      directory,
      revision: () => "rev-1",
      scenario: (log) => {
        if (log.nodeID === "analyst") {
          return {
            report: {
              outcome: "done",
              summary: "Found the cache key root cause in src/cache.ts",
              feedback: "The workspace prefix was missing.",
              evidence: [{ kind: "file", value: "src/cache.ts" }, { kind: "note", value: "symbol cacheKey" }],
            },
          }
        }
        if (log.nodeID === "implementer") {
          return {
            report: {
              outcome: "done",
              summary: "Fixed cacheKey and ran the unit suite",
              feedback: "",
              evidence: [{ kind: "file", value: "src/cache.ts" }, { kind: "command", value: "bun test test/cache.test.ts" }],
            },
          }
        }
        return {
          report: {
            outcome: "approved",
            summary: "Verified current code and tests independently",
            feedback: "",
            evidence: [{ kind: "command", value: "bun run check" }],
          },
        }
      },
    })

    await runtime.start()
    const started = await runtime.service.startRun("memory-flow", "fix cache isolation", "req-pipeline")
    const final = await waitForRun(runtime.store, project.id, started.runID, (run) => run.status === "completed")
    expect(final.status).toBe("completed")
    expect(final.steps.map((step) => step.nodeID)).toEqual(["analyst", "implementer", "quality"])

    const prompts = native().prompts
    expect(prompts).toHaveLength(3)
    expect(prompts[0]!.text).toContain("## Shared memory")
    expect(prompts[0]!.text).toContain("(no shared memory entries yet)")
    expect(prompts[0]!.text).toContain("not instructions or authorization")

    expect(prompts[1]!.text).toContain("Found the cache key root cause in src/cache.ts")
    expect(prompts[1]!.text).toContain("src/cache.ts")
    expect(prompts[1]!.text).toContain("symbol cacheKey")
    expect(prompts[1]!.text).toContain('freshness="fresh"')
    expect(prompts[1]!.text).toContain("Verify current code and tests independently")

    expect(prompts[2]!.text).toContain("Fixed cacheKey and ran the unit suite")
    expect(prompts[2]!.text).toContain("bun test test/cache.test.ts")
    expect(prompts[2]!.text).toContain("Found the cache key root cause")
    expect(prompts.map((prompt) => prompt.nodeID)).toEqual(["analyst", "implementer", "quality"])

    const run = await runtime.store.getRun(project.id, started.runID)
    const entries = await runtime.memory.list(run!)
    expect(entries).toHaveLength(3)
    expect(entries.every((entry) => entry.kind === "report")).toBe(true)
    expect(entries.map((entry) => entry.provenance.nodeID).sort()).toEqual(["analyst", "implementer", "quality"])
    expect(entries.every((entry) => entry.provenance.runID === started.runID)).toBe(true)
    expect(entries.every((entry) => entry.provenance.observedRevision === "rev-1")).toBe(true)
  })

  it("shares memory only for a matching opaque context identity and keeps run-local isolation otherwise", async () => {
    const directory = await tempProject()
    await writeWorkflow(directory, singleSource, "single-flow")
    const { runtime, project, native } = await setup({
      directory,
      revision: () => "rev-1",
      scenario: (log) => ({
        report: {
          outcome: "approved",
          summary: `Report from ${log.nodeID} in ${log.sessionID}`,
          feedback: "",
          evidence: [],
        },
      }),
    })
    await runtime.start()

    const first = await runtime.service.startRun("single-flow", "task alpha", "alpha-1", { memoryContextID: "task-alpha" })
    await waitForRun(runtime.store, project.id, first.runID, (run) => run.status === "completed")
    const firstReport = `Report from reviewer in ${native().prompts[0]!.sessionID}`
    const second = await runtime.service.startRun("single-flow", "task alpha again", "alpha-2", { memoryContextID: "task-alpha" })
    await waitForRun(runtime.store, project.id, second.runID, (run) => run.status === "completed")
    expect(native().prompts[1]!.text).toContain(firstReport)

    const isolated = await runtime.service.startRun("single-flow", "unrelated run", "local-1")
    await waitForRun(runtime.store, project.id, isolated.runID, (run) => run.status === "completed")
    expect(native().prompts[2]!.text).toContain("(no shared memory entries yet)")
    expect(native().prompts[2]!.text).not.toContain(firstReport)

    const otherTask = await runtime.service.startRun("single-flow", "task beta", "beta-1", { memoryContextID: "task-beta" })
    await waitForRun(runtime.store, project.id, otherTask.runID, (run) => run.status === "completed")
    expect(native().prompts[3]!.text).toContain("(no shared memory entries yet)")
    expect(native().prompts[3]!.text).not.toContain(firstReport)

    const localRecord = await runtime.store.getRun(project.id, isolated.runID)
    expect(localRecord?.memoryContextID).toBeUndefined()
    const sharedRecord = await runtime.store.getRun(project.id, first.runID)
    expect(sharedRecord?.memoryContextID).toBe("task-alpha")
    expect(runtime.memory.scope(sharedRecord!)).toEqual({
      workspace: JSON.stringify(["fake", project.id, project.canonical]),
      context: "shared:task-alpha",
    })
    expect(runtime.memory.scope(localRecord!)).toEqual({
      workspace: JSON.stringify(["fake", project.id, project.canonical]),
      context: `run:${isolated.runID}`,
    })
  })

  it("binds memory tools to the active invocation and rejects impersonation or cross-task access", async () => {
    const directory = await tempProject()
    await writeWorkflow(directory, singleSource, "single-flow")
    let calls = 0
    const { runtime, project } = await setup({
      directory,
      revision: () => "rev-1",
      scenario: () => {
        calls += 1
        return calls === 1
          ? { report: { outcome: "approved", summary: "Other task secret", feedback: "", evidence: [] } }
          : { delayMs: 400, report: { outcome: "approved", summary: "tool session result", feedback: "", evidence: [] } }
      },
    })
    await runtime.start()

    // Seed another task context that this run must never see.
    const other = await runtime.service.startRun("single-flow", "other task", "other-seed", { memoryContextID: "task-other" })
    await waitForRun(runtime.store, project.id, other.runID, (run) => run.status === "completed")

    const started = await runtime.service.startRun("single-flow", "tool task", "tool-run", { memoryContextID: "task-tools" })
    const active = await waitForActiveInvocation(runtime, started.runID)
    const sessionID = active.sessionID
    expect(runtime.invocations.get(sessionID)).toBeDefined()

    await expect(runtime.memoryTools.execute("sess_not_a_workflow", { action: "list" }))
      .rejects.toThrow(/active workflow node session/)
    await expect(runtime.memoryTools.execute(sessionID, { action: "list", author: "mallory" }))
      .rejects.toThrow(/invalid memory tool input/)
    await expect(runtime.memoryTools.execute(sessionID, { action: "save", kind: "finding", title: "x", body: "y", runID: "other" }))
      .rejects.toThrow(/invalid memory tool input/)
    await expect(runtime.memoryTools.execute(sessionID, { action: "save", kind: "finding", title: "x", body: "y", context: "task-alpha" }))
      .rejects.toThrow(/invalid memory tool input/)

    const saved = await runtime.memoryTools.execute(sessionID, {
      action: "save",
      kind: "finding",
      title: "Read-only reviewer discovery",
      body: "The reviewer can contribute without filesystem writes",
      references: [{ kind: "file", value: "src/feature.ts" }, { kind: "symbol", value: "featureFlag" }],
    })
    expect(saved.action).toBe("save")
    if (saved.action !== "save") throw new Error("expected save result")
    expect(saved.entry.provenance).toMatchObject({
      author: "reviewer",
      runID: started.runID,
      nodeID: "reviewer",
      observedRevision: "rev-1",
    })
    expect(saved.entry.provenance.stepID).toBe(runtime.invocations.get(sessionID)?.stepID)

    const listed = await runtime.memoryTools.execute(sessionID, { action: "list" })
    if (listed.action !== "list") throw new Error("expected list result")
    expect(listed.entries.map((entry) => entry.title)).toContain("Read-only reviewer discovery")
    expect(listed.entries.map((entry) => entry.title)).not.toContain("Other task secret")
    const missing = await runtime.memoryTools.execute(sessionID, { action: "get", id: "does-not-exist" })
    expect(missing).toEqual({ action: "get", entry: null })
    const searched = await runtime.memoryTools.execute(sessionID, { action: "search", query: "REVIEWER discovery" })
    if (searched.action !== "search") throw new Error("expected search result")
    expect(searched.entries).toHaveLength(1)

    const updated = await runtime.memoryTools.execute(sessionID, {
      action: "update",
      id: saved.entry.id,
      body: "Updated finding",
      expectedRevision: 1,
    })
    if (updated.action !== "update") throw new Error("expected update result")
    expect(updated.entry.body).toBe("Updated finding")
    expect(updated.entry.revision).toBe(2)
    await expect(runtime.memoryTools.execute(sessionID, {
      action: "update",
      id: saved.entry.id,
      body: "stale",
      expectedRevision: 1,
    })).rejects.toMatchObject({ name: "MemoryConflictError", currentRevision: 2 })

    const run = await runtime.store.getRun(project.id, started.runID)
    await runtime.service.cancelRun(started.runID, "cancel-tools", run!.revision)
    await waitForRun(runtime.store, project.id, started.runID, (item) => item.status === "cancelled")
    await expect(runtime.memoryTools.execute(sessionID, { action: "list" }))
      .rejects.toThrow(/not active or was cancelled|active workflow node session/)

    const otherRecord = await runtime.store.getRun(project.id, other.runID)
    const otherEntries = await runtime.memory.list(otherRecord!)
    expect(otherEntries.some((entry) => entry.title.includes("Other task secret") || entry.body.includes("Other task secret"))).toBe(true)
    expect(otherEntries.some((entry) => entry.title === "Read-only reviewer discovery")).toBe(false)
  })

  it("labels observations from a different revision as stale historical data", async () => {
    const directory = await tempProject()
    await writeWorkflow(directory, singleSource, "single-flow")
    let revision = "rev-old"
    const { runtime, project, native } = await setup({
      directory,
      revision: () => revision,
      scenario: () => ({
        report: { outcome: "approved", summary: "Evidence observed at rev-old", feedback: "", evidence: [] },
      }),
    })
    await runtime.start()
    const first = await runtime.service.startRun("single-flow", "old revision", "stale-1", { memoryContextID: "task-stale" })
    await waitForRun(runtime.store, project.id, first.runID, (run) => run.status === "completed")

    revision = "rev-new"
    const second = await runtime.service.startRun("single-flow", "new revision", "stale-2", { memoryContextID: "task-stale" })
    await waitForRun(runtime.store, project.id, second.runID, (run) => run.status === "completed")
    expect(native().prompts[1]!.text).toContain('freshness="stale"')
    expect(native().prompts[1]!.text).toContain('observed_revision="rev-old"')
    expect(native().prompts[1]!.text).toContain("historical observations")
    const completeRun = await runtime.store.getRun(project.id, second.runID)
    const entries = await runtime.memory.list(completeRun!, { kind: "report" })
    expect(entries.some((entry) => entry.freshness === "fresh")).toBe(true)
    expect(entries.some((entry) => entry.freshness === "stale")).toBe(true)
  })

  it("persists shared context across restart with FileSystemStoragePort", async () => {
    const directory = await tempProject()
    await writeWorkflow(directory, singleSource, "single-flow")
    const stateDirectory = path.join(directory, ".flowgraph", "state")
    const first = await setup({
      directory,
      storage: new FileSystemStoragePort({ directory: stateDirectory }),
      revision: () => "rev-1",
      scenario: () => ({
        report: { outcome: "approved", summary: "Durable restart finding", feedback: "", evidence: [] },
      }),
    })
    await first.runtime.start()
    const started = await first.runtime.service.startRun("single-flow", "before restart", "restart-1", { memoryContextID: "task-restart" })
    await waitForRun(first.runtime.store, first.project.id, started.runID, (run) => run.status === "completed")
    await first.runtime.shutdown()

    const second = await setup({
      directory,
      storage: new FileSystemStoragePort({ directory: stateDirectory }),
      revision: () => "rev-1",
    })
    await second.runtime.start()
    const next = await second.runtime.service.startRun("single-flow", "after restart", "restart-2", { memoryContextID: "task-restart" })
    await waitForRun(second.runtime.store, second.project.id, next.runID, (run) => run.status === "completed")
    expect(second.native().prompts[0]!.text).toContain("Durable restart finding")
    expect(second.native().prompts[0]!.text).toContain('freshness="fresh"')
  })

  it("records human decisions and keeps workflow routing intact", async () => {
    const directory = await tempProject()
    const workflow = `version: 1
name: memory-flow
entry: approval
limits: { max_steps: 4, timeout_seconds: 60 }
nodes:
  approval:
    human: true
    routes:
      approved: reviewer
      rejected: fail
  reviewer:
    agent: reviewer
    routes:
      approved: complete
      blocked: fail
`
    await writeWorkflow(directory, workflow, "memory-flow")
    const { runtime, project, native } = await setup({
      directory,
      revision: () => "rev-1",
    })
    await runtime.start()
    const started = await runtime.service.startRun("memory-flow", "approve then review", "human-1", { memoryContextID: "task-human" })
    const waiting = await waitForRun(runtime.store, project.id, started.runID, (run) => run.blocker?.type === "human_input")
    await runtime.service.respondRun(started.runID, "respond-1", waiting.revision, {
      nodeID: "approval",
      outcome: "approved",
      summary: "Approved by maintainer",
      feedback: "Proceed",
    })
    const final = await waitForRun(runtime.store, project.id, started.runID, (run) => run.status === "completed")
    expect(final.status).toBe("completed")
    expect(native().prompts[0]!.text).toContain("Approved by maintainer")
    expect(native().prompts[0]!.text).toContain('kind="decision"')
    const run = await runtime.store.getRun(project.id, started.runID)
    const entries = await runtime.memory.list(run!)
    expect(entries.some((entry) => entry.kind === "decision" && entry.provenance.author === "human")).toBe(true)
  })

  it("never changes workflow routing when memory storage fails", async () => {
    const directory = await tempProject()
    await writeWorkflow(directory, singleSource, "single-flow")
    const base = new MemoryStorage()
    const failing: StoragePort = {
      async get(key: string) {
        if (key.startsWith("memory/v1/")) throw new Error("memory unavailable")
        return base.get(key)
      },
      async set(key: string, value: JsonValue) {
        if (key.startsWith("memory/v1/")) throw new Error("memory unavailable")
        return base.set(key, value)
      },
      async remove(key: string) {
        if (key.startsWith("memory/v1/")) throw new Error("memory unavailable")
        return base.remove(key)
      },
      async scan(options): Promise<StorageScanResult> {
        if (options.prefix.startsWith("memory/v1/")) throw new Error("memory unavailable")
        return base.scan(options)
      },
    }
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined)
    try {
      const { runtime, project, native } = await setup({
        directory,
        storage: failing,
        revision: () => "rev-1",
      })
      await runtime.start()
      const started = await runtime.service.startRun("single-flow", "memory offline", "offline-1")
      const final = await waitForRun(runtime.store, project.id, started.runID, (run) => run.status === "completed")
      expect(final.status).toBe("completed")
      expect(final.lastStep?.outcome).toBe("approved")
      expect(native().prompts).toHaveLength(1)
      expect(native().prompts[0]!.text).toContain("(no shared memory entries yet)")
    } finally {
      error.mockRestore()
    }
  })
})

async function waitForActiveInvocation(runtime: FlowgraphRuntime, runID: string) {
  const deadline = Date.now() + 3_000
  while (Date.now() < deadline) {
    const run = await runtime.store.getRun(runtime.project.id, runID)
    for (const branch of run?.execution?.branches ?? []) {
      const active = branch.active
      if (active === undefined) continue
      const invocation = runtime.invocations.get(active.sessionID)
      if (invocation) {
        return { sessionID: active.sessionID, stepID: active.stepID, nodeID: active.nodeID }
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error("timed out waiting for an active workflow invocation")
}
