import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { describe, expect, it } from "vitest"
import { CopilotHarness } from "../../src/adapters/copilot/harness.js"
import type { HarnessAdapter } from "../../src/execution/harness.js"
import { WorkflowStore } from "../../src/state/store.js"
import { RunLockManager } from "../../src/state/concurrency.js"
import { WorkflowRunner } from "../../src/execution/runner.js"
import { createInvocationRegistry, ReportIntake } from "../../src/execution/report-intake.js"
import { MemoryStorage } from "../fixtures/memory.js"
import { createFakeCopilotSdk, type FakeSendContext } from "../fixtures/fake-copilot-sdk.js"
import {
  describeHarnessContract,
  type ContractFactory,
  type ContractScenario,
} from "./harness-suite.js"

const defaultScenario: ContractScenario = (input) => ({
  report: input.agent === "developer"
    ? { outcome: "done", summary: "implemented", feedback: "", evidence: [] }
    : { outcome: "approved", summary: "approved", feedback: "", evidence: [] },
})

function promptContext(prompt: string): { nodeID: string; agent: string; text: string } {
  const nodeID = /^# Workflow node: (.+)$/mu.exec(prompt)?.[1]?.trim() ?? "unknown"
  const agent = /^Agent: (.+)$/mu.exec(prompt)?.[1]?.trim() ?? "unknown"
  return { nodeID, agent, text: prompt }
}

