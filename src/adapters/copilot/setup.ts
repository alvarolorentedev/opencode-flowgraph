import type { FlowgraphRuntime } from "../../runtime/create.js"
import { setupStarterFiles } from "../mcp/setup.js"

const starterFiles = [
  {
    path: ".github/agents/developer.agent.md",
    contents: [
      "---",
      "name: developer",
      "description: Implements the requested workflow objective in the project.",
      "tools: [view, edit, create, grep, glob]",
      "---",
      "Implement the requested change in the current project using the smallest complete edit. Follow repository instructions, work incrementally, and run relevant checks. Do not select workflow transitions.",
      "",
    ].join("\n"),
  },
  {
    path: ".github/agents/reviewer.agent.md",
    contents: [
      "---",
      "name: reviewer",
      "description: Reviews the implementation against the workflow objective.",
      "tools: [view, grep, glob]",
      "---",
      "Inspect the current project changes and verify them against the objective. Return changes_requested with specific findings if work remains. Return approved only when acceptance criteria are met. Never modify files or choose workflow transitions.",
      "",
    ].join("\n"),
  },
]

export const copilotStarterWorkflow = [
  "version: 1",
  "name: development",
  "description: Developer and reviewer loop for a project objective",
  "",
  "entry: developer",
  "",
  "limits:",
  "  max_steps: 8",
  "  timeout_seconds: 1800",
  "  node_timeout_seconds: 600",
  "  max_result_retries: 2",
  "  max_recovery_attempts: 3",
  "  max_repeat_transitions: 4",
  "",
  "nodes:",
  "  developer:",
  "    agent: developer",
  "    next: reviewer",
  "",
  "  reviewer:",
  "    agent: reviewer",
  "    routes:",
  "      approved: complete",
  "      changes_requested: developer",
  "      blocked: fail",
  "",
].join("\n")

export async function setupCopilotStarter(runtime: FlowgraphRuntime): Promise<Record<string, unknown>> {
  return await setupStarterFiles(runtime, {
    profileDirectories: [".github", ".github/agents"],
    starterFiles,
    starterWorkflow: copilotStarterWorkflow,
    validationPrefix: "The starter workflow is not ready because its Copilot profiles or project configuration are invalid: ",
    validate: (source) => runtime.service.validateWorkflowSource(source, "development"),
  })
}
