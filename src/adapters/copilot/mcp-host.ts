import { FileSystemStoragePort } from "../../storage/index.js"
import { createFlowgraphRuntime, type FlowgraphRuntime } from "../../runtime/create.js"
import { copilotContextFromToolParams, type CopilotMcpContext } from "./mcp-context.js"
import { CopilotHarness } from "./harness.js"
import { createWorkspacePluginPermissionDecision, isElevatedPermissionRequest } from "./permissions.js"
import { setupCopilotStarter } from "./setup.js"

type Message = Record<string, any>

export async function copilotExecutionContext(params: unknown, args: Message = {}): Promise<CopilotMcpContext> {
  return await copilotContextFromToolParams(params, args)
}

export async function createCopilotMcpRuntime(context: CopilotMcpContext): Promise<FlowgraphRuntime> {
  const storage = new FileSystemStoragePort({ directory: context.stateDirectory })
  let harness: CopilotHarness | undefined
  const runtime = await createFlowgraphRuntime({
    project: { id: context.projectID, canonical: context.project, directory: context.project },
    storage,
    harness: async (adapterContext) => {
      harness = new CopilotHarness({
        project: context.project,
        storage: adapterContext.storage,
        intake: adapterContext.intake,
        invocations: adapterContext.invocations,
        permissionPolicy: "workspace",
        permissionDecision: createWorkspacePluginPermissionDecision(context.project),
      })
      return harness
    },
  })
  try {
    await runtime.start()
    return runtime
  } catch (error) {
    await Promise.allSettled([runtime.shutdown(), harness?.close()])
    throw error
  }
}

export async function setupCopilotStarterForMcp(_context: CopilotMcpContext, runtime: FlowgraphRuntime): Promise<Record<string, unknown>> {
  return await setupCopilotStarter(runtime)
}

export async function resolveCopilotPermission(
  _context: CopilotMcpContext,
  runtime: FlowgraphRuntime,
  args: Message,
  elicit: (message: string, outcomes: string[]) => Promise<string>,
): Promise<Record<string, unknown>> {
  const runID = typeof args.runID === "string" ? args.runID : ""
  const requestID = typeof args.requestID === "string" ? args.requestID : ""
  if (runID.length === 0 || requestID.length === 0) {
    throw new Error("flowgraph_permission needs runID and requestID from flowgraph_status.")
  }
  if (args.decision !== undefined && args.decision !== "approve-once" && args.decision !== "reject") {
    throw new Error("Only one-shot approve-once or reject decisions are supported.")
  }
  const detail = await runtime.service.getRun(runID)
  if (detail.readOnly) {
    throw new Error("Another FlowGraph controller owns this workflow run; resolve its permission from that controller.")
  }
  const pending = detail.pendingPermissions.find((item) => item.requestID === requestID)
  if (!pending) throw new Error("This run has no pending permission request with that ID.")
  const harness = runtime.harness
  if (!(harness instanceof CopilotHarness)) {
    throw new Error("This run does not use the Copilot permission surface.")
  }
  const sessionIDs = [...new Set((detail.currentSteps ?? []).map((step) => step.sessionID))]
  let requestDetail: Record<string, any> | undefined
  let sessionID: string | undefined
  for (const candidate of sessionIDs) {
    const request = await harness.pendingPermissionRequest(candidate, requestID)
    if (request !== undefined) {
      requestDetail = request
      sessionID = candidate
      break
    }
  }
  if (sessionID === undefined) {
    throw new Error("FlowGraph could not verify the live session for this pending permission request; it was not approved.")
  }
  if (requestDetail && isElevatedPermissionRequest(requestDetail)) {
    throw new Error("Managed approval and sandbox escalation requests cannot be approved by FlowGraph.")
  }
  const resources = pending.resources.length > 0 ? ` (${pending.resources.join(", ")})` : ""
  const requested = typeof args.decision === "string" ? ` The model requested ${args.decision}.` : ""
  const choice = await elicit(
    `Permission request ${requestID}: ${pending.action}${resources}.${requested} Approve this one request once, or reject it?`,
    ["approve-once", "reject"],
  )
  if (choice !== "approve-once" && choice !== "reject") {
    throw new Error("No verified one-shot permission decision was received.")
  }
  const feedback = typeof args.feedback === "string" ? args.feedback : undefined
  const resolved = await harness.resolvePermission(sessionID, requestID, choice, feedback)
  if (!resolved) throw new Error("The pending permission request could not be resolved.")
  return { runID, requestID, decision: choice, resolved: true }
}
