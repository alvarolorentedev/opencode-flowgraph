import { afterEach, describe, expect, it, vi } from "vitest"
import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import { WorkflowRepository } from "../../src/workflow/loader.js"

const valid = `version: 1
name: sample
entry: a
limits:
  max_steps: 3
nodes:
  a:
    agent: developer
    next: complete
`

const dirs: string[] = []
async function tempProject(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "awf-repo-"))
  dirs.push(dir)
  return dir
}

afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all(dirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })))
})

describe("WorkflowRepository", () => {
  it("creates, reads, updates, lists, and deletes a workflow with hash preconditions", async () => {
    const project = await tempProject()
    const repo = new WorkflowRepository(project)
    const created = await repo.save("sample", valid, null)
    expect(created.id).toBe("sample")
    expect(repo.relativeRoot).toBe(".flowgraph")
    expect(await fs.readFile(path.join(project, ".flowgraph", "sample.yaml"), "utf8")).toBe(valid)

    const read = await repo.read("sample")
    expect(read.hash).toBe(created.hash)
    expect(read.workflow?.name).toBe("sample")
    expect(await repo.listIDs()).toEqual(["sample"])

    await expect(repo.save("sample", valid, null)).rejects.toMatchObject({ code: "stale_revision" })
    await expect(repo.save("sample", valid, "0".repeat(64))).rejects.toMatchObject({ code: "stale_revision" })

    const updatedSource = valid.replace("max_steps: 3", "max_steps: 4")
    const updated = await repo.save("sample", updatedSource, created.hash)
    await expect(repo.delete("sample", created.hash)).rejects.toMatchObject({ code: "stale_revision" })
    await repo.delete("sample", updated.hash)
    await expect(repo.read("sample")).rejects.toMatchObject({ code: "not_found" })
  })

  it("supports a custom workflow root inside the project", async () => {
    const project = await tempProject()
    const repo = new WorkflowRepository(project, { root: ".flowgraph/workflows" })
    const created = await repo.save("sample", valid, null)
    expect(created.id).toBe("sample")
    expect(repo.relativeRoot).toBe(".flowgraph/workflows")
    expect((await repo.read("sample")).workflow?.name).toBe("sample")
    expect(() => new WorkflowRepository(project, { root: "../outside" })).toThrow(/outside the project/)
  })

  it("rejects invalid IDs and symlinked workflow files", async () => {
    const project = await tempProject()
    const root = path.join(project, ".opencode", "workflows")
    await fs.mkdir(root, { recursive: true })
    const repo = new WorkflowRepository(project, { root: ".opencode/workflows" })
    await expect(repo.read("../escape")).rejects.toMatchObject({ code: "invalid_workflow_id" })

    const outside = path.join(project, "outside.yaml")
    await fs.writeFile(outside, valid)
    await fs.symlink(outside, path.join(root, "sample.yaml"))
    await expect(repo.read("sample")).rejects.toMatchObject({ code: "unsafe_path" })
    await expect(repo.save("sample", valid, null)).rejects.toMatchObject({ code: "unsafe_path" })
    await expect(repo.delete("sample", "0".repeat(64))).rejects.toMatchObject({ code: "unsafe_path" })
    expect(await fs.readFile(outside, "utf8")).toBe(valid)
  })

  it("rejects directories at workflow file paths for read, save, and delete", async () => {
    const project = await tempProject()
    const root = path.join(project, ".flowgraph")
    await fs.mkdir(path.join(root, "sample.yaml"), { recursive: true })
    const repo = new WorkflowRepository(project)

    await expect(repo.read("sample")).rejects.toMatchObject({ code: "unsafe_path" })
    await expect(repo.save("sample", valid, null)).rejects.toMatchObject({ code: "unsafe_path" })
    await expect(repo.delete("sample", "0".repeat(64))).rejects.toMatchObject({ code: "unsafe_path" })
  })

  it("does not create a missing workflow root during read or delete", async () => {
    const project = await tempProject()
    const root = path.join(project, "custom-workflows")
    const repo = new WorkflowRepository(project, { root: "custom-workflows" })

    await expect(repo.read("sample")).rejects.toMatchObject({ code: "not_found" })
    await expect(repo.delete("sample", "0".repeat(64))).rejects.toMatchObject({ code: "not_found" })
    await expect(fs.stat(root)).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("preserves ENOENT when a workflow disappears during path resolution", async () => {
    const project = await tempProject()
    const repo = new WorkflowRepository(project)
    await repo.save("sample", valid, null)
    const file = await fs.realpath(path.join(project, ".flowgraph", "sample.yaml"))
    const realpath = fs.realpath.bind(fs)
    vi.spyOn(fs, "realpath").mockImplementation((async (...args: Parameters<typeof fs.realpath>) => {
      if (String(args[0]) === file) {
        throw Object.assign(new Error("workflow disappeared"), { code: "ENOENT" })
      }
      return realpath(...args)
    }) as typeof fs.realpath)

    await expect(repo.read("sample")).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("allows save when an existing workflow disappears during path resolution", async () => {
    const project = await tempProject()
    const repo = new WorkflowRepository(project)
    await repo.save("sample", valid, null)
    const file = await fs.realpath(path.join(project, ".flowgraph", "sample.yaml"))
    const realpath = fs.realpath.bind(fs)
    const realpathSpy = vi.spyOn(fs, "realpath").mockImplementation((async (...args: Parameters<typeof fs.realpath>) => {
      if (String(args[0]) === file) {
        await fs.unlink(file)
        throw Object.assign(new Error("workflow disappeared"), { code: "ENOENT" })
      }
      return realpath(...args)
    }) as typeof fs.realpath)

    await expect(repo.save("sample", valid, null)).resolves.toMatchObject({ id: "sample" })
    realpathSpy.mockRestore()
    expect((await repo.read("sample")).workflow?.name).toBe("sample")
  })
})
