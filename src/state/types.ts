import { z } from "zod"
import { HARD_LIMITS, NodeIdSchema, NodeResultSchema, OutcomeSchema, WorkflowIdSchema, WorkflowSchema } from "../workflow/schema.js"

export const RUN_STATUSES = [
  "running",
  "pausing",
  "paused",
  "blocked",
  "completed",
  "failed",
  "cancelled",
] as const

export const RunStatusSchema = z.enum(RUN_STATUSES)
export type RunStatus = z.infer<typeof RunStatusSchema>

export const STEP_STATUSES = ["running", "completed", "failed", "interrupted", "ambiguous", "abandoned"] as const
export const StepStatusSchema = z.enum(STEP_STATUSES)
export type StepStatus = z.infer<typeof StepStatusSchema>

export const FailureInfoSchema = z
  .object({
    code: z.string().min(1).max(80),
    message: z.string().min(1).max(1_000),
    nodeID: z.string().max(64).optional(),
    stepID: z.string().max(64).optional(),
    nativeErrorType: z.string().max(120).optional(),
  })
  .strict()
export type FailureInfo = z.infer<typeof FailureInfoSchema>

export const BlockerSchema = z
  .object({
    type: z.enum([
      "permission",
      "ambiguous_node",
      "node_interrupted",
      "missing_report",
      "host_unloaded",
      "recovery",
      "human_input",
    ]),
    message: z.string().min(1).max(1_000),
    since: z.number().int().nonnegative(),
    nodeID: z.string().max(64).optional(),
    stepID: z.string().max(64).optional(),
    outcomes: z.array(OutcomeSchema).max(HARD_LIMITS.maxRoutesPerNode).optional(),
  })
  .strict()
export type Blocker = z.infer<typeof BlockerSchema>

export const StopIntentSchema = z.enum(["user_cancel", "user_pause", "engine_timeout", "recovery", "shutdown"])
export type StopIntent = z.infer<typeof StopIntentSchema>

/**
 * Bounded, redacted evidence for an interrupted execution. Core owns the policy
 * fields; adapters only provide native facts through ExecutionSnapshot.
 */
export const InterruptionDiagnosticSchema = z
  .object({
    cause: z.enum([
      "user_cancel",
      "user_pause",
      "engine_timeout",
      "transient_provider_failure",
      "provider_failure",
      "unexpected_interruption",
      "host_restart",
      "unknown",
    ]),
    confidence: z.enum(["confirmed", "inferred", "unknown"]),
    source: z.enum(["engine", "adapter"]),
    message: z.string().max(1_000).optional(),
    nativeErrorType: z.string().max(120).optional(),
    retryAfterMs: z.number().int().nonnegative().optional(),
    detectedAt: z.number().int().nonnegative(),
    durationMs: z.number().int().nonnegative().optional(),
    sessionID: z.string().max(128).optional(),
    submission: z.string().max(128).optional(),
    stop: z
      .object({
        intent: StopIntentSchema.optional(),
        requestedAt: z.number().int().nonnegative().optional(),
        accepted: z.boolean().optional(),
      })
      .strict()
      .optional(),
    permissions: z.enum(["none", "pending", "unknown"]),
    cleanup: z.enum(["none", "confirmed", "unconfirmed", "unknown"]),
    replay: z.enum(["safe", "unsafe", "unknown"]),
    recovery: z
      .object({
        mode: z.enum(["automatic", "manual", "none"]),
        status: z.enum(["scheduled", "blocked", "completed"]),
        attempts: z.number().int().nonnegative(),
        maxAttempts: z.number().int().nonnegative(),
        nextRetryAt: z.number().int().nonnegative().optional(),
        nextAction: z.string().max(500),
      })
      .strict(),
  })
  .strict()
export type InterruptionDiagnostic = z.infer<typeof InterruptionDiagnosticSchema>

export const ReviewGateSchema = z
  .object({
    gateID: z.string().min(1).max(64),
    type: z.enum(["content", "commit"]),
    content: z.string().min(1).max(HARD_LIMITS.maxTextResultBytes).optional(),
  })
  .strict()
export type ReviewGate = z.infer<typeof ReviewGateSchema>

export const PermissionSummarySchema = z
  .object({
    requestID: z.string().min(1).max(128),
    action: z.string().min(1).max(120),
    resources: z.array(z.string().max(500)).max(20),
    message: z.string().max(500).optional(),
  })
  .strict()
