import { spawn } from "node:child_process"
import { once } from "node:events"
import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { describe, expect, it } from "vitest"
import { WorkflowStore } from "../../src/state/store.js"
import { RunLockManager, SessionAdmissionBusyError } from "../../src/state/concurrency.js"
import { createInvocationRegistry, ReportIntake } from "../../src/execution/report-intake.js"
import { WorkflowRunner } from "../../src/execution/runner.js"
import { FakeHarness, type Behavior, type FakeHarnessOptions } from "../fixtures/fake-harness.js"
import { MemoryStorage, makeRunRecord, source, waitForRun } from "../fixtures/memory.js"
import { parseWorkflowSource } from "../../src/workflow/loader.js"
import type { RunRecord } from "../../src/state/types.js"
import { contextHash, contextScope, sessionAssociationHash } from "../../src/state/associations.js"
import { sha256 } from "../../src/util/hash.js"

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

async function holdAssociationLock(projectID: string, associationKey: string) {
  const lockKey = `session-${sha256(`${projectID}\u0000${associationKey}`).slice(0, 40)}`
  const lockDir = path.join(os.tmpdir(), "opencode-flowgraph", "locks")
  await fs.mkdir(lockDir, { recursive: true })
  const target = path.join(lockDir, lockKey)
  const moduleURL = pathToFileURL(path.resolve("node_modules/proper-lockfile/index.js")).href
  const script = path.join(lockDir, `test-holder-${process.pid}-${Date.now()}.mjs`)
  await fs.writeFile(script, `
import lockfile from ${JSON.stringify(moduleURL)}
const [target] = process.argv.slice(2)
const release = await lockfile(target, { realpath: false, stale: 120000, update: 30000, retries: 0 })
process.stdout.write("locked\\n")
process.stdin.resume()
process.stdin.on("data", async () => { await release(); process.exit(0) })
`)
  const child = spawn(process.execPath, [script, target], { stdio: ["pipe", "pipe", "pipe"] })
  await new Promise<void>((resolve, reject) => {
    let output = ""
    child.stdout?.on("data", (chunk: Buffer) => {
      output += chunk.toString()
      if (output.includes("locked")) resolve()
    })
    child.once("exit", (code) => reject(new Error(`holder exited early (${code})`)))
  })
  return {
    child,
    async release() {
      child.stdin?.write("release\n")
      await once(child, "exit")
      await fs.rm(script, { force: true })
    },
    cleanup() {
      child.kill("SIGKILL")
      void fs.rm(script, { force: true })
      void fs.rm(`${target}.lock`, { recursive: true, force: true })
    },
  }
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

  it("never inspects, queries permissions of, or interrupts an unowned reuse session", async () => {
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
      const counts = () => ({
        inspect: fixture.native.inspectCalls.filter((id) => id === sessionID).length,
        permissions: fixture.native.permissionCalls.filter((id) => id === sessionID).length,
        cancelled: fixture.native.cancelled.filter((id) => id === sessionID).length,
      })
      const makeWaiting = (runID: string, requestID = `req-${runID}`) => createRun(fixture.store, single, {
        runID, requestID, contextID: "task-blocked", nextNode: "developer", runSessionID: null,
      })
      const prompts = fixture.native.prompts.length

      const run2 = await makeWaiting("run_0000000002_blocked")
      await fixture.runner.start("prj_1", run2.runID)
      const blocked = await waitForRun(fixture.store, "prj_1", run2.runID, (item) => item.status === "blocked")
      expect(blocked.blocker?.type).toBe("ambiguous_node")
      const before = counts()
      await fixture.runner.cancel("prj_1", run2.runID, blocked.revision, "cancel-reusing")
      expect(counts()).toEqual(before)

      const run3 = await makeWaiting("run_0000000003_blocked")
      await fixture.runner.start("prj_1", run3.runID)
      const blocked3 = await waitForRun(fixture.store, "prj_1", run3.runID, (item) => item.status === "blocked")
      expect(await fixture.runner.livePermissions(blocked3)).toEqual([])
      expect(counts()).toEqual(before)

      const resumed = await fixture.runner.resume("prj_1", run3.runID, blocked3.revision, "resume-reusing", false)
      expect(resumed.status).toBe("running")
      const blockedAgain = await waitForRun(fixture.store, "prj_1", run3.runID,
        (item) => item.status === "blocked" && item.revision > resumed.revision)
      expect(blockedAgain.blocker?.type).toBe("ambiguous_node")
      expect(counts()).toEqual(before)

      const pausing = await fixture.runner.pause("prj_1", run3.runID, blockedAgain.revision, "pause-reusing")
      expect(pausing.status).toBe("pausing")
      const paused = await waitForRun(fixture.store, "prj_1", run3.runID, (item) => item.status === "paused")
      expect(paused.activeStep).toBeNull()
      expect(counts()).toEqual(before)

      const runnerB = fixture.newRunner()
      const run4 = await makeWaiting("run_0000000004_blocked")
      await runnerB.start("prj_1", run4.runID)
      await waitForRun(fixture.store, "prj_1", run4.runID, (item) => item.status === "blocked")
      const beforeShutdown = counts()
      await runnerB.shutdown()
      expect(counts()).toEqual(beforeShutdown)

      expect(fixture.native.sessions.has(sessionID)).toBe(true)
      expect(fixture.native.prompts).toHaveLength(prompts)
    } finally {
      await fixture.stop()
    }
  })

  it("serializes admission with the host-local association lease", async () => {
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
      const associationHash = sessionAssociationHash(identity)
      const locks = new RunLockManager()
      const held = await locks.acquireSession("prj_1", `prj_1:${associationHash}`)
      await expect(locks.acquireSession("prj_1", `prj_1:${associationHash}`))
        .rejects.toBeInstanceOf(SessionAdmissionBusyError)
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

  it("serializes admission against another process holding the association lock", async () => {
    const fixture = harnessFactory(new MemoryStorage(), () => ({
      report: { outcome: "done", summary: "done", feedback: "", evidence: [] },
    }))
    let held: Awaited<ReturnType<typeof holdAssociationLock>> | undefined
    try {
      const run1 = await createRun(fixture.store, single, { contextID: "task-process" })
      await fixture.runner.start("prj_1", run1.runID)
      const done1 = await waitForRun(fixture.store, "prj_1", run1.runID, (item) => item.status === "completed")
      const identity = {
        scope: contextScope("task-process"),
        project: { id: "prj_1", canonical: "/tmp/reuse-project", directory: "/tmp/reuse-project" },
        harnessID: "fake",
        workflowID: "sample",
        callPath: [] as string[],
        nodeID: "developer",
        agentID: "developer",
      }
      held = await holdAssociationLock("prj_1", `prj_1:${sessionAssociationHash(identity)}`)
      const run2 = await createRun(fixture.store, single, {
        runID: "run_0000000002_process", contextID: "task-process", nextNode: "developer", runSessionID: null,
      })
      await fixture.runner.start("prj_1", run2.runID)
      const blocked = await waitForRun(fixture.store, "prj_1", run2.runID, (item) => item.status === "blocked")
      expect(blocked.blocker?.type).toBe("ambiguous_node")
      expect(fixture.native.prompts).toHaveLength(1)
      await held.release()
      held = undefined
      const done2 = await waitForRun(fixture.store, "prj_1", run2.runID, (item) => item.status === "completed")
      expect(done2.steps[0]!.sessionID).toBe(done1.steps[0]!.sessionID)
      expect(fixture.native.prompts).toHaveLength(2)
    } finally {
      held?.cleanup()
      await fixture.stop()
    }
  })

  it("holds the association lease for fresh admissions too", async () => {
    const fixture = harnessFactory(new MemoryStorage(), () => ({
      report: { outcome: "done", summary: "done", feedback: "", evidence: [] },
    }))
    let held: Awaited<ReturnType<typeof holdAssociationLock>> | undefined
    try {
      const identity = {
        scope: contextScope("task-first"),
        project: { id: "prj_1", canonical: "/tmp/reuse-project", directory: "/tmp/reuse-project" },
        harnessID: "fake",
        workflowID: "sample",
        callPath: [] as string[],
        nodeID: "developer",
        agentID: "developer",
      }
      held = await holdAssociationLock("prj_1", `prj_1:${sessionAssociationHash(identity)}`)
      const run = await createRun(fixture.store, single, { contextID: "task-first" })
      await fixture.runner.start("prj_1", run.runID)
      await new Promise((resolve) => setTimeout(resolve, 40))
      expect(fixture.native.prompts).toHaveLength(0)
      expect(Array.from(fixture.native.sessions.keys()).filter((key) => key.startsWith("sess_node_"))).toHaveLength(0)
      await held.release()
      held = undefined
      const done = await waitForRun(fixture.store, "prj_1", run.runID, (item) => item.status === "completed")
      expect(done.steps[0]?.sessionID).toMatch(/^sess_node_/)
      expect(fixture.native.prompts).toHaveLength(1)
    } finally {
      held?.cleanup()
      await fixture.stop()
    }
  })

  it("reconciles a reserved step against an owned association instead of creating a duplicate", async () => {
    const fixture = harnessFactory(new MemoryStorage(), () => ({
      report: { outcome: "done", summary: "done", feedback: "", evidence: [] },
    }))
    try {
      const owner = await createRun(fixture.store, single, { contextID: "task-reconcile" })
      await fixture.runner.start("prj_1", owner.runID)
      const ownerDone = await waitForRun(fixture.store, "prj_1", owner.runID, (item) => item.status === "completed")
      const ownerStep = ownerDone.steps[0]!
      const sessionID = ownerStep.sessionID
      // The owning step looks active again, as it does while its run still works.
      await fixture.store.putStep("prj_1", {
        ...(await fixture.store.getStep("prj_1", owner.runID, ownerStep.stepID))!, status: "running",
      })

      const reserved = "sess_reserved_reconcile"
      const second = await createRun(fixture.store, single, {
        runID: "run_0000000002_reconcile", requestID: "req-reconcile",
        contextID: "task-reconcile", nextNode: "developer", runSessionID: null,
      })
      const saved = (await fixture.store.getRun("prj_1", second.runID))!
      await fixture.store.putRun({
        ...saved,
        execution: {
          branches: [{
            id: "branch-1", workflowID: "sample", nodeID: "developer", calls: [], previous: [],
            active: {
              stepID: "step_0001_1", stepIndex: 1, attempt: 1, nodeID: "developer", agentID: "developer",
              sessionID: reserved, promptMessageID: "msg_reserved", phase: "creating",
              startedAt: 1_000, resultAttempts: 0,
            },
          }],
          joins: {}, enteredForks: [], nextFork: 1, nextStep: 2,
        },
      })
      await fixture.runner.start("prj_1", second.runID)
      const blocked = await waitForRun(fixture.store, "prj_1", second.runID, (item) => item.status === "blocked")
      expect(blocked.blocker?.type).toBe("ambiguous_node")
      expect(blocked.activeStep?.phase).toBe("prepared")
      expect(await fixture.store.getReuseWait("prj_1", second.runID, blocked.activeStep!.stepID)).toBeDefined()
      expect(fixture.native.sessions.has(reserved)).toBe(false)
      expect(fixture.native.prompts).toHaveLength(1)

      await fixture.store.putStep("prj_1", {
        ...(await fixture.store.getStep("prj_1", owner.runID, ownerStep.stepID))!, status: "completed",
      })
      const done = await waitForRun(fixture.store, "prj_1", second.runID, (item) => item.status === "completed")
      expect(done.steps[0]!.sessionID).toBe(sessionID)
    } finally {
      await fixture.stop()
    }
  })

  it("pauses a run whose reuse wait already timed out", async () => {
    const workflow = `version: 1
name: sample
entry: developer
limits: { max_steps: 4, timeout_seconds: 600, node_timeout_seconds: 1 }
nodes:
  developer: { agent: developer, next: complete }
`
    const fixture = harnessFactory(new MemoryStorage(), () => ({
      report: { outcome: "done", summary: "done", feedback: "", evidence: [] },
    }))
    try {
      const run1 = await createRun(fixture.store, workflow, { contextID: "task-pause" })
      await fixture.runner.start("prj_1", run1.runID)
      const done1 = await waitForRun(fixture.store, "prj_1", run1.runID, (item) => item.status === "completed")
      const session = fixture.native.sessions.get(done1.steps[0]!.sessionID)!
      session.idle = undefined // still active in the run that owns it
      const run2 = await createRun(fixture.store, workflow, {
        runID: "run_0000000002_pause", requestID: "req-pause",
        contextID: "task-pause", nextNode: "developer", runSessionID: null,
      })
      await fixture.runner.start("prj_1", run2.runID)
      await waitForRun(fixture.store, "prj_1", run2.runID, (item) => item.status === "blocked")
      // The reuse wait exceeds its node budget and becomes a timed-out blocker.
      fixture.advanceTime(1_500)
      await new Promise((resolve) => setTimeout(resolve, 30))
      const current = (await fixture.store.getRun("prj_1", run2.runID))!
      const pausing = await fixture.runner.pause("prj_1", run2.runID, current.revision, "pause-timeout")
      expect(pausing.status).toBe("pausing")
      const paused = await waitForRun(fixture.store, "prj_1", run2.runID, (item) => item.status === "paused", 5_000)
      expect(paused.activeStep).toBeNull()
    } finally {
      await fixture.stop()
    }
  })

  it("reuses one association when concurrent reserved-ref runs race past an admission lease", async () => {
    const fixture = harnessFactory(new MemoryStorage(), () => ({
      delayMs: 20,
      report: { outcome: "done", summary: "done", feedback: "", evidence: [] },
    }), { reserveRefs: true })
    let held: Awaited<ReturnType<typeof holdAssociationLock>> | undefined
    try {
      const identity = {
        scope: contextScope("task-race"),
        project: { id: "prj_1", canonical: "/tmp/reuse-project", directory: "/tmp/reuse-project" },
        harnessID: "fake",
        workflowID: "sample",
        callPath: [] as string[],
        nodeID: "developer",
        agentID: "developer",
      }
      held = await holdAssociationLock("prj_1", `prj_1:${sessionAssociationHash(identity)}`)
      const first = await createRun(fixture.store, single, {
        runID: "run_0000000001_race1", requestID: "req-race-1",
        contextID: "task-race", nextNode: "developer", runSessionID: null,
      })
      const second = await createRun(fixture.store, single, {
        runID: "run_0000000002_race2", requestID: "req-race-2",
        contextID: "task-race", nextNode: "developer", runSessionID: null,
      })
      const runnerA = fixture.newRunner()
      const runnerB = fixture.newRunner()
      await Promise.all([
        runnerA.start("prj_1", first.runID),
        runnerB.start("prj_1", second.runID),
      ])
      await Promise.all([
        waitForRun(fixture.store, "prj_1", first.runID, (item) => item.activeStep?.phase === "creating"),
        waitForRun(fixture.store, "prj_1", second.runID, (item) => item.activeStep?.phase === "creating"),
      ])
      expect(fixture.native.prompts).toHaveLength(0)
      expect(Array.from(fixture.native.sessions.values()).filter((session) => session.agent !== undefined)).toHaveLength(0)

      await held.release()
      held = undefined
      const [left, right] = await Promise.all([
        waitForRun(fixture.store, "prj_1", first.runID, (item) => item.status === "completed", 5_000),
        waitForRun(fixture.store, "prj_1", second.runID, (item) => item.status === "completed", 5_000),
      ])
      expect(left.steps[0]!.sessionID).toBe(right.steps[0]!.sessionID)
      expect(Array.from(fixture.native.sessions.values()).filter((session) => session.agent !== undefined)).toHaveLength(1)
      expect(fixture.native.prompts).toHaveLength(2)
      expect(new Set(fixture.native.prompts.map((prompt) => prompt.sessionID)).size).toBe(1)
    } finally {
      held?.cleanup()
      await fixture.stop()
    }
  })
})
