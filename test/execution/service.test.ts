import { afterEach, describe, expect, it, vi } from "vitest"
import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import { WorkflowService, IdempotencyConflictError, InvalidWorkflowError } from "../../src/service.js"
import { WorkflowRunner } from "../../src/execution/runner.js"
import { RunLockManager } from "../../src/state/concurrency.js"
import { WorkflowStore, type JsonValue } from "../../src/state/store.js"
import { createInvocationRegistry, ReportIntake } from "../../src/execution/report-intake.js"
import { FakeHarness, type Behavior, type PromptLog } from "../fixtures/fake-harness.js"
import { MemoryStorage, makeRunRecord, source, waitForRun } from "../fixtures/memory.js"
import { WorkflowRepository } from "../../src/workflow/loader.js"
import { NotResumableError } from "../../src/execution/runner.js"
import { HARD_LIMITS } from "../../src/workflow/schema.js"
import { StorageValueTooLargeError } from "../../src/storage/filesystem.js"
import { sha256 } from "../../src/util/hash.js"

const dirs: string[] = []
const runners: WorkflowRunner[] = []
async function tempProject(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "awf-service-"))
  dirs.push(dir)
  return dir
}
afterEach(async () => {
  await Promise.all(runners.splice(0).map((runner) => runner.shutdown()))
  await Promise.all(dirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })))
})

class FailingIdemStorage extends MemoryStorage {
  override async set(key: string, value: JsonValue) {
    if (key.startsWith("v1/idem/")) throw new Error("idempotency write failed")
    return super.set(key, value)
  }
}

class LimitedStorage extends MemoryStorage {
  constructor(private readonly limitBytes: number) {
    super()
  }

  override async set(key: string, value: JsonValue) {
    if (Buffer.byteLength(JSON.stringify(value), "utf8") > this.limitBytes) {
      throw new StorageValueTooLargeError(key, this.limitBytes)
    }
    return super.set(key, value)
  }
}

async function setup(
  scenario?: (input: PromptLog, count: number) => Behavior,
  storage: MemoryStorage = new MemoryStorage(),
) {
  const directory = await tempProject()
  const project = { id: "prj_1", canonical: directory, directory }
  const store = new WorkflowStore(storage)
  const invocations = createInvocationRegistry()
  const intake = new ReportIntake(store, invocations)
  const native = new FakeHarness(intake, scenario ?? ((input) => ({
    report:
      input.agent === "developer"
        ? { outcome: "done", summary: "implemented", feedback: "", evidence: [] }
        : { outcome: "approved", summary: "approved", feedback: "", evidence: [] },
  })))
  const repo = new WorkflowRepository(directory)
  const newService = () => {
    const runner = new WorkflowRunner({
      store, harness: native, locks: new RunLockManager(), invocations,
      emit: async () => undefined,
      now: () => 2_000,
      options: { pollIntervalMs: 5, recoveryGraceMs: 50 },
    })
    runners.push(runner)
    const service = new WorkflowService({
      project, store, runner, harness: native, repo, instanceID: "inst_test",
      now: () => 2_000,
    })
    return { runner, service }
  }
  return { directory, project, store, storage, native, newService, ...newService() }
}