export type PermissionSummary = z.infer<typeof PermissionSummarySchema>

export const UsageEstimateSchema = z
  .object({
    input: z.number().nonnegative().default(0),
    output: z.number().nonnegative().default(0),
    reasoning: z.number().nonnegative().default(0),
    cacheRead: z.number().nonnegative().default(0),
    cacheWrite: z.number().nonnegative().default(0),
    costUSD: z.number().nonnegative().default(0),
    estimated: z.literal(true).default(true),
    enforced: z.literal(false).default(false),
    source: z.literal("provider_reported").default("provider_reported"),
    /** False means the numeric fields are only a partial observation. Absent is legacy/unknown. */
    complete: z.boolean().optional(),
  })
  .strict()
export type UsageEstimate = z.infer<typeof UsageEstimateSchema>

export const ToolAuditEntrySchema = z
  .object({
    name: z.string().min(1).max(120),
    status: z.enum(["completed", "error", "running"]),
    at: z.number().int().nonnegative(),
    mutating: z.boolean().default(false),
    /** Native tool/item identity when the harness exposes one; used for idempotent audit merge. */
    nativeID: z.string().min(1).max(128).optional(),
  })
  .strict()
export type ToolAuditEntry = z.infer<typeof ToolAuditEntrySchema>

export const ToolAuditSchema = z
  .object({
    toolCalls: z.array(ToolAuditEntrySchema).max(200).default([]),
    mutatingToolCalls: z.number().int().nonnegative().default(0),
  })
  .strict()
export type ToolAudit = z.infer<typeof ToolAuditSchema>

export const TurnAccountingSchema = z
  .object({
    turnID: z.string().min(1).max(128),
    usage: UsageEstimateSchema,
    audit: ToolAuditSchema,
  })
  .strict()
export type TurnAccounting = z.infer<typeof TurnAccountingSchema>

export const EvidenceReportSchema = z
  .object({
    outcome: z.string().min(1).max(32),
    summary: z.string().min(1).max(4_000),
    feedback: z.string().max(4_000).default(""),
    evidence: z
      .array(
        z
          .object({
            kind: z.enum(["file", "command", "url", "note"]),
            value: z.string().min(1).max(1_024),
          })
          .strict(),
      )
      .max(20)
      .default([]),
  })
  .strict()
export type EvidenceReport = z.infer<typeof EvidenceReportSchema>

const stepLocation = {
  workflowID: WorkflowIdSchema.optional(),
  callPath: z.array(NodeIdSchema).max(HARD_LIMITS.maxWorkflows).optional(),
}

export const StepSummarySchema = z
  .object({
    ...stepLocation,
    stepID: z.string().min(1).max(64),
    seq: z.number().int().positive(),
    nodeID: z.string().min(1).max(64),
    outcome: z.string().max(32).optional(),
    status: StepStatusSchema,
    sessionID: z.string().min(1).max(128),
    startedAt: z.number().int().nonnegative(),
    completedAt: z.number().int().nonnegative().optional(),
    interruption: InterruptionDiagnosticSchema.optional(),
  })
  .strict()
export type StepSummary = z.infer<typeof StepSummarySchema>

export const ActiveStepSchema = z
  .object({
    ...stepLocation,
    stepID: z.string().min(1).max(64),
    stepIndex: z.number().int().positive(),
    attempt: z.number().int().positive(),
    nodeID: z.string().min(1).max(64),
    agentID: z.string().min(1).max(128),
    sessionID: z.string().min(1).max(128),
    promptMessageID: z.string().min(1).max(128),
    phase: z.enum(["prepared", "creating", "session_created", "ready", "prompting", "prompted", "completed", "failed", "ambiguous"]),
    startedAt: z.number().int().nonnegative(),
    promptedAt: z.number().int().nonnegative().optional(),
    submittingAt: z.number().int().nonnegative().optional(),
    stopRequestedAt: z.number().int().nonnegative().optional(),
    stopIntent: StopIntentSchema.optional(),
    retryAuthorized: z.literal(true).optional(),
    permissionWaitMs: z.number().int().nonnegative().optional(),
    resultAttempts: z.number().int().nonnegative().default(0),
  })
  .strict()
export type ActiveStep = z.infer<typeof ActiveStepSchema>

