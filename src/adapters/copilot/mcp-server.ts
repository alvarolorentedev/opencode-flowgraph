#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js"
import type { ServerCapabilities } from "@modelcontextprotocol/sdk/types.js"
import { CODEX_MCP_CAPABILITIES, SANDBOX_LAUNCHER, SANDBOX_STATE, SANDBOX_STATE_META } from "../codex/mcp-context.js"
import { codexExecutionContext, createCodexMcpRuntime, setupCodexStarter, type CodexMcpContext } from "../codex/mcp-host.js"
import { COPILOT_WORKSPACE_META, COPILOT_WORKSPACE_META_ALIAS, type CopilotMcpContext } from "./mcp-context.js"
import { copilotExecutionContext, createCopilotMcpRuntime, resolveCopilotPermission, resolveCopilotPermissionFromApp, setupCopilotStarterForMcp } from "./mcp-host.js"
import { createFlowgraphMcpServer, type McpHostContext } from "../mcp/server.js"

type Message = Record<string, any>
type AutoContext = CodexMcpContext | CopilotMcpContext

function record(value: unknown): Message | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Message : undefined
}

async function autoContext(params: unknown, args: Message = {}): Promise<AutoContext> {
  const metadata = record(record(params)?._meta)
  const hasCodex = metadata !== undefined && (metadata[SANDBOX_STATE] !== undefined ||
    metadata[SANDBOX_STATE_META] !== undefined || metadata[SANDBOX_LAUNCHER] !== undefined)
  const hasCopilot = metadata !== undefined && (metadata[COPILOT_WORKSPACE_META] !== undefined ||
    metadata[COPILOT_WORKSPACE_META_ALIAS] !== undefined)
  if (hasCodex && hasCopilot) {
    throw new Error("FlowGraph received ambiguous host workspace metadata and stopped safely.")
  }
  if (hasCodex) return await codexExecutionContext(params, args)
  return await copilotExecutionContext(params, args)
}

async function autoCreateRuntime(context: AutoContext) {
  return context.kind === "codex"
    ? await createCodexMcpRuntime(context)
    : await createCopilotMcpRuntime(context)
}

async function autoSetup(context: AutoContext, runtime: Parameters<typeof setupCodexStarter>[1]) {
  return context.kind === "codex"
    ? await setupCodexStarter(context, runtime)
    : await setupCopilotStarterForMcp(context, runtime)
}

async function autoResolvePermission(
  context: AutoContext,
  runtime: Parameters<typeof resolveCopilotPermission>[1],
  args: Message,
  elicit: (message: string, outcomes: string[]) => Promise<string>,
) {
  if (context.kind !== "copilot") {
    throw new Error("This host does not expose a pending permission decision surface to FlowGraph.")
  }
  return await resolveCopilotPermission(context, runtime, args, elicit)
}

async function autoResolveAppPermission(
  context: AutoContext,
  runtime: Parameters<typeof resolveCopilotPermissionFromApp>[1],
  args: Message,
) {
  if (context.kind !== "copilot") {
    throw new Error("This host does not expose a pending permission decision surface to FlowGraph.")
  }
  return await resolveCopilotPermissionFromApp(context, runtime, args)
}

const { server, shutdown: stop } = createFlowgraphMcpServer<AutoContext>({
  kind: "copilot",
  graph: true,
  extras: true,
  appTools: true,
  capabilities: CODEX_MCP_CAPABILITIES as ServerCapabilities,
  context: autoContext,
  createRuntime: autoCreateRuntime,
  setup: autoSetup,
  resolvePermission: autoResolvePermission,
  resolveAppPermission: autoResolveAppPermission,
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
