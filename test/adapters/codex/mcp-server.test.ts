import { once } from "node:events"
import { spawn } from "node:child_process"
import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import { createInterface } from "node:readline"
import { pathToFileURL } from "node:url"
import { afterEach, describe, expect, it } from "vitest"

const roots: string[] = []
afterEach(async () => Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true }))))

type Message = Record<string, any>

describe("Codex MCP server forwarding", () => {
  it("forwards and returns a complete long Unicode objective", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "flowgraph-mcp-forward-"))
    roots.push(root)
    const project = path.join(root, "project")
    const agents = path.join(project, ".codex", "agents")
    const workflows = path.join(project, ".flowgraph")
    const codexHome = path.join(root, "codex-home")
    await fs.mkdir(agents, { recursive: true })
    await fs.mkdir(workflows, { recursive: true })
    await fs.mkdir(codexHome, { recursive: true })
    await fs.writeFile(
      path.join(agents, "developer.toml"),
      'name = "developer"\ndescription = "Developer"\ndeveloper_instructions = "Implement the objective."\n',
    )
    await fs.writeFile(path.join(workflows, "human.yaml"), [
      "version: 1",
      "name: human",
      "entry: approve",
      "limits: { max_steps: 2 }",
      "nodes:",
      "  approve: { human: true, routes: { approved: complete } }",
      "",
    ].join("\n"))
    const fakeCodex = path.join(root, "codex")
    const fakeServer = path.join(root, "app-server.mjs")
    await fs.writeFile(fakeCodex, `#!/bin/sh\nexec node ${JSON.stringify(fakeServer)}\n`)
    await fs.chmod(fakeCodex, 0o755)
    await fs.writeFile(fakeServer, `#!/usr/bin/env node
import readline from "node:readline"
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line)
  if (message.method === "initialize") {
    process.stdout.write(JSON.stringify({ id: message.id, result: { serverInfo: { name: "fake", version: "test" } } }) + "\\n")
  }
})
`)

    const child = spawn(process.env.BUN_BIN ?? "bun", [path.resolve("src/adapters/codex/mcp-server.ts")], {
      cwd: project,
      env: { ...process.env, CODEX_HOME: codexHome, FLOWGRAPH_PLUGIN_ID: "flowgraph@flowgraph-test" },
      stdio: ["pipe", "pipe", "pipe"],
    })
    const reader = createInterface({ input: child.stdout })
    const pending = new Map<number, { resolve: (message: Message) => void; reject: (error: Error) => void }>()
    reader.on("line", (line) => {
      const message = JSON.parse(line) as Message
      const waiter = pending.get(message.id)
      if (!waiter) return
      pending.delete(message.id)
      message.error ? waiter.reject(new Error(String(message.error.message))) : waiter.resolve(message.result)
    })
    let nextID = 0
    const request = (method: string, params: Message = {}) => new Promise<Message>((resolve, reject) => {
      const id = ++nextID
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(new Error(`MCP request timed out: ${method}`))
      }, 10_000)
      pending.set(id, {
        resolve: (message) => { clearTimeout(timer); resolve(message) },
        reject: (error) => { clearTimeout(timer); reject(error) },
      })
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`)
    })
    const meta = {
      "codex/sandbox-state-meta": { sandboxCwd: pathToFileURL(project).href },
      "codex/sandbox-launcher": { codexExecutable: fakeCodex },
    }
    try {
      await request("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "1" } })
      const listed = await request("tools/list")
      const runTool = (listed.tools as Message[]).find((tool) => tool.name === "flowgraph_run")
      expect(runTool?.inputSchema.properties.objective.maxLength).toBeUndefined()

      const objective = `${"任务🙂é".repeat(11_000)}tail`
      expect(Buffer.byteLength(objective, "utf8")).toBeGreaterThan(128 * 1024)
      const started = await request("tools/call", {
        name: "flowgraph_run",
        arguments: { workflowID: "human", objective, requestID: "mcp-long-objective" },
        _meta: meta,
      })
      expect(started.isError).toBeUndefined()
      const summary = JSON.parse(started.content[0].text) as { runID: string; objective: string; status: string }
      expect(summary.objective).toBe(objective)

      let detail = { run: { status: "running", objective: "" } }
      for (let attempt = 0; attempt < 100 && detail.run.status === "running"; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 20))
        const status = await request("tools/call", { name: "flowgraph_status", arguments: { runID: summary.runID }, _meta: meta })
        detail = JSON.parse(status.content[0].text) as typeof detail
      }
      expect(detail.run.status).toBe("blocked")
      expect(detail.run.objective).toBe(objective)
    } finally {
      child.kill("SIGTERM")
      await Promise.race([once(child, "exit"), new Promise((resolve) => setTimeout(resolve, 3_000))])
      if (child.exitCode === null) child.kill("SIGKILL")
      reader.close()
    }
  }, 20_000)
})
