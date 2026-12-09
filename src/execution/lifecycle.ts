import type { Blocker, PermissionSummary, RunRecord, RunStatus } from "../state/types.js"
import { activeSteps, blockersOf } from "./checkpoint.js"

const TERMINAL = new Set<RunStatus>(["completed", "failed", "cancelled"])

export function isTerminalStatus(status: RunStatus): boolean {
  return TERMINAL.has(status)
}

export function isUserPaused(run: RunRecord): boolean {
  return run.status === "paused" && run.pause?.reason === "user"
}

export function pendingHumanBlockers(run: RunRecord): Blocker[] {
  return blockersOf(run).filter((blocker) => blocker.type === "human_input")
}

/**
 * A resume that can repeat or replace native work needs explicit confirmation.
 * A user pause is already an explicit decision and does not ask again.
 */
export function retryRequiresConfirmation(run: RunRecord): boolean {
  if (run.status === "paused") return false
  const activeAmbiguous = activeSteps(run).some((step) =>
    step.phase === "ambiguous" || step.stopRequestedAt !== undefined)
  const blockerRequiresConfirmation = blockersOf(run).some((blocker) =>
    blocker.type !== "permission" && blocker.type !== "human_input")
  return activeAmbiguous || blockerRequiresConfirmation
}

export function recoveryCheckpointRequiresConfirmation(run: RunRecord): boolean {
  if (activeSteps(run).length > 0) return false
  const branches = run.execution?.branches ?? []
  if (branches.some((branch) => branch.retryAt !== undefined)) return false
  if (!branches.some((branch) => branch.blocker?.type === "recovery" && branch.retryAt === undefined)) return false
  if (run.status === "blocked" && !branches.every((branch) => branch.blocker?.type === "recovery")) return false
  return run.status === "blocked" || isUserPaused(run)
}

export function runIsResumable(
  run: RunRecord,
  pendingPermissions: readonly PermissionSummary[] = run.pendingPermissions,
): boolean {
  if (isTerminalStatus(run.status)) return false
  if (pendingPermissions.length > 0) return false
  if (isUserPaused(run)) return true
  if (pendingHumanBlockers(run).length > 0) return false
  if (run.status === "blocked") {
    return blockersOf(run).some((blocker) => blocker.type === "recovery") ||
      activeSteps(run).length > 0 ||
      run.blocker?.type === "permission"
  }
  if (run.status === "running") {
    return blockersOf(run).some((blocker) => blocker.type !== "permission")
  }
  return false
}

export type RunControls = {
  canPause: boolean
  canResume: boolean
  canRespond: boolean
  canCancel: boolean
  resumeRequiresConfirmation: boolean
}

export function runControls(
  run: RunRecord,
  options: { owned: boolean; pendingPermissions?: readonly PermissionSummary[] },
): RunControls {
  const pendingPermissions = options.pendingPermissions ?? run.pendingPermissions
  const terminal = isTerminalStatus(run.status)
  const human = pendingHumanBlockers(run)
  const canResume = options.owned && runIsResumable(run, pendingPermissions)
  return {
    canPause: options.owned && !terminal && (run.status === "running" || run.status === "pausing"),
    canResume,
    canRespond: options.owned && !terminal && human.length > 0 &&
      run.status !== "paused" && run.status !== "pausing",
    canCancel: options.owned && !terminal,
    resumeRequiresConfirmation: canResume && retryRequiresConfirmation(run),
  }
}
