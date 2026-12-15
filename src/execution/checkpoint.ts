import type { ActiveStep, Blocker, Branch, FailureInfo, RunRecord } from "../state/types.js"
import { isReservedNodeId, type WorkflowDefinition } from "../workflow/schema.js"
import { sha256 } from "../util/hash.js"

export const MAX_WALL_TIME_MS = 7 * 24 * 60 * 60 * 1_000

export function executionElapsed(run: RunRecord, now: number): number {
  const end = run.completedAt ?? now
  const waiting = run.waitingSince === undefined ? 0 : Math.max(0, end - run.waitingSince)
  return Math.max(0, end - run.startedAt - (run.waitedMs ?? 0) - waiting)
}

export function executionBudget(run: RunRecord): number {
  return Math.max(0, run.deadlineAt - run.startedAt + (run.recoveryExtensionMs ?? 0))
}

export function nodeBudget(run: RunRecord, branch: Branch): number {
  const limits = definitionOf(run, branch.workflowID).limits
  return (limits.node_timeout_seconds ?? Math.min(900, limits.timeout_seconds)) * 1_000
}

export function reviewGateID(run: RunRecord, branch: Branch): string {
  return `fg_${sha256(`${run.runID}\0${branch.id}\0${branch.workflowID}\0${branch.nodeID}\0${branch.previous.at(-1) ?? "entry"}`).slice(0, 40)}`
}

export function definitionOf(run: RunRecord, workflowID: string): WorkflowDefinition {
  const definition = workflowID === run.workflowID ? run.workflowSnapshot : run.workflowDependencies?.[workflowID]?.definition
  if (!definition) throw new Error(`missing workflow snapshot "${workflowID}"`)
  return definition
}

export function activeSteps(run: RunRecord): ActiveStep[] {
  return run.execution!.branches.flatMap((branch) => branch.active ? [branch.active] : [])
    .sort((a, b) => a.stepIndex - b.stepIndex)
}

export function blockersOf(run: RunRecord): Blocker[] {
  return run.execution!.branches.flatMap((branch) => branch.blocker ? [branch.blocker] : [])
}

export function displayNode(step: { nodeID: string; callPath?: string[] | undefined }): string {
  return step.callPath?.[0] ?? step.nodeID
}

export function terminalFailure(run: RunRecord, branch: Branch): FailureInfo {
  const lastID = branch.previous.at(-1)
  const step = lastID === undefined ? undefined : run.steps.find((item) => item.stepID === lastID)
  const nodeID = step?.nodeID ?? branch.nodeID
  const message = step?.outcome === undefined
    ? `Workflow failed at node "${nodeID}"`
    : `Workflow failed at node "${nodeID}" with outcome "${step.outcome}"`
  return {
    code: "workflow_failed",
    message: message.slice(0, 1_000),
    nodeID,
    ...(step === undefined ? {} : { stepID: step.stepID }),
  }
}

/**
 * A historical snapshot may predate `fail` becoming a reserved terminal name.
 * Never reinterpret such a node as a terminal; surface the conflict instead.
 */
export function reservedSnapshotNodeConflict(run: RunRecord): string | undefined {
  for (const [workflowID, definition] of [
    [run.workflowID, run.workflowSnapshot] as const,
    ...Object.entries(run.workflowDependencies ?? {}).map(([id, dependency]) => [id, dependency.definition] as const),
  ]) {
    for (const nodeID of Object.keys(definition.nodes)) {
      if (isReservedNodeId(nodeID)) return `${workflowID}:${nodeID}`
    }
  }
  return undefined
}

