export type SessionClassification = "run-scope" | "ordinary" | "unknown"

export type ClassifiableSession = {
  readonly id: string
  readonly metadata?: Record<string, unknown>
}

export type SessionLookup = (sessionID: string) => Promise<ClassifiableSession>

/** Fixed bound for successful classifications retained in memory. */
export const CLASSIFICATION_CACHE_LIMIT = 1024

const FLOWGRAPH_PLUGIN = "flowgraph"
const RUN_SCOPE_KIND = "workflow-run"
const WORKFLOW_NODE_KIND = "workflow-node"

function hasOwn(record: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key)
}

/**
 * Classify only from durable OpenCode session metadata. Lookup and identity
 * failures are handled by the guard; malformed or partial FlowGraph markers
 * are never treated as ordinary sessions.
 */
export function classifySessionMetadata(metadata: unknown): SessionClassification {
  if (metadata === undefined) return "ordinary"
  if (metadata === null || typeof metadata !== "object" || Array.isArray(metadata)) return "unknown"
  const record = metadata as Record<string, unknown>
  const hasPlugin = hasOwn(record, "plugin")
  const hasKind = hasOwn(record, "kind")
  if (hasPlugin && typeof record.plugin !== "string") return "unknown"
  if (hasKind && typeof record.kind !== "string") return "unknown"

  const plugin = hasPlugin ? record.plugin as string : undefined
  const kind = hasKind ? record.kind as string : undefined
  if (plugin === FLOWGRAPH_PLUGIN) {
    if (kind === RUN_SCOPE_KIND) return "run-scope"
    if (kind === WORKFLOW_NODE_KIND) return "ordinary"
    return "unknown"
  }
  if (kind === RUN_SCOPE_KIND || kind === WORKFLOW_NODE_KIND) return "unknown"
  return "ordinary"
}

export function classifySessionInfo(sessionID: string, session: unknown): SessionClassification {
  if (session === null || typeof session !== "object") return "unknown"
  const id = (session as { id?: unknown }).id
  if (typeof id !== "string" || id.length === 0 || id !== sessionID) return "unknown"
  return classifySessionMetadata((session as { metadata?: unknown }).metadata)
}

/**
 * Process-local run-scope classification guard. Only successful classifications
 * are cached in a bounded LRU; concurrent lookups for one session are shared.
 * Unknown results are never cached, so the next invocation retries lookup.
 */
export class RunScopeGuard {
  private readonly cache = new Map<string, "run-scope" | "ordinary">()
  private readonly inflight = new Map<string, Promise<SessionClassification>>()

  constructor(private readonly lookup: SessionLookup) {}

  registerRoot(sessionID: string): void {
    this.store(sessionID, "run-scope")
  }

  isRegisteredRoot(sessionID: string): boolean {
    const cached = this.cached(sessionID)
    return cached === "run-scope"
  }

  async classify(sessionID: string): Promise<SessionClassification> {
    const cached = this.cached(sessionID)
    if (cached !== undefined) return cached
    const pending = this.inflight.get(sessionID)
    if (pending !== undefined) return pending

    const lookup = (async (): Promise<SessionClassification> => {
      try {
        const session = await this.lookup(sessionID)
        const classification = classifySessionInfo(sessionID, session)
        if (classification !== "unknown") this.store(sessionID, classification)
        return classification
      } catch {
        return "unknown"
      } finally {
        this.inflight.delete(sessionID)
      }
    })()
    this.inflight.set(sessionID, lookup)
    return lookup
  }

  private cached(sessionID: string): "run-scope" | "ordinary" | undefined {
    const value = this.cache.get(sessionID)
    if (value === undefined) return undefined
    // Refresh recency on successful cache hits.
    this.cache.delete(sessionID)
    this.cache.set(sessionID, value)
    return value
  }

  private store(sessionID: string, value: "run-scope" | "ordinary"): void {
    if (this.cache.has(sessionID)) this.cache.delete(sessionID)
    this.cache.set(sessionID, value)
    while (this.cache.size > CLASSIFICATION_CACHE_LIMIT) {
      const oldest = this.cache.keys().next().value
      if (oldest === undefined) break
      this.cache.delete(oldest)
    }
  }
}
