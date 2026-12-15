import { afterEach, describe, expect, it } from "vitest"
import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawn } from "node:child_process"
import { createInterface } from "node:readline"
import { PLUGIN_VERSION } from "../../../src/version.js"
import { COPILOT_WORKSPACE_META } from "../../../src/adapters/copilot/mcp-context.js"
import {
  APP_CONTEXT_META,
  APP_PERMISSION_TOOL_NAME,
  APP_RESPOND_TOOL_NAME,
  GRAPH_RESOURCE_URI,
} from "../../../src/adapters/codex/graph-view.js"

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
      reject(new Error(`MCP request timed out: ${method}${params.name ? ` ${String(params.name)}` : ""}`))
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

async function humanProject(): Promise<string> {
  const project = await fs.mkdtemp(path.join(os.tmpdir(), "flowgraph-copilot-mcp-"))
  roots.push(project)
  await fs.mkdir(path.join(project, ".flowgraph"), { recursive: true })
  await fs.writeFile(path.join(project, ".flowgraph", "human.yaml"), [
    "version: 1",
    "name: human",
    "entry: approve",
    "limits: { max_steps: 4 }",
    "nodes:",
    "  approve:",
    "    human: true",
    "    review: content",
    "    routes:",
    "      approved: complete",
    "      rejected: fail",
    "",
  ].join("\n"))
  return project
}

async function initialize(client: ReturnType<typeof startServer>, inline: boolean): Promise<Message> {
  const initialized = await client.request("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {
      elicitation: {},
      ...(inline
        ? { extensions: { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] } } }
        : {}),
    },
    clientInfo: { name: "test", version: "1" },
  })
  client.notify("notifications/initialized")
  return initialized
}

