import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { parseArgs } from "../../src/cli.js"
import { StartRunInputSchema, type CapabilitiesOutput } from "../../src/contract.js"
import { createRpcHandlers } from "../../src/adapters/opencode/rpc/handlers.js"
import { WorkflowRunner } from "../../src/execution/runner.js"
import { createInvocationRegistry, ReportIntake } from "../../src/execution/report-intake.js"
import { WorkflowService, IdempotencyConflictError, InvalidStateError } from "../../src/service.js"
import { WorkflowRepository } from "../../src/workflow/loader.js"
import { RunLockManager } from "../../src/state/concurrency.js"
import { WorkflowStore } from "../../src/state/store.js"
import { MemoryContextIDSchema, RunRecordSchema } from "../../src/state/types.js"
import { FakeHarness } from "../fixtures/fake-harness.js"
import { MemoryStorage, makeRunRecord, source, waitForRun } from "../fixtures/memory.js"
import { sha256 } from "../../src/util/hash.js"

const dirs: string[] = []
const runners: WorkflowRunner[] = []
afterEach(async () => {
  await Promise.all(runners.splice(0).map((runner) => runner.shutdown()))
  await Promise.all(dirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })))
})

async function serviceSetup() {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "awf-memory-contract-"))
  dirs.push(directory)
  const project = { id: "prj_1", canonical: directory, directory }
  const store = new WorkflowStore(new MemoryStorage())
  const invocations = createInvocationRegistry()
  const intake = new ReportIntake(store, invocations)
  const harness = new FakeHarness(intake, (input) => ({
    report: input.agent === "developer"
      ? { outcome: "done", summary: "implemented", feedback: "", evidence: [] }
      : { outcome: "approved", summary: "approved", feedback: "", evidence: [] },
  }))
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
  return { store, service, project }
}

describe("memory context identity contract", () => {
  it("adds an optional validated memoryContextID to run records without breaking old records", () => {
    const base = makeRunRecord()
    expect(RunRecordSchema.parse(base).memoryContextID).toBeUndefined()
    expect(RunRecordSchema.parse({ ...base, memoryContextID: "task-22" }).memoryContextID).toBe("task-22")
    expect(RunRecordSchema.safeParse({ ...base, memoryContextID: "" }).success).toBe(false)
    expect(RunRecordSchema.safeParse({ ...base, memoryContextID: "bad\nvalue" }).success).toBe(false)
    expect(RunRecordSchema.safeParse({ ...base, memoryContextID: "x".repeat(257) }).success).toBe(false)
    expect(RunRecordSchema.safeParse({ ...base, memoryContextID: "é".repeat(129) }).success).toBe(false)
    expect(MemoryContextIDSchema.safeParse("é".repeat(128)).success).toBe(true)
  })

  it("validates startRun input and forwards the optional context from RPC", async () => {
    expect(StartRunInputSchema.safeParse({ workflowID: "sample", objective: "x", requestID: "r1" }).success).toBe(true)
    expect(StartRunInputSchema.safeParse({ workflowID: "sample", objective: "x", requestID: "r1", memoryContextID: "task-1" }).success).toBe(true)
    expect(StartRunInputSchema.safeParse({ workflowID: "sample", objective: "x", requestID: "r1", memoryContextID: "a\u0000b" }).success).toBe(false)
    expect(StartRunInputSchema.safeParse({ workflowID: "sample", objective: "x", requestID: "r1", memoryContextID: 3 }).success).toBe(false)

    const calls: unknown[][] = []
    const service = {
      async startRun(...args: unknown[]) {
        calls.push(args)
        return { runID: "run_1", status: "running", revision: 1 }
      },
    } as unknown as WorkflowService
    const handlers = createRpcHandlers(service, {} as CapabilitiesOutput)
    const context = { error(type: string, message: string) { return { type, message } } }
    await handlers.startRun({ workflowID: "sample", objective: "do", requestID: "r1", memoryContextID: "task-1" }, context)
    await handlers.startRun({ workflowID: "sample", objective: "do", requestID: "r2" }, context)
    expect(calls[0]).toEqual(["sample", "do", "r1", { memoryContextID: "task-1" }])
    expect(calls[1]).toEqual(["sample", "do", "r2", {}])
  })

  it("keeps old request hashes stable and conflicts on a different context for the same requestID", async () => {
    const { store, service, project } = await serviceSetup()
    const oldObjective = "implement it"
    const legacy = await service.startRun("sample", oldObjective, "legacy-request")
    await waitForRun(store, project.id, legacy.runID, (run) => run.status === "completed")
    const legacyRecord = await store.getRun(project.id, legacy.runID)
    expect(legacyRecord?.requestHash).toBe(sha256(`sample\u0000${oldObjective}`))
    expect(legacyRecord?.memoryContextID).toBeUndefined()

    const contextual = await service.startRun("sample", oldObjective, "context-request", { memoryContextID: "task-22" })
    await waitForRun(store, project.id, contextual.runID, (run) => run.status === "completed")
    const contextualRecord = await store.getRun(project.id, contextual.runID)
    expect(contextualRecord?.requestHash).toBe(sha256(`sample\u0000${oldObjective}\u0000memoryContext\u0000task-22`))
    expect(contextualRecord?.requestHash).not.toBe(legacyRecord?.requestHash)
    expect(contextualRecord?.memoryContextID).toBe("task-22")

    const retry = await service.startRun("sample", oldObjective, "context-request", { memoryContextID: "task-22" })
    expect(retry.runID).toBe(contextual.runID)
    await expect(service.startRun("sample", oldObjective, "context-request", { memoryContextID: "task-23" }))
      .rejects.toBeInstanceOf(IdempotencyConflictError)
    await expect(service.startRun("sample", oldObjective, "context-request"))
      .rejects.toBeInstanceOf(IdempotencyConflictError)
    await expect(service.startRun("sample", oldObjective, "bad-context", { memoryContextID: "bad\u0007value" }))
      .rejects.toBeInstanceOf(InvalidStateError)
  })

  it("parses the CLI --memory-context-id flag", () => {
    const parsed = parseArgs(["--memory-context-id", "task-22", "run", "sample", "implement it"])
    expect(parsed.command).toBe("run")
    expect(parsed.flags.memoryContextID).toBe("task-22")
    expect(parseArgs(["run", "sample", "objective"]).flags.memoryContextID).toBeUndefined()
    expect(() => parseArgs(["--memory-context-id"])).toThrow(/needs a value/)
  })
})
