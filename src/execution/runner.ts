import { hostname } from "node:os"
import { setTimeout as sleep } from "node:timers/promises"
import { KeyedMutex } from "../util/mutex.js"
import { errorMessage, errorType } from "../util/redact.js"
import { newMessageID, newStepID } from "../util/ids.js"
import { buildGraph, resolveTransition, validOutcomes } from "../workflow/graph.js"
import { buildNodePrompt, buildReportCorrectionPrompt } from "./prompts.js"
import {
  incompleteUsage,
  mergeAudit,
  mergeTurnAccounting,
  mergeUsage,
  reconcileUsage,
  scopeAudit,
  usageFromTurnAccounting,
  zeroUsage,
} from "./results.js"
import { RevisionConflictError, type WorkflowStore } from "../state/store.js"
import type { ActiveStep, Blocker, Branch, FailureInfo, PermissionSummary, RunRecord, RunStatus, StepRecord, StepSummary } from "../state/types.js"
import { RunOwnershipError, type RunLock, type RunLockManager } from "../state/concurrency.js"
import { runHarnessAccess, type ExecutionSnapshot, type HarnessAdapter } from "./harness.js"
import type { InvocationRegistry } from "./report-intake.js"
import { activeSteps, advance, blockersOf, definitionOf, FrontierLimitError, initialize, projectCheckpoint, RepeatedTransitionError, reviewGateID, trackTransition } from "./checkpoint.js"

function checkRunDeadline(run: RunRecord, now: number): { code: "run_timeout"; message: string } | undefined {
  if (now >= run.deadlineAt) {
    return { code: "run_timeout", message: `workflow exceeded its ${run.workflowSnapshot.limits.timeout_seconds}s run timeout` }
  }
  return undefined
}

export type RunUpdatedPayload = {
  projectID: string
  projectCanonical: string
  directory: string
  runID: string
  workflowID: string
  status: RunStatus
  currentNode: string | null
  revision: number
  timestamp: number
  blocker?: { type: Blocker["type"]; message: string }
}

export type RunnerOptions = {
  pollIntervalMs: number
  recoveryGraceMs: number
}

export type RunnerDeps = {
  store: WorkflowStore
  harness: HarnessAdapter
  locks: RunLockManager
  invocations: InvocationRegistry
  emit: (payload: RunUpdatedPayload) => Promise<void>
  now?: () => number
  options?: Partial<RunnerOptions>
  instanceID?: string
}

export class RunNotFoundError extends Error {
  constructor(readonly runID: string) {
    super(`workflow run not found: ${runID}`)
    this.name = "RunNotFoundError"
  }
}

export class NotResumableError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "NotResumableError"
  }
}

export class AmbiguousResumeError extends Error {
  constructor() {
    super("the active node is ambiguous; resume requires explicit confirmation")
    this.name = "AmbiguousResumeError"
  }
}

export class InvalidHumanResponseError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "InvalidHumanResponseError"
  }
}

export type HumanDecision = {
  gateID?: string | undefined
  nodeID?: string | undefined
  outcome: string
  summary?: string | undefined
  feedback?: string | undefined
}

export class PermissionPendingError extends Error {
  constructor(readonly permissions: PermissionSummary[]) {
    super("the active node is waiting for a native permission decision")
    this.name = "PermissionPendingError"
  }
}

type OwnedRun = {
  projectID: string
  runID: string
  runner: WorkflowRunner
  lock: RunLock
  controller: AbortController
  promise?: Promise<void>
}

type NativeObservation = Pick<ExecutionSnapshot, "usage" | "audit" | "turnAccounting">

type Observation =
  | { type: "permissions"; permissions: PermissionSummary[] }
  | { type: "admitted"; at: number }
  | { type: "unadmitted" }
  | { type: "correction"; observation: NativeObservation }
  | { type: "completed"; step: StepRecord & { result: NonNullable<StepRecord["result"]> } }
  | { type: "failed"; failure: FailureInfo; observation?: NativeObservation }
  | { type: "timeout" }
  | { type: "blocked"; blocker: Blocker; observation?: NativeObservation }

const TERMINAL = new Set<RunStatus>(["completed", "failed", "cancelled"])
const owners = new Map<string, OwnedRun>()
const gate = new KeyedMutex()

function ownershipKey(run: RunRecord): string {
  return JSON.stringify([run.project.id, run.project.canonical, run.runID])
}

function stepSummary(step: StepRecord): StepSummary {
  const { stepID, seq, nodeID, workflowID, callPath, status, sessionID, startedAt, completedAt, result } = step
  return { stepID, seq, nodeID, workflowID, callPath, status, sessionID, startedAt, completedAt, ...(result && { outcome: result.outcome }) }
}

function recordStep(run: RunRecord, step: StepRecord): void {
  const summary = stepSummary(step)
  const index = run.steps.findIndex((item) => item.stepID === step.stepID)
  if (index >= 0) run.steps[index] = summary
  else run.steps.push(summary)
  run.lastStep = summary
}

function emptyAudit(): StepRecord["audit"] {
  return { toolCalls: [], mutatingToolCalls: 0 }
}

function stepRecord(
  run: RunRecord,
  active: ActiveStep,
  observation?: NativeObservation,
  _terminal = false,
  existing?: StepRecord,
): StepRecord {
  const { stepID, stepIndex, nodeID, workflowID, callPath, agentID, sessionID, promptMessageID, attempt, startedAt } = active
  const observedAudit = observation?.audit
  const turnAccounting = mergeTurnAccounting(existing?.turnAccounting ?? [], observation?.turnAccounting ?? [])
  const hasObservedTurns = observation?.turnAccounting !== undefined && turnAccounting.length > 0
  const observedUsage = hasObservedTurns ? usageFromTurnAccounting(turnAccounting) : observation?.usage
  const usage = observedUsage === undefined
    ? existing?.usage ?? incompleteUsage()
    : hasObservedTurns || existing?.usage === undefined
      ? observedUsage
      : reconcileUsage(existing.usage, observedUsage)
  return {
    schemaVersion: 1, runID: run.runID, stepID, seq: stepIndex, nodeID, workflowID, callPath,
    agentID, sessionID, promptMessageID, attempt, startedAt, status: "running",
    audit: mergeAudit(existing?.audit ?? emptyAudit(), observedAudit ?? emptyAudit()),
    usage,
    ...(turnAccounting.length === 0 ? {} : { turnAccounting }),
  }
}

function isStopped(snapshot: ExecutionSnapshot | undefined): boolean {
  return snapshot !== undefined &&
    snapshot.state !== "running" &&
    snapshot.state !== "starting" &&
    snapshot.state !== "unknown"
}

function isStale(snapshot: ExecutionSnapshot | undefined, active: ActiveStep): boolean {
  return snapshot?.finishedAt !== undefined && snapshot.finishedAt < (active.promptedAt ?? active.startedAt)
}

function mergeAccounting(existing: StepRecord, observation: NativeObservation | undefined): StepRecord {
  if (observation === undefined) return existing
  const turnAccounting = mergeTurnAccounting(existing.turnAccounting ?? [], observation.turnAccounting ?? [])
  const hasObservedTurns = observation.turnAccounting !== undefined && turnAccounting.length > 0
  const observedUsage = hasObservedTurns ? usageFromTurnAccounting(turnAccounting) : observation.usage
  return {
    ...existing,
    usage: observedUsage === undefined
      ? existing.usage
      : hasObservedTurns
        ? observedUsage
        : reconcileUsage(existing.usage, observedUsage),
    audit: observation.audit === undefined ? existing.audit : mergeAudit(existing.audit, observation.audit),
    ...(turnAccounting.length === 0 ? {} : { turnAccounting }),
  }
}


