#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js"
import type { ServerCapabilities } from "@modelcontextprotocol/sdk/types.js"
import { CODEX_MCP_CAPABILITIES } from "./mcp-context.js"
import { codexExecutionContext, createCodexMcpRuntime, setupCodexStarter } from "./mcp-host.js"
import { createFlowgraphMcpServer } from "../mcp/server.js"

const { server, shutdown: stop } = createFlowgraphMcpServer({
  kind: "codex",
  graph: true,
  extras: false,
  capabilities: CODEX_MCP_CAPABILITIES as ServerCapabilities,
  context: codexExecutionContext,
  createRuntime: createCodexMcpRuntime,
  setup: setupCodexStarter,
})

let shuttingDown: Promise<void> | undefined
function shutdown(): Promise<void> {
  shuttingDown ??= (async () => {
    await stop()
    process.exit(0)
  })()
  return shuttingDown
}

process.stdin.once("end", () => { void shutdown() })
process.once("SIGTERM", () => { void shutdown() })
process.once("SIGINT", () => { void shutdown() })
await server.connect(new StdioServerTransport())
