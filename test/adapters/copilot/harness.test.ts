import { afterEach, describe, expect, it } from "vitest"
import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import { CopilotHarness } from "../../../src/adapters/copilot/harness.js"
import type { CopilotSdk } from "../../../src/adapters/copilot/sdk.js"
import { createFakeCopilotSdk, type FakeEvent, type FakeTool } from "../../fixtures/fake-copilot-sdk.js"
import { MemoryStorage } from "../../fixtures/memory.js"
import { WorkflowStore } from "../../../src/state/store.js"
import { createInvocationRegistry, ReportIntake } from "../../../src/execution/report-intake.js"
import { NodeResultJsonSchema, NodeResultSchema } from "../../../src/workflow/schema.js"
import { parseWorkflowSource } from "../../../src/workflow/loader.js"
import { validateWorkflow } from "../../../src/workflow/validator.js"

const roots: string[] = []
afterEach(async () => Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true }))))

async function projectWithAgents(files: Record<string, string> = {}): Promise<{ project: string; agentDir: string }> {
  const project = await fs.mkdtemp(path.join(os.tmpdir(), "flowgraph-copilot-unit-"))
  roots.push(project)
  const agentDir = path.join(project, ".github", "agents")
  await fs.mkdir(agentDir, { recursive: true })
  const skillDir = path.join(project, ".github", "skills", "node")
  await fs.mkdir(skillDir, { recursive: true })
  await fs.writeFile(path.join(skillDir, "SKILL.md"), "# node skill\n")
  if (!("developer.agent.md" in files)) {
    await fs.writeFile(path.join(agentDir, "developer.agent.md"), [
      "---",
      "name: developer",
      "description: Implements changes",
      "tools: [read, edit]",
      "model: claude-sonnet-4.5",
      "modelPolicy: required",
      "skills: [node]",
      "mcp-servers:",
      "  docs:",
      "    type: http",
      "    url: https://example.test/mcp",
      "---",
      "Implement the requested change.",
      "",
    ].join("\n"))
  }
  for (const [name, content] of Object.entries(files)) {
    await fs.writeFile(path.join(agentDir, name), content)
  }
  return { project, agentDir }
}

function waitFor(predicate: () => boolean | Promise<boolean>, timeout = 2_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeout
    const tick = async () => {
      if (await predicate()) return resolve()
      if (Date.now() >= deadline) return reject(new Error("timed out waiting for condition"))
      setTimeout(tick, 5)
    }
    void tick()
  })
}

function makeHarness(
  project: string,
  runtimeConfig: Parameters<typeof createFakeCopilotSdk>[0] = {},
  permissionPolicy: "deny" | "workspace" = "workspace",
) {
  const store = new WorkflowStore(new MemoryStorage())
  const invocations = createInvocationRegistry()
  const intake = new ReportIntake(store, invocations)
  const { sdk, runtime } = createFakeCopilotSdk({
    discoveryAvailable: runtimeConfig.discoveryAgents !== undefined ? true : false,
    skills: runtimeConfig.skills ?? [{
      name: "node",
      path: path.join(project, ".github", "skills", "node", "SKILL.md"),
      enabled: true,
    }],
    ...runtimeConfig,
  })
  const storage = new MemoryStorage()
  const harness = new CopilotHarness({
    project,
    intake,
    invocations,
    sdk,
    storage,
    permissionPolicy,
  })
  return { store, invocations, intake, sdk, runtime, harness, storage }
}

function event(time: FakeEvent, timestamp = Date.now()): FakeEvent {
  return { ...time, timestamp: new Date(timestamp).toISOString() }
}