export class WorkflowRunner {
  private readonly store: WorkflowStore
  private readonly harness: HarnessAdapter
  private readonly invocations: InvocationRegistry
  private readonly now: () => number
  private readonly options: RunnerOptions
  private readonly shutdownSignal = new AbortController()
  private readonly deferredRecovery = new Set<string>()

  constructor(private readonly deps: RunnerDeps) {
    this.store = deps.store
    this.harness = deps.harness
    this.invocations = deps.invocations
    this.now = deps.now ?? Date.now
    this.options = {
      pollIntervalMs: deps.options?.pollIntervalMs ?? 1_000,
      recoveryGraceMs: deps.options?.recoveryGraceMs ?? 5_000,
    }
  }

  private async requireRun(projectID: string, runID: string): Promise<RunRecord> {
    const run = await this.store.getRun(projectID, runID)
    if (!run) throw new RunNotFoundError(runID)
    return run
  }

  private async accountingForSteps(run: RunRecord, steps: StepRecord[]): Promise<{ usage: RunRecord["usage"]; audit: RunRecord["audit"] }> {
    if (!steps.some((step) => run.steps.some((item) => item.stepID === step.stepID))) {
      return steps.reduce((current, step) => ({
        usage: mergeUsage(current.usage, step.usage),
        audit: mergeAudit(current.audit, scopeAudit(step.audit, step.stepID)),
      }), { usage: run.usage, audit: run.audit })
    }

    const replacements = new Map(steps.map((step) => [step.stepID, step]))
    const ids = [...new Set([...run.steps.map((step) => step.stepID), ...steps.map((step) => step.stepID)])]
    const records = await Promise.all(ids.map(async (stepID) => replacements.get(stepID) ??
      this.store.getStep(run.project.id, run.runID, stepID)))
    if (records.some((record) => record === undefined)) {
      // Legacy or partially persisted history cannot be rebuilt safely. Keep the
      // observed aggregate, but never claim that it is complete.
      return { usage: { ...run.usage, complete: false }, audit: run.audit }
    }
    return (records as StepRecord[]).reduce((current, step) => ({
      usage: mergeUsage(current.usage, step.usage),
      audit: mergeAudit(current.audit, scopeAudit(step.audit, step.stepID)),
    }), { usage: zeroUsage(), audit: { toolCalls: [] as RunRecord["audit"]["toolCalls"], mutatingToolCalls: 0 } })
  }

  private async assertHarness(run: RunRecord): Promise<void> {
    const access = runHarnessAccess(
      await this.store.getRunHarness(run.project.id, run.runID),
      this.harness.capabilities,
    )
    if (!access.owned) throw new NotResumableError(access.message)
  }

  private async update(run: RunRecord, mutate: (draft: RunRecord) => void): Promise<RunRecord> {
    const updated = await this.store.mutateRun(run.project.id, run.runID, run.revision, mutate)
    await this.deps.emit({
      projectID: updated.project.id,
      projectCanonical: updated.project.canonical,
      directory: updated.project.directory,
      runID: updated.runID,
      workflowID: updated.workflowID,
      status: updated.status,
      currentNode: updated.currentNode,
      revision: updated.revision,
      timestamp: this.now(),
      ...(updated.blocker === null ? {} : { blocker: { type: updated.blocker.type, message: updated.blocker.message } }),
    }).catch(() => undefined)
    return updated
  }

  private async claim(key: string, run: RunRecord): Promise<OwnedRun> {
    const { signal } = this.shutdownSignal
    if (signal.aborted) throw new Error("workflow runner is shutting down")
    const lock = await this.deps.locks.acquire(run.project.id, run.project.canonical, run.runID)
    if (signal.aborted) {
      await lock.release()
      throw new Error("workflow runner is shutting down")
    }
    const owner = { runner: this, projectID: run.project.id, runID: run.runID, lock, controller: new AbortController() }
    owners.set(key, owner)
    return owner
  }

  private async release(key: string, owner: OwnedRun): Promise<void> {
    if (owners.get(key) !== owner) return
    const run = await this.store.getRun(owner.projectID, owner.runID).catch(() => undefined)
    if (run) await this.finalizeRunScope(run)
    await owner.lock.release().catch(() => undefined)
    owners.delete(key)
  }

  private canFinalizeRunScope(run: RunRecord): boolean {
    if (!run.runSessionID || activeSteps(run).length > 0) return false
    const blockers = blockersOf(run)
    return TERMINAL.has(run.status) || run.status === "paused" ||
      (run.status === "blocked" && blockers.length > 0 && blockers.every((blocker) => blocker.type === "human_input"))
  }

  /**
   * A run scope is only a grouping session. OpenCode reports each child node's
   * completion back into it, which can start (or retry) an unrelated turn. Stop
   * that turn when the workflow no longer has active execution so the session
   * does not remain running after completion, failure, cancellation or pause.
   */
  private async finalizeRunScope(run: RunRecord): Promise<void> {
    if (run.runSessionID && this.canFinalizeRunScope(run)) {
      await this.harness.cancel(run.runSessionID).catch(() => false)
    }
  }

  async start(projectID: string, runID: string, options: { recovery?: boolean } = {}): Promise<void> {
    const initial = await this.requireRun(projectID, runID)
    const key = ownershipKey(initial)
    await gate.run(key, async () => {
      if (owners.has(key)) return
      const run = await this.requireRun(projectID, runID)
      await this.assertHarness(run)
      if (run.status === "paused" || (TERMINAL.has(run.status) && activeSteps(run).length === 0)) return
      const owner = await this.claim(key, run)
      this.launch(key, owner, run, options.recovery === true)
    })
  }

  private launch(key: string, owner: OwnedRun, run: RunRecord, recovery: boolean, chargeRecovery = true): void {
    owner.promise = this.runLoop(key, owner, run, recovery, chargeRecovery).catch(async (error: unknown) => {
      if (owner.controller.signal.aborted) return
      await gate.run(key, async () => {
        const current = await this.requireRun(run.project.id, run.runID)
        if (TERMINAL.has(current.status)) return
        const failure: FailureInfo = error instanceof FrontierLimitError
          ? this.stepLimit(current)
          : error instanceof RepeatedTransitionError
            ? { code: "no_progress", message: error.message, nodeID: error.nodeID }
            : { code: "internal_error", message: errorMessage(error) }
        await this.fail(current, failure)
      }).catch(() => undefined)
    }).finally(() => gate.run(key, () => this.release(key, owner)))
  }

