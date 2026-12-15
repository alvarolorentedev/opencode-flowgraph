import { promises as fs } from "node:fs"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import {
  createCodexHarnessAdapter,
  type CreateCodexHarnessAdapterOptions,
} from "../../src/harness/codex.js"
import type { NativeHarnessAdapter } from "../../src/harness/index.js"
import { createCodexFixture, type CodexFixture } from "../fixtures/codex-app-server-fixture.js"

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup().catch(() => undefined)
  }
})

async function fixture(behavior = {}): Promise<CodexFixture> {
  const support = await createCodexFixture(behavior)
  cleanups.push(support.cleanup)
  return support
}

function optionsFor(support: CodexFixture, overrides: Partial<CreateCodexHarnessAdapterOptions> = {}): CreateCodexHarnessAdapterOptions {
  return {
    workspace: support.project,
    agentDirectory: support.agents,
    sessionDirectory: support.sessions,
    protectedStateDirectory: support.protectedState,
    codexHome: support.codexHome,
    codex: support.codex,
    pluginID: "flowgraph@test-local",
    ...overrides,
  }
}

async function start(support: CodexFixture): Promise<NativeHarnessAdapter & { close(): Promise<void> }> {
  const adapter = await createCodexHarnessAdapter(optionsFor(support))
  cleanups.push(() => adapter.close())
  return adapter
}

async function waitForSnapshot(
  adapter: NativeHarnessAdapter,
  ref: string,
  predicate: (snapshot: Awaited<ReturnType<NativeHarnessAdapter["inspect"]>>) => boolean,
  timeout = 3_000,
) {
  const deadline = Date.now() + timeout
  let snapshot = await adapter.inspect(ref)
  while (!predicate(snapshot) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10))
    snapshot = await adapter.inspect(ref)
  }
  return snapshot
}

async function startSession(adapter: NativeHarnessAdapter, agentRef = "developer") {
  return adapter.createSession({ agentRef, title: "test", metadata: { nodeID: "probe" } })
}

