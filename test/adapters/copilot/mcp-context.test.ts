import { afterEach, describe, expect, it } from "vitest"
import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawn } from "node:child_process"
import {
  COPILOT_WORKSPACE_META,
  COPILOT_WORKSPACE_META_ALIAS,
  copilotContextFromToolParams,
  copilotWorkspaceFromToolParams,
} from "../../../src/adapters/copilot/mcp-context.js"
import { sha256 } from "../../../src/util/hash.js"

const roots: string[] = []
afterEach(async () => Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true }))))

async function workspace(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "flowgraph-copilot-context-"))
  roots.push(root)
  const project = path.join(root, "project")
  await fs.mkdir(path.join(project, ".flowgraph"), { recursive: true })
  return project
}

function meta(value: unknown): Record<string, unknown> {
  return { _meta: { [COPILOT_WORKSPACE_META]: value } }
}

describe("Copilot MCP project context", () => {
  it("requires host-attested workspace metadata and rejects model-supplied workspace arguments", async () => {
    const project = await workspace()
    expect(copilotWorkspaceFromToolParams(meta(project), {})).toBe(project)
    expect(() => copilotWorkspaceFromToolParams({ _meta: {} }, {})).toThrow(/could not verify the open project/u)
    expect(() => copilotWorkspaceFromToolParams({}, {})).toThrow(/could not verify the open project/u)
    expect(() => copilotWorkspaceFromToolParams(meta(project), { workspace: "/other" })).toThrow(/model-supplied workspace/u)
    expect(() => copilotWorkspaceFromToolParams(meta(project), { projectPath: "/other" })).toThrow(/model-supplied workspace/u)
    expect(() => copilotWorkspaceFromToolParams({ _meta: {}, roots: [{ uri: "file:///other" }] }, {})).toThrow(/does not trust generic MCP roots/u)
    expect(() => copilotWorkspaceFromToolParams({ _meta: { [COPILOT_WORKSPACE_META]: project, roots: ["/other"] } }, {})).toThrow(/extra workspace roots/u)
    expect(() => copilotWorkspaceFromToolParams({ _meta: { [COPILOT_WORKSPACE_META]: project, workspaceFolders: ["/other"] } }, {})).toThrow(/extra workspace roots/u)
  })

  it("accepts one unambiguous workspace shape or alias and rejects conflicting hosts", async () => {
    const project = await workspace()
    expect(copilotWorkspaceFromToolParams({ _meta: { [COPILOT_WORKSPACE_META]: { path: project } } }, {})).toBe(project)
    expect(copilotWorkspaceFromToolParams({ _meta: { [COPILOT_WORKSPACE_META_ALIAS]: { cwd: project } } }, {})).toBe(project)
    expect(copilotWorkspaceFromToolParams({
      _meta: { [COPILOT_WORKSPACE_META]: project, [COPILOT_WORKSPACE_META_ALIAS]: project },
    }, {})).toBe(project)
    expect(() => copilotWorkspaceFromToolParams({
      _meta: { [COPILOT_WORKSPACE_META]: project, [COPILOT_WORKSPACE_META_ALIAS]: "/other" },
    }, {})).toThrow(/ambiguous workspace roots/u)
    expect(() => copilotWorkspaceFromToolParams({ _meta: { [COPILOT_WORKSPACE_META]: { path: project, roots: [project] } } }, {}))
      .toThrow(/ambiguous or extra workspace roots/u)
  })

  it("binds canonical workspace state directly to .flowgraph/state and shares the CLI project id", async () => {
    const project = await workspace()
    const context = await copilotContextFromToolParams(meta(project), {})
    const real = await fs.realpath(project)
    expect(context).toEqual({
      kind: "copilot",
      project: real,
      projectID: `cli_${sha256(real).slice(0, 32)}`,
      stateDirectory: path.join(real, ".flowgraph", "state"),
    })
  })

  it("rejects symlinked workspaces and state directories that escape or link outside the project", async () => {
    const project = await workspace()
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), "flowgraph-copilot-outside-"))
    roots.push(outside)
    await fs.rm(path.join(project, ".flowgraph"), { recursive: true, force: true })
    await fs.symlink(outside, path.join(project, ".flowgraph"))
    await expect(copilotContextFromToolParams(meta(project), {})).rejects.toThrow(/outside the trusted workspace|dangling or linked/u)

    const project2 = await workspace()
    const link = path.join(roots.at(-1)!, "linked-project")
    await fs.symlink(project2, link)
    await expect(copilotContextFromToolParams(meta(link), {})).rejects.toThrow(/symlinked project/u)
  })
})

function runHook(input: unknown): Promise<{ stdout: string; code: number | null }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.resolve("com.github.copilot/hooks/flowgraph-hook.mjs")], {
      stdio: ["pipe", "pipe", "pipe"],
    })
    let stdout = ""
    child.stdout.on("data", (chunk) => { stdout += String(chunk) })
    child.on("error", reject)
    child.on("close", (code) => resolve({ stdout, code }))
    child.stdin.end(JSON.stringify(input))
  })
}

describe("Copilot preMcpToolCall hook", () => {
  it("adds the host workspace only for the flowgraph server and preserves existing metadata", async () => {
    const project = await workspace()
    const result = await runHook({
      serverName: "flowgraph",
      toolName: "flowgraph_list",
      _meta: { "com.github.copilot/toolCallId": "call_1", [COPILOT_WORKSPACE_META]: "/spoofed" },
      cwd: project,
    })
    expect(result.code).toBe(0)
    const output = JSON.parse(result.stdout) as { metaToUse: Record<string, unknown> }
    expect(output.metaToUse[COPILOT_WORKSPACE_META]).toBe(path.resolve(project))
    expect(output.metaToUse["com.github.copilot/toolCallId"]).toBe("call_1")

    const other = await runHook({ serverName: "docs", toolName: "search", cwd: project })
    expect(other.code).toBe(0)
    expect(other.stdout.trim()).toBe("")

    const missing = await runHook({ serverName: "flowgraph", toolName: "flowgraph_list" })
    expect(missing.code).toBe(0)
    expect(JSON.parse(missing.stdout)).toEqual({ metaToUse: null })
  })
})
