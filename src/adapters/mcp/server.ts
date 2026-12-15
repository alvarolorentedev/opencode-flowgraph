#!/usr/bin/env node
import { randomUUID } from "node:crypto"
import { z } from "zod"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { ErrorCode, McpError, type CallToolResult, type ElicitRequestFormParams, type ServerCapabilities } from "@modelcontextprotocol/sdk/types.js"
import { registerAppResource } from "@modelcontextprotocol/ext-apps/server"
import type { FlowgraphRuntime } from "../../runtime/create.js"
import { PLUGIN_VERSION } from "../../version.js"
import {
  GRAPH_RESOURCE_MIME,
  GRAPH_RESOURCE_URI,
  GRAPH_TOOL_NAME,
  GRAPH_VIEW_HTML,
  graphResultMeta,
  graphSnapshot,
  graphToolMeta,
  hostSurfaces,
  latestRunID,
} from "../codex/graph-view.js"
import { RUN_STATUSES } from "../../state/types.js"

type Message = Record<string, any>

export type McpHostContext = {
  kind: "codex" | "copilot"
  project: string
  projectID: string
}

export type McpHost<C extends McpHostContext = McpHostContext> = {
  kind: "codex" | "copilot"
  context(params: unknown, args: Message): Promise<C>
  createRuntime(context: C): Promise<FlowgraphRuntime>
  setup(context: C, runtime: FlowgraphRuntime): Promise<Message>
  resolvePermission?: (context: C, runtime: FlowgraphRuntime, args: Message, elicit: (message: string, outcomes: string[]) => Promise<string>) => Promise<Message>
  /** Codex plugin exposes the graph app and its exact historical tool set. */
  graph: boolean
  /** Additional Copilot-compatible supervision and validation tools. */
  extras: boolean
  capabilities: ServerCapabilities
}

export type FlowgraphMcpServer = {
  server: McpServer
  shutdown(): Promise<void>
}