export const ProjectIdentitySchema = z
  .object({
    id: z.string().min(1).max(128),
    canonical: z.string().min(1).max(4_096),
    directory: z.string().min(1).max(4_096),
  })
  .strict()
export type ProjectIdentity = z.infer<typeof ProjectIdentitySchema>

export const OwnerSchema = z
  .object({
    instanceID: z.string().min(1).max(128),
    hostname: z.string().min(1).max(255),
    pid: z.number().int().positive(),
  })
  .strict()
export type Owner = z.infer<typeof OwnerSchema>

export const RecoveryInfoSchema = z
  .object({
    attempts: z.number().int().nonnegative().default(0),
    lastAttemptAt: z.number().int().nonnegative().optional(),
    reason: z.string().max(500).optional(),
  })
  .strict()
export type RecoveryInfo = z.infer<typeof RecoveryInfoSchema>

const RepeatSchema = z.object({ key: z.string().max(164), count: z.number().int().positive() }).strict()
const HandoffSchema = z.array(z.string().max(64)).max(HARD_LIMITS.maxRoutesPerNode)
const BranchSchema = z.object({
  id: z.string(),
  workflowID: WorkflowIdSchema,
  nodeID: z.string().min(1).max(64),
  calls: z.array(z.object({
    workflowID: WorkflowIdSchema, nodeID: NodeIdSchema, previous: HandoffSchema, repeat: RepeatSchema.optional(),
  }).strict())
    .max(HARD_LIMITS.maxWorkflows),
  join: z.object({ id: z.string(), index: z.number().int().nonnegative() }).strict().optional(),
  previous: HandoffSchema,
  joined: z.boolean().optional(),
  repeat: RepeatSchema.optional(),
  active: ActiveStepSchema.optional(),
  blocker: BlockerSchema.optional(),
  permissions: z.array(PermissionSummarySchema).max(50).optional(),
    retryAt: z.number().int().nonnegative().optional(),
    /** True when the scheduled recovery already consumed its durable attempt budget. */
    retryConsumed: z.literal(true).optional(),
}).strict()
export type Branch = z.infer<typeof BranchSchema>

const ExecutionSchema = z.object({
  branches: z.array(BranchSchema).max(HARD_LIMITS.maxSteps),
  joins: z.record(z.string(), z.object({
    target: NodeIdSchema,
    continuation: BranchSchema,
    arrivals: z.array(z.string().max(64).nullable()).min(2).max(HARD_LIMITS.maxRoutesPerNode),
  }).strict()),
  enteredForks: z.array(NodeIdSchema).max(HARD_LIMITS.maxNodes),
  nextFork: z.number().int().positive(),
  nextStep: z.number().int().positive(),
}).strict()

export const MAX_RUN_PERMISSIONS = HARD_LIMITS.maxSteps * 50

export const MemoryContextIDSchema = z
  .string()
  .min(1)
  .max(256)
  .refine((value) => !/[\u0000-\u001f\u007f]/u.test(value), "memoryContextID cannot contain control characters")
  .refine((value) => new TextEncoder().encode(value).length <= 256, "memoryContextID exceeds 256 bytes")
export type MemoryContextID = z.infer<typeof MemoryContextIDSchema>

