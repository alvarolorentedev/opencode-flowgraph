import { afterEach, describe, expect, it } from "vitest"
import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawn } from "node:child_process"
import { createInterface } from "node:readline"
import { COPILOT_WORKSPACE_META } from "../../../src/adapters/copilot/mcp-context.js"

const roots: string[] = []
afterEach(async () => Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true }))))

type Message = Record<string, any>

function startServer(cwd: string) {
  const child = spawn(process.env.BUN_BIN ?? "bun", [path.resolve("src/adapters/copilot/mcp-server.ts")], {
    cwd,
    env: { ...process.env },
    stdio: ["pipe", "pipe", "pipe"],
  })
  const reader = createInterface({ input: child.stdout })
  const pending = new Map<number, (message: Message) => void>()
  reader.on("line", (line) => {
    const message = JSON.parse(line) as Message
    if (message.id === undefined) return
    const waiter = pending.get(message.id)
    if (!waiter) return
    pending.delete(message.id)
    waiter(message)
  })
  let nextID = 0
  const request = (method: string, params: Message = {}) => new Promise<Message>((resolve, reject) => {
    const id = ++nextID
    const timer = setTimeout(() => {
      pending.delete(id)
      reject(new Error(`MCP request timed out: ${method}`))
    }, 30_000)
    pending.set(id, (message) => {
      clearTimeout(timer)
      if (message.error) reject(new Error(String(message.error.message)))
      else resolve(message.result)
    })
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`)
  })
  const notify = (method: string, params: Message = {}) => {
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`)
  }
  const stop = async () => {
    if (child.exitCode === null) child.kill("SIGTERM")
    await new Promise((resolve) => child.once("exit", resolve))
    reader.close()
  }
  return { request, notify, stop }
}

async function snapshot(directory: string): Promise<Record<string, string>> {
  const files: Record<string, string> = {}
  const walk = async (current: string): Promise<void> => {
    for (const entry of await fs.readdir(current, { withFileTypes: true })) {
      const absolute = path.join(current, entry.name)
      if (entry.isDirectory()) await walk(absolute)
      else if (entry.isFile()) files[path.relative(directory, absolute)] = await fs.readFile(absolute, "utf8")
    }
  }
  await walk(directory)
  return files
}

describe("Copilot plugin uninstall preservation", () => {
  it("keeps project workflows, runtime state, and user agent profiles after MCP shutdown and plugin removal", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "flowgraph-copilot-uninstall-"))
    roots.push(root)
    const project = path.join(root, "project")
    const plugin = path.join(root, "plugin")
    await fs.mkdir(path.join(project, ".flowgraph"), { recursive: true })
    await fs.mkdir(path.join(project, ".github", "agents"), { recursive: true })
    await fs.mkdir(plugin, { recursive: true })

    const userWorkflow = [
      "version: 1",
      "name: human",
      "entry: approve",
      "limits: { max_steps: 2 }",
      "nodes:",
      "  approve: { human: true, routes: { approved: complete } }",
      "",
    ].join("\n")
    const userAgent = "---\nname: custom\ndescription: User-owned agent\n---\nUser-owned prompt.\n"
    await fs.writeFile(path.join(project, ".flowgraph", "human.yaml"), userWorkflow)
    await fs.writeFile(path.join(project, ".github", "agents", "custom.agent.md"), userAgent)
    await fs.writeFile(path.join(plugin, "plugin.json"), "{\"name\":\"flowgraph\"}\n")
    await fs.writeFile(path.join(plugin, "flowgraph-mcp.mjs"), "// cached plugin launcher\n")

    const client = startServer(plugin)
    const meta = { [COPILOT_WORKSPACE_META]: project }
    let runID: string
    try {
      await client.request("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: { elicitation: {} },
        clientInfo: { name: "test", version: "1" },
      })
      client.notify("notifications/initialized")

      const setup = await client.request("tools/call", { name: "flowgraph_setup", arguments: {}, _meta: meta })
      expect(setup.isError).toBeUndefined()
      const started = await client.request("tools/call", {
        name: "flowgraph_run",
        arguments: { workflowID: "human", objective: "Wait for approval", requestID: "uninstall-test" },
        _meta: meta,
      })
      expect(started.isError).toBeUndefined()
      runID = JSON.parse(started.content[0].text).runID as string
      expect(runID.length).toBeGreaterThan(0)
    } finally {
      await client.stop()
    }

    const before = await snapshot(project)
    expect(before[".flowgraph/human.yaml"]).toBe(userWorkflow)
    expect(before[".github/agents/custom.agent.md"]).toBe(userAgent)
    expect(before[".flowgraph/development.yaml"]).toContain("name: development")
    expect(before[".github/agents/developer.agent.md"]).toBeDefined()
    const stateFiles = Object.entries(before).filter(([name]) => name.startsWith(".flowgraph/state/"))
    expect(stateFiles.length).toBeGreaterThan(0)
    expect(stateFiles.some(([, contents]) => contents.includes(runID))).toBe(true)

    await fs.rm(plugin, { recursive: true, force: true })
    await expect(fs.access(plugin)).rejects.toThrow()

    const after = await snapshot(project)
    expect(after).toEqual(before)
  }, 60_000)
})
