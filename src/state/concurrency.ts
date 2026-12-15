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

const LOCK_STALE_MS = 120_000
const LOCK_UPDATE_MS = 30_000

export class RunLockManager {
  private readonly base = path.join(os.tmpdir(), "opencode-flowgraph", "locks")

  private lockPath(key: string): string {
    return path.join(this.base, key)
  }

  private async acquirePath(key: string): Promise<RunLock> {
    await fs.mkdir(this.base, { recursive: true })
    const release = await lockfile.lock(this.lockPath(key), {
      realpath: false,
      stale: LOCK_STALE_MS,
      update: LOCK_UPDATE_MS,
      retries: 0,
    })
    return { release }
  }

  private runKey(projectID: string, canonical: string, runID: string): string {
    return sha256(`${projectID}\u0000${canonical}\u0000${runID}`).slice(0, 40)
  }

  async acquire(projectID: string, canonical: string, runID: string): Promise<RunLock> {
    const key = this.runKey(projectID, canonical, runID)
    try {
      return await this.acquirePath(key)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ELOCKED") throw new RunOwnershipError()
      throw error
    }
  }

  /** True when another controller currently holds a fresh host-local run lock. */
  async isLocked(projectID: string, canonical: string, runID: string): Promise<boolean> {
    try {
      return await lockfile.check(this.lockPath(this.runKey(projectID, canonical, runID)), {
        realpath: false,
        stale: LOCK_STALE_MS,
      })
    } catch {
      return false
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
