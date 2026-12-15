import { once } from "node:events"
import { spawn } from "node:child_process"
import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import { createInterface } from "node:readline"
import { pathToFileURL } from "node:url"
import { afterEach, describe, expect, it } from "vitest"
import { PLUGIN_VERSION } from "../../../src/version.js"
import { SANDBOX_LAUNCHER, SANDBOX_STATE, SANDBOX_STATE_META } from "../../../src/adapters/codex/mcp-context.js"
import { GRAPH_RESOURCE_MIME, GRAPH_RESOURCE_URI, GRAPH_TOOL_NAME, GRAPH_VIEW_HTML } from "../../../src/adapters/codex/graph-view.js"

const roots: string[] = []
afterEach(async () => Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true }))))

type Message = Record<string, any>

function startMcp(cwd: string, env: NodeJS.ProcessEnv, onServerRequest?: (message: Message) => Message | undefined) {
  const child = spawn(process.env.BUN_BIN ?? "bun", [path.resolve("src/adapters/codex/mcp-server.ts")], {
    cwd,
    env: { ...process.env, ...env },
    stdio: ["pipe", "pipe", "pipe"],
  })
  const reader = createInterface({ input: child.stdout })
  const pending = new Map<number, { resolve: (message: Message) => void; reject: (error: Error) => void }>()
  reader.on("line", (line) => {
    const message = JSON.parse(line) as Message
    if (message.id !== undefined && message.method !== undefined) {
      const result = onServerRequest?.(message)
      const response = result === undefined
        ? { jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "unsupported client method" } }
        : { jsonrpc: "2.0", id: message.id, result }
      child.stdin.write(`${JSON.stringify(response)}\n`)
      return
    }
    if (message.id === undefined) return
    const waiter = pending.get(message.id)
    if (!waiter) return
    pending.delete(message.id)
    if (message.error) {
      const error = new Error(String(message.error.message)) as Error & { code?: number }
      error.code = message.error.code
      waiter.reject(error)
    } else {
      waiter.resolve(message.result)
    }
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
  const notify = (method: string, params: Message = {}) => {
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`)
  }
  const stop = async () => {
    if (child.exitCode === null) child.kill("SIGTERM")
    await Promise.race([once(child, "exit"), new Promise((resolve) => setTimeout(resolve, 5_000))])
    if (child.exitCode === null) child.kill("SIGKILL")
    reader.close()
    return child.exitCode
  }
  return { child, request, notify, stop }
}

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

    const elicitations: Message[] = []
    const client = startMcp(project, { CODEX_HOME: codexHome, FLOWGRAPH_PLUGIN_ID: "flowgraph@flowgraph-test" }, (message) => {
      if (message.method !== "elicitation/create") return undefined
      elicitations.push(message)
      return { action: "accept", content: { outcome: "approved" } }
    })
    const meta = {
      [SANDBOX_STATE_META]: { sandboxCwd: pathToFileURL(project).href },
      [SANDBOX_LAUNCHER]: { codexExecutable: fakeCodex },
    }
    try {
      await client.request("initialize", { protocolVersion: "2024-11-05", capabilities: { elicitation: {} }, clientInfo: { name: "test", version: "1" } })
      client.notify("notifications/initialized")
      const listed = await client.request("tools/list")
      const runTool = (listed.tools as Message[]).find((tool) => tool.name === "flowgraph_run")
      expect(runTool?.inputSchema.properties.objective.maxLength).toBeUndefined()

      const objective = `${"任务🙂é".repeat(11_000)}tail`
      expect(Buffer.byteLength(objective, "utf8")).toBeGreaterThan(128 * 1024)
      const started = await client.request("tools/call", {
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
        const status = await client.request("tools/call", { name: "flowgraph_status", arguments: { runID: summary.runID }, _meta: meta })
        detail = JSON.parse(status.content[0].text) as typeof detail
      }
      expect(detail.run.status).toBe("blocked")
      expect(detail.run.objective).toBe(objective)

      const codexGraph = await client.request("tools/call", {
        name: "flowgraph_graph",
        arguments: { runID: summary.runID },
        _meta: meta,
      })
      expect(codexGraph._meta).toBeUndefined()
      expect(codexGraph.structuredContent.appActions).toEqual({
        pause: false,
        resume: false,
        cancel: false,
        respond: false,
        permission: false,
      })
      expect(codexGraph.structuredContent.readOnly).toBe(false)
      expect(codexGraph.structuredContent.blockers[0].outcomes).toEqual(["approved"])
      const codexGraphText = JSON.parse(codexGraph.content[0].text) as Message
      expect(codexGraphText.diagram).toContain("Approve")
      expect(codexGraphText.controls.canRespond).toBe(true)

      const responded = await client.request("tools/call", {
        name: "flowgraph_respond",
        arguments: { runID: summary.runID },
        _meta: meta,
      })
      expect(responded.isError).toBeUndefined()
      expect(elicitations).toHaveLength(1)
      expect(elicitations[0]?.params?.message).toContain("Workflow decision for approve.")
      expect(elicitations[0]?.params?.requestedSchema?.properties?.outcome?.enum).toEqual(["approved"])
      expect(JSON.parse(responded.content[0].text).status).toBe("completed")
    } finally {
      expect(await client.stop()).toBe(0)
    }
  }, 20_000)

  it("negotiates MCP capabilities, serves tools and graph resource, and shuts down cleanly", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "flowgraph-mcp-protocol-"))
    roots.push(root)
    const codexHome = path.join(root, "codex-home")
    await fs.mkdir(codexHome, { recursive: true })
    const client = startMcp(root, { CODEX_HOME: codexHome })
    try {
      const initialized = await client.request("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {
          elicitation: {},
          extensions: {
            "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] },
            "openai/ui": { entrypoints: [{ type: "thread" }] },
          },
        },
        clientInfo: { name: "test", version: "1" },
      })
      expect(initialized.protocolVersion).toBe("2025-06-18")
      expect(initialized.serverInfo).toEqual({ name: "flowgraph", version: PLUGIN_VERSION })
      expect(initialized.capabilities.tools).toBeTruthy()
      expect(initialized.capabilities.resources).toBeTruthy()
      expect(initialized.capabilities.experimental).toMatchObject({
        [SANDBOX_STATE]: {},
        [SANDBOX_STATE_META]: {},
      })
      expect(initialized.capabilities.experimental[SANDBOX_LAUNCHER]).toBeUndefined()
      client.notify("notifications/initialized")

      const listed = await client.request("tools/list")
      expect((listed.tools as Message[]).map((tool) => tool.name)).toEqual([
        "flowgraph_list",
        "flowgraph_setup",
        "flowgraph_run",
        "flowgraph_status",
        GRAPH_TOOL_NAME,
        "flowgraph_pause",
        "flowgraph_resume",
        "flowgraph_cancel",
        "flowgraph_respond",
      ])
      const graphTool = (listed.tools as Message[]).find((tool) => tool.name === GRAPH_TOOL_NAME)
      expect(graphTool?.title).toBe("FlowGraph")
      expect(graphTool?._meta).toEqual({
        ui: { resourceUri: GRAPH_RESOURCE_URI },
        "openai/outputTemplate": GRAPH_RESOURCE_URI,
        "openai/ui": { entrypoints: [{ type: "thread" }] },
      })
      const runTool = (listed.tools as Message[]).find((tool) => tool.name === "flowgraph_run")
      expect(runTool?.description).toBe("Start a project workflow and return its run ID.")
      expect(runTool?.inputSchema.required).toEqual(["workflowID", "objective", "requestID"])
      expect(runTool?.inputSchema.properties.objective.maxLength).toBeUndefined()

      const resources = await client.request("resources/list")
      expect(resources.resources).toContainEqual({
        uri: GRAPH_RESOURCE_URI,
        name: "FlowGraph",
        mimeType: GRAPH_RESOURCE_MIME,
      })
      const resource = await client.request("resources/read", { uri: GRAPH_RESOURCE_URI })
      expect(resource.contents[0].uri).toBe(GRAPH_RESOURCE_URI)
      expect(resource.contents[0].mimeType).toBe(GRAPH_RESOURCE_MIME)
      expect(resource.contents[0]._meta).toEqual({ ui: { prefersBorder: true } })
      // Bun's direct TypeScript runner escapes non-ASCII raw template text; the packaged bundle preserves it.
      const decodedText = String(resource.contents[0].text).replace(/\\u([0-9a-f]{4})/gi, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)))
      expect(decodedText).toBe(GRAPH_VIEW_HTML)
      await expect(client.request("resources/read", { uri: "ui://flowgraph/missing.html" })).rejects.toMatchObject({ code: -32602 })

      const missingContext = await client.request("tools/call", { name: GRAPH_TOOL_NAME, arguments: {} })
      expect(missingContext.isError).toBe(true)
      expect(JSON.parse(missingContext.content[0].text).error).toMatch(/could not verify the open project/u)
    } finally {
      expect(await client.stop()).toBe(0)
    }
  }, 20_000)
})
