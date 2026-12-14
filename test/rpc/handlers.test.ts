import { describe, expect, it } from "vitest"
import { createRpcHandlers } from "../../src/adapters/opencode/rpc/handlers.js"
import { StateCorruptionError } from "../../src/state/store.js"
import type { CapabilitiesOutput } from "../../src/contract.js"
import type { WorkflowService } from "../../src/service.js"
import type { RunSummary } from "../../src/state/types.js"

function context() {
  return {
    error(type: string, message: string) {
      return { type, message }
    },
  }
}

const run: RunSummary = {
  runID: "run_1",
  workflowID: "sample",
  requestID: "request-1",
  project: { id: "prj_1", canonical: "/root", directory: "/root" },
  objective: "do it",
  status: "running",
  revision: 1,
  currentNode: "developer",
  nextNode: null,
  stepCount: 0,
  maxSteps: 3,
  createdAt: 1,
  updatedAt: 1,
  runSessionID: null,
  blocker: null,
  failure: null,
  usage: {
    input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0,
    costUSD: 0, estimated: true, enforced: false, source: "provider_reported",
  },
}

function handlers(findRun: (requestID: string) => Promise<RunSummary | undefined>) {
  return createRpcHandlers({ findRun } as unknown as WorkflowService, {} as CapabilitiesOutput)
}

describe("startRun RPC handler", () => {
  it("forwards a long Unicode objective verbatim", async () => {
    const objective = `${"任务🙂é".repeat(11_000)}tail`
    let received: { workflowID: string; objective: string; requestID: string } | undefined
    const rpc = createRpcHandlers({
      startRun: async (workflowID: string, value: string, requestID: string) => {
        received = { workflowID, objective: value, requestID }
        return run
      },
    } as unknown as WorkflowService, {} as CapabilitiesOutput)
    await expect(rpc.startRun({ workflowID: "sample", objective, requestID: "request-1" }, context()))
      .resolves.toEqual({ runID: run.runID, status: run.status, revision: run.revision })
    expect(received).toEqual({ workflowID: "sample", objective, requestID: "request-1" })
    expect(Buffer.byteLength(received!.objective, "utf8")).toBeGreaterThan(128 * 1024)
  })
})

describe("findRun RPC handler", () => {
  it("returns a found run and a positive not_found result", async () => {
    const rpc = handlers(async (requestID) => requestID === "request-1" ? run : undefined)
    await expect(rpc.findRun({ requestID: "request-1" }, context())).resolves.toEqual({ state: "found", run })
    await expect(rpc.findRun({ requestID: "missing" }, context())).resolves.toEqual({ state: "not_found" })
  })

  it("reports an unreadable inventory as an error, never as non-admission", async () => {
    const rpc = handlers(async () => { throw new StateCorruptionError("v1/runs/prj_1/bad", "invalid record") })
    await expect(rpc.findRun({ requestID: "request-1" }, context())).rejects.toMatchObject({
      type: "invalid_state",
      message: "invalid record",
    })
  })
})
