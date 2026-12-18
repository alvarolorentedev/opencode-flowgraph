import { hostname } from "node:os"
import { setTimeout as sleep } from "node:timers/promises"
import { KeyedMutex } from "../util/mutex.js"
import { errorMessage, errorType } from "../util/redact.js"
import { TimeoutError, withTimeout } from "../util/timeout.js"
import { newMessageID, newStepID } from "../util/ids.js"
import { buildGraph, humanizeNodeId, resolveTransition, validOutcomes } from "../workflow/graph.js"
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
import type { ActiveStep, Blocker, Branch, FailureInfo, InterruptionDiagnostic, PermissionSummary, RunRecord, RunStatus, SessionAssociation, StepRecord, StepSummary, StopIntent } from "../state/types.js"
import {
  contextHash,
  contextScope,
  runScope,
  sessionAssociationHash,
  sessionAssociationIdentity,
  sessionContinuityKey,
  type SessionAssociationIdentity,
} from "../state/associations.js"
import { RunOwnershipError, SessionAdmissionBusyError, type RunLock, type RunLockManager } from "../state/concurrency.js"
import { runHarnessAccess, type ExecutionSnapshot, type HarnessAdapter, type SessionRef, type SessionReuseState } from "./harness.js"
import type { InvocationRegistry } from "./report-intake.js"
import type { WorkflowMemory } from "./memory.js"
import { activeSteps, advance, blockersOf, definitionOf, executionBudget, executionElapsed, FrontierLimitError, initialize, MAX_WALL_TIME_MS, nodeBudget, projectCheckpoint, RepeatedTransitionError, reservedSnapshotNodeConflict, reviewGateID, trackTransition } from "./checkpoint.js"
import { isTerminalStatus, pendingHumanBlockers } from "./lifecycle.js"

const OBSERVATION_MS = 5_000
const NATIVE_REQUEST_MS = 20_000
export const STOP_RECONCILIATION_MS = 30_000
const RETRY_DELAY_MS = 5_000
const RECOVERY_BACKOFF_CAP_MS = 300_000
const RUN_SCOPE_TITLE_MAX = 100

/** Presentation-only grouping title; never exposes internal run or step IDs. */
export function runScopeTitle(workflowName: string, objective: string): string {
  try {
    const name = humanizeNodeId(String(workflowName ?? ""))
    const line = String(objective ?? "").replace(/\s+/gu, " ").trim()
    if (!name) return line ? clipTitle(line, RUN_SCOPE_TITLE_MAX) : "Workflow"
    if (!line) return clipTitle(name, RUN_SCOPE_TITLE_MAX)
    const separator = " · "
    const budget = Math.max(0, RUN_SCOPE_TITLE_MAX - name.length - separator.length)
    if (budget === 0) return clipTitle(name, RUN_SCOPE_TITLE_MAX)
    return `${name}${separator}${line.length > budget ? `${line.slice(0, Math.max(0, budget - 1))}…` : line}`
  } catch {
    return String(workflowName || "Workflow")
  }
}