const copilotFactory: ContractFactory = (options = {}) => {
  const project = mkdtempSync(path.join(os.tmpdir(), "flowgraph-copilot-contract-"))
  const agentDir = path.join(project, ".github", "agents")
  mkdirSync(agentDir, { recursive: true })
  const developerPath = path.join(agentDir, "developer.agent.md")
  const reviewerPath = path.join(agentDir, "reviewer.agent.md")
  writeFileSync(developerPath, [
    "---", "name: developer", "description: Developer agent", "tools: [read, edit]", "---",
    "You implement the workflow node.", "",
  ].join("\n"))
  writeFileSync(reviewerPath, [
    "---", "name: reviewer", "description: Reviewer agent", "tools: [read]", "---",
    "You review the workflow node.", "",
  ].join("\n"))

  const storage = new MemoryStorage()
  const store = new WorkflowStore(storage)
  const invocations = createInvocationRegistry()
  const intake = new ReportIntake(store, invocations)
  const variant = options.variant ?? {}
  const scenario = options.scenario ?? defaultScenario
  const { sdk, runtime } = createFakeCopilotSdk({
    discoveryAgents: [
      { id: "developer", name: "developer", displayName: "Developer", description: "Developer agent", path: developerPath, source: "project", userInvocable: true, tools: ["read", "edit"] },
      { id: "reviewer", name: "reviewer", displayName: "Reviewer", description: "Reviewer agent", path: reviewerPath, source: "project", userInvocable: true, tools: ["read"] },
    ],
    ...(variant.permissions === "unknown" ? { pendingPermissionsError: new Error("permissions query failed") } : {}),
    ...(variant.admission === "ambiguous" ? { eventsError: new Error("history unavailable") } : {}),
  })
  const harness = new CopilotHarness({
    project,
    intake,
    invocations,
    storage,
    sdk,
    corrections: variant.corrections !== false,
  })
  const prompts: Array<{ sessionID: string; agent: string; nodeID: string; stepID: string; text: string }> = []
  const counted = new Map<string, number>()
  const sessionPrompts = new WeakMap<FakeSendContext["session"], { nodeID: string; agent: string }>()
  let toolCounter = 0

  runtime.config.onSend = async (context: FakeSendContext) => {
    const raw = promptContext(context.options.prompt)
    const previous = sessionPrompts.get(context.session)
    const parsed = raw.nodeID === "unknown" || raw.agent === "unknown"
      ? previous === undefined ? raw : { ...raw, nodeID: previous.nodeID, agent: previous.agent }
      : raw
    if (raw.nodeID !== "unknown" && raw.agent !== "unknown") {
      sessionPrompts.set(context.session, { nodeID: raw.nodeID, agent: raw.agent })
    }
    const count = (counted.get(parsed.nodeID) ?? 0) + 1
    counted.set(parsed.nodeID, count)
    const behavior = scenario(parsed, count)
    if (behavior.pendingPermission) {
      context.emit({ type: "user.message", data: { clientTurnId: context.options.clientTurnId, messageId: context.messageId, content: context.options.prompt } })
      context.emit({
        type: "permission.requested",
        data: {
          requestId: "perm_contract",
          permissionRequest: { kind: "shell", fullCommandText: "git status" },
          promptRequest: { kind: "commands", fullCommandText: "git status", commands: [{ identifier: "git", readOnly: true }] },
        },
      })
      return
    }
    const delay = behavior.delayMs ?? 0
    const usage = behavior.usage ?? { input: 10, output: 5, reasoning: 0, cacheRead: 0, cacheWrite: 0, costUSD: 0, estimated: true as const, enforced: false as const, source: "provider_reported" as const, complete: true }
    const emitAccounting = () => {
      const apiCallId = `api_call_${++toolCounter}`
      context.emit({ type: "user.message", data: { clientTurnId: context.options.clientTurnId, messageId: context.messageId, content: context.options.prompt } })
      context.emit({ type: "assistant.message", data: { apiCallId, messageId: `assistant_${apiCallId}`, content: "", originatingMessageId: context.messageId } })
      context.emit({
        type: "assistant.usage",
        data: {
          apiCallId,
          inputTokens: usage.input,
          outputTokens: usage.output,
          reasoningTokens: usage.reasoning,
          cacheReadTokens: usage.cacheRead,
          cacheWriteTokens: usage.cacheWrite,
        },
      })
      for (const [index, call] of (behavior.audit?.toolCalls ?? []).entries()) {
        const toolCallId = call.nativeID ?? `audit_${toolCounter}_${index}`
        context.emit({ type: "tool.execution_start", timestamp: new Date(call.at).toISOString(), data: { toolCallId, toolName: call.name, readOnly: !call.mutating } })
        context.emit({ type: "tool.execution_complete", timestamp: new Date(call.at).toISOString(), data: { toolCallId, toolName: call.name, success: call.status !== "error" } })
      }
    }
    const finish = async () => {
      if (context.session.disconnected || context.session.aborted) return
      if (behavior.outcome === "failed") {
        context.emit({ type: "session.error", data: { errorType: "query", message: "native failure", originatingMessageId: context.messageId } })
        return
      }
      if (behavior.unknownTerminal) {
        context.emit({ type: "session.shutdown", data: { shutdownType: "routine", codeChanges: { filesModified: 0, linesAdded: 0, linesRemoved: 0 } } })
        return
      }
      if (behavior.report) {
        const tool = context.session.tool("flowgraph_report")
        if (!tool?.handler) throw new Error("flowgraph_report tool was not registered")
        await tool.handler(behavior.report, {
          sessionId: context.session.sessionId,
          toolCallId: `report_call_${++toolCounter}`,
          toolName: "flowgraph_report",
        })
      }
      context.emit({ type: "session.idle", data: { aborted: false } })
    }
    if (delay >= 60_000) {
      emitAccounting()
      const timer = setTimeout(() => {
        runtime.timers.delete(timer)
        if (context.session.disconnected || context.session.aborted) return
        void finish().catch((error) => {
          if (!context.session.disconnected && !context.session.aborted) console.error("fake copilot finish failed", error)
        })
      }, delay)
      timer.unref?.()
      runtime.timers.add(timer)
      return
    }
    const timer = setTimeout(() => {
      runtime.timers.delete(timer)
      if (context.session.disconnected || context.session.aborted) return
      emitAccounting()
      void finish().catch((error) => {
        if (!context.session.disconnected && !context.session.aborted) console.error("fake copilot finish failed", error)
      })
    }, delay)
    timer.unref?.()
    runtime.timers.add(timer)
  }

  const wrapped: HarnessAdapter & { prompts: typeof prompts } = {
    get capabilities() { return harness.capabilities },
    listAgents: () => harness.listAgents(),
    resolveAgent: (agentRef) => harness.resolveAgent(agentRef),
    createSession: (input) => harness.createSession(input),
    submit: async (input) => {
      prompts.push({
        sessionID: input.session,
        agent: promptContext(input.text).agent,
        nodeID: promptContext(input.text).nodeID,
        stepID: input.metadata?.stepID ?? "unknown",
        text: input.text,
      })
      return await harness.submit(input)
    },
    inspect: (session) => harness.inspect(session),
    pendingPermissions: (session) => harness.pendingPermissions(session),
    cancel: (session) => harness.cancel(session),
    submissionState: (session, submission) => harness.submissionState(session, submission),
    observeSessionChanges: (listener) => harness.observeSessionChanges(listener),
    completionInstruction: (input) => harness.completionInstruction(input),
    close: () => harness.close(),
    prompts,
  }

  const runner = new WorkflowRunner({
    store,
    harness: wrapped,
    locks: new RunLockManager(),
    invocations,
    emit: async () => undefined,
    now: options.now ?? (() => 2_000),
    options: { pollIntervalMs: 5, recoveryGraceMs: 30 },
  })
  return {
    harness: wrapped,
    store,
    invocations,
    intake,
    runner,
    stop: async () => {
      await runner.shutdown()
      await harness.close()
      rmSync(project, { recursive: true, force: true })
    },
  }
}

describeHarnessContract("copilot SDK adapter (fake SDK)", copilotFactory)

describe("copilot contract fixture", () => {
  // Keeps the fixture honest about its non-adopting capabilities.
  it("declares configured/native discovery dynamically and never adopts legacy runs", async () => {
    const fixture = copilotFactory()
    try {
      expect(fixture.harness.capabilities.id).toBe("copilot")
      expect(fixture.harness.capabilities.sessions.adoptLegacyRuns).toBe(false)
    } finally {
      await fixture.stop()
    }
  })
})
