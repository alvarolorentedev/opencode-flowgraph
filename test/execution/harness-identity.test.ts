import { afterEach, describe, expect, it, vi } from "vitest"
import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import { WorkflowStore } from "../../src/state/store.js"
import { RunLockManager } from "../../src/state/concurrency.js"
import { NotResumableError, WorkflowRunner } from "../../src/execution/runner.js"
import { runHarnessAccess } from "../../src/execution/harness.js"
import { createInvocationRegistry, ReportIntake } from "../../src/execution/report-intake.js"
import { WorkflowService } from "../../src/service.js"
import { WorkflowRepository } from "../../src/workflow/loader.js"
import { FakeHarness } from "../fixtures/fake-harness.js"
import { MemoryStorage, makeRunRecord, source, waitForRun } from "../fixtures/memory.js"

const dirs: string[] = []
const runners: WorkflowRunner[] = []
afterEach(async () => {
  await Promise.all(runners.splice(0).map((runner) => runner.shutdown()))
  await Promise.all(dirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })))
})

async function tempProject(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "awf-harness-"))
  dirs.push(dir)
  return dir
}

function scenario(input: { agent: string }) {
  return {
    report: input.agent === "developer"
      ? { outcome: "done", summary: "implemented", feedback: "", evidence: [] }
      : { outcome: "approved", summary: "approved", feedback: "", evidence: [] },
  }
}

describe("harness identity", () => {
  it("resolves ownership by harness ID and legacy adoption capability", () => {
    const capabilities = { id: "fake", sessions: { adoptLegacyRuns: false } }
    expect(runHarnessAccess({ id: "fake", version: "older" }, capabilities)).toEqual({ owned: true })
    expect(runHarnessAccess({ id: "opencode" }, capabilities)).toEqual({
      owned: false,
      message: 'run belongs to harness "opencode", not "fake"',
      harness: { id: "opencode" },
    })
    expect(runHarnessAccess(undefined, capabilities)).toEqual({
      owned: false,
      message: "run predates harness identity and cannot be resumed by this harness",
    })
    expect(runHarnessAccess(undefined, { ...capabilities, sessions: { adoptLegacyRuns: true } })).toEqual({ owned: true })
  })

  it("writes a sidecar when a service starts a run", async () => {
    const directory = await tempProject()
    const project = { id: "prj_1", canonical: directory, directory }
    const store = new WorkflowStore(new MemoryStorage())
    const invocations = createInvocationRegistry()
    const intake = new ReportIntake(store, invocations)
    const harness = new FakeHarness(intake, scenario)
    const runner = new WorkflowRunner({
      store,
      harness,
      locks: new RunLockManager(),
      invocations,
      emit: async () => undefined,
      now: () => 2_000,
      options: { pollIntervalMs: 5, recoveryGraceMs: 50 },
    })
    runners.push(runner)
    const service = new WorkflowService({
      project,
      store,
      runner,
      harness,
      repo: new WorkflowRepository(directory),
      instanceID: "inst_test",
      now: () => 2_000,
    })

    await service.saveWorkflow("sample", source, null)
    const started = await service.startRun("sample", "implement it", "request-1")
    await waitForRun(store, project.id, started.runID, (run) => run.status === "completed")
    expect(await store.getRunHarness(project.id, started.runID)).toEqual({ id: "fake" })
  })

  it("refuses legacy and foreign runs when adoption is disabled", async () => {
    const store = new WorkflowStore(new MemoryStorage())
    const invocations = createInvocationRegistry()
    const intake = new ReportIntake(store, invocations)
    const harness = new FakeHarness(intake, scenario, { adoptLegacyRuns: false })
    const runner = new WorkflowRunner({
      store,
      harness,
      locks: new RunLockManager(),
      invocations,
      emit: async () => undefined,
      now: () => 2_000,
      options: { pollIntervalMs: 5, recoveryGraceMs: 50 },
    })
    runners.push(runner)

    const legacy = await store.createRun(makeRunRecord())
    await expect(runner.start("prj_1", legacy.runID)).rejects.toBeInstanceOf(NotResumableError)

    const foreign = await store.createRun(makeRunRecord({ runID: "run_0000000002_abcdef", createdAt: 3_000 }))
    await store.putRunHarness("prj_1", foreign.runID, { id: "opencode" })
    await expect(runner.start("prj_1", foreign.runID)).rejects.toBeInstanceOf(NotResumableError)
    const inspect = vi.spyOn(harness, "inspect")
    const createSession = vi.spyOn(harness, "createSession")
    await runner.recoverProject("prj_1")
    expect(inspect).not.toHaveBeenCalled()
    expect(createSession).not.toHaveBeenCalled()

    const owned = await store.createRun(makeRunRecord({ runID: "run_0000000003_abcdef", createdAt: 4_000 }))
    await store.putRunHarness("prj_1", owned.runID, { id: "fake", version: "older" })
    await runner.start("prj_1", owned.runID)
    const final = await waitForRun(store, "prj_1", owned.runID, (run) => run.status !== "running")
    expect(final.status).toBe("completed")
  })

  it("marks an unadopted legacy run read-only in every view", async () => {
    const directory = await tempProject()
    const project = { id: "prj_1", canonical: directory, directory }
    const store = new WorkflowStore(new MemoryStorage())
    const invocations = createInvocationRegistry()
    const intake = new ReportIntake(store, invocations)
    const harness = new FakeHarness(intake, scenario, { adoptLegacyRuns: false })
    const runner = new WorkflowRunner({
      store,
      harness,
      locks: new RunLockManager(),
      invocations,
      emit: async () => undefined,
      now: () => 2_000,
      options: { pollIntervalMs: 5, recoveryGraceMs: 50 },
    })
    runners.push(runner)
    const service = new WorkflowService({
      project,
      store,
      runner,
      harness,
      repo: new WorkflowRepository(directory),
      instanceID: "inst_test",
      now: () => 2_000,
    })
    const legacy = await store.createRun(makeRunRecord({ project, status: "blocked" }))
    const inspect = vi.spyOn(harness, "inspect")
    const pendingPermissions = vi.spyOn(harness, "pendingPermissions")
    const createSession = vi.spyOn(harness, "createSession")

    const summary = (await service.listRuns()).find((run) => run.runID === legacy.runID)
    expect(summary?.readOnly).toBe(true)
    expect(summary?.harness).toBeUndefined()
    const detail = await service.getRun(legacy.runID)
    expect(detail.readOnly).toBe(true)
    expect(detail.resumable).toBe(false)
    const graph = await service.getRunGraph(legacy.runID)
    expect(graph.readOnly).toBe(true)
    expect(graph.controls).toEqual({
      canPause: false,
      canResume: false,
      canRespond: false,
      canCancel: false,
      resumeRequiresConfirmation: false,
    })

    await expect(service.resumeRun(legacy.runID, "resume", legacy.revision)).rejects.toBeInstanceOf(NotResumableError)
    await expect(service.pauseRun(legacy.runID, "pause", legacy.revision)).rejects.toBeInstanceOf(NotResumableError)
    await expect(service.cancelRun(legacy.runID, "cancel", legacy.revision)).rejects.toBeInstanceOf(NotResumableError)
    await service.recover()
    expect(inspect).not.toHaveBeenCalled()
    expect(pendingPermissions).not.toHaveBeenCalled()
    expect(createSession).not.toHaveBeenCalled()
  })
})