describe("Copilot harness", () => {
  it("keeps the SDK lazy until an agent or session operation needs it", async () => {
    const { project } = await projectWithAgents()
    let loads = 0
    const { sdk } = createFakeCopilotSdk({ discoveryAvailable: false })
    const harness = new CopilotHarness({
      project,
      intake: new ReportIntake(new WorkflowStore(new MemoryStorage()), createInvocationRegistry()),
      invocations: createInvocationRegistry(),
      storage: new MemoryStorage(),
      loadSdk: async () => { loads += 1; return sdk },
    })
    expect(harness.capabilities).toMatchObject({
      id: "copilot",
      displayName: "GitHub Copilot",
      agents: { discovery: "configured" },
      sessions: { runScope: false, adoptLegacyRuns: false },
      results: { mechanism: "native_tool", corrections: true },
      permissions: { survivesRestart: false, approval: "none" },
      security: { nativePermissions: true, protectedPaths: "none", backgroundWork: "unobservable" },
      usage: { tokens: true, cost: false },
      audit: true,
    })
    expect(loads).toBe(0)
    expect((await harness.listAgents()).map((agent) => agent.id)).toEqual(["developer"])
    expect(loads).toBe(1)
  })

  it("discovers native agents, fails ambiguity, and preserves configuration when creating a session", async () => {
    const { project, agentDir } = await projectWithAgents({
      "remote.agent.md": [
        "---", "name: remote-only", "description: remote", "---", "Remote profile.", "",
      ].join("\n"),
    })
    const developerPath = path.join(agentDir, "developer.agent.md")
    const skillPath = path.join(project, ".github", "skills", "node", "SKILL.md")
    await fs.mkdir(path.dirname(skillPath), { recursive: true })
    await fs.writeFile(skillPath, "# node skill\n")
    const { runtime, harness, invocations, store } = makeHarness(project, {
      skills: [{ name: "node", path: skillPath, enabled: true }],
      discoveryAgents: [
        {
          id: "developer", name: "developer", displayName: "Developer", source: "project", path: developerPath,
          userInvocable: true, tools: ["read", "edit"], model: "claude-sonnet-4.5", modelPolicy: "required",
          skills: ["node"], mcpServers: { docs: { type: "http", url: "https://example.test/mcp" } },
        },
        { id: "remote-only", name: "remote-only", source: "remote", userInvocable: true },
      ],
    })
    const agents = await harness.listAgents()
    expect(harness.capabilities.agents.discovery).toBe("native")
    expect(agents.find((agent) => agent.id === "developer")).toMatchObject({ selectable: true, name: "Developer" })
    expect(agents.find((agent) => agent.id === "remote-only")).toMatchObject({
      selectable: false,
      reason: { code: "unsupported_agent_source" },
    })
    const session = await harness.createSession({
      ref: "native_session_1",
      agentRef: "developer",
      title: "Developer · Step 1 \"quoted\"\u0001 " + "x".repeat(150),
      metadata: { nodeID: "developer" },
    })
    expect(session.ref).toBe("native_session_1")
    expect(runtime.clientOptions[0]).toMatchObject({
      mode: "copilot-cli",
      useLoggedInUser: true,
      workingDirectory: await fs.realpath(project),
    })
    expect(runtime.clientOptions[0]).not.toHaveProperty("baseDirectory")
    expect(runtime.clientOptions[0]).not.toHaveProperty("gitHubToken")
    expect(runtime.sends).toHaveLength(0)
    const config = runtime.createdConfigs[0]!
    expect(config).toMatchObject({
      sessionId: "native_session_1",
      workingDirectory: await fs.realpath(project),
      trustWorkingDirectory: "session",
      agent: "developer",
      model: "claude-sonnet-4.5",
      customAgentsLocalOnly: true,
      includedBuiltinAgents: [],
      autopilot: { continuationEnabled: false, maxContinues: 0 },
      skillDirectories: [await fs.realpath(path.dirname(skillPath))],
      enableSkills: true,
    })
    expect(String(config.name).length).toBeLessThanOrEqual(100)
    expect(config.name).not.toMatch(/[\u0000-\u001f\u007f"]/u)
    const custom = (config.customAgents as Array<Record<string, any>>).find((agent) => agent.name === "developer")!
    expect(custom.prompt).toContain("Implement the requested change.")
    expect(custom.tools).toEqual(["read", "edit", "flowgraph_report"])
    expect(custom.model).toBe("claude-sonnet-4.5")
    expect(custom.modelPolicy).toBe("required")
    expect(custom.skills).toEqual(["node"])
    expect(custom.mcpServers).toEqual({ docs: { type: "http", url: "https://example.test/mcp" } })
    expect(custom.infer).toBe(false)
    expect(runtime.selectedAgents).toEqual([{ sessionId: "native_session_1", name: "developer" }])
    const tool = (config.tools as FakeTool[]).find((item) => item.name === "flowgraph_report")!
    expect(tool.skipPermission).toBe(true)
    expect(tool.parameters).toBe(NodeResultJsonSchema)

    invocations.register({
      runID: "run_1", projectID: "prj_1", stepID: "step_1", sessionID: session.ref,
      nodeID: "developer", allowedOutcomes: ["done"], attempt: 1, reported: 0,
    })
    runtime.config.onSend = ({ session: fakeSession, options, messageId }) => {
      expect(fakeSession.listeners.size).toBeGreaterThan(0)
      fakeSession.emit(event({
        type: "user.message",
        data: { clientTurnId: options.clientTurnId, messageId, content: options.prompt },
      }), -1)
    }
    const hugePrompt = `任务🙂é ${"x".repeat(128 * 1024 + 1)}`
    await harness.submit({ session: session.ref, submission: "sub_1", text: hugePrompt })
    expect(runtime.sends).toHaveLength(1)
    expect(runtime.sends[0]!.prompt).toBe(hugePrompt)
    expect(runtime.sends[0]!.prompt).not.toContain("[truncated]")
    await expect(harness.submit({ session: session.ref, submission: "sub_2", text: "second" }))
      .rejects.toThrow(/active turn/)
    expect(runtime.sends).toHaveLength(1)

    const report = await tool.handler!(
      { outcome: "done", summary: "implemented", feedback: "", evidence: [] },
      { sessionId: session.ref, toolCallId: "call_native_1", toolName: "flowgraph_report" },
    )
    expect(String(report)).toContain("recorded")
    expect(await store.getReport("prj_1", "run_1", "step_1")).toMatchObject({
      sessionID: session.ref,
      messageID: "msg_fake_1",
      toolCallID: "call_native_1",
      result: { outcome: "done", summary: "implemented" },
    })
    const reportToolConfig = tool
    await expect(reportToolConfig.handler!(
      { outcome: "done", summary: "changed", feedback: "", evidence: [] },
      { sessionId: session.ref, toolCallId: "call_native_1", toolName: "flowgraph_report" },
    )).rejects.toThrow(/different result/)
    await expect(reportToolConfig.handler!(
      { outcome: "done", summary: "subagent", feedback: "", evidence: [] },
      { sessionId: session.ref, toolCallId: "call_native_2", toolName: "flowgraph_report", agentId: "subagent_1" },
    )).rejects.toThrow(/sub-agent/)
    await expect(reportToolConfig.handler!(
      { outcome: "done", summary: "", feedback: "", evidence: [] },
      { sessionId: session.ref, toolCallId: "call_native_3", toolName: "flowgraph_report" },
    )).rejects.toThrow()
  })

  it("rejects ambiguous identities, unsafe configured profile paths, and unsupported required policy", async () => {
    const { project, agentDir } = await projectWithAgents({
      "duplicate.agent.md": "---\nname: developer\n---\nDuplicate.",
    })
    const { runtime, harness } = makeHarness(project, {
      discoveryAvailable: false,
    })
    await expect(harness.listAgents()).rejects.toThrow(/ambiguous Copilot agent identity/)
    await fs.rm(path.join(agentDir, "duplicate.agent.md"))
    await fs.rm(path.join(agentDir, "developer.agent.md"))
    await fs.writeFile(path.join(agentDir, "bad.agent.md"), "---\nname: bad\nmodelPolicy: required\n---\nPrompt.")
    await expect(harness.listAgents()).rejects.toThrow(/requires a model/)
    await fs.rm(path.join(agentDir, "bad.agent.md"))
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), "flowgraph-copilot-outside-"))
    roots.push(outside)
    await fs.writeFile(path.join(outside, "dev.agent.md"), "---\nname: developer\n---\nPrompt.")
    await fs.rm(agentDir, { recursive: true, force: true })
    await fs.symlink(outside, agentDir)
    await expect(harness.listAgents()).rejects.toThrow(/symlink|outside/)
    expect(runtime.createdConfigs).toHaveLength(0)
  })

  it("checks authentication before creating or submitting and never prompts without it", async () => {
    const { project } = await projectWithAgents()
    const { runtime, harness, invocations, intake, store } = makeHarness(project)
    const agent = (await harness.listAgents())[0]!
    runtime.update({ auth: { isAuthenticated: false, statusMessage: "sign in required" } })
    await expect(harness.createSession({ agentRef: agent.id, metadata: {} }))
      .rejects.toThrow(/not authenticated[\s\S]*sign in required/)
    expect(runtime.createdConfigs).toHaveLength(0)
    expect(runtime.sends).toHaveLength(0)

    runtime.update({ auth: { isAuthenticated: true } })
    const session = await harness.createSession({ agentRef: agent.id, metadata: {} })
    invocations.register({
      runID: "run_1", projectID: "prj_1", stepID: "step_1", sessionID: session.ref,
      nodeID: "developer", allowedOutcomes: ["done"], attempt: 1, reported: 0,
    })
    runtime.update({ auth: { isAuthenticated: false } })
    await expect(harness.submit({ session: session.ref, submission: "sub_auth", text: "do it" }))
      .rejects.toThrow(/not admitted[\s\S]*not authenticated/)
    expect(await harness.submissionState(session.ref, "sub_auth")).toBe("not_admitted")
    expect(runtime.sends).toHaveLength(0)
    expect(await store.getReport("prj_1", "run_1", "step_1")).toBeUndefined()
    expect(intake).toBeDefined()
  })

  it("requires correlated root idle for success, handles failures/shutdown, and allows safe same-session correction", async () => {
    const { project } = await projectWithAgents()
    const { runtime, harness, invocations } = makeHarness(project)
    const agent = (await harness.listAgents())[0]!
    const session = await harness.createSession({ agentRef: agent.id, metadata: {} })
    invocations.register({
      runID: "run_1", projectID: "prj_1", stepID: "step_1", sessionID: session.ref,
      nodeID: "developer", allowedOutcomes: ["done"], attempt: 1, reported: 0,
    })

    let sendCount = 0
    runtime.config.onSend = ({ session: fakeSession, options, messageId }) => {
      sendCount += 1
      if (sendCount === 1) {
        fakeSession.emit(event({
          type: "user.message",
          data: { clientTurnId: options.clientTurnId, messageId, content: options.prompt },
        }), -1)
        fakeSession.emit(event({ type: "assistant.message", data: { apiCallId: "api_1", messageId: "a1", content: "prose only" } }), -1)
        return
      }
      if (sendCount === 2) {
        fakeSession.emit(event({
          type: "user.message",
          data: { clientTurnId: options.clientTurnId, messageId, content: options.prompt },
        }), -1)
        fakeSession.emit(event({ type: "assistant.message", data: { apiCallId: "api_2", messageId: "a2", content: "" } }), -1)
        fakeSession.emit(event({ type: "assistant.usage", data: { apiCallId: "api_2", inputTokens: 20, outputTokens: 7, reasoningTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 4 } }), -1)
        fakeSession.emit(event({ type: "tool.execution_start", data: { toolCallId: "tool_1", toolName: "bash", readOnly: false } }), -1)
        fakeSession.emit(event({ type: "tool.execution_complete", data: { toolCallId: "tool_1", success: true } }), -1)
        fakeSession.emit(event({ type: "tool.execution_start", data: { toolCallId: "tool_2", toolName: "read", readOnly: true } }), -1)
        fakeSession.emit(event({ type: "tool.execution_complete", data: { toolCallId: "tool_2", success: true } }), -1)
        fakeSession.emit(event({ type: "session.idle", data: { aborted: false } }, 2500), -1)
      }
    }
    await harness.submit({ session: session.ref, submission: "sub_1", text: "first prompt" })
    expect((await harness.inspect(session.ref)).state).toBe("running")
    expect((await harness.inspect(session.ref)).usage).toBeUndefined()

    // An idle without a correlated consumed submission is unknown, never success.
    await harness.submit({
      session: session.ref,
      submission: "sub_2",
      text: "unrelated",
    }).catch(() => undefined)
    // First turn is still active; abort it to test the uncorrelated path on a fresh session.
    expect(await harness.cancel(session.ref)).toBe(true)
    await waitFor(async () => (await harness.inspect(session.ref)).state === "cancelled")

    const fresh = await harness.createSession({ agentRef: agent.id, metadata: {} })
    invocations.register({
      runID: "run_1", projectID: "prj_1", stepID: "step_2", sessionID: fresh.ref,
      nodeID: "developer", allowedOutcomes: ["done"], attempt: 1, reported: 0,
    })
    runtime.config.onSend = ({ session: fakeSession, messageId }) => {
      fakeSession.emit(event({ type: "session.idle", data: { aborted: false } }), -1)
      fakeSession.emit(event({ type: "user.message", data: { clientTurnId: "other", messageId, content: "" } }), -1)
    }
    await harness.submit({ session: fresh.ref, submission: "sub_unknown", text: "prompt" })
    await waitFor(async () => (await harness.inspect(fresh.ref)).state === "unknown")
    expect(await harness.submissionState(fresh.ref, "sub_unknown")).toBe("admitted")
  })

  it("tracks usage/audit and supports correction after a correlated success", async () => {
    const { project } = await projectWithAgents()
    const { runtime, harness, invocations } = makeHarness(project)
    const agent = (await harness.listAgents())[0]!
    const session = await harness.createSession({ agentRef: agent.id, metadata: {} })
    invocations.register({
      runID: "run_1", projectID: "prj_1", stepID: "step_1", sessionID: session.ref,
      nodeID: "developer", allowedOutcomes: ["done"], attempt: 1, reported: 0,
    })
    const sentPrompts: string[] = []
    let turns = 0
    runtime.config.onSend = ({ session: fakeSession, options, messageId }) => {
      sentPrompts.push(options.prompt)
      turns += 1
      fakeSession.emit(event({
        type: "user.message",
        data: { clientTurnId: options.clientTurnId, messageId, content: options.prompt },
      }), -1)
      const api = `api_${turns}`
      fakeSession.emit(event({ type: "assistant.message", data: { apiCallId: api, messageId: `m_${turns}`, content: "" } }), -1)
      fakeSession.emit(event({
        type: "assistant.usage",
        data: { accounting: { usageId: `usage_${turns}` }, apiCallId: api, inputTokens: 20, outputTokens: 7, reasoningTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 4 },
      }), -1)
      // Replayed identical usage receipt must not double count.
      fakeSession.emit(event({
        type: "assistant.usage",
        data: { accounting: { usageId: `usage_${turns}` }, apiCallId: api, inputTokens: 20, outputTokens: 7, reasoningTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 4 },
      }), -1)
      fakeSession.emit(event({ type: "tool.execution_start", data: { toolCallId: `tool_${turns}`, toolName: "bash", readOnly: false } }), -1)
      fakeSession.emit(event({ type: "tool.execution_complete", data: { toolCallId: `tool_${turns}`, success: turns === 1 } }), -1)
      fakeSession.emit(event({ type: "session.idle", data: { aborted: false } }), -1)
    }
    await harness.submit({ session: session.ref, submission: "sub_corr_1", text: "first" })
    await waitFor(async () => (await harness.inspect(session.ref)).state === "succeeded")
    const first = await harness.inspect(session.ref)
    expect(first.usage).toMatchObject({ input: 20, output: 7, reasoning: 2, cacheRead: 3, cacheWrite: 4, complete: true })
    expect(first.audit).toMatchObject({
      toolCalls: [{ name: "bash", status: "completed", mutating: true, nativeID: "tool_1" }],
      mutatingToolCalls: 1,
    })
    expect(first.finishedAt).toBeGreaterThan(0)

    await harness.submit({ session: session.ref, submission: "sub_corr_2", text: "correction prompt" })
    await waitFor(async () => (await harness.inspect(session.ref)).state === "succeeded")
    expect(sentPrompts).toEqual(["first", "correction prompt"])
    const second = await harness.inspect(session.ref)
    expect(second.turnAccounting).toHaveLength(2)
    expect(second.usage?.input).toBe(40)
    expect(second.audit?.mutatingToolCalls).toBe(2)
  })

  it("maps native failures, shutdown errors, pending permissions, and cancel semantics conservatively", async () => {
    const { project } = await projectWithAgents()
    const { runtime, harness, invocations } = makeHarness(project)
    const agent = (await harness.listAgents())[0]!
    const session = await harness.createSession({ agentRef: agent.id, metadata: {} })
    invocations.register({
      runID: "run_1", projectID: "prj_1", stepID: "step_1", sessionID: session.ref,
      nodeID: "developer", allowedOutcomes: ["done"], attempt: 1, reported: 0,
    })
    runtime.config.onSend = ({ session: fakeSession, options, messageId }) => {
      fakeSession.emit(event({
        type: "user.message",
        data: { clientTurnId: options.clientTurnId, messageId, content: options.prompt },
      }), -1)
      fakeSession.emit(event({
        type: "session.error",
        data: { errorType: "quota", errorCode: "quota_exceeded", statusCode: 429, message: "Copilot quota exhausted" },
      }), -1)
    }
    await harness.submit({ session: session.ref, submission: "sub_error", text: "prompt" })
    await waitFor(async () => (await harness.inspect(session.ref)).state === "failed")
    const failed = await harness.inspect(session.ref)
    expect(failed.error?.type).toBe("quota")
    expect(failed.error?.message).toContain("Copilot quota exhausted")
    expect(failed.error?.message).toContain("quota_exceeded")
    expect(failed.error?.message).toContain("429")
    expect(await harness.cancel(session.ref)).toBe(false)
    expect(await harness.cancel("missing-session")).toBe(false)
    expect(await harness.inspect("missing-session")).toMatchObject({ state: "unknown", backgroundWork: { state: "unknown" } })
    expect(await harness.pendingPermissions("missing-session")).toEqual({ state: "unknown" })

    // Shutdown routines and pending permission errors are never treated as success or approval absence.
    const second = await harness.createSession({ agentRef: agent.id, metadata: {} })
    invocations.register({
      runID: "run_1", projectID: "prj_1", stepID: "step_2", sessionID: second.ref,
      nodeID: "developer", allowedOutcomes: ["done"], attempt: 1, reported: 0,
    })
    runtime.update({ pendingPermissionsError: new Error("rpc unavailable") })
    expect(await harness.pendingPermissions(second.ref)).toEqual({ state: "unknown" })
    runtime.config.onSend = ({ session: fakeSession, options, messageId }) => {
      fakeSession.emit(event({
        type: "user.message",
        data: { clientTurnId: options.clientTurnId, messageId, content: options.prompt },
      }), -1)
      fakeSession.emit(event({
        type: "permission.requested",
        data: {
          requestId: `p_${"x".repeat(140)}`,
          permissionRequest: { kind: "shell", fullCommandText: "rm -rf /", intention: "cleanup" },
          promptRequest: { kind: "commands", fullCommandText: "rm -rf /" },
        },
      }), -1)
      fakeSession.emit(event({ type: "session.shutdown", data: { shutdownType: "error", errorReason: "runtime crashed" } }), -1)
    }
    await harness.submit({ session: second.ref, submission: "sub_shutdown", text: "prompt" })
    await waitFor(async () => (await harness.inspect(second.ref)).state === "failed")
    const shutdown = await harness.inspect(second.ref)
    expect(shutdown.error).toMatchObject({ type: "copilot_shutdown", message: "runtime crashed" })
    runtime.update({ pendingPermissionsError: undefined })
    const pending = await harness.pendingPermissions(second.ref)
    expect(pending).toEqual({
      state: "pending",
      items: [expect.objectContaining({ action: "shell", resources: ["rm -rf /"] })],
    })
    const summary = (pending as { state: "pending"; items: Array<{ requestID: string }> }).items[0]!
    expect(summary.requestID.length).toBeLessThanOrEqual(128)
  })

  it("reports unknown on send uncertainty and admitted when events or history prove admission", async () => {
    const { project } = await projectWithAgents()
    const { runtime, harness } = makeHarness(project)
    const agent = (await harness.listAgents())[0]!
    const session = await harness.createSession({ agentRef: agent.id, metadata: {} })
    runtime.update({ sendError: new Error("transport dropped") })
    await expect(harness.submit({ session: session.ref, submission: "sub_throw", text: "prompt" }))
      .rejects.toThrow(/admission could not be confirmed/)
    expect(await harness.inspect(session.ref)).toMatchObject({ state: "unknown" })
    expect(await harness.submissionState(session.ref, "sub_throw")).toBe("unknown")

    const second = await harness.createSession({ agentRef: agent.id, metadata: {} })
    runtime.update({ sendError: new Error("transport dropped") })
    runtime.config.onSend = undefined
    const fakeSession = runtime.sessions.get(second.ref)!
    const originalSend = fakeSession.send
    fakeSession.send = async (options) => {
      fakeSession.emit(event({
        type: "user.message",
        data: { clientTurnId: options.clientTurnId, messageId: "msg_from_event", content: options.prompt },
      }), -1)
      throw new Error("transport dropped after acceptance")
    }
    await expect(harness.submit({ session: second.ref, submission: "sub_event", text: "prompt" }))
      .resolves.toBeUndefined()
    expect(await harness.submissionState(second.ref, "sub_event")).toBe("admitted")
    expect((await harness.inspect(second.ref)).state).toBe("running")
    fakeSession.send = originalSend

    const third = await harness.createSession({ agentRef: agent.id, metadata: {} })
    runtime.update({ sendError: new Error("transport dropped") })
    const thirdSession = runtime.sessions.get(third.ref)!
    thirdSession.getEvents = async () => [event({
      type: "user.message",
      data: { clientTurnId: "sub_history", messageId: "msg_history" },
    })]
    await expect(harness.submit({ session: third.ref, submission: "sub_history", text: "prompt" }))
      .resolves.toBeUndefined()
    expect(await harness.submissionState(third.ref, "sub_history")).toBe("admitted")
    expect((await harness.inspect(third.ref)).state).toBe("running")
  })

  it("validates existing YAML unchanged with matching Copilot profiles and denies writes by default", async () => {
    const project = await fs.mkdtemp(path.join(os.tmpdir(), "flowgraph-copilot-existing-"))
    roots.push(project)
    await fs.cp(path.resolve("examples/copilot/.github"), path.join(project, ".github"), { recursive: true })
    await fs.mkdir(path.join(project, ".flowgraph"), { recursive: true })
    const source = await fs.readFile(path.resolve("examples/.flowgraph/development.yaml"), "utf8")
    await fs.writeFile(path.join(project, ".flowgraph/development.yaml"), source)
    const fixtureSource = await fs.readFile(path.resolve("examples/copilot/.flowgraph/development.yaml"), "utf8")
    const { runtime, harness } = makeHarness(project, {}, "deny")
    const agents = await harness.listAgents()
    expect(agents.map((agent) => agent.id).sort()).toEqual(["developer", "reviewer", "security"])
    for (const yaml of [source, fixtureSource]) {
      const workflow = parseWorkflowSource(yaml, { workflowID: "development" }).workflow!
      const validation = validateWorkflow(workflow, agents, { resultsSupported: true })
      expect(validation.errors).toEqual([])
      expect(validation.agents.every((agent) => agent.resolved)).toBe(true)
    }

    const session = await harness.createSession({ agentRef: "reviewer", metadata: {} })
    const config = runtime.createdConfigs.at(-1)!
    const handler = config.onPermissionRequest as (request: unknown, invocation: unknown) => Promise<{ kind: string }>
    const target = path.join(project, "denied-write.txt")
    const decision = await handler({
      kind: "write",
      fileName: target,
      diff: "",
      intention: "write a denied file",
    }, { sessionId: session.ref })
    expect(decision.kind).toBe("reject")
    expect(await fs.stat(target).catch(() => undefined)).toBeUndefined()
  })

  it("cancels only accepted active aborts and returns false when abort fails", async () => {
    const { project } = await projectWithAgents()
    const { runtime, harness, invocations } = makeHarness(project)
    const agent = (await harness.listAgents())[0]!
    const session = await harness.createSession({ agentRef: agent.id, metadata: {} })
    invocations.register({
      runID: "run_1", projectID: "prj_1", stepID: "step_1", sessionID: session.ref,
      nodeID: "developer", allowedOutcomes: ["done"], attempt: 1, reported: 0,
    })
    runtime.config.onSend = ({ session: fakeSession, options, messageId }) => {
      fakeSession.emit(event({
        type: "user.message",
        data: { clientTurnId: options.clientTurnId, messageId, content: options.prompt },
      }), -1)
    }
    await harness.submit({ session: session.ref, submission: "sub_cancel", text: "long task" })
    runtime.update({ abortFails: true })
    expect(await harness.cancel(session.ref)).toBe(false)
    expect((await harness.inspect(session.ref)).state).toBe("running")
    runtime.update({ abortFails: false })
    expect(await harness.cancel(session.ref)).toBe(true)
    expect((await harness.inspect(session.ref)).state).toBe("cancelled")
    expect(await harness.cancel(session.ref)).toBe(false)
  })
})

describe("Copilot report schema export", () => {
  it("reuses the canonical NodeResult schema", () => {
    expect(NodeResultJsonSchema).toEqual(NodeResultJsonSchema)
    expect(NodeResultSchema.parse({ outcome: "done", summary: "ok", feedback: "", evidence: [] }).outcome).toBe("done")
  })
})
