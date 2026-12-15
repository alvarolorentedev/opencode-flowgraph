import { afterEach, describe, expect, it } from "vitest"
import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import { CopilotHarness } from "../../../src/adapters/copilot/harness.js"
import { WorkflowStore } from "../../../src/state/store.js"
import { createInvocationRegistry, ReportIntake } from "../../../src/execution/report-intake.js"
import { createFakeCopilotSdk } from "../../fixtures/fake-copilot-sdk.js"
import { MemoryStorage } from "../../fixtures/memory.js"

const roots: string[] = []
afterEach(async () => Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true }))))

async function project(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "flowgraph-copilot-recursive-"))
  roots.push(root)
  const directory = path.join(root, "project")
  const agents = path.join(directory, ".github", "agents")
  await fs.mkdir(agents, { recursive: true })
  await fs.writeFile(path.join(agents, "developer.agent.md"), [
    "---",
    "name: developer",
    "description: Developer",
    "tools: [read, flowgraph_run, flowgraph_list, flowgraph_report]",
    "mcp-servers:",
    "  flowgraph:",
    "    type: stdio",
    "    command: node",
    "    args: [flowgraph-mcp.mjs]",
    "  docs:",
    "    type: http",
    "    url: https://example.test/mcp",
    "---",
    "Implement the change.",
    "",
  ].join("\n"))
  await fs.writeFile(path.join(agents, "reviewer.agent.md"), [
    "---",
    "name: reviewer",
    "description: Reviewer",
    "mcp-servers:",
    "  flowgraph-mcp:",
    "    type: stdio",
    "    command: node",
    "    args: [flowgraph-mcp.mjs]",
    "---",
    "Review the change.",
    "",
  ].join("\n"))
  return directory
}

describe("Copilot worker recursive tool exclusion", () => {
  it("strips FlowGraph MCP servers/tools for restricted and unrestricted profiles while retaining report and unrelated tools", async () => {
    const directory = await project()
    const store = new WorkflowStore(new MemoryStorage())
    const invocations = createInvocationRegistry()
    const intake = new ReportIntake(store, invocations)
    const { sdk, runtime } = createFakeCopilotSdk({ discoveryAvailable: false })
    const harness = new CopilotHarness({
      project: directory,
      intake,
      invocations,
      sdk,
      storage: new MemoryStorage(),
      permissionPolicy: "workspace",
    })
    const agents = await harness.listAgents()
    expect(agents.map((agent) => agent.id).sort()).toEqual(["developer", "reviewer"])

    const developer = await harness.createSession({ agentRef: "developer", metadata: {} })
    const config = runtime.createdConfigs.at(-1)!
    expect(config.disabledMcpServers).toEqual(["flowgraph"])
    expect(config.enableConfigDiscovery).toBe(false)
    expect(config.enableFileHooks).toBe(false)
    expect(config.pluginDirectories).toBeUndefined()
    expect(config.excludedTools).toEqual(expect.arrayContaining([
      "flowgraph_run",
      "flowgraph_list",
      "flowgraph_permission",
      "flowgraph_app_respond",
      "flowgraph_app_permission",
    ]))
    expect(config.excludedTools).not.toContain("flowgraph_report")
    const custom = config.customAgents as Array<Record<string, any>>
    const developerConfig = custom.find((agent) => agent.name === "developer")!
    expect(developerConfig.tools).toEqual(["read", "flowgraph_report"])
    expect(developerConfig.mcpServers).toEqual({ docs: { type: "http", url: "https://example.test/mcp" } })
    const reviewerConfig = custom.find((agent) => agent.name === "reviewer")!
    expect(reviewerConfig.tools).toBeUndefined()
    expect(reviewerConfig.mcpServers).toBeUndefined()
    expect((config.tools as Array<{ name: string }>).map((tool) => tool.name)).toEqual(["flowgraph_report"])
    expect(developer.ref).toBeTruthy()

    await harness.createSession({ agentRef: "reviewer", metadata: {} })
    const resumed = runtime.createdConfigs.at(-1)!
    const resumedReviewer = (resumed.customAgents as Array<Record<string, any>>).find((agent) => agent.name === "reviewer")!
    expect(resumedReviewer.mcpServers).toBeUndefined()
    expect(resumedReviewer.tools).toBeUndefined()
    expect(resumed.disabledMcpServers).toEqual(["flowgraph"])
  })
})
