import { execFile } from "node:child_process"
import {
  MEMORY_LIMITS,
  createMemoryStore,
  type MemoryEntry,
  type MemoryEntryInput,
  type MemoryEntryPatch,
  type MemoryEntryView,
  type MemoryListOptions,
  type MemoryProvenanceInput,
  type MemorySaveOptions,
  type MemoryScope,
  type MemorySearchOptions,
  type MemoryStore,
  type MemoryStoragePort,
  type MemoryUpdateOptions,
} from "../memory/index.js"
import type { StoragePort } from "../state/store.js"
import type { ProjectIdentity, RunRecord, StepRecord } from "../state/types.js"
import { errorMessage } from "../util/redact.js"
import { sha256 } from "../util/hash.js"

export type MemoryRevisionProvider = () => string | undefined | Promise<string | undefined>

export type WorkflowMemoryOptions = {
  harnessID: string
  storage: StoragePort
  now?: () => number
  revision?: MemoryRevisionProvider
  idFactory?: () => string
  maxEntriesPerContext?: number
  maxEntryAgeMs?: number
  maxContextAgeMs?: number
  maxContexts?: number
}

function toMemoryStorage(storage: StoragePort): MemoryStoragePort {
  return {
    get: (key) => storage.get(key),
    set: (key, value) => storage.set(key, value as never),
    remove: (key) => storage.remove(key),
    scan: async (options) => storage.scan(options),
  }
}

function truncateBytes(value: string, maxBytes: number): string {
  if (Buffer.byteLength(value, "utf8") <= maxBytes) return value
  let result = ""
  for (const char of value) {
    if (Buffer.byteLength(result + char, "utf8") > maxBytes - 12) break
    result += char
  }
  return `${result}[truncated]`.slice(0, maxBytes)
}

function gitRevision(directory: string): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile(
      "git",
      ["-C", directory, "rev-parse", "HEAD"],
      { timeout: 2_000, encoding: "utf8", maxBuffer: 1_024 },
      (error, stdout) => {
        if (error) {
          resolve(undefined)
          return
        }
        const value = String(stdout).trim()
        resolve(value.length > 0 && value.length <= MEMORY_LIMITS.maxRevisionChars && !/[\u0000-\u001f\u007f]/u.test(value) ? value : undefined)
      },
    )
  })
}

function reportBody(result: NonNullable<StepRecord["result"]>): string {
  const feedback = result.feedback.trim()
  const body = feedback.length === 0 ? result.summary : `${result.summary}\n\nFeedback: ${feedback}`
  return truncateBytes(body, MEMORY_LIMITS.maxBodyBytes)
}

/**
 * Flowgraph integration over the standalone memory module. The module owns
 * validation, bounded storage and lexical search; this class maps run/project
 * identity to an isolated scope and captures canonical report evidence.
 */
export class WorkflowMemory {
  private readonly store: MemoryStore
  private readonly harnessID: string
  private readonly clock: () => number
  private readonly revision: MemoryRevisionProvider

  constructor(options: WorkflowMemoryOptions) {
    this.harnessID = options.harnessID
    this.clock = options.now ?? Date.now
    this.revision = options.revision ?? (async () => undefined)
    this.store = createMemoryStore({
      storage: toMemoryStorage(options.storage),
      ...(options.now === undefined ? {} : { now: options.now }),
      ...(options.idFactory === undefined ? {} : { idFactory: options.idFactory }),
      ...(options.maxEntriesPerContext === undefined ? {} : { maxEntriesPerContext: options.maxEntriesPerContext }),
      ...(options.maxEntryAgeMs === undefined ? {} : { maxEntryAgeMs: options.maxEntryAgeMs }),
      ...(options.maxContextAgeMs === undefined ? {} : { maxContextAgeMs: options.maxContextAgeMs }),
      ...(options.maxContexts === undefined ? {} : { maxContexts: options.maxContexts }),
    })
  }

  static gitRevision(directory: string): MemoryRevisionProvider {
    return () => gitRevision(directory)
  }

  now(): number {
    return this.clock()
  }

  workspace(project: ProjectIdentity): string {
    return JSON.stringify([this.harnessID, project.id, project.canonical])
  }

  scope(run: Pick<RunRecord, "runID" | "project" | "memoryContextID">): MemoryScope {
    return {
      workspace: this.workspace(run.project),
      context: run.memoryContextID === undefined ? `run:${run.runID}` : `shared:${run.memoryContextID}`,
    }
  }

  async currentRevision(): Promise<string | undefined> {
    try {
      const value = await this.revision()
      if (typeof value !== "string" || value.length === 0 || value.length > MEMORY_LIMITS.maxRevisionChars) return undefined
      return /[\u0000-\u001f\u007f]/u.test(value) ? undefined : value
    } catch {
      return undefined
    }
  }

  async provenanceFor(
    run: Pick<RunRecord, "runID" | "project" | "memoryContextID">,
    input: { author: string; stepID?: string; nodeID?: string; observedAt?: number },
  ): Promise<MemoryProvenanceInput> {
    const observedRevision = await this.currentRevision()
    return {
      author: input.author,
      runID: run.runID,
      ...(input.stepID === undefined ? {} : { stepID: input.stepID }),
      ...(input.nodeID === undefined ? {} : { nodeID: input.nodeID }),
      ...(observedRevision === undefined ? {} : { observedRevision }),
      observedAt: input.observedAt ?? this.clock(),
    }
  }