  private async runLoop(key: string, owner: OwnedRun, initial: RunRecord, recovery: boolean, chargeRecovery: boolean): Promise<void> {
    const { id: projectID } = initial.project
    const { runID } = initial
    const { signal } = owner.controller
    const recoveredAt = Date.now()
    const recovering = new Set(recovery ? activeSteps(initial).map((step) => step.stepID) : [])
    const recoveryObserved = new Set<string>()

    await gate.run(key, async () => {
      if (signal.aborted) return
      let run = await this.requireRun(projectID, runID)
      if (TERMINAL.has(run.status)) {
        await this.cleanup(run)
        return
      }
      if (run.status === "paused") return
      const instanceID = this.deps.instanceID
      if (!run.execution || recovering.size > 0 || (instanceID && run.owner.instanceID !== instanceID)) {
        run = await this.update(run, (draft) => {
          initialize(draft)
          if (instanceID) draft.owner = { instanceID, hostname: hostname(), pid: process.pid }
          projectCheckpoint(draft, this.now())
          if (recovering.size > 0 && chargeRecovery && run.status !== "pausing") {
            draft.recovery.attempts += 1
            draft.recovery.lastAttemptAt = this.now()
            draft.recovery.reason = "reconciling active nodes after restart"
          }
        })
        if (chargeRecovery && run.recovery.attempts > run.workflowSnapshot.limits.max_recovery_attempts) {
          await this.fail(run, { code: "recovery_exhausted", message: "workflow exceeded its recovery attempt limit" })
          return
        }
        for (const branch of run.execution!.branches) {
          if (branch.active && branch.active.phase !== "ambiguous") this.register(run, branch, branch.active)
        }
      }
      if (!run.runSessionID && !checkRunDeadline(run, this.now()) && this.harness.capabilities.sessions.runScope) {
        const createRunScope = this.harness.createRunScope
        if (createRunScope) {
          const session = await createRunScope.call(this.harness, {
            title: `Workflow ${run.workflowID} ${run.runID}`,
            metadata: { plugin: "flowgraph", kind: "workflow-run", runID, workflowID: run.workflowID },
          })
          await this.update(run, (draft) => { draft.runSessionID = session.ref })
        }
      }
    })

    let finalizedReviewRevision: number | undefined
    while (!signal.aborted) {
      const run = await gate.run(key, async () => {
        let run = await this.requireRun(projectID, runID)
        if (signal.aborted) return run
        if (TERMINAL.has(run.status) || run.status === "paused") {
          await this.release(key, owner)
          return run
        }
        const timeout = checkRunDeadline(run, this.now())
        if (timeout) return this.fail(run, timeout)

        if (run.status !== "pausing") {
          const ready = run.execution!.branches.filter((branch) => !branch.active)
          if (ready.some((branch) => {
            const node = definitionOf(run, branch.workflowID).nodes[branch.nodeID]
            if (!node) return true
            if ("agent" in node) return false
            if ("human" in node) return branch.blocker?.type !== "human_input"
            return true
          })) {
            run = await this.update(run, (draft) => advance(draft, this.now(), true))
          }
          const branch = run.execution!.branches.find((item) => !item.active)
          if (branch && run.status === "running") {
            const node = definitionOf(run, branch.workflowID).nodes[branch.nodeID]
            if (node && "agent" in node) run = await this.admit(run, branch)
          }
        } else if (!run.execution!.branches.some((branch) => branch.active)) {
          // A run that paused while no branch was active is already drained;
          // checkpoint the transition instead of parking it in "pausing".
          run = await this.update(run, (draft) => {
            projectCheckpoint(draft, this.now())
          })
        }
        if (run.status === "blocked" && this.canFinalizeRunScope(run) && finalizedReviewRevision !== run.revision) {
          await this.finalizeRunScope(run)
          finalizedReviewRevision = run.revision
        }
        if (TERMINAL.has(run.status) || run.status === "paused") await this.release(key, owner)
        return run
      })
      if (signal.aborted || TERMINAL.has(run.status) || run.status === "paused") return
      if (run.status === "running" && run.execution!.branches.some((branch) => {
        if (branch.active) return false
        const node = definitionOf(run, branch.workflowID).nodes[branch.nodeID]
        return node !== undefined && "agent" in node
      })) continue

      const observations: Array<{ branchID: string; active: ActiveStep; observation: Observation }> = []
      await Promise.all(run.execution!.branches.map(async (branch) => {
        const active = branch.active
        const isRecovering = recovering.has(active?.stepID ?? "")
        if (!active || (active.phase === "ambiguous" && !isRecovering) || recoveryObserved.has(active.stepID)) return
        const observation = await this.observe(run, branch, active, isRecovering, recoveredAt)
        if (!observation || signal.aborted) return
        if (isRecovering && (observation.type === "blocked" || observation.type === "failed" || observation.type === "completed")) {
          recoveryObserved.add(active.stepID)
        }
        observations.push({ branchID: branch.id, active, observation })
      }))
      let changed = false
      if (observations.length > 0) {
        // Observations are gathered in parallel but applied in one serialized
        // checkpoint pass, so one branch cannot overwrite a sibling's update.
        await gate.run(key, async () => {
          for (const item of observations) {
            if (signal.aborted) break
            const current = await this.requireRun(projectID, runID)
            if (TERMINAL.has(current.status) || current.status === "paused") break
            const latest = current.execution!.branches.find((branch) => branch.id === item.branchID)
            if (latest?.active?.stepID !== item.active.stepID) continue
            await this.applyObservation(current, latest, item.active, item.observation)
            changed = true
          }
        })
      }
      if (!changed) await sleep(this.options.pollIntervalMs, undefined, { signal, ref: false }).catch(() => undefined)
    }
  }

  private stepLimit(run: RunRecord, nodeID?: string): FailureInfo {
    return {
      code: "max_steps_exhausted",
      message: `workflow reached max_steps (${run.maxSteps})${nodeID ? ` before executing node "${nodeID}"` : ""}`,
      nodeID,
    }
  }

  private completionInstruction(nodeID: string, allowedOutcomes: string[]): string {
    return this.harness.completionInstruction?.({ nodeID, allowedOutcomes })
      ?? "Report the structured result for this node."
  }

  private async admit(run: RunRecord, branch: Branch): Promise<RunRecord> {
    const nodeID = branch.nodeID
    const timeout = checkRunDeadline(run, this.now())
    if (timeout) return this.fail(run, timeout)
    if (run.stepCount >= run.maxSteps) return this.fail(run, this.stepLimit(run, nodeID))
    const workflow = definitionOf(run, branch.workflowID)
    const node = workflow.nodes[nodeID]
    if (!node || !("agent" in node)) throw new Error("expected an agent node")

    const agent = await this.harness.resolveAgent(node.agent)
    const selectable = agent?.selectable ?? (agent !== undefined && !agent.hidden && agent.mode !== "subagent")
    if (!agent || !selectable) {
      const message = agent?.reason?.message ?? `agent "${node.agent}" is unavailable or not selectable`
      return this.fail(run, { code: "agent_unavailable", message, nodeID })
    }

    const stepIndex = run.execution!.nextStep
    let attempt = 1
    while (await this.store.getStep(run.project.id, run.runID, newStepID(stepIndex, attempt))) attempt += 1
    const stepID = newStepID(stepIndex, attempt)
    const metadata = { runID: run.runID, workflowID: branch.workflowID, nodeID, stepID }
    const previous = (await Promise.all(branch.previous.map((id) => this.store.getStep(run.project.id, run.runID, id))))
      .filter((step): step is StepRecord => step !== undefined)

    let sessionID: string
    try {
      const session = await this.harness.createSession({
        agentRef: node.agent,
        ...(run.runSessionID === null ? {} : { parent: run.runSessionID }),
        title: `Workflow ${branch.workflowID} / ${nodeID} / step ${stepIndex}`,
        metadata: { ...metadata, plugin: "flowgraph", kind: "workflow-node" },
      })
      sessionID = session.ref
    } catch (error) {
      return this.fail(run, { code: "session_create_failed", message: errorMessage(error), nodeID, nativeErrorType: errorType(error) })
    }

    const active: ActiveStep = {
      stepID, stepIndex, attempt, nodeID, agentID: node.agent, sessionID,
      promptMessageID: newMessageID(this.now()),
      phase: "session_created", startedAt: this.now(), resultAttempts: 0,
      ...(branch.calls.length > 0 && { workflowID: branch.workflowID, callPath: branch.calls.map((frame) => frame.nodeID) }),
    }
    const graph = buildGraph(workflow)
    const outcomes = validOutcomes(graph, nodeID)
    const prompt = buildNodePrompt({
      workflow, graph, runID: run.runID, nodeID, stepIndex: run.stepCount + 1, maxSteps: run.maxSteps,
      objective: run.objective,
      ...(run.runSessionID === null ? {} : { runSessionID: run.runSessionID }),
      harnessName: this.harness.capabilities.displayName,
      completionInstruction: this.completionInstruction(nodeID, outcomes),
      nodeSessionID: sessionID, joined: branch.joined === true,
      previousSessions: previous.map((step) => step.sessionID),
      previous: previous.map((step) => ({
        nodeID: step.nodeID, summary: step.result?.summary ?? step.error?.message ?? "no result",
        feedback: step.result?.feedback ?? "", ...(step.result && { outcome: step.result.outcome }),
      })),
    })

    run = await this.update(run, (draft) => {
      draft.execution!.nextStep += 1
      draft.execution!.branches.find((item) => item.id === branch.id)!.active = active
      projectCheckpoint(draft, this.now())
    })
    await this.store.putStep(run.project.id, stepRecord(run, active))
    this.register(run, branch, active)
    return this.prompt(run, branch, active, prompt)
  }

