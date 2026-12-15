import { KeyedMutex } from "../util/mutex.js"
import { normalizeRunRecord } from "../execution/checkpoint.js"
import { StorageKeys } from "./keys.js"
import {
  RetiredContextSchema,
  ReuseWaitSchema,
  RunContextSchema,
  RunHarnessSchema,
  RunRecordSchema,
  SessionAssociationSchema,
  StepRecordSchema,
  ReportRecordSchema,
  type RetiredContext,
  type ReuseWait,
  type RunContext,
  type RunHarness,
  type RunRecord,
  type SessionAssociation,
  type StepRecord,
  type ReportRecord,
} from "./types.js"
import {
  sessionAssociationHash,
  sessionAssociationIdentity,
  sessionAssociationKey,
  type SessionAssociationIdentity,
} from "./associations.js"
// Session associations are derived from their identity tuple; reads verify that
// the stored record still hashes to the requested key.

export { RunHarnessSchema } from "./types.js"

export type JsonValue =
  | null
  | boolean
  | number
  | string
  | JsonValue[]
  | { [key: string]: JsonValue }

export type StorageScanResult = {
  entries: ReadonlyArray<{ key: string; value: unknown }>
  next?: string
}

export interface StoragePort {
  get(key: string): Promise<unknown>
  set(key: string, value: JsonValue): Promise<void>
  remove(key: string): Promise<void>
  scan(options: { prefix: string; after?: string; limit?: number }): Promise<StorageScanResult>
}

export class StateCorruptionError extends Error {
  constructor(
    readonly key: string,
    message: string,
  ) {
    super(message)
    this.name = "StateCorruptionError"
  }
}

function jsonClone<T>(value: T): JsonValue {
  return JSON.parse(JSON.stringify(value)) as JsonValue
}

export class WorkflowStore {
  private readonly mutex = new KeyedMutex()

  constructor(
    private readonly storage: StoragePort,
    private readonly now: () => number = Date.now,
  ) {}

  private async readSchema<T>(
    key: string,
    schema: { safeParse(value: unknown): { success: true; data: T } | { success: false } },
  ): Promise<T | undefined> {
    const value = await this.storage.get(key)
    if (value === undefined) return undefined
    const parsed = schema.safeParse(value)
    if (!parsed.success) throw new StateCorruptionError(key, `stored record at ${key} is invalid`)
    return parsed.data
  }

  async getRun(projectID: string, runID: string): Promise<RunRecord | undefined> {
    const run = await this.readSchema(StorageKeys.run(projectID, runID), RunRecordSchema)
    return run === undefined ? undefined : normalizeRunRecord(run)
  }

  async getRunHarness(projectID: string, runID: string): Promise<RunHarness | undefined> {
    return this.readSchema(StorageKeys.runHarness(projectID, runID), RunHarnessSchema)
  }

  async putRunHarness(projectID: string, runID: string, value: RunHarness): Promise<RunHarness> {
    const parsed = RunHarnessSchema.parse(value)
    await this.storage.set(StorageKeys.runHarness(projectID, runID), jsonClone(parsed))
    return parsed
  }

  async removeRunHarness(projectID: string, runID: string): Promise<void> {
    await this.storage.remove(StorageKeys.runHarness(projectID, runID))
  }

  async getRunContext(projectID: string, runID: string): Promise<RunContext | undefined> {
    return this.readSchema(StorageKeys.runContext(projectID, runID), RunContextSchema)
  }

  async putRunContext(projectID: string, runID: string, value: RunContext): Promise<RunContext> {
    const parsed = RunContextSchema.parse(value)
    await this.storage.set(StorageKeys.runContext(projectID, runID), jsonClone(parsed))
    return parsed
  }

  async getReuseWait(projectID: string, runID: string, stepID: string): Promise<ReuseWait | undefined> {
    return this.readSchema(StorageKeys.runReuse(projectID, runID, stepID), ReuseWaitSchema)
  }

  async putReuseWait(projectID: string, runID: string, value: ReuseWait): Promise<ReuseWait> {
    const parsed = ReuseWaitSchema.parse(value)
    await this.storage.set(StorageKeys.runReuse(projectID, runID, parsed.stepID), jsonClone(parsed))
    return parsed
  }

  async removeReuseWait(projectID: string, runID: string, stepID: string): Promise<void> {
    await this.storage.remove(StorageKeys.runReuse(projectID, runID, stepID))
  }