export const RunRecordSchema = z
  .object({
    schemaVersion: z.literal(1),
    runID: z.string().min(1).max(64),
    workflowID: z.string().min(1).max(64),
    requestID: z.string().min(1).max(128),
    requestHash: z.string().length(64),
    /** Opaque trusted caller-supplied task context identity. Absent means run-local only. */
    memoryContextID: MemoryContextIDSchema.optional(),

    project: ProjectIdentitySchema,
    workflowHash: z.string().length(64),
    workflowSnapshot: WorkflowSchema,
    workflowDependencies: z.record(WorkflowIdSchema, z.object({
      definition: WorkflowSchema,
      hash: z.string().length(64),
    }).strict()).optional(),
    execution: ExecutionSchema.optional(),
    sourceYamlKey: z.string().min(1).max(512),

    objective: z.string().min(1),
    status: RunStatusSchema,
    revision: z.number().int().nonnegative(),

    createdAt: z.number().int().nonnegative(),
    updatedAt: z.number().int().nonnegative(),
    startedAt: z.number().int().nonnegative(),
    deadlineAt: z.number().int().nonnegative(),
    waitingSince: z.number().int().nonnegative().optional(),
    waitedMs: z.number().int().nonnegative().optional(),
    recoveryExtensionMs: z.number().int().nonnegative().optional(),
    completedAt: z.number().int().nonnegative().optional(),

    runSessionID: z.string().min(1).max(128).nullable(),
    pendingRunSessionID: z.string().min(1).max(128).optional(),
    currentNode: z.string().max(64).nullable(),
    nextNode: z.string().max(64).nullable(),
    stepCount: z.number().int().nonnegative(),
    maxSteps: z.number().int().positive(),

    activeStep: ActiveStepSchema.nullable(),
    lastStep: StepSummarySchema.nullable(),
    steps: z.array(StepSummarySchema).max(500),

    blocker: BlockerSchema.nullable(),
    pendingPermissions: z.array(PermissionSummarySchema).max(MAX_RUN_PERMISSIONS).default([]),
    failure: FailureInfoSchema.nullable(),
    pause: z
      .object({
        reason: z.enum(["user", "route", "no_progress"]),
        requestedAt: z.number().int().nonnegative(),
      })
      .strict()
      .nullable(),
    cancel: z
      .object({
        requestedAt: z.number().int().nonnegative(),
        interruptAccepted: z.boolean(),
        /** True only when native execution was re-inspected and confirmed stopped. */
        nativeStopConfirmed: z.boolean().optional(),
      })
      .strict()
      .nullable(),

    usage: UsageEstimateSchema,
    audit: ToolAuditSchema,

    owner: OwnerSchema,
    recovery: RecoveryInfoSchema,
    recentControlRequests: z.record(z.string(), z.object({
      operation: z.string().max(32),
      at: z.number().int().nonnegative(),
      revision: z.number().int().nonnegative(),
    }).strict()).default({}),
  })
  .strict()
export type RunRecord = z.infer<typeof RunRecordSchema>

export const StepRecordSchema = z
  .object({
    ...stepLocation,
    schemaVersion: z.literal(1),
    runID: z.string().min(1).max(64),
    stepID: z.string().min(1).max(64),
    seq: z.number().int().positive(),
    nodeID: z.string().min(1).max(64),
    agentID: z.string().min(1).max(128),
    sessionID: z.string().min(1).max(128),
    promptMessageID: z.string().min(1).max(128),
    attempt: z.number().int().positive(),
    status: StepStatusSchema,
    nativeOutcome: z.enum(["succeeded", "failed", "interrupted"]).optional(),
    result: NodeResultSchema.optional(),
    audit: ToolAuditSchema,
    usage: UsageEstimateSchema,
    /** Per-native-turn accounting for transports such as same-thread result correction. */
    turnAccounting: z.array(TurnAccountingSchema).max(8).optional(),
    error: FailureInfoSchema.optional(),
    interruption: InterruptionDiagnosticSchema.optional(),
    startedAt: z.number().int().nonnegative(),
    completedAt: z.number().int().nonnegative().optional(),
  })
  .strict()
export type StepRecord = z.infer<typeof StepRecordSchema>

export const ReportRecordSchema = z
  .object({
    schemaVersion: z.literal(1),
    runID: z.string().min(1).max(64),
    stepID: z.string().min(1).max(64),
    sessionID: z.string().min(1).max(128),
    messageID: z.string().min(1).max(128),
    toolCallID: z.string().min(1).max(128),
    result: NodeResultSchema,
    reportedAt: z.number().int().nonnegative(),
    attempt: z.number().int().positive(),
  })
  .strict()
export type ReportRecord = z.infer<typeof ReportRecordSchema>

export const RunHarnessSchema = z
  .object({
    id: z.string().min(1).max(64),
    version: z.string().min(1).max(64).optional(),
  })
  .strict()
export type RunHarness = z.infer<typeof RunHarnessSchema>

/**
 * Sidecar for the opaque task context identity. Kept out of RunRecord so an
 * older binary with a strict RunRecord schema can still read the run.
 */
export const RunContextSchema = z
  .object({
    schemaVersion: z.literal(1),
    contextID: z.string().min(1).max(128),
  })
  .strict()
export type RunContext = z.infer<typeof RunContextSchema>

