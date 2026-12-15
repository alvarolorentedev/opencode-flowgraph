import { describe, expect, it } from "vitest"
import { ProjectBusyError } from "../../src/state/concurrency.js"
import { InvalidHumanResponseError } from "../../src/execution/runner.js"
import { StorageValueTooLargeError } from "../../src/storage/filesystem.js"
import { toRpcError, type ErrorContext } from "../../src/adapters/opencode/rpc/errors.js"

function recorder() {
  const calls: Array<{ type: string; message: string; data?: unknown }> = []
  const context: ErrorContext = {
    error(type, message, data) {
      calls.push({ type, message, data })
      return { type }
    },
  }
  return { context, calls }
}

describe("toRpcError", () => {
  it("sends data for project_busy so the RPC host can encode the error", () => {
    const { context, calls } = recorder()
    toRpcError(context, new ProjectBusyError())
    expect(calls).toEqual([
      {
        type: "project_busy",
        message: "another workflow is active for this project",
        data: { message: "another workflow is active for this project" },
      },
    ])
  })

  it("maps an undeclared human outcome to invalid_input", () => {
    const { context, calls } = recorder()
    toRpcError(context, new InvalidHumanResponseError('outcome "maybe" is not declared for node "signoff"'))
    expect(calls).toEqual([
      {
        type: "invalid_input",
        message: 'outcome "maybe" is not declared for node "signoff"',
        data: { message: 'outcome "maybe" is not declared for node "signoff"' },
      },
    ])
  })

  it("reports a storage size rejection as a definitive invalid input", () => {
    const { context, calls } = recorder()
    toRpcError(context, new StorageValueTooLargeError("v1/runs/prj_1/run_1", 16 * 1024 * 1024))
    expect(calls).toEqual([
      {
        type: "invalid_input",
        message: "stored value at v1/runs/prj_1/run_1 exceeds the 16777216 byte storage limit",
        data: { message: "stored value at v1/runs/prj_1/run_1 exceeds the 16777216 byte storage limit" },
      },
    ])
  })
})
