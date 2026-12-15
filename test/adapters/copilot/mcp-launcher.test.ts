import { afterEach, describe, expect, it } from "vitest"
import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawn } from "node:child_process"

const roots: string[] = []
afterEach(async () => Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true }))))

function run(command: string, args: string[], env: NodeJS.ProcessEnv = {}): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] })
    let stdout = ""
    let stderr = ""
    child.stdout.on("data", (chunk) => { stdout += String(chunk) })
    child.stderr.on("data", (chunk) => { stderr += String(chunk) })
    child.on("error", reject)
    child.on("close", (code) => resolve({ code, stdout, stderr }))
  })
}

describe("flowgraph-mcp launcher", () => {
  it("falls back to the published npx package when a Git install has no local dist bundle", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "flowgraph-mcp-launcher-"))
    roots.push(root)
    const plugin = path.join(root, "plugin")
    const bin = path.join(root, "bin")
    await fs.mkdir(plugin, { recursive: true })
    await fs.mkdir(bin, { recursive: true })
    await fs.copyFile(path.resolve("flowgraph-mcp.mjs"), path.join(plugin, "flowgraph-mcp.mjs"))
    const fakeNpx = path.join(bin, "npx")
    await fs.writeFile(fakeNpx, "#!/bin/sh\nprintf '%s\\n' \"$@\"\n")
    await fs.chmod(fakeNpx, 0o755)
    const result = await run(process.execPath, [path.join(plugin, "flowgraph-mcp.mjs")], {
      PATH: `${bin}:${process.env.PATH ?? ""}`,
    })
    expect(result.code).toBe(0)
    expect(result.stdout.trim().split("\n")).toEqual([
      "--yes",
      "--package",
      "@alvarolorentedev/opencode-flowgraph@next",
      "flowgraph-mcp",
    ])
  })

  it("runs the packaged local dist bundle when present", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "flowgraph-mcp-launcher-local-"))
    roots.push(root)
    await fs.mkdir(path.join(root, "dist"), { recursive: true })
    await fs.copyFile(path.resolve("flowgraph-mcp.mjs"), path.join(root, "flowgraph-mcp.mjs"))
    await fs.writeFile(path.join(root, "dist", "flowgraph-mcp.js"), "console.log('local-mcp-bundle')\n")
    const result = await run(process.execPath, [path.join(root, "flowgraph-mcp.mjs")], {
      PATH: "",
    })
    expect(result.code).toBe(0)
    expect(result.stdout).toContain("local-mcp-bundle")
  })
})