export const SessionAssociationSchema = z
  .object({
    schemaVersion: z.literal(1),
    scope: z.string().min(1).max(160),
    project: ProjectIdentitySchema,
    harnessID: z.string().min(1).max(64),
    workflowID: WorkflowIdSchema,
    callPath: z.array(NodeIdSchema).max(HARD_LIMITS.maxWorkflows),
    nodeID: z.string().min(1).max(64),
    agentID: z.string().min(1).max(128),
    sessionRef: z.string().min(1).max(128),
    continuityKey: z.string().min(1).max(128),
    lastRunID: z.string().min(1).max(64),
    lastStepID: z.string().min(1).max(64),
    lastPromptMessageID: z.string().min(1).max(128),
    createdAt: z.number().int().nonnegative(),
    updatedAt: z.number().int().nonnegative(),
  })
  .strict()
export type SessionAssociation = z.infer<typeof SessionAssociationSchema>

export const RetiredContextSchema = z
  .object({
    schemaVersion: z.literal(1),
    retiredAt: z.number().int().nonnegative(),
  })
  .strict()
export type RetiredContext = z.infer<typeof RetiredContextSchema>

/**
 * Sidecar marker for an active step waiting on a shared native session. Kept
 * out of RunRecord so the persisted run layout stays unchanged.
 */
export const ReuseWaitSchema = z
  .object({
    schemaVersion: z.literal(1),
    stepID: z.string().min(1).max(64),
    sessionID: z.string().min(1).max(128),
    promptMessageID: z.string().min(1).max(128),
    at: z.number().int().nonnegative(),
  })
  .strict()
export type ReuseWait = z.infer<typeof ReuseWaitSchema>

export const RunSummarySchema = z
  .object({
    runID: z.string().min(1).max(64),
    workflowID: z.string().min(1).max(64),
    /** The client idempotency identity, stable across restarts and process crashes. */
    requestID: z.string().min(1).max(128),
    project: ProjectIdentitySchema,
    objective: z.string().min(1),
    status: RunStatusSchema,
    revision: z.number().int().nonnegative(),
    currentNode: z.string().max(64).nullable(),
    nextNode: z.string().max(64).nullable(),
    stepCount: z.number().int().nonnegative(),
    maxSteps: z.number().int().positive(),
    createdAt: z.number().int().nonnegative(),
    updatedAt: z.number().int().nonnegative(),
    completedAt: z.number().int().nonnegative().optional(),
    runSessionID: z.string().min(1).max(128).nullable(),
    blocker: BlockerSchema.nullable(),
    failure: FailureInfoSchema.nullable(),
    usage: UsageEstimateSchema,
    /** Present only when the run belongs to a different harness. */
    harness: RunHarnessSchema.optional(),
    /** Present only when the active adapter does not own the run. */
    readOnly: z.literal(true).optional(),
  })
  .strict()
export type RunSummary = z.infer<typeof RunSummarySchema>

export const RunDetailSchema = z
  .object({
    run: RunRecordSchema,
    currentStep: StepRecordSchema.nullable(),
    currentSteps: z.array(StepRecordSchema).optional(),
    blockers: z.array(BlockerSchema.extend({ review: ReviewGateSchema.optional() })).optional(),
    pendingPermissions: z.array(PermissionSummarySchema),
    mermaid: z.string(),
    resumable: z.boolean(),
    executionElapsedMs: z.number().int().nonnegative().optional(),
    executionBudgetMs: z.number().int().nonnegative().optional(),
    recoveryRequiresConfirmation: z.literal(true).optional(),
    /** Present only when the run belongs to a different harness. */
    harness: RunHarnessSchema.optional(),
    /** Present only when the active adapter does not own the run. */
    readOnly: z.literal(true).optional(),
  })
  .strict()
export type RunDetail = z.infer<typeof RunDetailSchema>

export function summaryOf(run: RunRecord): RunSummary {
  return {
    runID: run.runID,
    workflowID: run.workflowID,
    requestID: run.requestID,
    project: run.project,
    objective: run.objective,
    status: run.status,
    revision: run.revision,
    currentNode: run.currentNode,
    nextNode: run.nextNode,
    stepCount: run.stepCount,
    maxSteps: run.maxSteps,
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
    ...(run.completedAt === undefined ? {} : { completedAt: run.completedAt }),
    runSessionID: run.runSessionID,
    blocker: run.blocker,
    failure: run.failure,
    usage: run.usage,
  }
}
