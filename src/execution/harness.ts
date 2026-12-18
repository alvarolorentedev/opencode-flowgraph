import { z } from "zod"
import type { PermissionSummary, RunHarness, ToolAudit, TurnAccounting, UsageEstimate } from "../state/types.js"
import type { AgentDescriptor } from "../workflow/validator.js"

export type SessionRef = string
export type SubmissionRef = string

export type ExecutionState =
  | "starting"
  | "running"
  | "succeeded"
  | "failed"
  | "interrupted"
  | "cancelled"
  | "unknown"

export type BackgroundWorkObservation =
  | { state: "none" }
  | { state: "pending"; count: number; cleanupConfirmed: boolean }
  | { state: "unknown" }

export type ExecutionSnapshot = {
  sessionRef: SessionRef
  state: ExecutionState
  /** Native submission/turn identity for the current invocation when the harness exposes one. */
  submission?: SubmissionRef
  turnID?: string
  /** Epoch ms when the harness observed the terminal state, if known. */
  finishedAt?: number
  usage?: UsageEstimate
  audit?: ToolAudit
  /** Separate native-turn accounting when one logical step uses multiple turns. */
  turnAccounting?: TurnAccounting[]
  backgroundWork?: BackgroundWorkObservation
  /** Terminal assistant text observed for direct native use; never parsed by the workflow engine. */
  summary?: string
  error?: { message: string; type?: string; retryAfterMs?: number }
  /**
   * Adapter-proven interruption facts. Absence or retryable=false never permits
   * automatic replay; the engine keeps the existing manual recovery path.
   */
  interruption?: {
    cause: "transient_provider_failure" | "provider_failure" | "cancelled" | "interrupted" | "unknown"
    retryable: boolean
    message?: string
    type?: string
    retryAfterMs?: number
  }
}

export type PendingPermissions =
  | { state: "none" }
  | { state: "pending"; items: PermissionSummary[] }
  /** The adapter cannot prove absence; the engine must block, never retry. */
  | { state: "unknown" }

export type SubmissionState = "admitted" | "not_admitted" | "unknown"

export type SessionReuseState = "reusable" | "missing" | "incompatible" | "active" | "unknown"
export type SessionRecoveryState = "created" | "missing" | "unknown"

export const HarnessCapabilitiesSchema = z
  .object({
    id: z.string().min(1).max(64),
    displayName: z.string().min(1).max(128),
    version: z.string().min(1).max(64).optional(),

    agents: z
      .object({
        discovery: z.enum(["native", "configured"]),
      })
      .strict(),

    sessions: z
      .object({
        /** Can create a grouping/root session that is not a node. */
        runScope: z.boolean(),
        /** May adopt runs stored before harness identity existed. Only OpenCode. */
        adoptLegacyRuns: z.boolean(),
        /** Can safely continue a quiescent native session on a later invocation. Default false. */
        reuse: z.boolean().optional(),
      })
      .strict(),

    results: z
      .object({
        mechanism: z.enum(["native_tool", "structured_output", "mcp_tool", "none"]),
        /** Can ask the same native session for a corrected result. */
        corrections: z.boolean(),
      })
      .strict(),

    permissions: z
      .object({
        /** Pending requests remain queryable after a process restart. */
        survivesRestart: z.boolean(),
        /** Who answers approval prompts: the harness UI, the host, or nobody. */
        approval: z.enum(["native", "host", "none"]),
      })
      .strict(),

    security: z
      .object({
        nativePermissions: z.boolean(),
        protectedPaths: z.enum(["tool_hook", "approval_hook", "best_effort", "none"]),
        backgroundWork: z.enum(["blocked", "unobservable"]),
      })
      .strict(),

    usage: z.object({ tokens: z.boolean(), cost: z.boolean() }).strict(),
    audit: z.boolean(),
  })
  .strict()
export type HarnessCapabilities = z.infer<typeof HarnessCapabilitiesSchema>

