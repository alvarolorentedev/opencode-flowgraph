import { afterEach, describe, expect, it } from "vitest"
import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  classifyCopilotWorkspacePermission,
  createCopilotPermissionHandler,
  createWorkspacePluginPermissionDecision,
} from "../../../src/adapters/copilot/permissions.js"

const roots: string[] = []
afterEach(async () => Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true }))))

async function project(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "flowgraph-copilot-plugin-permissions-"))
  roots.push(root)
  const directory = path.join(root, "project")
  await fs.mkdir(path.join(directory, "src"), { recursive: true })
  await fs.mkdir(path.join(directory, ".flowgraph", "state"), { recursive: true })
  await fs.writeFile(path.join(directory, "src", "app.ts"), "export {}")
  return directory
}

describe("Copilot plugin permission decision", () => {
  it("approves only workspace read/write once and leaves non-workspace requests pending", async () => {
    const directory = await project()
    expect(await classifyCopilotWorkspacePermission(directory, {
      kind: "write",
      fileName: path.join(directory, "src", "new.ts"),
    })).toBe("approve-once")
    expect(await classifyCopilotWorkspacePermission(directory, {
      kind: "read",
      path: path.join(directory, "src", "app.ts"),
    })).toBe("approve-once")
    expect(await classifyCopilotWorkspacePermission(directory, {
      kind: "shell",
      fullCommandText: "git status",
    })).toBe("pending")
    expect(await classifyCopilotWorkspacePermission(directory, {
      kind: "shell",
      fullCommandText: "rm -rf .flowgraph/state",
    })).toBe("reject")
    expect(await classifyCopilotWorkspacePermission(directory, {
      kind: "shell",
      commands: [{ identifier: "bash", fullCommandText: "cat .github/agents/developer.agent.md" }],
    })).toBe("reject")
    expect(await classifyCopilotWorkspacePermission(directory, {
      kind: "write",
      fileName: path.join(directory, "..", "outside.txt"),
    })).toBe("pending")
    expect(await classifyCopilotWorkspacePermission(directory, {
      kind: "write",
      fileName: path.join(directory, ".flowgraph", "state", "run.json"),
    })).toBe("reject")
    expect(await classifyCopilotWorkspacePermission(directory, {
      kind: "write",
      fileName: path.join(directory, "src", "app.ts"),
      managedApprovalRequired: true,
    })).toBe("reject")
  })

  it("returns no-result pending rather than auto-approving through the host handler", async () => {
    const directory = await project()
    const handler = createCopilotPermissionHandler("workspace", directory, createWorkspacePluginPermissionDecision(directory))
    const write = await handler({ kind: "write", fileName: path.join(directory, "src", "new.ts") } as never, { sessionId: "s1" })
    expect(write).toEqual({ kind: "approve-once" })
    const shell = await handler({ kind: "shell", fullCommandText: "git status" } as never, { sessionId: "s1" })
    expect(shell).toEqual({ kind: "no-result" })
    const protectedWrite = await handler({ kind: "write", fileName: path.join(directory, ".flowgraph", "state", "run.json") } as never, { sessionId: "s1" })
    expect(protectedWrite.kind).toBe("reject")
    const managed = await handler({
      kind: "shell",
      fullCommandText: "curl",
      managedApprovalRequired: true,
    } as never, { sessionId: "s1" })
    expect(managed.kind).toBe("reject")
  })
})
