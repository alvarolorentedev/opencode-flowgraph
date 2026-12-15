import { afterEach, describe, expect, it } from "vitest"
import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import { CopilotHarness } from "../../../src/adapters/copilot/harness.js"
import { WorkflowStore } from "../../../src/state/store.js"
import { RunLockManager } from "../../../src/state/concurrency.js"
import { WorkflowRunner } from "../../../src/execution/runner.js"
import { createInvocationRegistry, ReportIntake } from "../../../src/execution/report-intake.js"
import { parseWorkflowSource } from "../../../src/workflow/loader.js"
import { MemoryStorage, makeRunRecord, waitForRun } from "../../fixtures/memory.js"
import { createFakeCopilotSdk } from "../../fixtures/fake-copilot-sdk.js"

const roots: string[] = []
const harnesses: CopilotHarness[] = []
const runners: WorkflowRunner[] = []
afterEach(async () => {
  await Promise.all(runners.splice(0).map((runner) => runner.shutdown().catch(() => undefined)))
  await Promise.all(harnesses.splice(0).map((harness) => harness.close().catch(() => undefined)))
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })))
})

const single = parseWorkflowSource(`version: 1
name: single
entry: a
limits: { max_steps: 2 }
nodes:
  a: { agent: developer, next: complete }
`, { workflowID: "single" }).workflow!

async function setup() {
  const project = await fs.mkdtemp(path.join(os.tmpdir(), "flowgraph-copilot-recovery-"))
  roots.push(project)
  const agentDir = path.join(project, ".github", "agents")
  await fs.mkdir(agentDir, { recursive: true })
  await fs.writeFile(path.join(agentDir, "developer.agent.md"), [
    "---", "name: developer", "description: Developer", "model: test-model", "---",
    "Implement the node.", "",
  ].join("\n"))
  const storage = new MemoryStorage()
  const store = new WorkflowStore(storage)
  const invocations = createInvocationRegistry()
  const intake = new ReportIntake(store, invocations)
  const first = createFakeCopilotSdk({ discoveryAvailable: false })
  const harness = new CopilotHarness({ project, intake, invocations, storage, sdk: first.sdk })
  harnesses.push(harness)
  const nextHarness = () => {
    const next = createFakeCopilotSdk({ discoveryAvailable: false }, { persistence: first.runtime.persistence })
    const nextAdapter = new CopilotHarness({ project, intake, invocations, storage, sdk: next.sdk })
    harnesses.push(nextAdapter)
    return { harness: nextAdapter, runtime: next.runtime }
  }
  const runnerFor = (adapter: CopilotHarness) => {
    const runner = new WorkflowRunner({
      store,
      harness: adapter,
      locks: new RunLockManager(),
      invocations,
      emit: async () => undefined,
      now: () => 2_000,
      options: { pollIntervalMs: 5, recoveryGraceMs: 30 },
    })
    runners.push(runner)
    return runner
  }
  const createRun = async () => {
    const run = await store.createRun(makeRunRecord({
      project: { id: "prj_1", canonical: project, directory: project },
      workflowID: "single",
      workflowSnapshot: single,
      maxSteps: 2,
      nextNode: "a",
      runSessionID: null,
    }))
    await store.putRunHarness(run.project.id, run.runID, { id: "copilot" })
    return run
  }
  return { project, storage, store, invocations, intake, first, harness, nextHarness, runnerFor, createRun }
}

async function setActiveStep(
  store: WorkflowStore,
  runID: string,
  active: {
    sessionID: string
    promptMessageID: string
    phase: "session_created" | "prompted"
  },
) {
  await store.mutateRun("prj_1", runID, null, (draft) => {
    draft.stepCount = 1
    draft.execution!.branches[0]!.active = {
      stepID: "step_000001_a001",
      stepIndex: 1,
      attempt: 1,
      nodeID: "a",
      agentID: "developer",
      sessionID: active.sessionID,
      promptMessageID: active.promptMessageID,
      phase: active.phase,
      startedAt: 1_000,
      ...(active.phase === "prompted" ? { promptedAt: 1_000 } : {}),
      resultAttempts: 0,
    }
  })
}

