import { afterEach, describe, expect, it, vi } from "vitest"
import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import { CopilotHarness } from "../../../src/adapters/copilot/harness.js"
import { resolveCopilotPermission, resolveCopilotPermissionFromApp } from "../../../src/adapters/copilot/mcp-host.js"
import type { CopilotMcpContext } from "../../../src/adapters/copilot/mcp-context.js"
import type { FlowgraphRuntime } from "../../../src/runtime/create.js"
import { createFakeCopilotSdk } from "../../fixtures/fake-copilot-sdk.js"
import { MemoryStorage } from "../../fixtures/memory.js"

const roots: string[] = []
afterEach(async () => Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true }))))

async function harnessFor(project: string): Promise<CopilotHarness> {
  const { sdk } = createFakeCopilotSdk({ discoveryAvailable: false })
  return new CopilotHarness({
    project,
    intake: {} as never,
    invocations: {} as never,
    storage: new MemoryStorage(),
    sdk,
  })
}

function runtimeFor(detail: unknown, harness: CopilotHarness): FlowgraphRuntime {
  return {
    service: { getRun: async () => detail },
    harness,
  } as unknown as FlowgraphRuntime
}

describe("FlowGraph permission tool", () => {
  it("requires explicit user confirmation, only resolves one-shot decisions, and rejects read-only or elevated requests", async () => {
    const project = await fs.mkdtemp(path.join(os.tmpdir(), "flowgraph-permission-tool-"))
    roots.push(project)
    const context = { kind: "copilot", project, projectID: "cli_test", stateDirectory: path.join(project, ".flowgraph") } as CopilotMcpContext
    const harness = await harnessFor(project)
    const permission = { requestID: "perm_1", action: "shell", resources: ["git status"] }
    const detail = {
      readOnly: false,
      pendingPermissions: [permission],
      currentSteps: [{ sessionID: "session_1" }],
    }
    const pending = vi.spyOn(harness, "pendingPermissionRequest").mockResolvedValue({ kind: "shell", fullCommandText: "git status" })
    const resolve = vi.spyOn(harness, "resolvePermission").mockResolvedValue(true)
    const elicit = vi.fn(async (_message: string, _outcomes: string[]) => "approve-once")
    const result = await resolveCopilotPermission(context, runtimeFor(detail, harness), {
      runID: "run_1",
      requestID: "perm_1",
      decision: "approve-once",
    }, elicit)
    expect(result).toMatchObject({ runID: "run_1", requestID: "perm_1", decision: "approve-once", resolved: true })
    expect(elicit).toHaveBeenCalledTimes(1)
    expect(String(elicit.mock.calls[0]![0])).toContain("approve-once")
    expect(resolve).toHaveBeenCalledWith("session_1", "perm_1", "approve-once", undefined)

    await expect(resolveCopilotPermission(context, runtimeFor({ ...detail, readOnly: true }, harness), {
      runID: "run_1", requestID: "perm_1",
    }, elicit)).rejects.toThrow(/Another FlowGraph controller owns this workflow run/u)

    elicit.mockClear()
    resolve.mockClear()
    pending.mockResolvedValue({ kind: "write", fileName: path.join(project, "app.ts"), managedApprovalRequired: true } as never)
    await expect(resolveCopilotPermission(context, runtimeFor(detail, harness), {
      runID: "run_1", requestID: "perm_1",
    }, elicit)).rejects.toThrow(/cannot be approved/u)
    expect(elicit).not.toHaveBeenCalled()
    expect(resolve).not.toHaveBeenCalled()
  })

  it("resolves an explicit panel one-shot decision with token-bound revision, ownership, pending, and non-elevated validation", async () => {
    const project = await fs.mkdtemp(path.join(os.tmpdir(), "flowgraph-permission-app-"))
    roots.push(project)
    const context = { kind: "copilot", project, projectID: "cli_test", stateDirectory: path.join(project, ".flowgraph") } as CopilotMcpContext
    const harness = await harnessFor(project)
    const permission = { requestID: "perm_1", action: "shell", resources: ["git status"] }
    const detail = {
      run: { revision: 7 },
      readOnly: false,
      pendingPermissions: [permission],
      currentSteps: [{ sessionID: "session_1" }],
    }
    const pending = vi.spyOn(harness, "pendingPermissionRequest").mockResolvedValue({ kind: "shell", fullCommandText: "git status" })
    const resolve = vi.spyOn(harness, "resolvePermission").mockResolvedValue(true)
    const args = {
      runID: "run_1",
      expectedRevision: 7,
      requestID: "perm_1",
      decision: "reject",
      feedback: "not now",
    }
    await expect(resolveCopilotPermissionFromApp(context, runtimeFor(detail, harness), args))
      .resolves.toEqual({ runID: "run_1", requestID: "perm_1", decision: "reject", resolved: true })
    expect(resolve).toHaveBeenCalledWith("session_1", "perm_1", "reject", "not now")

    resolve.mockClear()
    await expect(resolveCopilotPermissionFromApp(context, runtimeFor(detail, harness), {
      ...args, expectedRevision: 6,
    })).rejects.toThrow(/revision changed/u)
    expect(resolve).not.toHaveBeenCalled()

    await expect(resolveCopilotPermissionFromApp(context, runtimeFor({ ...detail, readOnly: true }, harness), args))
      .rejects.toThrow(/Another FlowGraph controller owns this workflow run/u)
    await expect(resolveCopilotPermissionFromApp(context, runtimeFor({
      ...detail, pendingPermissions: [],
    }, harness), args)).rejects.toThrow(/no pending permission request/u)
    await expect(resolveCopilotPermissionFromApp(context, runtimeFor(detail, harness), {
      ...args, decision: "approve-session",
    })).rejects.toThrow(/Only one-shot approve-once or reject/u)
    expect(resolve).not.toHaveBeenCalled()

    pending.mockResolvedValue({ kind: "write", fileName: path.join(project, "app.ts"), managedApprovalRequired: true } as never)
    await expect(resolveCopilotPermissionFromApp(context, runtimeFor(detail, harness), args))
      .rejects.toThrow(/cannot be approved/u)
    expect(resolve).not.toHaveBeenCalled()

    pending.mockResolvedValue({ kind: "shell", fullCommandText: "git status" })
    await expect(resolveCopilotPermissionFromApp(context, runtimeFor(detail, harness), {
      ...args, decision: "approve-once",
    })).resolves.toEqual({ runID: "run_1", requestID: "perm_1", decision: "approve-once", resolved: true })
    expect(resolve).toHaveBeenCalledWith("session_1", "perm_1", "approve-once", "not now")
  })
})
