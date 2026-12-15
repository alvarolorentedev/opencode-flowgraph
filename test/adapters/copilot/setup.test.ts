import { afterEach, describe, expect, it } from "vitest"
import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import { createFlowgraphRuntime } from "../../../src/runtime/create.js"
import { FakeHarness } from "../../fixtures/fake-harness.js"
import { MemoryStorage } from "../../fixtures/memory.js"
import { setupCopilotStarter } from "../../../src/adapters/copilot/setup.js"

const roots: string[] = []
afterEach(async () => Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true }))))

describe("Copilot starter setup", () => {
  it("creates only missing starter files and never overwrites existing user files", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "flowgraph-copilot-setup-"))
    roots.push(root)
    const project = await fs.realpath(root)
    const agents = path.join(project, ".github", "agents")
    await fs.mkdir(agents, { recursive: true })
    const existingDeveloper = "---\nname: developer\ndescription: Custom developer\n---\nCustom developer prompt.\n"
    await fs.writeFile(path.join(agents, "developer.agent.md"), existingDeveloper)

    let harness!: FakeHarness
    const runtime = await createFlowgraphRuntime({
      project: { id: "test-project", canonical: project, directory: project },
      storage: new MemoryStorage(),
      harness: (deps) => {
        harness = new FakeHarness(deps.intake, () => ({ outcome: "succeeded" }))
        return harness
      },
    })
    try {
      expect(harness).toBeDefined()
      const created = await setupCopilotStarter(runtime)
      expect(created.workflowID).toBe("development")
      expect(created.created).toContain(".flowgraph/development.yaml")
      expect(created.created).toContain(".github/agents/reviewer.agent.md")
      expect(created.alreadyPresent).toContain(".github/agents/developer.agent.md")
      expect(await fs.readFile(path.join(agents, "developer.agent.md"), "utf8")).toBe(existingDeveloper)
      expect(await fs.readFile(path.join(project, ".flowgraph", "development.yaml"), "utf8")).toContain("name: development")

      const again = await setupCopilotStarter(runtime)
      expect(again.created).toEqual([])
      expect(again.alreadyPresent).toEqual(expect.arrayContaining([
        ".github/agents/developer.agent.md",
        ".github/agents/reviewer.agent.md",
        ".flowgraph/development.yaml",
      ]))
    } finally {
      await runtime.shutdown()
    }
  })

  it("rejects a symlinked starter directory outside the project without writing outside", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "flowgraph-copilot-setup-unsafe-"))
    roots.push(root)
    const project = path.join(root, "project")
    const outside = path.join(root, "outside")
    await fs.mkdir(project, { recursive: true })
    await fs.mkdir(outside, { recursive: true })
    await fs.symlink(outside, path.join(project, ".github"))
    let harness!: FakeHarness
    const runtime = await createFlowgraphRuntime({
      project: { id: "test-project", canonical: project, directory: project },
      storage: new MemoryStorage(),
      harness: (deps) => {
        harness = new FakeHarness(deps.intake, () => ({ outcome: "succeeded" }))
        return harness
      },
    })
    try {
      await expect(setupCopilotStarter(runtime)).rejects.toThrow(/non-directory project path|outside this project/u)
      expect(await fs.readdir(outside)).toEqual([])
    } finally {
      await runtime.shutdown()
    }
  })
})