describe("Copilot runner recovery", () => {
  it("reuses a durably created session when a crash happened before submission", async () => {
    const env = await setup()
    const ref = env.harness.reserveSessionRef()!
    await env.harness.createSession({
      ref,
      agentRef: "developer",
      title: "a",
      metadata: { runID: "run_0000000001_abcdef", stepID: "step_000001_a001", nodeID: "a", workflowID: "single" },
    })
    await env.harness.close()
    const run = await env.createRun()
    await setActiveStep(env.store, run.runID, { sessionID: ref, promptMessageID: "msg_before", phase: "session_created" })

    const next = env.nextHarness()
    next.runtime.config.onSend = async ({ session, options, messageId }) => {
      session.emit({
        type: "user.message",
        data: { clientTurnId: options.clientTurnId, messageId, content: options.prompt },
      }, -1)
      const tool = session.tool("flowgraph_report")
      await tool!.handler!(
        { outcome: "done", summary: "completed after restart", feedback: "", evidence: [] },
        { sessionId: session.sessionId, toolCallId: "report_after_restart", toolName: "flowgraph_report" },
      )
      session.emit({ type: "session.idle", data: { aborted: false } }, -1)
    }
    const runner = env.runnerFor(next.harness)
    await runner.recoverProject("prj_1")
    const final = await waitForRun(env.store, "prj_1", run.runID, (item) => item.status === "completed")
    expect(final.steps).toHaveLength(1)
    expect(final.steps[0]?.sessionID).toBe(ref)
    expect(env.first.runtime.sends).toHaveLength(0)
    expect(next.runtime.sends).toEqual([expect.objectContaining({ sessionId: ref, clientTurnId: "msg_before" })])
  })

  it("completes from persisted terminal evidence after restart without resubmitting", async () => {
    const env = await setup()
    const ref = env.harness.reserveSessionRef()!
    await env.harness.createSession({ ref, agentRef: "developer", metadata: {} })
    const run = await env.createRun()
    const stepID = "step_000001_a001"
    env.invocations.register({
      runID: run.runID,
      projectID: "prj_1",
      stepID,
      sessionID: ref,
      nodeID: "a",
      allowedOutcomes: ["done"],
      attempt: 1,
      reported: 0,
    })
    env.first.runtime.config.onSend = async ({ session, options, messageId }) => {
      session.emit({
        type: "user.message",
        data: { clientTurnId: options.clientTurnId, messageId, content: options.prompt },
      }, -1)
      const tool = session.tool("flowgraph_report")
      await tool!.handler!(
        { outcome: "done", summary: "completed before crash", feedback: "", evidence: [] },
        { sessionId: session.sessionId, toolCallId: "report_terminal", toolName: "flowgraph_report" },
      )
      session.emit({ type: "session.idle", data: { aborted: false } }, -1)
    }
    await env.harness.submit({ session: ref, submission: "msg_terminal", text: "work" })
    const deadline = Date.now() + 2_000
    while ((await env.harness.inspect(ref)).state !== "succeeded" && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    expect((await env.harness.inspect(ref)).state).toBe("succeeded")
    await env.harness.close()
    await setActiveStep(env.store, run.runID, { sessionID: ref, promptMessageID: "msg_terminal", phase: "prompted" })

    const next = env.nextHarness()
    const runner = env.runnerFor(next.harness)
    await runner.recoverProject("prj_1")
    const final = await waitForRun(env.store, "prj_1", run.runID, (item) => item.status === "completed")
    expect(final.steps[0]?.sessionID).toBe(ref)
    expect(env.first.runtime.sends).toHaveLength(1)
    expect(next.runtime.sends).toHaveLength(0)
  })

  it("blocks an unreported terminal-less crash after a report without resubmitting", async () => {
    const env = await setup()
    const ref = env.harness.reserveSessionRef()!
    await env.harness.createSession({ ref, agentRef: "developer", metadata: {} })
    const run = await env.createRun()
    const stepID = "step_000001_a001"
    env.invocations.register({
      runID: run.runID,
      projectID: "prj_1",
      stepID,
      sessionID: ref,
      nodeID: "a",
      allowedOutcomes: ["done"],
      attempt: 1,
      reported: 0,
    })
    env.first.runtime.config.onSend = async ({ session, options, messageId }) => {
      session.emit({
        type: "user.message",
        data: { clientTurnId: options.clientTurnId, messageId, content: options.prompt },
      }, -1)
      const tool = session.tool("flowgraph_report")
      await tool!.handler!(
        { outcome: "done", summary: "reported before idle", feedback: "", evidence: [] },
        { sessionId: session.sessionId, toolCallId: "report_before_idle", toolName: "flowgraph_report" },
      )
    }
    await env.harness.submit({ session: ref, submission: "msg_report", text: "work" })
    expect(await env.store.getReport("prj_1", run.runID, stepID)).toBeDefined()
    await env.harness.close()
    await setActiveStep(env.store, run.runID, { sessionID: ref, promptMessageID: "msg_report", phase: "prompted" })

    const next = env.nextHarness()
    const runner = env.runnerFor(next.harness)
    await runner.recoverProject("prj_1")
    const blocked = await waitForRun(env.store, "prj_1", run.runID, (item) => item.status === "blocked")
    expect(blocked.blocker?.type).toBe("ambiguous_node")
    expect(env.first.runtime.sends).toHaveLength(1)
    expect(next.runtime.sends).toHaveLength(0)
  })
})
