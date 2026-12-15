import { afterEach, describe, expect, it } from "vitest"
import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawn } from "node:child_process"
import { createInterface } from "node:readline"
import { PLUGIN_VERSION } from "../../../src/version.js"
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
    }, 10_000)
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

describe("Copilot MCP server", () => {
  it("lists supervision tools and fails closed without host-attested workspace metadata", async () => {
    const project = await fs.mkdtemp(path.join(os.tmpdir(), "flowgraph-copilot-mcp-"))
    roots.push(project)
    const client = startServer(project)
    try {
      const initialized = await client.request("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: { elicitation: {} },
        clientInfo: { name: "test", version: "1" },
      })
      expect(initialized.serverInfo).toEqual({ name: "flowgraph", version: PLUGIN_VERSION })
      client.notify("notifications/initialized")
      const listed = await client.request("tools/list")
      const names = (listed.tools as Message[]).map((tool) => tool.name)
      for (const name of [
        "flowgraph_list",
        "flowgraph_setup",
        "flowgraph_validate",
        "flowgraph_run",
        "flowgraph_runs",
        "flowgraph_status",
        "flowgraph_pause",
        "flowgraph_resume",
        "flowgraph_cancel",
        "flowgraph_respond",
        "flowgraph_permission",
      ]) {
        expect(names).toContain(name)
      }
      const missing = await client.request("tools/call", { name: "flowgraph_list", arguments: {} })
      expect(missing.isError).toBe(true)
      expect(JSON.parse(missing.content[0].text).error).toMatch(/could not verify the open project/u)

      const spoofed = await client.request("tools/call", {
        name: "flowgraph_list",
        arguments: { workspace: project },
        _meta: { [COPILOT_WORKSPACE_META]: project },
      })
      expect(spoofed.isError).toBe(true)
      expect(JSON.parse(spoofed.content[0].text).error).toMatch(/model-supplied workspace/u)
    } finally {
      await client.stop()
    }
  }, 20_000)
})