export type RunHarnessAccess =
  | { owned: true }
  | { owned: false; message: string; harness?: RunHarness }

export function runHarnessAccess(
  owner: RunHarness | undefined,
  capabilities: Pick<HarnessCapabilities, "id"> & {
    sessions: Pick<HarnessCapabilities["sessions"], "adoptLegacyRuns">
  },
): RunHarnessAccess {
  if (owner?.id === capabilities.id || (owner === undefined && capabilities.sessions.adoptLegacyRuns)) {
    return { owned: true }
  }
  return owner === undefined
    ? { owned: false, message: "run predates harness identity and cannot be resumed by this harness" }
    : {
        owned: false,
        message: `run belongs to harness "${owner.id}", not "${capabilities.id}"`,
        harness: owner,
      }
}


export interface HarnessAdapter {
  readonly capabilities: HarnessCapabilities
  /** Allocate a ref that createSession/createRunScope can safely reuse. */
  reserveSessionRef?(): SessionRef | undefined
  recoverSession?(input: { ref: SessionRef; metadata: Record<string, string>; parent?: SessionRef; workspace?: string }): Promise<SessionRecoveryState>
  /**
   * Prove whether a previously associated native session can safely accept a new
   * turn. Must never submit work. Only "reusable" permits continuation;
   * "active"/"unknown" mean no reuse and no fresh-session fallback.
   */
  resumeSession?(input: {
    ref: SessionRef
    agentRef: string
    metadata: Record<string, string>
    parent?: SessionRef
  }): Promise<SessionReuseState>

  listAgents(): Promise<AgentDescriptor[]>
  /** Re-resolve at admission time; return selectable=false with a reason if unusable. */
  resolveAgent(agentRef: string): Promise<AgentDescriptor | undefined>

  /** Optional grouping session; no node work. */
  createRunScope?(input: {
    ref?: SessionRef
    /** Optional readable fallback; adapters with native naming may ignore it. */
    title?: string
    metadata: Record<string, string>
    workspace?: string
  }): Promise<{ ref: SessionRef }>

  createSession(input: {
    ref?: SessionRef
    agentRef: string
    /** Optional readable fallback; adapters with native naming may ignore it. */
    title?: string
    metadata: Record<string, string>
    parent?: SessionRef
    workspace?: string
  }): Promise<{ ref: SessionRef }>

  /**
   * Submit one node prompt. Must resolve once the harness has accepted the
   * submission (admission proof), not when the work completes. Must throw
   * if admission cannot be confirmed.
   */
  submit(input: {
    session: SessionRef
    submission: SubmissionRef
    text: string
    metadata?: Record<string, string>
    workspace?: string
  }): Promise<void>

  /**
   * Cheap, repeatable. Must not block on completion. May lazily reattach or
   * read the native session after a restart, but must never submit work.
   */
  inspect(session: SessionRef): Promise<ExecutionSnapshot>

  /** Never return "none" if absence cannot be proven. */
  pendingPermissions(session: SessionRef): Promise<PendingPermissions>

  /** True means the interrupt was accepted. Inspect to confirm termination. */
  cancel(session: SessionRef): Promise<boolean>

  /** Optional text that tells the agent how to return a structured result. */
  completionInstruction?(input: { nodeID: string; allowedOutcomes: string[] }): string

  /** Optional; reports admission for the exact submission. Absence of proof is unknown. */
  submissionState?(session: SessionRef, submission: SubmissionRef): Promise<SubmissionState>

  /**
   * Optional native change hint. The listener only wakes the engine to inspect
   * again; it is never proof of completion or terminal state. Returns an
   * unsubscribe function that stops the underlying subscription.
   */
  observeSessionChanges?(listener: (session: SessionRef) => void): () => void

  /** Optional host cleanup (for adapters with a native runtime process). */
  close?(): Promise<void>
}
