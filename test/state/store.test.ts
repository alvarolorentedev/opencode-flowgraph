import { describe, expect, it } from "vitest"
import { WorkflowStore, RevisionConflictError, type JsonValue, type StoragePort } from "../../src/state/store.js"
import { parseWorkflowSource } from "../../src/workflow/loader.js"
import { WorkflowSchema } from "../../src/workflow/schema.js"
import { reservedSnapshotNodeConflict } from "../../src/execution/checkpoint.js"
import { RunRecordSchema, type RunRecord } from "../../src/state/types.js"
import { zeroUsage } from "../../src/execution/results.js"

class MemoryStorage implements StoragePort {
  readonly data = new Map<string, JsonValue>()
  async get(key: string) {
    return this.data.get(key)
  }
  async set(key: string, value: JsonValue) {
    this.data.set(key, JSON.parse(JSON.stringify(value)) as JsonValue)
  }
  async remove(key: string) {
    this.data.delete(key)
  }
  async scan(options: { prefix: string; after?: string; limit?: number }) {
    const all = Array.from(this.data.entries())
      .filter(([key]) => key.startsWith(options.prefix) && (options.after === undefined || key > options.after))
      .sort(([a], [b]) => a.localeCompare(b))
    const entries = all.slice(0, options.limit ?? 100).map(([key, value]) => ({ key, value }))
    const last = entries.at(-1)
    return { entries, ...(last !== undefined && all.length > entries.length ? { next: last.key } : {}) }
  }
}

const source = `version: 1
name: sample
entry: a
limits: { max_steps: 3 }
nodes:
  a: { agent: developer, next: complete }
`

function runRecord(overrides: Partial<RunRecord> = {}): RunRecord {
  const workflow = parseWorkflowSource(source, { workflowID: "sample" }).workflow!
  const now = 1_000
  return RunRecordSchema.parse({
    schemaVersion: 1,
    runID: "run_0000000001_abcdef",
    workflowID: "sample",
    requestID: "req-1",
    requestHash: "a".repeat(64),
    project: { id: "prj_1", canonical: "/tmp/project", directory: "/tmp/project" },
    workflowHash: "b".repeat(64),
    workflowSnapshot: workflow,
    sourceYamlKey: "v1/run-sources/prj_1/run_0000000001_abcdef",
    objective: "do the thing",
    status: "running",
    revision: 1,
    createdAt: now,
    updatedAt: now,
    startedAt: now,
    deadlineAt: now + 60_000,
    runSessionID: null,
    currentNode: null,
    nextNode: "a",
    stepCount: 0,
    maxSteps: 3,
    activeStep: null,
    lastStep: null,
    steps: [],
    blocker: null,
    pendingPermissions: [],
    failure: null,
    pause: null,
    cancel: null,
    usage: zeroUsage(),
    audit: { toolCalls: [], mutatingToolCalls: 0 },
    owner: { instanceID: "inst_1", hostname: "host", pid: 1 },
    recovery: { attempts: 0 },
    recentControlRequests: {},
    ...overrides,
  })
}