describe("direct Codex harness adapter", () => {
  it("exposes direct capabilities, discovers configured profiles, and rejects invalid profiles", async () => {
    const support = await fixture({ autoComplete: false })
    const adapter = await start(support)
    expect(adapter.capabilities).toMatchObject({
      id: "codex-app-server",
      displayName: "Codex App Server",
      sessions: { runScope: false, adoptLegacyRuns: false },
      results: { mechanism: "none", corrections: false },
      permissions: { approval: "none" },
      security: { nativePermissions: true, protectedPaths: "best_effort", backgroundWork: "unobservable" },
    })
    const agents = await adapter.listAgents()
    expect(agents).toHaveLength(2)
    expect(agents).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "developer", selectable: true }),
      expect.objectContaining({ id: "reviewer", selectable: true }),
    ]))
    expect(await adapter.resolveAgent("missing")).toBeUndefined()
    await expect(adapter.createSession({ agentRef: "missing", metadata: {} })).rejects.toThrow()

    await fs.writeFile(path.join(support.agents, "invalid.toml"), 'name = "invalid"\ndescription = ""\ndeveloper_instructions = "x"\n')
    await expect(adapter.listAgents()).rejects.toThrow(/needs a description/)
    await fs.rm(path.join(support.agents, "invalid.toml"))

    await support.setBehavior({ autoComplete: false, threadStartProfile: "unsafe" })
    await expect(startSession(adapter)).rejects.toThrow(/restricted project profile/)
  })

  it("creates a session without prompting and rejects a reserved non-native reference", async () => {
    const support = await fixture({ autoComplete: false })
    const adapter = await start(support)
    await expect(adapter.createSession({
      ref: "thread_reserved", agentRef: "developer", metadata: {},
    })).rejects.toThrow(/reserved reference/)
    const { ref } = await startSession(adapter)
    expect(ref).toBe("thread_1")
    const calls = await support.readCalls()
    expect(calls.some((call) => call.method === "turn/start")).toBe(false)
    const threadStart = calls.find((call) => call.method === "thread/start")?.params
    expect(threadStart.permissions).toBe("flowgraph_worker")
    expect(threadStart.approvalPolicy).toBe("on-request")
    expect(threadStart.config.default_permissions).toBe("flowgraph_worker")
    expect(threadStart.config.permissions.flowgraph_worker.filesystem[support.project]).toBe("write")
    expect(threadStart.config.permissions.flowgraph_worker.filesystem[path.join(support.project, ".flowgraph")]).toBe("read")
    expect(threadStart.config.permissions.flowgraph_worker.filesystem[await fs.realpath(support.protectedState)]).toBe("deny")
    expect(threadStart.config.permissions.flowgraph_worker.network.enabled).toBe(false)
  })

  it("passes exact long multibyte prompts without an output schema and supports continuation on the same thread", async () => {
    const support = await fixture({ autoComplete: true, finalText: "first done", completionDelayMs: 10 })
    const adapter = await start(support)
    const { ref } = await startSession(adapter)
    const long = `# Task\n<objective>\n${"任务🙂é".repeat(10_000)}${"x".repeat(128 * 1024)}\n</objective>\n`
    await adapter.submit({ session: ref, submission: "sub_1", text: long })
    const first = await waitForSnapshot(adapter, ref, (snapshot) => snapshot.state === "succeeded")
    expect(first.summary).toBe("first done")
    expect(first.backgroundWork).toEqual({ state: "unknown" })

    await support.setBehavior({ autoComplete: true, finalText: "second done", completionDelayMs: 10 })
    await adapter.submit({ session: ref, submission: "sub_2", text: "continue exactly" })
    const second = await waitForSnapshot(adapter, ref, (snapshot) => snapshot.summary === "second done")
    expect(second.state).toBe("succeeded")

    const calls = await support.readCalls()
    const turnStarts = calls.filter((call) => call.method === "turn/start").map((call) => call.params)
    expect(turnStarts).toHaveLength(2)
    expect(turnStarts[0].threadId).toBe(ref)
    expect(turnStarts[0].clientUserMessageId).toBe("sub_1")
    expect(turnStarts[0].input).toEqual([{ type: "text", text: long }])
    expect(turnStarts[0].input[0].text.length).toBe(long.length)
    expect(turnStarts[0].input[0].text).not.toContain("[truncated]")
    expect(turnStarts[0].outputSchema).toBeUndefined()
    expect(turnStarts[0].permissions).toBe("flowgraph_worker")
    expect(turnStarts[0].approvalPolicy).toBe("on-request")
    expect(turnStarts[1].threadId).toBe(ref)
    expect(turnStarts[1].clientUserMessageId).toBe("sub_2")
    expect(turnStarts[1].input).toEqual([{ type: "text", text: "continue exactly" }])
    expect(turnStarts[1].outputSchema).toBeUndefined()
  })

  it("rejects overlapping turns on one session", async () => {
    const support = await fixture({ autoComplete: false })
    const adapter = await start(support)
    const { ref } = await startSession(adapter)
    await adapter.submit({ session: ref, submission: "sub_1", text: "work" })
    await expect(adapter.submit({ session: ref, submission: "sub_2", text: "overlap" })).rejects.toThrow(/active turn/)
    const calls = await support.readCalls()
    expect(calls.filter((call) => call.method === "turn/start")).toHaveLength(1)
  })

  it("reports plain-text terminal summaries and native failure states", async () => {
    const success = await fixture({ autoComplete: true, finalText: "plain text is the summary, not JSON" })
    const adapter = await start(success)
    const { ref } = await startSession(adapter)
    await adapter.submit({ session: ref, submission: "sub_1", text: "say something" })
    const snapshot = await waitForSnapshot(adapter, ref, (item) => item.state === "succeeded")
    expect(snapshot).toMatchObject({
      sessionRef: ref,
      state: "succeeded",
      summary: "plain text is the summary, not JSON",
      audit: { toolCalls: [], mutatingToolCalls: 0 },
      backgroundWork: { state: "unknown" },
    })
    expect(snapshot.error).toBeUndefined()

    const failure = await fixture({ autoComplete: true, turnStatus: "failed", turnError: "model refused" })
    const failedAdapter = await start(failure)
    const failedSession = await startSession(failedAdapter)
    await failedAdapter.submit({ session: failedSession.ref, submission: "sub_fail", text: "fail" })
    const failed = await waitForSnapshot(failedAdapter, failedSession.ref, (item) => item.state === "failed")
    expect(failed.error).toEqual({ message: "model refused", type: "codex_app_server" })
  })

  it("reports pending native approvals without auto-approving and denies them on cancel", async () => {
    const support = await fixture({ autoComplete: false, requestApproval: true })
    const adapter = await start(support)
    const { ref } = await startSession(adapter)
    await adapter.submit({ session: ref, submission: "sub_1", text: "run a command" })
    await expect.poll(async () => (await adapter.pendingPermissions(ref)).state).toBe("pending")
    const pending = await adapter.pendingPermissions(ref)
    expect(pending).toEqual({
      state: "pending",
      items: [{
        requestID: "approval_1",
        action: "item/commandExecution/requestApproval",
        resources: ["rm -rf tmp"],
        message: "needs approval",
      }],
    })
    const beforeCancel = await support.readCalls()
    expect(beforeCancel.some((call) => String(call.id) === "approval_1")).toBe(false)

    expect(await adapter.cancel(ref)).toBe(true)
    await expect.poll(async () => (await support.readCalls()).find((call) => String(call.id) === "approval_1")?.error).toMatchObject({ code: -32601 })
    const reply = (await support.readCalls()).find((call) => String(call.id) === "approval_1")
    expect(reply?.result).toBeUndefined()
    expect(await adapter.pendingPermissions(ref)).toEqual({ state: "none" })
  })

  it("distinguishes accepted cancellation from confirmed terminal interruption", async () => {
    const confirmed = await fixture({ autoComplete: false, interruptConfirms: true })
    const confirmedAdapter = await start(confirmed)
    const confirmedSession = await startSession(confirmedAdapter)
    await confirmedAdapter.submit({ session: confirmedSession.ref, submission: "sub_1", text: "work" })
    expect(await confirmedAdapter.cancel(confirmedSession.ref)).toBe(true)
    const interrupted = await waitForSnapshot(confirmedAdapter, confirmedSession.ref, (item) => item.state === "interrupted")
    expect(interrupted.state).toBe("interrupted")

    const uncertain = await fixture({ autoComplete: false, interruptConfirms: false })
    const uncertainAdapter = await start(uncertain)
    const uncertainSession = await startSession(uncertainAdapter)
    await uncertainAdapter.submit({ session: uncertainSession.ref, submission: "sub_1", text: "work" })
    expect((await uncertainAdapter.inspect(uncertainSession.ref)).state).toBe("running")
    expect(await uncertainAdapter.cancel(uncertainSession.ref)).toBe(true)
    await new Promise((resolve) => setTimeout(resolve, 40))
    expect((await uncertainAdapter.inspect(uncertainSession.ref)).state).toBe("running")
    const calls = await uncertain.readCalls()
    expect(calls.some((call) => call.method === "turn/interrupt")).toBe(true)
  })

  it("recovers a completed native session after restart without sending another prompt", async () => {
    const support = await fixture({ autoComplete: true, finalText: "recovered summary ✅" })
    const first = await createCodexHarnessAdapter(optionsFor(support))
    const { ref } = await startSession(first)
    await first.submit({ session: ref, submission: "sub_1", text: "do the work" })
    await waitForSnapshot(first, ref, (item) => item.state === "succeeded")
    await first.close()

    const second = await createCodexHarnessAdapter(optionsFor(support))
    cleanups.push(() => second.close())
    await expect(second.recoverSession({ ref, metadata: { nodeID: "probe" } })).resolves.toBe("created")
    const recovered = await second.inspect(ref)
    expect(recovered).toMatchObject({ state: "succeeded", summary: "recovered summary ✅" })
    expect(await second.submissionState(ref, "sub_1")).toBe("admitted")
    const calls = await support.readCalls()
    expect(calls.filter((call) => call.method === "turn/start")).toHaveLength(1)
    expect(calls.some((call) => call.method === "thread/resume")).toBe(true)
  })

  it("returns missing and unknown from conservative recovery without submitting", async () => {
    const support = await fixture({ autoComplete: false })
    const adapter = await start(support)
    const { ref } = await startSession(adapter)
    const recordDir = support.sessions
    await fs.writeFile(
      path.join(recordDir, "thread_ghost.json"),
      JSON.stringify({ profileID: "developer" }),
    )

    await support.setBehavior({ autoComplete: false, resumeMode: "not_found" })
    await expect(adapter.recoverSession({ ref: "thread_ghost", metadata: {} })).resolves.toBe("missing")

    await support.setBehavior({ autoComplete: false, resumeMode: "error" })
    await expect(adapter.recoverSession({ ref: "thread_ghost", metadata: {} })).resolves.toBe("unknown")
    await expect(adapter.recoverSession({ ref: "thread_unknown_record", metadata: {} })).resolves.toBe("unknown")
    await expect(adapter.recoverSession({ ref: ref, metadata: {}, parent: "parent" })).resolves.toBe("unknown")

    await support.setBehavior({ autoComplete: false, resumeMode: "wrong" })
    await expect(adapter.recoverSession({ ref, metadata: {} })).resolves.toBe("unknown")
    const calls = await support.readCalls()
    expect(calls.filter((call) => call.method === "turn/start")).toHaveLength(0)
  })

  it("reports admitted, not_admitted, and unknown submission states", async () => {
    const support = await fixture({ autoComplete: false })
    const adapter = await start(support)
    const { ref } = await startSession(adapter)
    expect(await adapter.submissionState(ref, "sub_1")).toBe("unknown")
    await adapter.submit({ session: ref, submission: "sub_1", text: "work" })
    expect(await adapter.submissionState(ref, "sub_1")).toBe("admitted")
    expect(await adapter.submissionState(ref, "sub_other")).toBe("not_admitted")
  })
})
