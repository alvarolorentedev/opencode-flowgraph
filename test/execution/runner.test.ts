import { afterEach, describe, expect, it } from "vitest"
import { WorkflowStore } from "../../src/state/store.js"
import { RunLockManager } from "../../src/state/concurrency.js"
import { createInvocationRegistry, ReportIntake } from "../../src/execution/report-intake.js"
import {
  AmbiguousResumeError,
  NotResumableError,
  PermissionPendingError,
  WorkflowRunner,
  type RunUpdatedPayload,
} from "../../src/execution/runner.js"
import { FakeHarness, type Behavior, type FakeHarnessOptions } from "../fixtures/fake-harness.js"
import { MemoryStorage, makeRunRecord, source, waitForRun } from "../fixtures/memory.js"
import { parseWorkflowSource } from "../../src/workflow/loader.js"
import { RunRecordSchema, type RunRecord, type StepRecord } from "../../src/state/types.js"
import { activeSteps } from "../../src/execution/checkpoint.js"
import { buildRunGraph } from "../../src/execution/run-graph.js"
import { zeroUsage } from "../../src/execution/results.js"

const runners: WorkflowRunner[] = []
afterEach(async () => {
  await Promise.all(runners.splice(0).map((runner) => runner.shutdown()))
})

function setup(
  scenario: (input: { nodeID: string; agent: string }, callIndex: number) => Behavior,
  options: FakeHarnessOptions = {},
) {
  const storage = new MemoryStorage()
  const store = new WorkflowStore(storage)
  const invocations = createInvocationRegistry()
  const intake = new ReportIntake(store, invocations)
  const native = new FakeHarness(intake, (log, index) => scenario(log, index), options)
  const locks = new RunLockManager()
  const events: RunUpdatedPayload[] = []
  const newRunner = () => {
    const runner = new WorkflowRunner({
      store,
      harness: native,
      locks,
      invocations,
      emit: async (event) => {
        events.push(event)
      },
      now: () => 2_000,
      options: { pollIntervalMs: 5, recoveryGraceMs: 50 },
    })
    runners.push(runner)
    return runner
  }
  const runner = newRunner()
  return { storage, store, native, locks, invocations, runner, newRunner, events }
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
    ...overrides,
  })
  return store.createRun(base)
}

describe("WorkflowRunner", () => {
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
    expect(new Set(native.prompts.map((prompt) => prompt.sessionID)).size).toBe(4)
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
    routes: { changes_requested: developer, approved: complete, blocked: pause }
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
    expect((await next.pause("prj_1", run.runID, active.revision, "pause-drain")).status).toBe("pausing")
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
      draft.currentNode = "a"
      draft.nextNode = "a"
      draft.stepCount = 1
      draft.activeStep = {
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

  it("blocks an ambiguous active node after restart", async () => {
    const workflow = `version: 1
name: sample
entry: a
limits: { max_steps: 2, timeout_seconds: 60 }
nodes:
  a: { agent: developer, next: complete }
`
    const { store, native, runner } = setup(() => ({ delayMs: 10_000 }))
    const run = await createRun(store, {}, workflow)
    const root = await native.createRunScope!({ title: "root", metadata: {} })
    const node = await native.createSession({ parent: root.ref, agentRef: "developer", title: "a", metadata: {} })
    await store.mutateRun("prj_1", run.runID, null, (draft) => {
      draft.runSessionID = root.ref
      draft.currentNode = "a"
      draft.nextNode = "a"
      draft.stepCount = 1
      draft.activeStep = {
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
    await runner.recoverProject("prj_1")
    const final = await waitForRun(store, "prj_1", run.runID, (item) => item.status === "blocked")
    expect(final.blocker?.type).toBe("ambiguous_node")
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
  const report = { outcome: "done", summary: "implemented", feedback: "", evidence: [] }
  const usage = { ...zeroUsage(), input: 11, output: 7, reasoning: 2, complete: true }
  const audit = {
    toolCalls: [{ name: "shell", status: "completed" as const, at: 1_500, mutating: true, nativeID: "item_shell_1" }],
    mutatingToolCalls: 1,
  }

  it("persists separate turn accounting while aggregating the logical step", async () => {
    const turnAccounting = [
      { turnID: "turn_1", usage: { ...zeroUsage(), input: 4, complete: true }, audit: { toolCalls: [], mutatingToolCalls: 0 } },
      { turnID: "turn_2", usage: { ...zeroUsage(), input: 7, complete: true }, audit },
    ]
    const { store, runner } = setup(() => ({ report, usage, audit, turnAccounting: [...turnAccounting, turnAccounting[1]!] }))
    const run = await createRun(store, {}, single)
    await runner.start("prj_1", run.runID)
    const completed = await waitForRun(store, "prj_1", run.runID, (item) => item.status === "completed")
    const step = await store.getStep("prj_1", run.runID, completed.steps[0]!.stepID)
    expect(step?.turnAccounting).toEqual(turnAccounting)
    expect(completed.usage).toEqual(usage)
    expect(completed.audit).toEqual(audit)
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
    expect(reconciled?.recovery.attempts).toBe(1)
    expect(reconciled?.usage).toEqual(usage)
    expect(reconciled!.audit).toEqual(audit)
  })

  it("preserves usage and audit on native failure", async () => {
    const { store, runner } = setup(() => ({ outcome: "failed", usage, audit }))
    const run = await createRun(store, {}, single)
    await runner.start("prj_1", run.runID)
    const failed = await waitForRun(store, "prj_1", run.runID, (item) => item.status === "failed")
    const step = await store.getStep("prj_1", run.runID, failed.steps[0]!.stepID)
    expect(step).toMatchObject({ status: "failed", usage, audit })
    expect(failed.usage).toEqual(usage)
    expect(failed.audit).toEqual(audit)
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
      expect(blocked.audit).toEqual(audit)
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
    expect(cancelled?.audit).toEqual(audit)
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
    expect(recovered.audit).toEqual(audit)
    await runner.recoverProject("prj_1")
    const again = await store.getRun("prj_1", run.runID)
    expect(again?.usage).toEqual(usage)
    expect(again?.audit).toEqual(audit)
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
    expect(failed.audit).toEqual(audit)
  })

  it("fails closed when repeated recovery exceeds max_recovery_attempts", async () => {
    const limited = single.replace("node_timeout_seconds: 30", "node_timeout_seconds: 30, max_recovery_attempts: 0")
    const { store, native, runner, newRunner } = setup(() => ({ unknownTerminal: true, usage, audit }))
    const run = await createRun(store, {}, limited)
    await runner.start("prj_1", run.runID)
    await waitForRun(store, "prj_1", run.runID, (item) => item.status === "blocked")
    await runner.shutdown()
    await newRunner().recoverProject("prj_1")
    const failed = await waitForRun(store, "prj_1", run.runID, (item) => item.status === "failed")
    expect(failed.failure?.code).toBe("recovery_exhausted")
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
    const failed = await waitForRun(store, "prj_1", run.runID, (item) => item.status === "failed")
    const step = await store.getStep("prj_1", run.runID, failed.steps[0]!.stepID)
    expect(failed.failure?.code).toBe("node_timeout")
    expect(step).toMatchObject({ status: "ambiguous", error: { code: "background_work_uncontrolled" }, usage, audit })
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
    expect(final.recovery.attempts).toBe(1)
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
      ...(nodeID === "left" && count === 1 ? { outcome: "interrupted" } : {}),
      delayMs: nodeID === "right" ? 500 : 0,
      report: { outcome: "done", summary: nodeID, feedback: "", evidence: [] },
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