describe("WorkflowService", () => {
  it("exposes stable review artifacts and exact gate IDs for parallel nested workflows", async () => {
    const { service, store, project } = await setup()
    const child = `version: 1
name: approval
entry: approve
limits: { max_steps: 2, timeout_seconds: 60 }
nodes:
  approve:
    human: true
    review: content
    routes: { approved: complete, changes_requested: fail }
`
    const parent = `version: 1
name: parent
entry: dispatch
limits: { max_steps: 8, timeout_seconds: 60 }
nodes:
  dispatch: { fork: [first, second], join: merge }
  first: { workflow: approval, routes: { complete: merge, fail: merge } }
  second: { workflow: approval, routes: { complete: merge, fail: merge } }
  merge: { agent: developer, next: complete }
`
    await service.saveWorkflow("approval", child, null)
    await service.saveWorkflow("parent", parent, null)
    const started = await service.startRun("parent", "two independent reviews", "parallel-reviews")
    await waitForRun(store, project.id, started.runID, (run) => run.status === "blocked" && run.stepCount === 0)

    const waiting = await service.getRun(started.runID)
    expect(waiting.blockers).toHaveLength(2)
    const blockers = waiting.blockers ?? []
    const reviews = blockers.map((blocker) => blocker.review)
    expect(reviews).toHaveLength(2)
    expect(reviews.every((review) => review?.type === "content" && review.content === undefined)).toBe(true)
    const gateIDs = reviews.map((review) => review!.gateID)
    expect(new Set(gateIDs).size).toBe(2)
    expect(((await service.getRun(started.runID)).blockers ?? []).map((blocker) => blocker.review?.gateID)).toEqual(gateIDs)

    await expect(service.respondRun(started.runID, "ambiguous-node", waiting.run.revision, {
      nodeID: "approve",
      outcome: "approved",
    })).rejects.toBeInstanceOf(NotResumableError)

    await service.respondRun(started.runID, "respond-second", waiting.run.revision, {
      gateID: gateIDs[1],
      nodeID: "approve",
      outcome: "approved",
    })
    const oneWaiting = await service.getRun(started.runID)
    expect((oneWaiting.blockers ?? []).map((blocker) => blocker.review?.gateID)).toEqual([gateIDs[0]])

    await service.respondRun(started.runID, "respond-first", oneWaiting.run.revision, {
      gateID: gateIDs[0],
      nodeID: "approve",
      outcome: "approved",
    })
    const final = await waitForRun(store, project.id, started.runID, (run) => run.status === "completed")
    expect(final.status).toBe("completed")
  })

  it("publishes the immediately preceding agent summary and gives rework a new gate ID", async () => {
    const { service, store, project } = await setup(() => ({
      report: { outcome: "done", summary: "Proposed plan", feedback: "", evidence: [] },
    }))
    const workflow = `version: 1
name: plan-review
entry: plan
limits: { max_steps: 6, timeout_seconds: 60 }
nodes:
  plan: { agent: developer, routes: { done: review } }
  review:
    human: true
    review: content
    routes: { approved: complete, changes_requested: plan }
`
    await service.saveWorkflow("plan-review", workflow, null)
    const started = await service.startRun("plan-review", "prepare a plan", "content-review")
    await waitForRun(store, project.id, started.runID, (run) => run.status === "blocked" && run.stepCount === 1)
    const first = await service.getRun(started.runID)
    const firstReview = first.blockers?.[0]?.review
    expect(firstReview).toMatchObject({ type: "content", content: "Proposed plan" })

    await service.respondRun(started.runID, "request-plan-changes", first.run.revision, {
      gateID: firstReview!.gateID,
      nodeID: "review",
      outcome: "changes_requested",
      feedback: "Include rollback steps",
    })
    await waitForRun(store, project.id, started.runID, (run) => run.status === "blocked" && run.stepCount === 3)
    const second = await service.getRun(started.runID)
    expect(second.blockers?.[0]?.review).toMatchObject({ type: "content", content: "Proposed plan" })
    expect(second.blockers?.[0]?.review?.gateID).not.toBe(firstReview?.gateID)
  })

  it("omits content after a human gate or a multi-source join", async () => {
    const { service, store, project } = await setup()
    const humanChain = `version: 1
name: human-chain
entry: first
limits: { max_steps: 4, timeout_seconds: 60 }
nodes:
  first: { human: true, routes: { approved: second } }
  second:
    human: true
    review: content
    routes: { approved: complete }
`
    const joined = `version: 1
name: joined-review
entry: plan
limits: { max_steps: 4, timeout_seconds: 60 }
nodes:
  plan: { agent: developer, next: review }
  review:
    human: true
    review: content
    routes: { approved: complete }
`
    await service.saveWorkflow("human-chain", humanChain, null)
    await service.saveWorkflow("joined-review", joined, null)

    const humanRun = await service.startRun("human-chain", "approve two decisions", "human-chain-review")
    await waitForRun(store, project.id, humanRun.runID, (run) => run.status === "blocked" && run.stepCount === 0)
    const first = await service.getRun(humanRun.runID)
    await service.respondRun(humanRun.runID, "approve-first-human", first.run.revision, {
      nodeID: "first",
      outcome: "approved",
    })
    await waitForRun(store, project.id, humanRun.runID, (run) => run.status === "blocked" && run.stepCount === 1)
    const second = await service.getRun(humanRun.runID)
    expect(second.blockers?.[0]?.review).toMatchObject({ type: "content" })
    expect(second.blockers?.[0]?.review?.content).toBeUndefined()

    const joinRun = await service.startRun("joined-review", "review both sources", "joined-review")
    await waitForRun(store, project.id, joinRun.runID, (run) => run.status === "blocked" && run.stepCount === 1)
    const checkpoint = await store.getRun(project.id, joinRun.runID)
    await store.mutateRun(project.id, joinRun.runID, checkpoint!.revision, (draft) => {
      const branch = draft.execution!.branches.find((item) => item.nodeID === "review")!
      branch.joined = true
      branch.previous = ["left_step", "right_step"]
    })
    const joinedDetail = await service.getRun(joinRun.runID)
    expect(joinedDetail.blockers?.[0]?.review).toMatchObject({ type: "content" })
    expect(joinedDetail.blockers?.[0]?.review?.content).toBeUndefined()
  })

  it("validates, saves, lists, starts, inspects, and deletes a workflow", async () => {
    const { service, store, project } = await setup()
    const saved = await service.saveWorkflow("sample", source, null)
    expect(saved.hash).toHaveLength(64)

    const list = await service.listWorkflows()
    expect(list.workflows).toHaveLength(1)
    expect(list.workflows[0]?.valid).toBe(true)

    const view = await service.getWorkflow("sample")
    expect(view.valid).toBe(true)
    expect(view.mermaid).toContain("flowchart TD")
    expect(view.agents?.every((agent) => agent.resolved)).toBe(true)

    const validation = await service.validateWorkflowSource(source, "sample")
    expect(validation.valid).toBe(true)

    const summary = await service.startRun("sample", "implement it", "request-1")
    const final = await waitForRun(store, project.id, summary.runID, (run) => run.status === "completed")
    expect(final.status).toBe("completed")
    expect(final.steps.map((step) => step.nodeID)).toEqual(["developer", "reviewer"])

    const detail = await service.getRun(summary.runID)
    expect(detail.mermaid).toContain("flowchart TD")
    expect(detail.currentStep).toBeNull()
    expect(detail.pendingPermissions).toEqual([])
    expect(detail.resumable).toBe(false)

    const runGraph = await service.getRunGraph(summary.runID)
    expect(runGraph.nodes.map((node) => node.state)).toEqual(["completed", "completed"])
    expect(runGraph.activeNode).toBeNull()
    expect(runGraph.mermaid).toContain("flowchart TD")
    expect(runGraph.mermaidNodes).toHaveLength(2)

    const step = await service.getRunStep(summary.runID, final.steps[0]!.stepID)
    expect(step.result?.outcome).toBe("done")

    const runs = await service.listRuns()
    expect(runs.map((run) => run.runID)).toEqual([summary.runID])
    expect(runs[0]?.runSessionID).toBe(final.runSessionID)

    const duplicate = await service.startRun("sample", "implement it", "request-1")
    expect(duplicate.runID).toBe(summary.runID)
    await expect(service.startRun("sample", "a different objective", "request-1")).rejects.toBeInstanceOf(
      IdempotencyConflictError,
    )

    await service.deleteWorkflow("sample", saved.hash)
    expect((await service.listWorkflows()).workflows).toEqual([])
  })

  it("scopes opaque context identities to idempotency and retires reuse explicitly", async () => {
    const { service, store, native } = await setup(() => ({
      report: { outcome: "done", summary: "implemented", feedback: "", evidence: [] },
    }))
    await service.saveWorkflow("single", `version: 1
name: single
entry: developer
limits: { max_steps: 2, timeout_seconds: 60 }
nodes:
  developer: { agent: developer, next: complete }
`, null)
    const first = await service.startRun("single", "implement it", "ctx-request", { contextID: "task-alpha" })
    const done = await waitForRun(store, "prj_1", first.runID, (run) => run.status === "completed")
    expect(await store.getRunContext("prj_1", first.runID)).toEqual({ schemaVersion: 1, contextID: "task-alpha" })
    expect(native.prompts[0]!.text).not.toContain("task-alpha")
    await expect(service.startRun("single", "implement it", "ctx-request", { contextID: "task-beta" }))
      .rejects.toBeInstanceOf(IdempotencyConflictError)
    const duplicate = await service.startRun("single", "implement it", "ctx-request", { contextID: "task-alpha" })
    expect(duplicate.runID).toBe(first.runID)
    await expect(service.retireContext("")).rejects.toThrow(/contextID/)
    await expect(service.retireContext("task-alpha")).resolves.toEqual({ retired: true })
    await expect(service.retireContext("task-alpha")).resolves.toEqual({ retired: true })
    const second = await service.startRun("single", "next task", "ctx-request-2", { contextID: "task-alpha" })
    const secondDone = await waitForRun(store, "prj_1", second.runID, (run) => run.status === "completed")
    expect(secondDone.steps[0]!.sessionID).not.toBe(done.steps[0]!.sessionID)
  })

  it("preserves complete objectives through admission, persistence, and harness dispatch", async () => {
    const { service, store, project, native } = await setup()
    await service.saveWorkflow("sample", source, null)
    const objectives = [
      "x".repeat(18_937),
      "x".repeat(17_735),
      "x".repeat(24 * 1024 + 1),
      "x".repeat(128 * 1024 + 1),
      `${"任务🙂é".repeat(10_000)}tail`,
    ]
    for (const [index, objective] of objectives.entries()) {
      const requestID = `long-objective-${index}`
      const started = await service.startRun("sample", objective, requestID)
      const final = await waitForRun(store, project.id, started.runID, (run) => run.status === "completed")
      expect(final.objective).toBe(objective)
      expect((await service.getRun(started.runID)).run.objective).toBe(objective)
      expect(await service.findRun(requestID)).toMatchObject({ runID: started.runID, objective })
      expect((await service.listRuns()).find((run) => run.runID === started.runID)?.objective).toBe(objective)
      const prompt = native.prompts.filter((item) => item.sessionID !== undefined && item.text.includes("# Workflow node")).at(-1)?.text
      expect(prompt).toContain(objective)
      expect(prompt).not.toContain("[truncated]")
    }
  }, 15_000)

  it("rejects an infrastructure storage limit before admission without leaving artifacts", async () => {
    const { service, store, project, storage, native } = await setup(undefined, new LimitedStorage(4_096))
    await service.saveWorkflow("sample", source, null)
    await expect(service.startRun("sample", "x".repeat(18_937), "too-large")).rejects.toBeInstanceOf(
      StorageValueTooLargeError,
    )
    expect(await service.findRun("too-large")).toBeUndefined()
    expect(await store.listRuns(project.id)).toEqual([])
    const artifacts = [...storage.data.keys()].filter((key) =>
      key.startsWith("v1/runs/") || key.startsWith("v1/run-sources/") ||
      key.startsWith("v1/run-harness/") || key.startsWith("v1/idem/"))
    expect(artifacts).toEqual([])
    expect(native.prompts).toHaveLength(0)

    const retried = await service.startRun("sample", "fits after rejection", "too-large")
    const completed = await waitForRun(store, project.id, retried.runID, (run) => run.status === "completed")
    expect(completed.objective).toBe("fits after rejection")
  })

  it("rejects invalid workflows before saving", async () => {
    const { service } = await setup()
    const invalid = source.replace("agent: developer", "agent: does_not_exist")
    await expect(service.saveWorkflow("sample", invalid, null)).rejects.toBeInstanceOf(InvalidWorkflowError)
    expect((await service.listWorkflows()).workflows).toEqual([])
  })

  it("preserves workflow read error codes in service summaries", async () => {
    const { directory, service } = await setup()
    const root = path.join(directory, ".flowgraph")
    await fs.mkdir(root, { recursive: true })
    await fs.writeFile(path.join(root, "broken.yaml"), "version: [\n")
    await fs.writeFile(path.join(root, "large.yaml"), "x".repeat(HARD_LIMITS.maxWorkflowBytes + 1))

    const workflows = (await service.listWorkflows()).workflows
    expect(workflows.find((workflow) => workflow.id === "broken")?.errors[0]?.code).toBe("yaml_parse")
    expect(workflows.find((workflow) => workflow.id === "large")?.errors[0]?.code).toBe("oversized_document")
  })

  it("routes a human decision through the service", async () => {
    const { service, store, project } = await setup()
    const workflow = `version: 1
name: approval
entry: signoff
limits: { max_steps: 4 }
nodes:
  signoff: { human: true, routes: { approved: ship } }
  ship: { agent: reviewer, next: complete }
`
    await service.saveWorkflow("approval", workflow, null)
    const started = await service.startRun("approval", "approve it", "request-human")
    const waiting = await waitForRun(store, project.id, started.runID, (run) => run.status === "blocked")
    expect(waiting.blocker).toMatchObject({ type: "human_input", nodeID: "signoff", outcomes: ["approved"] })
    expect((await service.getRun(started.runID)).resumable).toBe(false)
    expect((await service.getRunGraph(started.runID)).controls.canRespond).toBe(true)

    await service.respondRun(started.runID, "decision-1", waiting.revision, {
      outcome: "approved",
      feedback: "ship it",
    })
    const final = await waitForRun(store, project.id, started.runID, (run) => run.status === "completed")
    expect(final.steps.map((step) => step.nodeID)).toEqual(["signoff", "ship"])
  })

  it("pauses a run whose previous process left an active step", async () => {
    const { service, store, project, runner, newService } = await setup(() => ({
      delayMs: 60_000,
      report: { outcome: "done", summary: "still running", feedback: "", evidence: [] },
    }))
    await service.saveWorkflow("sample", source, null)
    const started = await service.startRun("sample", "pause after restart", "pause-restart")
    const active = await waitForRun(store, project.id, started.runID, (run) => run.activeStep?.phase === "prompted")
    await runner.shutdown()

    const { service: next } = newService()
    const current = await store.getRun(project.id, started.runID)
    await next.pauseRun(started.runID, "pause-after-restart", current!.revision)
    const paused = await waitForRun(store, project.id, started.runID, (run) => run.status === "paused")
    expect(paused.pause?.reason).toBe("user")
  })

  it("finds a durably admitted run by request id after a restart", async () => {
    const { service, store, project, newService } = await setup(() => ({
      delayMs: 60_000,
      report: { outcome: "done", summary: "still running", feedback: "", evidence: [] },
    }))
    await service.saveWorkflow("sample", source, null)
    const started = await service.startRun("sample", "durable admission", "restart-request")
    const active = await waitForRun(store, project.id, started.runID, (run) => run.activeStep !== null)
    expect(active.activeStep?.phase).toBe("prompted")

    const { service: restarted } = newService()
    expect(await restarted.findRun("restart-request")).toMatchObject({
      runID: started.runID,
      workflowID: "sample",
      requestID: "restart-request",
      status: active.status,
      project,
    })
    expect(await restarted.findRun("never-admitted")).toBeUndefined()
  })

  it("finds a run whose idempotency index was lost and does not duplicate it", async () => {
    const { service, store, storage, project, newService } = await setup(() => ({
      delayMs: 60_000,
      report: { outcome: "done", summary: "still running", feedback: "", evidence: [] },
    }))
    await service.saveWorkflow("sample", source, null)
    const started = await service.startRun("sample", "lost index", "lost-index-request")
    await waitForRun(store, project.id, started.runID, (run) => run.activeStep !== null)
    // Simulate a crash between the durable run record and the idempotency write.
    for (const key of [...storage.data.keys()]) {
      if (key.startsWith(`v1/idem/${project.id}/`)) storage.data.delete(key)
    }

    const { service: restarted } = newService()
    expect((await restarted.findRun("lost-index-request"))?.runID).toBe(started.runID)
    const retried = await restarted.startRun("sample", "lost index", "lost-index-request")
    expect(retried.runID).toBe(started.runID)
    expect((await store.listRuns(project.id)).filter((run) => run.requestID === "lost-index-request")).toHaveLength(1)
  })

  it("finds an old request beyond the newest page and rejects out-of-scope records", async () => {
    const { service, store, project } = await setup()
    const target = makeRunRecord({ project, runID: "run_0000000000_target", requestID: "old-request", createdAt: 1 })
    await store.createRun(target)
    for (let index = 0; index < 205; index += 1) {
      await store.createRun(makeRunRecord({
        project,
        runID: `run_${String(index + 1).padStart(6, "0")}_abcdef`,
        requestID: `new-request-${index}`,
        createdAt: 10_000 + index,
      }))
    }
    expect((await service.findRun("old-request"))?.runID).toBe(target.runID)

    // A sibling worktree sharing this project key is inconsistent evidence for
    // this canonical project: never found and never a positive non-admission.
    const sibling = { ...project, canonical: "/tmp/sibling", directory: "/tmp/sibling" }
    await store.createRun(makeRunRecord({ project: sibling, runID: "run_0000000300_sibling", requestID: "sibling-request" }))
    await expect(service.findRun("sibling-request")).rejects.toMatchObject({ name: "StateCorruptionError" })
    const indexed = await store.createRun(makeRunRecord({ project: sibling, runID: "run_0000000301_sibling", requestID: "sibling-indexed" }))
    await store.setIdempotency(project.id, sha256("sibling-indexed"), indexed.runID)
    await expect(service.findRun("sibling-indexed")).rejects.toMatchObject({ name: "StateCorruptionError" })
  })

  it("fails closed instead of proving non-admission when the inventory is unreadable", async () => {
    const { service, storage, project } = await setup()
    storage.data.set(`v1/runs/${project.id}/corrupt`, { nope: true })
    await expect(service.findRun("unreadable-request")).rejects.toMatchObject({ name: "StateCorruptionError" })
  })

  it("fails closed when the idempotency index points at a missing run", async () => {
    const { service, storage, project } = await setup()
    storage.data.set(`v1/idem/${project.id}/${sha256("dangling-request")}`, "run_missing")
    await expect(service.findRun("dangling-request")).rejects.toMatchObject({ name: "StateCorruptionError" })
  })

  it("admits a sequential run with its canonical execution frontier", async () => {
    const { service, store, project } = await setup()
    await service.saveWorkflow("sample", source, null)
    const started = await service.startRun("sample", "frontier at admission", "frontier-request")
    const admitted = await store.getRun(project.id, started.runID)
    expect(admitted?.execution?.branches).toMatchObject([{ id: "root", nodeID: "developer" }])
    expect(admitted?.nextNode).toBe("developer")
    expect(admitted?.currentNode).toBe("developer")
    expect(admitted?.activeStep).toBeNull()
  })

  it("keeps the durable run and harness identity when the idempotency write fails", async () => {
    const { service, store, project } = await setup(undefined, new FailingIdemStorage())
    await service.saveWorkflow("sample", source, null)
    await expect(service.startRun("sample", "idem failure", "idem-failure")).rejects.toThrow("idempotency write failed")
    const run = (await store.listRuns(project.id)).find((item) => item.requestID === "idem-failure")
    expect(run).toBeDefined()
    expect(await store.getRunHarness(project.id, run!.runID)).toEqual({ id: "fake" })
    expect((await service.findRun("idem-failure"))?.runID).toBe(run!.runID)
  })

  it("exposes foreign ownership and keeps foreign runs read-only", async () => {
    const { service, store, project, native } = await setup()
    const owned = await store.createRun(makeRunRecord({ project, runID: "run_0000000009_ownedd" }))
    const permission = { requestID: "perm_stored", action: "shell", resources: ["git status"] }
    const foreign = await store.createRun(makeRunRecord({
      project,
      runID: "run_0000000010_foreign",
      requestID: "foreign-request",
      createdAt: 3_000,
      pendingPermissions: [permission],
    }))
    await store.putRunHarness(project.id, foreign.runID, { id: "other-harness", version: "1.0.0" })
    const inspect = vi.spyOn(native, "inspect")
    const pendingPermissions = vi.spyOn(native, "pendingPermissions")
    const createSession = vi.spyOn(native, "createSession")

    const summaries = await service.listRuns()
    expect(summaries.find((run) => run.runID === foreign.runID)?.harness)
      .toEqual({ id: "other-harness", version: "1.0.0" })
    expect(summaries.find((run) => run.runID === foreign.runID)?.readOnly).toBe(true)
    expect(summaries.find((run) => run.runID === owned.runID)?.harness).toBeUndefined()
    expect(summaries.find((run) => run.runID === owned.runID)?.readOnly).toBeUndefined()
    expect(await service.findRun("foreign-request")).toMatchObject({
      runID: foreign.runID,
      harness: { id: "other-harness", version: "1.0.0" },
      readOnly: true,
    })

    const detail = await service.getRun(foreign.runID)
    expect(detail.harness).toEqual({ id: "other-harness", version: "1.0.0" })
    expect(detail.readOnly).toBe(true)
    expect(detail.resumable).toBe(false)
    expect(detail.pendingPermissions).toEqual([permission])

    const graph = await service.getRunGraph(foreign.runID)
    expect(graph.harness).toEqual({ id: "other-harness", version: "1.0.0" })
    expect(graph.readOnly).toBe(true)
    expect(graph.controls).toEqual({
      canPause: false,
      canResume: false,
      canRespond: false,
      canCancel: false,
      resumeRequiresConfirmation: false,
    })
    expect((await service.getRunGraph(owned.runID)).harness).toBeUndefined()
    expect((await service.getRunGraph(owned.runID)).readOnly).toBeUndefined()
    expect((await service.getRun(owned.runID)).harness).toBeUndefined()
    expect((await service.getRun(owned.runID)).readOnly).toBeUndefined()

    await expect(service.pauseRun(foreign.runID, "pause", foreign.revision)).rejects.toBeInstanceOf(NotResumableError)
    await expect(service.resumeRun(foreign.runID, "resume", foreign.revision)).rejects.toBeInstanceOf(NotResumableError)
    await expect(service.cancelRun(foreign.runID, "cancel", foreign.revision)).rejects.toBeInstanceOf(NotResumableError)
    await expect(service.respondRun(foreign.runID, "respond", foreign.revision, { outcome: "done" }))
      .rejects.toBeInstanceOf(NotResumableError)
    await service.recover()

    expect(service.harnessCapabilities().id).toBe("fake")
    expect(inspect).not.toHaveBeenCalled()
    expect(pendingPermissions).not.toHaveBeenCalled()
    expect(createSession).not.toHaveBeenCalled()
  })
})

