import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import lockfile from "proper-lockfile"
import { sha256 } from "../util/hash.js"

export class ProjectBusyError extends Error {
  constructor(message = "another workflow is active for this project") {
    super(message)
    this.name = "ProjectBusyError"
  }
}

export class RunOwnershipError extends Error {
  constructor() {
    super("another instance owns this workflow run")
    this.name = "RunOwnershipError"
  }
}

export class SessionAdmissionBusyError extends Error {
  constructor() {
    super("another controller holds this session admission lock")
    this.name = "SessionAdmissionBusyError"
  }
}

export type RunLock = { release(): Promise<void> }

export class RunLockManager {
  private readonly base = path.join(os.tmpdir(), "opencode-flowgraph", "locks")

  private async acquirePath(key: string): Promise<RunLock> {
    await fs.mkdir(this.base, { recursive: true })
    const release = await lockfile.lock(path.join(this.base, key), {
      realpath: false,
      stale: 120_000,
      update: 30_000,
      retries: 0,
    })
    return { release }
  }

  async acquire(projectID: string, canonical: string, runID: string): Promise<RunLock> {
    const key = sha256(`${projectID}\u0000${canonical}\u0000${runID}`).slice(0, 40)
    try {
      return await this.acquirePath(key)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ELOCKED") throw new RunOwnershipError()
      throw error
    }
  }

  /** Host-local lock for one session association, shared across processes. */
  async acquireSession(projectID: string, associationKey: string): Promise<RunLock> {
    const key = `session-${sha256(`${projectID}\u0000${associationKey}`).slice(0, 40)}`
    try {
      return await this.acquirePath(key)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ELOCKED") throw new SessionAdmissionBusyError()
      throw error
    }
  }
}
