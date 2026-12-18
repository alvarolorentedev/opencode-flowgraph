import { mkdir, rm, utimes } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { WorkflowStore } from "../../src/state/store.js"
import { RunLockManager } from "../../src/state/concurrency.js"
import { createInvocationRegistry, ReportIntake } from "../../src/execution/report-intake.js"
import {
  AmbiguousResumeError,
  NotResumableError,
  PermissionPendingError,
  WorkflowRunner,
  nodeSessionTitle,
  runScopeTitle,
  type RunUpdatedPayload,
} from "../../src/execution/runner.js"
import { FakeHarness, type Behavior, type FakeHarnessOptions } from "../fixtures/fake-harness.js"
import { MemoryStorage, makeRunRecord, source, waitForRun } from "../fixtures/memory.js"
import { parseWorkflowSource } from "../../src/workflow/loader.js"
import { RunRecordSchema, type RunRecord, type StepRecord, type TurnAccounting } from "../../src/state/types.js"
import { activeSteps } from "../../src/execution/checkpoint.js"
import { buildRunGraph } from "../../src/execution/run-graph.js"
import { zeroUsage } from "../../src/execution/results.js"
import { sha256 } from "../../src/util/hash.js"
import { executionElapsed, MAX_WALL_TIME_MS } from "../../src/execution/checkpoint.js"

function scopedAudit(audit: StepRecord["audit"], scope: string): StepRecord["audit"] {
  return {
    toolCalls: audit.toolCalls.map((call) => call.nativeID === undefined
      ? call
      : { ...call, nativeID: `${scope}/${call.nativeID}` }),
    mutatingToolCalls: audit.mutatingToolCalls,
  }
}

const runners: WorkflowRunner[] = []
afterEach(async () => {
  await Promise.all(runners.splice(0).map((runner) => runner.shutdown()))
})

function setup(
  scenario: (input: { nodeID: string; agent: string }, callIndex: number) => Behavior,
  options: FakeHarnessOptions = {},
  runnerOptions: { pollIntervalMs?: number; recoveryGraceMs?: number } = {},
) {
  const storage = new MemoryStorage()
  const store = new WorkflowStore(storage)
  const invocations = createInvocationRegistry()
  const intake = new ReportIntake(store, invocations)
  const native = new FakeHarness(intake, (log, index) => scenario(log, index), options)
  const locks = new RunLockManager()
  const events: RunUpdatedPayload[] = []
  let now = 2_000
  const newRunner = () => {
    const runner = new WorkflowRunner({
      store,
      harness: native,
      locks,
      invocations,
      emit: async (event) => {
        events.push(event)
      },
      now: () => now,
      options: { pollIntervalMs: 5, recoveryGraceMs: 50, ...runnerOptions },
    })
    runners.push(runner)
    return runner
  }
  const runner = newRunner()
  return { storage, store, native, intake, locks, invocations, runner, newRunner, events,
    advanceTime: (ms: number) => { now += ms } }
}

async function createRun(
  store: WorkflowStore,
  overrides: Partial<RunRecord> = {},
  workflowSource = source,
): Promise<RunRecord> {
  const workflow = parseWorkflowSource(workflowSource, { workflowID: "sample" }).workflow!
  const base = makeRunRecord({
    project: { id: "prj_1", canonical: `/tmp/awf-${Math.random().toString(36).slice(2)}`, directory: "/tmp/project" },
    workflowSnapshot: workflow,
    maxSteps: workflow.limits.max_steps,
    nextNode: workflow.entry,
    runSessionID: null,
    ...overrides,
  })
  return store.createRun(base)
}

describe("runScopeTitle", () => {
  it("derives a bounded readable title from the workflow objective without run IDs", () => {
    expect(runScopeTitle("development", "Implement\n  dark mode")).toBe("Development · Implement dark mode")
    expect(runScopeTitle("sample", "   ")).toBe("Sample")
    expect(runScopeTitle("sample", "")).toBe("Sample")
    expect(runScopeTitle("", "Fix login")).toBe("Fix login")
    const long = runScopeTitle("sample", "x".repeat(500))
    expect(long.startsWith("Sample · x")).toBe(true)
    expect(long.length).toBeLessThanOrEqual(100)
  })

  it("builds concise deterministic child titles", () => {
    expect(nodeSessionTitle("Analyst", 1)).toBe("Analyst · Step 1")
    expect(nodeSessionTitle("  Opus   Reviewer ", 12)).toBe("Opus Reviewer · Step 12")
    expect(nodeSessionTitle("", 2)).toBe("Node · Step 2")
  })
})