describe("WorkflowStore", () => {
  it("creates, mutates, and lists runs with revisions", async () => {
    const storage = new MemoryStorage()
    const store = new WorkflowStore(storage, () => 2_000)
    const run = await store.createRun(runRecord())
    expect(run.revision).toBe(1)

    const updated = await store.mutateRun("prj_1", run.runID, 1, (draft) => {
      draft.status = "paused"
    })
    expect(updated.revision).toBe(2)
    expect(updated.updatedAt).toBe(2_000)
    await expect(store.mutateRun("prj_1", run.runID, 1, () => undefined)).rejects.toBeInstanceOf(RevisionConflictError)

    await store.createRun(runRecord({ runID: "run_0000000002_abcdef", createdAt: 3_000 }))
    const runs = await store.listRuns("prj_1")
    expect(runs.map((item) => item.runID)).toEqual(["run_0000000002_abcdef", run.runID])
  })

  it("keeps projects isolated by storage keys", async () => {
    const storage = new MemoryStorage()
    const store = new WorkflowStore(storage)
    await store.createRun(runRecord())
    expect(await store.listRuns("prj_2")).toEqual([])
    expect(await store.getRun("prj_2", "run_0000000001_abcdef")).toBeUndefined()
  })

  it("projects historical terminal route pauses as failed evidence", async () => {
    const storage = new MemoryStorage()
    const store = new WorkflowStore(storage)
    const run = await store.createRun(runRecord({
      status: "paused",
      pause: { reason: "route", requestedAt: 1_100 },
      completedAt: 1_100,
      lastStep: {
        stepID: "step_000001_a001",
        seq: 1,
        nodeID: "a",
        outcome: "done",
        status: "completed",
        sessionID: "sess_a",
        startedAt: 1_000,
        completedAt: 1_100,
      },
    }))
    expect(run.status).toBe("failed")
    expect(run.pause).toBeNull()
    expect(run.failure).toMatchObject({
      code: "workflow_failed",
      nodeID: "a",
      stepID: "step_000001_a001",
    })
    expect((await store.listRuns("prj_1"))[0]?.status).toBe("failed")
  })

  it("normalizes legacy snapshots and creates the frontier at the storage boundary", async () => {
    const storage = new MemoryStorage()
    const store = new WorkflowStore(storage)
    const workflowSnapshot = WorkflowSchema.parse({
      version: 1,
      name: "sample",
      entry: "a",
      limits: { max_steps: 3 },
      nodes: {
        a: { agent: "developer", routes: { approved: "complete", blocked: "pause", pause: "b" } },
        b: { agent: "reviewer", next: "complete" },
        call: { workflow: "child", routes: { complete: "complete", pause: "fail" } },
      },
    })
    const run = await store.createRun(runRecord({ workflowSnapshot, workflowHash: "c".repeat(64) }))
    expect(run.workflowHash).toBe("c".repeat(64))
    expect(run.workflowSnapshot.nodes.a).toMatchObject({ routes: { approved: "complete", blocked: "fail", pause: "b" } })
    expect(run.workflowSnapshot.nodes.call).toMatchObject({ routes: { complete: "complete", fail: "fail" } })
    expect(run.execution?.branches).toMatchObject([{ id: "root", nodeID: "a" }])
    expect(run.activeStep).toBeNull()
    expect(run.nextNode).toBe("a")
    expect(run.currentNode).toBe("a")

    const active = {
      stepID: "step_000001_a001", stepIndex: 1, attempt: 1, nodeID: "a", agentID: "developer",
      sessionID: "sess_a", promptMessageID: "msg_a", phase: "prompted" as const,
      startedAt: 1_000, promptedAt: 1_000, resultAttempts: 0,
    }
    await store.createRun(runRecord({
      runID: "run_0000000002_abcdef",
      project: { id: "prj_1", canonical: "/tmp/project", directory: "/tmp/project" },
      activeStep: active,
    }))
    const reloaded = await store.getRun("prj_1", "run_0000000002_abcdef")
    expect(reloaded?.execution?.branches[0]?.active?.stepID).toBe(active.stepID)
    expect(reloaded?.activeStep?.stepID).toBe(active.stepID)
    expect(reloaded?.currentNode).toBe("a")
  })

  it("normalizes legacy pause targets on call nodes in snapshots and nested dependencies", async () => {
    const storage = new MemoryStorage()
    const store = new WorkflowStore(storage)
    const workflowSnapshot = WorkflowSchema.parse({
      version: 1,
      name: "sample",
      entry: "call",
      limits: { max_steps: 3 },
      nodes: {
        call: { workflow: "child", routes: { complete: "pause", fail: "pause2" } },
        pause2: { agent: "developer", next: "complete" },
      },
    })
    const child = WorkflowSchema.parse({
      version: 1,
      name: "child",
      entry: "nested",
      limits: { max_steps: 2 },
      nodes: {
        nested: { workflow: "grandchild", routes: { complete: "pause", pause: "complete" } },
      },
    })
    const run = await store.createRun(runRecord({
      workflowSnapshot,
      workflowDependencies: { child: { definition: child, hash: "d".repeat(64) } },
    }))
    expect(run.workflowSnapshot.nodes.call).toMatchObject({ routes: { complete: "fail", fail: "pause2" } })
    expect(run.workflowDependencies?.child?.definition.nodes.nested)
      .toMatchObject({ routes: { complete: "fail", fail: "complete" } })
  })

  it("does not rewrite terminal pause targets when a historical node uses a reserved name", async () => {
    const storage = new MemoryStorage()
    const store = new WorkflowStore(storage)
    const workflowSnapshot = WorkflowSchema.parse({
      version: 1,
      name: "sample",
      entry: "fail",
      limits: { max_steps: 2 },
      nodes: {
        fail: { agent: "developer", routes: { done: "pause" } },
      },
    })
    const callSnapshot = WorkflowSchema.parse({
      version: 1,
      name: "sample",
      entry: "call",
      limits: { max_steps: 2 },
      nodes: {
        call: { workflow: "child", routes: { complete: "pause", fail: "complete" } },
        pause: { agent: "developer", next: "complete" },
      },
    })
    const run = await store.createRun(runRecord({ workflowSnapshot }))
    expect(run.workflowSnapshot.nodes.fail).toMatchObject({ routes: { done: "pause" } })
    expect(reservedSnapshotNodeConflict(run)).toBe("sample:fail")
    const callRun = await store.createRun(runRecord({
      runID: "run_0000000002_abcdef",
      project: { id: "prj_2", canonical: "/tmp/project2", directory: "/tmp/project2" },
      workflowSnapshot: callSnapshot,
    }))
    expect(callRun.workflowSnapshot.nodes.call).toMatchObject({ routes: { complete: "pause", fail: "complete" } })
    expect(reservedSnapshotNodeConflict(callRun)).toBe("sample:pause")
  })

  it("fails closed on corrupt records", async () => {
    const storage = new MemoryStorage()
    const store = new WorkflowStore(storage)
    await storage.set("v1/runs/prj_1/bad", { nope: true })
    await expect(store.listRuns("prj_1")).rejects.toMatchObject({ name: "StateCorruptionError" })
  })

  it("stores harness identity separately from the run record", async () => {
    const store = new WorkflowStore(new MemoryStorage())
    const run = await store.createRun(runRecord())
    expect(await store.getRunHarness("prj_1", run.runID)).toBeUndefined()
    await store.putRunHarness("prj_1", run.runID, { id: "opencode", version: "2.2.5" })
    expect(await store.getRunHarness("prj_1", run.runID)).toEqual({ id: "opencode", version: "2.2.5" })
    await store.removeRunHarness("prj_1", run.runID)
    expect(await store.getRunHarness("prj_1", run.runID)).toBeUndefined()
    expect(await store.getRun("prj_1", run.runID)).toBeDefined()
  })
})
