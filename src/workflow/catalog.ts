import { HARD_LIMITS } from "./schema.js"
import type { WorkflowDefinition } from "./schema.js"
import { WorkflowFileError, type WorkflowRepository } from "./loader.js"
import { validateWorkflowStructure, type WorkflowValidation } from "./validator.js"
import type { Diagnostic } from "./graph.js"
import type { RunRecord } from "../state/types.js"
import { errorMessage } from "../util/redact.js"

export type WorkflowSummary = {
  id: string
  name?: string
  description?: string
  valid: boolean
  errors: Diagnostic[]
  warnings: string[]
  hash?: string
}

type WorkflowTreeValidation = WorkflowValidation & {
  dependencies: NonNullable<RunRecord["workflowDependencies"]>
}

async function collectDependencies(
  repo: WorkflowRepository,
  workflow: WorkflowDefinition,
  root: WorkflowValidation,
  initialBytes: number,
  validateDefinition: (definition: WorkflowDefinition) => WorkflowValidation,
): Promise<NonNullable<RunRecord["workflowDependencies"]>> {
  const dependencies: NonNullable<RunRecord["workflowDependencies"]> = {}
  let bytes = initialBytes
  const stack = new Set([workflow.name])
  const visited = new Set<string>()

  const visit = async (definition: WorkflowDefinition): Promise<void> => {
    for (const [id, node] of Object.entries(definition.nodes)) {
      if (!("workflow" in node)) continue
      const path = `workflows.${definition.name}.nodes.${id}.workflow`
      const name = node.workflow
      if (stack.has(name)) {
        root.errors.push({ path, message: `recursive workflow call to "${name}"`, code: "recursive_workflow" })
        continue
      }
      if (visited.has(name)) continue
      visited.add(name)
      try {
        const file = await repo.read(name)
        bytes += file.size
        if (bytes > HARD_LIMITS.maxWorkflowBytes || visited.size >= HARD_LIMITS.maxWorkflows) {
          root.errors.push({ path, message: "combined workflow sources exceed the workflow size or count limit", code: "workflow_dependency_limit" })
          return
        }
        if (!file.workflow) {
          root.errors.push(...file.errors.map((error) => ({ ...error, path: `workflows.${name}.${error.path}` })))
          continue
        }
        const child = validateDefinition(file.workflow)
        root.errors.push(...child.errors.map((error) => ({ ...error, path: `workflows.${name}.${error.path}` })))
        root.warnings.push(...[...file.warnings, ...child.warnings].map((warning) => `${name}: ${warning}`))
        for (const agent of child.agents) {
          if (!root.agents.some((existing) => existing.agentID === agent.agentID)) root.agents.push(agent)
        }
        dependencies[name] = { definition: file.workflow, hash: file.hash }
        stack.add(name)
        await visit(file.workflow)
        stack.delete(name)
      } catch (error) {
        root.errors.push({ path, message: errorMessage(error), code: "invalid_workflow_reference" })
      }
    }
  }
  await visit(workflow)
  return dependencies
}

export async function validateWorkflowTreeWith(
  repo: WorkflowRepository,
  workflow: WorkflowDefinition,
  bytes: number,
  validateDefinition: (definition: WorkflowDefinition) => WorkflowValidation,
): Promise<WorkflowTreeValidation> {
  const root = validateDefinition(workflow)
  const dependencies = await collectDependencies(repo, workflow, root, bytes, validateDefinition)
  return { ...root, valid: root.errors.length === 0, dependencies }
}

export async function listWorkflowSummaries(
  repo: WorkflowRepository,
  validate: (workflow: WorkflowDefinition, bytes: number) => Promise<WorkflowValidation> | WorkflowValidation,
  readErrorCode: (error: unknown) => string = () => "read_error",
): Promise<WorkflowSummary[]> {
  const workflows: WorkflowSummary[] = []
  for (const id of await repo.listIDs()) {
    try {
      const file = await repo.read(id)
      if (!file.workflow) {
        workflows.push({ id, valid: false, errors: file.errors, warnings: file.warnings, hash: file.hash })
        continue
      }
      const validation = await validate(file.workflow, file.size)
      workflows.push({
        id,
        name: file.workflow.name,
        ...(file.workflow.description === undefined ? {} : { description: file.workflow.description }),
        valid: validation.valid,
        errors: [...file.errors, ...validation.errors],
        warnings: [...file.warnings, ...validation.warnings],
        hash: file.hash,
      })
    } catch (error) {
      workflows.push({
        id,
        valid: false,
        errors: [{ path: id, message: errorMessage(error), code: readErrorCode(error) }],
        warnings: [],
      })
    }
  }
  return workflows
}

export async function validateWorkflowTree(
  repo: WorkflowRepository,
  workflow: WorkflowDefinition,
  bytes: number,
  options: { resultsSupported?: boolean } = {},
): Promise<WorkflowValidation> {
  const { dependencies: _dependencies, ...validation } = await validateWorkflowTreeWith(
    repo,
    workflow,
    bytes,
    (definition) => validateWorkflowStructure(definition, options),
  )
  return validation
}

export function readErrorCode(error: unknown): string {
  return error instanceof WorkflowFileError ? error.code : "read_error"
}
