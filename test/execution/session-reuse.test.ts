import { describe, expect, it } from "vitest"
import { WorkflowStore } from "../../src/state/store.js"
import { RunLockManager } from "../../src/state/concurrency.js"
import { createInvocationRegistry, ReportIntake } from "../../src/execution/report-intake.js"
import { WorkflowRunner } from "../../src/execution/runner.js"
import { FakeHarness, type Behavior, type FakeHarnessOptions } from "../fixtures/fake-harness.js"
import { MemoryStorage, makeRunRecord, source, waitForRun } from "../fixtures/memory.js"
import { parseWorkflowSource } from "../../src/workflow/loader.js"
import type { RunRecord } from "../../src/state/types.js"
import { contextHash, contextScope, sessionAssociationHash } from "../../src/state/associations.js"

const single = `version: 1
name: sample
entry: developer
limits: { max_steps: 4, timeout_seconds: 60 }
nodes:
  developer: { agent: developer, next: complete }
`

function harnessFactory(
  storage: MemoryStorage,
  scenario: (input: { nodeID: string; agent: string }, callIndex: number) => Behavior,
  options: FakeHarnessOptions = {},
) {
  const store = new WorkflowStore(storage)
  const invocations = createInvocationRegistry()
  const intake = new ReportIntake(store, invocations)
  const native = new FakeHarness(intake, (log, index) => scenario(log, index), options)
  const locks = new RunLockManager()
  let now = 2_000
  const runners: WorkflowRunner[] = []
  const newRunner = () => {
    const runner = new WorkflowRunner({
      store,
      harness: native,
      locks,
      invocations,
      emit: async () => undefined,
      now: () => now,
      options: { pollIntervalMs: 5, recoveryGraceMs: 30 },
    })
    runners.push(runner)
    return runner
  }
  return {
    store,
    invocations,
    intake,
    native,
    newRunner,
    runner: newRunner(),
    advanceTime: (ms: number) => { now += ms },
    stop: () => Promise.all(runners.splice(0).map((runner) => runner.shutdown())),
  }
}

async function createRun(
  store: WorkflowStore,
  workflowSource = source,
  { contextID, ...overrides }: Partial<RunRecord> & { contextID?: string } = {},
): Promise<RunRecord> {
  const workflow = parseWorkflowSource(workflowSource, { workflowID: "sample" }).workflow!
  const run = await store.createRun(makeRunRecord({
    project: { id: "prj_1", canonical: "/tmp/reuse-project", directory: "/tmp/reuse-project" },
    workflowSnapshot: workflow,
    maxSteps: workflow.limits.max_steps,
    nextNode: workflow.entry,
    runSessionID: null,
    ...overrides,
  }))
  if (contextID !== undefined) await store.putRunContext(run.project.id, run.runID, { schemaVersion: 1, contextID })
  return run
}

