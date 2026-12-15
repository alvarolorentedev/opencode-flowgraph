import type { WorkflowMemoryTools } from "../../execution/memory-tools.js"
import type { OpenCodeMemoryToolExecutor } from "./report-tool.js"

/**
 * OpenCode transport adapter for the common server-bound memory tool handler.
 * The active workflow invocation is resolved server-side from context.sessionID.
 */
export function createOpenCodeMemoryTool(tools: WorkflowMemoryTools): OpenCodeMemoryToolExecutor {
  return async (input, context) => {
    if (context.signal.aborted) throw new Error("workflow node was cancelled")
    const result = await tools.execute(context.sessionID, input)
    return { content: JSON.stringify(result) }
  }
}