  private register(run: RunRecord, branch: Branch, active: ActiveStep): void {
    this.invocations.register({
      runID: run.runID, projectID: run.project.id, stepID: active.stepID, sessionID: active.sessionID,
      nodeID: active.nodeID, allowedOutcomes: validOutcomes(buildGraph(definitionOf(run, branch.workflowID)), active.nodeID),
      attempt: active.attempt, reported: 0,
    })
  }

  private async prompt(run: RunRecord, branch: Branch, active: ActiveStep, text: string): Promise<RunRecord> {
    const at = this.now()
    try {
      await this.harness.submit({
        session: active.sessionID, submission: active.promptMessageID, text,
        metadata: { runID: run.runID, stepID: active.stepID, nodeID: active.nodeID, workflowID: branch.workflowID,
          ...(active.resultAttempts > 0 && { correction: "true" }) },
      })
    } catch (error) {
      return this.fail(run, { code: "prompt_failed", message: errorMessage(error), nodeID: active.nodeID, stepID: active.stepID,
        nativeErrorType: errorType(error) })
    }
    return this.markAdmitted(run, branch.id, at)
  }

  private async markAdmitted(run: RunRecord, branchID: string, at: number): Promise<RunRecord> {
    return this.update(run, (draft) => {
      const active = draft.execution!.branches.find((branch) => branch.id === branchID)!.active!
      if (active.resultAttempts === 0 && active.phase !== "prompted") draft.stepCount += 1
      active.phase = "prompted"
      active.promptedAt = at
      projectCheckpoint(draft, this.now())
    })
  }

  private backgroundBlocker(snapshot: ExecutionSnapshot, active: ActiveStep): Blocker | undefined {
    if (isStale(snapshot, active)) return undefined
    const work = snapshot.backgroundWork
    if (work?.state === "pending" && !work.cleanupConfirmed) {
      return {
        type: "ambiguous_node",
        message: `node "${active.nodeID}" left ${work.count} background terminal(s) running and cleanup could not be confirmed`,
        since: this.now(),
        nodeID: active.nodeID,
        stepID: active.stepID,
      }
    }
    if (work?.state === "unknown" && this.harness.capabilities.security.backgroundWork === "blocked") {
      return {
        type: "ambiguous_node",
        message: `node "${active.nodeID}" background work state is unknown and this harness claims to block it`,
        since: this.now(),
        nodeID: active.nodeID,
        stepID: active.stepID,
      }
    }
    return undefined
  }

  private async observe(run: RunRecord, branch: Branch, active: ActiveStep, recovering: boolean, recoveredAt: number): Promise<Observation | undefined> {
    const { nodeID, stepID, sessionID } = active
    const blocked = (type: Blocker["type"], message: string, observation?: NativeObservation): Observation =>
      ({ type: "blocked", blocker: { type, message, since: this.now(), nodeID, stepID }, ...(observation === undefined ? {} : { observation }) })

    if (recovering) {
      const saved = await this.store.getStep(run.project.id, run.runID, stepID)
      if (saved?.status === "completed" && saved.result && saved.sessionID === sessionID) {
        return { type: "completed", step: { ...saved, result: saved.result } }
      }
    }

    if (active.phase === "prepared" || active.phase === "session_created" || active.phase === "prompting") {
      if (this.harness.submissionState) {
        const state = await this.harness.submissionState(sessionID, active.promptMessageID).catch(() => "unknown" as const)
        if (state === "admitted") return { type: "admitted", at: active.startedAt }
        if (state === "not_admitted" && active.resultAttempts === 0 && active.phase !== "prompting") {
          return { type: "unadmitted" }
        }
      }
      return blocked("ambiguous_node", `could not reconcile prompt admission for node "${nodeID}"`)
    }

    const limits = definitionOf(run, branch.workflowID).limits
    const nodeLimit = limits.node_timeout_seconds ?? Math.min(900, limits.timeout_seconds)
    const timedOut = this.now() >= active.startedAt + nodeLimit * 1_000

    if (!timedOut) {
      const permissions = await this.harness.pendingPermissions(sessionID).catch(() => ({ state: "unknown" as const }))
      if (permissions.state === "unknown") {
        return blocked("ambiguous_node", `could not determine pending permissions for node "${nodeID}"`)
      }
      if (permissions.state === "pending") {
        const items = permissions.items.slice(0, 50)
        const previous = branch.permissions ?? []
        if (items.length !== previous.length || items.some((item, index) => item.requestID !== previous[index]?.requestID)) {
          return { type: "permissions", permissions: items }
        }
        return
      }
    }

    let snapshot: ExecutionSnapshot
    try {
      snapshot = await this.harness.inspect(sessionID)
    } catch (error) {
      // Keep the step observable and accounting intact; an unavailable native
      // session is ambiguous, not a confirmed failure or zero usage.
      if (timedOut) return { type: "timeout" }
      return blocked(
        "ambiguous_node",
        `node "${nodeID}" could not be inspected: ${errorMessage(error)}`,
        undefined,
      )
    }

    if (isStale(snapshot, active)) {
      // A terminal snapshot from before this prompt is stale.
      if (timedOut) return { type: "timeout" }
      return
    }
    if (timedOut && (snapshot.state === "running" || snapshot.state === "starting" || snapshot.state === "unknown")) {
      return { type: "timeout" }
    }
    const background = this.backgroundBlocker(snapshot, active)
    if (background) return { type: "blocked", blocker: background, observation: snapshot }
    if (snapshot.state === "running" || snapshot.state === "starting") {
      if (recovering && Date.now() - recoveredAt >= this.options.recoveryGraceMs) {
        return blocked("ambiguous_node", `node "${nodeID}" did not report a terminal outcome after restart`, snapshot)
      }
      return
    }
    if (snapshot.state === "unknown") {
      if (recovering && Date.now() - recoveredAt < this.options.recoveryGraceMs) return
      return blocked("ambiguous_node", `node "${nodeID}" is idle without a terminal outcome`, snapshot)
    }

    switch (snapshot.state) {
      case "succeeded": {
        const report = await this.store.getReport(run.project.id, run.runID, stepID)
        if (report?.sessionID === sessionID) {
          return { type: "completed", step: {
            ...stepRecord(run, active, snapshot), status: "completed", result: report.result, nativeOutcome: "succeeded",
            completedAt: snapshot.finishedAt ?? this.now(),
          } }
        }
        if (recovering) return blocked("missing_report", `node "${nodeID}" finished after restart without a structured report`, snapshot)
        if (!this.harness.capabilities.results.corrections) {
          return { type: "failed", observation: snapshot, failure: {
            code: "missing_structured_result",
            message: `node "${nodeID}" finished without a structured result and the harness does not support corrections`,
            nodeID, stepID,
          } }
        }
        if (active.resultAttempts < limits.max_result_retries) return { type: "correction", observation: snapshot }
        return { type: "failed", observation: snapshot, failure: {
          code: "missing_structured_result",
          message: `node "${nodeID}" finished without a structured result after ${active.resultAttempts} correction attempt(s)`,
          nodeID, stepID,
        } }
      }
      case "failed":
        return { type: "failed", observation: snapshot, failure: {
          code: "native_failure", message: errorMessage(snapshot.error?.message, "native agent execution failed"),
          nodeID, stepID, nativeErrorType: snapshot.error?.type,
        } }
      case "interrupted":
      case "cancelled":
        return blocked("node_interrupted", `node "${nodeID}" was interrupted; resume with explicit confirmation to retry it`, snapshot)
      default:
        return blocked("ambiguous_node", `node "${nodeID}" is idle without a terminal outcome`, snapshot)
    }
  }

