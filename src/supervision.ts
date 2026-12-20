import { z } from "zod"
import { activeSteps, executionElapsed } from "./execution/checkpoint.js"
import { ProjectIdentitySchema, RunStatusSchema, type ActiveStep, type Blocker, type RunRecord } from "./state/types.js"

export const ATTENTION_KINDS = ["human_input", "failure", "recovery", "permission"] as const
export const AttentionKindSchema = z.enum(ATTENTION_KINDS)
export type AttentionKind = z.infer<typeof AttentionKindSchema>

export const SupervisionAttentionSchema = z
  .object({
    kind: AttentionKindSchema,
    /** Stable for one occurrence of the condition, not for every observation of it. */
    key: z.string().min(1).max(512),
    message: z.string().min(1).max(1_000),
    since: z.number().int().nonnegative(),
    nodeID: z.string().max(64).optional(),
    stepID: z.string().max(64).optional(),
    sessionID: z.string().max(128).optional(),
    notifiable: z.boolean(),
  })
  .strict()
export type SupervisionAttention = z.infer<typeof SupervisionAttentionSchema>

export const SupervisionActiveStepSchema = z
  .object({
    nodeID: z.string().min(1).max(64),
    label: z.string().min(1).max(80),
    agentID: z.string().min(1).max(128),
    sessionID: z.string().min(1).max(128),
    attempt: z.number().int().positive(),
    startedAt: z.number().int().nonnegative(),
  })
  .strict()
export type SupervisionActiveStep = z.infer<typeof SupervisionActiveStepSchema>

export const SupervisionExecutionSchema = z
  .object({
    runID: z.string().min(1).max(64),
    workflowID: z.string().min(1).max(64),
    objective: z.string().min(1),
    project: ProjectIdentitySchema,
    status: RunStatusSchema,
    revision: z.number().int().nonnegative(),
    currentNode: z.string().max(64).nullable(),
    activeSteps: z.array(SupervisionActiveStepSchema).max(500),
    completedSteps: z.number().int().nonnegative(),
    attention: z.array(SupervisionAttentionSchema).max(600),
    runSessionID: z.string().max(128).nullable(),
    startedAt: z.number().int().nonnegative(),
    createdAt: z.number().int().nonnegative(),
    updatedAt: z.number().int().nonnegative(),
    completedAt: z.number().int().nonnegative().optional(),
    elapsedMs: z.number().int().nonnegative(),
    failureMessage: z.string().max(1_000).optional(),
    blockerMessage: z.string().max(1_000).optional(),
  })
  .strict()
export type SupervisionExecution = z.infer<typeof SupervisionExecutionSchema>

export const SupervisionOutputSchema = z
  .object({
    generatedAt: z.number().int().nonnegative(),
    project: ProjectIdentitySchema,
    executions: z.array(SupervisionExecutionSchema).max(10_000),
  })
  .strict()
export type SupervisionOutput = z.infer<typeof SupervisionOutputSchema>

const RECOVERY_BLOCKERS = new Set<Blocker["type"]>(["node_interrupted", "missing_report", "host_unloaded", "ambiguous_node"])

function nodeLabel(run: RunRecord, nodeID: string | null | undefined, workflowID?: string): string | undefined {
  if (!nodeID) return undefined
  const definition = workflowID === undefined
    ? run.workflowSnapshot
    : workflowID === run.workflowID
      ? run.workflowSnapshot
      : run.workflowDependencies?.[workflowID]?.definition
  const node = definition?.nodes[nodeID]
  return node && "label" in node && typeof node.label === "string" && node.label.length > 0 ? node.label : nodeID
}

function sessionFor(run: RunRecord, nodeID?: string, stepID?: string): string | undefined {
  const step = stepID
    ? run.steps.find((item) => item.stepID === stepID)
    : nodeID
      ? [...run.steps].reverse().find((item) => item.nodeID === nodeID)
      : undefined
  return step?.sessionID ?? run.runSessionID ?? undefined
}

function blockerAttention(run: RunRecord, blocker: Blocker, automaticRecovery: boolean): SupervisionAttention | undefined {
  const base = {
    message: blocker.message,
    since: blocker.since,
    ...(blocker.nodeID === undefined ? {} : { nodeID: blocker.nodeID }),
    ...(blocker.stepID === undefined ? {} : { stepID: blocker.stepID }),
    ...(sessionFor(run, blocker.nodeID, blocker.stepID) === undefined ? {} : { sessionID: sessionFor(run, blocker.nodeID, blocker.stepID) }),
  }
  const identity = blocker.stepID ?? blocker.nodeID ?? blocker.type
  if (blocker.type === "human_input") {
    return { ...base, kind: "human_input", key: `${run.runID}:human_input:${identity}:${blocker.since}`, notifiable: true }
  }
  if (RECOVERY_BLOCKERS.has(blocker.type) || (blocker.type === "recovery" && !automaticRecovery)) {
    return { ...base, kind: "recovery", key: `${run.runID}:recovery:${blocker.type}:${identity}:${blocker.since}`, notifiable: true }
  }
  return undefined
}

