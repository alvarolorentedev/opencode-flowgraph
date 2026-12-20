import { describe, expect, it } from "vitest"
import { ExecutionSupervisor, type ScopeTarget, type SupervisorNotice } from "../gui/supervision.js"
import type { SupervisionExecution, SupervisionOutput } from "../gui/model.js"

const target: ScopeTarget = { serverId: "local", directory: "/repo" }

function execution(overrides: Partial<SupervisionExecution> = {}): SupervisionExecution {
  return {
    runID: "run-1",
    workflowID: "release",
    objective: "Prepare the release",
    project: { id: "project-1", canonical: "/repo", directory: "/repo" },
    status: "blocked",
    revision: 1,
    currentNode: "build",
    activeSteps: [],
    completedSteps: 1,
    attention: [{
      kind: "human_input",
      key: "run-1:human_input:step-1:100",
      message: "Approve the release",
      since: 100,
      notifiable: true,
    }],
    runSessionID: "session-1",
    startedAt: 50,
    createdAt: 40,
    updatedAt: 100,
    elapsedMs: 50,
    ...overrides,
  }
}

function output(executions: SupervisionExecution[]): SupervisionOutput {
  return { generatedAt: 1, project: { id: "project-1", canonical: "/repo", directory: "/repo" }, executions }
}

describe("global execution supervisor", () => {
  it("hydrates silently, notifies once for a new condition, and keeps failures stale without finishing runs", async () => {
    let value = output([execution({ attention: [] , status: "running" })])
    let fail = false
    const notices: SupervisorNotice[] = []
    const supervisor = new ExecutionSupervisor({
      scopes: () => [target],
      load: async () => {
        if (fail) throw new Error("disconnected")
        return value
      },
      notify: (notice) => notices.push(notice),
      onChange: () => {},
    })

    await supervisor.refresh()
    expect(notices).toHaveLength(0)

    value = output([execution()])
    await supervisor.refresh()
    expect(notices).toHaveLength(1)
    expect(notices[0]!.attention.kind).toBe("human_input")

    await supervisor.refresh()
    expect(notices).toHaveLength(1)

    fail = true
    await supervisor.refresh()
    expect(supervisor.snapshot().failures).toEqual([target])
    expect(supervisor.snapshot().rows[0]!.execution.status).toBe("blocked")
    expect(notices).toHaveLength(1)

    fail = false
    value = output([execution({
      attention: [{
        kind: "recovery",
        key: "run-1:recovery:step-1:200",
        message: "Host restarted",
        since: 200,
        notifiable: true,
      }],
    })])
    await supervisor.refresh()
    expect(notices).toHaveLength(1)
    expect(supervisor.snapshot().rows[0]!.execution.attention[0]!.kind).toBe("recovery")
  })

  it("deduplicates concurrent refreshes and replaces project snapshots", async () => {
    let loads = 0
    let release: (() => void) | undefined
    const supervisor = new ExecutionSupervisor({
      scopes: () => [target],
      load: async () => {
        loads += 1
        await new Promise<void>((resolve) => { release = resolve })
        return output([execution()])
      },
      notify: () => {},
      onChange: () => {},
    })
    const first = supervisor.refresh()
    const second = supervisor.refresh()
    await Promise.resolve()
    release?.()
    await Promise.all([first, second])
    expect(loads).toBe(1)
    expect(supervisor.snapshot().rows).toHaveLength(1)
  })
})