  private async applyObservation(run: RunRecord, branch: Branch, active: ActiveStep, observation: Observation): Promise<void> {
    const timeout = checkRunDeadline(run, this.now())
    if (timeout) {
      await this.fail(run, timeout)
      return
    }
    const projectID = run.project.id
    const updateBranch = (fn: (draft: Branch) => void) => this.update(run, (draft) => {
      fn(draft.execution!.branches.find((item) => item.id === branch.id)!)
      projectCheckpoint(draft, this.now())
    })
    switch (observation.type) {
      case "permissions":
        await updateBranch((draft) => {
          draft.permissions = observation.permissions
          if (observation.permissions.length > 0) draft.blocker = {
            type: "permission", message: `node "${active.nodeID}" is waiting for a native permission decision`,
            since: this.now(), nodeID: active.nodeID, stepID: active.stepID,
          }
          else delete draft.blocker
        })
        return
      case "admitted":
        await this.markAdmitted(run, branch.id, observation.at)
        return
      case "unadmitted":
        this.invocations.unregister(active.sessionID)
        await this.store.putStep(projectID, { ...stepRecord(run, active), status: "abandoned", completedAt: this.now() })
        await updateBranch((draft) => { delete draft.active; delete draft.blocker; delete draft.permissions })
        return
      case "correction": {
        const existing = await this.store.getStep(projectID, run.runID, active.stepID)
        const previous = stepRecord(run, active, observation.observation, false, existing)
        await this.store.putStep(projectID, { ...previous, status: "running" })
        const correcting: ActiveStep = {
          ...active, phase: "prompting", promptMessageID: newMessageID(this.now()), resultAttempts: active.resultAttempts + 1,
        }
        const next = await updateBranch((draft) => { draft.active = correcting })
        const graph = buildGraph(definitionOf(run, branch.workflowID))
        await this.prompt(
          next,
          branch,
          correcting,
          buildReportCorrectionPrompt(
            graph,
            active.nodeID,
            this.completionInstruction(active.nodeID, validOutcomes(graph, active.nodeID)),
          ),
        )
        return
      }
      case "completed":
        await this.complete(run, branch, active, observation)
        return
      case "failed": {
        if (observation.observation !== undefined) {
          const existing = await this.store.getStep(projectID, run.runID, active.stepID)
          const step: StepRecord = {
            ...stepRecord(run, active, observation.observation, true, existing),
            status: "failed",
            error: observation.failure,
            completedAt: this.now(),
          }
          await this.store.putStep(projectID, step)
          this.invocations.unregister(active.sessionID)
        }
        await this.fail(run, observation.failure)
        return
      }
      case "timeout": {
        const inspectCurrent = async () => {
          const snapshot = await this.harness.inspect(active.sessionID).catch(() => undefined)
          return isStale(snapshot, active) ? undefined : snapshot
        }
        let snapshot = await inspectCurrent()
        if (!isStopped(snapshot)) {
          await this.harness.cancel(active.sessionID).catch(() => false)
          snapshot = (await inspectCurrent()) ?? snapshot
        }
        const background = snapshot === undefined ? undefined : this.backgroundBlocker(snapshot, active)
        if (background !== undefined) {
          return this.applyObservation(run, branch, active, { type: "blocked", blocker: background, observation: snapshot })
        }
        if (snapshot?.state === "succeeded") {
          const report = await this.store.getReport(projectID, run.runID, active.stepID)
          if (report?.sessionID === active.sessionID) {
            const existing = await this.store.getStep(projectID, run.runID, active.stepID)
            const step = {
              ...stepRecord(run, active, snapshot, true, existing),
              status: "completed" as const,
              result: report.result,
              nativeOutcome: "succeeded" as const,
              completedAt: snapshot.finishedAt ?? this.now(),
            }
            return this.applyObservation(run, branch, active, { type: "completed", step })
          }
          return this.applyObservation(run, branch, active, {
            type: "blocked",
            blocker: {
              type: "missing_report",
              message: `node "${active.nodeID}" succeeded around its timeout without a structured report`,
              since: this.now(), nodeID: active.nodeID, stepID: active.stepID,
            },
            observation: snapshot,
          })
        }
        if (snapshot?.state === "failed") {
          return this.applyObservation(run, branch, active, { type: "failed", observation: snapshot, failure: {
            code: "native_failure", message: errorMessage(snapshot.error?.message, "native agent execution failed"),
            nodeID: active.nodeID, stepID: active.stepID, nativeErrorType: snapshot.error?.type,
          } })
        }
        const stopped = isStopped(snapshot)
        return this.applyObservation(run, branch, active, { type: "blocked", blocker: {
          type: stopped ? "node_interrupted" : "ambiguous_node",
          message: stopped
            ? `node "${active.nodeID}" exceeded its timeout and was interrupted; resume with explicit confirmation to retry it`
            : `node "${active.nodeID}" exceeded its timeout but native execution could not be confirmed stopped`,
          since: this.now(), nodeID: active.nodeID, stepID: active.stepID,
        }, ...(snapshot === undefined ? {} : { observation: snapshot }) })
      }
      case "blocked": {
        const existing = await this.store.getStep(projectID, run.runID, active.stepID)
        const step: StepRecord = {
          ...stepRecord(run, active, observation.observation, true, existing),
          completedAt: this.now(),
          status: observation.blocker.type === "node_interrupted" ? "interrupted" : "ambiguous",
        }
        await this.store.putStep(projectID, step)
        this.invocations.unregister(active.sessionID)
        const accounting = await this.accountingForSteps(run, [step])
        await this.update(run, (draft) => {
          const current = draft.execution!.branches.find((item) => item.id === branch.id)!
          if (active.phase !== "prompted" && active.resultAttempts === 0) draft.stepCount += 1
          current.active!.phase = "ambiguous"
          current.blocker = observation.blocker
          delete current.permissions
          draft.usage = accounting.usage
          draft.audit = accounting.audit
          recordStep(draft, step)
          projectCheckpoint(draft, this.now())
        })
      }
    }
  }

  private async complete(run: RunRecord, branch: Branch, active: ActiveStep, observation: Extract<Observation, { type: "completed" }>): Promise<void> {
    const existing = await this.store.getStep(run.project.id, run.runID, active.stepID)
    let step = observation.step
    if (existing !== undefined) {
      const turnAccounting = mergeTurnAccounting(existing.turnAccounting ?? [], observation.step.turnAccounting ?? [])
      step = {
        ...observation.step,
        usage: observation.step.turnAccounting !== undefined && turnAccounting.length > 0
          ? usageFromTurnAccounting(turnAccounting)
          : reconcileUsage(existing.usage, observation.step.usage),
        audit: mergeAudit(existing.audit, observation.step.audit),
        ...(turnAccounting.length === 0 ? {} : { turnAccounting }),
      }
    }
    const { result } = step
    const workflow = definitionOf(run, branch.workflowID)
    let target: string
    try {
      target = resolveTransition(buildGraph(workflow), active.nodeID, result.outcome)
    } catch (error) {
      await this.fail(run, { code: "invalid_transition", message: errorMessage(error), nodeID: active.nodeID, stepID: active.stepID })
      return
    }
    await this.store.putStep(run.project.id, step)
    this.invocations.unregister(active.sessionID)
    const accounting = await this.accountingForSteps(run, [step])
    const updated = await this.update(run, (draft) => {
      draft.usage = accounting.usage
      draft.audit = accounting.audit
      this.checkpointCompletedStep(draft, branch.id, step, target, workflow.limits.max_repeat_transitions)
    })
    if (updated.status === "failed") await this.cleanup(updated)
  }