export function createFlowgraphMcpServer<C extends McpHostContext>(host: McpHost<C>): FlowgraphMcpServer {
  const runtimes = new Map<string, Promise<{ context: C; runtime: FlowgraphRuntime }>>()
  let shuttingDown: Promise<void> | undefined

  const server = new McpServer(
    { name: "flowgraph", version: PLUGIN_VERSION },
    { capabilities: host.capabilities },
  )

  const text = (value: unknown, isError = false): CallToolResult => ({
    content: [{ type: "text", text: JSON.stringify(value, null, 2) }],
    ...(isError ? { isError: true } : {}),
  })
  const toolResult = (value: unknown, structuredContent?: unknown, meta?: Message): CallToolResult => ({
    content: [{ type: "text", text: JSON.stringify(value, null, 2) }],
    ...(structuredContent === undefined ? {} : { structuredContent: structuredContent as Record<string, unknown> }),
    ...(meta === undefined ? {} : { _meta: meta }),
  })

  const runtimeFor = async (params: unknown, args: Message): Promise<{ context: C; runtime: FlowgraphRuntime }> => {
    const context = await host.context(params, args)
    const key = `${context.kind}:${context.projectID}`
    let pending = runtimes.get(key)
    if (!pending) {
      pending = (async () => ({ context, runtime: await host.createRuntime(context) }))()
      runtimes.set(key, pending)
      pending.catch(() => runtimes.delete(key))
    }
    return await pending
  }

  const elicit = async (message: string, outcomes: string[]): Promise<string> => {
    if (!server.server.getClientCapabilities()?.elicitation) {
      throw new Error("The host cannot collect a verified choice here. The run remains blocked until you answer in a supported prompt.")
    }
    let response
    try {
      response = await server.server.elicitInput({
        mode: "form",
        message,
        requestedSchema: {
          type: "object",
          properties: { outcome: { type: "string", title: "Choose an outcome", enum: outcomes } },
          required: ["outcome"],
          additionalProperties: false,
        } as unknown as ElicitRequestFormParams["requestedSchema"],
      }, { timeout: 120_000 })
    } catch (error) {
      if (error instanceof McpError && error.code === ErrorCode.RequestTimeout) {
        throw new Error("user interaction timed out waiting for elicitation/create")
      }
      throw error
    }
    const action = response.action
    const outcome = response.content?.outcome
    if (action !== "accept" || typeof outcome !== "string" || !outcomes.includes(outcome)) {
      throw new Error("No verified choice was received. The run remains blocked.")
    }
    return outcome
  }

  const callTool = async (
    name: string,
    args: Message,
    context: C,
    runtime: FlowgraphRuntime,
  ): Promise<CallToolResult> => {
    const api = runtime.service
    const surfaces = hostSurfaces(server.server.getClientCapabilities())
    switch (name) {
      case "flowgraph_list": {
        const [workflows, agents] = await Promise.all([api.listWorkflows(), runtime.harness.listAgents()])
        return text({
          ...workflows,
          agents,
          ...(runtime.repo.warning === undefined ? {} : { warning: runtime.repo.warning }),
          ...(workflows.workflows.length === 0 || agents.length === 0
            ? { setupAvailable: true, guidance: "Ask FlowGraph to set up a starter developer and reviewer workflow for this project." }
            : {}),
        })
      }
      case "flowgraph_setup":
        return text(await host.setup(context, runtime))
      case "flowgraph_validate": {
        if (typeof args.yaml === "string") {
          const view = await api.validateWorkflowSource(
            args.yaml,
            typeof args.workflowID === "string" && args.workflowID.length > 0 ? args.workflowID : undefined,
          )
          return text({
            ...(typeof args.workflowID === "string" ? { workflowID: args.workflowID } : {}),
            valid: view.valid,
            errors: view.errors,
            warnings: view.warnings,
            agents: view.agents ?? [],
          })
        }
        if (typeof args.workflowID === "string" && args.workflowID.length > 0) {
          const view = await api.getWorkflow(args.workflowID)
          return text({
            workflowID: args.workflowID,
            valid: view.valid,
            errors: view.errors,
            warnings: view.warnings,
            agents: view.agents ?? [],
          })
        }
        const listed = await api.listWorkflows()
        return text({
          valid: listed.workflows.every((workflow) => workflow.valid),
          directory: listed.directory,
          workflows: listed.workflows,
        })
      }
      case "flowgraph_run": {
        const contextID = typeof args.contextID === "string" && args.contextID.length > 0 ? args.contextID : undefined
        const memoryContextID = typeof args.memoryContextID === "string" ? args.memoryContextID : undefined
        return text(await api.startRun(
          String(args.workflowID),
          String(args.objective),
          String(args.requestID),
          {
            ...(contextID === undefined ? {} : { contextID }),
            ...(memoryContextID === undefined ? {} : { memoryContextID }),
          },
        ))
      }
      case "flowgraph_runs": {
        const status = typeof args.status === "string" && (RUN_STATUSES as readonly string[]).includes(args.status)
          ? args.status as (typeof RUN_STATUSES)[number]
          : undefined
        const limit = typeof args.limit === "number" && Number.isFinite(args.limit) ? args.limit : 50
        return text({ runs: await api.listRuns(status, limit) })
      }
      case "flowgraph_status": {
        const detail = await api.getRun(String(args.runID))
        const graph = graphSnapshot(await api.getRunGraph(String(args.runID)))
        return toolResult({
          run: detail.run,
          currentSteps: detail.currentSteps ?? [],
          blockers: detail.blockers ?? [],
          pendingPermissions: detail.pendingPermissions,
          resumable: detail.resumable,
          diagram: graph.diagramText,
        }, graph)
      }
      case GRAPH_TOOL_NAME: {
        const requested = typeof args.runID === "string" && args.runID ? args.runID : undefined
        const runID = requested ?? await latestRunID(api)
        if (runID === undefined) {
          const empty = { empty: true, message: "No FlowGraph run is available. Start one with flowgraph_run." }
          return toolResult(empty, empty, graphResultMeta(surfaces))
        }
        const graph = graphSnapshot(await api.getRunGraph(runID))
        return toolResult({
          runID: graph.runID,
          workflowID: graph.workflowID,
          revision: graph.revision,
          status: graph.status,
          activeNode: graph.activeNode,
          blockers: graph.blockers,
          pendingPermissions: graph.pendingPermissions,
          failure: graph.failure,
          diagram: graph.diagramText,
        }, graph, graphResultMeta(surfaces))
      }
      case "flowgraph_pause":
        return text(await api.pauseRun(String(args.runID), randomUUID(), Number(args.expectedRevision)))
      case "flowgraph_resume": {
        const graph = await api.getRunGraph(String(args.runID))
        const confirmRetry = graph.controls.resumeRequiresConfirmation &&
          await elicit("The workflow checkpoint may repeat native work. Retry only after the previous task is confirmed stopped?", ["retry_confirmed", "keep_blocked"]) === "retry_confirmed"
        if (graph.controls.resumeRequiresConfirmation && !confirmRetry) {
          throw new Error("The run remains blocked because retry was not confirmed.")
        }
        return text(await api.resumeRun(String(args.runID), randomUUID(), Number(args.expectedRevision), confirmRetry))
      }
      case "flowgraph_cancel":
        return text(await api.cancelRun(String(args.runID), randomUUID(), Number(args.expectedRevision)))
      case "flowgraph_respond": {
        const detail = await api.getRun(String(args.runID))
        const blocker = detail.blockers?.find((item) => item.type === "human_input")
        const nodeID = blocker?.nodeID
        const outcomes = blocker?.outcomes ?? []
        if (!blocker || !nodeID || outcomes.length === 0) throw new Error("This run has no human decision awaiting a response.")
        const choice = await elicit(`Workflow decision for ${nodeID}. ${blocker.message}`, outcomes)
        return text(await api.respondRun(String(args.runID), randomUUID(), detail.run.revision, {
          nodeID,
          gateID: blocker.review?.gateID,
          outcome: choice,
        }))
      }
      case "flowgraph_permission": {
        if (!host.resolvePermission) throw new Error("This host does not support permission decisions.")
        return text(await host.resolvePermission(context, runtime, args, elicit))
      }
      default:
        throw new Error(`Unknown FlowGraph tool ${name}`)
    }
  }

  const toolHandler = (name: string) => {
    return async (args: Message, extra: { _meta?: unknown }): Promise<CallToolResult> => {
      try {
        const { context, runtime } = await runtimeFor(extra, args ?? {})
        return await callTool(name, args ?? {}, context, runtime)
      } catch (error) {
        return text({ error: error instanceof Error ? error.message : String(error) }, true)
      }
    }
  }

  const schema = (shape: z.ZodRawShape) => z.object(shape).passthrough()
  const controlSchema = schema({ runID: z.string(), expectedRevision: z.number().int().min(0) })

  server.registerTool("flowgraph_list", {
    description: "Discover project workflows and agent profiles.",
    inputSchema: schema({}),
  }, toolHandler("flowgraph_list"))
  server.registerTool("flowgraph_setup", {
    description: "Create the FlowGraph starter workflow and missing developer and reviewer profiles without replacing existing files.",
    inputSchema: schema({}),
  }, toolHandler("flowgraph_setup"))
  if (host.extras) {
    server.registerTool("flowgraph_validate", {
      description: "Validate one workflow or all project workflows against configured agents.",
      inputSchema: schema({
        workflowID: z.string().optional().describe("Workflow name shown by flowgraph_list. Omit to validate all workflows."),
        yaml: z.string().optional().describe("Optional workflow YAML source to validate without saving it."),
      }),
    }, toolHandler("flowgraph_validate"))
  }
  server.registerTool("flowgraph_run", {
    description: "Start a project workflow and return its run ID.",
    inputSchema: schema({
      workflowID: z.string().describe("Workflow name shown by flowgraph_list."),
      objective: z.string().describe("The result the workflow should deliver."),
      requestID: z.string().describe("A unique value for this start request."),
      contextID: z.string().optional().describe("Opaque stable task context identity for authorized session reuse across runs."),
      memoryContextID: z.string().optional().describe("Optional opaque task context identity shared by authorized runs for this task."),
    }),
  }, toolHandler("flowgraph_run"))
  if (host.extras) {
    server.registerTool("flowgraph_runs", {
      description: "List workflow runs in this project workspace, including persisted supervision status.",
      inputSchema: schema({
        status: z.enum(RUN_STATUSES).optional(),
        limit: z.number().int().min(1).max(200).optional(),
      }),
    }, toolHandler("flowgraph_runs"))
  }
  server.registerTool("flowgraph_status", {
    description: "Inspect workflow progress, results, blockers, and pending permissions.",
    inputSchema: schema({ runID: z.string() }),
  }, toolHandler("flowgraph_status"))
  if (host.graph) {
    const graphTool = server.registerTool(GRAPH_TOOL_NAME, {
      title: "FlowGraph",
      description: "Show the workflow graph, active node, node states, blockers, and pending permissions for a FlowGraph run. If runID is omitted, show the latest run. The FlowGraph conversation panel uses this data; calling the tool does not guarantee the panel is focused.",
      inputSchema: schema({ runID: z.string().optional().describe("Run ID from flowgraph_run or flowgraph_status. Omit to use the latest run.") }),
    }, toolHandler(GRAPH_TOOL_NAME))
    Object.defineProperty(graphTool, "_meta", {
      enumerable: true,
      configurable: true,
      get: () => graphToolMeta(hostSurfaces(server.server.getClientCapabilities())),
    })
  }
  server.registerTool("flowgraph_pause", {
    description: "Pause a workflow after its active native turns drain.",
    inputSchema: controlSchema,
  }, toolHandler("flowgraph_pause"))
  server.registerTool("flowgraph_resume", {
    description: "Resume a paused workflow. Ambiguous work requires a verified user confirmation.",
    inputSchema: controlSchema,
  }, toolHandler("flowgraph_resume"))
  server.registerTool("flowgraph_cancel", {
    description: "Cancel a workflow and report whether native work stopped.",
    inputSchema: controlSchema,
  }, toolHandler("flowgraph_cancel"))
  server.registerTool("flowgraph_respond", {
    description: "Ask the user to choose an outcome for a blocked human workflow step.",
    inputSchema: schema({ runID: z.string() }),
  }, toolHandler("flowgraph_respond"))
  if (host.extras) {
    server.registerTool("flowgraph_permission", {
      description: "Ask the user to approve once or reject one pending native permission request for a FlowGraph run.",
      inputSchema: schema({
        runID: z.string(),
        requestID: z.string().describe("Pending permission request ID from flowgraph_status."),
        decision: z.enum(["approve-once", "reject"]).optional().describe("Optional requested decision; the user confirms the final one-shot decision."),
      }),
    }, toolHandler("flowgraph_permission"))
  }

  if (host.graph) {
    registerAppResource(server, "FlowGraph", GRAPH_RESOURCE_URI, {}, async () => ({
      contents: [{
        uri: GRAPH_RESOURCE_URI,
        mimeType: GRAPH_RESOURCE_MIME,
        text: GRAPH_VIEW_HTML,
        _meta: { ui: { prefersBorder: true } },
      }],
    }))
  }

  const shutdown = (): Promise<void> => {
    shuttingDown ??= (async () => {
      await server.close().catch(() => undefined)
      const values = await Promise.allSettled([...runtimes.values()])
      await Promise.allSettled(values.flatMap((result) =>
        result.status === "fulfilled" ? [result.value.runtime.shutdown()] : []))
    })()
    return shuttingDown
  }

  return { server, shutdown }
}