async function startBlockedRun(client: ReturnType<typeof startServer>, project: string): Promise<string> {
  const meta = { [COPILOT_WORKSPACE_META]: project }
  const started = await client.request("tools/call", {
    name: "flowgraph_run",
    arguments: { workflowID: "human", objective: "decide", requestID: "mcp-human" },
    _meta: meta,
  })
  expect(started.isError).toBeUndefined()
  const runID = (JSON.parse(started.content[0].text) as { runID: string }).runID
  let detail: Message | undefined
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const status = await client.request("tools/call", { name: "flowgraph_status", arguments: { runID }, _meta: meta })
    detail = JSON.parse(status.content[0].text) as Message
    if (detail.run?.status === "blocked") break
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  expect(detail?.run.status).toBe("blocked")
  return runID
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
      const tools = listed.tools as Message[]
      const names = tools.map((tool) => tool.name)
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
        APP_RESPOND_TOOL_NAME,
        APP_PERMISSION_TOOL_NAME,
      ]) {
        expect(names).toContain(name)
      }
      const graphTool = tools.find((tool) => tool.name === "flowgraph_graph")
      expect(graphTool?._meta).toBeUndefined()
      for (const name of [APP_RESPOND_TOOL_NAME, APP_PERMISSION_TOOL_NAME]) {
        const tool = tools.find((item) => item.name === name)
        expect(tool?._meta).toEqual({
          ui: { resourceUri: GRAPH_RESOURCE_URI, visibility: ["app"] },
        })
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
  }, 60_000)

  it("serves inline graph tokens, panel reads, and explicit human decisions on the same run", async () => {
    const project = await humanProject()
    const client = startServer(project)
    try {
      await initialize(client, true)
      const listed = await client.request("tools/list")
      const graphTool = (listed.tools as Message[]).find((tool) => tool.name === "flowgraph_graph")
      expect(graphTool?._meta).toEqual({
        ui: { resourceUri: GRAPH_RESOURCE_URI },
        "openai/outputTemplate": GRAPH_RESOURCE_URI,
      })
      const resources = await client.request("resources/list")
      expect(resources.resources).toContainEqual({
        uri: GRAPH_RESOURCE_URI,
        name: "FlowGraph",
        mimeType: "text/html;profile=mcp-app",
      })
      const resource = await client.request("resources/read", { uri: GRAPH_RESOURCE_URI })
      expect(resource.contents[0].mimeType).toBe("text/html;profile=mcp-app")

      const runID = await startBlockedRun(client, project)
      const graph = await client.request("tools/call", {
        name: "flowgraph_graph",
        arguments: { runID },
        _meta: { [COPILOT_WORKSPACE_META]: project },
      })
      expect(graph.isError).toBeUndefined()
      const token = graph._meta?.[APP_CONTEXT_META]
      expect(typeof token).toBe("string")
      expect(token.length).toBeGreaterThanOrEqual(16)
      expect(graph.content[0].text).not.toContain(token)
      expect(JSON.stringify(graph.structuredContent)).not.toContain(token)
      expect(graph.structuredContent.appActions).toEqual({
        pause: true,
        resume: true,
        cancel: true,
        respond: true,
        permission: true,
      })
      expect(graph.structuredContent.controls.canRespond).toBe(true)
      expect(graph.structuredContent.readOnly).toBe(false)
      const blocker = graph.structuredContent.blockers.find((item: Message) => item.type === "human_input")
      expect(blocker?.outcomes).toEqual(["approved", "rejected"])
      expect(typeof blocker?.gateID).toBe("string")
      expect(graph.structuredContent.diagramText).toContain("Approve")

      const panelStatus = await client.request("tools/call", {
        name: "flowgraph_status",
        arguments: { runID },
        _meta: { [APP_CONTEXT_META]: token },
      })
      expect(panelStatus.isError).toBeUndefined()
      expect(panelStatus.structuredContent.runID).toBe(runID)
      expect(panelStatus.content[0].text).not.toContain(token)

      const expectedRevision = graph.structuredContent.revision as number
      const baseArgs = {
        runID,
        expectedRevision,
        nodeID: blocker?.nodeID,
        gateID: blocker?.gateID,
        outcome: "approved",
      }
      const withoutToken = await client.request("tools/call", {
        name: APP_RESPOND_TOOL_NAME,
        arguments: baseArgs,
        _meta: { [COPILOT_WORKSPACE_META]: project },
      })
      expect(withoutToken.isError).toBe(true)
      expect(JSON.parse(withoutToken.content[0].text).error).toMatch(/requires the verified panel context/u)

      const unknownToken = await client.request("tools/call", {
        name: APP_RESPOND_TOOL_NAME,
        arguments: baseArgs,
        _meta: { [APP_CONTEXT_META]: "unknown-token-value-0000" },
      })
      expect(unknownToken.isError).toBe(true)
      expect(JSON.parse(unknownToken.content[0].text).error).toMatch(/invalid or expired/u)

      const conflicting = await client.request("tools/call", {
        name: APP_RESPOND_TOOL_NAME,
        arguments: baseArgs,
        _meta: { [APP_CONTEXT_META]: token, [COPILOT_WORKSPACE_META]: project },
      })
      expect(conflicting.isError).toBe(true)
      expect(JSON.parse(conflicting.content[0].text).error).toMatch(/conflicting panel context/u)

      const stale = await client.request("tools/call", {
        name: APP_RESPOND_TOOL_NAME,
        arguments: { ...baseArgs, expectedRevision: expectedRevision + 1 },
        _meta: { [APP_CONTEXT_META]: token },
      })
      expect(stale.isError).toBe(true)
      expect(JSON.parse(stale.content[0].text).error).toMatch(/revision changed/u)

      const undeclared = await client.request("tools/call", {
        name: APP_RESPOND_TOOL_NAME,
        arguments: { ...baseArgs, outcome: "not_declared" },
        _meta: { [APP_CONTEXT_META]: token },
      })
      expect(undeclared.isError).toBe(true)
      expect(JSON.parse(undeclared.content[0].text).error).toMatch(/not declared/u)

      const permission = await client.request("tools/call", {
        name: APP_PERMISSION_TOOL_NAME,
        arguments: { runID, expectedRevision, requestID: "missing", decision: "approve-once" },
        _meta: { [APP_CONTEXT_META]: token },
      })
      expect(permission.isError).toBe(true)
      expect(JSON.parse(permission.content[0].text).error).toMatch(/no pending permission request/u)

      const responded = await client.request("tools/call", {
        name: APP_RESPOND_TOOL_NAME,
        arguments: baseArgs,
        _meta: { [APP_CONTEXT_META]: token },
      })
      expect(responded.isError).toBeUndefined()
      expect(JSON.parse(responded.content[0].text).status).toBe("completed")
      const finalStatus = await client.request("tools/call", {
        name: "flowgraph_status",
        arguments: { runID },
        _meta: { [APP_CONTEXT_META]: token },
      })
      expect(finalStatus.structuredContent.status).toBe("completed")
      expect(finalStatus.structuredContent.terminal).toBe(true)
      expect(finalStatus.structuredContent.controls.canRespond).toBe(false)
    } finally {
      await client.stop()
    }
  }, 60_000)

  it("treats tokens as process-local and keeps non-UI text fallback", async () => {
    const project = await humanProject()
    const first = startServer(project)
    let token: string
    try {
      await initialize(first, true)
      const started = await first.request("tools/call", {
        name: "flowgraph_graph",
        arguments: {},
        _meta: { [COPILOT_WORKSPACE_META]: project },
      })
      token = started._meta[APP_CONTEXT_META]
      expect(typeof token).toBe("string")
    } finally {
      await first.stop()
    }
    const second = startServer(project)
    try {
      await initialize(second, false)
      const oldToken = await second.request("tools/call", {
        name: "flowgraph_status",
        arguments: { runID: "run_missing" },
        _meta: { [APP_CONTEXT_META]: token },
      })
      expect(oldToken.isError).toBe(true)
      expect(JSON.parse(oldToken.content[0].text).error).toMatch(/invalid or expired/u)

      const runID = await startBlockedRun(second, project)
      const graph = await second.request("tools/call", {
        name: "flowgraph_graph",
        arguments: { runID },
        _meta: { [COPILOT_WORKSPACE_META]: project },
      })
      expect(graph._meta).toBeUndefined()
      expect(graph.content[0].text).not.toContain(APP_CONTEXT_META)
      const fallback = JSON.parse(graph.content[0].text) as Message
      expect(fallback.diagram).toContain("Approve")
      expect(fallback.controls.canRespond).toBe(true)
      expect(fallback.blockers[0].outcomes).toEqual(["approved", "rejected"])
      expect(fallback.pendingPermissions).toEqual([])
      expect(fallback.nodes[0].sessionIDs).toEqual([])
      expect(fallback.appActions).toEqual({
        pause: false,
        resume: false,
        cancel: false,
        respond: false,
        permission: false,
      })
    } finally {
      await second.stop()
    }
  }, 60_000)
})