  async getSessionAssociation(identity: SessionAssociationIdentity): Promise<SessionAssociation | undefined> {
    const key = sessionAssociationKey(identity)
    const record = await this.readSchema(key, SessionAssociationSchema)
    if (record === undefined) return undefined
    if (sessionAssociationKey(sessionAssociationIdentity(record)) !== key ||
        sessionAssociationHash(sessionAssociationIdentity(record)) !== sessionAssociationHash(identity)) {
      throw new StateCorruptionError(key, `stored session association at ${key} does not match its key`)
    }
    return record
  }

  async putSessionAssociation(record: SessionAssociation): Promise<SessionAssociation> {
    const parsed = SessionAssociationSchema.parse(record)
    const key = sessionAssociationKey(sessionAssociationIdentity(parsed))
    await this.storage.set(key, jsonClone(parsed))
    return parsed
  }

  async isContextRetired(projectID: string, contextHash: string): Promise<boolean> {
    return (await this.readSchema(StorageKeys.retiredContext(projectID, contextHash), RetiredContextSchema)) !== undefined
  }

  /** Idempotently removes only this project's associations for the context and tombstones it. */
  async retireContext(projectID: string, contextHash: string, retiredAt: number): Promise<RetiredContext> {
    return this.mutex.run(`retired-context:${projectID}:${contextHash}`, async () => {
      const scope = `context:${contextHash}`
      const prefix = StorageKeys.sessionAssociationScopePrefix(projectID, scope)
      const keys: string[] = []
      let after: string | undefined
      for (;;) {
        const page = await this.storage.scan({ prefix, ...(after === undefined ? {} : { after }), limit: 500 })
        for (const entry of page.entries) keys.push(entry.key)
        if (page.next === undefined || page.entries.length === 0) break
        after = page.next
      }
      for (const key of keys) await this.storage.remove(key)
      const tombstone: RetiredContext = { schemaVersion: 1, retiredAt }
      await this.storage.set(StorageKeys.retiredContext(projectID, contextHash), jsonClone(tombstone))
      return tombstone
    })
  }

  async createRun(run: RunRecord): Promise<RunRecord> {
    return this.mutex.run(`run:${run.runID}`, async () => {
      const key = StorageKeys.run(run.project.id, run.runID)
      const existing = await this.readSchema(key, RunRecordSchema)
      if (existing) return normalizeRunRecord(existing)
      const parsed = RunRecordSchema.parse(run)
      await this.storage.set(key, jsonClone(parsed))
      return normalizeRunRecord(parsed)
    })
  }

  async mutateRun(
    projectID: string,
    runID: string,
    expectedRevision: number | null,
    mutate: (run: RunRecord) => RunRecord | void,
  ): Promise<RunRecord> {
    return this.mutex.run(`run:${runID}`, async () => {
      const key = StorageKeys.run(projectID, runID)
      const current = await this.readSchema(key, RunRecordSchema)
      if (!current) throw new StateCorruptionError(key, `run ${runID} does not exist`)
      const normalized = normalizeRunRecord(current)
      if (expectedRevision !== null && normalized.revision !== expectedRevision) {
        throw new RevisionConflictError(normalized.revision)
      }
      const draft = structuredClone(normalized)
      const result = mutate(draft) ?? draft
      result.revision = normalized.revision + 1
      result.updatedAt = this.now()
      const parsed = RunRecordSchema.parse(normalizeRunRecord(result))
      await this.storage.set(key, jsonClone(parsed))
      return parsed
    })
  }

  async putRun(run: RunRecord): Promise<RunRecord> {
    const parsed = RunRecordSchema.parse(normalizeRunRecord(run))
    await this.storage.set(StorageKeys.run(parsed.project.id, parsed.runID), jsonClone(parsed))
    return parsed
  }

  /**
   * Reads every run under one project key. Pagination makes the inventory
   * complete even when the storage backend pages below the run cap, which is
   * what lets a request lookup prove absence instead of guessing.
   */
  async listAllRuns(projectID: string): Promise<RunRecord[]> {
    const prefix = StorageKeys.runsPrefix(projectID)
    const runs: RunRecord[] = []
    let after: string | undefined
    for (;;) {
      const page = await this.storage.scan({ prefix, ...(after === undefined ? {} : { after }), limit: 500 })
      for (const entry of page.entries) {
        const parsed = RunRecordSchema.safeParse(entry.value)
        if (!parsed.success) throw new StateCorruptionError(entry.key, `stored run at ${entry.key} is invalid`)
        runs.push(normalizeRunRecord(parsed.data))
      }
      if (page.next === undefined || page.entries.length === 0) break
      after = page.next
    }
    return runs.sort((a, b) => b.createdAt - a.createdAt || b.runID.localeCompare(a.runID))
  }

