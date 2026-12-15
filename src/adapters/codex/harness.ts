import { NodeResultJsonSchema, NodeResultSchema } from "../../core.js"
import { syntheticReportRef, type InvocationRegistry, type ReportIntake } from "../../execution/report-intake.js"
import { PLUGIN_VERSION } from "../../version.js"
import type { HarnessAdapter } from "../../execution/harness.js"
import { CodexNativeAdapter, type CodexCapabilities, type CodexSession } from "./native.js"

/**
 * FlowGraph workflow wrapper over the shared Codex native adapter. It adds
 * structured-result transport and correction turns; native session behavior
 * stays in `native.ts`.
 */
export class CodexHarness extends CodexNativeAdapter implements HarnessAdapter {
  override readonly capabilities: CodexCapabilities = {
    id: "codex-app-server", displayName: "Codex App Server", version: PLUGIN_VERSION,
    agents: { discovery: "configured" }, sessions: { runScope: false, adoptLegacyRuns: false, reuse: true },
    results: { mechanism: "structured_output", corrections: true },
    permissions: { survivesRestart: false, approval: "none" },
    security: { nativePermissions: true, protectedPaths: "best_effort", backgroundWork: "unobservable" },
    usage: { tokens: false, cost: false }, audit: true,
  }

  private readonly intake: ReportIntake
  private readonly invocations: InvocationRegistry

  constructor(input: {
    project: string
    agentDirectory: string
    sessionDirectory: string
    protectedStateDirectory: string
    codexHome: string
    codex: string
    pluginID: string
    intake: ReportIntake
    invocations: InvocationRegistry
  }) {
    super({
      workspace: input.project,
      agentDirectory: input.agentDirectory,
      sessionDirectory: input.sessionDirectory,
      protectedStateDirectory: input.protectedStateDirectory,
      codexHome: input.codexHome,
      codex: input.codex,
      pluginID: input.pluginID,
    })
    this.intake = input.intake
    this.invocations = input.invocations
  }

  protected override turnStartOptions(input: { correction: boolean }): Record<string, unknown> {
    return {
      outputSchema: NodeResultJsonSchema,
      approvalPolicy: input.correction ? "never" : "on-request",
      permissions: input.correction ? "flowgraph_correction" : "flowgraph_worker",
    }
  }

  protected override async consumeTurn(
    session: CodexSession,
    turn: any,
    items: readonly any[],
    message: string | undefined,
  ): Promise<void> {
    let candidate: unknown
    try { candidate = JSON.parse(message ?? "") } catch { session.state = "succeeded"; session.error = "Codex output was not valid JSON"; return }
    const parsed = NodeResultSchema.safeParse(candidate)
    if (!parsed.success) { session.state = "succeeded"; session.error = "Codex output did not match the FlowGraph result schema"; return }
    await this.consumeCompleted(session, { ...turn, items })
    if (!session.result) return
    session.result = parsed.data
    session.audit = this.auditFromItems(items, session.finishedAt!)
    session.state = "succeeded"
  }

  protected override async onRecoveredCompletedTurn(session: CodexSession, turn: any): Promise<void> {
    await this.consumeCompleted(session, turn)
  }

  private async consumeCompleted(session: CodexSession, turn: any): Promise<void> {
    if (session.result || !session.submission) return
    const items = turn?.items ?? []
    const message = items.filter((item: any) => item.type === "agentMessage").at(-1)
    try {
      const parsed = NodeResultSchema.parse(JSON.parse(message?.text ?? ""))
      const invocation = this.invocations.getBySubmission(session.ref, session.submission)
      if (!invocation) throw new Error("completed native work is waiting for FlowGraph recovery")
      await this.intake.submit({
        session: session.ref,
        submission: invocation.submission,
        messageRef: message?.id ?? turn.id,
        toolCallRef: syntheticReportRef(invocation.runID, invocation.stepID, session.ref, invocation.attempt), result: parsed,
      })
      session.result = parsed
      session.state = "succeeded"
    } catch (error) {
      session.state = "unknown"
      session.error = error instanceof Error ? error.message : String(error)
    }
  }

  completionInstruction(input: { allowedOutcomes: string[] }): string {
    return `Return only JSON matching the provided schema. Use one declared outcome: ${input.allowedOutcomes.join(", ")}. Do not choose a next node.`
  }
}