export function initialize(run: RunRecord) {
  if (run.execution) return run.execution
  const active = run.activeStep
  const completed = run.steps.filter((step) => step.status === "completed")
  const branch: Branch = {
    id: "root",
    workflowID: run.workflowID,
    nodeID: active?.nodeID ?? run.nextNode ?? run.currentNode ?? run.workflowSnapshot.entry,
    calls: [],
    previous: completed.slice(-3).map((step) => step.stepID),
    ...(active === null ? {} : { active }),
    ...(run.blocker === null ? {} : { blocker: run.blocker }),
    ...(run.pendingPermissions.length === 0 ? {} : { permissions: run.pendingPermissions }),
  }
  for (const [index, step] of completed.entries()) {
    const target = completed[index + 1]?.nodeID ?? branch.nodeID
    trackTransition(branch, step.nodeID, step.outcome, target)
  }
  run.execution = {
    branches: [branch],
    joins: {},
    enteredForks: [],
    nextFork: 1,
    nextStep: Math.max(run.stepCount, active?.stepIndex ?? 0, ...run.steps.map((step) => step.seq)) + 1,
  }
  return run.execution
}

export function trackTransition(branch: Branch, from: string, outcome: string | undefined, target: string): number {
  const key = `${from}\u0000${outcome ?? ""}\u0000${target}`
  const count = branch.repeat?.key === key ? branch.repeat.count + 1 : 1
  branch.repeat = { key, count }
  return count
}

/** Pure projection of the canonical branch frontier onto public top-level fields. */
export function projectFrontier(run: RunRecord): void {
  const branches = run.execution!.branches
  run.activeStep = activeSteps(run)[0] ?? null
  run.blocker = blockersOf(run)[0] ?? null
  run.pendingPermissions = branches.flatMap((branch) => branch.permissions ?? [])
  const ready = branches.find((branch) => !branch.active)
  run.nextNode = ready ? ready.calls[0]?.nodeID ?? ready.nodeID : null
  run.currentNode = run.activeStep ? displayNode(run.activeStep) : run.nextNode
}

export function projectCheckpoint(run: RunRecord, now: number): void {
  const branches = run.execution!.branches
  projectFrontier(run)

  if (run.status === "running" || run.status === "blocked") {
    run.status = branches.length > 0 && branches.every((branch) => branch.blocker) ? "blocked" : "running"
  }
  if (run.status === "pausing" && branches.every((branch) => !branch.active)) {
    run.status = "paused"
    run.pause = { reason: "user", requestedAt: now }
  }
  const waiting = (run.status === "paused" && run.pause?.reason === "user") ||
    (["running", "blocked", "pausing"].includes(run.status) && branches.length > 0 &&
      branches.every((branch) => branch.blocker?.type === "human_input" || branch.blocker?.type === "permission" ||
        branch.blocker?.type === "node_interrupted" ||
        (branch.blocker?.type === "recovery" && branch.retryAt === undefined && !branch.active)))
  if (waiting) run.waitingSince ??= now
  else if (run.waitingSince !== undefined) {
    run.waitedMs = (run.waitedMs ?? 0) + Math.max(0, now - run.waitingSince)
    delete run.waitingSince
  }
}

export class FrontierLimitError extends Error {}