/** Pure projection over engine-owned state. Transport failures and UI labels never enter this function. */
export function supervisionExecution(run: RunRecord, now: number): SupervisionExecution {
  const steps = run.execution ? activeSteps(run) : run.activeStep ? [run.activeStep] : []
  const blockers: Array<{ blocker: Blocker; automaticRecovery: boolean }> = run.execution
    ? run.execution.branches.flatMap((branch) => branch.blocker
      ? [{
          blocker: branch.blocker,
          automaticRecovery: branch.blocker.type === "recovery" && branch.retryAt !== undefined && branch.retryConsumed !== true,
        }]
      : [])
    : run.blocker ? [{ blocker: run.blocker, automaticRecovery: false }] : []
  const active: SupervisionActiveStep[] = steps.map((step: ActiveStep) => ({
    nodeID: step.nodeID,
    label: nodeLabel(run, step.nodeID, step.workflowID) ?? step.nodeID,
    agentID: step.agentID,
    sessionID: step.sessionID,
    attempt: step.attempt,
    startedAt: step.startedAt,
  }))
  const attention: SupervisionAttention[] = []
  if (run.status === "failed") {
    const stepID = run.failure?.stepID
    const sessionID = sessionFor(run, run.failure?.nodeID, stepID)
    attention.push({
      kind: "failure",
      key: `${run.runID}:failure:${stepID ?? "run"}:${run.completedAt ?? run.updatedAt}`,
      message: run.failure?.message ?? "Workflow execution failed",
      since: run.completedAt ?? run.updatedAt,
      ...(run.failure?.nodeID === undefined ? {} : { nodeID: run.failure.nodeID }),
      ...(stepID === undefined ? {} : { stepID }),
      ...(sessionID === undefined ? {} : { sessionID }),
      notifiable: true,
    })
  }
  for (const { blocker, automaticRecovery } of blockers) {
    const item = blockerAttention(run, blocker, automaticRecovery)
    if (item && !attention.some((existing) => existing.key === item.key)) attention.push(item)
  }
  if (run.pendingPermissions.length > 0) {
    const ids = run.pendingPermissions.map((permission) => permission.requestID).sort()
    const since = run.waitingSince ?? run.updatedAt
    const sessionID = run.activeStep?.sessionID ?? run.runSessionID ?? undefined
    attention.push({
      kind: "permission",
      key: `${run.runID}:permission:${ids[0]}:${ids.length}:${since}`,
      message: run.pendingPermissions.length === 1
        ? `Permission requested: ${run.pendingPermissions[0]!.action}`
        : `${run.pendingPermissions.length} permissions requested`,
      since,
      ...(run.activeStep?.nodeID === undefined ? {} : { nodeID: run.activeStep.nodeID }),
      ...(run.activeStep?.stepID === undefined ? {} : { stepID: run.activeStep.stepID }),
      ...(sessionID === undefined ? {} : { sessionID }),
      // Native permission surfaces already notify and own the approval action.
      notifiable: false,
    })
  } else if (run.blocker?.type === "permission") {
    attention.push({
      kind: "permission",
      key: `${run.runID}:permission:blocker:${run.blocker.since}`,
      message: run.blocker.message,
      since: run.blocker.since,
      ...(run.blocker.nodeID === undefined ? {} : { nodeID: run.blocker.nodeID }),
      ...(run.blocker.stepID === undefined ? {} : { stepID: run.blocker.stepID }),
      ...(sessionFor(run, run.blocker.nodeID, run.blocker.stepID) === undefined ? {} : { sessionID: sessionFor(run, run.blocker.nodeID, run.blocker.stepID) }),
      notifiable: false,
    })
  }
  const order: Record<AttentionKind, number> = { human_input: 0, failure: 1, recovery: 2, permission: 3 }
  attention.sort((left, right) => order[left.kind] - order[right.kind])

  return {
    runID: run.runID,
    workflowID: run.workflowID,
    objective: run.objective,
    project: run.project,
    status: run.status,
    revision: run.revision,
    currentNode: run.currentNode,
    activeSteps: active,
    completedSteps: run.steps.filter((step) => step.status === "completed").length,
    attention,
    runSessionID: run.runSessionID,
    startedAt: run.startedAt,
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
    ...(run.completedAt === undefined ? {} : { completedAt: run.completedAt }),
    elapsedMs: executionElapsed(run, now),
    ...(run.failure === null ? {} : { failureMessage: run.failure.message }),
    ...(run.blocker === null ? {} : { blockerMessage: run.blocker.message }),
  }
}

export function supervisionOutput(project: RunRecord["project"], runs: RunRecord[], now: number): SupervisionOutput {
  return {
    generatedAt: now,
    project,
    executions: runs.map((run) => supervisionExecution(run, now)),
  }
}