const parent = `version: 1
name: parent
entry: prep
limits: { max_steps: 5 }
nodes:
  prep: { agent: developer, next: check }
  check: { workflow: child, routes: { complete: accepted, fail: inspect } }
  accepted: { agent: reviewer, next: complete }
  inspect: { agent: reviewer, next: complete }
`
const child = `version: 1
name: child
entry: scan
limits: { max_steps: 1 }
nodes:
  scan: { agent: developer, next: decide }
  decide: { agent: reviewer, routes: { approved: complete, blocked: fail } }
`

describe("workflow composition and concurrent starts", () => {
  it("preserves the complete parent objective through nested workflow prompts", async () => {
    const objective = `${"x".repeat(18_931)}任务`
    expect(Buffer.byteLength(objective, "utf8")).toBe(18_937)
    const { service, store, project, native } = await setup((input) => ({
      report: {
        outcome: input.nodeID === "decide" ? "approved" : "done",
        summary: input.nodeID, feedback: "", evidence: [],
      },
    }))
    await service.saveWorkflow("child", child, null)
    await service.saveWorkflow("parent", parent, null)
    const started = await service.startRun("parent", objective, "nested-long-objective")
    const completed = await waitForRun(store, project.id, started.runID, (run) => run.status === "completed")
    expect(completed.objective).toBe(objective)
    expect(native.prompts.map((prompt) => prompt.nodeID)).toEqual(["prep", "scan", "decide", "accepted"])
    for (const prompt of native.prompts) {
      expect(prompt.text).toContain(objective)
      expect(prompt.text).not.toContain("[truncated]")
    }
  })

  it("routes both child exits within the parent and snapshots child definitions at admission", async () => {
    const { service, store, project, native } = await setup((input, count) => ({
      pendingPermission: input.nodeID === "prep" && count === 1,
      report: {
        outcome: input.nodeID === "decide" ? (input.text.includes("inspect this") ? "blocked" : "approved") : "done",
        summary: input.nodeID, feedback: "", evidence: [],
      },
    }))
    const saved = await service.saveWorkflow("child", child, null)
    await service.saveWorkflow("parent", parent, null)

    const started = await service.startRun("parent", "approve this", "a")
    const waiting = await waitForRun(store, project.id, started.runID, (run) => run.status === "blocked")
    const modified = await service.saveWorkflow("child", child.replaceAll("scan", "rescan"), saved.hash)
    native.release(waiting.activeStep!.sessionID)

    const complete = await waitForRun(store, project.id, started.runID, (run) => run.status === "completed")
    expect(complete.workflowDependencies?.child?.hash).toBe(saved.hash)
    expect(complete.steps.map((step) => step.nodeID)).toEqual(["prep", "scan", "decide", "accepted"])
    expect(complete.stepCount).toBe(4)
    expect(native.prompts.find((prompt) => prompt.nodeID === "scan")!.text).toContain("<summary>prep</summary>")
    expect(native.prompts.find((prompt) => prompt.nodeID === "accepted")!.text).toContain("<summary>decide</summary>")
    expect(native.prompts.find((prompt) => prompt.nodeID === "accepted")!.text).not.toContain("<summary>scan</summary>")
    const graph = await service.getRunGraph(started.runID)
    const call = graph.nodes.find((node) => node.nodeID === "check")
    expect(call?.childSteps?.map((step) => [step.workflowID, step.callPath, step.nodeID])).toEqual([
      ["child", ["check"], "scan"], ["child", ["check"], "decide"],
    ])

    const second = await service.startRun("parent", "inspect this", "b")
    const pausedChild = await waitForRun(store, project.id, second.runID, (run) => run.status === "completed")
    expect(pausedChild.workflowDependencies?.child?.hash).toBe(modified.hash)
    expect(pausedChild.steps.map((step) => step.nodeID)).toEqual(["prep", "rescan", "decide", "inspect"])
    expect(pausedChild.failure).toBeNull()
  })

  it("lets the caller route an explicit child failure to the parent terminal", async () => {
    const { service, store, project } = await setup((input) => ({
      report: {
        outcome: input.nodeID === "decide" ? "blocked" : "done",
        summary: input.nodeID === "decide" ? "Required information is missing" : input.nodeID,
        feedback: "",
        evidence: [],
      },
    }))
    await service.saveWorkflow("child", `version: 1
name: child
entry: decide
limits: { max_steps: 1 }
nodes:
  decide: { agent: reviewer, routes: { approved: complete, blocked: fail } }
`, null)
    await service.saveWorkflow("parent", `version: 1
name: parent
entry: check
limits: { max_steps: 3 }
nodes:
  check: { workflow: child, routes: { complete: done, fail: fail } }
  done: { agent: reviewer, next: complete }
`, null)

    const started = await service.startRun("parent", "verify failure propagation", "child-fail")
    const failed = await waitForRun(store, project.id, started.runID, (run) => run.status === "failed")
    expect(failed.failure).toMatchObject({
      code: "workflow_failed",
      message: "Required information is missing",
      nodeID: "decide",
    })
    expect(failed.failure?.stepID).toBe(failed.steps.at(-1)?.stepID)
    expect(failed.steps.at(-1)?.status).toBe("completed")
    expect(failed.cancel).toBeNull()
    expect((await service.getRunStep(started.runID, failed.failure!.stepID!)).result).toMatchObject({
      outcome: "blocked",
      summary: "Required information is missing",
    })
  })

  it("checks missing children and recursion against the proposed source", async () => {
    const { service } = await setup()
    const missing = await service.validateWorkflowSource(parent, "parent")
    expect(missing.errors).toEqual(expect.arrayContaining([expect.objectContaining({ code: "invalid_workflow_reference" })]))
    await service.saveWorkflow("child", child, null)
    await service.saveWorkflow("parent", parent, null)
    const recursive = child.replace("scan: { agent: developer, next: decide }", "scan: { workflow: parent, routes: { complete: decide, fail: decide } }")
    const validation = await service.validateWorkflowSource(recursive, "child")
    expect(validation.valid).toBe(false)
    expect(validation.errors).toEqual(expect.arrayContaining([expect.objectContaining({ code: "recursive_workflow" })]))
  })

  it("admits distinct same-checkout runs, deduplicates requests, and routes controls to the owning runner", async () => {
    const { service, store, native, project, newService } = await setup(({ nodeID }) => ({
      pendingPermission: nodeID === "developer",
      report: { outcome: nodeID === "developer" ? "done" : "approved", summary: nodeID, feedback: "", evidence: [] },
    }))
    const { service: other } = newService()
    await service.saveWorkflow("sample", source, null)
    const [first, duplicate, second] = await Promise.all([
      service.startRun("sample", "first", "same-key"),
      other.startRun("sample", "first", "same-key"),
      other.startRun("sample", "second", "second-key"),
    ])
    expect(duplicate.runID).toBe(first.runID)
    expect(second.runID).not.toBe(first.runID)
    await expect(other.startRun("sample", "conflict", "same-key")).rejects.toBeInstanceOf(IdempotencyConflictError)

    const [left, right] = await Promise.all([first, second].map(({ runID }) =>
      waitForRun(store, project.id, runID, (run) => run.status === "blocked"),
    ))
    expect((await service.listRuns()).length).toBe(2)
    expect(native.prompts).toHaveLength(2)
    await other.cancelRun(left!.runID, "cancel", left!.revision)
    expect((await native.getSession(left!.activeStep!.sessionID)).outcome).toBe("interrupted")
    expect((await service.getRun(right!.runID)).pendingPermissions).toHaveLength(1)

    native.release(right!.activeStep!.sessionID)
    await waitForRun(store, project.id, right!.runID, (run) => run.status === "completed")
    expect((await service.getRun(left!.runID)).run.status).toBe("cancelled")
  })

  it("persists the complete objective across a service restart", async () => {
    const objective = `${"x".repeat(18_931)}任务`
    expect(Buffer.byteLength(objective, "utf8")).toBe(18_937)
    const workflow = `version: 1
name: restart-large
entry: approve
limits: { max_steps: 4, timeout_seconds: 60 }
nodes:
  approve: { human: true, routes: { approved: developer } }
  developer: { agent: developer, next: complete }
`
    const { service, store, project, native, runner, newService } = await setup()
    await service.saveWorkflow("restart-large", workflow, null)
    const started = await service.startRun("restart-large", objective, "restart-large-objective")
    const waiting = await waitForRun(store, project.id, started.runID, (run) => run.status === "blocked")
    await runner.shutdown()

    const { service: restarted } = newService()
    expect((await restarted.findRun("restart-large-objective"))?.objective).toBe(objective)
    const detail = await restarted.getRun(started.runID)
    expect(detail.run.objective).toBe(objective)
    await restarted.respondRun(started.runID, "approve-restart-large", waiting.revision, {
      nodeID: "approve",
      outcome: "approved",
    })
    const completed = await waitForRun(store, project.id, started.runID, (run) => run.status === "completed")
    expect(completed.objective).toBe(objective)
    expect(native.prompts).toHaveLength(1)
    expect(native.prompts[0]!.text).toContain(objective)
    expect(native.prompts[0]!.text).not.toContain("[truncated]")
  })

  it("recovers multiple same-checkout runs independently", async () => {
    const { service, store, native, project, runner, newService } = await setup(({ nodeID }) => ({
      pendingPermission: nodeID === "developer",
      report: { outcome: nodeID === "developer" ? "done" : "approved", summary: nodeID, feedback: "", evidence: [] },
    }))
    await service.saveWorkflow("sample", source, null)
    const starts = await Promise.all(["left", "right"].map((key) => service.startRun("sample", key, key)))
    const waiting = await Promise.all(starts.map(({ runID }) => waitForRun(store, project.id, runID, (run) => run.status === "blocked")))
    await runner.shutdown()
    for (const run of waiting) native.release(run.activeStep!.sessionID)
    await newService().service.recover()
    const recovered = await Promise.all(starts.map(({ runID }) => waitForRun(store, project.id, runID, (run) => run.status === "completed")))
    expect(recovered.map((run) => run.recovery.attempts)).toEqual([0, 0])
    expect(native.prompts.map((prompt) => prompt.nodeID).sort()).toEqual(["developer", "developer", "reviewer", "reviewer"])
  })
})