// Consume control nodes and barrier arrivals before another prompt can be admitted.
export function advance(run: RunRecord, now: number, admit: boolean): void {
  const execution = run.execution!
  const branches = execution.branches
  for (let index = 0; index < branches.length;) {
    const branch = branches[index]!
    if (branch.active || branch.blocker?.type === "recovery") {
      index += 1
      continue
    }

    const join = branch.join && execution.joins[branch.join.id]
    if (join && branch.calls.length === join.continuation.calls.length && branch.nodeID === join.target) {
      const last = branch.previous.at(-1)
      if (!last) throw new Error("branch reached its join without a result")
      join.arrivals[branch.join!.index] = last
      branches.splice(index, 1)
      if (join.arrivals.every((arrival) => arrival !== null)) {
        branches.splice(index, 0, { ...join.continuation, previous: join.arrivals, joined: true })
        delete execution.joins[branch.join!.id]
      }
      continue
    }

    if (branch.nodeID === "pause") throw new Error("legacy pause terminal was not normalized")
    if (branch.nodeID === "complete" || branch.nodeID === "fail") {
      const frame = branch.calls.pop()
      if (frame) {
        const caller = definitionOf(run, frame.workflowID).nodes[frame.nodeID]
        if (!caller || !("workflow" in caller)) throw new Error("missing caller in workflow snapshot")
        const outcome = branch.nodeID === "complete" ? "complete" : "fail"
        const target = caller.routes[outcome]
        if (target === undefined) throw new Error(`called workflow has no "${outcome}" route at "${frame.nodeID}"`)
        branch.workflowID = frame.workflowID
        branch.nodeID = target
        branch.repeat = frame.repeat
        const last = branch.previous.at(-1)
        if (!last) throw new Error("called workflow reached a terminal without a result")
        branch.previous = [...frame.previous.slice(-2), last]
        if (trackTransition(branch, frame.nodeID, outcome, target) > definitionOf(run, frame.workflowID).limits.max_repeat_transitions) {
          throw new RepeatedTransitionError(frame.nodeID)
        }
        continue
      }
      if (branch.join || branches.length !== 1) throw new Error("parallel branch exited before its join")
      branches.splice(index, 1)
      if (branch.nodeID === "complete") {
        run.status = "completed"
        run.completedAt = now
      } else {
        run.status = "failed"
        run.failure = terminalFailure(run, branch)
        run.completedAt = now
      }
      break
    }

    const node = definitionOf(run, branch.workflowID).nodes[branch.nodeID]
    if (!node) throw new Error(`missing node "${branch.nodeID}" in workflow snapshot`)
    if ("human" in node) {
      if (branch.blocker?.type !== "human_input" || branch.blocker.nodeID !== branch.nodeID) {
        branch.blocker = {
          type: "human_input",
          message: `waiting for a human decision on "${node.label ?? branch.nodeID}"`,
          since: now,
          nodeID: branch.nodeID,
          outcomes: Object.keys(node.routes).sort(),
        }
      }
      index += 1
      continue
    }
    if (!admit || "agent" in node) {
      index += 1
      continue
    }
    if ("workflow" in node) {
      if (node.workflow === branch.workflowID || branch.calls.some((frame) => frame.workflowID === node.workflow)) {
        throw new Error("recursive workflow call in checkpoint")
      }
      branch.calls.push({ workflowID: branch.workflowID, nodeID: branch.nodeID, previous: branch.previous, repeat: branch.repeat })
      branch.workflowID = node.workflow
      branch.nodeID = definitionOf(run, node.workflow).entry
      delete branch.repeat
      continue
    }

    if (branches.length - 1 + node.fork.length > run.maxSteps) throw new FrontierLimitError()
    const id = String(execution.nextFork++)
    if (branch.calls.length === 0 && !execution.enteredForks.includes(branch.nodeID)) execution.enteredForks.push(branch.nodeID)
    execution.joins[id] = {
      target: node.join,
      continuation: { ...branch, nodeID: node.join, repeat: undefined },
      arrivals: node.fork.map(() => null),
    }
    branches.splice(index, 1, ...node.fork.map((nodeID, branchIndex) => ({
      ...branch,
      id: `${id}.${branchIndex}`,
      nodeID,
      join: { id, index: branchIndex },
      repeat: undefined,
      calls: [...branch.calls],
    })))
  }
  projectCheckpoint(run, now)
}

export class RepeatedTransitionError extends Error {
  constructor(readonly nodeID: string) {
    super(`the same transition repeated at node "${nodeID}"`)
  }
}

function normalizeLegacyPause(run: RunRecord): RunRecord {
  if (run.status !== "paused") return run
  const reason = run.pause?.reason
  if (reason !== "route" && reason !== "no_progress") return run
  const last = run.lastStep ?? run.steps.at(-1)
  return {
    ...run,
    status: "failed",
    failure: run.failure ?? {
      code: "workflow_failed",
      message: "Legacy terminal pause is treated as an unsuccessful workflow execution",
      ...(last === undefined
        ? run.currentNode === null ? {} : { nodeID: run.currentNode }
        : { nodeID: last.nodeID, stepID: last.stepID }),
    },
    pause: null,
    completedAt: run.completedAt ?? run.updatedAt,
  }
}

