import { describe, expect, it } from "vitest"
import { supervisionExecution } from "../src/supervision.js"
import type { RunRecord } from "../src/state/types.js"

const project = { id: "project-1", canonical: "/repo/main", directory: "/repo/main" }

function run(overrides: Partial<RunRecord> = {}): RunRecord {
  return {
    schemaVersion: 1,
    runID: "run-1",
    workflowID: "release",
    requestID: "request-1",
    requestHash: "a".repeat(64),
    project,
    workflowHash: "b".repeat(64),
    workflowSnapshot: {
      version: 1,
      name: "release",
      entry: "build",
      limits: { max_steps: 20, timeout_seconds: 900 },
      nodes: {
        build: { type: "agent", agent: "builder", prompt: "Build", next: "review" },
        review: { type: "agent", label: "Review", agent: "reviewer", prompt: "Review", next: "complete" },
      },
    },
    sourceYamlKey: "source",
    objective: "Prepare the release",
    status: "blocked",
    revision: 3,
    createdAt: 100,
    updatedAt: 200,
    startedAt: 100,
    deadlineAt: 1_000,
    runSessionID: "session-1",
    currentNode: "build",
    nextNode: null,
    stepCount: 1,
    maxSteps: 20,
    activeStep: null,
    lastStep: null,
    steps: [],
    blocker: null,
    pendingPermissions: [],
    failure: null,
    pause: null,
    cancel: null,
    ...overrides,
  } as RunRecord
}

describe("supervision execution projection", () => {
  it("classifies a human gate without using transport or presentation state", () => {
    const value = supervisionExecution(run({
      blocker: { type: "human_input", message: "Approve the release", since: 150, nodeID: "build", stepID: "step-1" },
    }), 1_000)
    expect(value.attention).toEqual([expect.objectContaining({
      kind: "human_input",
      notifiable: true,
      message: "Approve the release",
      since: 150,
    })])
    expect(value.attention[0]!.key).toBe(supervisionExecution(run({
      blocker: { type: "human_input", message: "Approve the release", since: 150, nodeID: "build", stepID: "step-1" },
    }), 5_000).attention[0]!.key)
  })

  it("classifies confirmed failure and recovery once per occurrence", () => {
    const failure = supervisionExecution(run({
      status: "failed",
      completedAt: 900,
      failure: { code: "agent_failed", message: "Builder failed", nodeID: "build", stepID: "step-1" },
    }), 1_000)
    expect(failure.attention[0]).toEqual(expect.objectContaining({ kind: "failure", notifiable: true, since: 900 }))

    const recovery = supervisionExecution(run({
      blocker: { type: "node_interrupted", message: "The host restarted", since: 400, nodeID: "build", stepID: "step-1" },
    }), 1_000)
    expect(recovery.attention[0]).toEqual(expect.objectContaining({ kind: "recovery", notifiable: true }))
  })

  it("distinguishes scheduled recovery from manual recovery", () => {
    const branch = (retryAt?: number) => ({
      branches: [{
        id: "branch-1", workflowID: "release", nodeID: "build", calls: [], previous: [],
        blocker: { type: "recovery", message: "Interrupted", since: 400, nodeID: "build", stepID: "step-1" },
        ...(retryAt === undefined ? {} : { retryAt }),
      }],
      joins: {}, enteredForks: [], nextFork: 1, nextStep: 1,
    })
    const scheduled = supervisionExecution(run({ execution: branch(500) as unknown as RunRecord["execution"] }), 1_000)
    expect(scheduled.attention).toHaveLength(0)
    const manual = supervisionExecution(run({ execution: branch() as unknown as RunRecord["execution"] }), 1_000)
    expect(manual.attention).toEqual([expect.objectContaining({ kind: "recovery", notifiable: true })])
  })

  it("keeps native permission waits as attention without duplicating native notifications", () => {
    const value = supervisionExecution(run({
      pendingPermissions: [{ requestID: "permission-1", action: "write file", resources: ["src/a.ts"] }],
    }), 1_000)
    expect(value.attention).toEqual([expect.objectContaining({ kind: "permission", notifiable: false })])
  })

  it("reports active parallel stages and agents without a completion percentage", () => {
    const active = (stepID: string, nodeID: string, agentID: string, sessionID: string) => ({
      stepID, stepIndex: 1, attempt: 1, nodeID, agentID, sessionID,
      promptMessageID: `message-${stepID}`, startedAt: 300, workflowID: "release", callPath: [],
      phase: "prompted" as const, resultAttempts: 0,
    })
    const value = supervisionExecution(run({
      status: "running",
      activeStep: active("step-1", "build", "builder", "session-1"),
      execution: {
        branches: [{
          id: "branch-1", workflowID: "release", nodeID: "build", continuation: "next",
          previous: [], active: active("step-1", "build", "builder", "session-1"),
        }],
      } as unknown as RunRecord["execution"],
    }), 1_000)
    expect(value.activeSteps.map((step) => `${step.label}:${step.agentID}`)).toContain("build:builder")
    expect(JSON.stringify(value)).not.toMatch(/percent|progress/i)
  })
})