  async listRuns(projectID: string, limit = 500): Promise<RunRecord[]> {
    return (await this.listAllRuns(projectID)).slice(0, Math.max(1, Math.min(limit, 500)))
  }

  async getStep(projectID: string, runID: string, stepID: string): Promise<StepRecord | undefined> {
    return this.readSchema(StorageKeys.step(projectID, runID, stepID), StepRecordSchema)
  }

  async putStep(projectID: string, step: StepRecord): Promise<StepRecord> {
    const parsed = StepRecordSchema.parse(step)
    await this.storage.set(StorageKeys.step(projectID, parsed.runID, parsed.stepID), jsonClone(parsed))
    return parsed
  }

  async listSteps(projectID: string, runID: string): Promise<StepRecord[]> {
    const entries = await this.storage.scan({
      prefix: StorageKeys.stepsPrefix(projectID, runID),
      limit: 500,
    })
    const steps: StepRecord[] = []
    for (const entry of entries.entries) {
      const parsed = StepRecordSchema.safeParse(entry.value)
      if (!parsed.success) throw new StateCorruptionError(entry.key, `stored step at ${entry.key} is invalid`)
      steps.push(parsed.data)
    }
    return steps.sort((a, b) => a.seq - b.seq)
  }

  async getReport(projectID: string, runID: string, stepID: string): Promise<ReportRecord | undefined> {
    return this.readSchema(StorageKeys.report(projectID, runID, stepID), ReportRecordSchema)
  }

  /**
   * Persists the first valid report for a step and never overwrites it.
   * In-process serialization makes the read/write canonical check race-free for
   * one server; the storage backend has no distributed compare-and-swap.
   */
  async putReportOnce(projectID: string, report: ReportRecord): Promise<{ report: ReportRecord; created: boolean }> {
    const parsed = ReportRecordSchema.parse(report)
    return this.mutex.run(`report:${parsed.runID}:${parsed.stepID}`, async () => {
      const key = StorageKeys.report(projectID, parsed.runID, parsed.stepID)
      const existing = await this.readSchema(key, ReportRecordSchema)
      if (existing) return { report: existing, created: false }
      await this.storage.set(key, jsonClone(parsed))
      return { report: parsed, created: true }
    })
  }

  async putSource(projectID: string, runID: string, source: string): Promise<void> {
    await this.storage.set(StorageKeys.source(projectID, runID), source)
  }

  async removeSource(projectID: string, runID: string): Promise<void> {
    await this.storage.remove(StorageKeys.source(projectID, runID))
  }

  async getSource(projectID: string, runID: string): Promise<string | undefined> {
    const value = await this.storage.get(StorageKeys.source(projectID, runID))
    return typeof value === "string" ? value : undefined
  }

  async putBackup(projectID: string, workflowID: string, hash: string, source: string): Promise<void> {
    await this.storage.set(StorageKeys.backup(projectID, workflowID, hash), source)
  }

  async getIdempotency(projectID: string, requestHash: string): Promise<string | undefined> {
    const value = await this.storage.get(StorageKeys.idem(projectID, requestHash))
    return typeof value === "string" ? value : undefined
  }

  async setIdempotency(projectID: string, requestHash: string, runID: string): Promise<void> {
    await this.storage.set(StorageKeys.idem(projectID, requestHash), runID)
  }

  async removeIdempotency(projectID: string, requestHash: string): Promise<void> {
    await this.storage.remove(StorageKeys.idem(projectID, requestHash))
  }

  async getLease(projectID: string): Promise<unknown> {
    return this.storage.get(StorageKeys.lease(projectID))
  }

  async setLease(projectID: string, value: JsonValue): Promise<void> {
    await this.storage.set(StorageKeys.lease(projectID), value)
  }

  async removeLease(projectID: string): Promise<void> {
    await this.storage.remove(StorageKeys.lease(projectID))
  }
}

export class RevisionConflictError extends Error {
  constructor(readonly currentRevision: number) {
    super(`stale revision; current revision is ${currentRevision}`)
    this.name = "RevisionConflictError"
  }
}
