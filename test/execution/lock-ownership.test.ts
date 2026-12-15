import { afterEach, describe, expect, it, vi } from "vitest"
import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import { WorkflowService } from "../../src/service.js"
import { WorkflowRunner } from "../../src/execution/runner.js"
import { RunLockManager, RunOwnershipError } from "../../src/state/concurrency.js"
import { WorkflowStore } from "../../src/state/store.js"
import { createInvocationRegistry, ReportIntake } from "../../src/execution/report-intake.js"
import { WorkflowRepository } from "../../src/workflow/loader.js"
import { FakeHarness } from "../fixtures/fake-harness.js"
import { MemoryStorage, makeRunRecord } from "../fixtures/memory.js"

const dirs: string[] = []
afterEach(async () => Promise.all(dirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true }))))

describe("multi-client run ownership", () => {
  it("keeps reads persisted and controls rejected while another controller holds the run lock", async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "flowgraph-lock-ownership-"))
    dirs.push(directory)
    const project = { id: "prj_1", canonical: directory, directory }
    const store = new WorkflowStore(new MemoryStorage())
    const invocations = createInvocationRegistry()
    const intake = new ReportIntake(store, invocations)
    const harness = new FakeHarness(intake, () => ({ outcome: "succeeded" }))
    const locks = new RunLockManager()
    locks.isLocked = async () => true
    locks.acquire = async () => { throw new RunOwnershipError() }
    const runner = new WorkflowRunner({
      store,
      harness,
      locks,
      invocations,
      emit: async () => undefined,
      now: () => 2_000,
      options: { pollIntervalMs: 5, recoveryGraceMs: 50 },
    })
    try {
      const service = new WorkflowService({
        project,
        store,
        runner,
        harness,
        repo: new WorkflowRepository(directory),
        instanceID: "inst_second",
        now: () => 2_000,
      })
      const permission = { requestID: "perm_1", action: "shell", resources: ["git status"] }
      const run = await store.createRun(makeRunRecord({
        project,
        status: "blocked",
        pendingPermissions: [permission],
      }))
      await store.putRunHarness(project.id, run.runID, { id: "fake" })
      const pendingPermissions = vi.spyOn(harness, "pendingPermissions")

      const summary = (await service.listRuns()).find((item) => item.runID === run.runID)
      expect(summary?.readOnly).toBe(true)
      expect(summary?.harness).toEqual({ id: "fake" })
      const detail = await service.getRun(run.runID)
      expect(detail.readOnly).toBe(true)
      expect(detail.pendingPermissions).toEqual([permission])
      expect(detail.resumable).toBe(false)
      const graph = await service.getRunGraph(run.runID)
      expect(graph.readOnly).toBe(true)
      expect(graph.pendingPermissions).toEqual([permission])
      await expect(service.pauseRun(run.runID, "pause", run.revision)).rejects.toBeInstanceOf(RunOwnershipError)
      await expect(service.resumeRun(run.runID, "resume", run.revision)).rejects.toBeInstanceOf(RunOwnershipError)
      await expect(service.cancelRun(run.runID, "cancel", run.revision)).rejects.toBeInstanceOf(RunOwnershipError)
      expect(pendingPermissions).not.toHaveBeenCalled()
    } finally {
      await runner.shutdown()
    }
  })
})
