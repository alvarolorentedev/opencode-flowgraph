import { describe, expect, it } from "vitest"
import { createMemoryStore, type MemoryJsonValue, type MemoryStoragePort } from "../../src/memory/index.js"

class ExampleStorage implements MemoryStoragePort {
  private readonly values = new Map<string, MemoryJsonValue>()
  async get(key: string) { return this.values.get(key) }
  async set(key: string, value: MemoryJsonValue) { this.values.set(key, JSON.parse(JSON.stringify(value)) as MemoryJsonValue) }
  async remove(key: string) { this.values.delete(key) }
  async scan(options: { prefix: string; after?: string; limit?: number }) {
    const matches = [...this.values.entries()]
      .filter(([key]) => key.startsWith(options.prefix) && (options.after === undefined || key > options.after))
      .sort(([a], [b]) => a.localeCompare(b))
    const entries = matches.slice(0, options.limit ?? 100).map(([key, value]) => ({ key, value }))
    const last = entries.at(-1)
    return { entries, ...(last && matches.length > entries.length ? { next: last.key } : {}) }
  }
}

describe("standalone memory example", () => {
  it("uses only the public module API with injected storage and clock", async () => {
    let time = 5_000
    const storage = new ExampleStorage()
    const memory = createMemoryStore({
      storage,
      now: () => time,
      prefix: "example-memory",
    })
    const scope = { workspace: "project-a", context: "task-42" }

    const saved = await memory.save(scope, {
      kind: "finding",
      title: "Parser accepts trailing newline",
      body: "The loader trims one trailing newline before hashing.",
      references: [{ kind: "file", value: "src/loader.ts" }],
    }, {
      author: "analyst",
      runID: "run-1",
      stepID: "step-1",
      observedRevision: "abc123",
      observedAt: time,
    })
    expect(saved.id).toMatch(/^[0-9a-f-]{36}$/u)

    const found = await memory.search(scope, "loader newline", { currentRevision: "abc123" })
    expect(found).toHaveLength(1)
    expect(found[0]).toMatchObject({ title: "Parser accepts trailing newline", freshness: "fresh" })

    time += 1_000
    const updated = await memory.update(scope, saved.id, { body: "Verified against current main." }, {
      author: "implementer",
      runID: "run-1",
      stepID: "step-2",
      observedRevision: "def456",
      observedAt: time,
    }, { expectedRevision: 1 })
    expect(updated.revision).toBe(2)
    expect((await memory.get(scope, saved.id, { currentRevision: "def456" }))?.freshness).toBe("fresh")
    expect((await memory.list(scope, { currentRevision: "abc123" }))[0]?.freshness).toBe("stale")
    await memory.dispose(scope)
    expect(await memory.list(scope)).toEqual([])
  })
})
