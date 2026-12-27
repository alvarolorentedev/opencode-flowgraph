import { describe, expect, it } from "vitest"
import {
  CLASSIFICATION_CACHE_LIMIT,
  RunScopeGuard,
  classifySessionInfo,
  classifySessionMetadata,
} from "../../../src/adapters/opencode/run-scope-guard.js"

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe("run-scope session classification", () => {
  it("classifies absent, malformed, partial, conflicting, and recognized metadata precisely", () => {
    expect(classifySessionMetadata(undefined)).toBe("ordinary")
    expect(classifySessionMetadata({})).toBe("ordinary")
    expect(classifySessionMetadata({ owner: "host" })).toBe("ordinary")
    expect(classifySessionMetadata({ plugin: "other", kind: "workflow-run" })).toBe("unknown")
    expect(classifySessionMetadata({ plugin: null })).toBe("unknown")
    expect(classifySessionMetadata({ kind: 4 })).toBe("unknown")
    expect(classifySessionMetadata(null)).toBe("unknown")
    expect(classifySessionMetadata([])).toBe("unknown")
    expect(classifySessionMetadata("x")).toBe("unknown")
    expect(classifySessionMetadata({ plugin: "flowgraph" })).toBe("unknown")
    expect(classifySessionMetadata({ plugin: "flowgraph", kind: "other" })).toBe("unknown")
    expect(classifySessionMetadata({ kind: "workflow-run" })).toBe("unknown")
    expect(classifySessionMetadata({ kind: "workflow-node" })).toBe("unknown")
    expect(classifySessionMetadata({ plugin: "flowgraph", kind: "workflow-run" })).toBe("run-scope")
    expect(classifySessionMetadata({ plugin: "flowgraph", kind: "workflow-run", runID: "r", workflowID: "w" })).toBe("run-scope")
    expect(classifySessionMetadata({ plugin: "flowgraph", kind: "workflow-node" })).toBe("ordinary")
    expect(classifySessionMetadata({ plugin: "other", kind: "other" })).toBe("ordinary")
  })

  it("requires a matching returned session ID for classification", () => {
    expect(classifySessionInfo("ses_1", { id: "ses_1" })).toBe("ordinary")
    expect(classifySessionInfo("ses_1", { id: "ses_2" })).toBe("unknown")
    expect(classifySessionInfo("ses_1", { id: "" })).toBe("unknown")
    expect(classifySessionInfo("ses_1", undefined)).toBe("unknown")
    expect(classifySessionInfo("ses_1", {
      id: "ses_1",
      metadata: { plugin: "flowgraph", kind: "workflow-run" },
    })).toBe("run-scope")
  })

  it("deduplicates concurrent successful lookups and caches the result", async () => {
    let calls = 0
    const gate = deferred<{ id: string; metadata?: Record<string, unknown> }>()
    const guard = new RunScopeGuard(async (sessionID) => {
      calls += 1
      return await gate.promise.then(() => ({
        id: sessionID,
        metadata: { plugin: "flowgraph", kind: "workflow-run" },
      }))
    })
    const first = guard.classify("root")
    const second = guard.classify("root")
    expect(calls).toBe(1)
    gate.resolve({ id: "root" })
    await expect(Promise.all([first, second])).resolves.toEqual(["run-scope", "run-scope"])
    await expect(guard.classify("root")).resolves.toBe("run-scope")
    expect(calls).toBe(1)
  })

  it("shares concurrent lookup failures as unknown, does not cache them, and retries", async () => {
    let calls = 0
    const gate = deferred<{ id: string }>()
    let succeed = false
    const guard = new RunScopeGuard(async (sessionID) => {
      calls += 1
      if (!succeed) return await gate.promise.then(() => ({ id: sessionID }))
      return { id: sessionID }
    })
    const first = guard.classify("ses_x")
    const second = guard.classify("ses_x")
    expect(calls).toBe(1)
    gate.reject(new Error("metadata lookup failed"))
    await expect(Promise.all([first, second])).resolves.toEqual(["unknown", "unknown"])
    expect(calls).toBe(1)
    succeed = true
    await expect(guard.classify("ses_x")).resolves.toBe("ordinary")
    expect(calls).toBe(2)
  })

  it("bounds successful classifications and re-fetches evicted entries", async () => {
    const counts = new Map<string, number>()
    const guard = new RunScopeGuard(async (sessionID) => {
      counts.set(sessionID, (counts.get(sessionID) ?? 0) + 1)
      return { id: sessionID }
    })
    const first = "ses_0"
    await guard.classify(first)
    expect(counts.get(first)).toBe(1)
    for (let index = 1; index <= CLASSIFICATION_CACHE_LIMIT; index += 1) {
      await guard.classify(`ses_${index}`)
    }
    // 'ses_0' is least recently used and was evicted by the successful cache bound.
    await guard.classify(first)
    expect(counts.get(first)).toBe(2)
    // The newest entry remains cached.
    await guard.classify(`ses_${CLASSIFICATION_CACHE_LIMIT}`)
    expect(counts.get(`ses_${CLASSIFICATION_CACHE_LIMIT}`)).toBe(1)
  })

  it("treats registered roots as cached roots even when lookup would fail", async () => {
    let calls = 0
    const guard = new RunScopeGuard(async () => {
      calls += 1
      throw new Error("unavailable")
    })
    guard.registerRoot("root")
    expect(guard.isRegisteredRoot("root")).toBe(true)
    await expect(guard.classify("root")).resolves.toBe("run-scope")
    expect(guard.isRegisteredRoot("other")).toBe(false)
    expect(calls).toBe(0)
  })
})
