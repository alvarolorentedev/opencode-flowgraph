import { readdirSync, readFileSync } from "node:fs"
import path from "node:path"
import { describe, expect, it } from "vitest"
import {
  MemoryConflictError,
  MemoryCorruptionError,
  MemoryDeactivatedError,
  MemoryNotFoundError,
  MemoryValidationError,
  createMemoryStore,
  type MemoryEntryView,
  type MemoryJsonValue,
  type MemoryProvenanceInput,
  type MemoryScope,
  type MemoryStoragePort,
} from "../../src/memory/index.js"

class LocalMemoryStorage implements MemoryStoragePort {
  readonly data = new Map<string, MemoryJsonValue>()

  async get(key: string): Promise<unknown> {
    return this.data.get(key)
  }

  async set(key: string, value: MemoryJsonValue): Promise<void> {
    this.data.set(key, JSON.parse(JSON.stringify(value)) as MemoryJsonValue)
  }

  async remove(key: string): Promise<void> {
    this.data.delete(key)
  }

  async scan(options: { prefix: string; after?: string; limit?: number }) {
    const all = Array.from(this.data.entries())
      .filter(([key]) => key.startsWith(options.prefix) && (options.after === undefined || key > options.after))
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    const entries = all.slice(0, options.limit ?? 100).map(([key, value]) => ({ key, value }))
    const last = entries.at(-1)
    return { entries, ...(last !== undefined && all.length > entries.length ? { next: last.key } : {}) }
  }
}

const scope: MemoryScope = { workspace: "workspace-a", context: "task-1" }
const provenance: MemoryProvenanceInput = { author: "analyst", runID: "run-1", stepID: "step-1", nodeID: "analyze", observedAt: 100 }

function setup(options: {
  storage?: LocalMemoryStorage
  now?: () => number
  idFactory?: () => string
  maxEntriesPerContext?: number
  maxEntryAgeMs?: number
  maxContextAgeMs?: number
  maxContexts?: number
} = {}) {
  const storage = options.storage ?? new LocalMemoryStorage()
  let counter = 0
  const store = createMemoryStore({
    storage,
    now: options.now ?? (() => 1_000),
    idFactory: options.idFactory ?? (() => `entry-${++counter}`),
    ...(options.maxEntriesPerContext === undefined ? {} : { maxEntriesPerContext: options.maxEntriesPerContext }),
    ...(options.maxEntryAgeMs === undefined ? {} : { maxEntryAgeMs: options.maxEntryAgeMs }),
    ...(options.maxContextAgeMs === undefined ? {} : { maxContextAgeMs: options.maxContextAgeMs }),
    ...(options.maxContexts === undefined ? {} : { maxContexts: options.maxContexts }),
  })
  return { storage, store }
}