describe("WorkflowRunner", () => {
  it("names new scopes from the objective, uses readable child titles, and keeps run associations", async () => {
    const { store, native, runner } = setup((input, callIndex) => ({
      report: input.agent === "developer"
        ? { outcome: "done", summary: "implemented", feedback: "", evidence: [] }
        : {
            outcome: callIndex % 2 === 1 ? "changes_requested" : "approved",
            summary: "reviewed", feedback: "", evidence: [],
          },
    }))
    const createScope = vi.spyOn(native, "createRunScope")
    const createSession = vi.spyOn(native, "createSession")
    const first = await createRun(store, {
      runID: "run_0000000001_alpha",
      objective: "Implement\n  dark mode",
      runSessionID: null,
    })
    const second = await createRun(store, {
      runID: "run_0000000002_beta",
      objective: "Fix the login bug",
      runSessionID: null,
    })

    await runner.start("prj_1", first.runID)
    const firstFinal = await waitForRun(store, "prj_1", first.runID, (item) => item.status === "completed")
    await runner.start("prj_1", second.runID)
    const secondFinal = await waitForRun(store, "prj_1", second.runID, (item) => item.status === "completed")

    expect(createScope).toHaveBeenCalledTimes(2)
    expect(createScope.mock.calls.map(([input]) => input.title)).toEqual([
      "Sample · Implement dark mode",
      "Sample · Fix the login bug",
    ])
    for (const [input] of createScope.mock.calls) {
      expect(input.title).not.toMatch(/run_/u)
      expect(input.metadata).toMatchObject({ plugin: "flowgraph", kind: "workflow-run", workflowID: "sample" })
    }
    expect(native.sessions.get(firstFinal.runSessionID!)?.title).toBe("Sample · Implement dark mode")
    expect(native.sessions.get(secondFinal.runSessionID!)?.title).toBe("Sample · Fix the login bug")

    // Native session reuse keeps one implementer and one reviewer session per run
    // across loop revisits instead of creating a session for every step.
    expect(createSession).toHaveBeenCalledTimes(4)
    const expectedTitles = ["Developer · Step 1", "Reviewer · Step 2"]
    const inputs = createSession.mock.calls.map(([input]) => input)
    expect(inputs.map((input) => input.title)).toEqual([...expectedTitles, ...expectedTitles])
    for (const input of inputs) {
      expect(input.title).not.toContain(first.runID)
      expect(input.title).not.toContain(second.runID)
      expect(input.title).not.toContain(input.metadata.stepID)
      const expectedParent = input.metadata.runID === first.runID ? firstFinal.runSessionID : secondFinal.runSessionID
      expect(input.parent).toBe(expectedParent)
      expect(input.metadata).toMatchObject({
        plugin: "flowgraph", kind: "workflow-node", workflowID: "sample", nodeID: expect.any(String), stepID: expect.any(String),
      })
      expect([first.runID, second.runID]).toContain(input.metadata.runID)
    }
    for (const final of [firstFinal, secondFinal]) {
      const children = [...native.sessions.values()].filter((session) => session.parentID === final.runSessionID)
      expect(children).toHaveLength(2)
      expect(children.every((child) => typeof child.title === "string" && child.title.length > 0)).toBe(true)
      expect(final.steps).toHaveLength(4)
      expect(final.steps.every((step) => children.some((child) => child.id === step.sessionID))).toBe(true)
    }
  })

  it("runs the development loop and completes after an approval", async () => {
    const { store, native, runner } = setup((input, callIndex) => {
      if (input.agent === "developer") {
        return { report: { outcome: "done", summary: "implemented", feedback: "", evidence: [] } }
      }
      return {
        report: {
          outcome: callIndex === 1 ? "changes_requested" : "approved",
          summary: callIndex === 1 ? "needs a fix" : "looks good",
          feedback: callIndex === 1 ? "fix the bug" : "",
          evidence: [],
        },
      }
    })
    const run = await createRun(store)
    await runner.start("prj_1", run.runID)
    const final = await waitForRun(store, "prj_1", run.runID, (item) => item.status !== "running")
    expect(final.status).toBe("completed")
    expect(final.stepCount).toBe(4)
    expect(final.steps.map((step) => step.nodeID)).toEqual(["developer", "reviewer", "developer", "reviewer"])
    expect(native.prompts.map((prompt) => prompt.agent)).toEqual(["developer", "reviewer", "developer", "reviewer"])
    expect(new Set(native.prompts.map((prompt) => prompt.sessionID)).size).toBe(2)
    expect(native.prompts[0]?.sessionID).toBe(native.prompts[2]?.sessionID)
    expect(native.prompts[1]?.sessionID).toBe(native.prompts[3]?.sessionID)
    expect(native.prompts.map((prompt) => prompt.stepID).length).toBe(new Set(native.prompts.map((prompt) => prompt.stepID)).size)
    expect(native.prompts.map((prompt) => prompt.promptMessageID).length)
      .toBe(new Set(native.prompts.map((prompt) => prompt.promptMessageID)).size)
  })

  it("routes an unsuccessful structured outcome to fail without failing the step", async () => {
    const workflow = `version: 1
name: sample
entry: analyst
limits: { max_steps: 3, timeout_seconds: 60 }
nodes:
  analyst:
    agent: developer
    routes: { ready: complete, insufficient_data: fail }
`
    const { store, runner } = setup(() => ({
      report: {
        outcome: "insufficient_data",
        summary: "Required information is missing",
        feedback: "Ask for the missing acceptance criteria",
        evidence: [{ kind: "note", value: "no acceptance criteria" }],
      },
    }))
    const run = await createRun(store, {}, workflow)
    await runner.start("prj_1", run.runID)
    const final = await waitForRun(store, "prj_1", run.runID, (item) => item.status === "failed")
    expect(final.failure).toMatchObject({
      code: "workflow_failed",
      message: "Required information is missing",
      nodeID: "analyst",
    })
    expect(final.failure?.stepID).toBe(final.steps[0]?.stepID)
    expect(final.cancel).toBeNull()
    expect(final.completedAt).toBeTypeOf("number")
    expect(await store.getStep("prj_1", run.runID, final.failure!.stepID!)).toMatchObject({
      nodeID: "analyst",
      status: "completed",
      result: { outcome: "insufficient_data", feedback: "Ask for the missing acceptance criteria" },
    })
    await expect(runner.resume("prj_1", run.runID, final.revision, "resume-failed", true))
      .rejects.toBeInstanceOf(NotResumableError)
  })

  it("does not require business-specific outcome names to reach either terminal", async () => {
    const workflow = `version: 1
name: sample
entry: first
limits: { max_steps: 4, timeout_seconds: 60 }
nodes:
  first:
    agent: developer
    routes: { approved: second, rejected: fail }
  second:
    agent: reviewer
    next: complete
`
    const { store, runner, native } = setup((input) => ({
      report: input.agent === "developer"
        ? { outcome: "approved", summary: "accepted", feedback: "", evidence: [] }
        : { outcome: "valid", summary: "done", feedback: "", evidence: [] },
    }))
    const run = await createRun(store, {}, workflow)
    await runner.start("prj_1", run.runID)
    const final = await waitForRun(store, "prj_1", run.runID, (item) => item.status === "completed")
    expect(final.status).toBe("completed")
    expect(native.prompts.map((prompt) => prompt.nodeID)).toEqual(["first", "second"])
  })


  it("treats a historical terminal pause as an unsuccessful execution", async () => {
    const workflow = parseWorkflowSource(`version: 1
name: sample
entry: analyst
limits: { max_steps: 2, timeout_seconds: 60 }
nodes:
  analyst: { agent: developer, routes: { done: complete } }
`, { workflowID: "sample" }).workflow!
    const analyst = workflow.nodes.analyst
    if (!analyst || !("routes" in analyst)) throw new Error("expected analyst routes")
    ;(analyst.routes as Record<string, string>).done = "pause"
    const { store, runner } = setup(() => ({
      report: { outcome: "done", summary: "legacy result", feedback: "", evidence: [] },
    }))
    const run = await store.createRun(makeRunRecord({
      project: { id: "prj_1", canonical: "/tmp/legacy-pause", directory: "/tmp/project" },
      workflowSnapshot: workflow,
      maxSteps: 2,
      nextNode: "analyst",
      runSessionID: null,
    }))
    await runner.start("prj_1", run.runID)
    const final = await waitForRun(store, "prj_1", run.runID, (item) => item.status === "failed")
    expect(final.failure).toMatchObject({ code: "workflow_failed", nodeID: "analyst" })
    expect(final.steps[0]?.status).toBe("completed")
  })

  it("refuses a historical snapshot whose node ID is now reserved", async () => {
    const workflow = parseWorkflowSource(`version: 1
name: sample
entry: fail
limits: { max_steps: 2, timeout_seconds: 60 }
nodes:
  fail: { agent: developer, next: complete }
`, { workflowID: "sample" }).workflow!
    const { store, runner } = setup(() => ({
      report: { outcome: "done", summary: "should not run", feedback: "", evidence: [] },
    }))
    const run = await store.createRun(makeRunRecord({
      project: { id: "prj_1", canonical: "/tmp/reserved-node", directory: "/tmp/project" },
      workflowSnapshot: workflow,
      maxSteps: 2,
      nextNode: "fail",
      runSessionID: null,
    }))
    await runner.start("prj_1", run.runID)
    const final = await waitForRun(store, "prj_1", run.runID, (item) => item.status === "failed")
    expect(final.failure).toMatchObject({ code: "invalid_workflow_snapshot" })
    expect(final.steps).toEqual([])
  })

  it("stops when max_steps is exhausted", async () => {
    const workflow = `version: 1
name: sample
entry: developer
limits: { max_steps: 2, timeout_seconds: 60, max_repeat_transitions: 10 }
nodes:
  developer: { agent: developer, next: reviewer }
  reviewer:
    agent: reviewer
    routes: { changes_requested: developer, approved: complete, blocked: fail }
`
    const { store, runner } = setup((input) => {
      if (input.agent === "developer") return { report: { outcome: "done", summary: "work", feedback: "", evidence: [] } }
      return { report: { outcome: "changes_requested", summary: "again", feedback: "again", evidence: [] } }
    })
    const run = await createRun(store, {}, workflow)
    await runner.start("prj_1", run.runID)
    const final = await waitForRun(store, "prj_1", run.runID, (item) => item.status === "failed")
    expect(final.failure?.code).toBe("max_steps_exhausted")
  })

  it("stops a self-loop that makes no progress", async () => {
    const workflow = `version: 1
name: sample
entry: loop
limits: { max_steps: 20, timeout_seconds: 60, max_repeat_transitions: 1 }
nodes:
  loop:
    agent: developer
    routes: { again: loop, done: complete }
`
    const { store, runner } = setup(() => ({
      report: { outcome: "again", summary: "same", feedback: "", evidence: [] },
    }))
    const run = await createRun(store, {}, workflow)
    await runner.start("prj_1", run.runID)
    const final = await waitForRun(store, "prj_1", run.runID, (item) => item.status === "failed")
    expect(final.failure?.code).toBe("no_progress")
  })

  it("persists the human response that exceeds the repeated-transition limit", async () => {
    const workflow = `version: 1
name: sample
entry: loop
limits: { max_steps: 20, timeout_seconds: 60, max_repeat_transitions: 1 }
nodes:
  loop:
    human: true
    routes: { again: loop }
`
    const { store, runner } = setup(() => ({}))
    const run = await createRun(store, {}, workflow)
    await runner.start("prj_1", run.runID)
    const firstWait = await waitForRun(store, "prj_1", run.runID, (item) => item.status === "blocked")

    await runner.respond("prj_1", run.runID, firstWait.revision, "human-loop-1", { outcome: "again" })
    const secondWait = await waitForRun(store, "prj_1", run.runID, (item) =>
      item.status === "blocked" && item.stepCount === 1)
    const failed = await runner.respond("prj_1", run.runID, secondWait.revision, "human-loop-2", { outcome: "again" })

    expect(failed.status).toBe("failed")
    expect(failed.failure).toMatchObject({ code: "no_progress", nodeID: "loop" })
    expect(failed.stepCount).toBe(2)
    expect(failed.failure?.stepID).toBe(failed.steps.at(-1)?.stepID)
    expect(await store.getStep("prj_1", run.runID, failed.failure!.stepID!)).toMatchObject({
      nodeID: "loop",
      agentID: "human",
      status: "completed",
      result: { outcome: "again" },
    })
  })

  it("bounds correction turns when an agent does not report", async () => {
    const workflow = `version: 1
name: sample
entry: developer
limits: { max_steps: 2, timeout_seconds: 60, max_result_retries: 1 }
nodes:
  developer: { agent: developer, next: complete }
`
    const { store, native, runner } = setup(() => ({ outcome: "succeeded" }))
    const run = await createRun(store, {}, workflow)
    await runner.start("prj_1", run.runID)
    const final = await waitForRun(store, "prj_1", run.runID, (item) => item.status === "failed")
    expect(final.failure?.code).toBe("missing_structured_result")
    expect(native.prompts.length).toBe(2)
  })

  it("exposes native permission blockers and resumes after the decision", async () => {
    const { store, native, runner } = setup((input) => ({
      pendingPermission: input.agent === "developer",
      report:
        input.agent === "developer"
          ? { outcome: "done", summary: "implemented", feedback: "", evidence: [] }
          : { outcome: "approved", summary: "approved", feedback: "", evidence: [] },
    }))
    const run = await createRun(store)
    await runner.start("prj_1", run.runID)
    const blocked = await waitForRun(store, "prj_1", run.runID, (item) => item.status === "blocked")
    expect(blocked.blocker?.type).toBe("permission")
    const sessionID = blocked.activeStep!.sessionID
    await expect(runner.resume("prj_1", run.runID, blocked.revision, "resume-1", false)).rejects.toMatchObject({
      name: "PermissionPendingError",
    })
    native.release(sessionID)
    await runner.resume("prj_1", run.runID, blocked.revision, "resume-1", false)
    const final = await waitForRun(store, "prj_1", run.runID, (item) => item.status === "completed")
    expect(final.status).toBe("completed")
  })

  it("pauses safely between nodes and resumes", async () => {
    const { store, runner } = setup((input) => ({
      delayMs: input.agent === "developer" ? 50 : 0,
      report:
        input.agent === "developer"
          ? { outcome: "done", summary: "implemented", feedback: "", evidence: [] }
          : { outcome: "approved", summary: "approved", feedback: "", evidence: [] },
    }))
    const run = await createRun(store)
    await runner.start("prj_1", run.runID)
    const active = await waitForRun(store, "prj_1", run.runID, (item) => item.activeStep !== null)
    const pausing = await runner.pause("prj_1", run.runID, active.revision, "pause-1")
    expect(pausing.status).toBe("pausing")
    const paused = await waitForRun(store, "prj_1", run.runID, (item) => item.status === "paused")
    expect(paused.stepCount).toBe(1)
    expect(paused.nextNode).toBe("reviewer")
    await runner.resume("prj_1", run.runID, paused.revision, "resume-pause-1", false)
    const final = await waitForRun(store, "prj_1", run.runID, (item) => item.status === "completed")
    expect(final.status).toBe("completed")
  })

  it("does not charge a pause drain against the recovery budget", async () => {
    const { store, runner, newRunner } = setup(() => ({
      delayMs: 60_000,
      report: { outcome: "done", summary: "still running", feedback: "", evidence: [] },
    }))
    const run = await createRun(store)
    await runner.start("prj_1", run.runID)
    const active = await waitForRun(store, "prj_1", run.runID, (item) => item.activeStep !== null)
    await runner.shutdown()

    const next = newRunner()
    const current = await store.getRun("prj_1", run.runID)
    expect((await next.pause("prj_1", run.runID, current!.revision, "pause-drain")).status).toBe("pausing")
    // The launch update is what used to increment recovery.attempts.
    await new Promise((resolve) => setTimeout(resolve, 20))
    const draining = await store.getRun("prj_1", run.runID)
    expect(draining?.recovery.attempts).toBe(0)
    expect(draining?.status).not.toBe("failed")
    await next.shutdown()
  })

  it("waits for a human decision, routes on it, and hands feedback to the next agent", async () => {
    const workflow = `version: 1
name: sample
entry: developer
limits: { max_steps: 8, timeout_seconds: 60 }
nodes:
  developer: { agent: developer, routes: { done: signoff } }
  signoff:
    human: true
    label: Approve the release
    routes: { approved: ship, rejected: developer }
  ship: { agent: reviewer, next: complete }
`
    const { store, native, runner } = setup((input) => ({
      report: input.agent === "developer"
        ? { outcome: "done", summary: "implemented", feedback: "", evidence: [] }
        : { outcome: "approved", summary: "approved", feedback: "", evidence: [] },
    }))
    const run = await createRun(store, {}, workflow)
    await runner.start("prj_1", run.runID)
    const waiting = await waitForRun(store, "prj_1", run.runID, (item) => item.blocker?.type === "human_input")
    expect(waiting.status).toBe("blocked")
    expect(waiting.activeStep).toBeNull()
    expect(waiting.blocker).toMatchObject({ nodeID: "signoff", outcomes: ["approved", "rejected"] })
    expect(native.prompts).toHaveLength(1)
    await expect(runner.resume("prj_1", run.runID, waiting.revision, "resume-human", false)).rejects.toMatchObject({
      name: "NotResumableError",
    })
    await expect(runner.respond("prj_1", run.runID, waiting.revision, "bad-human", { outcome: "maybe" })).rejects.toMatchObject({
      name: "InvalidHumanResponseError",
    })

    await runner.respond("prj_1", run.runID, waiting.revision, "human-reject", {
      outcome: "rejected",
      feedback: "add a regression test",
    })
    const again = await waitForRun(store, "prj_1", run.runID, (item) =>
      item.blocker?.type === "human_input" && item.steps.filter((step) => step.nodeID === "developer").length === 2)
    expect(native.prompts.at(-1)?.text).toMatch(/<result node="signoff" outcome="rejected">[\s\S]*<feedback>add a regression test<\/feedback>/)
    const humanStep = await store.getStep("prj_1", run.runID, again.steps[1]!.stepID)
    expect(humanStep).toMatchObject({
      agentID: "human",
      status: "completed",
      result: { outcome: "rejected", feedback: "add a regression test" },
    })

    await runner.respond("prj_1", run.runID, again.revision, "human-approve", { outcome: "approved" })
    const final = await waitForRun(store, "prj_1", run.runID, (item) => item.status === "completed")
    expect(final.stepCount).toBe(5)
    expect(final.steps.map((step) => step.nodeID)).toEqual(["developer", "signoff", "developer", "signoff", "ship"])
  })

  it("keeps a human wait across restart without prompting an agent", async () => {
    const workflow = `version: 1
name: sample
entry: signoff
limits: { max_steps: 4, timeout_seconds: 60 }
nodes:
  signoff: { human: true, routes: { approved: ship } }
  ship: { agent: reviewer, next: complete }
`
    const { store, native, runner, newRunner } = setup(() => ({
      report: { outcome: "approved", summary: "shipped", feedback: "", evidence: [] },
    }))
    const run = await createRun(store, {}, workflow)
    await runner.start("prj_1", run.runID)
    const waiting = await waitForRun(store, "prj_1", run.runID, (item) => item.status === "blocked")
    expect(waiting.blocker?.type).toBe("human_input")
    expect(native.prompts).toHaveLength(0)

    await runner.shutdown()
    const recovered = newRunner()
    await recovered.recoverProject("prj_1", run.project.canonical)
    const stillWaiting = await waitForRun(store, "prj_1", run.runID, (item) => item.status === "blocked")
    expect(stillWaiting.blocker?.type).toBe("human_input")
    expect(native.prompts).toHaveLength(0)

    await recovered.respond("prj_1", run.runID, stillWaiting.revision, "human-approve", { outcome: "approved" })
    const final = await waitForRun(store, "prj_1", run.runID, (item) => item.status === "completed")
    expect(final.steps.map((step) => step.nodeID)).toEqual(["signoff", "ship"])
    expect(native.prompts).toHaveLength(1)
  })

  it("cancels an active node", async () => {
    const { store, runner } = setup(() => ({ delayMs: 10_000, report: { outcome: "done", summary: "x", feedback: "", evidence: [] } }))
    const run = await createRun(store)
    await runner.start("prj_1", run.runID)
    const active = await waitForRun(store, "prj_1", run.runID, (item) => item.activeStep !== null)
    const cancelled = await runner.cancel("prj_1", run.runID, active.revision, "cancel-1")
    expect(cancelled.status).toBe("cancelled")
    const final = await waitForRun(store, "prj_1", run.runID, (item) => item.status === "cancelled")
    expect(final.status).toBe("cancelled")
    const step = await store.getStep("prj_1", run.runID, final.steps[0]!.stepID)
    expect(step?.interruption).toMatchObject({
      cause: "user_cancel", confidence: "confirmed", source: "engine",
      stop: { intent: "user_cancel" },
      recovery: { mode: "none", status: "blocked" },
    })
  })

  it("recovers a node that completed before the run checkpoint", async () => {
    const workflow = `version: 1
name: sample
entry: a
limits: { max_steps: 2, timeout_seconds: 60 }
nodes:
  a: { agent: developer, next: complete }
`
    const { store, native, runner, invocations } = setup(() => ({
      report: { outcome: "done", summary: "done", feedback: "", evidence: [] },
    }))
    const run = await createRun(store, {}, workflow)
    const root = await native.createRunScope!({ title: "root", metadata: {} })
    const node = await native.createSession({ parent: root.ref, agentRef: "developer", title: "a", metadata: {} })
    const stepID = "step_000001_a001"
    invocations.register({
      runID: run.runID,
      projectID: "prj_1",
      stepID,
      sessionID: node.ref,
      nodeID: "a",
      allowedOutcomes: [],
      attempt: 1,
      reported: 0,
    })
    await native.submit({
      session: node.ref,
      submission: "msg_recovery_1",
      text: "do it",
      metadata: { runID: run.runID, stepID, nodeID: "a" },
    })
    const seeded = await store.mutateRun("prj_1", run.runID, null, (draft) => {
      draft.runSessionID = root.ref
      draft.stepCount = 1
      draft.execution!.branches[0]!.active = {
        stepID,
        stepIndex: 1,
        attempt: 1,
        nodeID: "a",
        agentID: "developer",
        sessionID: node.ref,
        promptMessageID: "msg_recovery_1",
        phase: "prompted",
        startedAt: 1_000,
        promptedAt: 1_000,
        resultAttempts: 0,
      }
    })
    expect(seeded.activeStep).not.toBeNull()
    await runner.recoverProject("prj_1")
    const final = await waitForRun(store, "prj_1", run.runID, (item) => item.status === "completed")
    expect(final.status).toBe("completed")
    expect(final.stepCount).toBe(1)
  })

  it("creates each node session with its agent's model, falling back to the default model", async () => {
    const workflow = `version: 1
name: sample
entry: developer
limits: { max_steps: 2, timeout_seconds: 60 }
nodes:
  developer: { agent: developer, next: opus-reviewer }
  opus-reviewer: { agent: opus-reviewer, next: complete }
`
    const { store, native, runner } = setup(() => ({
      report: { outcome: "done", summary: "done", feedback: "", evidence: [] },
    }))
    const run = await createRun(store, {}, workflow)
    await runner.start("prj_1", run.runID)
    const final = await waitForRun(store, "prj_1", run.runID, (item) => item.status === "completed")
    expect(final.steps.map((step) => step.nodeID)).toEqual(["developer", "opus-reviewer"])
    const sessions = Array.from(native.sessions.values())
    const developerSession = sessions.find((session) => session.agent === "developer")
    const opusSession = sessions.find((session) => session.agent === "opus-reviewer")
    expect(developerSession?.model).toEqual({ providerID: "test", id: "model" })
    expect(opusSession?.model).toEqual({ providerID: "anthropic", id: "claude-opus-4" })
  })

  it("preserves distinct configured models and variants for each node", async () => {
    const workflow = `version: 1
name: sample
entry: developer
limits: { max_steps: 3, timeout_seconds: 60 }
nodes:
  developer: { agent: developer, next: opus-reviewer }
  opus-reviewer: { agent: opus-reviewer, next: variant-reviewer }
  variant-reviewer: { agent: variant-reviewer, next: complete }
`
    const { store, native, runner } = setup(() => ({
      report: { outcome: "done", summary: "done", feedback: "", evidence: [] },
    }))
    native.agents.find((agent) => agent.id === "developer")!.model = { providerID: "openai", id: "gpt-4.1" }
    native.agents.push({
      id: "variant-reviewer",
      name: "Variant Reviewer",
      mode: "primary",
      hidden: false,
      model: { providerID: "anthropic", id: "claude-sonnet-4", variant: "low" },
    })
    const run = await createRun(store, {}, workflow)
    await runner.start("prj_1", run.runID)
    const final = await waitForRun(store, "prj_1", run.runID, (item) => item.status === "completed")
    expect(final.steps.map((step) => step.nodeID)).toEqual(["developer", "opus-reviewer", "variant-reviewer"])
    const sessions = Array.from(native.sessions.values())
    expect(sessions.find((session) => session.agent === "developer")?.model).toEqual({ providerID: "openai", id: "gpt-4.1" })
    expect(sessions.find((session) => session.agent === "opus-reviewer")?.model).toEqual({ providerID: "anthropic", id: "claude-opus-4" })
    expect(sessions.find((session) => session.agent === "variant-reviewer")?.model).toEqual({
      providerID: "anthropic",
      id: "claude-sonnet-4",
      variant: "low",
    })
  })

  it("observes an admitted execution past restart grace and completes without another prompt", async () => {
    const workflow = `version: 1
name: sample
entry: a
limits: { max_steps: 2, timeout_seconds: 60 }
nodes:
  a: { agent: developer, next: complete }
`
    const report = { outcome: "done", summary: "finished after restart", feedback: "", evidence: [] }
    const { store, native, runner } = setup(() => ({ delayMs: 10_000, report }))
    const run = await createRun(store, {}, workflow)
    const root = await native.createRunScope!({ title: "root", metadata: {} })
    const node = await native.createSession({ parent: root.ref, agentRef: "developer", title: "a", metadata: {} })
    await store.mutateRun("prj_1", run.runID, null, (draft) => {
      draft.runSessionID = root.ref
      draft.stepCount = 1
      draft.execution!.branches[0]!.active = {
        stepID: "step_000001_a001",
        stepIndex: 1,
        attempt: 1,
        nodeID: "a",
        agentID: "developer",
        sessionID: node.ref,
        promptMessageID: "msg_ambiguous_1",
        phase: "prompted",
        startedAt: 1_000,
        promptedAt: 1_000,
        resultAttempts: 0,
      }
    })
    await native.submit({ session: node.ref, submission: "msg_ambiguous_1", text: "work", metadata: { nodeID: "a" } })
    await runner.recoverProject("prj_1")
    await new Promise((resolve) => setTimeout(resolve, 90))
    expect(await store.getRun("prj_1", run.runID)).toMatchObject({ status: "running", recovery: { attempts: 0 } })
    native.release(node.ref)
    const final = await waitForRun(store, "prj_1", run.runID, (item) => item.status === "completed")
    expect(final.steps[0]?.sessionID).toBe(node.ref)
    expect(native.prompts).toHaveLength(1)
  })
})

