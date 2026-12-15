import { afterEach, describe, expect, it } from "vitest"
import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import { CopilotHarness } from "../../../src/adapters/copilot/harness.js"
import { WorkflowStore } from "../../../src/state/store.js"
import { createInvocationRegistry, ReportIntake } from "../../../src/execution/report-intake.js"
import { MemoryStorage } from "../../fixtures/memory.js"
import { createFakeCopilotSdk, type FakeRuntimeConfig } from "../../fixtures/fake-copilot-sdk.js"

const roots: string[] = []
const harnesses: CopilotHarness[] = []
afterEach(async () => {
  await Promise.all(harnesses.splice(0).map((harness) => harness.close().catch(() => undefined)))
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })))
})

async function waitFor(predicate: () => boolean | Promise<boolean>, timeout = 3_000): Promise<void> {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error("timed out waiting for condition")
}

async function setup(initial: FakeRuntimeConfig = {}) {
  const project = await fs.mkdtemp(path.join(os.tmpdir(), "flowgraph-copilot-durable-"))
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
  const first = createFakeCopilotSdk({ discoveryAvailable: false, ...initial })
  const harness = new CopilotHarness({ project, intake, invocations, storage, sdk: first.sdk })
  harnesses.push(harness)
  const nextHarness = (config: FakeRuntimeConfig = {}) => {
    const next = createFakeCopilotSdk({ discoveryAvailable: false, ...config }, { persistence: first.runtime.persistence })
    const nextAdapter = new CopilotHarness({ project, intake, invocations, storage, sdk: next.sdk })
    harnesses.push(nextAdapter)
    return { harness: nextAdapter, runtime: next.runtime, sdk: next.sdk }
  }
  return { project, storage, store, invocations, intake, first, harness, nextHarness }
}