describe("native session reuse", () => {
  it("reuses implementer and quality sessions across loop revisits with fresh invocation fences and feedback", async () => {
    const fixture = harnessFactory(new MemoryStorage(), (input, callIndex) => {
      if (input.agent === "developer") {
        return { report: { outcome: "done", summary: "implemented", feedback: "", evidence: [] } }
      }
      return {
        report: {
          outcome: callIndex === 1 ? "changes_requested" : "approved",
          summary: callIndex === 1 ? "needs a fix" : "looks good",
          feedback: callIndex === 1 ? "fix the regression" : "",
          evidence: [],
        },
      }
    })
    try {
      const run = await createRun(fixture.store)
      await fixture.runner.start("prj_1", run.runID)
      const final = await waitForRun(fixture.store, "prj_1", run.runID, (item) => item.status === "completed")
      expect(final.status).toBe("completed")
      expect(fixture.native.prompts.map((prompt) => prompt.nodeID)).toEqual(["developer", "reviewer", "developer", "reviewer"])
      const developerSession = fixture.native.prompts[0]!.sessionID
      const reviewerSession = fixture.native.prompts[1]!.sessionID
      expect(fixture.native.prompts[2]!.sessionID).toBe(developerSession)
      expect(fixture.native.prompts[3]!.sessionID).toBe(reviewerSession)
      expect(new Set(fixture.native.prompts.map((prompt) => prompt.stepID)).size).toBe(4)
      expect(new Set(fixture.native.prompts.map((prompt) => prompt.promptMessageID)).size).toBe(4)
      expect(fixture.native.prompts[2]!.text).toContain("fix the regression")
      expect(fixture.native.prompts[2]!.stepID).not.toBe(fixture.native.prompts[0]!.stepID)
    } finally {
      await fixture.stop()
    }
  })

  it("resumes a prior session for the same context across runs and restart, but not other contexts, nodes or projects", async () => {
    const storage = new MemoryStorage()
    const fixture = harnessFactory(storage, () => ({
      report: { outcome: "done", summary: "done", feedback: "", evidence: [] },
    }))
    try {
      const run1 = await createRun(fixture.store, single, { contextID: "task-context-1" })
      await fixture.runner.start("prj_1", run1.runID)
      const done1 = await waitForRun(fixture.store, "prj_1", run1.runID, (item) => item.status === "completed")
      const firstSession = done1.steps[0]!.sessionID

      // New runner instance over the same durable store simulates process restart.
      await fixture.runner.shutdown()
      const restarted = fixture.newRunner()
      const run2 = await createRun(fixture.store, single, {
        runID: "run_0000000002_reuse1",
        contextID: "task-context-1",
        nextNode: "developer",
        runSessionID: null,
      })
      await restarted.start("prj_1", run2.runID)
      const done2 = await waitForRun(fixture.store, "prj_1", run2.runID, (item) => item.status === "completed")
      expect(done2.steps[0]!.sessionID).toBe(firstSession)
      const reusePrompts = fixture.native.prompts
      expect(reusePrompts).toHaveLength(2)
      expect(reusePrompts[1]!.promptMessageID).not.toBe(reusePrompts[0]!.promptMessageID)

      const otherContext = await createRun(fixture.store, single, {
        runID: "run_0000000003_reuse2",
        contextID: "task-context-2",
        nextNode: "developer",
        runSessionID: null,
      })
      await restarted.start("prj_1", otherContext.runID)
      const doneOther = await waitForRun(fixture.store, "prj_1", otherContext.runID, (item) => item.status === "completed")
      expect(doneOther.steps[0]!.sessionID).not.toBe(firstSession)

      const otherProject = await createRun(fixture.store, single, {
        runID: "run_0000000004_reuse3",
        contextID: "task-context-1",
        project: { id: "prj_1", canonical: "/tmp/other-project-canonical", directory: "/tmp/other-project" },
        nextNode: "developer",
        runSessionID: null,
      })
      await restarted.start("prj_1", otherProject.runID)
      const doneProject = await waitForRun(fixture.store, "prj_1", otherProject.runID, (item) => item.status === "completed")
      expect(doneProject.steps[0]!.sessionID).not.toBe(firstSession)

      const otherNode = await createRun(fixture.store, `version: 1
name: sample
entry: reviewer
limits: { max_steps: 4, timeout_seconds: 60 }
nodes:
  reviewer: { agent: reviewer, next: complete }
`, { runID: "run_0000000005_reuse4", contextID: "task-context-1", nextNode: "reviewer", runSessionID: null })
      // Different node/agent from the original association must not inherit its session.
      await restarted.start("prj_1", otherNode.runID)
      const doneNode = await waitForRun(fixture.store, "prj_1", otherNode.runID, (item) => item.status === "completed")
      expect(doneNode.steps[0]!.sessionID).not.toBe(firstSession)

      // Retirement removes this project's context associations and never resumes old sessions.
      await fixture.store.retireContext("prj_1", contextHash("task-context-1"), 3_000)
      const afterRetire = await createRun(fixture.store, single, {
        runID: "run_0000000006_reuse5",
        contextID: "task-context-1",
        nextNode: "developer",
        runSessionID: null,
      })
      await restarted.start("prj_1", afterRetire.runID)
      const doneRetired = await waitForRun(fixture.store, "prj_1", afterRetire.runID, (item) => item.status === "completed")
      expect(doneRetired.steps[0]!.sessionID).not.toBe(firstSession)
    } finally {
      await fixture.stop()
    }
  })

  it("recreates a missing or incompatible session and blocks active or unknown sessions without a fresh fallback", async () => {
    const fixture = harnessFactory(new MemoryStorage(), () => ({
      report: { outcome: "done", summary: "done", feedback: "", evidence: [] },
    }))
    try {
      const run1 = await createRun(fixture.store, single, { contextID: "task-1" })
      await fixture.runner.start("prj_1", run1.runID)
      const done1 = await waitForRun(fixture.store, "prj_1", run1.runID, (item) => item.status === "completed")
      const original = done1.steps[0]!.sessionID

      // Missing native session: fresh session, association updated.
      fixture.native.sessions.delete(original)
      const run2 = await createRun(fixture.store, single, {
        runID: "run_0000000002_missing", contextID: "task-1", nextNode: "developer", runSessionID: null,
      })
      await fixture.runner.start("prj_1", run2.runID)
      const done2 = await waitForRun(fixture.store, "prj_1", run2.runID, (item) => item.status === "completed")
      expect(done2.steps[0]!.sessionID).not.toBe(original)
      const replacement = done2.steps[0]!.sessionID

      // Active session: block, never create a fresh session or submit.
      const promptCount = fixture.native.prompts.length
      const nodeSessionCount = Array.from(fixture.native.sessions.keys()).filter((key) => key.startsWith("sess_node_")).length
      const session = fixture.native.sessions.get(replacement)!
      const savedIdle = session.idle
      session.idle = undefined
      const run3 = await createRun(fixture.store, single, {
        runID: "run_0000000003_active", contextID: "task-1", nextNode: "developer", runSessionID: null,
      })
      await fixture.runner.start("prj_1", run3.runID)
      const blocked = await waitForRun(fixture.store, "prj_1", run3.runID, (item) => item.status === "blocked")
      expect(blocked.blocker?.type).toBe("ambiguous_node")
      expect(fixture.native.prompts).toHaveLength(promptCount)
      expect(Array.from(fixture.native.sessions.keys()).filter((key) => key.startsWith("sess_node_"))).toHaveLength(nodeSessionCount)

      // Once quiescent, the same run safely reuses the session.
      session.idle = savedIdle
      const done3 = await waitForRun(fixture.store, "prj_1", run3.runID, (item) => item.status === "completed")
      expect(done3.steps[0]!.sessionID).toBe(replacement)
      expect(fixture.native.prompts).toHaveLength(promptCount + 1)

      // Unknown resume observation also blocks without a duplicate turn.
      const nextPromptCount = fixture.native.prompts.length
      session.inspectUnavailable = true
      const run4 = await createRun(fixture.store, single, {
        runID: "run_0000000004_unknown", contextID: "task-1", nextNode: "developer", runSessionID: null,
      })
      await fixture.runner.start("prj_1", run4.runID)
      const unknownBlocked = await waitForRun(fixture.store, "prj_1", run4.runID, (item) => item.status === "blocked")
      expect(unknownBlocked.blocker?.type).toBe("ambiguous_node")
      expect(fixture.native.prompts).toHaveLength(nextPromptCount)
      session.inspectUnavailable = false
      const done4 = await waitForRun(fixture.store, "prj_1", run4.runID, (item) => item.status === "completed")
      expect(done4.steps[0]!.sessionID).toBe(replacement)
    } finally {
      await fixture.stop()
    }
  })

  it("serializes concurrent runs sharing one context so turns never overlap", async () => {
    const fixture = harnessFactory(new MemoryStorage(), () => ({
      delayMs: 30,
      report: { outcome: "done", summary: "done", feedback: "", evidence: [] },
    }))
    try {
      const first = await createRun(fixture.store, single, {
        runID: "run_0000000001_conc1", contextID: "shared-context", nextNode: "developer", runSessionID: null,
      })
      const second = await createRun(fixture.store, single, {
        runID: "run_0000000002_conc2", requestID: "req-2", contextID: "shared-context", nextNode: "developer", runSessionID: null,
      })
      await Promise.all([
        fixture.runner.start("prj_1", first.runID),
        fixture.runner.start("prj_1", second.runID),
      ])
      const [left, right] = await Promise.all([
        waitForRun(fixture.store, "prj_1", first.runID, (item) => item.status === "completed", 5_000),
        waitForRun(fixture.store, "prj_1", second.runID, (item) => item.status === "completed", 5_000),
      ])
      expect(left.steps[0]!.sessionID).toBe(right.steps[0]!.sessionID)
      expect(fixture.native.prompts).toHaveLength(2)
      expect(new Set(fixture.native.prompts.map((prompt) => prompt.promptMessageID)).size).toBe(2)
    } finally {
      await fixture.stop()
    }
  })

  it("never interrupts or inspects an unowned session while reuse is unconfirmed", async () => {
    const fixture = harnessFactory(new MemoryStorage(), () => ({
      report: { outcome: "done", summary: "done", feedback: "", evidence: [] },
    }))
    try {
      const run1 = await createRun(fixture.store, single, { contextID: "task-blocked" })
      await fixture.runner.start("prj_1", run1.runID)
      const done1 = await waitForRun(fixture.store, "prj_1", run1.runID, (item) => item.status === "completed")
      const sessionID = done1.steps[0]!.sessionID
      const session = fixture.native.sessions.get(sessionID)!
      session.idle = undefined // still active in the run that owns it
      const run2 = await createRun(fixture.store, single, {
        runID: "run_0000000002_blocked", contextID: "task-blocked", nextNode: "developer", runSessionID: null,
      })
      await fixture.runner.start("prj_1", run2.runID)
      const blocked = await waitForRun(fixture.store, "prj_1", run2.runID, (item) => item.status === "blocked")
      expect(blocked.blocker?.type).toBe("ambiguous_node")
      const prompts = fixture.native.prompts.length

      await fixture.runner.cancel("prj_1", run2.runID, blocked.revision, "cancel-reusing")

      expect(fixture.native.cancelled).not.toContain(sessionID)
      expect(fixture.native.sessions.has(sessionID)).toBe(true)
      expect(fixture.native.prompts).toHaveLength(prompts)
    } finally {
      await fixture.stop()
    }
  })

  it("serializes admission across processes with the host-local association lock", async () => {
    const fixture = harnessFactory(new MemoryStorage(), () => ({
      report: { outcome: "done", summary: "done", feedback: "", evidence: [] },
    }))
    try {
      const run1 = await createRun(fixture.store, single, { contextID: "task-lease" })
      await fixture.runner.start("prj_1", run1.runID)
      const done1 = await waitForRun(fixture.store, "prj_1", run1.runID, (item) => item.status === "completed")
      const identity = {
        scope: contextScope("task-lease"),
        project: { id: "prj_1", canonical: "/tmp/reuse-project", directory: "/tmp/reuse-project" },
        harnessID: "fake",
        workflowID: "sample",
        callPath: [] as string[],
        nodeID: "developer",
        agentID: "developer",
      }
      // A second lock manager stands in for another process.
      const held = await new RunLockManager().acquire("prj_1", "/tmp/reuse-project",
        `session-admission:prj_1:${sessionAssociationHash(identity)}`)
      const run2 = await createRun(fixture.store, single, {
        runID: "run_0000000002_lease", contextID: "task-lease", nextNode: "developer", runSessionID: null,
      })
      try {
        await fixture.runner.start("prj_1", run2.runID)
        const blocked = await waitForRun(fixture.store, "prj_1", run2.runID, (item) => item.status === "blocked")
        expect(blocked.blocker?.type).toBe("ambiguous_node")
      } finally {
        await held.release()
      }
      const done2 = await waitForRun(fixture.store, "prj_1", run2.runID, (item) => item.status === "completed")
      expect(done2.steps[0]!.sessionID).toBe(done1.steps[0]!.sessionID)
    } finally {
      await fixture.stop()
    }
  })
})