  private checkpointCompletedStep(
    draft: RunRecord,
    branchID: string,
    step: StepRecord & { result: NonNullable<StepRecord["result"]> },
    target: string,
    maxRepeatTransitions: number,
  ): void {
    const current = draft.execution!.branches.find((item) => item.id === branchID)!
    delete current.active
    delete current.blocker
    delete current.permissions
    delete current.joined
    current.nodeID = target
    current.previous = [...current.previous.slice(-2), step.stepID]
    recordStep(draft, step)
    const count = trackTransition(current, step.nodeID, step.result.outcome, target)
    try {
      if (count > maxRepeatTransitions) throw new RepeatedTransitionError(step.nodeID)
      advance(draft, this.now(), false)
    } catch (error) {
      if (!(error instanceof RepeatedTransitionError)) throw error
      draft.status = "failed"
      draft.failure = { code: "no_progress", message: error.message, nodeID: error.nodeID, stepID: step.stepID }
      draft.completedAt = this.now()
      projectCheckpoint(draft, this.now())
    }
  }

  private async fail(run: RunRecord, failure: FailureInfo): Promise<RunRecord> {
    const failed = await this.update(run, (draft) => {
      draft.status = "failed"
      draft.failure = failure
      draft.completedAt = this.now()
    })
    return this.cleanup(failed)
  }

  private async cleanup(run: RunRecord): Promise<RunRecord> {
    const active = activeSteps(run)
    if (active.length === 0 && !run.execution?.branches.length) return run
    const stopped = await Promise.all(active.map(async (step) => {
      const before = await this.harness.inspect(step.sessionID).catch(() => undefined)
      const accepted = await this.harness.cancel(step.sessionID).catch(() => false)
      const after = await this.harness.inspect(step.sessionID).catch(() => undefined)
      this.invocations.unregister(step.sessionID)
      const afterCurrent = after !== undefined && !isStale(after, step) ? after : undefined
      const beforeCurrent = before !== undefined && !isStale(before, step) ? before : undefined
      return {
        accepted,
        observation: afterCurrent ?? beforeCurrent,
        // An accepted cancellation request is not proof of termination, and a
        // terminal snapshot from before a newer prompt does not prove it either.
        confirmed: isStopped(afterCurrent) || (afterCurrent === undefined && isStopped(beforeCurrent)),
      }
    }))
    const allConfirmed = stopped.length === 0 || stopped.every((item) => item.confirmed)
    const settled = await Promise.all(active.map(async (step, index) => {
      const existing = await this.store.getStep(run.project.id, run.runID, step.stepID)
      const observation = stopped[index]?.observation
      const confirmed = stopped[index]?.confirmed === true
      const background = observation === undefined ? undefined : this.backgroundBlocker(observation, step)
      const report = await this.store.getReport(run.project.id, run.runID, step.stepID)
      const completed = observation?.state === "succeeded" && report?.sessionID === step.sessionID
      const failure = run.failure?.stepID === step.stepID ? run.failure : undefined
      const merged = stepRecord(run, step, observation, true, existing)
      let blocker: Blocker | undefined
      let record: StepRecord
      if (completed) {
        // Completion may race cancellation. Persist the canonical report but
        // never advance the cancelled/failed graph.
        record = {
          ...merged,
          status: "completed",
          result: report.result,
          nativeOutcome: "succeeded",
          completedAt: observation.finishedAt ?? this.now(),
        }
      } else if (existing !== undefined && existing.status !== "running") {
        record = mergeAccounting(existing, observation)
        blocker = background ?? (confirmed ? undefined : {
          type: "ambiguous_node",
          message: `node "${step.nodeID}" cancellation was requested but native execution could not be confirmed stopped`,
          since: this.now(),
          nodeID: step.nodeID,
          stepID: step.stepID,
        })
      } else if (background !== undefined) {
        blocker = background
        record = {
          ...merged,
          status: "ambiguous",
          error: {
            code: "background_work_uncontrolled",
            message: background.message,
            nodeID: step.nodeID,
            stepID: step.stepID,
          },
          completedAt: this.now(),
        }
      } else if (!confirmed) {
        blocker = {
          type: "ambiguous_node",
          message: `node "${step.nodeID}" cancellation was requested but native execution could not be confirmed stopped`,
          since: this.now(),
          nodeID: step.nodeID,
          stepID: step.stepID,
        }
        record = {
          ...merged,
          status: "ambiguous",
          error: {
            code: "native_cleanup_unconfirmed",
            message: blocker.message,
            nodeID: step.nodeID,
            stepID: step.stepID,
          },
          completedAt: this.now(),
        }
      } else if (observation?.state === "failed") {
        record = {
          ...merged,
          status: "failed",
          error: {
            code: "native_failure",
            message: errorMessage(observation.error?.message, "native agent execution failed"),
            nodeID: step.nodeID,
            stepID: step.stepID,
            nativeErrorType: observation.error?.type,
          },
          completedAt: this.now(),
        }
      } else {
        record = {
          ...merged,
          status: failure === undefined ? "interrupted" : "failed",
          ...(failure === undefined ? {} : { error: failure }),
          completedAt: this.now(),
        }
      }
      await this.store.putStep(run.project.id, record)
      return { record, confirmed, blocker }
    }))
    const records = settled.map((item) => item.record)
    const cleanupResolved = allConfirmed && settled.every((item) => item.blocker === undefined)
    const accounting = await this.accountingForSteps(run, records)
    return this.update(run, (draft) => {
      draft.usage = accounting.usage
      draft.audit = accounting.audit
      for (const step of records) {
        // A prepared step may have been interrupted before it consumed a budget slot.
        if (draft.steps.length < draft.maxSteps || draft.steps.some((item) => item.stepID === step.stepID)) {
          recordStep(draft, step)
        }
      }
      if (draft.cancel) {
        draft.cancel.interruptAccepted ||= stopped.some((item) => item.accepted)
        draft.cancel.nativeStopConfirmed = allConfirmed
      }
      if (draft.execution) {
        if (cleanupResolved) {
          draft.execution.branches = []
          draft.execution.joins = {}
        } else {
          const blockers = new Map(settled.map((item) => [item.record.stepID, item.blocker]))
          for (const branch of draft.execution.branches) {
            if (!branch.active) continue
            const blocker = blockers.get(branch.active.stepID)
            if (blocker === undefined) {
              delete branch.active
              delete branch.blocker
              delete branch.permissions
            } else {
              branch.active.phase = "ambiguous"
              branch.blocker = blocker
              delete branch.permissions
            }
          }
        }
      }
      draft.activeStep = activeSteps(draft)[0] ?? null
      draft.blocker = blockersOf(draft)[0] ?? null
      draft.pendingPermissions = draft.execution?.branches.flatMap((branch) => branch.permissions ?? []) ?? []
      draft.nextNode = null
    })
  }

  private async permissionsFor(run: RunRecord, step: ActiveStep): Promise<PermissionSummary[]> {
    const persisted = run.execution?.branches.find((branch) => branch.active?.stepID === step.stepID)?.permissions
    const state = await this.harness.pendingPermissions(step.sessionID).catch(() => ({ state: "unknown" as const }))
    if (state.state === "pending") return state.items
    if (state.state === "none") return []
    return run.execution ? persisted ?? [] : run.pendingPermissions
  }