describe("Copilot durable sessions", () => {
  it("recovers an unprompted reserved session and preserves full prompts without resubmitting", async () => {
    const env = await setup()
    const ref = env.harness.reserveSessionRef()!
    expect(ref).toMatch(/^copilot_[a-f0-9]{32}$/u)
    expect(ref.length).toBeLessThanOrEqual(128)
    await env.harness.createSession({
      ref,
      agentRef: "developer",
      title: "Node title",
      metadata: { nodeID: "developer", runID: "run_1" },
    })
    expect(env.first.runtime.sends).toHaveLength(0)
    await env.harness.close()

    const next = env.nextHarness()
    await expect(next.harness.recoverSession({
      ref,
      metadata: { nodeID: "someone-else", runID: "run_1" },
    })).resolves.toBe("unknown")
    await expect(next.harness.recoverSession({
      ref,
      metadata: { nodeID: "developer", runID: "run_1" },
    })).resolves.toBe("created")
    expect(next.runtime.sends).toHaveLength(0)
    expect(next.runtime.resumedConfigs).toHaveLength(1)
    const resumed = next.runtime.resumedConfigs[0]!.config
    expect(resumed).toMatchObject({
      workingDirectory: await fs.realpath(env.project),
      agent: "developer",
      model: "test-model",
      continuePendingWork: false,
      customAgentsLocalOnly: true,
      includedBuiltinAgents: [],
      autopilot: { continuationEnabled: false, maxContinues: 0 },
    })
    expect(typeof resumed.onPermissionRequest).toBe("function")
    expect(Array.isArray(resumed.tools)).toBe(true)
    expect(await next.harness.inspect(ref)).toMatchObject({ state: "starting", backgroundWork: { state: "unknown" } })
    expect(await next.harness.submissionState(ref, "msg_never_sent")).toBe("not_admitted")

    next.runtime.config.onSend = ({ session, options, messageId }) => {
      session.emit({
        type: "user.message",
        data: { clientTurnId: options.clientTurnId, messageId, content: options.prompt },
      }, -1)
      session.emit({ type: "session.idle", data: { aborted: false } }, -1)
    }
    const fullPrompt = `complete prompt \u{1F642} ${"x".repeat(64 * 1024)}`
    await next.harness.submit({ session: ref, submission: "msg_full", text: fullPrompt })
    expect(next.runtime.sends).toEqual([{ sessionId: ref, prompt: fullPrompt, clientTurnId: "msg_full" }])
    await waitFor(async () => (await next.harness.inspect(ref)).state === "succeeded")
  })

  it("distinguishes crash before submit, admitted in-flight turns, and unconfirmed sends", async () => {
    const env = await setup()
    const ref = env.harness.reserveSessionRef()!
    await env.harness.createSession({ ref, agentRef: "developer", metadata: {} })
    await env.harness.close()

    const second = env.nextHarness()
    expect(await second.harness.submissionState(ref, "never_submitted")).toBe("not_admitted")
    second.runtime.config.onSend = ({ session, options, messageId }) => {
      session.emit({
        type: "user.message",
        data: { clientTurnId: options.clientTurnId, messageId, content: options.prompt },
      }, -1)
    }
    await second.harness.submit({ session: ref, submission: "msg_admitted", text: "run" })
    expect(second.runtime.sends).toHaveLength(1)
    expect(await second.harness.submissionState(ref, "msg_admitted")).toBe("admitted")
    await second.harness.close()

    const third = env.nextHarness()
    expect(third.runtime.sends).toHaveLength(0)
    expect(await third.harness.submissionState(ref, "msg_admitted")).toBe("admitted")
    expect((await third.harness.inspect(ref)).state).toBe("unknown")
    expect(await third.harness.cancel(ref)).toBe(false)
    expect(third.runtime.sends).toHaveLength(0)

    const uncertainRef = third.harness.reserveSessionRef()!
    await third.harness.createSession({ ref: uncertainRef, agentRef: "developer", metadata: {} })
    third.runtime.config.sendError = new Error("transport dropped")
    await expect(third.harness.submit({ session: uncertainRef, submission: "msg_uncertain", text: "run" }))
      .rejects.toThrow(/admission could not be confirmed/)
    expect(await third.harness.submissionState(uncertainRef, "msg_uncertain")).toBe("unknown")
    await third.harness.close()

    const fourth = env.nextHarness()
    expect((await fourth.harness.inspect(uncertainRef)).state).toBe("unknown")
    expect(await fourth.harness.submissionState(uncertainRef, "msg_uncertain")).toBe("unknown")
    expect(fourth.runtime.sends).toHaveLength(0)
  })

  it("blocks report-before-idle after a crash instead of reporting success", async () => {
    const env = await setup()
    const ref = env.harness.reserveSessionRef()!
    await env.harness.createSession({ ref, agentRef: "developer", metadata: {} })
    env.invocations.register({
      runID: "run_1",
      projectID: "prj_1",
      stepID: "step_1",
      sessionID: ref,
      nodeID: "developer",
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
    expect(await env.store.getReport("prj_1", "run_1", "step_1")).toBeDefined()
    await env.harness.close()

    const next = env.nextHarness()
    expect((await next.harness.inspect(ref)).state).toBe("unknown")
    expect(await next.harness.submissionState(ref, "msg_report")).toBe("admitted")
    expect(next.runtime.sends).toHaveLength(0)
  })

  it("restores terminal evidence and accounting across restart without double counting", async () => {
    const env = await setup()
    const ref = env.harness.reserveSessionRef()!
    await env.harness.createSession({ ref, agentRef: "developer", metadata: {} })
    env.first.runtime.config.onSend = ({ session, options, messageId }) => {
      session.emit({
        type: "user.message",
        data: { clientTurnId: options.clientTurnId, messageId, content: options.prompt },
      }, -1)
      const api = "api_1"
      session.emit({
        type: "assistant.message",
        data: { apiCallId: api, messageId: "assistant_1", content: "", originatingMessageId: messageId },
      }, -1)
      session.emit({
        type: "assistant.usage",
        data: {
          accounting: { usageId: "usage_1" },
          apiCallId: api,
          inputTokens: 20,
          outputTokens: 7,
          reasoningTokens: 2,
          cacheReadTokens: 3,
          cacheWriteTokens: 4,
        },
      }, -1)
      session.emit({
        type: "assistant.usage",
        data: {
          accounting: { usageId: "usage_1" },
          apiCallId: api,
          inputTokens: 20,
          outputTokens: 7,
          reasoningTokens: 2,
          cacheReadTokens: 3,
          cacheWriteTokens: 4,
        },
      }, -1)
      session.emit({ type: "tool.execution_start", data: { toolCallId: "tool_1", toolName: "bash", readOnly: false } }, -1)
      session.emit({ type: "tool.execution_complete", data: { toolCallId: "tool_1", success: true } }, -1)
      session.emit({ type: "session.idle", data: { aborted: false } }, -1)
    }
    await env.harness.submit({ session: ref, submission: "msg_terminal", text: "first" })
    await waitFor(async () => (await env.harness.inspect(ref)).state === "succeeded")
    const first = await env.harness.inspect(ref)
    expect(first.usage).toMatchObject({ input: 20, output: 7, reasoning: 2, cacheRead: 3, cacheWrite: 4, complete: true })
    expect(first.audit).toMatchObject({
      toolCalls: [{ name: "bash", status: "completed", mutating: true, nativeID: "tool_1" }],
      mutatingToolCalls: 1,
    })
    await env.harness.close()

    const next = env.nextHarness()
    const recovered = await next.harness.inspect(ref)
    expect(recovered).toMatchObject({ state: "succeeded", finishedAt: first.finishedAt })
    expect(recovered.usage).toMatchObject({ input: 20, output: 7, reasoning: 2, cacheRead: 3, cacheWrite: 4 })
    expect(recovered.audit).toMatchObject({ mutatingToolCalls: 1 })
    expect(recovered.turnAccounting).toHaveLength(1)
    expect(await next.harness.submissionState(ref, "msg_terminal")).toBe("admitted")
    expect(next.runtime.sends).toHaveLength(0)

    next.runtime.config.onSend = ({ session, options, messageId }) => {
      session.emit({
        type: "user.message",
        data: { clientTurnId: options.clientTurnId, messageId, content: options.prompt },
      }, -1)
      session.emit({
        type: "assistant.message",
        data: { apiCallId: "api_2", messageId: "assistant_2", content: "", originatingMessageId: messageId },
      }, -1)
      session.emit({
        type: "assistant.usage",
        data: { accounting: { usageId: "usage_2" }, apiCallId: "api_2", inputTokens: 20, outputTokens: 7 },
      }, -1)
      session.emit({ type: "session.idle", data: { aborted: false } }, -1)
    }
    await next.harness.submit({ session: ref, submission: "msg_correction", text: "correct" })
    await waitFor(async () => (await next.harness.inspect(ref)).state === "succeeded")
    const corrected = await next.harness.inspect(ref)
    expect(next.runtime.sends).toEqual([{ sessionId: ref, prompt: "correct", clientTurnId: "msg_correction" }])
    expect(corrected.turnAccounting).toHaveLength(2)
    expect(corrected.usage?.input).toBe(40)
    expect(corrected.audit?.mutatingToolCalls).toBe(1)
  })

  it("shows pending permissions after restart and resolves only explicit one-shot host decisions", async () => {
    const env = await setup()
    const ref = env.harness.reserveSessionRef()!
    await env.harness.createSession({ ref, agentRef: "developer", metadata: {} })
    const longRequestId = `perm_${"x".repeat(150)}`
    env.first.runtime.config.onSend = ({ session, options, messageId }) => {
      session.emit({
        type: "user.message",
        data: { clientTurnId: options.clientTurnId, messageId, content: options.prompt },
      }, -1)
      session.emit({
        type: "permission.requested",
        data: {
          requestId: longRequestId,
          permissionRequest: { kind: "shell", fullCommandText: "git status", intention: "inspect" },
          promptRequest: { kind: "commands", fullCommandText: "git status" },
        },
      }, -1)
    }
    await env.harness.submit({ session: ref, submission: "msg_perm", text: "ask" })
    const pending = await env.harness.pendingPermissions(ref)
    expect(pending.state).toBe("pending")
    const firstItem = (pending as { state: "pending"; items: Array<{ requestID: string; action: string }> }).items[0]!
    expect(firstItem.action).toBe("shell")
    expect(firstItem.requestID.length).toBeLessThanOrEqual(128)
    await env.harness.close()

    const next = env.nextHarness()
    const pendingAfter = await next.harness.pendingPermissions(ref)
    expect(pendingAfter).toEqual(pending)
    expect(await next.harness.resolvePermission(ref, firstItem.requestID, "approve-once")).toBe(true)
    expect(next.runtime.permissionDecisions).toEqual([
      { sessionId: ref, requestId: longRequestId, result: { kind: "approve-once" } },
    ])
    expect(await next.harness.pendingPermissions(ref)).toEqual({ state: "none" })
    expect(await next.harness.resolvePermission(ref, firstItem.requestID, "approve-once")).toBe(false)
    expect(next.runtime.sends).toHaveLength(0)

    const view = next.runtime.sessions.get(ref)!
    view.emit({
      type: "permission.requested",
      data: {
        requestId: "perm_reject",
        permissionRequest: { kind: "shell", fullCommandText: "rm -rf /" },
      },
    }, -1)
    const rejectPending = await next.harness.pendingPermissions(ref)
    const rejectItem = (rejectPending as { state: "pending"; items: Array<{ requestID: string }> }).items[0]!
    expect(await next.harness.resolvePermission(ref, rejectItem.requestID, "reject")).toBe(true)
    expect(next.runtime.permissionDecisions.at(-1)?.result).toMatchObject({ kind: "reject" })

    view.emit({
      type: "permission.requested",
      data: {
        requestId: "perm_managed",
        permissionRequest: {
          kind: "write",
          fileName: path.join(env.project, "managed.txt"),
          managedApprovalRequired: true,
        },
      },
    }, -1)
    const managedPending = await next.harness.pendingPermissions(ref)
    const managedItem = (managedPending as { state: "pending"; items: Array<{ requestID: string }> }).items[0]!
    expect(await next.harness.resolvePermission(ref, managedItem.requestID, "approve-once")).toBe(true)
    expect(next.runtime.permissionDecisions.at(-1)?.result).toMatchObject({ kind: "reject" })
  })

  it("does not claim cancellation until a terminal event proves the turn stopped", async () => {
    const env = await setup()
    const ref = env.harness.reserveSessionRef()!
    await env.harness.createSession({ ref, agentRef: "developer", metadata: {} })
    env.first.runtime.update({ abortWithoutIdle: true })
    env.first.runtime.config.onSend = ({ session, options, messageId }) => {
      session.emit({
        type: "user.message",
        data: { clientTurnId: options.clientTurnId, messageId, content: options.prompt },
      }, -1)
    }
    await env.harness.submit({ session: ref, submission: "msg_cancel", text: "long running" })
    expect(await env.harness.cancel(ref)).toBe(true)
    expect((await env.harness.inspect(ref)).state).toBe("running")
    await env.harness.close()

    const next = env.nextHarness()
    expect((await next.harness.inspect(ref)).state).toBe("unknown")
    expect(await next.harness.cancel(ref)).toBe(false)
    expect(next.runtime.sends).toHaveLength(0)
  })

  it("rejects a pre-send cancellation without sending and preserves aborted idle evidence", async () => {
    const env = await setup()
    const ref = env.harness.reserveSessionRef()!
    await env.harness.createSession({ ref, agentRef: "developer", metadata: {} })
    const originalSet = env.storage.set.bind(env.storage)
    let releaseStorage!: () => void
    let storageEntered!: () => void
    const gate = new Promise<void>((resolve) => { releaseStorage = resolve })
    const entered = new Promise<void>((resolve) => { storageEntered = resolve })
    let delayNextWrite = true
    env.storage.set = async (key, value) => {
      if (delayNextWrite) {
        delayNextWrite = false
        storageEntered()
        await gate
      }
      return originalSet(key, value)
    }

    const pending = env.harness.submit({ session: ref, submission: "msg_cancelled_before_send", text: "must not send" })
    await entered
    expect(await env.harness.cancel(ref)).toBe(true)
    releaseStorage()
    await expect(pending).rejects.toThrow(/not admitted: cancelled before send/)
    expect(env.first.runtime.sends).toHaveLength(0)
    expect(env.first.runtime.sessions.get(ref)?.sent).toHaveLength(0)
    expect(await env.harness.submissionState(ref, "msg_cancelled_before_send")).toBe("not_admitted")
    expect((await env.harness.inspect(ref)).state).toBe("cancelled")
    expect(await env.harness.cancel(ref)).toBe(false)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(env.first.runtime.sends).toHaveLength(0)

    const abortedRef = env.harness.reserveSessionRef()!
    await env.harness.createSession({ ref: abortedRef, agentRef: "developer", metadata: {} })
    let releaseAbort!: () => void
    let abortEntered!: () => void
    const abortGate = new Promise<void>((resolve) => { releaseAbort = resolve })
    const abortStorageEntered = new Promise<void>((resolve) => { abortEntered = resolve })
    let delayAbortWrite = true
    env.storage.set = async (key, value) => {
      if (delayAbortWrite) {
        delayAbortWrite = false
        abortEntered()
        await abortGate
      }
      return originalSet(key, value)
    }
    const abortedPending = env.harness.submit({ session: abortedRef, submission: "msg_aborted_before_send", text: "must not send either" })
    await abortStorageEntered
    env.first.runtime.sessions.get(abortedRef)!.emit({ type: "session.idle", data: { aborted: true } }, -1)
    releaseAbort()
    await expect(abortedPending).rejects.toThrow(/not admitted: aborted before send/)
    expect(env.first.runtime.sends).toHaveLength(0)
    expect(await env.harness.submissionState(abortedRef, "msg_aborted_before_send")).toBe("not_admitted")
    expect((await env.harness.inspect(abortedRef)).state).toBe("unknown")
    expect(await env.harness.cancel(abortedRef)).toBe(false)
    expect(env.first.runtime.sends).toHaveLength(0)
  })

  it("fails closed when the native connection is lost on recovery", async () => {
    const env = await setup()
    const ref = env.harness.reserveSessionRef()!
    await env.harness.createSession({ ref, agentRef: "developer", metadata: {} })
    env.first.runtime.config.onSend = ({ session, options, messageId }) => {
      session.emit({
        type: "user.message",
        data: { clientTurnId: options.clientTurnId, messageId, content: options.prompt },
      }, -1)
    }
    await env.harness.submit({ session: ref, submission: "msg_lost", text: "work" })
    await env.harness.close()

    const next = env.nextHarness({ resumeSessionError: new Error("connection lost") })
    expect((await next.harness.inspect(ref)).state).toBe("unknown")
    expect(await next.harness.pendingPermissions(ref)).toEqual({ state: "unknown" })
    expect(await next.harness.cancel(ref)).toBe(false)
    expect(await next.harness.submissionState(ref, "msg_lost")).toBe("admitted")
    expect(await next.harness.recoverSession({ ref, metadata: {} })).toBe("unknown")
    expect(next.runtime.sends).toHaveLength(0)
  })

  it("isolates parallel sessions and ignores stale or duplicate events", async () => {
    const env = await setup()
    const leftRef = env.harness.reserveSessionRef()!
    const rightRef = env.harness.reserveSessionRef()!
    await env.harness.createSession({ ref: leftRef, agentRef: "developer", metadata: { nodeID: "left" } })
    await env.harness.createSession({ ref: rightRef, agentRef: "developer", metadata: { nodeID: "right" } })
    env.first.runtime.config.onSend = ({ session, options, messageId }) => {
      session.emit({
        type: "user.message",
        data: { clientTurnId: options.clientTurnId, messageId, content: options.prompt },
      }, -1)
      if (session.sessionId === leftRef) {
        session.emit({ type: "session.idle", data: { aborted: false } }, -1)
      } else {
        session.emit({
          type: "session.error",
          data: { errorType: "query", message: "native failure", originatingMessageId: messageId },
        }, -1)
      }
    }
    await Promise.all([
      env.harness.submit({ session: leftRef, submission: "msg_left", text: "left" }),
      env.harness.submit({ session: rightRef, submission: "msg_right", text: "right" }),
    ])
    await waitFor(async () => {
      const left = await env.harness.inspect(leftRef)
      const right = await env.harness.inspect(rightRef)
      return left.state === "succeeded" && right.state === "failed"
    })
    await env.harness.close()

    const next = env.nextHarness()
    expect((await next.harness.inspect(leftRef)).state).toBe("succeeded")
    expect((await next.harness.inspect(rightRef)).state).toBe("failed")
    expect(next.runtime.sends).toHaveLength(0)
  })

  it("ignores late events from a previous turn and duplicate terminal events", async () => {
    const env = await setup()
    const ref = env.harness.reserveSessionRef()!
    await env.harness.createSession({ ref, agentRef: "developer", metadata: {} })
    let firstMessageId = ""
    env.first.runtime.config.onSend = ({ session, options, messageId }) => {
      firstMessageId = messageId
      session.emit({
        type: "user.message",
        data: { clientTurnId: options.clientTurnId, messageId, content: options.prompt },
      }, -1)
      session.emit({ type: "session.idle", data: { aborted: false } }, -1)
    }
    await env.harness.submit({ session: ref, submission: "msg_old", text: "first" })
    await waitFor(async () => (await env.harness.inspect(ref)).state === "succeeded")

    env.first.runtime.config.onSend = ({ session, options, messageId }) => {
      session.emit({
        type: "user.message",
        data: { clientTurnId: options.clientTurnId, messageId, content: options.prompt },
      }, -1)
      session.emit({
        type: "session.error",
        data: { errorType: "query", message: "late old failure", originatingMessageId: firstMessageId },
      }, -1)
      session.emit({
        type: "session.idle",
        timestamp: new Date(Date.now() - 60_000).toISOString(),
        data: { aborted: false },
      }, -1)
      session.emit({ type: "session.idle", data: { aborted: false } }, -1)
    }
    await env.harness.submit({ session: ref, submission: "msg_new", text: "second" })
    await waitFor(async () => (await env.harness.inspect(ref)).state === "succeeded")
    const settled = await env.harness.inspect(ref)
    const view = env.first.runtime.sessions.get(ref)!
    view.emit({ type: "session.idle", timestamp: new Date(Date.now() + 1_000).toISOString(), data: { aborted: false } }, -1)
    expect((await env.harness.inspect(ref)).finishedAt).toBe(settled.finishedAt)
  })

  it("wires explicit host permission decisions and reports host approval capability", async () => {
    const env = await setup()
    const storage = new MemoryStorage()
    const store = new WorkflowStore(storage)
    const invocations = createInvocationRegistry()
    const intake = new ReportIntake(store, invocations)
    const sdk = createFakeCopilotSdk({ discoveryAvailable: false })
    const harness = new CopilotHarness({
      project: env.project,
      intake,
      invocations,
      storage,
      sdk: sdk.sdk,
      permissionDecision: ({ request }) => request.kind === "shell" ? "approve-once" : "reject",
    })
    harnesses.push(harness)
    expect(harness.capabilities.permissions).toEqual({ survivesRestart: false, approval: "host" })
    const session = await harness.createSession({ agentRef: "developer", metadata: {} })
    const config = sdk.runtime.createdConfigs[0]!
    const handler = config.onPermissionRequest as (request: unknown, invocation: unknown) => Promise<{ kind: string }>
    expect((await handler({ kind: "shell", fullCommandText: "git status" }, { sessionId: session.ref })).kind)
      .toBe("approve-once")
    expect((await handler({
      kind: "write",
      fileName: path.join(env.project, "managed.txt"),
      managedApprovalRequired: true,
    }, { sessionId: session.ref })).kind).toBe("reject")
  })

  it("uses public usage metrics only when a single terminal turn has no event receipts", async () => {
    const env = await setup()
    const ref = env.harness.reserveSessionRef()!
    await env.harness.createSession({ ref, agentRef: "developer", metadata: {} })
    env.first.runtime.update({
      metrics: {
        modelMetrics: {
          "test-model": {
            usage: { inputTokens: 9, outputTokens: 4, reasoningTokens: 1, cacheReadTokens: 2, cacheWriteTokens: 0 },
          },
        },
      },
    })
    env.first.runtime.config.onSend = ({ session, options, messageId }) => {
      session.emit({
        type: "user.message",
        data: { clientTurnId: options.clientTurnId, messageId, content: options.prompt },
      }, -1)
      session.emit({ type: "session.idle", data: { aborted: false } }, -1)
    }
    await env.harness.submit({ session: ref, submission: "msg_metrics", text: "work" })
    await waitFor(async () => (await env.harness.inspect(ref)).state === "succeeded")
    const snapshot = await env.harness.inspect(ref)
    expect(snapshot.usage).toMatchObject({ input: 9, output: 4, reasoning: 1, cacheRead: 2 })
    expect(snapshot.usage?.costUSD).toBe(0)
  })
})
