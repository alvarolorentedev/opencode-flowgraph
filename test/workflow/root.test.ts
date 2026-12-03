import { afterEach, describe, expect, it } from "vitest"
import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import { WorkflowRepository } from "../../src/workflow/loader.js"
import { resolveWorkflowRoot } from "../../src/workflow/root.js"

const dirs: string[] = []
async function tempProject(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "flowgraph-root-"))
  dirs.push(dir)
  return dir
}
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })))
})

async function make(directory: string, relative: string): Promise<string> {
  const root = path.join(directory, relative)
  await fs.mkdir(root, { recursive: true })
  return root
}

function workflow(name: string): string {
  return [
    "version: 1",
    `name: ${name}`,
    "entry: a",
    "limits: { max_steps: 2 }",
    "nodes:",
    "  a: { agent: developer, next: complete }",
    "",
  ].join("\n")
}

async function writeWorkflow(project: string, directory: string, name: string): Promise<string> {
  const root = await make(project, directory)
  const file = path.join(root, `${name}.yaml`)
  await fs.writeFile(file, workflow(name))
  return file
}

describe("workflow root resolution", () => {
  it("defaults new installations directly to .flowgraph", () => {
    const resolved = resolveWorkflowRoot({ projectDirectory: "/tmp/example-project" })
    expect(resolved.source).toBe("neutral")
    expect(resolved.relativeRoot).toBe(".flowgraph")
    expect(resolved.warning).toBeUndefined()
  })

  it("discovers only supported YAML files directly in the canonical directory", async () => {
    const project = await tempProject()
    await writeWorkflow(project, ".flowgraph", "development")
    await writeWorkflow(project, ".flowgraph/state", "runtime-record")
    await writeWorkflow(project, ".flowgraph/workflows", "nested")
    await fs.writeFile(path.join(project, ".flowgraph", "README.md"), "not a workflow")

    const repo = new WorkflowRepository(project)
    expect(repo.relativeRoot).toBe(".flowgraph")
    expect(await repo.listIDs()).toEqual(["development"])
  })

  it("uses the previous nested directory when it contains workflow files", async () => {
    const project = await tempProject()
    await writeWorkflow(project, ".flowgraph/workflows", "previous")
    await writeWorkflow(project, ".opencode/workflows", "opencode")
    const resolved = resolveWorkflowRoot({ projectDirectory: project })
    expect(resolved.source).toBe("legacy")
    expect(resolved.relativeRoot).toBe(".flowgraph/workflows")
    expect(resolved.warning).toContain("Using legacy workflow directory \".flowgraph/workflows\"")
    expect(resolved.warning).toContain("Move its definitions directly to \".flowgraph/\"")
    expect(resolved.warning).toContain(".opencode/workflows")

    const repo = new WorkflowRepository(project)
    expect(await repo.listIDs()).toEqual(["previous"])
    expect((await repo.read("previous")).workflow?.name).toBe("previous")
  })

  it("falls back to .opencode/workflows when .flowgraph contains only state", async () => {
    const project = await tempProject()
    await make(project, ".flowgraph/state")
    await writeWorkflow(project, ".opencode/workflows", "legacy")
    const resolved = resolveWorkflowRoot({ projectDirectory: project })
    expect(resolved.relativeRoot).toBe(".opencode/workflows")
    expect(resolved.warning).toContain("Using legacy workflow directory \".opencode/workflows\"")
    expect(await new WorkflowRepository(project).listIDs()).toEqual(["legacy"])
  })

  it("keeps previous-directory precedence for empty directories", async () => {
    const project = await tempProject()
    await make(project, ".flowgraph")
    await make(project, ".flowgraph/workflows")
    await writeWorkflow(project, ".opencode/workflows", "legacy")
    const previous = resolveWorkflowRoot({ projectDirectory: project })
    expect(previous.relativeRoot).toBe(".flowgraph/workflows")
    expect(previous.warning).toContain(".opencode/workflows")
    expect(await new WorkflowRepository(project).listIDs()).toEqual([])

    const empty = await tempProject()
    await make(empty, ".flowgraph/state")
    const fallback = resolveWorkflowRoot({ projectDirectory: empty })
    expect(fallback.relativeRoot).toBe(".flowgraph")
    expect(fallback.warning).toBeUndefined()
    expect(await new WorkflowRepository(empty).listIDs()).toEqual([])
  })

  it("prefers canonical definitions and warns when old directories also define workflows", async () => {
    const project = await tempProject()
    await writeWorkflow(project, ".flowgraph", "current")
    await writeWorkflow(project, ".flowgraph/workflows", "previous")
    await writeWorkflow(project, ".opencode/workflows", "opencode")
    const resolved = resolveWorkflowRoot({ projectDirectory: project })
    expect(resolved.relativeRoot).toBe(".flowgraph")
    expect(resolved.warning).toContain("Workflow definitions also exist in")
    expect(resolved.warning).toContain(".flowgraph/workflows")
    expect(resolved.warning).toContain(".opencode/workflows")
    expect(resolved.warning).toContain("Directories are not merged")
    expect(await new WorkflowRepository(project).listIDs()).toEqual(["current"])
  })

  it("honors an explicit workflow directory over canonical and legacy definitions", async () => {
    const project = await tempProject()
    await writeWorkflow(project, ".flowgraph", "canonical")
    await writeWorkflow(project, ".opencode/workflows", "legacy")
    await writeWorkflow(project, "custom/flows", "custom")
    const explicit = resolveWorkflowRoot({ projectDirectory: project, workflowDir: "custom/flows" })
    expect(explicit.source).toBe("explicit")
    expect(explicit.relativeRoot).toBe("custom/flows")
    expect(explicit.warning).toContain(".flowgraph")
    expect(explicit.warning).toContain(".opencode/workflows")
    expect(await new WorkflowRepository(project, { root: "custom/flows" }).listIDs()).toEqual(["custom"])
  })

  it("creates and edits workflows in the canonical directory for a new project", async () => {
    const project = await tempProject()
    const repo = new WorkflowRepository(project)
    const created = await repo.save("new-workflow", workflow("new-workflow"), null)
    expect(repo.relativeRoot).toBe(".flowgraph")
    expect(await fs.readFile(path.join(project, ".flowgraph", "new-workflow.yaml"), "utf8")).toBe(workflow("new-workflow"))

    const updatedSource = workflow("new-workflow").replace("max_steps: 2", "max_steps: 3")
    await repo.save("new-workflow", updatedSource, created.hash)
    expect((await repo.read("new-workflow")).source).toBe(updatedSource)
  })

  it("does not merge definitions from the selected directory's competitors", async () => {
    const project = await tempProject()
    await writeWorkflow(project, ".flowgraph", "current")
    await writeWorkflow(project, ".opencode/workflows", "legacy-only")
    expect(await new WorkflowRepository(project).listIDs()).toEqual(["current"])
  })

  it("rejects explicit, canonical, and previous roots that resolve outside the project", async () => {
    const project = await tempProject()
    const outside = await tempProject()
    await fs.writeFile(path.join(outside, "external.yaml"), workflow("external"))

    await fs.symlink(outside, path.join(project, "flows"))
    const explicit = new WorkflowRepository(project, { root: "flows" })
    await expect(explicit.listIDs()).rejects.toMatchObject({ code: "unsafe_path" })
    await expect(explicit.read("external")).rejects.toMatchObject({ code: "unsafe_path" })

    await fs.symlink(outside, path.join(project, ".flowgraph"))
    const canonical = new WorkflowRepository(project)
    await expect(canonical.listIDs()).rejects.toMatchObject({ code: "unsafe_path" })

    await fs.rm(path.join(project, ".flowgraph"), { recursive: true, force: true })
    await make(project, ".flowgraph")
    await fs.symlink(outside, path.join(project, ".flowgraph", "workflows"))
    const previous = new WorkflowRepository(project)
    await expect(previous.listIDs()).rejects.toMatchObject({ code: "unsafe_path" })
    const source = workflow("new")
    await expect(previous.save("new", source, null)).rejects.toMatchObject({ code: "unsafe_path" })
    expect(await fs.readdir(outside)).toEqual(["external.yaml"])
  })

  it("keeps the repository root aligned with the shared resolver", async () => {
    const project = await tempProject()
    await make(project, ".flowgraph/state")
    await writeWorkflow(project, ".opencode/workflows", "legacy")
    const resolved = resolveWorkflowRoot({ projectDirectory: project })
    const repo = new WorkflowRepository(project)
    expect(repo.root).toBe(resolved.root)
    expect(repo.relativeRoot).toBe(resolved.relativeRoot)
    expect(repo.source).toBe(resolved.source)
    expect(repo.warning).toBe(resolved.warning)
  })
})
