import { describe, expect, it } from "vitest"
import { RunLockManager, RunOwnershipError } from "../../src/state/concurrency.js"

const project = { id: "prj_1", canonical: "/tmp/flowgraph-concurrency" }

describe("run ownership", () => {
  it("allows only one controller for the same run", async () => {
    const first = new RunLockManager()
    const second = new RunLockManager()
    const lock = await first.acquire(project.id, project.canonical, "run_1")
    try {
      await expect(second.acquire(project.id, project.canonical, "run_1")).rejects.toBeInstanceOf(RunOwnershipError)
    } finally {
      await lock.release()
    }
    const recovered = await second.acquire(project.id, project.canonical, "run_1")
    await recovered.release()
  })

  it("does not let one run prevent another run from acquiring ownership", async () => {
    const locks = new RunLockManager()
    const first = await locks.acquire(project.id, project.canonical, "run_1")
    const second = await locks.acquire(project.id, project.canonical, "run_2")
    await Promise.all([first.release(), second.release()])
  })
})
