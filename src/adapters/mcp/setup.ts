import { promises as fs } from "node:fs"
import path from "node:path"
import type { FlowgraphRuntime } from "../../runtime/create.js"
import type { Diagnostic } from "../../workflow/graph.js"

export type StarterFile = { path: string; contents: string }

type SetupValidation = { valid: boolean; errors: Diagnostic[] }

async function ensureDirectory(project: string, relative: string): Promise<void> {
  const directory = path.join(project, relative)
  try {
    const info = await fs.lstat(directory)
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw new Error(`FlowGraph will not initialize through a non-directory project path: ${relative}`)
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
    await fs.mkdir(directory, { mode: 0o755 })
  }
  const realDirectory = await fs.realpath(directory)
  const relativeRealPath = path.relative(project, realDirectory)
  if (relativeRealPath.startsWith("..") || path.isAbsolute(relativeRealPath)) {
    throw new Error(`FlowGraph will not write outside this project: ${relative}`)
  }
}

export async function ensureStarterDirectories(
  project: string,
  workflowRoot: string,
  profileDirectories: string[],
): Promise<void> {
  const workflowDirectory = path.relative(project, workflowRoot)
  if (!workflowDirectory || workflowDirectory.startsWith("..") || path.isAbsolute(workflowDirectory)) {
    throw new Error("FlowGraph will not initialize a workflow directory outside this project.")
  }
  const directories: string[] = [...profileDirectories]
  let current = ""
  for (const component of workflowDirectory.split(path.sep)) {
    current = path.join(current, component)
    directories.push(current)
  }
  for (const relative of directories) await ensureDirectory(project, relative)
}

export async function createIfMissing(project: string, relative: string, contents: string): Promise<"created" | "existing"> {
  const file = path.join(project, relative)
  try {
    const handle = await fs.open(file, "wx", 0o644)
    try { await handle.writeFile(contents, "utf8") } finally { await handle.close() }
    return "created"
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
    const info = await fs.lstat(file)
    if (info.isSymbolicLink() || !info.isFile()) {
      throw new Error(`FlowGraph will not replace a non-file project entry: ${relative}`)
    }
    return "existing"
  }
}

export async function setupStarterFiles(
  runtime: FlowgraphRuntime,
  options: {
    profileDirectories: string[]
    starterFiles: StarterFile[]
    starterWorkflow: string
    validationPrefix: string
    validate: (source: string) => Promise<SetupValidation>
  },
): Promise<Record<string, unknown>> {
  const project = runtime.project.directory
  await ensureStarterDirectories(project, runtime.workflowRoot, options.profileDirectories)
  const created: string[] = []
  const alreadyPresent: string[] = []
  for (const file of options.starterFiles) {
    const result = await createIfMissing(project, file.path, file.contents)
    ;(result === "created" ? created : alreadyPresent).push(file.path)
  }
  const workflowRelative = path.join(path.relative(project, runtime.workflowRoot), "development.yaml")
  const workflowPath = path.join(project, workflowRelative)
  let existingWorkflow: string | undefined
  try {
    const info = await fs.lstat(workflowPath)
    if (info.isSymbolicLink() || !info.isFile()) {
      throw new Error(`FlowGraph will not replace a non-file project entry: ${workflowRelative}`)
    }
    existingWorkflow = await fs.readFile(workflowPath, "utf8")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
  }
  const validation = await options.validate(existingWorkflow ?? options.starterWorkflow)
  if (!validation.valid) {
    throw new Error(
      `${options.validationPrefix}${validation.errors.map((error) => `${error.path}: ${error.message}`).join("; ")}`,
    )
  }
  const workflow = await createIfMissing(project, workflowRelative, options.starterWorkflow)
  if (workflow === "existing" && existingWorkflow === undefined) {
    const racedWorkflow = await fs.readFile(workflowPath, "utf8")
    const racedValidation = await options.validate(racedWorkflow)
    if (!racedValidation.valid) {
      throw new Error(
        `A development workflow appeared during setup but is not ready: ${racedValidation.errors.map((error) => `${error.path}: ${error.message}`).join("; ")}`,
      )
    }
  }
  ;(workflow === "created" ? created : alreadyPresent).push(workflowRelative)
  return {
    workflowID: "development",
    created,
    alreadyPresent,
    ...(runtime.repo.warning === undefined ? {} : { warning: runtime.repo.warning }),
    next: "Ask FlowGraph to run development with your objective.",
  }
}