function clipTitle(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max - 1)}…` : value
}

/** Deterministic child-session fallback when the harness has no native title generation. */
export function nodeSessionTitle(label: string, stepIndex: number): string {
  const name = String(label ?? "").replace(/\s+/gu, " ").trim() || "Node"
  return clipTitle(`${name} · Step ${stepIndex}`, RUN_SCOPE_TITLE_MAX)
}

function checkRunDeadline(run: RunRecord, now: number): { code: "run_timeout"; message: string } | undefined {
  if (now >= run.startedAt + MAX_WALL_TIME_MS || executionElapsed(run, now) >= executionBudget(run)) {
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
  memory?: WorkflowMemory
  /** Injectable jitter source for deterministic recovery backoff tests. */
  random?: () => number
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
  constructor(message = "the active node is ambiguous; resume requires explicit confirmation") {
    super(message)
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

class RunWake {
  private signaled = false
  private resolve?: () => void

  signal(): void {
    this.signaled = true
    const resolve = this.resolve
    this.resolve = undefined
    resolve?.()
  }

  async wait(ms: number, signals: AbortSignal[]): Promise<void> {
    if (this.signaled) {
      this.signaled = false
      return
    }
    if (signals.some((signal) => signal.aborted)) return
    await new Promise<void>((resolve) => {
      let done = false
      const finish = () => {
        if (done) return
        done = true
        clearTimeout(timer)
        for (const signal of signals) signal.removeEventListener("abort", onAbort)
        if (this.resolve === wake) this.resolve = undefined
        resolve()
      }
      const onAbort = () => finish()
      const wake = () => {
        this.signaled = false
        finish()
      }
      for (const signal of signals) signal.addEventListener("abort", onAbort, { once: true })
      const timer = setTimeout(() => {
        this.signaled = false
        finish()
      }, ms)
      timer.unref?.()
      this.resolve = wake
      if (signals.some((signal) => signal.aborted)) finish()
    })
  }
}

type OwnedRun = {
  projectID: string
  runID: string
  runner: WorkflowRunner
  lock: RunLock
  controller: AbortController
  wake: RunWake
  promise?: Promise<void>
}

type NativeObservation = Pick<ExecutionSnapshot, "usage" | "audit" | "turnAccounting">

type RecoveryFacts = {
  cause: InterruptionDiagnostic["cause"]
  confidence: InterruptionDiagnostic["confidence"]
  source: InterruptionDiagnostic["source"]
  message?: string
  nativeErrorType?: string
  retryAfterMs?: number
  permissions: InterruptionDiagnostic["permissions"]
  cleanup: InterruptionDiagnostic["cleanup"]
  replay: InterruptionDiagnostic["replay"]
  automatic: boolean
  nextAction: string
  delay?: number
}

type Observation =
  | { type: "permissions"; permissions: PermissionSummary[] }
  | { type: "create" }
  | { type: "reuse" }
  | { type: "admitted"; at: number }
  | { type: "unadmitted" }
  | { type: "observable" }
  | { type: "correction"; observation: NativeObservation }
  | { type: "completed"; step: StepRecord & { result: NonNullable<StepRecord["result"]> } }
  | { type: "failed"; failure: FailureInfo; observation?: NativeObservation; retryAfterMs?: number }
  | { type: "timeout" }
  | { type: "recovery"; blocker: Blocker; observation?: NativeObservation; recovery: RecoveryFacts }
  | { type: "blocked"; blocker: Blocker; observation?: NativeObservation }

function replaySafety(snapshot: ExecutionSnapshot | undefined): InterruptionDiagnostic["replay"] {
  const audit = snapshot?.audit
  if (audit === undefined) return "unknown"
  if (audit.mutatingToolCalls > 0 || audit.toolCalls.some((tool) => tool.mutating)) return "unsafe"
  return "safe"
}

function cleanupState(snapshot: ExecutionSnapshot | undefined, replay: InterruptionDiagnostic["replay"]): InterruptionDiagnostic["cleanup"] {
  const work = snapshot?.backgroundWork
  if (work?.state === "pending") return work.cleanupConfirmed ? "confirmed" : "unconfirmed"
  if (work?.state === "unknown") return "unknown"
  if (work?.state === "none") return "confirmed"
  // With a complete audit and no mutating calls, no background work could have
  // been started through a tool. Without that evidence cleanup is unknown.
  return replay === "safe" ? "confirmed" : "unknown"
}

const gate = new KeyedMutex()
const sessionAdmission = new KeyedMutex()
const owners = new Map<string, OwnedRun>()

function ownershipKey(run: RunRecord): string {
  return JSON.stringify([run.project.id, run.project.canonical, run.runID])
}

function reservesStep(run: RunRecord, active: ActiveStep): boolean {
  return active.resultAttempts === 0 && active.promptedAt === undefined && active.phase !== "prompted" &&
    !(active.phase === "ambiguous" && run.steps.some((step) => step.stepID === active.stepID))
}

function canAdmitStep(run: RunRecord): boolean {
  const active = activeSteps(run)
  return active.length === 0 || run.stepCount + active.filter((step) => reservesStep(run, step)).length < run.maxSteps
}

function stepSummary(step: StepRecord): StepSummary {
  const { stepID, seq, nodeID, workflowID, callPath, status, sessionID, startedAt, completedAt, result, interruption } = step
  return { stepID, seq, nodeID, workflowID, callPath, status, sessionID, startedAt, completedAt,
    ...(result && { outcome: result.outcome }), ...(interruption && { interruption }) }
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

function mergedAccounting(
  existing: StepRecord | undefined,
  observation: NativeObservation | undefined,
): Pick<StepRecord, "usage" | "audit" | "turnAccounting"> {
  const turnAccounting = mergeTurnAccounting(existing?.turnAccounting ?? [], observation?.turnAccounting ?? [])
  const hasObservedTurns = observation?.turnAccounting !== undefined && turnAccounting.length > 0
  const observedUsage = hasObservedTurns ? usageFromTurnAccounting(turnAccounting) : observation?.usage
  const usage = observedUsage === undefined
    ? existing?.usage ?? incompleteUsage()
    : hasObservedTurns || existing?.usage === undefined
      ? observedUsage
      : reconcileUsage(existing.usage, observedUsage)
  return {
    usage,
    audit: observation?.audit === undefined
      ? existing?.audit ?? emptyAudit()
      : mergeAudit(existing?.audit ?? emptyAudit(), observation.audit),
    ...(turnAccounting.length === 0 ? {} : { turnAccounting }),
  }
}

function stepRecord(
  run: RunRecord,
  active: ActiveStep,
  observation?: NativeObservation,
  existing?: StepRecord,
): StepRecord {
  const { stepID, stepIndex, nodeID, workflowID, callPath, agentID, sessionID, promptMessageID, attempt, startedAt } = active
  return {
    schemaVersion: 1, runID: run.runID, stepID, seq: stepIndex, nodeID, workflowID, callPath,
    agentID, sessionID, promptMessageID, attempt, startedAt, status: "running",
    ...mergedAccounting(existing, observation),
  }
}

function isStopped(snapshot: ExecutionSnapshot | undefined): boolean {
  return snapshot !== undefined &&
    snapshot.state !== "running" &&
    snapshot.state !== "starting" &&
    snapshot.state !== "unknown"
}

function isStale(snapshot: ExecutionSnapshot | undefined, active: ActiveStep): boolean {
  return snapshot !== undefined && (snapshot.sessionRef !== active.sessionID ||
    (snapshot.submission !== undefined && snapshot.submission !== active.promptMessageID) ||
    (snapshot.finishedAt !== undefined && snapshot.finishedAt < (active.submittingAt ?? active.promptedAt ?? active.startedAt)))
}

function isTemporary(error: unknown): boolean {
  if (error instanceof TimeoutError) return true
  if (error === null || typeof error !== "object") return false
  const { code, status, statusCode } = error as { code?: string; status?: number; statusCode?: number }
  return ["ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EAI_AGAIN"].includes(code ?? "") ||
    [408, 429, 500, 502, 503, 504].includes(status ?? statusCode ?? 0)
}

function mergeAccounting(existing: StepRecord, observation: NativeObservation | undefined): StepRecord {
  if (observation === undefined) return existing
  return { ...existing, ...mergedAccounting(existing, observation) }
}

function retryBudgetAvailable(run: RunRecord): boolean {
  return run.recovery.attempts < run.workflowSnapshot.limits.max_recovery_attempts
}

function completedStepRecord(
  run: RunRecord,
  active: ActiveStep,
  snapshot: ExecutionSnapshot,
  result: NonNullable<StepRecord["result"]>,
  now: number,
  existing?: StepRecord,
): StepRecord & { result: NonNullable<StepRecord["result"]> } {
  return {
    ...stepRecord(run, active, snapshot, existing),
    status: "completed",
    result,
    nativeOutcome: "succeeded",
    completedAt: snapshot.finishedAt ?? now,
  }
}


export class WorkflowRunner {
  private readonly store: WorkflowStore
  private readonly harness: HarnessAdapter
  private readonly invocations: InvocationRegistry
  private readonly memory: WorkflowMemory | undefined
  private readonly now: () => number
  private readonly random: () => number
  private readonly options: RunnerOptions
  private readonly shutdownSignal = new AbortController()
  private readonly deferredRecovery = new Set<string>()
  private readonly pauseDeadlines = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly nativeRequests = new Map<string, Promise<unknown>>()
  private changeSubscriptionAttempted = false
  private unsubscribeChanges?: () => void

  constructor(private readonly deps: RunnerDeps) {
    this.store = deps.store
    this.harness = deps.harness
    this.invocations = deps.invocations
    this.memory = deps.memory
    this.now = deps.now ?? Date.now
    this.random = deps.random ?? Math.random
    this.options = {
      pollIntervalMs: deps.options?.pollIntervalMs ?? 1_000,
      recoveryGraceMs: deps.options?.recoveryGraceMs ?? 5_000,
    }
  }

  private native<T>(operation: string, identity: string, fn: () => Promise<T>, mutation = false): Promise<T> {
    const key = JSON.stringify([operation, identity])
    let request = this.nativeRequests.get(key) as Promise<T> | undefined
    if (!request) {
      request = Promise.resolve().then(fn).finally(() => { this.nativeRequests.delete(key) })
      this.nativeRequests.set(key, request)
    }
    return withTimeout(request, mutation ? NATIVE_REQUEST_MS : OBSERVATION_MS, `native ${operation} timed out`)
  }

  private subscribeChanges(): void {
    if (this.changeSubscriptionAttempted) return
    this.changeSubscriptionAttempted = true
    const observe = this.harness.observeSessionChanges
    if (typeof observe !== "function") return
    try {
      const unsubscribe = observe.call(this.harness, () => {
        for (const owner of owners.values()) {
          if (owner.runner === this) owner.wake.signal()
        }
      })
      if (typeof unsubscribe === "function") this.unsubscribeChanges = unsubscribe
    } catch {
      // Adapter subscriptions are hints only; polling remains the fallback.
    }
  }

  private async inspect(active: ActiveStep): Promise<ExecutionSnapshot | undefined> {
    const snapshot = await this.native("inspect", active.sessionID, () => this.harness.inspect(active.sessionID)).catch(() => undefined)
    return isStale(snapshot, active) || (isStopped(snapshot) && this.submissionOutstanding(active)) ? undefined : snapshot
  }

  private submissionOutstanding(active: ActiveStep): boolean {
    return this.nativeRequests.has(JSON.stringify(["submit", active.promptMessageID]))
  }

  private permissions(session: string) {
    return this.native("permissions", session, () => this.harness.pendingPermissions(session)).catch(() => ({ state: "unknown" as const }))
  }

  private interrupt(session: string) {
    return this.native("interrupt", session, () => this.harness.cancel(session), true)
  }

  private async requireRun(projectID: string, runID: string): Promise<RunRecord> {
    const run = await this.store.getRun(projectID, runID)
    if (!run) throw new RunNotFoundError(runID)
    return run
  }

  private async canonicalReport(run: RunRecord, stepID: string, sessionID: string) {
    const report = await this.store.getReport(run.project.id, run.runID, stepID)
    return report?.sessionID === sessionID ? report : undefined
  }

  private stopConfirmed(active: ActiveStep, snapshot: ExecutionSnapshot | undefined): boolean {
    return !this.submissionOutstanding(active) && isStopped(snapshot)
  }

  private async accountingForSteps(run: RunRecord, steps: StepRecord[]): Promise<{ usage: RunRecord["usage"]; audit: RunRecord["audit"] }> {
    if (steps.length === 0) return { usage: run.usage, audit: run.audit }
    // One canonical rebuild from persisted step records keeps corrected and
    // repeated settlements idempotent instead of merging deltas onto aggregates.
    const replacements = new Map(steps.map((step) => [step.stepID, step]))
    const ids = [...new Set([...run.steps.map((step) => step.stepID), ...steps.map((step) => step.stepID)])]
    const records = await Promise.all(ids.map(async (stepID) => replacements.get(stepID) ??
      this.store.getStep(run.project.id, run.runID, stepID)))
    if (records.some((record) => record === undefined)) {
      // Legacy or partially persisted history cannot be rebuilt safely. Keep the
      // observed aggregate, merge only newly settled steps not yet recorded in
      // run.steps to stay idempotent, and never claim the aggregate is complete.
      const recorded = new Set(run.steps.map((step) => step.stepID))
      let usage = run.usage
      let audit = run.audit
      for (const step of replacements.values()) {
        if (recorded.has(step.stepID)) continue
        usage = mergeUsage(usage, step.usage)
        audit = mergeAudit(audit, scopeAudit(step.audit, step.stepID))
      }
      return { usage: { ...usage, complete: false }, audit }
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
    const owner = { runner: this, projectID: run.project.id, runID: run.runID, lock, controller: new AbortController(), wake: new RunWake() }
    owners.set(key, owner)
    return owner
  }

  private async release(key: string, owner: OwnedRun): Promise<void> {
    if (owners.get(key) !== owner) return
    try {
      const run = await this.store.getRun(owner.projectID, owner.runID)
      if (run) {
        this.watchPausedDeadline(run)
        await this.finalizeRunScope(run)
      }
    } finally {
      try { await owner.lock.release() }
      finally { owners.delete(key) }
    }
  }

  private canFinalizeRunScope(run: RunRecord): boolean {
    if (!run.runSessionID || activeSteps(run).length > 0) return false
    const blockers = blockersOf(run)
    return isTerminalStatus(run.status) || run.status === "paused" ||
      (run.status === "blocked" && blockers.length > 0 &&
        blockers.every((blocker) => blocker.type === "human_input" || blocker.type === "recovery") &&
        !run.execution!.branches.some((branch) => branch.retryAt !== undefined))
  }

  /**
   * A run scope is only a grouping session. OpenCode reports each child node's
   * completion back into it, which can start (or retry) an unrelated turn. Stop
   * that turn when the workflow no longer has active execution so the session
   * does not remain running after completion, failure, cancellation or pause.
   */
  private async finalizeRunScope(run: RunRecord): Promise<void> {
    if (run.runSessionID && this.canFinalizeRunScope(run)) {
      const session = run.runSessionID
      const snapshot = await this.native("inspect", session, () => this.harness.inspect(session))
      if (snapshot.sessionRef !== session) throw new Error("could not verify the grouping session identity")
      if (!isStopped(snapshot)) await this.interrupt(session)
    }
  }

  async start(projectID: string, runID: string, options: { recovery?: boolean } = {}): Promise<void> {
    const initial = await this.requireRun(projectID, runID)
    const key = ownershipKey(initial)
    await gate.run(key, async () => {
      if (owners.has(key)) return
      const run = await this.requireRun(projectID, runID)
      await this.assertHarness(run)
      const conflict = reservedSnapshotNodeConflict(run)
      if (!isTerminalStatus(run.status) && conflict !== undefined) {
        await this.fail(run, {
          code: "invalid_workflow_snapshot",
          message: `workflow snapshot uses reserved node id "${conflict}"; rename the node and start a new run`,
        })
        return
      }
      if ((run.status === "paused" && !checkRunDeadline(run, this.now())) ||
          (isTerminalStatus(run.status) && activeSteps(run).length === 0)) return
      const owner = await this.claim(key, run)
      this.launch(key, owner, run, options.recovery === true)
    })
  }

  private launch(key: string, owner: OwnedRun, run: RunRecord, recovery: boolean): void {
    owner.promise = this.runLoop(key, owner, run, recovery).catch(async (error: unknown) => {
      if (owner.controller.signal.aborted) return
      await gate.run(key, async () => {
        const current = await this.requireRun(run.project.id, run.runID)
        if (isTerminalStatus(current.status)) return
        const failure: FailureInfo = error instanceof FrontierLimitError
          ? this.stepLimit(current)
          : error instanceof RepeatedTransitionError
            ? { code: "no_progress", message: error.message, nodeID: error.nodeID }
            : { code: "internal_error", message: errorMessage(error) }
        await this.fail(current, failure)
      }).catch((failure) => console.error("flowgraph: could not record runner failure", errorMessage(failure)))
    }).finally(() => gate.run(key, () => this.release(key, owner)))
      .catch((error) => console.error("flowgraph: run finalization failed", errorMessage(error)))
  }

  private async isReuseWait(run: RunRecord, step: ActiveStep): Promise<boolean> {
    if (step.phase !== "prepared") return false
    const wait = await this.store.getReuseWait(run.project.id, run.runID, step.stepID)
    return wait !== undefined && wait.sessionID === step.sessionID && wait.promptMessageID === step.promptMessageID
  }

  private async registerActive(run: RunRecord): Promise<void> {
    for (const branch of initialize(run).branches) {
      if (!branch.active || branch.active.phase === "creating") continue
      if (await this.isReuseWait(run, branch.active)) continue
      this.register(run, branch, branch.active)
    }
  }

  private async runLoop(key: string, owner: OwnedRun, initial: RunRecord, recovery: boolean): Promise<void> {
    const { id: projectID } = initial.project
    const { runID } = initial
    const { signal } = owner.controller
    const recoveredAt = Date.now()
    const recovering = new Set(recovery ? activeSteps(initial).map((step) => step.stepID) : [])
    this.subscribeChanges()

    await gate.run(key, async () => {
      if (signal.aborted) return
      let run = await this.requireRun(projectID, runID)
      if (isTerminalStatus(run.status)) {
        await this.registerActive(run)
        return
      }
      if (run.status === "paused" && !checkRunDeadline(run, this.now())) return
      const instanceID = this.deps.instanceID
      if (recovering.size > 0 || (instanceID && run.owner.instanceID !== instanceID)) {
        run = await this.update(run, (draft) => {
          if (instanceID) draft.owner = { instanceID, hostname: hostname(), pid: process.pid }
          projectCheckpoint(draft, this.now())
        })
        await this.registerActive(run)
      }
    })

    let firstCleanup = true
    let finalizationAttempted = false
    while (!signal.aborted) {
      const run = await gate.run(key, async () => {
        let run = await this.requireRun(projectID, runID)
        if (signal.aborted) return run
        if (isTerminalStatus(run.status)) {
          const unresolved = activeSteps(run)
          if (unresolved.length > 0 && (!unresolved.every((step) => step.stopRequestedAt !== undefined &&
              this.now() - step.stopRequestedAt >= STOP_RECONCILIATION_MS) || firstCleanup)) {
            run = await this.cleanup(run)
            firstCleanup = false
          }
          return run
        }
        const dueRetry = run.execution!.branches.find((branch) => branch.retryAt !== undefined && this.now() >= branch.retryAt)
        if (dueRetry && run.status !== "pausing" && this.now() < run.startedAt + MAX_WALL_TIME_MS) {
          run = await this.releaseRetry(run, dueRetry)
        }
        const timeout = checkRunDeadline(run, this.now())
        const stopping = activeSteps(run).some((step) => step.stopRequestedAt !== undefined &&
          this.now() - step.stopRequestedAt < STOP_RECONCILIATION_MS) ||
          run.execution!.branches.some((branch) => branch.retryAt !== undefined && !branch.active)
        const waitingForRetry = run.waitingSince !== undefined && run.recoveryExtensionMs === undefined &&
          blockersOf(run).some((blocker) => blocker.type === "node_interrupted" || blocker.type === "recovery")
        if (timeout && ((!stopping && !waitingForRetry) || this.now() >= run.startedAt + MAX_WALL_TIME_MS)) return this.fail(run, timeout)
        if (run.status === "paused") return run

        if (!timeout && run.status === "running" && !run.runSessionID && this.harness.capabilities.sessions.runScope) {
          run = await this.ensureRunScope(run)
          if (!run.runSessionID && this.harness.createRunScope) return run
        }

        if (run.status !== "pausing") {
          const ready = run.execution!.branches.filter((branch) => !branch.active && branch.blocker?.type !== "recovery")
          if (ready.some((branch) => {
            const node = definitionOf(run, branch.workflowID).nodes[branch.nodeID]
            if (!node) return true
            if ("agent" in node) return false
            if ("human" in node) return branch.blocker?.type !== "human_input"
            return true
          })) {
            run = await this.update(run, (draft) => advance(draft, this.now(), true))
          }
          const branch = run.execution!.branches.find((item) => !item.active && !item.blocker)
          if (branch && run.status === "running" && canAdmitStep(run) && !checkRunDeadline(run, this.now())) {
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
        if (run.status === "blocked" && this.canFinalizeRunScope(run)) {
          if (!finalizationAttempted) {
            finalizationAttempted = true
            await this.finalizeRunScope(run).catch((error) =>
              console.error("flowgraph: review scope finalization failed", errorMessage(error)))
            run = await this.requireRun(projectID, runID)
          }
        } else {
          finalizationAttempted = false
        }
        return run
      })
      if (signal.aborted || run.status === "paused") return
      if (isTerminalStatus(run.status)) {
        if (activeSteps(run).every((step) => step.stopRequestedAt !== undefined &&
            this.now() - step.stopRequestedAt >= STOP_RECONCILIATION_MS)) return
        await owner.wake.wait(this.options.pollIntervalMs, [signal, this.shutdownSignal.signal])
        continue
      }
      if (run.status === "running" && canAdmitStep(run) && (!this.harness.createRunScope || run.runSessionID) &&
          !checkRunDeadline(run, this.now()) && run.execution!.branches.some((branch) => {
        if (branch.active || branch.blocker) return false
        const node = definitionOf(run, branch.workflowID).nodes[branch.nodeID]
        return node !== undefined && "agent" in node
      })) continue

      const observations: Array<{ branchID: string; active: ActiveStep; observation: Observation }> = []
      await Promise.all(run.execution!.branches.map(async (branch) => {
        const active = branch.active
        const isRecovering = recovering.has(active?.stepID ?? "")
        if (!active) return
        const observation = await this.observe(run, branch, active, isRecovering, recoveredAt)
        if (!observation || signal.aborted) return
        observations.push({ branchID: branch.id, active, observation })
      }))
      let confirmedCompletion = false
      if (observations.length > 0) {
        // Observations are gathered in parallel but applied in one serialized
        // checkpoint pass, so one branch cannot overwrite a sibling's update.
        await gate.run(key, async () => {
          for (const item of observations) {
            if (signal.aborted) break
            const current = await this.requireRun(projectID, runID)
            if (isTerminalStatus(current.status) || current.status === "paused") break
            const latest = current.execution!.branches.find((branch) => branch.id === item.branchID)
            if (latest?.active?.stepID !== item.active.stepID ||
                latest.active.promptMessageID !== item.active.promptMessageID) continue
            if (await this.applyObservation(current, latest, item.active, item.observation)) confirmedCompletion = true
          }
        })
      }
      if (confirmedCompletion) continue
      await owner.wake.wait(this.options.pollIntervalMs, [signal, this.shutdownSignal.signal])
    }
  }

  private stepLimit(run: RunRecord, nodeID?: string): FailureInfo {
    return {
      code: "max_steps_exhausted",
      message: `workflow reached max_steps (${run.maxSteps})${nodeID ? ` before executing node "${nodeID}"` : ""}`,
      nodeID,
    }
  }

  private async ensureRunScope(run: RunRecord): Promise<RunRecord> {
    const create = this.harness.createRunScope
    if (!create) return run
    const previous = run.pendingRunSessionID
    const ref = previous ?? this.harness.reserveSessionRef?.()
    const metadata = { plugin: "flowgraph", kind: "workflow-run", runID: run.runID, workflowID: run.workflowID }
    if (previous !== undefined) {
      const state = await this.native("recover session", previous, () =>
        this.harness.recoverSession?.({ ref: previous, metadata }) ?? Promise.resolve("unknown")).catch(() => "unknown")
      if (state === "created") return this.update(run, (draft) => {
        draft.runSessionID = previous
        delete draft.pendingRunSessionID
      })
      if (state !== "missing") return run
    } else if (ref !== undefined) {
      run = await this.update(run, (draft) => { draft.pendingRunSessionID = ref })
    }
    try {
      const session = await this.native("create scope", run.runID, () => create.call(this.harness, {
        title: runScopeTitle(run.workflowSnapshot.name || run.workflowID, run.objective),
        metadata, ...(ref === undefined ? {} : { ref }),
      }), true)
      if (ref !== undefined && session.ref !== ref) throw new Error("harness changed the reserved grouping session identity")
      return this.update(run, (draft) => { draft.runSessionID = session.ref; delete draft.pendingRunSessionID })
    } catch (error) {
      if (ref && isTemporary(error)) return run
      throw error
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

    let agent
    try {
      agent = await this.native("resolve agent", node.agent, () => this.harness.resolveAgent(node.agent))
    } catch (error) {
      if (!isTemporary(error)) throw error
      return this.queueRetry(run, branch, `Could not resolve agent "${node.agent}": ${errorMessage(error)}`)
    }
    const selectable = agent?.selectable ?? (agent !== undefined && !agent.hidden && agent.mode !== "subagent")
    if (!agent || !selectable) {
      const message = agent?.reason?.message ?? `agent "${node.agent}" is unavailable or not selectable`
      return this.fail(run, { code: "agent_unavailable", message, nodeID })
    }

    const stepIndex = run.execution!.nextStep
    let attempt = 1
    while (await this.store.getStep(run.project.id, run.runID, newStepID(stepIndex, attempt))) attempt += 1
    const stepID = newStepID(stepIndex, attempt)
    const ref = this.harness.reserveSessionRef?.()
    const active: ActiveStep = {
      stepID, stepIndex, attempt, nodeID, agentID: node.agent, sessionID: ref ?? "",
      promptMessageID: newMessageID(this.now()),
      phase: ref === undefined ? "session_created" : "creating", startedAt: this.now(), resultAttempts: 0,
      ...(branch.calls.length > 0 && { workflowID: branch.workflowID, callPath: branch.calls.map((frame) => frame.nodeID) }),
    }
    if (ref !== undefined) run = await this.reserveStep(run, branch, active)
    return this.createNodeSession(run, branch, active, false)
  }

  private reserveStep(run: RunRecord, branch: Branch, active: ActiveStep): Promise<RunRecord> {
    return this.update(run, (draft) => {
      draft.execution!.nextStep += 1
      draft.execution!.branches.find((item) => item.id === branch.id)!.active = active
      projectCheckpoint(draft, this.now())
    })
  }

  private async associationContext(run: RunRecord, branch: Branch, active: ActiveStep) {
    const localScope = runScope(run.runID)
    let scope = localScope
    const contextID = (await this.store.getRunContext(run.project.id, run.runID))?.contextID
    if (contextID !== undefined) {
      const hash = contextHash(contextID)
      if (!(await this.store.isContextRetired(run.project.id, hash))) scope = contextScope(contextID)
    }
    const identity: SessionAssociationIdentity = {
      scope,
      project: run.project,
      harnessID: this.harness.capabilities.id,
      workflowID: branch.workflowID,
      callPath: branch.calls.map((frame) => frame.nodeID),
      nodeID: active.nodeID,
      agentID: active.agentID,
    }
    return {
      identity,
      continuityKey: sessionContinuityKey(identity),
      lockKey: `${run.project.id}:${sessionAssociationHash(identity)}`,
      // A run-local association is only reachable by the single owner of that
      // run, so the per-run ownership lock already excludes other processes.
      shared: scope !== localScope,
    }
  }

  private nodeMetadata(run: RunRecord, branch: Branch, active: ActiveStep, continuityKey: string): Record<string, string> {
    return {
      runID: run.runID,
      workflowID: branch.workflowID,
      nodeID: active.nodeID,
      stepID: active.stepID,
      plugin: "flowgraph",
      kind: "workflow-node",
      continuityKey,
    }
  }

  private async associationEligibility(run: RunRecord, association: SessionAssociation): Promise<"eligible" | "active" | "unknown" | "unusable"> {
    const step = await this.store.getStep(run.project.id, association.lastRunID, association.lastStepID)
    if (!step) return "unknown"
    if (step.sessionID !== association.sessionRef) return "unusable"
    if (step.status === "completed") return "eligible"
    if (step.status === "running" || step.status === "ambiguous") return "active"
    return "unusable"
  }

  private async activateStep(run: RunRecord, branch: Branch, active: ActiveStep): Promise<RunRecord> {
    const updated = await this.update(run, (draft) => {
      const current = draft.execution!.branches.find((item) => item.id === branch.id)!
      if (current.active?.stepID !== active.stepID) draft.execution!.nextStep += 1
      current.active = active
      delete current.blocker
      delete current.permissions
      projectCheckpoint(draft, this.now())
    })
    await this.store.removeReuseWait(updated.project.id, updated.runID, active.stepID)
    return updated
  }

  private async blockReuse(run: RunRecord, branch: Branch, active: ActiveStep, reason: "active" | "unknown"): Promise<RunRecord> {
    const waiting: ActiveStep = { ...active, phase: "prepared" }
    const message = reason === "active"
      ? `node "${waiting.nodeID}" has an associated native session with an active or pending turn; refusing to start a duplicate`
      : `cannot prove the associated native session for node "${waiting.nodeID}" is quiescent; refusing to start a duplicate`
    const existing = run.execution?.branches.find((item) => item.id === branch.id)
    const marker = await this.store.getReuseWait(run.project.id, run.runID, waiting.stepID)
    if (existing?.active?.stepID === waiting.stepID && existing.active.phase === "prepared" &&
        existing.active.sessionID === waiting.sessionID && existing.active.promptMessageID === waiting.promptMessageID &&
        existing.blocker?.type === "ambiguous_node" && existing.blocker.message === message &&
        marker?.sessionID === waiting.sessionID && marker.promptMessageID === waiting.promptMessageID) return run
    await this.store.putReuseWait(run.project.id, run.runID, {
      schemaVersion: 1, stepID: waiting.stepID, sessionID: waiting.sessionID, promptMessageID: waiting.promptMessageID, at: this.now(),
    })
    return this.update(run, (draft) => {
      const current = draft.execution!.branches.find((item) => item.id === branch.id)!
      if (current.active?.stepID !== waiting.stepID) draft.execution!.nextStep += 1
      current.active = waiting
      current.blocker = {
        type: "ambiguous_node",
        message,
        since: this.now(),
        nodeID: waiting.nodeID,
        stepID: waiting.stepID,
      }
      delete current.permissions
      projectCheckpoint(draft, this.now())
    })
  }

  private async writeAssociationClaim(
    run: RunRecord,
    identity: SessionAssociationIdentity,
    active: ActiveStep,
    sessionID: string,
    continuityKey: string,
    existing?: SessionAssociation,
  ): Promise<void> {
    await this.store.putSessionAssociation({
      schemaVersion: 1,
      scope: identity.scope,
      project: identity.project,
      harnessID: identity.harnessID,
      workflowID: identity.workflowID,
      callPath: identity.callPath,
      nodeID: identity.nodeID,
      agentID: identity.agentID,
      sessionRef: sessionID,
      continuityKey,
      lastRunID: run.runID,
      lastStepID: active.stepID,
      lastPromptMessageID: active.promptMessageID,
      createdAt: existing?.createdAt ?? this.now(),
      updatedAt: this.now(),
    })
  }

  private async syncAssociation(run: RunRecord, branch: Branch, active: ActiveStep): Promise<void> {
    if (this.harness.capabilities.sessions.reuse !== true) return
    const context = await this.associationContext(run, branch, active)
    await sessionAdmission.run(context.lockKey, async () => {
      const existing = await this.store.getSessionAssociation(context.identity)
      await this.writeAssociationClaim(run, context.identity, active, active.sessionID, context.continuityKey, existing)
    })
  }

  /**
   * Host-local lock for one association, so two processes cannot both resume the
   * same native session. The in-process mutex alone only serializes one process.
   */
  private async admissionLease(run: RunRecord, lockKey: string): Promise<RunLock | undefined> {
    try {
      return await this.deps.locks.acquireSession(run.project.id, lockKey)
    } catch (error) {
      if (error instanceof SessionAdmissionBusyError) return undefined
      throw error
    }
  }

  /**
   * Resolves whether this identity's association may be reused. Never creates a
   * session: a blocked wait leaves a sidecar-marked prepared step for the next
   * observation, and "none" means a fresh session is allowed.
   */
  private async resolveAssociation(
    run: RunRecord,
    branch: Branch,
    active: ActiveStep,
    context: { identity: SessionAssociationIdentity; continuityKey: string },
    metadata: Record<string, string>,
    parent: SessionRef | undefined,
  ): Promise<
    | { type: "none" }
    | { type: "blocked"; run: RunRecord }
    | { type: "resumed"; run: RunRecord; active: ActiveStep }
  > {
    const association = await this.store.getSessionAssociation(context.identity)
    if (!association || (association.lastRunID === run.runID && association.lastStepID === active.stepID)) {
      return { type: "none" }
    }
    const eligibility = await this.associationEligibility(run, association)
    if (eligibility === "active" || eligibility === "unknown") {
      const blocked: ActiveStep = { ...active, sessionID: association.sessionRef }
      return { type: "blocked", run: await this.blockReuse(run, branch, blocked, eligibility) }
    }
    if (eligibility !== "eligible") return { type: "none" }
    const state: SessionReuseState = await this.native("resume session", association.sessionRef, () =>
      this.harness.resumeSession!({
        ref: association.sessionRef,
        agentRef: active.agentID,
        metadata,
        ...(parent === undefined ? {} : { parent }),
      }),
    ).catch(() => "unknown" as const)
    if (state === "reusable") {
      const reused: ActiveStep = { ...active, sessionID: association.sessionRef, phase: "ready", startedAt: this.now() }
      const updated = await this.activateStep(run, branch, reused)
      await this.writeAssociationClaim(
        updated, context.identity, reused, reused.sessionID, context.continuityKey, association,
      )
      await this.store.putStep(updated.project.id, stepRecord(updated, reused))
      return { type: "resumed", run: updated, active: reused }
    }
    if (state === "active" || state === "unknown") {
      const blocked: ActiveStep = { ...active, sessionID: association.sessionRef }
      return { type: "blocked", run: await this.blockReuse(run, branch, blocked, state) }
    }
    // missing / incompatible: a fresh session with handover context replaces it.
    return { type: "none" }
  }

  private async createNodeSession(run: RunRecord, branch: Branch, active: ActiveStep, reconcile: boolean): Promise<RunRecord> {
    const context = await this.associationContext(run, branch, active)
    const canReuse = this.harness.capabilities.sessions.reuse === true && typeof this.harness.resumeSession === "function"
    const node = definitionOf(run, branch.workflowID).nodes[active.nodeID]
    const title = nodeSessionTitle(node && "label" in node && node.label ? node.label : humanizeNodeId(active.nodeID), active.stepIndex)
    let releaseLease: (() => Promise<void>) | undefined
    const resolution = await sessionAdmission.run(context.lockKey, async () => {
      const lease = context.shared ? await this.admissionLease(run, context.lockKey) : undefined
      if (context.shared && lease === undefined) {
        // Another process is admitting or claiming this association. Never create
        // or resume a session without the lease; show the active association as a
        // blocker when one is already durable, otherwise retry after it releases.
        const known = await this.store.getSessionAssociation(context.identity).catch(() => undefined)
        if (known) {
          const blocked: ActiveStep = { ...active, sessionID: known.sessionRef }
          return { run: await this.blockReuse(run, branch, blocked, "active"), proceed: false as const }
        }
        await sleep(Math.min(this.options.pollIntervalMs, 100), undefined, { ref: false })
        return { run, proceed: false as const }
      }
      if (lease !== undefined) releaseLease = () => lease.release()
      let handoff = false
      try {
        const reserved = active.phase === "creating" || active.phase === "session_created"
          ? (active.sessionID || undefined)
          : undefined
        const metadata = this.nodeMetadata(run, branch, active, context.continuityKey)
        const parent = run.runSessionID === null ? undefined : run.runSessionID

        if (!reconcile && canReuse) {
          const outcome = await this.resolveAssociation(run, branch, active, context, metadata, parent)
          if (outcome.type === "blocked") return { run: outcome.run, proceed: false as const }
          if (outcome.type === "resumed") {
            handoff = true
            return { run: outcome.run, proceed: true as const, active: outcome.active }
          }
        }

        let sessionID = reserved
        try {
          const state = reconcile && reserved ? await this.native("recover session", reserved, () =>
            this.harness.recoverSession?.({
              ref: reserved, metadata, ...(parent === undefined ? {} : { parent }),
            }) ?? Promise.resolve("unknown" as const)).catch(() => "unknown" as const) : "missing"
          if (state === "unknown") return { run, proceed: false as const }
          if (state === "missing") {
            if (reconcile && canReuse) {
              // A reserved ref may have been persisted before a lease wait. Never
              // create a duplicate session or steal the association claim if
              // another run owns this identity.
              const outcome = await this.resolveAssociation(run, branch, active, context, metadata, parent)
              if (outcome.type === "blocked") return { run: outcome.run, proceed: false as const }
              if (outcome.type === "resumed") {
                handoff = true
                return { run: outcome.run, proceed: true as const, active: outcome.active }
              }
            }
            const session = await this.native("create session", `${run.runID}/${active.stepID}`, () => this.harness.createSession({
              agentRef: active.agentID,
              title,
              metadata,
              ...(parent === undefined ? {} : { parent }),
              ...(reserved === undefined ? {} : { ref: reserved }),
            }), true)
            if (reserved !== undefined && session.ref !== reserved) throw new Error("harness changed the reserved session identity")
            sessionID = session.ref
          }
        } catch (error) {
          if (isTemporary(error) && reserved !== undefined) {
            return {
              run: await this.queueRetry(run, branch, `Could not confirm creation for node "${active.nodeID}": ${errorMessage(error)}`, { preserveActive: true }),
              proceed: false as const,
            }
          }
          return {
            run: await this.fail(run, { code: "session_create_failed", message: errorMessage(error), nodeID: active.nodeID, nativeErrorType: errorType(error) }),
            proceed: false as const,
          }
        }
        if (!sessionID) throw new Error("harness did not return a session identity")
        const created: ActiveStep = { ...active, sessionID, phase: "ready", startedAt: this.now() }
        const updated = await this.activateStep(run, branch, created)
        await this.store.putStep(updated.project.id, stepRecord(updated, created))
        if (this.harness.capabilities.sessions.reuse === true) {
          const existing = await this.store.getSessionAssociation(context.identity)
          await this.writeAssociationClaim(updated, context.identity, created, sessionID, context.continuityKey, existing)
        }
        handoff = true
        return { run: updated, proceed: true as const, active: created }
      } finally {
        if (!handoff && releaseLease) await releaseLease()
      }
    })

    let updated = resolution.run
    if (!resolution.proceed || resolution.active === undefined) return updated
    const activated = resolution.active
    try {
      this.register(updated, branch, activated)
      if (checkRunDeadline(updated, this.now())) return updated
      return await this.prompt(updated, branch, activated, await this.nodePrompt(updated, branch, activated))
    } finally {
      await releaseLease?.()
    }
  }

  private async nodePrompt(run: RunRecord, branch: Branch, active: ActiveStep): Promise<string> {
    const { nodeID, sessionID } = active
    const workflow = definitionOf(run, branch.workflowID)
    const graph = buildGraph(workflow)
    const outcomes = validOutcomes(graph, nodeID)
    const previous = (await Promise.all(branch.previous.map((id) => this.store.getStep(run.project.id, run.runID, id))))
      .filter((step): step is StepRecord => step !== undefined)
    const memory = this.memory === undefined ? [] : await this.memory.index(run, { limit: 12 })
    return buildNodePrompt({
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
      memory,
    })

  }

  private async recordMemoryReport(run: RunRecord, step: StepRecord): Promise<void> {
    if (this.memory === undefined) return
    await this.memory.recordReport(run, step).catch((error) =>
      console.error("flowgraph: shared memory report capture failed", errorMessage(error)))
  }

  private async recordMemoryDecision(run: RunRecord, step: StepRecord): Promise<void> {
    if (this.memory === undefined) return
    await this.memory.recordDecision(run, step).catch((error) =>
      console.error("flowgraph: shared memory decision capture failed", errorMessage(error)))
  }

  private extendRetryBudget(run: RunRecord, branch: Branch, now: number): void {
    if (run.recoveryExtensionMs !== undefined) return
    const remaining = Math.max(0, executionBudget(run) - executionElapsed(run, now))
    const extension = nodeBudget(run, branch) - remaining
    if (extension > 0) run.recoveryExtensionMs = extension
  }

  private recoveryFacts(
    run: RunRecord,
    active: ActiveStep,
    snapshot: ExecutionSnapshot | undefined,
    permissions: InterruptionDiagnostic["permissions"],
    input: {
      cause: InterruptionDiagnostic["cause"]
      confidence: InterruptionDiagnostic["confidence"]
      source: InterruptionDiagnostic["source"]
      message?: string
      nativeErrorType?: string
      retryAfterMs?: number
    },
  ): RecoveryFacts {
    const replay = replaySafety(snapshot)
    const cleanup = cleanupState(snapshot, replay)
    const userStop = active.stopIntent === "user_cancel" || active.stopIntent === "user_pause" ||
      run.cancel !== null || run.pause !== null || run.status === "pausing" || run.status === "paused"
    const retryableCause = input.cause === "engine_timeout" || input.cause === "transient_provider_failure"
    const automatic = retryableCause && replay === "safe" && cleanup === "confirmed" && permissions === "none" &&
      retryBudgetAvailable(run) && !userStop && !active.retryAuthorized && run.status !== "cancelled" &&
      checkRunDeadline(run, this.now()) === undefined
    const backoff = Math.min(RECOVERY_BACKOFF_CAP_MS, RETRY_DELAY_MS * 2 ** Math.min(run.recovery.attempts, 6))
    const delay = Math.ceil(Math.max(backoff * (0.8 + this.random() * 0.4), input.retryAfterMs ?? 0))
    let nextAction: string
    if (automatic) nextAction = `Retry this node automatically (attempt ${run.recovery.attempts + 1} of ${run.workflowSnapshot.limits.max_recovery_attempts}).`
    else if (userStop) nextAction = "Explicit resume is required; this stop is never retried automatically."
    else if (!retryBudgetAvailable(run)) nextAction = "Recovery budget exhausted; confirm a retry or increase max_recovery_attempts."
    else if (permissions !== "none") nextAction = "Resolve permission state before retrying this node."
    else if (replay === "unsafe") nextAction = "Previous work may have external side effects; confirm a retry manually."
    else if (replay !== "safe") nextAction = "Replay safety could not be verified; confirm a retry manually."
    else if (cleanup !== "confirmed") nextAction = "Confirm native execution and background cleanup before retrying this node."
    else nextAction = "The interruption was not proven transient; confirm a retry manually."
    return {
      cause: input.cause, confidence: input.confidence, source: input.source,
      ...(input.message === undefined ? {} : { message: input.message }),
      ...(input.nativeErrorType === undefined ? {} : { nativeErrorType: input.nativeErrorType }),
      ...(input.retryAfterMs === undefined ? {} : { retryAfterMs: input.retryAfterMs }),
      permissions, cleanup, replay, automatic, nextAction, delay,
    }
  }

  private interruptionDiagnostic(
    run: RunRecord,
    active: ActiveStep,
    facts: RecoveryFacts,
    recovery: Pick<InterruptionDiagnostic["recovery"], "mode" | "status" | "attempts" | "nextRetryAt" | "nextAction">,
  ): InterruptionDiagnostic {
    const stop = active.stopRequestedAt === undefined && active.stopIntent === undefined
      ? undefined
      : {
          ...(active.stopIntent === undefined ? {} : { intent: active.stopIntent }),
          ...(active.stopRequestedAt === undefined ? {} : { requestedAt: active.stopRequestedAt }),
        }
    return {
      cause: facts.cause, confidence: facts.confidence, source: facts.source,
      ...(facts.message === undefined ? {} : { message: facts.message }),
      ...(facts.nativeErrorType === undefined ? {} : { nativeErrorType: facts.nativeErrorType }),
      ...(facts.retryAfterMs === undefined ? {} : { retryAfterMs: facts.retryAfterMs }),
      detectedAt: this.now(),
      ...(active.promptedAt === undefined ? {} : { durationMs: Math.max(0, this.now() - active.startedAt) }),
      sessionID: active.sessionID, submission: active.promptMessageID,
      ...(stop === undefined ? {} : { stop }),
      permissions: facts.permissions, cleanup: facts.cleanup, replay: facts.replay,
      recovery: {
        ...recovery,
        attempts: recovery.attempts,
        maxAttempts: run.workflowSnapshot.limits.max_recovery_attempts,
        ...(recovery.nextRetryAt === undefined ? {} : { nextRetryAt: recovery.nextRetryAt }),
        nextAction: recovery.nextAction.slice(0, 500),
      },
    }
  }

  private async queueRetry(
    run: RunRecord,
    branch: Branch,
    message: string,
    options: { preserveActive?: boolean; step?: StepRecord; delay?: number; automatic?: boolean; consumeAttempt?: boolean } = {},
  ): Promise<RunRecord> {
    const now = this.now()
    const retry = (options.automatic ?? true) && run.status !== "pausing" && retryBudgetAvailable(run)
    const active = run.execution!.branches.find((current) => current.id === branch.id)!.active
    const unusedSession = !retry && options.preserveActive && active?.phase === "ready" && active.resultAttempts === 0
    let saved = options.step
    const delay = options.delay ?? RETRY_DELAY_MS
    if (saved?.interruption !== undefined) {
      const attempts = run.recovery.attempts + (retry && options.consumeAttempt === true ? 1 : 0)
      saved = {
        ...saved,
        interruption: {
          ...saved.interruption,
          recovery: {
            mode: retry ? "automatic" : "manual",
            status: retry ? "scheduled" : "blocked",
            attempts,
            maxAttempts: run.workflowSnapshot.limits.max_recovery_attempts,
            ...(retry ? { nextRetryAt: now + delay } : {}),
            nextAction: retry
              ? `Retry this node automatically (attempt ${attempts} of ${run.workflowSnapshot.limits.max_recovery_attempts}).`
              : saved.interruption.recovery.nextAction,
          },
        },
      }
      await this.store.putStep(run.project.id, saved)
    }
    if (unusedSession) {
      saved = { ...stepRecord(run, active), status: "abandoned", completedAt: now }
      await this.store.putStep(run.project.id, saved)
      this.invocations.unregister(active.sessionID, active.promptMessageID)
    }
    const accounting = saved ? await this.accountingForSteps(run, [saved]) : undefined
    return this.update(run, (draft) => {
      const current = draft.execution!.branches.find((item) => item.id === branch.id)!
      const stepID = saved?.stepID ?? current.active?.stepID
      if (!options.preserveActive || unusedSession) delete current.active
      delete current.permissions
      delete current.retryAt
      delete current.retryConsumed
      if (saved) {
        recordStep(draft, saved)
        if (!unusedSession) current.previous = [...current.previous.slice(-2), saved.stepID]
      }
      if (accounting) { draft.usage = accounting.usage; draft.audit = accounting.audit }
      if (retry && options.consumeAttempt === true) {
        draft.recovery.attempts += 1
        draft.recovery.lastAttemptAt = now
        draft.recovery.reason = `retrying node "${branch.nodeID}" after interruption`
      }
      current.blocker = { type: "recovery", nodeID: branch.nodeID, since: now,
        message: retry ? message.slice(0, 1000) : `${message.slice(0, 880)} Retry requires confirmation.`,
        ...(stepID === undefined ? {} : { stepID }) }
      if (retry) {
        current.retryAt = now + (Number.isFinite(delay) ? Math.ceil(delay) : RETRY_DELAY_MS)
        if (options.consumeAttempt === true) current.retryConsumed = true
      }
      projectCheckpoint(draft, now)
    })
  }

  private async releaseRetry(run: RunRecord, branch: Branch): Promise<RunRecord> {
    if (branch.retryConsumed !== true && !retryBudgetAvailable(run)) {
      return this.queueRetry(run, branch, branch.blocker?.message ?? "The node needs another attempt.", { preserveActive: branch.active !== undefined })
    }
    const now = this.now()
    const updated = await this.update(run, (draft) => {
      const current = draft.execution!.branches.find((item) => item.id === branch.id)!
      delete current.retryAt
      if (current.retryConsumed !== true) {
        draft.recovery.attempts += 1
        draft.recovery.lastAttemptAt = now
        draft.recovery.reason = `retrying node "${branch.nodeID}"`
      }
      delete current.retryConsumed
      if (!current.active || (current.active.phase === "ready" && current.active.resultAttempts === 0)) {
        this.extendRetryBudget(draft, current, now)
        if (current.active) current.active.startedAt = now
      }
      delete current.blocker
      projectCheckpoint(draft, now)
    })
    return updated
  }

  private register(run: RunRecord, branch: Branch, active: ActiveStep): void {
    const previous = this.invocations.get(active.sessionID)
    const sameStep = previous !== undefined && previous.runID === run.runID && previous.stepID === active.stepID
    this.invocations.register({
      runID: run.runID, projectID: run.project.id, stepID: active.stepID, sessionID: active.sessionID,
      nodeID: active.nodeID, agentID: active.agentID,
      allowedOutcomes: validOutcomes(buildGraph(definitionOf(run, branch.workflowID)), active.nodeID),
      attempt: active.attempt, reported: sameStep ? previous.reported : 0,
      submission: active.promptMessageID,
      ...(sameStep && previous?.lastReport !== undefined ? { lastReport: previous.lastReport } : {}),
    })
  }

  private async prompt(run: RunRecord, branch: Branch, active: ActiveStep, text: string): Promise<RunRecord> {
    const at = this.now()
    run = await this.update(run, (draft) => {
      const current = draft.execution!.branches.find((item) => item.id === branch.id)!.active!
      current.phase = "prompting"
      current.submittingAt = at
    })
    this.register(run, branch, active)
    await this.syncAssociation(run, branch, active).catch(() => undefined)
    try {
      await this.native("submit", active.promptMessageID, () => this.harness.submit({
        session: active.sessionID, submission: active.promptMessageID, text,
        metadata: { runID: run.runID, stepID: active.stepID, nodeID: active.nodeID, workflowID: branch.workflowID,
          ...(active.resultAttempts > 0 && { correction: "true" }) },
      }), true)
    } catch {
      // The transport can fail after acceptance. Reconcile this exact submission.
      return run
    }
    return this.markAdmitted(run, branch.id, at)
  }

  private async markAdmitted(run: RunRecord, branchID: string, at: number): Promise<RunRecord> {
    return this.update(run, (draft) => {
      const active = draft.execution!.branches.find((branch) => branch.id === branchID)!.active!
      if (reservesStep(draft, active)) draft.stepCount += 1
      active.phase = "prompted"
      active.promptedAt = at
      delete active.submittingAt
      const branch = draft.execution!.branches.find((item) => item.id === branchID)!
      if (branch.blocker?.type === "ambiguous_node") delete branch.blocker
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
    const blocked = (type: Blocker["type"], message: string, observation?: NativeObservation): Observation | undefined =>
      observation === undefined && branch.blocker?.type === type && branch.blocker.message === message ? undefined :
        { type: "blocked", blocker: { type, message, since: this.now(), nodeID, stepID }, ...(observation === undefined ? {} : { observation }) }

    if (recovering) {
      const saved = await this.store.getStep(run.project.id, run.runID, stepID)
      if (saved?.status === "completed" && saved.result && saved.sessionID === sessionID) {
        return { type: "completed", step: { ...saved, result: saved.result } }
      }
    }
    if (branch.blocker?.type === "recovery") return
    if (await this.isReuseWait(run, active)) {
      const timedOut = this.now() - active.startedAt >= nodeBudget(run, branch)
      if (active.stopRequestedAt !== undefined || timedOut) {
        return {
          type: "blocked",
          blocker: {
            type: "ambiguous_node",
            message: timedOut
              ? `node "${nodeID}" could not prove its associated native session quiescent before timeout`
              : `node "${nodeID}" was cancelled while waiting to reuse its associated native session`,
            since: this.now(),
            nodeID,
            stepID,
          },
        }
      }
      return { type: "reuse" }
    }
    if (active.phase === "ready") return { type: "unadmitted" }

    if (active.phase === "creating" && this.harness.recoverSession) {
      const state = await this.native("recover session", sessionID, () => this.harness.recoverSession!({
        ref: sessionID, ...(run.runSessionID === null ? {} : { parent: run.runSessionID }),
        metadata: { runID: run.runID, workflowID: branch.workflowID, nodeID, stepID, plugin: "flowgraph", kind: "workflow-node" },
      })).catch(() => "unknown")
      if (state === "created" || state === "missing") return { type: "create" }
      if (this.now() >= active.startedAt + nodeBudget(run, branch)) return { type: "timeout" }
      return blocked("ambiguous_node", `could not reconcile session creation for node "${nodeID}"`)
    }

    const waiting = branch.blocker?.type === "permission" ? Math.max(0, this.now() - branch.blocker.since) : 0
    const timedOut = this.now() - active.startedAt - (active.permissionWaitMs ?? 0) - waiting >= nodeBudget(run, branch)
    if (branch.blocker?.type === "node_interrupted" && !active.retryAuthorized) {
      const snapshot = await this.inspect(active)
      if (snapshot?.state !== "succeeded") return snapshot === undefined ? undefined : {
          type: "blocked", blocker: branch.blocker, observation: snapshot,
        }
    }
    if (active.stopRequestedAt !== undefined &&
        (active.stopIntent === undefined || active.stopIntent === "engine_timeout")) return { type: "timeout" }

    if (active.phase === "prepared" || active.phase === "session_created" || active.phase === "prompting" ||
        (active.phase === "ambiguous" && active.promptedAt === undefined)) {
      if (this.harness.submissionState) {
        const state = await this.native("submission state", active.promptMessageID, () =>
          this.harness.submissionState!(sessionID, active.promptMessageID)).catch(() => "unknown" as const)
        if (state === "admitted") return { type: "admitted", at: active.submittingAt ?? active.startedAt }
        if (state === "not_admitted" && !this.submissionOutstanding(active) &&
            (active.phase !== "prompting" || active.submittingAt !== undefined)) return { type: "unadmitted" }
      }
      if (timedOut) return { type: "timeout" }
      return blocked("ambiguous_node", `could not reconcile prompt admission for node "${nodeID}"`)
    }

    const limits = definitionOf(run, branch.workflowID).limits
    const permissions = await this.permissions(sessionID)
    if (permissions.state === "pending") {
        const items = permissions.items.slice(0, 50)
        const previous = branch.permissions ?? []
        if (items.length !== previous.length || items.some((item, index) => item.requestID !== previous[index]?.requestID)) {
          return { type: "permissions", permissions: items }
        }
        return
    }
    if (permissions.state === "none" && branch.blocker?.type === "permission") return { type: "permissions", permissions: [] }
    if (permissions.state === "unknown" && branch.blocker?.type === "permission") return

    let snapshot: ExecutionSnapshot
    try {
      snapshot = await this.native("inspect", sessionID, () => this.harness.inspect(sessionID))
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
    if (permissions.state === "unknown" && !timedOut) {
      return blocked("ambiguous_node", `could not determine pending permissions for node "${nodeID}"`, snapshot)
    }
    if (timedOut && (snapshot.state === "running" || snapshot.state === "starting" || snapshot.state === "unknown")) {
      return { type: "timeout" }
    }
    const background = this.backgroundBlocker(snapshot, active)
    if (background) return { type: "blocked", blocker: background, observation: snapshot }
    if (snapshot.state === "running" || snapshot.state === "starting") {
      if (branch.blocker?.type === "ambiguous_node" || active.phase === "ambiguous") return { type: "observable" }
      return
    }
    if (snapshot.state === "unknown") {
      if (recovering && Date.now() - recoveredAt < this.options.recoveryGraceMs) return
      return blocked("ambiguous_node", `node "${nodeID}" is idle without a terminal outcome`, snapshot)
    }

    switch (snapshot.state) {
      case "succeeded": {
        const report = await this.canonicalReport(run, stepID, sessionID)
        if (report !== undefined) {
          return { type: "completed", step: completedStepRecord(run, active, snapshot, report.result, this.now()) }
        }
        if (!this.harness.capabilities.results.corrections) {
          return { type: "failed", observation: snapshot, failure: {
            code: "missing_structured_result",
            message: `node "${nodeID}" finished without a structured result and the harness does not support corrections`,
            nodeID, stepID,
          } }
        }
        if (!timedOut && active.resultAttempts < limits.max_result_retries) return { type: "correction", observation: snapshot }
        return { type: "failed", observation: snapshot, failure: {
          code: "missing_structured_result",
          message: `node "${nodeID}" finished without a structured result after ${active.resultAttempts} correction attempt(s)`,
          nodeID, stepID,
        } }
      }
      case "failed": {
        const retryable = snapshot.error?.retryAfterMs !== undefined || snapshot.interruption?.retryable === true
        if (!retryable) return { type: "failed", observation: snapshot, failure: {
          code: "native_failure", message: errorMessage(snapshot.error?.message, "native agent execution failed"),
          nodeID, stepID, nativeErrorType: snapshot.error?.type,
        }, ...(snapshot.error?.retryAfterMs === undefined ? {} : { retryAfterMs: snapshot.error.retryAfterMs }) }
        const facts = this.recoveryFacts(run, active, snapshot, permissions.state, {
          cause: "transient_provider_failure", confidence: "confirmed", source: "adapter",
          message: errorMessage(snapshot.error?.message ?? snapshot.interruption?.message, "transient provider failure"),
          ...(snapshot.error?.type === undefined && snapshot.interruption?.type === undefined ? {} :
            { nativeErrorType: snapshot.error?.type ?? snapshot.interruption?.type }),
          ...(snapshot.error?.retryAfterMs === undefined && snapshot.interruption?.retryAfterMs === undefined ? {} :
            { retryAfterMs: snapshot.error?.retryAfterMs ?? snapshot.interruption?.retryAfterMs }),
        })
        return {
          type: "recovery",
          blocker: { type: "recovery", message: facts.automatic ? `node "${nodeID}" failed transiently; automatic retry is scheduled` :
            `node "${nodeID}" failed transiently and requires manual recovery`, since: this.now(), nodeID, stepID },
          observation: snapshot, recovery: facts,
        }
      }
      case "interrupted":
      case "cancelled": {
        const report = await this.canonicalReport(run, stepID, sessionID)
        if (report !== undefined) {
          return { type: "completed", step: completedStepRecord(run, active, snapshot, report.result, this.now()) }
        }
        const native = snapshot.interruption
        const stop = active.stopIntent
        const cause: InterruptionDiagnostic["cause"] =
          stop === "user_cancel" || run.status === "cancelled" ? "user_cancel" :
          stop === "user_pause" || run.status === "pausing" ? "user_pause" :
          stop === "engine_timeout" ? "engine_timeout" :
          native?.retryable === true ? "transient_provider_failure" :
          native?.cause === "provider_failure" ? "provider_failure" :
          stop === "shutdown" ? "host_restart" :
          snapshot.state === "cancelled" && stop === undefined ? "user_cancel" :
          native === undefined || native.cause === "unknown" ? "unknown" : "unexpected_interruption"
        const confidence: InterruptionDiagnostic["confidence"] =
          cause === "engine_timeout" || cause === "user_cancel" || cause === "user_pause" ? "confirmed" :
          cause === "unknown" ? "unknown" : native === undefined ? "inferred" : "confirmed"
        const source: InterruptionDiagnostic["source"] = cause === "engine_timeout" || stop !== undefined ? "engine" : "adapter"
        const facts = this.recoveryFacts(run, active, snapshot, permissions.state, {
          cause, confidence, source,
          message: errorMessage(native?.message ?? snapshot.error?.message, `node "${nodeID}" was interrupted`),
          ...(native?.type === undefined && snapshot.error?.type === undefined ? {} :
            { nativeErrorType: native?.type ?? snapshot.error?.type }),
          ...(native?.retryAfterMs === undefined && snapshot.error?.retryAfterMs === undefined ? {} :
            { retryAfterMs: native?.retryAfterMs ?? snapshot.error?.retryAfterMs }),
        })
        const manualMessage = cause === "engine_timeout"
          ? `node "${nodeID}" exceeded its timeout and was interrupted; resume with explicit confirmation to retry it`
          : `node "${nodeID}" was interrupted; resume with explicit confirmation to retry it`
        return {
          type: "recovery",
          blocker: {
            type: facts.automatic ? "recovery" : cause === "transient_provider_failure" ? "recovery" : "node_interrupted",
            message: facts.automatic
              ? `node "${nodeID}" was interrupted; automatic retry is scheduled`
              : `${manualMessage} ${facts.nextAction}`.slice(0, 1_000),
            since: this.now(), nodeID, stepID,
          },
          observation: snapshot, recovery: facts,
        }
      }
      default:
        return blocked("ambiguous_node", `node "${nodeID}" is idle without a terminal outcome`, snapshot)
    }
  }

  private async applyObservation(run: RunRecord, branch: Branch, active: ActiveStep, observation: Observation): Promise<boolean> {
    const projectID = run.project.id
    const updateBranch = (fn: (draft: Branch) => void) => this.update(run, (draft) => {
      fn(draft.execution!.branches.find((item) => item.id === branch.id)!)
      projectCheckpoint(draft, this.now())
    })
    const reuseWait = await this.isReuseWait(run, active)
    if (run.status === "pausing" &&
        (reuseWait || (active.resultAttempts === 0 &&
          (observation.type === "create" || observation.type === "reuse" || observation.type === "unadmitted")))) {
      const step = await this.store.getStep(projectID, run.runID, active.stepID)
      if (step) await this.store.putStep(projectID, { ...step, status: "abandoned", completedAt: this.now() })
      this.invocations.unregister(active.sessionID, active.promptMessageID)
      await updateBranch((draft) => {
        delete draft.active
        delete draft.blocker
        delete draft.permissions
      })
      await this.store.removeReuseWait(projectID, run.runID, active.stepID)
      return false
    }
    switch (observation.type) {
      case "create":
        if (!checkRunDeadline(run, this.now())) await this.createNodeSession(run, branch, active, true)
        return false
      case "reuse":
        if (!checkRunDeadline(run, this.now())) await this.createNodeSession(run, branch, active, false)
        return false
      case "permissions":
        await updateBranch((draft) => {
          draft.permissions = observation.permissions
          if (observation.permissions.length > 0) draft.blocker = {
            type: "permission", message: `node "${active.nodeID}" is waiting for a native permission decision`,
            since: draft.blocker?.type === "permission" ? draft.blocker.since : this.now(),
            nodeID: active.nodeID, stepID: active.stepID,
          }
          else {
            if (draft.blocker?.type === "permission" && draft.active) {
              draft.active.permissionWaitMs = (draft.active.permissionWaitMs ?? 0) + Math.max(0, this.now() - draft.blocker.since)
            }
            delete draft.blocker
          }
        })
        return false
      case "observable":
        await updateBranch((draft) => {
          if (draft.active?.phase === "ambiguous") draft.active.phase = "prompted"
          if (draft.blocker?.type === "ambiguous_node") delete draft.blocker
        })
        return false
      case "admitted":
        await this.markAdmitted(run, branch.id, observation.at)
        return false
      case "unadmitted": {
        if (checkRunDeadline(run, this.now())) return false
        if (active.phase !== "ready") {
          if ((await this.permissions(active.sessionID)).state !== "none") return false
          const ready = await updateBranch((draft) => { draft.active!.phase = "ready" })
          if (active.phase === "prepared" || active.phase === "session_created") return false
          await this.queueRetry(ready, branch, `Native submission for node "${active.nodeID}" was not admitted.`, { preserveActive: true })
          return false
        }
        const graph = buildGraph(definitionOf(run, branch.workflowID))
        const text = active.resultAttempts === 0 ? await this.nodePrompt(run, branch, active) :
          buildReportCorrectionPrompt(graph, active.nodeID, this.completionInstruction(active.nodeID, validOutcomes(graph, active.nodeID)))
        this.register(run, branch, active)
        await this.prompt(run, branch, active, text)
        return false
      }
      case "correction": {
        if (checkRunDeadline(run, this.now())) return false
        const existing = await this.store.getStep(projectID, run.runID, active.stepID)
        const previous = stepRecord(run, active, observation.observation, existing)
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
        return false
      }
      case "completed":
        await this.complete(run, branch, active, observation)
        return true
      case "failed": {
        if (observation.observation !== undefined) {
          const existing = await this.store.getStep(projectID, run.runID, active.stepID)
          const step: StepRecord = {
            ...stepRecord(run, active, observation.observation, existing),
            status: "failed",
            error: observation.failure,
            completedAt: this.now(),
          }
          await this.store.putStep(projectID, step)
          this.invocations.unregister(active.sessionID, active.promptMessageID)
        }
        await this.fail(run, observation.failure)
        return false
      }
      case "timeout": {
        let snapshot = await this.inspect(active)
        if (!this.stopConfirmed(active, snapshot) && active.stopRequestedAt === undefined) {
          run = await updateBranch((draft) => {
            draft.active!.stopRequestedAt = this.now()
            draft.active!.stopIntent = "engine_timeout"
          })
          void this.interrupt(active.sessionID).catch(() => undefined)
          return false
        }
        if (!this.stopConfirmed(active, snapshot) && this.now() - (active.stopRequestedAt ?? this.now()) < STOP_RECONCILIATION_MS) {
          return this.applyObservation(run, branch, active, { type: "blocked", blocker: {
            type: "ambiguous_node",
            message: snapshot === undefined
              ? `node "${active.nodeID}" exceeded its timeout and could not be inspected to confirm it stopped yet`
              : `node "${active.nodeID}" exceeded its timeout; native execution could not be confirmed stopped yet`,
            since: this.now(), nodeID: active.nodeID, stepID: active.stepID,
          }, ...(snapshot === undefined ? {} : { observation: snapshot }) })
        }
        const background = snapshot === undefined ? undefined : this.backgroundBlocker(snapshot, active)
        if (background !== undefined) {
          return this.applyObservation(run, branch, active, { type: "blocked", blocker: background, observation: snapshot })
        }
        if (snapshot?.state === "succeeded") {
          const report = await this.canonicalReport(run, active.stepID, active.sessionID)
          if (report !== undefined) {
            const existing = await this.store.getStep(projectID, run.runID, active.stepID)
            const step = completedStepRecord(run, active, snapshot, report.result, this.now(), existing)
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
          const retryable = snapshot.error?.retryAfterMs !== undefined || snapshot.interruption?.retryable === true
          if (retryable) {
            const permissions = await this.permissions(active.sessionID)
            const facts = this.recoveryFacts(run, active, snapshot, permissions.state, {
              cause: "transient_provider_failure", confidence: "confirmed", source: "adapter",
              message: errorMessage(snapshot.error?.message ?? snapshot.interruption?.message, "transient provider failure"),
              ...(snapshot.error?.type === undefined && snapshot.interruption?.type === undefined ? {} :
                { nativeErrorType: snapshot.error?.type ?? snapshot.interruption?.type }),
              ...(snapshot.error?.retryAfterMs === undefined && snapshot.interruption?.retryAfterMs === undefined ? {} :
                { retryAfterMs: snapshot.error?.retryAfterMs ?? snapshot.interruption?.retryAfterMs }),
            })
            return this.applyObservation(run, branch, active, {
              type: "recovery",
              blocker: { type: facts.automatic ? "recovery" : "recovery",
                message: `node "${active.nodeID}" failed transiently around its timeout`,
                since: this.now(), nodeID: active.nodeID, stepID: active.stepID },
              observation: snapshot, recovery: facts,
            })
          }
          return this.applyObservation(run, branch, active, { type: "failed", observation: snapshot, failure: {
            code: "native_failure", message: errorMessage(snapshot.error?.message, "native agent execution failed"),
            nodeID: active.nodeID, stepID: active.stepID, nativeErrorType: snapshot.error?.type,
          } })
        }
        const stopped = this.stopConfirmed(active, snapshot)
        if (stopped && active.retryAuthorized) {
          const permissions = await this.permissions(active.sessionID)
          if (permissions.state === "pending") return false
          const existing = await this.store.getStep(projectID, run.runID, active.stepID)
          const step: StepRecord = {
            ...stepRecord(run, active, snapshot, existing),
            status: "abandoned", completedAt: this.now(),
          }
          await this.store.putStep(projectID, step)
          this.invocations.unregister(active.sessionID, active.promptMessageID)
          const accounting = await this.accountingForSteps(run, [step])
          await this.update(run, (draft) => {
            const current = draft.execution!.branches.find((item) => item.id === branch.id)!
            this.extendRetryBudget(draft, current, this.now())
            delete current.active
            delete current.blocker
            delete current.permissions
            draft.usage = accounting.usage
            draft.audit = accounting.audit
            recordStep(draft, step)
            projectCheckpoint(draft, this.now())
          })
          return false
        }
        if (!stopped) {
          return this.applyObservation(run, branch, active, { type: "blocked", blocker: {
            type: "ambiguous_node",
            message: snapshot === undefined
              ? `node "${active.nodeID}" exceeded its timeout and could not be inspected to confirm it stopped`
              : `node "${active.nodeID}" exceeded its timeout but native execution could not be confirmed stopped`,
            since: this.now(), nodeID: active.nodeID, stepID: active.stepID,
          }, ...(snapshot === undefined ? {} : { observation: snapshot }) })
        }
        const permissions = await this.permissions(active.sessionID)
        const facts = this.recoveryFacts(run, active, snapshot, permissions.state, {
          cause: "engine_timeout", confidence: "confirmed", source: "engine",
          message: `node "${active.nodeID}" exceeded its node timeout`,
        })
        return this.applyObservation(run, branch, active, { type: "recovery", blocker: {
          type: facts.automatic ? "recovery" : "node_interrupted",
          message: facts.automatic
            ? `node "${active.nodeID}" exceeded its timeout and is scheduled for automatic recovery`
            : `node "${active.nodeID}" exceeded its timeout and was interrupted; resume with explicit confirmation to retry it`,
          since: this.now(), nodeID: active.nodeID, stepID: active.stepID,
        }, observation: snapshot, recovery: facts })
      }
      case "recovery": {
        const facts = observation.recovery
        const now = this.now()
        const ok = facts.automatic
        const recovery = ok
          ? { mode: "automatic" as const, status: "scheduled" as const, attempts: run.recovery.attempts + 1,
              nextRetryAt: now + (facts.delay ?? RETRY_DELAY_MS), nextAction: facts.nextAction }
          : { mode: "manual" as const, status: "blocked" as const, attempts: run.recovery.attempts, nextAction: facts.nextAction }
        const diagnostic = this.interruptionDiagnostic(run, active, facts, recovery)
        const failed = facts.cause === "transient_provider_failure" || facts.cause === "provider_failure"
        const step: StepRecord = {
          ...stepRecord(run, active, observation.observation, await this.store.getStep(projectID, run.runID, active.stepID)),
          status: failed ? "failed" : "interrupted",
          ...(failed ? { error: {
            code: "native_failure",
            message: facts.message ?? "native agent execution failed",
            nodeID: active.nodeID, stepID: active.stepID,
            ...(facts.nativeErrorType === undefined ? {} : { nativeErrorType: facts.nativeErrorType }),
          } } : {}),
          interruption: diagnostic,
          completedAt: now,
        }
        this.invocations.unregister(active.sessionID, active.promptMessageID)
        if (ok) {
          await this.queueRetry(run, branch, `node "${active.nodeID}" will retry automatically: ${facts.message ?? "transient interruption"}`, {
            step, delay: facts.delay, consumeAttempt: true,
          })
          return false
        }
        if (run.status === "pausing") {
          await this.queueRetry(run, branch, `node "${active.nodeID}" was interrupted while pausing: ${facts.message ?? "pause drain"}`, { step })
          return false
        }
        await this.store.putStep(projectID, step)
        const accounting = await this.accountingForSteps(run, [step])
        await this.update(run, (draft) => {
          const current = draft.execution!.branches.find((item) => item.id === branch.id)!
          if (current.active) current.active.phase = "ambiguous"
          current.blocker = observation.blocker
          delete current.permissions
          draft.usage = accounting.usage
          draft.audit = accounting.audit
          recordStep(draft, step)
          projectCheckpoint(draft, now)
        })
        return false
      }
      case "blocked": {
        const existing = await this.store.getStep(projectID, run.runID, active.stepID)
        const step: StepRecord = {
          ...stepRecord(run, active, observation.observation, existing),
          completedAt: existing?.completedAt ?? this.now(),
          status: observation.blocker.type === "node_interrupted" ? "interrupted" : "ambiguous",
        }
        if (branch.blocker?.type === observation.blocker.type && branch.blocker.message === observation.blocker.message &&
            JSON.stringify(existing) === JSON.stringify(step)) return false
        await this.store.putStep(projectID, step)
        if (observation.blocker.type === "node_interrupted") this.invocations.unregister(active.sessionID, active.promptMessageID)
        if (observation.blocker.type === "node_interrupted" && run.status === "pausing") {
          await this.queueRetry(run, branch, observation.blocker.message, { step })
          return false
        }
        const accounting = await this.accountingForSteps(run, [step])
        await this.update(run, (draft) => {
          const current = draft.execution!.branches.find((item) => item.id === branch.id)!
          if (observation.blocker.type === "node_interrupted") current.active!.phase = "ambiguous"
          current.blocker = observation.blocker
          delete current.permissions
          draft.usage = accounting.usage
          draft.audit = accounting.audit
          recordStep(draft, step)
          projectCheckpoint(draft, this.now())
        })
        return false
      }
    }
  }

  private async complete(run: RunRecord, branch: Branch, active: ActiveStep, observation: Extract<Observation, { type: "completed" }>): Promise<void> {
    const existing = await this.store.getStep(run.project.id, run.runID, active.stepID)
    const step = existing === undefined
      ? observation.step
      : { ...observation.step, ...mergedAccounting(existing, observation.step) }
    const { result } = step
    await this.recordMemoryReport(run, step)
    const workflow = definitionOf(run, branch.workflowID)
    const deadline = checkRunDeadline(run, this.now())
    if (deadline) {
      await this.store.putStep(run.project.id, step)
      await this.fail(run, deadline)
      return
    }
    const node = workflow.nodes[active.nodeID]
    if (node && "agent" in node && node.retry_on?.includes(result.outcome)) {
      await this.store.putStep(run.project.id, step)
      this.invocations.unregister(active.sessionID, active.promptMessageID)
      await this.queueRetry(run, branch, result.summary, { step })
      return
    }
    let target: string
    try {
      target = resolveTransition(buildGraph(workflow), active.nodeID, result.outcome)
    } catch (error) {
      await this.fail(run, { code: "invalid_transition", message: errorMessage(error), nodeID: active.nodeID, stepID: active.stepID })
      return
    }
    await this.store.putStep(run.project.id, step)
    this.invocations.unregister(active.sessionID, active.promptMessageID)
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
      if (draft.status === "failed" && draft.failure?.code === "workflow_failed") {
        draft.failure = {
          code: "workflow_failed",
          message: (step.result.summary || draft.failure.message).slice(0, 1_000),
          nodeID: step.nodeID,
          stepID: step.stepID,
        }
      }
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

  private async cleanup(run: RunRecord, intent?: StopIntent): Promise<RunRecord> {
    let active = activeSteps(run)
    if (active.length === 0 && !run.execution?.branches.length) return run
    const stopIntent: StopIntent = intent ?? (run.status === "cancelled" ? "user_cancel" :
      run.status === "pausing" || run.status === "paused" ? "user_pause" : "recovery")
    const reuseWaiting = new Set<string>()
    await Promise.all(active.map(async (step) => {
      if (await this.isReuseWait(run, step)) reuseWaiting.add(step.stepID)
    }))
    // While reuse is unconfirmed, the referenced native session belongs to another
    // run: never inspect or interrupt it from this run's cleanup.
    const request = new Set(active.filter((step) => !reuseWaiting.has(step.stepID) && step.stopRequestedAt === undefined)
      .map((step) => step.stepID))
    if (request.size > 0) {
      run = await this.update(run, (draft) => {
        for (const step of activeSteps(draft)) {
          if (request.has(step.stepID)) {
            step.stopRequestedAt = this.now()
            step.stopIntent ??= stopIntent
          }
        }
      })
      active = activeSteps(run)
    }
    const stopped = await Promise.all(active.map(async (step) => {
      if (reuseWaiting.has(step.stepID)) return { accepted: false, observation: undefined, confirmed: true }
      const before = await this.inspect(step)
      const accepted = request.has(step.stepID) && !isStopped(before) ?
        await this.interrupt(step.sessionID).catch(() => false) : false
      const after = request.has(step.stepID) && !isStopped(before) ? await this.inspect(step) : undefined
      const observation = after ?? before
      const confirmed = this.stopConfirmed(step, observation)
      if (confirmed) this.invocations.unregister(step.sessionID, step.promptMessageID)
      return {
        accepted,
        observation,
        confirmed,
      }
    }))
    const allConfirmed = stopped.length === 0 || stopped.every((item) => item.confirmed)
    const settled = await Promise.all(active.map(async (step, index) => {
      const existing = await this.store.getStep(run.project.id, run.runID, step.stepID)
      const observation = stopped[index]?.observation
      const confirmed = stopped[index]?.confirmed === true
      const background = observation === undefined ? undefined : this.backgroundBlocker(observation, step)
      const report = await this.canonicalReport(run, step.stepID, step.sessionID)
      const completed = observation?.state === "succeeded" && report !== undefined
      const failure = run.failure?.stepID === step.stepID ? run.failure : undefined
      const merged = stepRecord(run, step, observation, existing)
      let blocker: Blocker | undefined
      let record: StepRecord
      if (reuseWaiting.has(step.stepID)) {
        // No native work was submitted for this step, so there is nothing to stop
        // and nothing to account: just retire the placeholder.
        record = existing !== undefined && existing.status !== "running"
          ? mergeAccounting(existing, observation)
          : { ...merged, status: "abandoned", completedAt: this.now() }
      } else if (completed) {
        // Completion may race cancellation. Persist the canonical report but
        // never advance the cancelled/failed graph.
        record = completedStepRecord(run, step, observation, report.result, this.now(), existing)
        blocker = background
      } else if (existing !== undefined && existing.status !== "running" &&
          (existing.status !== "ambiguous" || !confirmed)) {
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
      if (!reuseWaiting.has(step.stepID) && record.status !== "completed" &&
          record.status !== "abandoned" && record.interruption === undefined) {
        const intent = step.stopIntent ?? stopIntent
        const cause: InterruptionDiagnostic["cause"] =
          intent === "user_cancel" ? "user_cancel" :
          intent === "user_pause" ? "user_pause" :
          intent === "engine_timeout" ? "engine_timeout" :
          intent === "shutdown" ? "host_restart" :
          observation?.interruption?.retryable === true ? "transient_provider_failure" :
          observation?.interruption?.cause === "provider_failure" ? "provider_failure" :
          observation === undefined ? "unknown" :
          observation.state === "failed" ? "provider_failure" : "unexpected_interruption"
        const pending = run.execution!.branches.find((branch) => branch.active?.stepID === step.stepID)?.permissions
        const permissions = pending !== undefined && pending.length > 0 ? "pending" as const : "unknown" as const
        const facts = this.recoveryFacts(run, step, observation, permissions, {
          cause, confidence: cause === "unknown" ? "unknown" : "confirmed",
          source: intent === stopIntent ? "engine" : "adapter",
          message: blocker?.message ?? failure?.message ?? `node "${step.nodeID}" was interrupted`,
        })
        record = {
          ...record,
          interruption: this.interruptionDiagnostic(run, step, facts, {
            mode: "none", status: "blocked", attempts: run.recovery.attempts,
            nextAction: !confirmed
              ? "Confirm native execution and background cleanup before starting another run."
              : "This run ended; start a new run or explicitly resume when allowed.",
          }),
        }
      }
      const previousBlocker = run.execution!.branches.find((branch) => branch.active?.stepID === step.stepID)?.blocker
      if (blocker && previousBlocker?.type === blocker.type && previousBlocker.message === blocker.message) {
        blocker.since = previousBlocker.since
      }
      if (record.status === "ambiguous" && existing?.completedAt !== undefined) record.completedAt = existing.completedAt
      const changed = JSON.stringify(existing) !== JSON.stringify(record)
      if (changed) await this.store.putStep(run.project.id, record)
      if (record.status === "completed" && record.result !== undefined) await this.recordMemoryReport(run, record)
      return { record, blocker, changed: changed || JSON.stringify(previousBlocker) !== JSON.stringify(blocker) }
    }))
    const records = settled.map((item) => item.record)
    const cleanupResolved = allConfirmed && settled.every((item) => item.blocker === undefined)
    if (!cleanupResolved && settled.every((item) => !item.changed && item.blocker !== undefined) &&
        (!run.cancel || (run.cancel.nativeStopConfirmed === allConfirmed &&
          (run.cancel.interruptAccepted || stopped.every((item) => !item.accepted))))) return run
    const accounting = await this.accountingForSteps(run, records)
    const updated = await this.update(run, (draft) => {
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
      if (cleanupResolved) {
        draft.execution!.branches = []
        draft.execution!.joins = {}
      } else {
        const blockers = new Map(settled.map((item) => [item.record.stepID, item.blocker]))
        for (const branch of draft.execution!.branches) {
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
      projectCheckpoint(draft, this.now())
    })
    await Promise.all(Array.from(reuseWaiting).map((stepID) =>
      this.store.removeReuseWait(updated.project.id, updated.runID, stepID)))
    return updated
  }

  private async permissionsFor(run: RunRecord, step: ActiveStep): Promise<PermissionSummary[]> {
    const persisted = run.execution?.branches.find((branch) => branch.active?.stepID === step.stepID)?.permissions
    if (await this.isReuseWait(run, step)) return run.execution ? persisted ?? [] : run.pendingPermissions
    const state = await this.permissions(step.sessionID)
    if (state.state === "pending") return state.items
    if (state.state === "none") return []
    return persisted ?? []
  }

  async livePermissions(run: RunRecord): Promise<PermissionSummary[]> {
    const runner = owners.get(ownershipKey(run))?.runner ?? this
    const permissions = (await Promise.all(activeSteps(run).map((step) => runner.permissionsFor(run, step)))).flat()
    return Array.from(new Map(permissions.map((item) => [item.requestID, item])).values())
  }

  /** True when another process holds this run's host-local ownership lock. */
  async ownedByOtherController(run: RunRecord): Promise<boolean> {
    if (owners.has(ownershipKey(run))) return false
    return await this.deps.locks.isLocked(run.project.id, run.project.canonical, run.runID)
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
        const result = await fn(owner.runner, current, key, owner)
        owner.wake.signal()
        return result
      } finally {
        if (!owner.promise) await owner.runner.release(key, owner)
      }
    })
  }

  async pause(projectID: string, runID: string, expectedRevision: number, requestID: string): Promise<RunRecord> {
    return this.control(projectID, runID, expectedRevision, requestID, async (runner, run, key, owner) => {
      const updated = await runner.update(run, (draft) => {
        draft.recentControlRequests[requestID] = { operation: "pause", at: runner.now(), revision: draft.revision + 1 }
        if (isTerminalStatus(draft.status) || draft.status === "paused") return
        draft.status = "pausing"
        projectCheckpoint(draft, runner.now())
      })
      // Without a live loop (for example, a run restored from disk after the
      // previous process exited), nothing would drain admitted steps or turn
      // pausing into paused. A pause drain is not restart reconciliation, so it
      // must not consume max_recovery_attempts; an interrupted pause stays
      // resumable through any number of retries.
      if (updated.status === "pausing" && !owner.promise) {
        runner.launch(key, owner, updated, activeSteps(updated).length > 0)
      }
      return updated
    })
  }

  async resume(projectID: string, runID: string, expectedRevision: number, requestID: string, confirmRetry: boolean): Promise<RunRecord> {
    return this.control(projectID, runID, expectedRevision, requestID, async (runner, run, key, owner) => {
      if (isTerminalStatus(run.status)) {
        throw new NotResumableError(`a ${run.status} run cannot be resumed`)
      }
      if (runner.now() >= run.startedAt + MAX_WALL_TIME_MS) return runner.fail(run, checkRunDeadline(run, runner.now())!)
      const active = activeSteps(run)
      const reuseWaiting = new Set<string>()
      await Promise.all(active.map(async (step) => {
        if (await runner.isReuseWait(run, step)) reuseWaiting.add(step.stepID)
      }))
      // A step waiting on reuse does not own its referenced native session, so it
      // has no permissions of its own to query or surface.
      const permissionStates = await Promise.all(active.map((step) =>
        reuseWaiting.has(step.stepID) ? Promise.resolve({ state: "none" as const }) : runner.permissions(step.sessionID)))
      const permissions = Array.from(new Map(
        permissionStates.flatMap((state, index) => {
          if (state.state === "pending") return state.items
          if (state.state === "none") return []
          return run.execution!.branches.find((branch) => branch.active?.stepID === active[index]?.stepID)?.permissions ?? []
        })
          .map((item) => [item.requestID, item] as const),
      ).values())
      if (permissions.length > 0) throw new PermissionPendingError(permissions)
      const unknownPermissionSteps = new Set(active
        .filter((_step, index) => permissionStates[index]?.state === "unknown")
        .map((step) => step.stepID))
      if (unknownPermissionSteps.size > 0 && !confirmRetry) {
        throw new NotResumableError("cannot confirm whether a permission request is pending; refusing to retry")
      }

      const execution = run.execution!
      const retries = execution.branches.filter((branch) => branch.blocker?.type === "recovery")
      if (retries.length > 0 && !confirmRetry && run.status !== "paused") {
        throw new AmbiguousResumeError("this recovery checkpoint requires explicit retry confirmation")
      }
      const human = pendingHumanBlockers(run)
      const pendingWork = execution.branches.some((branch) => branch.active || branch.blocker?.type === "permission")
      if (human.length > 0 && !pendingWork && run.status !== "paused") {
        throw new NotResumableError("the run is waiting for a human decision; answer the human step instead")
      }
      const ambiguous = execution.branches.filter((branch) => branch.active &&
        !reuseWaiting.has(branch.active.stepID) &&
        branch.blocker?.type !== "recovery" &&
        (branch.active.phase === "ambiguous" ||
          (branch.blocker && branch.blocker.type !== "permission") ||
          unknownPermissionSteps.has(branch.active.stepID)))
      // Reuse waits are re-evaluated by the run loop; resume only clears the wait.
      const reusing = execution.branches.filter((branch) => branch.active && reuseWaiting.has(branch.active.stepID))
      if (ambiguous.length > 0 && !confirmRetry) throw new AmbiguousResumeError()
      const observed = await Promise.all(ambiguous.map(async (branch) => ({ branch, snapshot: await runner.inspect(branch.active!) })))
      const requesting = observed.filter(({ branch, snapshot }) =>
        branch.active!.stopRequestedAt === undefined && !runner.stopConfirmed(branch.active!, snapshot))
      if (requesting.length > 0) run = await runner.update(run, (draft) => {
        for (const branch of draft.execution!.branches) {
          if (requesting.some((item) => item.branch.id === branch.id)) {
            branch.active!.stopRequestedAt = runner.now()
            branch.active!.stopIntent = "recovery"
          }
        }
      })
      const outcomes = []
      for (const { branch, snapshot: before } of observed) {
        const active = branch.active!
        let snapshot = before
        let accepted: boolean | undefined = false
        if (requesting.some((item) => item.branch.id === branch.id)) {
          accepted = await runner.interrupt(active.sessionID).catch((error) => error instanceof TimeoutError ? undefined : false)
          snapshot = (await runner.inspect(active)) ?? before
        }
        const saved = await runner.store.getStep(projectID, run.runID, active.stepID)
        const report = await runner.canonicalReport(run, active.stepID, active.sessionID)
        const background = snapshot === undefined ? undefined : runner.backgroundBlocker(snapshot, active)
        if (background !== undefined) {
          const merged = stepRecord(run, active, snapshot, saved)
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
        if (!runner.stopConfirmed(active, snapshot)) {
          if (accepted !== false || (active.stopRequestedAt !== undefined &&
              runner.now() - active.stopRequestedAt < STOP_RECONCILIATION_MS)) {
            outcomes.push({ branch, pending: true as const })
            continue
          }
          throw new NotResumableError(`could not confirm node "${active.nodeID}" stopped`)
        }
        const completed = (saved?.status === "completed" && saved.result !== undefined) ||
          (snapshot?.state === "succeeded" && report !== undefined)
        if (completed || snapshot?.state === "succeeded") {
          // Completion may race cancellation. Leave the step active for recovery to
          // reconcile its canonical report; never replace it with a retry.
          outcomes.push({ branch, reconcile: true as const })
          continue
        }
        outcomes.push({
          branch,
          record: { ...stepRecord(run, active, snapshot, saved), status: "abandoned" as const, completedAt: runner.now() },
        })
      }
      const records = outcomes.flatMap((outcome) => outcome.record ? [outcome.record] : [])
      const reconciled = new Set(outcomes.filter((outcome) => outcome.reconcile).map((outcome) => outcome.branch.id))
      const pending = new Set(outcomes.filter((outcome) => outcome.pending).map((outcome) => outcome.branch.id))
      for (const record of records) {
        await runner.store.putStep(projectID, record)
        runner.invocations.unregister(record.sessionID, record.promptMessageID)
      }
      const accounting = await runner.accountingForSteps(run, records)
      const updated = await runner.update(run, (draft) => {
        draft.recentControlRequests[requestID] = { operation: "resume", at: runner.now(), revision: draft.revision + 1 }
        const branches = draft.execution!.branches
        for (const branch of branches) {
          if (pending.has(branch.id) && branch.active) {
            branch.active.retryAuthorized = true
            continue
          }
          if (reconciled.has(branch.id)) {
            if (branch.active) {
              branch.active.phase = "prompted"
              delete branch.active.stopRequestedAt
              delete branch.active.stopIntent
              delete branch.active.retryAuthorized
            }
            delete branch.blocker
            delete branch.permissions
            continue
          }
          if (reusing.some((candidate) => candidate.id === branch.id) && branch.active) {
            delete branch.active.stopRequestedAt
            delete branch.active.stopIntent
            delete branch.active.retryAuthorized
            delete branch.blocker
            delete branch.permissions
            continue
          }
          if (ambiguous.some((candidate) => candidate.id === branch.id)) {
            runner.extendRetryBudget(draft, branch, runner.now())
            delete branch.active
            delete branch.blocker
            delete branch.permissions
          }
          if (confirmRetry && retries.some((candidate) => candidate.id === branch.id)) {
            if (!branch.active || branch.active.phase === "ready") runner.extendRetryBudget(draft, branch, runner.now())
            delete branch.blocker
            delete branch.retryAt
            delete branch.retryConsumed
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
      if (isTerminalStatus(run.status) || run.status === "paused" || run.status === "pausing") {
        throw new NotResumableError(`a ${run.status} run cannot accept a human decision`)
      }
      const deadline = checkRunDeadline(run, runner.now())
      if (deadline) return runner.fail(run, deadline)
      const waiting = run.execution!.branches.filter((branch) =>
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
      if (!canAdmitStep(run)) throw new NotResumableError("the remaining step budget is reserved by active executions")

      const stepIndex = run.execution!.nextStep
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
      await runner.recordMemoryDecision(run, step)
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
    return this.control(projectID, runID, expectedRevision, requestID, async (runner, run, key, owner) => {
      const updated = await runner.update(run, (draft) => {
        draft.recentControlRequests[requestID] = { operation: "cancel", at: runner.now(), revision: draft.revision + 1 }
        if (isTerminalStatus(draft.status)) return
        draft.status = "cancelled"
        draft.cancel = { requestedAt: runner.now(), interruptAccepted: false }
        draft.completedAt = runner.now()
      })
      const reconciled = await runner.cleanup(updated)
      if (!owner.promise && activeSteps(reconciled).length > 0) runner.launch(key, owner, reconciled, true)
      return reconciled
    })
  }

  async recoverProject(projectID: string, canonical?: string, directory?: string): Promise<void> {
    const runs = (await this.store.listRuns(projectID)).filter((run) =>
      (canonical === undefined || run.project.canonical === canonical) &&
      (directory === undefined || run.project.directory === directory))
    const candidates = runs.filter((run) => this.canFinalizeRunScope(run) ||
      run.status !== "paused" || checkRunDeadline(run, this.now()))
    const owned = (await Promise.all(candidates.map(async (run) => {
      const access = runHarnessAccess(
        await this.store.getRunHarness(run.project.id, run.runID),
        this.harness.capabilities,
      )
      return access.owned ? run : undefined
    }))).filter((run): run is RunRecord => run !== undefined)
    const outcomes = await Promise.allSettled(owned.map(async (run) => {
      try {
        await this.reconcileRun(run)
      } catch (error) {
        if (!(error instanceof RunOwnershipError)) throw error
        void this.retryRecovery(run)
      }
    }))
    const errors = outcomes.flatMap((outcome) => outcome.status === "rejected" ? [outcome.reason] : [])
    if (errors.length > 0) throw new AggregateError(errors, "could not recover workflow runs")
  }

  private async reconcileRun(saved: RunRecord): Promise<void> {
    const run = await this.requireRun(saved.project.id, saved.runID)
    this.watchPausedDeadline(run)
    if (this.canFinalizeRunScope(run)) await this.reconcileRunScope(run)
    if (!isTerminalStatus(run.status) || activeSteps(run).length > 0) {
      await this.start(run.project.id, run.runID, { recovery: true })
    }
  }

  private watchPausedDeadline(run: RunRecord): void {
    if (run.status !== "paused" || run.pause?.reason !== "user" || this.shutdownSignal.signal.aborted) return
    const key = ownershipKey(run)
    const delay = run.startedAt + MAX_WALL_TIME_MS - this.now()
    if (delay <= 0 || this.pauseDeadlines.has(key)) return
    const timer = setTimeout(() => {
      this.pauseDeadlines.delete(key)
      void this.start(run.project.id, run.runID, { recovery: true }).catch((error) => {
        if (error instanceof RunOwnershipError) void this.retryRecovery(run)
        else console.error("flowgraph: paused run deadline reconciliation failed", errorMessage(error))
      })
    }, delay)
    timer.unref?.()
    this.pauseDeadlines.set(key, timer)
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
          await this.reconcileRun(run)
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
    this.unsubscribeChanges?.()
    this.unsubscribeChanges = undefined
    for (const timer of this.pauseDeadlines.values()) clearTimeout(timer)
    this.pauseDeadlines.clear()
    const entries = Array.from(owners).filter(([, owner]) => owner.runner === this)
    await Promise.allSettled(entries.map(async ([key, owner]) => {
      await gate.run(key, async () => {
        if (owners.get(key) !== owner) return
        owner.controller.abort()
        let run = await this.store.getRun(owner.projectID, owner.runID)
        if (run) {
          const steps = activeSteps(run)
          const reuseWaiting = new Set<string>()
          await Promise.all(steps.map(async (step) => {
            if (await this.isReuseWait(run!, step)) reuseWaiting.add(step.stepID)
          }))
          const request = steps.filter((step) => !reuseWaiting.has(step.stepID) && step.stopRequestedAt === undefined)
          if (request.length > 0) {
            run = await this.update(run, (draft) => {
              for (const step of activeSteps(draft)) {
                if (request.some((item) => item.stepID === step.stepID)) {
                  step.stopRequestedAt = this.now()
                  step.stopIntent ??= "shutdown"
                }
              }
            })
          }
          await Promise.allSettled(request.map((step) => this.interrupt(step.sessionID)))
        }
      })
      await owner.promise
    }))
  }
}
