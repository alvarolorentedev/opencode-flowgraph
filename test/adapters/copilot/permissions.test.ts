import { afterEach, describe, expect, it } from "vitest"
import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import { createCopilotPermissionHandler } from "../../../src/adapters/copilot/permissions.js"

const roots: string[] = []
afterEach(async () => Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true }))))

async function setup(): Promise<{ project: string; outside: string }> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "flowgraph-copilot-permissions-"))
  roots.push(root)
  const project = path.join(root, "project")
  const outside = path.join(root, "outside")
  await fs.mkdir(path.join(project, ".github", "agents"), { recursive: true })
  await fs.mkdir(path.join(project, ".flowgraph"), { recursive: true })
  await fs.mkdir(path.join(project, "src"), { recursive: true })
  await fs.mkdir(outside, { recursive: true })
  await fs.writeFile(path.join(project, "AGENTS.md"), "instructions")
  await fs.writeFile(path.join(project, "opencode.json"), "{}")
  await fs.writeFile(path.join(project, "src", "app.ts"), "export {}")
  await fs.writeFile(path.join(outside, "secret.txt"), "outside")
  return { project, outside }
}

function request(value: Record<string, unknown>): never {
  return value as never
}

describe("Copilot permission policy", () => {
  it("denies every request by default", async () => {
    const { project } = await setup()
    const handler = createCopilotPermissionHandler("deny", project)
    for (const kind of ["read", "write", "shell", "url", "mcp", "memory", "custom-tool", "hook"]) {
      const result = await handler(request({
        kind,
        path: path.join(project, "src", "app.ts"),
        fileName: path.join(project, "src", "app.ts"),
        toolName: "flowgraph_report",
      }), { sessionId: "s1" })
      expect(result.kind).toBe("reject")
      expect((result as { feedback?: string }).feedback).toContain("deny-by-default")
    }
  })

  it("workspace policy approves only one-shot canonical read/write inside the workspace", async () => {
    const { project, outside } = await setup()
    const handler = createCopilotPermissionHandler("workspace", project)
    const read = await handler(request({ kind: "read", path: path.join(project, "src", "app.ts") }), { sessionId: "s1" })
    expect(read).toEqual({ kind: "approve-once" })
    const write = await handler(request({ kind: "write", fileName: path.join(project, "src", "new.ts") }), { sessionId: "s1" })
    expect(write).toEqual({ kind: "approve-once" })
    const report = await handler(request({ kind: "custom-tool", toolName: "flowgraph_report" }), { sessionId: "s1" })
    expect(report).toEqual({ kind: "approve-once" })
    const relative = await handler(request({ kind: "write", fileName: "src/relative.ts" }), { sessionId: "s1" })
    expect(relative).toEqual({ kind: "approve-once" })
  })

  it("requires explicit host per-request decisions and fails closed on errors or escalation", async () => {
    const { project } = await setup()
    const calls: Array<{ session: string; kind: unknown }> = []
    const approve = createCopilotPermissionHandler("deny", project, async (input) => {
      calls.push({ session: input.session, kind: input.request.kind })
      return input.request.kind === "shell" ? "approve-once" : input.request.kind === "url" ? "pending" : undefined
    })
    const shell = await approve(request({ kind: "shell", fullCommandText: "git status" }), { sessionId: "s1" })
    expect(shell).toEqual({ kind: "approve-once" })
    expect(calls).toEqual([{ session: "s1", kind: "shell" }])
    const url = await approve(request({ kind: "url", url: "https://example.test" }), { sessionId: "s1" })
    expect(url).toEqual({ kind: "no-result" })
    const read = await approve(request({ kind: "read", path: path.join(project, "src", "app.ts") }), { sessionId: "s1" })
    expect(read.kind).toBe("reject")
    expect((read as { feedback?: string }).feedback).toContain("deny-by-default")

    const throwing = createCopilotPermissionHandler("workspace", project, () => {
      throw new Error("host failure")
    })
    const failed = await throwing(request({ kind: "read", path: path.join(project, "src", "app.ts") }), { sessionId: "s1" })
    expect(failed.kind).toBe("reject")
    expect((failed as { feedback?: string }).feedback).toContain("denied by default")

    const approving = createCopilotPermissionHandler("deny", project, () => "approve-once")
    for (const elevated of [
      { kind: "write", fileName: path.join(project, "src", "app.ts"), managedApprovalRequired: true },
      { kind: "shell", fullCommandText: "curl", requestSandboxBypass: true },
      { kind: "write", fileName: path.join(project, "src", "app.ts"), sandboxPathGrant: { path: "/" } },
    ]) {
      expect((await approving(request(elevated), { sessionId: "s1" })).kind).toBe("reject")
    }
    expect((await approving(
      request({ kind: "write", fileName: path.join(project, "src", "app.ts") }),
      { sessionId: "s1", promptRequest: { kind: "write", managedApprovalRequired: true } } as never,
    )).kind).toBe("reject")
  })

  it("rejects protected paths, path escapes, symlinks, and all broader permission kinds", async () => {
    const { project, outside } = await setup()
    const handler = createCopilotPermissionHandler("workspace", project)
    const protectedPaths = [
      ".flowgraph/state/run.json",
      ".github/agents/developer.agent.md",
      ".github/copilot/config.json",
      ".opencode/agents/x.md",
      ".codex/agents/x.toml",
      ".git/config",
      "AGENTS.md",
      "opencode.json",
      "mcp.json",
    ]
    await fs.mkdir(path.join(project, ".github", "copilot"), { recursive: true })
    await fs.mkdir(path.join(project, ".opencode"), { recursive: true })
    await fs.mkdir(path.join(project, ".git"), { recursive: true })
    for (const relative of protectedPaths) {
      const result = await handler(request({ kind: "write", fileName: path.join(project, relative) }), { sessionId: "s1" })
      expect(result.kind).toBe("reject")
    }
    await fs.writeFile(path.join(project, ".github", "agents", "developer.agent.md"), "profile")
    expect((await handler(request({ kind: "read", path: path.join(project, ".github", "agents", "developer.agent.md") }), { sessionId: "s1" })).kind).toBe("reject")

    const symlink = path.join(project, "src", "link.txt")
    await fs.symlink(path.join(outside, "secret.txt"), symlink)
    expect((await handler(request({ kind: "write", fileName: symlink }), { sessionId: "s1" })).kind).toBe("reject")
    expect((await handler(request({ kind: "read", path: symlink }), { sessionId: "s1" })).kind).toBe("reject")
    expect((await handler(request({ kind: "write", fileName: path.join(outside, "new.txt") }), { sessionId: "s1" })).kind).toBe("reject")
    expect((await handler(request({ kind: "read", path: path.join(outside, "secret.txt") }), { sessionId: "s1" })).kind).toBe("reject")

    for (const kind of ["shell", "url", "mcp", "memory", "hook", "extension-management", "workflow"]) {
      const result = await handler(request({ kind, fullCommandText: "git status", url: "https://example.test" }), { sessionId: "s1" } as never)
      expect(result.kind).toBe("reject")
      expect((result as { feedback?: string }).feedback).toMatch(/denied .* request|does not allow/)
    }
    expect((await handler(request({ kind: "custom-tool", toolName: "other" }), { sessionId: "s1" })).kind).toBe("reject")
    expect((await handler(request({ kind: "write", fileName: path.join(project, "src", "app.ts"), managedApprovalRequired: true }), { sessionId: "s1" })).kind).toBe("reject")
    expect((await handler(
      request({ kind: "write", fileName: path.join(project, "src", "app.ts") }),
      { sessionId: "s1", promptRequest: { kind: "write", managedApprovalRequired: true } } as never,
    )).kind).toBe("reject")
    expect((await handler(request({ kind: "shell", requestSandboxBypass: true }), { sessionId: "s1" })).kind).toBe("reject")
    expect((await handler(request({ kind: "read", path: path.join(project, "src", "app.ts"), requestSandboxPermissive: true }), { sessionId: "s1" })).kind).toBe("reject")
    expect((await handler(request({ kind: "write", fileName: path.join(project, "src", "app.ts"), sandboxPathGrant: { path: "/" } }), { sessionId: "s1" })).kind).toBe("reject")
  })
})