  async livePermissions(run: RunRecord): Promise<PermissionSummary[]> {
    const runner = owners.get(ownershipKey(run))?.runner ?? this
    const permissions = (await Promise.all(activeSteps(run).map((step) => runner.permissionsFor(run, step)))).flat()
    return Array.from(new Map(permissions.map((item) => [item.requestID, item])).values())
  }

  private async control(
    projectID: string, runID: string, expectedRevision: number, requestID: string,
    fn: (runner: WorkflowRunner, run: RunRecord, key: string, owner: OwnedRun) => Promise<RunRecord>,
  ): Promise<RunRecord> {
    const key = ownershipKey(await this.requireRun(projectID, runID))
    return gate.run(key, async () => {
      const current = await this.requireRun(projectID, runID)
      await this.assertHarness(current)
      if (Object.hasOwn(current.recentControlRequests, requestID)) return current
      if (current.revision !== expectedRevision) throw new RevisionConflictError(current.revision)
      const owner = owners.get(key) ?? await this.claim(key, current)
      try {
        return await fn(owner.runner, current, key, owner)
      } finally {
        if (!owner.promise) await owner.runner.release(key, owner)
      }
    })
  }

  async pause(projectID: string, runID: string, expectedRevision: number, requestID: string): Promise<RunRecord> {
    return this.control(projectID, runID, expectedRevision, requestID, async (runner, run, key, owner) => {
      const updated = await runner.update(run, (draft) => {
        draft.recentControlRequests[requestID] = { operation: "pause", at: runner.now(), revision: draft.revision + 1 }
        if (TERMINAL.has(draft.status) || draft.status === "paused") return
        initialize(draft)
        draft.status = "pausing"
        projectCheckpoint(draft, runner.now())
      })
      // Without a live loop (for example, a run restored from disk after the
      // previous process exited), nothing would drain admitted steps or turn
      // pausing into paused. A pause drain is not restart reconciliation, so it
      // must not consume max_recovery_attempts; an interrupted pause stays
      // resumable through any number of retries.
      if (updated.status === "pausing" && !owner.promise) {
        runner.launch(key, owner, updated, activeSteps(updated).length > 0, false)
      }
      return updated
    })
  }

  async resume(projectID: string, runID: string, expectedRevision: number, requestID: string, confirmRetry: boolean): Promise<RunRecord> {
    return this.control(projectID, runID, expectedRevision, requestID, async (runner, run, key, owner) => {
      if (TERMINAL.has(run.status) || run.pause?.reason === "route") {
        throw new NotResumableError(`a ${run.status} run cannot be resumed`)
      }
      const active = activeSteps(run)
      const permissionStates = await Promise.all(active.map((step) =>
        runner.harness.pendingPermissions(step.sessionID).catch(() => ({ state: "unknown" as const }))))
      const permissions = Array.from(new Map(
        permissionStates.flatMap((state) => state.state === "pending" ? state.items : [])
          .map((item) => [item.requestID, item] as const),
      ).values())
      if (permissions.length > 0) throw new PermissionPendingError(permissions)
      const unknownPermissionSteps = new Set(active
        .filter((_step, index) => permissionStates[index]?.state === "unknown")
        .map((step) => step.stepID))
      if (unknownPermissionSteps.size > 0 && !confirmRetry) {
        throw new NotResumableError("cannot confirm whether a permission request is pending; refusing to retry")
      }

      const execution = initialize(run)
      const human = execution.branches.filter((branch) => branch.blocker?.type === "human_input")
      const pendingWork = execution.branches.some((branch) => branch.active || branch.blocker?.type === "permission")
      if (human.length > 0 && !pendingWork && run.status !== "paused") {
        throw new NotResumableError("the run is waiting for a human decision; answer the human step instead")
      }
      const ambiguous = execution.branches.filter((branch) => branch.active &&
        (branch.active.phase === "ambiguous" ||
          (branch.blocker && branch.blocker.type !== "permission") ||
          unknownPermissionSteps.has(branch.active.stepID)))
      if (ambiguous.length > 0 && !confirmRetry) throw new AmbiguousResumeError()
      const outcomes = await Promise.all(ambiguous.map(async (branch) => {
        const active = branch.active!
        const inspectCurrent = async () => {
          const snapshot = await runner.harness.inspect(active.sessionID).catch(() => undefined)
          return isStale(snapshot, active) ? undefined : snapshot
        }
        let snapshot = await inspectCurrent()
        if (!isStopped(snapshot)) {
          await runner.harness.cancel(active.sessionID).catch(() => false)
          snapshot = await inspectCurrent()
        }
        const saved = await runner.store.getStep(projectID, run.runID, active.stepID)
        const report = await runner.store.getReport(projectID, run.runID, active.stepID)
        const background = snapshot === undefined ? undefined : runner.backgroundBlocker(snapshot, active)
        if (background !== undefined) {
          const merged = stepRecord(run, active, snapshot, true, saved)
          const record: StepRecord = saved !== undefined && saved.status !== "running"
            ? mergeAccounting(saved, snapshot)
            : { ...merged, status: "ambiguous", error: {
                code: "background_work_uncontrolled",
                message: background.message,
                nodeID: active.nodeID,
                stepID: active.stepID,
              }, completedAt: runner.now() }
          await runner.store.putStep(projectID, record)
          const accounting = await runner.accountingForSteps(run, [record])
          await runner.update(run, (draft) => {
            const current = draft.execution!.branches.find((item) => item.id === branch.id)!
            if (current.active) current.active.phase = "ambiguous"
            current.blocker = background
            delete current.permissions
            draft.usage = accounting.usage
            draft.audit = accounting.audit
            recordStep(draft, record)
            projectCheckpoint(draft, runner.now())
          })
          throw new NotResumableError(background.message)
        }
        if (!isStopped(snapshot)) {
          throw new NotResumableError(`could not confirm node "${active.nodeID}" stopped`)
        }
        const completed = (saved?.status === "completed" && saved.result !== undefined) ||
          (snapshot?.state === "succeeded" && report?.sessionID === active.sessionID)
        if (completed || snapshot?.state === "succeeded") {
          // Completion may race cancellation. Leave the step active for recovery to
          // reconcile its canonical report; never replace it with a retry.
          return { branch, reconcile: true as const, snapshot }
        }
        return {
          branch,
          reconcile: false as const,
          snapshot,
          record: { ...stepRecord(run, active, snapshot, true, saved), status: "abandoned" as const, completedAt: runner.now() },
        }
      }))
      const records = outcomes.filter((outcome) => !outcome.reconcile).map((outcome) => outcome.record)
      const reconciled = new Set(outcomes.filter((outcome) => outcome.reconcile).map((outcome) => outcome.branch.id))
      for (const record of records) {
        await runner.store.putStep(projectID, record)
        runner.invocations.unregister(record.sessionID)
      }
      const accounting = await runner.accountingForSteps(run, records)
      const updated = await runner.update(run, (draft) => {
        draft.recentControlRequests[requestID] = { operation: "resume", at: runner.now(), revision: draft.revision + 1 }
        const branches = initialize(draft).branches
        for (const branch of branches) {
          if (reconciled.has(branch.id)) {
            if (branch.active) branch.active.phase = "prompted"
            delete branch.blocker
            delete branch.permissions
            continue
          }
          if (ambiguous.some((candidate) => candidate.id === branch.id)) {
            delete branch.active
            delete branch.blocker
            delete branch.permissions
          }
        }
        draft.usage = accounting.usage
        draft.audit = accounting.audit
        for (const record of records) recordStep(draft, record)
        draft.status = "running"
        draft.pause = null
        projectCheckpoint(draft, runner.now())
      })
      if (!owner.promise) runner.launch(key, owner, updated, activeSteps(updated).length > 0)
      return updated
    })
  }

