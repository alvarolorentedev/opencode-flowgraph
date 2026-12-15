import { NodeResultSchema, type NodeResult } from "../../workflow/schema.js"
import type { InvocationRegistry, ReportIntake } from "../../execution/report-intake.js"
import type { OpenCodePluginContext } from "./runtime.js"

export class ReportTool {
  constructor(
    private readonly ctx: OpenCodePluginContext,
    private readonly intake: ReportIntake,
    private readonly invocations: InvocationRegistry,
  ) {}

  async register(): Promise<void> {
    await this.ctx.tool.transform((editor) => {
      editor.namespace({
        name: "flowgraph",
        description: "Structured reporting for OpenCode agent workflow nodes.",
      })
      editor.add({
        name: "report",
        description:
          "Report the structured result of the current agent workflow node. " +
          "Only available inside sessions started by the OpenCode flowgraph plugin. " +
          "Call this exactly once when the node is finished. The orchestrator, not the agent, chooses the next node.",
        input: NodeResultSchema,
        options: { namespace: "flowgraph", codemode: false },
        execute: async (input: NodeResult, context) => {
          if (context.signal.aborted) throw new Error("workflow node was cancelled")
          const invocation = this.invocations.get(context.sessionID)
          if (!invocation) {
            throw new Error(
              "flowgraph_report is only available during an active workflow node session. " +
                "Finish the node normally or use the workflow RPC API to start a run.",
            )
          }
          if (!invocation.submission) throw new Error("workflow invocation has no submission fence")
          const messages = await this.ctx.session.context({ sessionID: context.sessionID as never }).catch(() => undefined)
          if (messages === undefined) {
            throw new Error("could not verify the current workflow turn for this report")
          }
          const promptIndex = messages.findIndex((message) =>
            message.type === "user" && message.id === invocation.submission)
          const messageIndex = messages.findIndex((message) => message.id === context.messageID)
          let nextPromptIndex = messages.length
          for (let index = promptIndex + 1; index < messages.length; index += 1) {
            if (messages[index]!.type === "user") { nextPromptIndex = index; break }
          }
          if (promptIndex < 0 || messageIndex <= promptIndex || messageIndex >= nextPromptIndex) {
            throw new Error(
              "flowgraph_report does not belong to the current workflow turn; stale tool calls cannot report results",
            )
          }
          await this.intake.submit({
            session: context.sessionID,
            submission: invocation.submission,
            messageRef: context.messageID,
            toolCallRef: context.id,
            result: input,
          })
          return { content: "Workflow outcome recorded. Finish your response without repeating completed work." }
        },
      })
    })
  }

  async requireTool(): Promise<void> {
    const tools = await this.ctx.tool.list()
    if (!tools.some((tool) => tool.id === "flowgraph_report")) {
      throw new Error("flowgraph_report tool was not registered")
    }
  }
}
