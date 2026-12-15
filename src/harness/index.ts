// Public, host-agnostic native harness contract. No workflow engine, plugin UI,
// or harness SDK is imported here.
import type {
  HarnessAdapter,
  SessionRecoveryState,
  SessionRef,
  SubmissionRef,
  SubmissionState,
} from "../execution/harness.js"

/** Version of this native harness contract; bumps only on incompatible changes. */
export const NATIVE_HARNESS_CONTRACT_VERSION = 1

export {
  HarnessCapabilitiesSchema,
  runHarnessAccess,
  type BackgroundWorkObservation,
  type ExecutionSnapshot,
  type ExecutionState,
  type HarnessAdapter,
  type HarnessCapabilities,
  type PendingPermissions,
  type RunHarnessAccess,
  type SessionRecoveryState,
  type SessionRef,
  type SubmissionRef,
  type SubmissionState,
} from "../execution/harness.js"

export type { AgentDescriptor, AgentMode, AgentResolution } from "../workflow/validator.js"
export type {
  PermissionSummary,
  RunHarness,
  ToolAudit,
  ToolAuditEntry,
  TurnAccounting,
  UsageEstimate,
} from "../state/types.js"

/**
 * Direct single-agent harness boundary. Recovery and admission inspection are
 * mandatory; workflow-only result instructions are not part of the contract.
 */
export type NativeHarnessAdapter = Omit<HarnessAdapter, "completionInstruction" | "recoverSession" | "submissionState"> & {
  recoverSession(input: {
    ref: SessionRef
    metadata: Record<string, string>
    parent?: SessionRef
    workspace?: string
  }): Promise<SessionRecoveryState>
  submissionState(session: SessionRef, submission: SubmissionRef): Promise<SubmissionState>
}