  async respond(
    projectID: string,
    runID: string,
    expectedRevision: number,
    requestID: string,
    decision: HumanDecision,
  ): Promise<RunRecord> {
    return this.control(projectID, runID, expectedRevision, requestID, async (runner, run, key, owner) => {
      if (TERMINAL.has(run.status) || run.status === "paused" || run.status === "pausing") {
        throw new NotResumableError(`a ${run.status} run cannot accept a human decision`)
      }
      if (!run.execution) throw new NotResumableError("the run has no pending nodes")
      const waiting = run.execution.branches.filter((branch) =>
        !branch.active && branch.blocker?.type === "human_input" && branch.blocker.nodeID === branch.nodeID)
      const matches = decision.gateID === undefined
        ? waiting.filter((item) => decision.nodeID === undefined || item.nodeID === decision.nodeID)
        : waiting.filter((item) => {
            if (decision.nodeID !== undefined && item.nodeID !== decision.nodeID) return false
            const node = definitionOf(run, item.workflowID).nodes[item.nodeID]
            return Boolean(node && "human" in node && node.review && reviewGateID(run, item) === decision.gateID)
          })
      const branch = matches.length === 1 ? matches[0] : undefined
      if (!branch) {
        throw new NotResumableError(decision.gateID !== undefined
          ? `no human step matches gate "${decision.gateID}"`
          : matches.length > 1
          ? "multiple human steps are waiting; specify gateID"
          : decision.nodeID !== undefined
          ? `no human step "${decision.nodeID}" is waiting for a decision`
          : waiting.length === 0
            ? "no human step is waiting for a decision"
            : "multiple human steps are waiting; specify gateID")
      }
      const workflow = definitionOf(run, branch.workflowID)
      const node = workflow.nodes[branch.nodeID]
      if (!node || !("human" in node)) throw new NotResumableError(`node "${branch.nodeID}" is not a human step`)
      let target: string
      try {
        target = resolveTransition(buildGraph(workflow), branch.nodeID, decision.outcome)
      } catch (error) {
        throw new InvalidHumanResponseError(errorMessage(error, "invalid human outcome"))
      }
      if (run.stepCount >= run.maxSteps) return runner.fail(run, runner.stepLimit(run, branch.nodeID))

      const stepIndex = run.execution.nextStep
      let attempt = 1
      while (await runner.store.getStep(run.project.id, run.runID, newStepID(stepIndex, attempt))) attempt += 1
      const stepID = newStepID(stepIndex, attempt)
      const at = runner.now()
      const step: StepRecord & { result: NonNullable<StepRecord["result"]> } = {
        schemaVersion: 1,
        runID: run.runID,
        stepID,
        seq: stepIndex,
        nodeID: branch.nodeID,
        ...(branch.calls.length > 0 && { workflowID: branch.workflowID, callPath: branch.calls.map((frame) => frame.nodeID) }),
        agentID: "human",
        sessionID: run.runSessionID ?? "human",
        promptMessageID: `human:${stepID}`,
        attempt,
        status: "completed",
        result: {
          outcome: decision.outcome,
          summary: decision.summary?.trim() || `Human selected "${decision.outcome}"`,
          feedback: decision.feedback ?? "",
          evidence: [],
        },
        audit: { toolCalls: [], mutatingToolCalls: 0 },
        usage: zeroUsage(),
        startedAt: at,
        completedAt: at,
      }
      await runner.store.putStep(run.project.id, step)
      const accounting = await runner.accountingForSteps(run, [step])

      const updated = await runner.update(run, (draft) => {
        draft.recentControlRequests[requestID] = { operation: "respond", at: runner.now(), revision: draft.revision + 1 }
        draft.usage = accounting.usage
        draft.audit = accounting.audit
        draft.stepCount += 1
        draft.execution!.nextStep += 1
        draft.status = "running"
        runner.checkpointCompletedStep(draft, branch.id, step, target, workflow.limits.max_repeat_transitions)
      })
      if (updated.status === "failed") await runner.cleanup(updated)
      else if (!owner.promise) runner.launch(key, owner, updated, activeSteps(updated).length > 0)
      return updated
    })
  }

  async cancel(projectID: string, runID: string, expectedRevision: number, requestID: string): Promise<RunRecord> {
    return this.control(projectID, runID, expectedRevision, requestID, async (runner, run) => {
      const updated = await runner.update(run, (draft) => {
        draft.recentControlRequests[requestID] = { operation: "cancel", at: runner.now(), revision: draft.revision + 1 }
        if (TERMINAL.has(draft.status)) return
        draft.status = "cancelled"
        draft.cancel = { requestedAt: runner.now(), interruptAccepted: false }
        draft.completedAt = runner.now()
      })
      return runner.cleanup(updated)
    })
  }

  async recoverProject(projectID: string, canonical?: string, directory?: string): Promise<void> {
    const runs = (await this.store.listRuns(projectID)).filter((run) =>
      (canonical === undefined || run.project.canonical === canonical) &&
      (directory === undefined || run.project.directory === directory))
    const candidates = runs.filter((run) =>
      run.status !== "paused" && (!TERMINAL.has(run.status) || activeSteps(run).length > 0),
    )
    const owned = (await Promise.all(candidates.map(async (run) => {
      const access = runHarnessAccess(
        await this.store.getRunHarness(run.project.id, run.runID),
        this.harness.capabilities,
      )
      return access.owned ? run : undefined
    }))).filter((run): run is RunRecord => run !== undefined)
    const settled = runs.filter((run) => this.canFinalizeRunScope(run))
    await Promise.allSettled(settled.map((run) => this.reconcileRunScope(run)))
    const outcomes = await Promise.allSettled(owned.map(async (run) => {
      try {
        await this.start(projectID, run.runID, { recovery: true })
      } catch (error) {
        if (!(error instanceof RunOwnershipError)) throw error
        void this.retryRecovery(run)
      }
    }))
    const errors = outcomes.flatMap((outcome) => outcome.status === "rejected" ? [outcome.reason] : [])
    if (errors.length > 0) throw new AggregateError(errors, "could not recover workflow runs")
  }

  private async reconcileRunScope(saved: RunRecord): Promise<void> {
    const key = ownershipKey(saved)
    await gate.run(key, async () => {
      if (owners.has(key)) return
      const run = await this.requireRun(saved.project.id, saved.runID)
      if (!this.canFinalizeRunScope(run)) return
      await this.assertHarness(run)
      const owner = await this.claim(key, run)
      await this.release(key, owner)
    })
  }

  private async retryRecovery(run: RunRecord): Promise<void> {
    const key = ownershipKey(run)
    if (this.deferredRecovery.has(key)) return
    this.deferredRecovery.add(key)
    const { signal } = this.shutdownSignal
    try {
      // A crashed process can leave a live-looking lock until the heartbeat expires.
      while (!signal.aborted) {
        await sleep(1_000, undefined, { signal, ref: false })
        try {
          await this.start(run.project.id, run.runID, { recovery: true })
          return
        } catch (error) {
          if (!(error instanceof RunOwnershipError)) throw error
        }
      }
    } catch (error) {
      if (!signal.aborted) console.error("flowgraph: recovery failed", errorMessage(error))
    } finally {
      this.deferredRecovery.delete(key)
    }
  }

  async shutdown(): Promise<void> {
    this.shutdownSignal.abort()
    const entries = Array.from(owners).filter(([, owner]) => owner.runner === this)
    await Promise.allSettled(entries.map(async ([key, owner]) => {
      await gate.run(key, async () => {
        if (owners.get(key) !== owner) return
        owner.controller.abort()
        const run = await this.store.getRun(owner.projectID, owner.runID)
        if (run) await Promise.allSettled(activeSteps(run).map((step) => this.harness.cancel(step.sessionID)))
      })
      await owner.promise
    }))
  }
}