function normalizeLegacyDefinition(definition: WorkflowDefinition): WorkflowDefinition | undefined {
  // A historical node named fail/pause was valid before those names became
  // reserved. Keep the snapshot unresolved so the runtime reports a conflict.
  const reservedNode = Object.hasOwn(definition.nodes, "pause") || Object.hasOwn(definition.nodes, "fail")
  let changed = false
  const nodes: WorkflowDefinition["nodes"] = {}
  for (const [id, node] of Object.entries(definition.nodes)) {
    if ("fork" in node) {
      nodes[id] = node
    } else if ("workflow" in node) {
      if (node.routes.pause !== undefined && node.routes.fail !== undefined) {
        nodes[id] = node
      } else {
        let nodeChanged = false
        const routes: Record<string, string> = {}
        for (const [outcome, target] of Object.entries(node.routes)) {
          const mappedOutcome = outcome === "pause" && node.routes.fail === undefined ? "fail" : outcome
          const mappedTarget = !reservedNode && target === "pause" ? "fail" : target
          if (mappedOutcome !== outcome || mappedTarget !== target) nodeChanged = true
          routes[mappedOutcome] = mappedTarget
        }
        nodes[id] = nodeChanged ? { ...node, routes: routes as typeof node.routes } : node
        if (nodeChanged) changed = true
      }
    } else if ("next" in node && node.next !== undefined) {
      if (!reservedNode && node.next === "pause") {
        nodes[id] = { ...node, next: "fail" }
        changed = true
      } else {
        nodes[id] = node
      }
    } else {
      let nodeChanged = false
      const routes: Record<string, string> = {}
      for (const [outcome, target] of Object.entries(node.routes ?? {})) {
        if (!reservedNode && target === "pause") {
          routes[outcome] = "fail"
          nodeChanged = true
        } else {
          routes[outcome] = target
        }
      }
      if (nodeChanged) {
        nodes[id] = { ...node, routes }
        changed = true
      } else {
        nodes[id] = node
      }
    }
  }
  return changed ? { ...definition, nodes } : undefined
}

function normalizeLegacySnapshots(run: RunRecord): RunRecord {
  const workflowSnapshot = normalizeLegacyDefinition(run.workflowSnapshot)
  let changes: Partial<Pick<RunRecord, "workflowSnapshot" | "workflowDependencies">> =
    workflowSnapshot === undefined ? {} : { workflowSnapshot }
  if (run.workflowDependencies !== undefined) {
    const dependencies: NonNullable<RunRecord["workflowDependencies"]> = {}
    let changed = false
    for (const [id, dependency] of Object.entries(run.workflowDependencies)) {
      const definition = normalizeLegacyDefinition(dependency.definition)
      if (definition === undefined) {
        dependencies[id] = dependency
      } else {
        changed = true
        dependencies[id] = { ...dependency, definition }
      }
    }
    if (changed) changes = { ...changes, workflowDependencies: dependencies }
  }
  return Object.keys(changes).length === 0 ? run : { ...run, ...changes }
}

/**
 * The single storage/loading boundary for historical run records: map terminal
 * route pauses to failure, normalize legacy snapshot targets to complete/fail,
 * create the canonical frontier and project derived public fields.
 */
export function normalizeRunRecord(run: RunRecord): RunRecord {
  let normalized = normalizeLegacySnapshots(normalizeLegacyPause(run))
  if (normalized.execution === undefined) {
    normalized = { ...normalized }
    initialize(normalized)
  }
  if (normalized === run) normalized = { ...normalized }
  projectFrontier(normalized)
  return normalized
}