describe("standalone memory module", () => {
  it("isolates scopes by workspace and context", async () => {
    const { store } = setup()
    await store.save(scope, { kind: "finding", title: "A finding", body: "workspace A task 1" }, provenance)
    await store.save({ workspace: "workspace-b", context: "task-1" }, { kind: "finding", title: "B finding", body: "workspace B task 1" }, provenance)
    await store.save({ workspace: "workspace-a", context: "task-2" }, { kind: "finding", title: "C finding", body: "workspace A task 2" }, provenance)

    expect((await store.list(scope)).map((entry) => entry.title)).toEqual(["A finding"])
    expect((await store.list({ workspace: "workspace-b", context: "task-1" })).map((entry) => entry.title)).toEqual(["B finding"])
    expect((await store.list({ workspace: "workspace-a", context: "task-2" })).map((entry) => entry.title)).toEqual(["C finding"])
    const first = (await store.list(scope))[0]!
    expect(await store.get({ workspace: "workspace-b", context: "task-1" }, first.id)).toBeUndefined()
    expect(await store.search({ workspace: "workspace-a", context: "task-2" }, "workspace")).toHaveLength(1)
  })

  it("saves, updates with revision checks, and rejects conflicting writes", async () => {
    const { store } = setup()
    const saved = await store.save(scope, {
      kind: "finding",
      title: "Root cause",
      body: "The cache key missed the workspace",
      references: [{ kind: "file", value: "src/cache.ts" }, { kind: "symbol", value: "cacheKey" }],
    }, provenance)
    expect(saved).toMatchObject({ id: "entry-1", kind: "finding", revision: 1, provenance })
    expect(saved.references).toHaveLength(2)

    const duplicate = await store.save(scope, {
      kind: "finding",
      title: "Root cause",
      body: "The cache key missed the workspace",
      references: [{ kind: "file", value: "src/cache.ts" }, { kind: "symbol", value: "cacheKey" }],
    }, provenance, { id: "entry-1" })
    expect(duplicate.revision).toBe(1)

    await expect(store.save(scope, {
      kind: "finding",
      title: "Different title",
      body: "The cache key missed the workspace",
    }, provenance, { id: "entry-1" })).rejects.toBeInstanceOf(MemoryConflictError)

    const updated = await store.update(scope, saved.id, { title: "Updated root cause" }, {
      author: "implementer", runID: "run-1", stepID: "step-2", observedAt: 200,
    }, { expectedRevision: 1 })
    expect(updated.title).toBe("Updated root cause")
    expect(updated.revision).toBe(2)
    expect(updated.provenance.author).toBe("implementer")

    await expect(store.update(scope, saved.id, { body: "stale write" }, provenance, { expectedRevision: 1 }))
      .rejects.toMatchObject({ name: "MemoryConflictError", currentRevision: 2 })
    await expect(store.update(scope, "missing", { body: "x" }, provenance)).rejects.toBeInstanceOf(MemoryNotFoundError)
    expect((await store.get(scope, saved.id))?.body).toBe("The cache key missed the workspace")
  })

  it("enforces bounded inputs and bounded reads", async () => {
    const { store } = setup()
    await expect(store.save({ workspace: "", context: "c" }, { kind: "finding", title: "t", body: "b" }, provenance))
      .rejects.toBeInstanceOf(MemoryValidationError)
    await expect(store.save({ workspace: "w", context: "a\u0000b" }, { kind: "finding", title: "t", body: "b" }, provenance))
      .rejects.toBeInstanceOf(MemoryValidationError)
    await expect(store.save(scope, { kind: "finding", title: "t".repeat(201), body: "b" }, provenance))
      .rejects.toBeInstanceOf(MemoryValidationError)
    await expect(store.save(scope, { kind: "finding", title: "title", body: "é".repeat(2_100) }, provenance))
      .rejects.toBeInstanceOf(MemoryValidationError)
    await expect(store.save(scope, {
      kind: "finding",
      title: "too many refs",
      body: "b",
      references: Array.from({ length: 21 }, () => ({ kind: "file" as const, value: "a.ts" })),
    }, provenance)).rejects.toBeInstanceOf(MemoryValidationError)
    await expect(store.save(scope, {
      kind: "finding",
      title: "long ref",
      body: "b",
      references: [{ kind: "file", value: "x".repeat(1_025) }],
    }, provenance)).rejects.toBeInstanceOf(MemoryValidationError)
    await expect(store.save(scope, { kind: "finding", title: "t", body: "b" }, { author: "bad\nagent" }))
      .rejects.toBeInstanceOf(MemoryValidationError)

    await store.save(scope, { kind: "finding", title: "valid", body: "body" }, provenance)
    await expect(store.list(scope, { limit: 0 })).rejects.toBeInstanceOf(MemoryValidationError)
    await expect(store.list(scope, { limit: 101 })).rejects.toBeInstanceOf(MemoryValidationError)
    await expect(store.search(scope, "x".repeat(257))).rejects.toBeInstanceOf(MemoryValidationError)
    await expect(store.search(scope, "ok", { limit: 51 })).rejects.toBeInstanceOf(MemoryValidationError)
  })

  it("lists by recency and searches deterministically without regex evaluation", async () => {
    let now = 1_000
    const { store } = setup({ now: () => now })
    await store.save(scope, {
      kind: "architecture",
      title: "Storage adapter",
      body: "Durable atomic filesystem writes",
      references: [{ kind: "file", value: "src/storage/filesystem.ts" }],
    }, provenance)
    now += 10
    await store.save(scope, {
      kind: "verification",
      title: "Storage checks pass",
      body: "ran vitest storage tests",
    }, provenance)
    now += 10
    await store.save(scope, {
      kind: "open_question",
      title: "Retention policy",
      body: "Confirm bounded age",
    }, provenance)

    const all = await store.list(scope)
    expect(all.map((entry) => entry.title)).toEqual(["Retention policy", "Storage checks pass", "Storage adapter"])
    expect((await store.list(scope, { kind: "verification" })).map((entry) => entry.title)).toEqual(["Storage checks pass"])
    expect((await store.list(scope, { limit: 2 })).map((entry) => entry.title)).toEqual(["Retention policy", "Storage checks pass"])

    const byReference = await store.search(scope, "FILESYSTEM.TS")
    expect(byReference.map((entry) => entry.title)).toEqual(["Storage adapter"])
    const byTitleAndBody = await store.search(scope, "storage tests")
    expect(byTitleAndBody[0]?.title).toBe("Storage checks pass")
    expect(await store.search(scope, "does-not-exist")).toEqual([])
    expect(await store.search(scope, ".*")).toEqual([])
    expect(await store.search(scope, "storage", { kind: "open_question" })).toEqual([])
  })

  it("records provenance and labels freshness against an observed revision", async () => {
    const { store } = setup()
    const saved = await store.save(scope, { kind: "verification", title: "Tests", body: "all green" }, {
      ...provenance,
      observedRevision: "rev-a",
    })
    expect((await store.get(scope, saved.id, { currentRevision: "rev-a" }))?.freshness).toBe("fresh")
    expect((await store.get(scope, saved.id, { currentRevision: "rev-b" }))?.freshness).toBe("stale")
    expect((await store.get(scope, saved.id))?.freshness).toBe("unknown")
    expect((await store.list(scope, { currentRevision: "rev-b" }))[0]?.freshness).toBe("stale")
    expect((await store.search(scope, "tests", { currentRevision: "rev-a" }))[0]?.freshness).toBe("fresh")

    const unknownRevision = await store.save(scope, { kind: "finding", title: "Unobserved", body: "no revision" }, {
      author: "analyst", runID: "run-1",
    })
    expect((await store.get(scope, unknownRevision.id, { currentRevision: "rev-a" }))?.freshness).toBe("unknown")
  })

  it("persists across restart through the injected storage adapter", async () => {
    const storage = new LocalMemoryStorage()
    const first = setup({ storage }).store
    const saved = await first.save(scope, { kind: "decision", title: "Persisted", body: "survives restart" }, provenance)

    const second = setup({ storage }).store
    expect((await second.get(scope, saved.id))?.title).toBe("Persisted")
    await second.update(scope, saved.id, { body: "updated after restart" }, { author: "implementer" }, { expectedRevision: 1 })
    expect((await first.get(scope, saved.id))?.body).toBe("updated after restart")
    expect(await first.list(scope)).toHaveLength(1)
  })

  it("serializes concurrent writes across stores sharing one storage instance", async () => {
    const storage = new LocalMemoryStorage()
    const first = setup({ storage, idFactory: (() => { let n = 0; return () => `a-${++n}` })() }).store
    const second = setup({ storage, idFactory: (() => { let n = 0; return () => `b-${++n}` })() }).store

    await Promise.all(Array.from({ length: 15 }, (_, index) => (index % 2 === 0 ? first : second).save(
      scope,
      { kind: "finding", title: `finding ${index}`, body: `body ${index}` },
      { author: "analyst", observedAt: index },
    )))
    const entries = await first.list(scope, { limit: 100 })
    expect(entries).toHaveLength(15)
    expect(new Set(entries.map((entry) => entry.id)).size).toBe(15)

    const target = entries[0]!
    const results = await Promise.allSettled([
      first.update(scope, target.id, { title: "first" }, { author: "one" }, { expectedRevision: target.revision }),
      second.update(scope, target.id, { title: "second" }, { author: "two" }, { expectedRevision: target.revision }),
    ])
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1)
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(1)
    expect((await first.get(scope, target.id))?.revision).toBe(target.revision + 1)
  })

  it("bounds retention with entry, age, and context limits and supports lifecycle disposal", async () => {
    let now = 1_000
    const { store, storage } = setup({
      now: () => now,
      maxEntriesPerContext: 2,
      maxEntryAgeMs: 100,
      maxContextAgeMs: 1_000,
      maxContexts: 2,
    })
    await store.save(scope, { kind: "finding", title: "oldest", body: "b" }, provenance)
    now += 10
    await store.save(scope, { kind: "finding", title: "middle", body: "b" }, provenance)
    now += 10
    await store.save(scope, { kind: "finding", title: "newest", body: "b" }, provenance)
    expect((await store.list(scope)).map((entry) => entry.title)).toEqual(["newest", "middle"])

    now += 10
    expect(await store.prune()).toMatchObject({ entriesRemoved: 0, contextsRemoved: 0 })
    now += 200
    const pruned = await store.prune()
    expect(pruned.entriesRemoved).toBe(2)
    expect(await store.list(scope)).toEqual([])

    // Bound multiple contexts by oldest updatedAt.
    const otherScope = { workspace: "workspace-a", context: "task-2" }
    const thirdScope = { workspace: "workspace-a", context: "task-3" }
    await store.save(scope, { kind: "finding", title: "one", body: "b" }, provenance)
    now += 10
    await store.save(otherScope, { kind: "finding", title: "two", body: "b" }, provenance)
    now += 10
    await store.save(thirdScope, { kind: "finding", title: "three", body: "b" }, provenance)
    expect(await store.list(scope)).toHaveLength(1)
    expect(await store.list(otherScope)).toHaveLength(1)
    const limited = await store.prune({ maxContexts: 2 })
    expect(limited.contextsRemoved).toBe(1)
    expect(await store.list(scope)).toEqual([])
    expect(await store.list(otherScope)).toHaveLength(1)
    expect(await store.list(thirdScope)).toHaveLength(1)

    // Lifecycle: deactivate rejects writes but keeps reads; dispose removes everything.
    const deactivatedScope = { workspace: "workspace-a", context: "task-4" }
    const entry = await store.save(deactivatedScope, { kind: "finding", title: "kept", body: "b" }, provenance)
    await store.deactivate(deactivatedScope)
    await store.deactivate(deactivatedScope)
    expect((await store.get(deactivatedScope, entry.id))?.title).toBe("kept")
    await expect(store.save(deactivatedScope, { kind: "finding", title: "blocked", body: "b" }, provenance))
      .rejects.toBeInstanceOf(MemoryDeactivatedError)
    await expect(store.update(deactivatedScope, entry.id, { title: "blocked" }, provenance))
      .rejects.toBeInstanceOf(MemoryDeactivatedError)
    await store.dispose(deactivatedScope)
    await store.dispose(deactivatedScope)
    expect(await store.list(deactivatedScope)).toEqual([])
    expect(storage.data.size).toBeGreaterThan(0)

    // Deactivation without an existing document still blocks future writes.
    const freshScope = { workspace: "workspace-a", context: "task-5" }
    await store.deactivate(freshScope)
    await expect(store.save(freshScope, { kind: "finding", title: "late", body: "b" }, provenance))
      .rejects.toBeInstanceOf(MemoryDeactivatedError)
  })

  it("fails closed on corrupted or mismatched stored documents", async () => {
    const { store, storage } = setup()
    await store.save(scope, { kind: "finding", title: "valid", body: "body" }, provenance)
    const key = Array.from(storage.data.keys())[0]!
    const document = structuredClone(storage.data.get(key)!)
    if (typeof document !== "object" || document === null || Array.isArray(document)) throw new Error("unexpected document")
    ;(document as Record<string, unknown>).workspaceDigest = "f".repeat(64)
    storage.data.set(key, document as MemoryJsonValue)
    await expect(store.list(scope)).rejects.toBeInstanceOf(MemoryCorruptionError)
    await expect(store.get(scope, "entry-1")).rejects.toBeInstanceOf(MemoryCorruptionError)

    storage.data.set(key, { schemaVersion: 1, entries: "broken" })
    await expect(store.list(scope)).rejects.toBeInstanceOf(MemoryCorruptionError)
  })

  it("keeps the module import boundary free of Flowgraph runtime dependencies", () => {
    const root = path.resolve("src/memory")
    const files = readdirSync(root).filter((name) => name.endsWith(".ts"))
    const imports: string[] = []
    for (const file of files) {
      const source = readFileSync(path.join(root, file), "utf8")
      for (const match of source.matchAll(/(?:from|import)\s*\(?\s*["']([^"']+)["']/gu)) {
        imports.push(match[1]!)
      }
    }
    expect(imports.length).toBeGreaterThan(0)
    for (const specifier of imports) {
      expect(["node:crypto", "zod"].includes(specifier) || specifier.startsWith("./")).toBe(true)
    }
  })
})

export type { MemoryEntryView }
