import { promises as fs, readdirSync, realpathSync, statSync } from "node:fs"
import path from "node:path"
import { WorkflowIdSchema } from "./schema.js"

export type WorkflowRootSource = "explicit" | "neutral" | "legacy"

export type ResolvedWorkflowRoot = {
  root: string
  relativeRoot: string
  source: WorkflowRootSource
  warning?: string
}

export const NEUTRAL_WORKFLOW_DIR = ".flowgraph"
export const PREVIOUS_WORKFLOW_DIR = ".flowgraph/workflows"
export const LEGACY_WORKFLOW_DIR = ".opencode/workflows"

export function isInside(parent: string, child: string): boolean {
  const relative = path.relative(parent, child)
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative))
}

/**
 * Resolve a target through the real path of its nearest existing ancestor and
 * append the missing components. Callers compare the result with the real
 * project directory before reading or creating anything, so a symlinked
 * ancestor cannot redirect writes outside the project.
 */
export async function resolvePhysicalPath(target: string): Promise<string> {
  const missing: string[] = []
  let current = path.resolve(target)
  for (;;) {
    try {
      const real = await fs.realpath(current)
      return path.join(real, ...missing.reverse())
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
      const parent = path.dirname(current)
      if (parent === current) return path.resolve(target)
      missing.push(path.basename(current))
      current = parent
    }
  }
}

function isDirectory(target: string): boolean {
  try {
    return statSync(target).isDirectory()
  } catch {
    return false
  }
}

function hasWorkflowFiles(projectDirectory: string, target: string): boolean {
  if (!isDirectory(target)) return false
  try {
    const projectReal = realpathSync(projectDirectory)
    const targetReal = realpathSync(target)
    // Let the repository reject an unsafe candidate without reading outside it.
    if (!isInside(projectReal, targetReal)) return true
    return readdirSync(targetReal, { withFileTypes: true }).some((entry) => {
      if (!entry.isFile() || !entry.name.endsWith(".yaml")) return false
      return WorkflowIdSchema.safeParse(entry.name.slice(0, -".yaml".length)).success
    })
  } catch {
    // Preserve fail-closed behavior for unreadable or unsafe workflow roots.
    return true
  }
}

function relative(projectDirectory: string, target: string): string {
  return (path.relative(projectDirectory, target) || ".").split(path.sep).join("/")
}

/**
 * Precedence: explicit override, definitions directly in .flowgraph, the
 * previous .flowgraph/workflows location, .opencode/workflows, then .flowgraph
 * for new installs. Canonical selection requires a direct supported YAML file;
 * the previous directories retain their directory-presence precedence.
 */
export function resolveWorkflowRoot(input: {
  projectDirectory: string
  workflowDir?: string
}): ResolvedWorkflowRoot {
  const projectDirectory = path.resolve(input.projectDirectory)
  if (input.workflowDir !== undefined) {
    const root = path.resolve(projectDirectory, input.workflowDir)
    const competitors = [NEUTRAL_WORKFLOW_DIR, PREVIOUS_WORKFLOW_DIR, LEGACY_WORKFLOW_DIR]
      .filter((directory) => path.resolve(projectDirectory, directory) !== root)
      .filter((directory) => hasWorkflowFiles(projectDirectory, path.join(projectDirectory, directory)))
    return {
      root,
      relativeRoot: relative(projectDirectory, root),
      source: "explicit",
      ...(competitors.length > 0
        ? { warning: `Workflow definitions also exist in ${competitors.map((directory) => `"${directory}"`).join(", ")}; using explicit directory "${relative(projectDirectory, root)}" only. Directories are not merged.` }
        : {}),
    }
  }

  const candidates = [
    { relativeRoot: NEUTRAL_WORKFLOW_DIR, source: "neutral" as const },
    { relativeRoot: PREVIOUS_WORKFLOW_DIR, source: "legacy" as const },
    { relativeRoot: LEGACY_WORKFLOW_DIR, source: "legacy" as const },
  ].map((candidate) => ({
    ...candidate,
    root: path.join(projectDirectory, candidate.relativeRoot),
    hasWorkflows: hasWorkflowFiles(projectDirectory, path.join(projectDirectory, candidate.relativeRoot)),
  }))

  const selectedIndex = candidates.findIndex((candidate, index) =>
    index === 0 ? candidate.hasWorkflows : isDirectory(candidate.root),
  )
  if (selectedIndex === -1) {
    return { root: path.join(projectDirectory, NEUTRAL_WORKFLOW_DIR), relativeRoot: NEUTRAL_WORKFLOW_DIR, source: "neutral" }
  }

  const selected = candidates[selectedIndex]!
  const competing = candidates.slice(selectedIndex + 1).filter((candidate) => candidate.hasWorkflows)
  const warnings: string[] = []
  if (selected.source === "legacy") {
    warnings.push(`Using legacy workflow directory "${selected.relativeRoot}". Move its definitions directly to "${NEUTRAL_WORKFLOW_DIR}/" to migrate.`)
  }
  if (competing.length > 0) {
    warnings.push(`Workflow definitions also exist in ${competing.map((candidate) => `"${candidate.relativeRoot}"`).join(", ")}; only "${selected.relativeRoot}" is used. Directories are not merged.`)
  }

  return {
    root: selected.root,
    relativeRoot: selected.relativeRoot,
    source: selected.source,
    ...(warnings.length > 0 ? { warning: warnings.join(" ") } : {}),
  }
}