describe("terminal accounting and recovery races", () => {
  const single = `version: 1
name: sample
entry: developer
limits: { max_steps: 3, timeout_seconds: 60, node_timeout_seconds: 30 }
nodes:
  developer: { agent: developer, next: complete }
`

  it("accepts a structured report while permissions and inspection are temporarily unavailable", async () => {
    const done = { outcome: "done", summary: "work retained", feedback: "", evidence: [] }
    const { store, native, invocations, runner } = setup(() => ({ delayMs: 10_000, report: done }))
    const pendingPermissions = native.pendingPermissions.bind(native)
    let unavailable = true
    vi.spyOn(native, "pendingPermissions").mockImplementation(async (session) => {
      if (unavailable) throw new Error("permission observation unavailable")
      return pendingPermissions(session)
    })
    const run = await createRun(store, {}, single)
    await runner.start("prj_1", run.runID)
    const blocked = await waitForRun(store, "prj_1", run.runID, (item) => item.blocker?.type === "ambiguous_node")
    const active = blocked.activeStep!
    const session = native.sessions.get(active.sessionID)!
    session.inspectUnavailable = true
    expect(invocations.has(active.sessionID)).toBe(true)
    native.release(active.sessionID)
    await expect.poll(async () => (await store.getReport("prj_1", run.runID, active.stepID))?.result).toEqual(done)
    unavailable = false
    session.inspectUnavailable = false
    const final = await waitForRun(store, "prj_1", run.runID, (item) => item.status === "completed")
    expect(final.stepCount).toBe(1)
    expect(native.prompts).toHaveLength(1)
  })

  it("reconciles delayed cancellation and preserves a completion that wins the race", async () => {
    const done = { outcome: "done", summary: "timely result", feedback: "", evidence: [] }
    const { store, native, runner } = setup(() => ({ delayMs: 10_000, report: done, cancelAcceptedWithoutStopping: true }))
    const run = await createRun(store, {}, single)
    await runner.start("prj_1", run.runID)
    const active = await waitForRun(store, "prj_1", run.runID, (item) => item.activeStep?.phase === "prompted")
    const acknowledged = await runner.cancel("prj_1", run.runID, active.revision, "async-stop")
    expect(acknowledged.cancel).toMatchObject({ interruptAccepted: true, nativeStopConfirmed: false })
    native.release(active.activeStep!.sessionID)
    const cancelled = await waitForRun(store, "prj_1", run.runID, (item) => item.cancel?.nativeStopConfirmed === true)
    expect(cancelled.status).toBe("cancelled")
    expect(cancelled.steps.map((step) => step.status)).toEqual(["completed"])
    expect(native.cancelled.filter((session) => session === active.activeStep!.sessionID)).toHaveLength(1)
  })

  it("retries a rejected submission with the exact reserved session and submission", async () => {
    const done = { outcome: "done", summary: "done", feedback: "", evidence: [] }
    const { store, native, runner, advanceTime } = setup(() => ({ report: done }))
    const submission = native.submit.bind(native)
    const submit = vi.spyOn(native, "submit").mockRejectedValueOnce(new Error("not admitted")).mockImplementation(submission)
    const run = await createRun(store, {}, single)
    await runner.start("prj_1", run.runID)
    await waitForRun(store, "prj_1", run.runID, (item) => item.blocker?.type === "recovery")
    advanceTime(5_001)
    const final = await waitForRun(store, "prj_1", run.runID, (item) => item.status === "completed")
    expect(final.recovery.attempts).toBe(1)
    expect(native.prompts).toHaveLength(1)
    expect(submit.mock.calls[0]?.[0]).toEqual(submit.mock.calls[1]?.[0])
  })

  it("releases the run mutex when prompt admission hangs and never submits it a second time", async () => {
    const { store, native, runner } = setup(() => ({}))
    const run = await createRun(store, {}, single)
    let admit!: () => void
    const nativeAdmission = new Promise<void>((resolve) => { admit = resolve })
    let submitted!: () => void
    const submitting = new Promise<void>((resolve) => { submitted = resolve })
    const submit = vi.spyOn(native, "submit").mockImplementation(() => {
      submitted()
      return nativeAdmission
    })
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    try {
      await runner.start("prj_1", run.runID)
      await submitting
      await vi.advanceTimersByTimeAsync(20_001)
      const active = (await store.getRun("prj_1", run.runID))!
      const pausing = await runner.pause("prj_1", run.runID, active.revision, "bounded-pause")
      expect(pausing.status).toBe("pausing")
      expect(submit).toHaveBeenCalledTimes(1)
    } finally {
      admit()
      vi.useRealTimers()
    }
  })

  it("adopts a reserved session when creation succeeded but its response was lost", async () => {
    const done = { outcome: "done", summary: "done", feedback: "", evidence: [] }
    const { store, native, runner, advanceTime } = setup(() => ({ report: done }))
    const root = await native.createRunScope({ title: "root", metadata: {} })
    const reserved = "sess_reserved"
    Object.assign(native, {
      reserveSessionRef: () => reserved,
      recoverSession: async ({ ref }: { ref: string }) => native.sessions.has(ref) ? "created" : "missing",
    })
    const createSession = native.createSession.bind(native)
    const create = vi.spyOn(native, "createSession").mockImplementation(async (input) => {
      const { ref } = await createSession(input)
      const created = native.sessions.get(ref)!
      native.sessions.delete(ref)
      native.sessions.set(reserved, { ...created, id: reserved })
      throw Object.assign(new Error("response lost"), { code: "ECONNRESET" })
    })
    const run = await createRun(store, { runSessionID: root.ref }, single)
    await runner.start("prj_1", run.runID)
    await waitForRun(store, "prj_1", run.runID, (item) => item.blocker?.type === "recovery")
    advanceTime(5_001)
    const completed = await waitForRun(store, "prj_1", run.runID, (item) => item.status === "completed")
    expect(create).toHaveBeenCalledTimes(1)
    expect(completed.steps[0]?.sessionID).toBe(reserved)
    expect(native.prompts).toHaveLength(1)
  })

  it("retries a confirmed temporary provider failure at the node checkpoint", async () => {
    const done = { outcome: "done", summary: "done", feedback: "", evidence: [] }
    const { store, native, runner, advanceTime } = setup((_input, call) => call === 1 ?
      { outcome: "failed", usage } : { report: done, usage })
    const inspect = native.inspect.bind(native)
    vi.spyOn(native, "inspect").mockImplementation(async (session) => {
      const snapshot = await inspect(session)
      return snapshot.state === "failed" ?
        { ...snapshot, error: { message: "provider unavailable", retryAfterMs: 6_000 } } : snapshot
    })
    const run = await createRun(store, {}, single)
    await runner.start("prj_1", run.runID)
    await waitForRun(store, "prj_1", run.runID, (item) => item.blocker?.type === "recovery")
    advanceTime(6_001)
    const completed = await waitForRun(store, "prj_1", run.runID, (item) => item.status === "completed")
    expect(completed.steps.map((step) => step.status)).toEqual(["failed", "completed"])
    expect(completed.usage.input).toBe(usage.input * 2)
    expect(native.prompts).toHaveLength(2)
  })

  it("grants only the needed node time to a verified retry near the workflow deadline", async () => {
    const done = { outcome: "done", summary: "done", feedback: "", evidence: [] }
    const { store, native, runner } = setup((_input, call) => call === 1 ? { outcome: "interrupted" } : { report: done })
    const run = await createRun(store, { deadlineAt: 2_100 }, single)
    await runner.start("prj_1", run.runID)
    const blocked = await waitForRun(store, "prj_1", run.runID, (item) => item.blocker?.type === "node_interrupted")
    await runner.resume("prj_1", run.runID, blocked.revision, "retry-near-deadline", true)
    const final = await waitForRun(store, "prj_1", run.runID, (item) => item.status === "completed")
    expect(final.deadlineAt).toBe(2_100)
    expect(final.recoveryExtensionMs).toBe(29_900)
    expect(native.prompts).toHaveLength(2)
  })

  it("excludes verified permission waiting and enforces the seven-day wall limit", async () => {
    const { store, native, runner, advanceTime } = setup(() => ({ pendingPermission: true }))
    const run = await createRun(store, { deadlineAt: 3_000 }, single)
    await runner.start("prj_1", run.runID)
    const waiting = await waitForRun(store, "prj_1", run.runID, (item) => item.blocker?.type === "permission")
    advanceTime(60_000)
    expect(executionElapsed(waiting, 62_000)).toBe(1_000)
    expect(native.cancelled).toEqual([])
    advanceTime(MAX_WALL_TIME_MS)
    const failed = await waitForRun(store, "prj_1", run.runID, (item) => item.status === "failed")
    expect(failed.failure?.code).toBe("run_timeout")
  })

  it("automatically retries a verified transient interruption once and records durable diagnostics", async () => {
    const done = { outcome: "done", summary: "recovered", feedback: "", evidence: [] }
    const { store, native, runner, advanceTime } = setup((_input, call) => call === 1
      ? { outcome: "interrupted", interruption: {
          cause: "transient_provider_failure", retryable: true, message: "rate limited", type: "rate_limit", retryAfterMs: 7_000,
        } }
      : { report: done })
    const run = await createRun(store, {}, single)
    await runner.start("prj_1", run.runID)
    const scheduled = await waitForRun(store, "prj_1", run.runID, (item) =>
      item.blocker?.type === "recovery" && item.execution?.branches[0]?.retryAt !== undefined)
    expect(scheduled.recovery.attempts).toBe(1)
    expect(scheduled.execution?.branches[0]?.retryConsumed).toBe(true)
    expect(scheduled.execution?.branches[0]?.retryAt).toBeGreaterThanOrEqual(9_000)
    const interrupted = await store.getStep("prj_1", run.runID, scheduled.steps[0]!.stepID)
    expect(interrupted?.interruption).toMatchObject({
      cause: "transient_provider_failure", confidence: "confirmed", source: "adapter", replay: "safe", cleanup: "confirmed",
      permissions: "none", recovery: { mode: "automatic", status: "scheduled", attempts: 1, maxAttempts: 3 },
    })
    advanceTime(7_001)
    const completed = await waitForRun(store, "prj_1", run.runID, (item) => item.status === "completed")
    expect(native.prompts).toHaveLength(2)
    expect(completed.recovery.attempts).toBe(1)
    expect(completed.steps.map((step) => step.status)).toEqual(["failed", "completed"])
  })

  it("schedules a verified engine timeout for automatic recovery with persisted stop intent", async () => {
    const timed = single.replace("node_timeout_seconds: 30", "node_timeout_seconds: 1")
    const done = { outcome: "done", summary: "done", feedback: "", evidence: [] }
    const { store, native, runner, advanceTime } = setup((_input, call) => call === 1 ? { delayMs: 10_000 } : { report: done })
    const run = await createRun(store, {}, timed)
    await runner.start("prj_1", run.runID)
    const active = await waitForRun(store, "prj_1", run.runID, (item) => item.activeStep !== null)
    await store.mutateRun("prj_1", run.runID, active.revision, (draft) => {
      draft.execution!.branches[0]!.active!.startedAt = 0
    })
    const scheduled = await waitForRun(store, "prj_1", run.runID, (item) =>
      item.blocker?.type === "recovery" && item.execution?.branches[0]?.retryAt !== undefined)
    const ignored = await store.getStep("prj_1", run.runID, scheduled.steps[0]!.stepID)
    expect(ignored?.interruption).toMatchObject({
      cause: "engine_timeout", source: "engine",
      stop: { intent: "engine_timeout" },
      recovery: { mode: "automatic", status: "scheduled", attempts: 1 },
    })
    advanceTime(7_001)
    const completed = await waitForRun(store, "prj_1", run.runID, (item) => item.status === "completed")
    expect(completed.steps[0]?.status).toBe("interrupted")
    expect(native.prompts).toHaveLength(2)
  })

  it("never automatically replays a transient interruption after mutating work", async () => {
    const mutating = { toolCalls: [{ name: "shell", status: "completed" as const, at: 1, mutating: true }], mutatingToolCalls: 1 }
    const { store, native, runner, advanceTime } = setup(() => ({
      outcome: "interrupted",
      interruption: { cause: "transient_provider_failure", retryable: true, message: "rate limited" },
      audit: mutating,
    }))
    const run = await createRun(store, {}, single)
    await runner.start("prj_1", run.runID)
    const blocked = await waitForRun(store, "prj_1", run.runID, (item) => item.blocker?.type === "recovery")
    expect(blocked.recovery.attempts).toBe(0)
    expect(blocked.execution?.branches[0]?.retryAt).toBeUndefined()
    const step = await store.getStep("prj_1", run.runID, blocked.steps[0]!.stepID)
    expect(step?.interruption).toMatchObject({
      replay: "unsafe",
      recovery: { mode: "manual", status: "blocked", attempts: 0,
        nextAction: "Previous work may have external side effects; confirm a retry manually." },
    })
    expect(buildRunGraph(blocked).nodes.find((node) => node.nodeID === "developer")?.interruption).toMatchObject({
      cause: "transient_provider_failure", replay: "unsafe",
    })
    advanceTime(20_000)
    expect(native.prompts).toHaveLength(1)
  })

  it("honours a zero recovery budget without consuming attempts", async () => {
    const limited = single.replace("node_timeout_seconds: 30", "node_timeout_seconds: 30, max_recovery_attempts: 0")
    const { store, native, runner, advanceTime } = setup(() => ({
      outcome: "interrupted",
      interruption: { cause: "transient_provider_failure", retryable: true },
    }))
    const run = await createRun(store, {}, limited)
    await runner.start("prj_1", run.runID)
    const blocked = await waitForRun(store, "prj_1", run.runID, (item) => item.blocker?.type === "recovery")
    expect(blocked.recovery.attempts).toBe(0)
    expect(blocked.execution?.branches[0]?.retryAt).toBeUndefined()
    const step = await store.getStep("prj_1", run.runID, blocked.steps[0]!.stepID)
    expect(step?.interruption?.recovery).toMatchObject({ mode: "manual", status: "blocked", attempts: 0, maxAttempts: 0 })
    advanceTime(20_000)
    expect(native.prompts).toHaveLength(1)
  })

  it("keeps an already-consumed recovery retry across restart without charging it again", async () => {
    const done = { outcome: "done", summary: "recovered", feedback: "", evidence: [] }
    const { store, native, runner, newRunner, advanceTime } = setup((_input, call) => call === 1
      ? { outcome: "interrupted", interruption: {
          cause: "transient_provider_failure", retryable: true, retryAfterMs: 6_000,
        } }
      : { report: done })
    const run = await createRun(store, {}, single)
    await runner.start("prj_1", run.runID)
    const scheduled = await waitForRun(store, "prj_1", run.runID, (item) =>
      item.blocker?.type === "recovery" && item.execution?.branches[0]?.retryAt !== undefined)
    const retryAt = scheduled.execution!.branches[0]!.retryAt
    await runner.shutdown()
    advanceTime(7_001)
    await newRunner().recoverProject("prj_1")
    const completed = await waitForRun(store, "prj_1", run.runID, (item) => item.status === "completed")
    expect(completed.recovery.attempts).toBe(1)
    expect(completed.execution?.branches[0]?.retryAt).toBeUndefined()
    expect(native.prompts).toHaveLength(2)
    expect(retryAt).toBeLessThanOrEqual(9_001)
  })

  it("keeps a recoverable node checkpoint when the automatic retry budget is exhausted", async () => {
    const workflow = `version: 1
name: sample
entry: first
limits: { max_steps: 5, max_recovery_attempts: 1 }
nodes:
  first: { agent: developer, next: last }
  last: { agent: developer, retry_on: [retryable], routes: { retryable: last, done: complete } }
`
    const { store, native, runner, advanceTime } = setup(({ nodeID }, call) => ({
      report: { outcome: nodeID === "last" && call < 3 ? "retryable" : "done", summary: "Checkpoint", feedback: "", evidence: [] },
    }))
    const run = await createRun(store, {}, workflow)
    await runner.start("prj_1", run.runID)
    await waitForRun(store, "prj_1", run.runID, (item) => item.blocker?.type === "recovery")
    advanceTime(5_001)
    const blocked = await waitForRun(store, "prj_1", run.runID, (item) =>
      item.blocker?.type === "recovery" && item.stepCount === 3)
    expect(blocked.activeStep).toBeNull()
    await expect(runner.resume("prj_1", run.runID, blocked.revision, "without-confirmation", false)).rejects.toBeInstanceOf(AmbiguousResumeError)
    await runner.resume("prj_1", run.runID, blocked.revision, "confirmed-recovery", true)
    const completed = await waitForRun(store, "prj_1", run.runID, (item) => item.status === "completed")
    expect(completed.recovery.attempts).toBe(1)
    expect(native.prompts.map((prompt) => prompt.nodeID)).toEqual(["first", "last", "last", "last"])
    expect(completed.steps.map((step) => step.outcome)).toEqual(["done", "retryable", "retryable", "done"])
  })
  const report = { outcome: "done", summary: "implemented", feedback: "", evidence: [] }
  const usage = { ...zeroUsage(), input: 11, output: 7, reasoning: 2, complete: true }
  const audit = {
    toolCalls: [{ name: "shell", status: "completed" as const, at: 1_500, mutating: true, nativeID: "item_shell_1" }],
    mutatingToolCalls: 1,
  }
  const stepID = "step_000001_a001"
  const runAudit = scopedAudit(audit, stepID)

  it("persists separate turn accounting while aggregating the logical step", async () => {
    const turnAccounting = [
      { turnID: "turn_1", usage: { ...zeroUsage(), input: 4, output: 2, reasoning: 1, complete: true }, audit: { toolCalls: [], mutatingToolCalls: 0 } },
      { turnID: "turn_2", usage: { ...zeroUsage(), input: 7, output: 5, reasoning: 1, complete: true }, audit },
    ]
    const expectedTurns = [
      turnAccounting[0]!,
      { ...turnAccounting[1]!, audit: scopedAudit(audit, "turn:turn_2") },
    ]
    const { store, runner } = setup(() => ({ report, usage, audit, turnAccounting: [...turnAccounting, turnAccounting[1]!] }))
    const run = await createRun(store, {}, single)
    await runner.start("prj_1", run.runID)
    const completed = await waitForRun(store, "prj_1", run.runID, (item) => item.status === "completed")
    const step = await store.getStep("prj_1", run.runID, completed.steps[0]!.stepID)
    expect(step?.turnAccounting).toEqual(expectedTurns)
    expect(completed.usage).toEqual(usage)
    expect(completed.audit).toEqual(runAudit)
  })

  it("preserves observed and newly settled accounting when historical step records are missing", async () => {
    const legacyAudit = {
      toolCalls: [{ name: "legacy", status: "completed" as const, at: 500, mutating: true, nativeID: "legacy_call" }],
      mutatingToolCalls: 1,
    }
    const { store, runner } = setup((input) => ({
      report: {
        outcome: input.nodeID === "reviewer" ? "approved" : "done",
        summary: "done", feedback: "", evidence: [],
      },
      usage,
      audit,
    }))
    const run = await createRun(store, {
      usage: { ...zeroUsage(), input: 100, complete: true },
      audit: legacyAudit,
      stepCount: 1,
      steps: [{
        stepID: "step_000000_legacy",
        seq: 1,
        nodeID: "legacy",
        status: "completed",
        sessionID: "sess_legacy",
        startedAt: 1_000,
        completedAt: 1_100,
      }],
    })
    await runner.start("prj_1", run.runID)
    const final = await waitForRun(store, "prj_1", run.runID, (item) => item.status === "completed")
    expect(final.steps).toHaveLength(3)
    expect(final.usage).toMatchObject({ input: 122, output: 14, reasoning: 4, complete: false })
    expect(final.audit.toolCalls).toHaveLength(3)
    expect(final.audit.toolCalls[0]).toMatchObject({ name: "legacy", nativeID: "legacy_call" })
    const settled = final.steps.filter((step) => step.nodeID !== "legacy")
    expect(final.audit.toolCalls.slice(1).map((call) => call.nativeID).sort())
      .toEqual(settled.map((step) => `${step.stepID}/item_shell_1`).sort())
    expect(final.audit.mutatingToolCalls).toBe(3)
  })

  it("reconciles improved accounting for an existing ambiguous step without double counting", async () => {
    const partial = { ...zeroUsage(), input: 5, complete: false }
    const { store, native, runner, newRunner } = setup(() => ({ unknownTerminal: true, usage: partial, audit }))
    const run = await createRun(store, {}, single)
    await runner.start("prj_1", run.runID)
    const blocked = await waitForRun(store, "prj_1", run.runID, (item) => item.status === "blocked")
    expect(blocked.usage).toMatchObject({ input: 5, complete: false })
    const sessionID = blocked.activeStep!.sessionID
    native.sessions.get(sessionID)!.behavior = { unknownTerminal: true, usage, audit }
    await runner.shutdown()
    await newRunner().recoverProject("prj_1")
    await new Promise((resolve) => setTimeout(resolve, 200))
    const reconciled = await store.getRun("prj_1", run.runID)
    expect(reconciled?.recovery.attempts).toBe(0)
    expect(reconciled?.usage).toEqual(usage)
    expect(reconciled!.audit).toEqual(runAudit)
  })

  it("preserves usage and audit on native failure", async () => {
    const { store, runner } = setup(() => ({ outcome: "failed", usage, audit }))
    const run = await createRun(store, {}, single)
    await runner.start("prj_1", run.runID)
    const failed = await waitForRun(store, "prj_1", run.runID, (item) => item.status === "failed")
    const step = await store.getStep("prj_1", run.runID, failed.steps[0]!.stepID)
    expect(step).toMatchObject({ status: "failed", usage, audit })
    expect(failed.usage).toEqual(usage)
    expect(failed.audit).toEqual(runAudit)
  })

  it("preserves usage and audit on interruption and ambiguity", async () => {
    for (const behavior of [{ outcome: "interrupted" as const }, { unknownTerminal: true }]) {
      const { store, runner } = setup(() => ({ ...behavior, usage, audit }))
      const run = await createRun(store, {}, single)
      await runner.start("prj_1", run.runID)
      const blocked = await waitForRun(store, "prj_1", run.runID, (item) => item.status === "blocked")
      const step = await store.getStep("prj_1", run.runID, blocked.steps[0]!.stepID)
      expect(step?.usage).toEqual(usage)
      expect(step?.audit).toEqual(audit)
      expect(blocked.usage).toEqual(usage)
      expect(blocked.audit).toEqual(runAudit)
      await runner.shutdown()
    }
  })

  it("preserves usage and audit when an active run is cancelled", async () => {
    const { store, runner } = setup(() => ({ delayMs: 10_000, usage, audit }))
    const run = await createRun(store, {}, single)
    await runner.start("prj_1", run.runID)
    const active = await waitForRun(store, "prj_1", run.runID, (item) => item.activeStep !== null)
    await runner.cancel("prj_1", run.runID, active.revision, "cancel")
    const cancelled = await store.getRun("prj_1", run.runID)
    const step = await store.getStep("prj_1", run.runID, active.activeStep!.stepID)
    expect(step).toMatchObject({ status: "interrupted", usage, audit })
    expect(cancelled?.usage).toEqual(usage)
    expect(cancelled?.audit).toEqual(runAudit)
  })

  it("aggregates a persisted step once when a crash happened before run aggregation", async () => {
    const { store, native, invocations, runner } = setup(() => ({ report, usage, audit }))
    const run = await createRun(store, {}, single)
    const session = await native.createSession({ agentRef: "developer", title: "developer", metadata: {} })
    const stepID = "step_000001_a001"
    invocations.register({
      runID: run.runID,
      projectID: "prj_1",
      stepID,
      sessionID: session.ref,
      nodeID: "developer",
      allowedOutcomes: [],
      attempt: 1,
      reported: 0,
    })
    await native.submit({ session: session.ref, submission: "msg_crash", text: "work", metadata: {} })
    for (let attempt = 0; attempt < 100 && native.sessions.get(session.ref)?.outcome === undefined; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    const storedReport = await store.getReport("prj_1", run.runID, stepID)
    expect(storedReport).toBeDefined()
    const active = {
      stepID,
      stepIndex: 1,
      attempt: 1,
      nodeID: "developer",
      agentID: "developer",
      sessionID: session.ref,
      promptMessageID: "msg_crash",
      phase: "prompted" as const,
      startedAt: 1_000,
      promptedAt: 1_000,
      resultAttempts: 0,
    }
    const completed: StepRecord = {
      schemaVersion: 1,
      runID: run.runID,
      stepID,
      seq: 1,
      nodeID: "developer",
      agentID: "developer",
      sessionID: session.ref,
      promptMessageID: "msg_crash",
      attempt: 1,
      status: "completed",
      result: storedReport!.result,
      usage,
      audit,
      startedAt: 1_000,
      completedAt: 1_500,
    }
    await store.putStep("prj_1", completed)
    await store.mutateRun("prj_1", run.runID, run.revision, (draft) => {
      draft.stepCount = 1
      draft.currentNode = "developer"
      draft.activeStep = active
      draft.execution = {
        branches: [{ id: "root", workflowID: "sample", nodeID: "developer", calls: [], previous: [], active }],
        joins: {},
        enteredForks: [],
        nextFork: 1,
        nextStep: 2,
      }
    })
    await runner.recoverProject("prj_1")
    const recovered = await waitForRun(store, "prj_1", run.runID, (item) => item.status === "completed")
    expect(recovered.usage).toEqual(usage)
    expect(recovered.audit).toEqual(runAudit)
    await runner.recoverProject("prj_1")
    const again = await store.getRun("prj_1", run.runID)
    expect(again?.usage).toEqual(usage)
    expect(again?.audit).toEqual(runAudit)
  })

  it("reconciles a step that completes during cancellation instead of retrying it", async () => {
    const { store, native, runner } = setup(() => ({ delayMs: 10_000, completeOnCancel: report, usage, audit }))
    const run = await createRun(store, {}, single)
    await runner.start("prj_1", run.runID)
    const active = await waitForRun(store, "prj_1", run.runID, (item) => item.activeStep !== null)
    const sessionID = active.activeStep!.sessionID
    await store.mutateRun("prj_1", run.runID, active.revision, (draft) => {
      const branch = draft.execution!.branches[0]!
      branch.active!.phase = "ambiguous"
      branch.blocker = { type: "node_interrupted", message: "uncertain", since: 2_000, nodeID: "developer", stepID: branch.active!.stepID }
      draft.status = "blocked"
    })
    const blocked = await store.getRun("prj_1", run.runID)
    await runner.resume("prj_1", run.runID, blocked!.revision, "resume-race", true)
    const completed = await waitForRun(store, "prj_1", run.runID, (item) => item.status === "completed")
    expect(native.prompts).toHaveLength(1)
    expect(completed.steps.map((step) => step.status)).toEqual(["completed"])
    expect(completed.usage).toEqual(usage)
    expect(native.sessions.get(sessionID)?.outcome).toBe("succeeded")
  })

  it("refuses a confirmed retry when cancellation cannot be verified", async () => {
    const { store, native, runner } = setup(() => ({ delayMs: 10_000, usage, audit }), { cancelFails: true })
    const run = await createRun(store, {}, single)
    await runner.start("prj_1", run.runID)
    const active = await waitForRun(store, "prj_1", run.runID, (item) => item.activeStep !== null)
    await store.mutateRun("prj_1", run.runID, active.revision, (draft) => {
      const branch = draft.execution!.branches[0]!
      branch.active!.phase = "ambiguous"
      branch.blocker = { type: "node_interrupted", message: "uncertain", since: 2_000, nodeID: "developer", stepID: branch.active!.stepID }
      draft.status = "blocked"
    })
    const blocked = await store.getRun("prj_1", run.runID)
    await expect(runner.resume("prj_1", run.runID, blocked!.revision, "resume-failed-cancel", true))
      .rejects.toBeInstanceOf(NotResumableError)
    expect(native.prompts).toHaveLength(1)
    expect((await store.getRun("prj_1", run.runID))?.execution?.branches[0]?.active).toBeDefined()
  })

  it("enforces the run timeout and preserves accounting for the interrupted step", async () => {
    const { store, native, runner } = setup(() => ({ delayMs: 10_000, usage, audit }))
    const run = await createRun(store, {}, single)
    await runner.start("prj_1", run.runID)
    const active = await waitForRun(store, "prj_1", run.runID, (item) => item.activeStep !== null)
    await store.mutateRun("prj_1", run.runID, active.revision, (draft) => { draft.deadlineAt = 0 })
    const failed = await waitForRun(store, "prj_1", run.runID, (item) => item.status === "failed")
    expect(failed.failure?.code).toBe("run_timeout")
    expect(native.prompts).toHaveLength(1)
    expect(failed.usage).toEqual(usage)
    expect(failed.audit).toEqual(runAudit)
  })

  it("does not reset the absolute run deadline on a confirmed timeout retry", async () => {
    const timed = single.replace("node_timeout_seconds: 30", "node_timeout_seconds: 1")
    const { store, native, runner } = setup(() => ({ delayMs: 10_000, usage, audit }))
    const run = await createRun(store, {}, timed)
    await runner.start("prj_1", run.runID)
    const active = await waitForRun(store, "prj_1", run.runID, (item) => item.activeStep !== null)
    await store.mutateRun("prj_1", run.runID, active.revision, (draft) => {
      draft.execution!.branches[0]!.active!.startedAt = 0
    })
    const blocked = await waitForRun(store, "prj_1", run.runID, (item) => item.status === "blocked")
    expect(blocked.blocker?.type).toBe("node_interrupted")
    await store.mutateRun("prj_1", run.runID, blocked.revision, (draft) => { draft.deadlineAt = 0 })
    await runner.resume("prj_1", run.runID, (await store.getRun("prj_1", run.runID))!.revision, "timeout-after-deadline", true)
    const failed = await waitForRun(store, "prj_1", run.runID, (item) => item.status === "failed")
    expect(failed.failure?.code).toBe("run_timeout")
    expect(failed.deadlineAt).toBe(0)
    expect(native.prompts).toHaveLength(1)
  })

  it("reconciles a successful report that races timeout cancellation", async () => {
    const timed = single.replace("node_timeout_seconds: 30", "node_timeout_seconds: 1")
    const { store, native, runner } = setup(() => ({ delayMs: 10_000, completeOnCancel: report, usage, audit }))
    const run = await createRun(store, {}, timed)
    await runner.start("prj_1", run.runID)
    const active = await waitForRun(store, "prj_1", run.runID, (item) => item.activeStep !== null)
    await store.mutateRun("prj_1", run.runID, active.revision, (draft) => {
      draft.execution!.branches[0]!.active!.startedAt = 0
    })
    const completed = await waitForRun(store, "prj_1", run.runID, (item) => item.status === "completed")
    expect(native.prompts).toHaveLength(1)
    expect(completed.steps.map((step) => step.status)).toEqual(["completed"])
    expect(completed.usage).toEqual(usage)
    expect(completed.audit).toEqual(runAudit)
  })

  it("keeps observing ambiguous work after restart with automatic retries disabled", async () => {
    const limited = single.replace("node_timeout_seconds: 30", "node_timeout_seconds: 30, max_recovery_attempts: 0")
    const { store, native, runner, newRunner } = setup(() => ({ unknownTerminal: true, usage, audit }))
    const run = await createRun(store, {}, limited)
    await runner.start("prj_1", run.runID)
    await waitForRun(store, "prj_1", run.runID, (item) => item.status === "blocked")
    await runner.shutdown()
    await newRunner().recoverProject("prj_1")
    const blocked = await waitForRun(store, "prj_1", run.runID, (item) => item.status === "blocked")
    expect(blocked.recovery.attempts).toBe(0)
    expect(blocked.activeStep).not.toBeNull()
    expect(native.prompts).toHaveLength(1)
  })

  it("requires confirmation for unknown permission state and never bypasses a known pending approval", async () => {
    const unknown = setup(() => ({ delayMs: 10_000, usage, audit }), { permissions: "unknown" })
    const unknownRun = await createRun(unknown.store, {}, single)
    await unknown.runner.start("prj_1", unknownRun.runID)
    const unknownActive = await waitForRun(unknown.store, "prj_1", unknownRun.runID, (item) => item.status === "blocked")
    await expect(unknown.runner.resume("prj_1", unknownRun.runID, unknownActive.revision, "unknown-no-confirm", false))
      .rejects.toBeInstanceOf(NotResumableError)
    await unknown.runner.resume("prj_1", unknownRun.runID, unknownActive.revision, "unknown-confirm", true)
    await waitForRun(unknown.store, "prj_1", unknownRun.runID, (item) => item.status === "blocked" && unknown.native.prompts.length === 2)
    expect(unknown.native.prompts).toHaveLength(2)
    await unknown.runner.shutdown()

    const pending = setup(() => ({ pendingPermission: true, report, usage, audit }))
    const pendingRun = await createRun(pending.store, {}, single)
    await pending.runner.start("prj_1", pendingRun.runID)
    const waiting = await waitForRun(pending.store, "prj_1", pendingRun.runID, (item) => item.blocker?.type === "permission")
    await expect(pending.runner.resume("prj_1", pendingRun.runID, waiting.revision, "pending-confirm", true))
      .rejects.toBeInstanceOf(PermissionPendingError)
    expect(pending.native.prompts).toHaveLength(1)
  })

  it("blocks completion when detected background work cannot be cleaned up", async () => {
    const { store, native, runner } = setup(() => ({
      report,
      usage,
      audit,
      backgroundWork: { state: "pending", count: 1, cleanupConfirmed: false },
    }))
    const run = await createRun(store, {}, single)
    await runner.start("prj_1", run.runID)
    const blocked = await waitForRun(store, "prj_1", run.runID, (item) => item.status === "blocked")
    expect(blocked.blocker?.type).toBe("ambiguous_node")
    expect(blocked.blocker?.message).toMatch(/background terminal/)
    expect(blocked.steps[0]?.status).toBe("ambiguous")
    expect(native.prompts).toHaveLength(1)
  })

  it("continues when detected background work cleanup is confirmed", async () => {
    const { store, runner } = setup(() => ({
      report,
      usage,
      audit,
      backgroundWork: { state: "pending", count: 1, cleanupConfirmed: true },
    }))
    const run = await createRun(store, {}, single)
    await runner.start("prj_1", run.runID)
    const completed = await waitForRun(store, "prj_1", run.runID, (item) => item.status === "completed")
    expect(completed.steps[0]?.status).toBe("completed")
  })

  it("continues with an honest unobservable capability when background activity cannot be determined", async () => {
    const { store, native, runner } = setup(() => ({
      report,
      usage,
      audit,
      backgroundWork: { state: "unknown" },
    }))
    expect(native.capabilities.security.backgroundWork).toBe("unobservable")
    const run = await createRun(store, {}, single)
    await runner.start("prj_1", run.runID)
    const completed = await waitForRun(store, "prj_1", run.runID, (item) => item.status === "completed")
    expect(completed.steps[0]?.status).toBe("completed")
  })

  it("marks a timed-out node ambiguous when background cleanup fails", async () => {
    const timed = single.replace("node_timeout_seconds: 30", "node_timeout_seconds: 1")
    const { store, runner } = setup(() => ({
      delayMs: 10_000,
      usage,
      audit,
      backgroundWorkOnCancel: { state: "pending", count: 1, cleanupConfirmed: false },
    }))
    const run = await createRun(store, {}, timed)
    await runner.start("prj_1", run.runID)
    const active = await waitForRun(store, "prj_1", run.runID, (item) => item.activeStep !== null)
    await store.mutateRun("prj_1", run.runID, active.revision, (draft) => {
      draft.execution!.branches[0]!.active!.startedAt = 0
    })
    const blocked = await waitForRun(store, "prj_1", run.runID, (item) => item.status === "blocked")
    const step = await store.getStep("prj_1", run.runID, blocked.steps[0]!.stepID)
    expect(blocked.failure).toBeNull()
    expect(blocked.blocker?.type).toBe("ambiguous_node")
    expect(step).toMatchObject({ status: "ambiguous", usage, audit })
    expect(blocked.blocker?.message).toMatch(/background terminal/)
    expect(blocked.activeStep?.stepID).toBe(active.activeStep!.stepID)
  })

  it("marks a cancelled node ambiguous when background cleanup fails", async () => {
    const { store, runner } = setup(() => ({
      delayMs: 10_000,
      usage,
      audit,
      backgroundWorkOnCancel: { state: "pending", count: 1, cleanupConfirmed: false },
    }))
    const run = await createRun(store, {}, single)
    await runner.start("prj_1", run.runID)
    const active = await waitForRun(store, "prj_1", run.runID, (item) => item.activeStep !== null)
    await runner.cancel("prj_1", run.runID, active.revision, "cancel-background")
    const cancelled = await store.getRun("prj_1", run.runID)
    const step = await store.getStep("prj_1", run.runID, active.activeStep!.stepID)
    expect(cancelled?.status).toBe("cancelled")
    expect(cancelled?.cancel?.nativeStopConfirmed).toBe(true)
    expect(cancelled?.blocker?.message).toMatch(/background terminal/)
    expect(cancelled?.activeStep?.stepID).toBe(active.activeStep!.stepID)
    expect(step).toMatchObject({ status: "ambiguous", error: { code: "background_work_uncontrolled" }, usage, audit })
  })

  it("does not advance after restart while detected background work remains uncontrolled", async () => {
    const { store, runner, newRunner } = setup(() => ({
      report,
      usage,
      audit,
      backgroundWork: { state: "pending", count: 1, cleanupConfirmed: false },
    }))
    const run = await createRun(store, {}, single)
    await runner.start("prj_1", run.runID)
    await waitForRun(store, "prj_1", run.runID, (item) => item.status === "blocked")
    await runner.shutdown()
    await newRunner().recoverProject("prj_1")
    const blocked = await waitForRun(store, "prj_1", run.runID, (item) => item.status === "blocked")
    expect(blocked.blocker?.message).toMatch(/background terminal/)
    expect(blocked.steps[0]?.status).toBe("ambiguous")
  })
})

describe("M4 core stabilization", () => {
  const single = `version: 1
name: sample
entry: developer
limits: { max_steps: 3, timeout_seconds: 60, node_timeout_seconds: 30 }
nodes:
  developer: { agent: developer, next: complete }
`
  const twoNodes = `version: 1
name: sample
entry: developer
limits: { max_steps: 4, timeout_seconds: 60, node_timeout_seconds: 30 }
nodes:
  developer: { agent: developer, next: reviewer }
  reviewer: { agent: reviewer, next: complete }
`
  const correction = `version: 1
name: sample
entry: developer
limits: { max_steps: 3, timeout_seconds: 60, node_timeout_seconds: 30, max_result_retries: 1 }
nodes:
  developer: { agent: developer, next: complete }
`
  const report = { outcome: "done", summary: "implemented", feedback: "", evidence: [] }
  const usage = { ...zeroUsage(), input: 11, output: 7, reasoning: 2, complete: true }
  const partial = { ...zeroUsage(), input: 5, complete: false }
  const audit = {
    toolCalls: [{ name: "shell", status: "completed" as const, at: 1_500, mutating: true, nativeID: "item_shell_1" }],
    mutatingToolCalls: 1,
  }
  const runAudit = scopedAudit(audit, "step_000001_a001")
  const turn = (
    turnID: string,
    input: number,
    nativeID = `item_${turnID}`,
    extra: Partial<TurnAccounting["usage"]> = {},
  ): TurnAccounting => ({
    turnID,
    usage: { ...zeroUsage(), input, complete: true, ...extra },
    audit: { toolCalls: [{ name: "shell", status: "completed", at: input, mutating: true, nativeID }], mutatingToolCalls: 1 },
  })

  it("preserves ambiguous usage when the native session becomes unavailable", async () => {
    const { store, native, runner, newRunner } = setup(() => ({ unknownTerminal: true, usage, audit }))
    const run = await createRun(store, {}, single)
    await runner.start("prj_1", run.runID)
    const blocked = await waitForRun(store, "prj_1", run.runID, (item) => item.status === "blocked")
    const session = native.sessions.get(blocked.activeStep!.sessionID)!
    session.behavior = { ...session.behavior, unknownTerminal: true, inspectFails: true }
    await runner.shutdown()
    await newRunner().recoverProject("prj_1")
    const recovered = await waitForRun(store, "prj_1", run.runID, (item) => item.status === "blocked" && item.blocker?.message.includes("could not be inspected") === true)
    const step = await store.getStep("prj_1", run.runID, recovered.steps[0]!.stepID)
    expect(step?.usage).toEqual(usage)
    expect(step?.audit).toEqual(audit)
    expect(recovered.usage).toEqual(usage)
    expect(recovered.audit).toEqual(runAudit)
  })

  it("does not let an incomplete later observation overwrite known interrupted usage", async () => {
    const { store, native, runner, newRunner } = setup(() => ({ outcome: "interrupted", usage, audit }))
    const run = await createRun(store, {}, single)
    await runner.start("prj_1", run.runID)
    const blocked = await waitForRun(store, "prj_1", run.runID, (item) => item.status === "blocked")
    const session = native.sessions.get(blocked.activeStep!.sessionID)!
    session.behavior = { outcome: "interrupted", usage: partial, audit: { toolCalls: [], mutatingToolCalls: 0 } }
    await runner.shutdown()
    await newRunner().recoverProject("prj_1")
    await waitForRun(store, "prj_1", run.runID, (item) => item.status === "blocked" && item.recovery.attempts === 0)
    const step = await store.getStep("prj_1", run.runID, blocked.steps[0]!.stepID)
    expect(step?.usage).toEqual(usage)
    expect(step?.audit).toEqual(audit)
  })

  it("replaces a partial observation with newer complete accounting", async () => {
    const { store, native, runner, newRunner } = setup(() => ({ unknownTerminal: true, usage: partial, audit }))
    const run = await createRun(store, {}, single)
    await runner.start("prj_1", run.runID)
    const blocked = await waitForRun(store, "prj_1", run.runID, (item) => item.status === "blocked")
    const session = native.sessions.get(blocked.activeStep!.sessionID)!
    session.behavior = { unknownTerminal: true, usage, audit }
    await runner.shutdown()
    await newRunner().recoverProject("prj_1")
    const recovered = await waitForRun(store, "prj_1", run.runID, (item) => item.status === "blocked" && item.usage.complete === true && item.usage.input === 11)
    expect(recovered.usage).toEqual(usage)
  })

  it("aggregates all distinct correction turns without duplication", async () => {
    const first = turn("turn_1", 4, "item_turn_1", { output: 2, reasoning: 1 })
    const second = turn("turn_2", 7, "item_turn_2", { output: 5, reasoning: 1 })
    const { store, runner } = setup((_input, callIndex) => callIndex === 1
      ? { turnAccounting: [first], usage: first.usage, audit: first.audit }
      : { report, turnAccounting: [first, second, first], usage, audit })
    const run = await createRun(store, {}, correction)
    await runner.start("prj_1", run.runID)
    const completed = await waitForRun(store, "prj_1", run.runID, (item) => item.status === "completed")
    const step = await store.getStep("prj_1", run.runID, completed.steps[0]!.stepID)
    expect(step?.turnAccounting?.map((item) => item.turnID)).toEqual(["turn_1", "turn_2"])
    expect(step?.turnAccounting?.[0]?.usage.input).toBe(4)
    expect(step?.turnAccounting?.[1]?.usage.input).toBe(7)
    expect(step?.usage).toEqual(usage)
  })

  it("preserves earlier correction-turn accounting when the correction turn is interrupted", async () => {
    const first = turn("turn_1", 4, "item_turn_1", { output: 2, reasoning: 1 })
    const second = turn("turn_2", 7, "item_turn_2", { output: 5, reasoning: 1, complete: false })
    const { store, runner } = setup((_input, callIndex) => callIndex === 1
      ? { turnAccounting: [first], usage: first.usage, audit: first.audit }
      : { outcome: "interrupted", turnAccounting: [second], usage: second.usage, audit: second.audit })
    const run = await createRun(store, {}, correction)
    await runner.start("prj_1", run.runID)
    const blocked = await waitForRun(store, "prj_1", run.runID, (item) => item.status === "blocked")
    const step = await store.getStep("prj_1", run.runID, blocked.steps[0]!.stepID)
    expect(step?.turnAccounting?.map((item) => item.turnID)).toEqual(["turn_1", "turn_2"])
    expect(step?.usage.complete).toBe(false)
    expect(step?.usage.input).toBeGreaterThanOrEqual(4)
  })

  it("scopes identical native item IDs from different steps", async () => {
    const sharedAudit = {
      toolCalls: [{ name: "shell", status: "completed" as const, at: 1_500, mutating: true, nativeID: "item_same" }],
      mutatingToolCalls: 1,
    }
    const { store, runner } = setup(() => ({ report, usage, audit: sharedAudit }))
    const run = await createRun(store, {}, twoNodes)
    await runner.start("prj_1", run.runID)
    const completed = await waitForRun(store, "prj_1", run.runID, (item) => item.status === "completed")
    expect(completed.audit.toolCalls.map((call) => call.nativeID)).toEqual([
      `${completed.steps[0]!.stepID}/item_same`,
      `${completed.steps[1]!.stepID}/item_same`,
    ])
    expect(completed.audit.mutatingToolCalls).toBe(2)
  })

  it("blocks a confirmed retry while background terminals remain active", async () => {
    const background = { state: "pending" as const, count: 1, cleanupConfirmed: false }
    const { store, native, runner } = setup(() => ({ delayMs: 10_000, usage, audit, backgroundWork: background, backgroundWorkOnCancel: background }))
    const run = await createRun(store, {}, single)
    await runner.start("prj_1", run.runID)
    const blocked = await waitForRun(store, "prj_1", run.runID, (item) => item.status === "blocked")
    await expect(runner.resume("prj_1", run.runID, blocked.revision, "retry-background", true))
      .rejects.toThrow(/background terminal/)
    const current = await store.getRun("prj_1", run.runID)
    expect(current?.status).toBe("blocked")
    expect(current?.blocker?.message).toMatch(/background terminal/)
    expect(native.prompts).toHaveLength(1)
  })

  it("allows a confirmed retry after background cleanup succeeds", async () => {
    const background = { state: "pending" as const, count: 1, cleanupConfirmed: false }
    const { store, runner } = setup((_input, callIndex) => callIndex === 1
      ? { delayMs: 10_000, usage: partial, audit, backgroundWork: background, backgroundWorkOnCancel: { state: "none" } }
      : { report, usage, audit })
    const run = await createRun(store, {}, single)
    await runner.start("prj_1", run.runID)
    const blocked = await waitForRun(store, "prj_1", run.runID, (item) => item.status === "blocked")
    await runner.resume("prj_1", run.runID, blocked.revision, "retry-clean", true)
    const completed = await waitForRun(store, "prj_1", run.runID, (item) => item.status === "completed")
    // The abandoned attempt keeps its observed partial usage; the retry adds its own.
    expect(completed.usage).toMatchObject({ input: 16, complete: false })
  })

  it("fails closed when background cleanup fails during a confirmed retry", async () => {
    const { store, runner } = setup(() => ({
      delayMs: 10_000,
      usage,
      audit,
      backgroundWork: { state: "pending", count: 1, cleanupConfirmed: false },
      backgroundWorkOnCancel: { state: "pending", count: 1, cleanupConfirmed: false },
    }))
    const run = await createRun(store, {}, single)
    await runner.start("prj_1", run.runID)
    const blocked = await waitForRun(store, "prj_1", run.runID, (item) => item.status === "blocked")
    await expect(runner.resume("prj_1", run.runID, blocked.revision, "retry-fail-clean", true))
      .rejects.toBeInstanceOf(NotResumableError)
    expect((await store.getRun("prj_1", run.runID))?.status).toBe("blocked")
  })

  it("keeps unknown background activity honest for an unobservable adapter", async () => {
    const { store, native, runner } = setup((_input, callIndex) => callIndex === 1
      ? { outcome: "interrupted", usage, audit, backgroundWork: { state: "unknown" } }
      : { report, usage, audit })
    expect(native.capabilities.security.backgroundWork).toBe("unobservable")
    const run = await createRun(store, {}, single)
    await runner.start("prj_1", run.runID)
    const blocked = await waitForRun(store, "prj_1", run.runID, (item) => item.status === "blocked")
    await runner.resume("prj_1", run.runID, blocked.revision, "retry-unknown", true)
    const completed = await waitForRun(store, "prj_1", run.runID, (item) => item.status === "completed")
    expect(completed.status).toBe("completed")
  })

  it("blocks unknown background activity when the adapter claims it can block it", async () => {
    const { store, runner } = setup(() => ({ report, usage, audit, backgroundWork: { state: "unknown" } }), {
      security: { backgroundWork: "blocked" },
    })
    const run = await createRun(store, {}, single)
    await runner.start("prj_1", run.runID)
    const blocked = await waitForRun(store, "prj_1", run.runID, (item) => item.status === "blocked")
    expect(blocked.blocker?.message).toMatch(/background work state is unknown/)
  })

  it("does not cancel a healthy parallel branch while retrying a background-blocked sibling", async () => {
    const split = `version: 1
name: sample
entry: dispatch
limits: { max_steps: 6, timeout_seconds: 60, node_timeout_seconds: 30 }
nodes:
  dispatch: { fork: [left, right], join: merge }
  left: { agent: developer, next: merge }
  right: { agent: reviewer, next: merge }
  merge: { agent: developer, next: complete }
`
    const { store, native, runner } = setup(({ nodeID }) => nodeID === "left"
      ? {
          delayMs: 10_000,
          usage,
          audit,
          backgroundWork: { state: "pending" as const, count: 1, cleanupConfirmed: false },
          backgroundWorkOnCancel: { state: "pending" as const, count: 1, cleanupConfirmed: false },
        }
      : { delayMs: 60_000, usage, audit })
    const run = await createRun(store, {}, split)
    await runner.start("prj_1", run.runID)
    const blocked = await waitForRun(store, "prj_1", run.runID, (item) => item.blocker?.message.includes("background terminal") === true)
    const right = blocked.activeStep?.nodeID === "right" ? blocked.activeStep : undefined
    const rightSession = Array.from(native.sessions.values()).find((session) => session.agent === "reviewer")
    expect(right ?? rightSession).toBeDefined()
    const rightSessionID = right?.sessionID ?? rightSession!.id
    await expect(runner.resume("prj_1", run.runID, blocked.revision, "retry-parallel", true))
      .rejects.toBeInstanceOf(NotResumableError)
    expect(native.sessions.get(rightSessionID)?.idle).toBeUndefined()
    expect(native.prompts.filter((prompt) => prompt.nodeID === "right")).toHaveLength(1)
  })

  it("does not treat a stale terminal background observation as current", async () => {
    const { store, native, runner, invocations } = setup(() => ({
      report,
      usage,
      audit,
      backgroundWork: { state: "pending", count: 1, cleanupConfirmed: false },
    }))
    const run = await createRun(store, {}, single)
    const session = await native.createSession({ agentRef: "developer", title: "stale", metadata: {} })
    invocations.register({
      runID: run.runID, projectID: "prj_1", stepID: "step_000001_a001", sessionID: session.ref,
      nodeID: "developer", allowedOutcomes: [], attempt: 1, reported: 0,
    })
    await native.submit({ session: session.ref, submission: "msg_stale", text: "work", metadata: {} })
    await new Promise((resolve) => setTimeout(resolve, 20))
    await store.mutateRun("prj_1", run.runID, run.revision, (draft) => {
      draft.stepCount = 1
      draft.activeStep = {
        stepID: "step_000001_a001", stepIndex: 1, attempt: 1, nodeID: "developer", agentID: "developer",
        sessionID: session.ref, promptMessageID: "msg_stale", phase: "prompted", startedAt: 1_000,
        promptedAt: 99_999, resultAttempts: 0,
      }
      draft.execution = {
        branches: [{ id: "root", workflowID: "sample", nodeID: "developer", calls: [], previous: [], active: draft.activeStep }],
        joins: {}, enteredForks: [], nextFork: 1, nextStep: 2,
      }
    })
    await runner.start("prj_1", run.runID)
    await new Promise((resolve) => setTimeout(resolve, 120))
    const current = await store.getRun("prj_1", run.runID)
    expect(current?.status).toBe("running")
    expect(current?.blocker).toBeNull()
  })

  it("records cancellation request, acceptance and confirmed termination separately", async () => {
    const { store, runner } = setup(() => ({ delayMs: 10_000, usage, audit }))
    const run = await createRun(store, {}, single)
    await runner.start("prj_1", run.runID)
    const active = await waitForRun(store, "prj_1", run.runID, (item) => item.activeStep !== null)
    await runner.cancel("prj_1", run.runID, active.revision, "cancel-confirmed")
    const cancelled = await store.getRun("prj_1", run.runID)
    const step = await store.getStep("prj_1", run.runID, active.activeStep!.stepID)
    expect(cancelled?.status).toBe("cancelled")
    expect(cancelled?.cancel).toMatchObject({ interruptAccepted: true, nativeStopConfirmed: true })
    expect(step).toMatchObject({ status: "interrupted", usage, audit })
    expect(cancelled?.execution?.branches).toEqual([])
  })

  it("keeps uncontrolled native execution visible when cancellation is accepted but work continues", async () => {
    const { store, runner } = setup(() => ({ delayMs: 10_000, usage, audit }), { cancelAcceptedWithoutStopping: true })
    const run = await createRun(store, {}, single)
    await runner.start("prj_1", run.runID)
    const active = await waitForRun(store, "prj_1", run.runID, (item) => item.activeStep !== null)
    await runner.cancel("prj_1", run.runID, active.revision, "cancel-unconfirmed")
    const cancelled = await store.getRun("prj_1", run.runID)
    const step = await store.getStep("prj_1", run.runID, active.activeStep!.stepID)
    expect(cancelled?.status).toBe("cancelled")
    expect(cancelled?.cancel).toMatchObject({ interruptAccepted: true, nativeStopConfirmed: false })
    expect(cancelled?.activeStep?.sessionID).toBe(active.activeStep!.sessionID)
    expect(cancelled?.blocker?.message).toMatch(/could not be confirmed stopped/)
    expect(step).toMatchObject({ status: "ambiguous", error: { code: "native_cleanup_unconfirmed" }, usage, audit })
  })

  it("keeps uncontrolled execution visible when cancellation is rejected", async () => {
    const { store, runner } = setup(() => ({ delayMs: 10_000, usage, audit }), { cancelFails: true })
    const run = await createRun(store, {}, single)
    await runner.start("prj_1", run.runID)
    const active = await waitForRun(store, "prj_1", run.runID, (item) => item.activeStep !== null)
    await runner.cancel("prj_1", run.runID, active.revision, "cancel-rejected")
    const cancelled = await store.getRun("prj_1", run.runID)
    const step = await store.getStep("prj_1", run.runID, active.activeStep!.stepID)
    expect(cancelled?.cancel).toMatchObject({ interruptAccepted: false, nativeStopConfirmed: false })
    expect(step).toMatchObject({ status: "ambiguous", error: { code: "native_cleanup_unconfirmed" } })
  })

  it("keeps uncontrolled execution visible when post-cancel inspection is unavailable", async () => {
    const { store, runner } = setup(() => ({ delayMs: 10_000, usage, audit }), { inspectFailsAfterCancel: true })
    const run = await createRun(store, {}, single)
    await runner.start("prj_1", run.runID)
    const active = await waitForRun(store, "prj_1", run.runID, (item) => item.activeStep !== null)
    await runner.cancel("prj_1", run.runID, active.revision, "cancel-unavailable")
    const cancelled = await store.getRun("prj_1", run.runID)
    const step = await store.getStep("prj_1", run.runID, active.activeStep!.stepID)
    expect(cancelled?.cancel).toMatchObject({ interruptAccepted: true, nativeStopConfirmed: false })
    expect(step).toMatchObject({ status: "ambiguous", error: { code: "native_cleanup_unconfirmed" }, usage, audit })
    expect(cancelled?.activeStep).not.toBeNull()
  })

  it("reconciles native completion that races cancellation without advancing the graph", async () => {
    const { store, native, runner } = setup(() => ({ delayMs: 10_000, completeOnCancel: report, usage, audit }))
    const run = await createRun(store, {}, single)
    await runner.start("prj_1", run.runID)
    const active = await waitForRun(store, "prj_1", run.runID, (item) => item.activeStep !== null)
    await runner.cancel("prj_1", run.runID, active.revision, "cancel-complete-race")
    const cancelled = await store.getRun("prj_1", run.runID)
    const step = await store.getStep("prj_1", run.runID, active.activeStep!.stepID)
    expect(cancelled?.status).toBe("cancelled")
    expect(cancelled?.nextNode).toBeNull()
    expect(step).toMatchObject({ status: "completed", result: report, usage, audit })
    expect(native.prompts).toHaveLength(1)
  })

  it("rejects a late canonical report after cancellation without resuming the run", async () => {
    const { store, native, runner } = setup(() => ({ delayMs: 10_000, report, usage, audit }))
    const run = await createRun(store, {}, single)
    await runner.start("prj_1", run.runID)
    const active = await waitForRun(store, "prj_1", run.runID, (item) => item.activeStep !== null)
    await runner.cancel("prj_1", run.runID, active.revision, "cancel-late-report")
    native.release(active.activeStep!.sessionID)
    await new Promise((resolve) => setTimeout(resolve, 50))
    const current = await store.getRun("prj_1", run.runID)
    expect(current?.status).toBe("cancelled")
    expect(await store.getReport("prj_1", run.runID, active.activeStep!.stepID)).toBeUndefined()
    expect(current?.steps).toHaveLength(1)
  })

  it("preserves uncertain cleanup on run timeout", async () => {
    const { store, runner } = setup(() => ({ delayMs: 10_000, usage, audit }), { cancelAcceptedWithoutStopping: true })
    const run = await createRun(store, {}, single)
    await runner.start("prj_1", run.runID)
    const active = await waitForRun(store, "prj_1", run.runID, (item) => item.activeStep !== null)
    await store.mutateRun("prj_1", run.runID, active.revision, (draft) => { draft.deadlineAt = 0 })
    const failed = await waitForRun(store, "prj_1", run.runID, (item) => item.status === "failed")
    const step = await store.getStep("prj_1", run.runID, failed.steps[0]!.stepID)
    expect(failed.failure?.code).toBe("run_timeout")
    expect(failed.activeStep).not.toBeNull()
    expect(step).toMatchObject({ status: "ambiguous", error: { code: "native_cleanup_unconfirmed" }, usage, audit })
  })

  it("preserves uncertain cleanup on node timeout", async () => {
    const timed = single.replace("node_timeout_seconds: 30", "node_timeout_seconds: 1")
    const { store, runner } = setup(() => ({ delayMs: 10_000, usage, audit }), { cancelAcceptedWithoutStopping: true })
    const run = await createRun(store, {}, timed)
    await runner.start("prj_1", run.runID)
    const active = await waitForRun(store, "prj_1", run.runID, (item) => item.activeStep !== null)
    await store.mutateRun("prj_1", run.runID, active.revision, (draft) => {
      draft.execution!.branches[0]!.active!.startedAt = 0
    })
    const blocked = await waitForRun(store, "prj_1", run.runID, (item) => item.status === "blocked")
    const step = await store.getStep("prj_1", run.runID, blocked.steps[0]!.stepID)
    expect(blocked.failure).toBeNull()
    expect(blocked.blocker?.type).toBe("ambiguous_node")
    expect(step).toMatchObject({ status: "ambiguous", usage, audit })
  })

  it("preserves accounting for a failed branch while cancelling its sibling", async () => {
    const split = `version: 1
name: sample
entry: dispatch
limits: { max_steps: 6, timeout_seconds: 60, node_timeout_seconds: 30 }
nodes:
  dispatch: { fork: [left, right], join: merge }
  left: { agent: developer, next: merge }
  right: { agent: reviewer, next: merge }
  merge: { agent: developer, next: complete }
`
    const { store, runner } = setup(({ nodeID }) => nodeID === "right"
      ? { delayMs: 10_000, usage, audit }
      : { outcome: "failed", usage, audit })
    const run = await createRun(store, {}, split)
    await runner.start("prj_1", run.runID)
    const failed = await waitForRun(store, "prj_1", run.runID, (item) => item.status === "failed")
    const left = await store.getStep("prj_1", run.runID, failed.steps.find((step) => step.nodeID === "left")!.stepID)
    const right = await store.getStep("prj_1", run.runID, failed.steps.find((step) => step.nodeID === "right")!.stepID)
    expect(left?.status).toBe("failed")
    expect(right?.status).toBe("interrupted")
    expect(left?.usage).toEqual(usage)
    expect(right?.usage).toEqual(usage)
  })

  it("reconciles an accepted stop after restart without reissuing it or duplicating accounting", async () => {
    const { store, native, runner, newRunner } = setup(() => ({ delayMs: 10_000, usage, audit }), { cancelAcceptedWithoutStopping: true })
    const run = await createRun(store, {}, single)
    await runner.start("prj_1", run.runID)
    const active = await waitForRun(store, "prj_1", run.runID, (item) => item.activeStep !== null)
    await runner.cancel("prj_1", run.runID, active.revision, "cancel-restart")
    const before = await store.getRun("prj_1", run.runID)
    expect(before?.cancel?.nativeStopConfirmed).toBe(false)
    const session = native.sessions.get(active.activeStep!.sessionID)!
    session.behavior = { ...session.behavior, outcome: "interrupted" }
    await runner.shutdown()
    native.release(active.activeStep!.sessionID)
    await newRunner().recoverProject("prj_1")
    const after = await waitForRun(store, "prj_1", run.runID, (item) => item.status === "cancelled" && item.cancel?.nativeStopConfirmed === true)
    expect(after.usage).toEqual(usage)
    expect(after.audit).toEqual(runAudit)
    expect(after.activeStep).toBeNull()
    expect(native.cancelled.filter((id) => id === active.activeStep!.sessionID)).toHaveLength(1)
    const steps = await store.listSteps("prj_1", run.runID)
    expect(steps).toHaveLength(1)
  })
})

const parallel = `version: 1
name: sample
entry: dispatch
limits: { max_steps: 12 }
nodes:
  dispatch: { fork: [left, right], join: merge }
  left: { agent: developer, next: merge }
  right: { agent: reviewer, next: followup }
  followup: { agent: reviewer, next: merge }
  merge:
    agent: developer
    routes: { again: dispatch, done: complete }
`

describe("parallel workflow checkpoints", () => {
  it("applies simultaneous sibling observations without losing either branch", async () => {
    const { store, runner } = setup(({ nodeID }) => ({
      report: { outcome: "done", summary: nodeID, feedback: "", evidence: [] },
    }))
    const run = await createRun(store, {}, parallel)
    await runner.start("prj_1", run.runID)
    const final = await waitForRun(store, "prj_1", run.runID, (item) => item.status === "completed")
    expect(final.steps.map((step) => step.nodeID)).toEqual(["left", "right", "followup", "merge"])
    expect(final.steps.every((step) => step.status === "completed")).toBe(true)
    expect(new Set(final.steps.map((step) => step.stepID)).size).toBe(4)
  })

  it("runs overlapping sessions, lets a sibling progress while blocked, and joins once per fork invocation", async () => {
    const { store, native, runner } = setup(({ nodeID }, count) => ({
      pendingPermission: count === 1 && (nodeID === "left" || nodeID === "right"),
      report: { outcome: nodeID === "merge" && count === 1 ? "again" : "done", summary: nodeID, feedback: "", evidence: [] },
    }))
    const run = await createRun(store, {}, parallel)
    await runner.start("prj_1", run.runID)
    const waiting = await waitForRun(store, "prj_1", run.runID, (item) => item.pendingPermissions.length === 2)
    const steps = activeSteps(waiting)
    expect(steps.map((step) => step.nodeID)).toEqual(["left", "right"])
    expect(buildRunGraph(waiting).nodes.filter((node) => node.state === "active").map((node) => node.nodeID)).toEqual(["left", "right"])
    native.release(steps[1]!.sessionID)

    const arrived = await waitForRun(store, "prj_1", run.runID, (item) => item.status === "blocked" && item.steps.some((step) => step.nodeID === "followup"))
    expect(arrived.steps.map((step) => step.nodeID)).toEqual(["right", "followup"])
    expect(native.prompts.some((prompt) => prompt.nodeID === "merge")).toBe(false)
    native.release(steps[0]!.sessionID)

    const final = await waitForRun(store, "prj_1", run.runID, (item) => item.status === "completed")
    const joins = native.prompts.filter((prompt) => prompt.nodeID === "merge")
    expect(joins).toHaveLength(2)
    expect(joins[0]!.text).toMatch(/<summary>left<\/summary>[\s\S]*<summary>followup<\/summary>/)
    expect(native.prompts.find((prompt) => prompt.nodeID === "followup")!.text).not.toContain("<summary>left</summary>")
    expect(final.stepCount).toBe(8)
    expect(new Set(final.steps.map((step) => step.stepID)).size).toBe(8)
  })

  it("holds a join until a human branch decides", async () => {
    const workflow = `version: 1
name: sample
entry: dispatch
limits: { max_steps: 8, timeout_seconds: 60 }
nodes:
  dispatch: { fork: [review, approve], join: merge }
  review: { agent: reviewer, next: merge }
  approve: { human: true, routes: { approved: merge } }
  merge: { agent: developer, routes: { done: complete } }
`
    const { store, native, runner } = setup(({ nodeID }) => ({
      report: { outcome: nodeID === "merge" ? "done" : "approved", summary: nodeID, feedback: "", evidence: [] },
    }))
    const run = await createRun(store, {}, workflow)
    await runner.start("prj_1", run.runID)
    const waiting = await waitForRun(store, "prj_1", run.runID, (item) => item.blocker?.type === "human_input")
    expect(waiting.blocker).toMatchObject({ nodeID: "approve", outcomes: ["approved"] })
    expect(native.prompts.map((prompt) => prompt.nodeID)).toEqual(["review"])

    await runner.respond("prj_1", run.runID, waiting.revision, "human-approve", {
      outcome: "approved",
      summary: "approved by human",
    })
    const final = await waitForRun(store, "prj_1", run.runID, (item) => item.status === "completed")
    expect(final.stepCount).toBe(3)
    expect(final.steps.map((step) => step.nodeID)).toEqual(["review", "approve", "merge"])
    expect(native.prompts.at(-1)?.text).toMatch(/<summary>review<\/summary>[\s\S]*<summary>approved by human<\/summary>/)
  })

  it("routes an explicit fail after a parallel join without interrupting completed branches", async () => {
    const workflow = `version: 1
name: sample
entry: dispatch
limits: { max_steps: 6, timeout_seconds: 60 }
nodes:
  dispatch: { fork: [left, right], join: merge }
  left: { agent: developer, next: merge }
  right: { agent: reviewer, next: merge }
  merge: { agent: developer, routes: { done: fail } }
`
    const { store, runner } = setup(({ nodeID }) => ({
      report: { outcome: nodeID === "merge" ? "done" : "accepted", summary: nodeID, feedback: "", evidence: [] },
    }))
    const run = await createRun(store, {}, workflow)
    await runner.start("prj_1", run.runID)
    const failed = await waitForRun(store, "prj_1", run.runID, (item) => item.status === "failed")
    expect(failed.failure).toMatchObject({ code: "workflow_failed", nodeID: "merge" })
    expect(failed.steps.map((step) => step.nodeID).sort()).toEqual(["left", "merge", "right"])
    expect(failed.steps.every((step) => step.status === "completed")).toBe(true)
    expect(failed.cancel).toBeNull()
  })

  it("restores a partial join after restart without admitting completed steps again", async () => {
    const { store, native, runner, newRunner } = setup(({ nodeID }) => ({
      pendingPermission: nodeID === "left",
      report: { outcome: "done", summary: nodeID, feedback: "", evidence: [] },
    }))
    const run = await createRun(store, {}, parallel)
    await runner.start("prj_1", run.runID)
    const before = await waitForRun(store, "prj_1", run.runID, (item) => item.status === "blocked" && item.steps.length === 2)
    await runner.shutdown()
    native.release(before.activeStep!.sessionID)

    await newRunner().recoverProject("prj_1", run.project.canonical)
    const final = await waitForRun(store, "prj_1", run.runID, (item) => item.status === "completed")
    expect(final.recovery.attempts).toBe(0)
    expect(final.usage.input).toBe(40)
    expect(native.prompts.map((prompt) => prompt.nodeID)).toEqual(["left", "right", "followup", "merge"])
  })

  it("drains admitted siblings on pause and cancels every live session", async () => {
    const { store, native, runner } = setup(({ nodeID }) => ({
      pendingPermission: nodeID === "left" || nodeID === "right",
      report: { outcome: "done", summary: nodeID, feedback: "", evidence: [] },
    }))
    const run = await createRun(store, {}, parallel)
    await runner.start("prj_1", run.runID)
    const waiting = await waitForRun(store, "prj_1", run.runID, (item) => item.pendingPermissions.length === 2)
    const steps = activeSteps(waiting)
    expect((await runner.pause("prj_1", run.runID, waiting.revision, "pause")).status).toBe("pausing")
    for (const step of steps) native.release(step.sessionID)
    const paused = await waitForRun(store, "prj_1", run.runID, (item) => item.status === "paused")
    expect(native.prompts.map((prompt) => prompt.nodeID)).toEqual(["left", "right"])
    expect(paused.nextNode).toBe("followup")
    await runner.resume("prj_1", run.runID, paused.revision, "resume", false)
    await waitForRun(store, "prj_1", run.runID, (item) => item.status === "completed")

    const another = await createRun(store, { runID: "run_parallel_cancel" }, parallel)
    await runner.start("prj_1", another.runID)
    const active = await waitForRun(store, "prj_1", another.runID, (item) => item.pendingPermissions.length === 2)
    const cancelled = await runner.cancel("prj_1", another.runID, active.revision, "cancel")
    expect(cancelled.status).toBe("cancelled")
    expect(cancelled.cancel?.interruptAccepted).toBe(true)
    expect(cancelled.steps.map((step) => step.status)).toEqual(["interrupted", "interrupted"])
    expect(activeSteps(cancelled)).toEqual([])
  })

  it("reserves unique steps under contention and enforces the root budget", async () => {
    const { store, native, runner } = setup(({ nodeID }) => ({
      report: { outcome: "done", summary: nodeID, feedback: "", evidence: [] },
    }))
    const workflow = parallel.replace("max_steps: 12", "max_steps: 3")
      .replace("left: { agent: developer, next: merge }", "left: { agent: developer, next: polish }\n  polish: { agent: developer, next: merge }")
    const run = await createRun(store, {}, workflow)
    await runner.start("prj_1", run.runID)
    const failed = await waitForRun(store, "prj_1", run.runID, (item) => item.status === "failed")
    expect(failed.failure?.code).toBe("max_steps_exhausted")
    expect(failed.stepCount).toBe(3)
    expect(native.prompts).toHaveLength(3)
    expect(new Set(native.prompts.map((prompt) => prompt.stepID)).size).toBe(3)
  })

  it("retries only the ambiguous branch while another branch is live", async () => {
    const { store, native, runner } = setup(({ nodeID }, count) => ({
      ...(nodeID === "left" && count === 1
        ? { outcome: "interrupted" }
        : { report: { outcome: "done", summary: nodeID, feedback: "", evidence: [] } }),
      delayMs: nodeID === "right" ? 500 : 0,
    }))
    const run = await createRun(store, {}, parallel)
    await runner.start("prj_1", run.runID)
    const blocked = await waitForRun(store, "prj_1", run.runID, (item) => item.blocker?.type === "node_interrupted")
    expect(blocked.status).toBe("running")
    await expect(runner.resume("prj_1", run.runID, blocked.revision, "resume", false)).rejects.toMatchObject({
      name: "AmbiguousResumeError",
    })
    await runner.resume("prj_1", run.runID, blocked.revision, "resume", true)
    const final = await waitForRun(store, "prj_1", run.runID, (item) => item.status === "completed")
    expect(final.steps.map((step) => step.status)).toContain("abandoned")
    expect(native.prompts.filter((prompt) => prompt.nodeID === "left")).toHaveLength(2)
    expect(native.prompts.filter((prompt) => prompt.nodeID === "right")).toHaveLength(1)
  })
})

it("recovers an unlocked run immediately and retries another run's lingering lock", async () => {
  const { store, native, locks, runner } = setup(() => ({
    report: { outcome: "done", summary: "done", feedback: "", evidence: [] },
  }))
  const workflow = `version: 1
name: sample
entry: task
limits: { max_steps: 1 }
nodes:
  task: { agent: developer, next: complete }
`
  const first = await createRun(store, {}, workflow)
  const second = await createRun(store, { runID: "run_busy_recovery", project: first.project }, workflow)
  const stale = await locks.acquire("prj_1", first.project.canonical, second.runID)
  try {
    await runner.recoverProject("prj_1", first.project.canonical)
    await waitForRun(store, "prj_1", first.runID, (item) => item.status === "completed")
    expect(native.prompts).toHaveLength(1)
  } finally {
    await stale.release()
  }
  await waitForRun(store, "prj_1", second.runID, (item) => item.status === "completed")
  expect(native.prompts).toHaveLength(2)
})

it("joins nested forks within a branch before admitting the outer join", async () => {
  const { store, native, runner } = setup(({ nodeID }) => ({
    report: { outcome: "done", summary: nodeID, feedback: "", evidence: [] },
  }))
  const workflow = `version: 1
name: sample
entry: outer
limits: { max_steps: 5 }
nodes:
  outer: { fork: [inner, security], join: publish }
  inner: { fork: [left, right], join: merge }
  left: { agent: developer, next: merge }
  right: { agent: reviewer, next: merge }
  merge: { agent: developer, next: publish }
  security: { agent: reviewer, next: publish }
  publish: { agent: reviewer, next: complete }
`
  const run = await createRun(store, {}, workflow)
  await runner.start("prj_1", run.runID)
  const final = await waitForRun(store, "prj_1", run.runID, (item) => item.status === "completed")
  expect(final.stepCount).toBe(5)
  expect(native.prompts.map((prompt) => prompt.nodeID)).toEqual(["left", "right", "security", "merge", "publish"])
  expect(native.prompts.at(-1)?.text).toMatch(/<summary>merge<\/summary>[\s\S]*<summary>security<\/summary>/)
})

it("finalizes the run scope when a workflow completes", async () => {
  const { store, native, runner } = setup((input, callIndex) => {
    if (input.agent === "developer") return { report: { outcome: "done", summary: "implemented", feedback: "", evidence: [] } }
    return { report: { outcome: callIndex === 1 ? "changes_requested" : "approved", summary: "ok", feedback: "", evidence: [] } }
  })
  const run = await createRun(store)
  await runner.start("prj_1", run.runID)
  const final = await waitForRun(store, "prj_1", run.runID, (item) => item.status === "completed")
  expect(final.runSessionID).not.toBeNull()
  await expect.poll(() => native.cancelled.includes(final.runSessionID!)).toBe(true)
})

it("finalizes the run scope when a workflow fails", async () => {
  const { store, native, runner } = setup(() => ({ report: { outcome: "again", summary: "same", feedback: "", evidence: [] } }))
  const workflow = `version: 1
name: sample
entry: loop
limits: { max_steps: 3, timeout_seconds: 60, max_repeat_transitions: 10 }
nodes:
  loop:
    agent: developer
    routes: { again: loop, done: complete }
`
  const run = await createRun(store, {}, workflow)
  await runner.start("prj_1", run.runID)
  const final = await waitForRun(store, "prj_1", run.runID, (item) => item.status === "failed")
  await expect.poll(() => native.cancelled.includes(final.runSessionID!)).toBe(true)
})

it("finalizes the run scope when a workflow is cancelled", async () => {
  const { store, native, runner } = setup(() => ({ delayMs: 10_000 }))
  const run = await createRun(store)
  await runner.start("prj_1", run.runID)
  const active = await waitForRun(store, "prj_1", run.runID, (item) => activeSteps(item).length > 0)
  await runner.cancel("prj_1", run.runID, active.revision, "cancel-run-scope")
  const final = await waitForRun(store, "prj_1", run.runID, (item) => item.status === "cancelled")
  await expect.poll(() => native.cancelled.includes(final.runSessionID!)).toBe(true)
})

it("finalizes a settled run once after a stale ownership lock expires", async () => {
  const { store, native, runner } = setup(() => ({}))
  const scope = await native.createRunScope({ title: "settled", metadata: {} })
  const run = await createRun(store, { status: "completed", completedAt: 2_000, runSessionID: scope.ref })
  const lockBase = join(tmpdir(), "opencode-flowgraph", "locks")
  const key = sha256(`${run.project.id}\u0000${run.project.canonical}\u0000${run.runID}`).slice(0, 40)
  const lock = join(lockBase, `${key}.lock`)
  await mkdir(lockBase, { recursive: true })
  await mkdir(lock)
  try {
    await Promise.all([runner.recoverProject("prj_1"), runner.recoverProject("prj_1")])
    expect(native.cancelled).toEqual([])
    const stale = new Date(Date.now() - 180_000)
    await utimes(lock, stale, stale)
    await expect.poll(() => native.cancelled, { timeout: 3_000 }).toEqual([scope.ref])
    await runner.recoverProject("prj_1")
    expect(native.cancelled).toEqual([scope.ref])
    expect(native.prompts).toEqual([])
  } finally {
    await rm(lock, { recursive: true, force: true })
  }
})

it("settles the grouping session while review is waiting, preserving the resumable run", async () => {
  const { store, native, runner } = setup(() => ({
    report: { outcome: "done", summary: "implemented", feedback: "", evidence: [] },
  }))
  const workflow = `version: 1
name: sample
entry: implementation
limits: { max_steps: 3 }
nodes:
  implementation: { agent: developer, next: review }
  review: { human: true, routes: { approved: complete } }
`
  const run = await createRun(store, {}, workflow)
  await runner.start("prj_1", run.runID)
  const waiting = await waitForRun(store, "prj_1", run.runID, (item) => item.blocker?.type === "human_input")
  await expect.poll(() => native.cancelled.includes(waiting.runSessionID!)).toBe(true)
  expect(native.cancelled).not.toContain(waiting.steps[0]!.sessionID)
  await runner.respond("prj_1", run.runID, waiting.revision, "approved", { outcome: "approved" })
  const completed = await waitForRun(store, "prj_1", run.runID, (item) => item.status === "completed")
  expect(completed.runSessionID).toBe(waiting.runSessionID)
  expect(native.prompts).toHaveLength(1)
})

it("recovers runs only from the mounted location when worktrees share project storage", async () => {
  const { store, native, runner } = setup(({ agent }) => ({
    report: { outcome: agent === "developer" ? "done" : "approved", summary: "work", feedback: "", evidence: [] },
  }))
  const project = { id: "prj_1", canonical: "/tmp/flowgraph-shared-project" }
  const first = await createRun(store, { runID: "run_first", project: { ...project, directory: "/tmp/first-worktree" } })
  const second = await createRun(store, { runID: "run_second", project: { ...project, directory: "/tmp/second-worktree" } })
  await runner.recoverProject(project.id, project.canonical, first.project.directory)
  await waitForRun(store, project.id, first.runID, (run) => run.status === "completed")

  expect(native.prompts).toHaveLength(2)
  expect(await store.getRun(project.id, second.runID)).toEqual(second)
})

describe("prompt advancement from confirmed completion", () => {
  const slowPoll = { pollIntervalMs: 60_000, recoveryGraceMs: 50 }
  const report = (outcome: string, summary: string) => ({ outcome, summary, feedback: "", evidence: [] })

  it("advances normal and rework routes without waiting for the fallback poll interval", async () => {
    const { store, native, runner } = setup(
      ({ agent }, callIndex) => ({
        report: agent === "developer"
          ? report("done", "implemented")
          : report(callIndex === 1 ? "changes_requested" : "approved", callIndex === 1 ? "fix it" : "approved"),
      }),
      { notifications: true },
      slowPoll,
    )
    const run = await createRun(store)
    await runner.start("prj_1", run.runID)
    const final = await waitForRun(store, "prj_1", run.runID, (item) => item.status === "completed")
    expect(final.steps.map((step) => step.nodeID)).toEqual(["developer", "reviewer", "developer", "reviewer"])
    expect(native.prompts.map((prompt) => prompt.agent)).toEqual(["developer", "reviewer", "developer", "reviewer"])
  })

  it("does not dispatch when a report arrives before the provider confirms completion", async () => {
    const { store, native, intake, runner } = setup(
      ({ agent }) => agent === "developer"
        ? { delayMs: 60_000 }
        : { report: report("approved", "approved") },
      { notifications: true },
      slowPoll,
    )
    const run = await createRun(store)
    await runner.start("prj_1", run.runID)
    const active = await waitForRun(store, "prj_1", run.runID, (item) => item.activeStep?.phase === "prompted")
    const sessionID = active.activeStep!.sessionID
    await intake.submit({
      session: sessionID,
      messageRef: "msg_early",
      toolCallRef: "call_early",
      result: report("done", "early report"),
    })
    expect(await store.getReport("prj_1", run.runID, active.activeStep!.stepID)).toBeDefined()
    native.emitSessionChange(sessionID)
    native.emitSessionChange(sessionID)
    await new Promise((resolve) => setTimeout(resolve, 80))
    const early = (await store.getRun("prj_1", run.runID))!
    expect(early.status).toBe("running")
    expect(early.steps).toEqual([])
    expect(early.activeStep?.nodeID).toBe("developer")
    expect(native.prompts).toHaveLength(1)

    native.release(sessionID)
    const final = await waitForRun(store, "prj_1", run.runID, (item) => item.status === "completed")
    expect(final.steps.map((step) => step.nodeID)).toEqual(["developer", "reviewer"])
    expect(native.prompts.map((prompt) => prompt.nodeID)).toEqual(["developer", "reviewer"])
  })

  it("ignores duplicate and late session notifications without duplicating steps or prompts", async () => {
    const { store, native, runner } = setup(
      ({ agent }) => agent === "developer"
        ? { report: report("done", "implemented") }
        : { delayMs: 60_000, report: report("approved", "approved") },
      { notifications: true },
      slowPoll,
    )
    const run = await createRun(store)
    await runner.start("prj_1", run.runID)
    await waitForRun(store, "prj_1", run.runID, (item) => item.steps.length === 1 && item.activeStep?.nodeID === "reviewer")
    const developerSession = native.prompts[0]!.sessionID
    const reviewerSession = native.prompts[1]!.sessionID
    for (let index = 0; index < 5; index += 1) {
      native.emitSessionChange(developerSession)
      native.emitSessionChange(reviewerSession)
    }
    await new Promise((resolve) => setTimeout(resolve, 60))
    const mid = (await store.getRun("prj_1", run.runID))!
    expect(mid.steps).toHaveLength(1)
    expect(mid.activeStep?.nodeID).toBe("reviewer")
    expect(native.prompts).toHaveLength(2)

    native.release(reviewerSession)
    const final = await waitForRun(store, "prj_1", run.runID, (item) => item.status === "completed")
    expect(final.steps.map((step) => step.nodeID)).toEqual(["developer", "reviewer"])
    expect(native.prompts).toHaveLength(2)

    native.emitSessionChange(developerSession)
    native.emitSessionChange(reviewerSession)
    await new Promise((resolve) => setTimeout(resolve, 60))
    const after = (await store.getRun("prj_1", run.runID))!
    expect(after.status).toBe("completed")
    expect(after.steps).toHaveLength(2)
    expect(native.prompts).toHaveLength(2)
  })

  it("dispatches the successor promptly when a timeout-reconciled completion is confirmed", async () => {
    const workflow = `version: 1
name: sample
entry: developer
limits: { max_steps: 4, timeout_seconds: 60, node_timeout_seconds: 1 }
nodes:
  developer: { agent: developer, next: reviewer }
  reviewer: { agent: reviewer, next: complete }
`
    const { store, native, runner } = setup(
      ({ agent }) => agent === "developer"
        ? { delayMs: 60_000, completeOnCancel: report("done", "completed during timeout") }
        : { report: report("done", "reviewed") },
      { notifications: true },
      slowPoll,
    )
    const run = await createRun(store, {}, workflow)
    await runner.start("prj_1", run.runID)
    const active = await waitForRun(store, "prj_1", run.runID, (item) => item.activeStep?.phase === "prompted")
    const sessionID = active.activeStep!.sessionID
    await store.mutateRun("prj_1", run.runID, active.revision, (draft) => {
      draft.execution!.branches[0]!.active!.startedAt = 0
    })
    native.emitSessionChange(sessionID)
    const final = await waitForRun(store, "prj_1", run.runID, (item) => item.status === "completed")
    expect(final.steps.map((step) => step.nodeID)).toEqual(["developer", "reviewer"])
    expect(native.prompts.map((prompt) => prompt.nodeID)).toEqual(["developer", "reviewer"])
    expect(native.prompts).toHaveLength(2)
  })

  it("does not dispatch another node after a terminal outcome", async () => {
    const workflow = `version: 1
name: sample
entry: developer
limits: { max_steps: 2, timeout_seconds: 60 }
nodes:
  developer: { agent: developer, next: complete }
`
    const { store, native, runner } = setup(
      () => ({ report: report("done", "done") }),
      { notifications: true },
      slowPoll,
    )
    const run = await createRun(store, {}, workflow)
    await runner.start("prj_1", run.runID)
    const final = await waitForRun(store, "prj_1", run.runID, (item) => item.status === "completed")
    expect(final.steps).toHaveLength(1)
    expect(native.prompts).toHaveLength(1)
    native.emitSessionChange(native.prompts[0]!.sessionID)
    await new Promise((resolve) => setTimeout(resolve, 60))
    const after = (await store.getRun("prj_1", run.runID))!
    expect(after.status).toBe("completed")
    expect(after.steps).toHaveLength(1)
    expect(native.prompts).toHaveLength(1)
  })

  it("resumes a durable completed-step route checkpoint and admits the successor exactly once", async () => {
    const { store, native, newRunner } = setup(
      ({ agent }) => ({ report: report(agent === "developer" ? "done" : "approved", "work") }),
      { notifications: true },
      slowPoll,
    )
    const workflow = parseWorkflowSource(source, { workflowID: "sample" }).workflow!
    const stepID = "step_000001_a001"
    const completedAt = 1_100
    const run = await createRun(store, {
      workflowSnapshot: workflow,
      status: "running",
      stepCount: 1,
      currentNode: "reviewer",
      nextNode: "reviewer",
      activeStep: null,
      lastStep: {
        stepID,
        seq: 1,
        nodeID: "developer",
        outcome: "done",
        status: "completed",
        sessionID: "sess_previous",
        startedAt: 1_000,
        completedAt,
      },
      steps: [{
        stepID,
        seq: 1,
        nodeID: "developer",
        outcome: "done",
        status: "completed",
        sessionID: "sess_previous",
        startedAt: 1_000,
        completedAt,
      }],
      runSessionID: null,
    })
    await store.putStep("prj_1", {
      schemaVersion: 1,
      runID: run.runID,
      stepID,
      seq: 1,
      nodeID: "developer",
      agentID: "developer",
      sessionID: "sess_previous",
      promptMessageID: "msg_previous",
      attempt: 1,
      status: "completed",
      nativeOutcome: "succeeded",
      result: report("done", "durable completion"),
      usage: zeroUsage(),
      audit: { toolCalls: [], mutatingToolCalls: 0 },
      startedAt: 1_000,
      completedAt,
    })

    const fresh = newRunner()
    await fresh.recoverProject("prj_1")
    const final = await waitForRun(store, "prj_1", run.runID, (item) => item.status === "completed")
    expect(final.steps.map((step) => step.nodeID)).toEqual(["developer", "reviewer"])
    expect(native.prompts.map((prompt) => prompt.nodeID)).toEqual(["reviewer"])
    expect(native.prompts).toHaveLength(1)

    await fresh.recoverProject("prj_1")
    native.emitSessionChange(native.prompts[0]!.sessionID)
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(native.prompts).toHaveLength(1)
    expect((await store.getRun("prj_1", run.runID))?.steps).toHaveLength(2)
  })
})