  async save(
    run: Pick<RunRecord, "runID" | "project" | "memoryContextID">,
    input: MemoryEntryInput,
    provenance: MemoryProvenanceInput,
    options?: MemorySaveOptions,
  ): Promise<MemoryEntry> {
    return this.store.save(this.scope(run), input, provenance, options)
  }

  async update(
    run: Pick<RunRecord, "runID" | "project" | "memoryContextID">,
    id: string,
    patch: MemoryEntryPatch,
    provenance: MemoryProvenanceInput,
    options?: MemoryUpdateOptions,
  ): Promise<MemoryEntry> {
    return this.store.update(this.scope(run), id, patch, provenance, options)
  }

  async get(
    run: Pick<RunRecord, "runID" | "project" | "memoryContextID">,
    id: string,
  ): Promise<MemoryEntryView | undefined> {
    const currentRevision = await this.currentRevision()
    return this.store.get(this.scope(run), id, currentRevision === undefined ? {} : { currentRevision })
  }

  async list(
    run: Pick<RunRecord, "runID" | "project" | "memoryContextID">,
    options: Omit<MemoryListOptions, "currentRevision"> = {},
  ): Promise<MemoryEntryView[]> {
    const currentRevision = await this.currentRevision()
    return this.store.list(this.scope(run), {
      ...options,
      ...(currentRevision === undefined ? {} : { currentRevision }),
    })
  }

  async search(
    run: Pick<RunRecord, "runID" | "project" | "memoryContextID">,
    query: string,
    options: Omit<MemorySearchOptions, "currentRevision"> = {},
  ): Promise<MemoryEntryView[]> {
    const currentRevision = await this.currentRevision()
    return this.store.search(this.scope(run), query, {
      ...options,
      ...(currentRevision === undefined ? {} : { currentRevision }),
    })
  }

  async index(
    run: Pick<RunRecord, "runID" | "project" | "memoryContextID">,
    options: { limit?: number } = {},
  ): Promise<MemoryEntryView[]> {
    try {
      return await this.list(run, { limit: Math.max(1, Math.min(options.limit ?? 12, MEMORY_LIMITS.maxListLimit)) })
    } catch (error) {
      console.error("flowgraph: shared memory index unavailable", errorMessage(error))
      return []
    }
  }

  async deactivate(run: Pick<RunRecord, "runID" | "project" | "memoryContextID">): Promise<void> {
    return this.store.deactivate(this.scope(run))
  }

  async dispose(run: Pick<RunRecord, "runID" | "project" | "memoryContextID">): Promise<void> {
    return this.store.dispose(this.scope(run))
  }

  async prune(options: Parameters<MemoryStore["prune"]>[0] = {}) {
    return this.store.prune({ ...options, ...(options.now === undefined ? { now: this.clock() } : {}) })
  }

  private reportID(runID: string, stepID: string): string {
    return `r-${sha256(`${runID}\u0000${stepID}`).slice(0, 32)}`
  }

  private decisionID(runID: string, stepID: string): string {
    return `h-${sha256(`${runID}\u0000${stepID}`).slice(0, 32)}`
  }

  /** Captures one canonical completed agent report. Best-effort; never throws. */
  async recordReport(run: RunRecord, step: StepRecord): Promise<void> {
    try {
      if (step.status !== "completed" || step.result === undefined) return
      const result = step.result
      const references = result.evidence
        .slice(0, MEMORY_LIMITS.maxReferences)
        .map((item) => ({ kind: item.kind, value: truncateBytes(item.value, 1_024) }))
        .filter((item) => item.value.length > 0)
      const title = truncateBytes(`${step.nodeID}: ${result.outcome}`, MEMORY_LIMITS.maxTitleChars)
      const input: MemoryEntryInput = {
        kind: "report",
        title: title.length > 0 ? title : "report",
        body: reportBody(result),
        references,
      }
      const provenance = await this.provenanceFor(run, {
        author: step.agentID,
        stepID: step.stepID,
        nodeID: step.nodeID,
        observedAt: step.completedAt ?? this.clock(),
      })
      await this.save(run, input, provenance, { id: this.reportID(run.runID, step.stepID) })
    } catch (error) {
      console.error("flowgraph: could not record report in shared memory", errorMessage(error))
    }
  }

  /** Captures one completed human decision. Best-effort; never throws. */
  async recordDecision(run: RunRecord, step: StepRecord): Promise<void> {
    try {
      if (step.status !== "completed" || step.result === undefined) return
      const result = step.result
      const title = truncateBytes(`Human decision: ${result.outcome}`, MEMORY_LIMITS.maxTitleChars)
      const input: MemoryEntryInput = {
        kind: "decision",
        title: title.length > 0 ? title : "Human decision",
        body: reportBody(result),
        references: [],
      }
      const provenance = await this.provenanceFor(run, {
        author: "human",
        stepID: step.stepID,
        nodeID: step.nodeID,
        observedAt: step.completedAt ?? this.clock(),
      })
      await this.save(run, input, provenance, { id: this.decisionID(run.runID, step.stepID) })
    } catch (error) {
      console.error("flowgraph: could not record human decision in shared memory", errorMessage(error))
    }
  }
}
