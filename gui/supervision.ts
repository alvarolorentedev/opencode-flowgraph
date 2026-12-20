import type {
  SupervisionAttention,
  SupervisionExecution,
  SupervisionOutput,
} from "./model"

export type GlobalRow = {
  serverId: string
  directory: string
  execution: SupervisionExecution
}

export type GlobalFailure = { serverId: string; directory: string }

export type GlobalSnapshot = {
  rows: GlobalRow[]
  failures: GlobalFailure[]
  connectedServers: string[]
  loading: boolean
  updatedAt?: number
}

export type ScopeTarget = { serverId: string; directory: string }

export type SupervisorNotice = {
  serverId: string
  directory: string
  execution: SupervisionExecution
  attention: SupervisionAttention
}

export type SupervisorDeps = {
  scopes: () => ScopeTarget[] | Promise<ScopeTarget[]>
  load: (target: ScopeTarget) => Promise<SupervisionOutput>
  notify: (notice: SupervisorNotice) => void
  onChange: () => void
}

export function executionKey(serverId: string, execution: SupervisionExecution): string {
  return `${serverId}\u0000${execution.project.id}\u0000${execution.project.canonical}\u0000${execution.runID}`
}

export function projectGroupKey(serverId: string, execution: SupervisionExecution): string {
  return `${serverId}\u0000${execution.project.id}`
}

export function repositoryLabel(directory: string): string {
  const parts = directory.replace(/[\\/]+$/u, "").split(/[\\/]/u)
  return parts.at(-1) || directory || "Project"
}

export function executionTitle(execution: SupervisionExecution): string {
  const line = execution.objective.split(/\r?\n/u).find((value) => value.trim().length > 0)?.trim()
  if (!line) return execution.workflowID
  return line.length > 72 ? `${line.slice(0, 69)}…` : line
}

export function attentionLabel(kind: SupervisionAttention["kind"]): string {
  switch (kind) {
    case "human_input": return "Approval needed"
    case "failure": return "Workflow failed"
    case "recovery": return "Recovery required"
    case "permission": return "Permission requested"
  }
}

export function isTerminal(execution: SupervisionExecution): boolean {
  return execution.status === "completed" || execution.status === "failed" || execution.status === "cancelled"
}

export function isActive(execution: SupervisionExecution): boolean {
  return execution.attention.length === 0 && !isTerminal(execution)
}

export function elapsedLabel(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1_000))
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}h ${minutes % 60}m`
  return `${Math.floor(hours / 24)}d`
}

function attentionIdentity(serverId: string, execution: SupervisionExecution, attention: SupervisionAttention): string {
  return `${serverId}\u0000${execution.project.id}\u0000${attention.key}`
}

/**
 * One live model per window, independent of whether any FlowGraph panel is mounted.
 * The server owns execution state; this only caches references and replaces them on snapshots.
 * shortcut: notifications are baselined per window; a window opened after a condition exists is silent.
 */
export class ExecutionSupervisor {
  private rows = new Map<string, GlobalRow>()
  private failures = new Map<string, GlobalFailure>()
  private connectedServers = new Set<string>()
  private seen = new Set<string>()
  private baseline = false
  private loading = false
  private updatedAt: number | undefined
  private running: Promise<void> | undefined
  private timer: ReturnType<typeof setInterval> | undefined
  private debounce: ReturnType<typeof setTimeout> | undefined
  private pending = false
  private stopped = false

  constructor(private readonly deps: SupervisorDeps, private readonly pollMs = 10_000) {}

  snapshot(): GlobalSnapshot {
    const rows = [...this.rows.values()].sort((left, right) =>
      (right.execution.completedAt ?? right.execution.updatedAt) - (left.execution.completedAt ?? left.execution.updatedAt) ||
      right.execution.createdAt - left.execution.createdAt,
    )
    return {
      rows,
      failures: [...this.failures.values()],
      connectedServers: [...this.connectedServers],
      loading: this.loading,
      ...(this.updatedAt === undefined ? {} : { updatedAt: this.updatedAt }),
    }
  }

  start() {
    if (this.timer !== undefined || this.stopped) return
    void this.refresh()
    // Fallback only: the host's FlowGraph events request a refresh directly.
    this.timer = setInterval(() => void this.refresh(), this.pollMs)
  }

  stop() {
    this.stopped = true
    if (this.timer !== undefined) clearInterval(this.timer)
    if (this.debounce !== undefined) clearTimeout(this.debounce)
    this.timer = undefined
    this.debounce = undefined
  }

  requestRefresh(delayMs = 250) {
    if (this.stopped) return
    if (this.debounce !== undefined) clearTimeout(this.debounce)
    this.debounce = setTimeout(() => {
      this.debounce = undefined
      if (this.running) {
        this.pending = true
        return
      }
      void this.refresh()
    }, delayMs)
  }

  refresh(): Promise<void> {
    if (this.running) return this.running
    this.running = this.runRefresh().finally(() => {
      this.running = undefined
      if (this.pending && !this.stopped) {
        this.pending = false
        void this.refresh()
      }
    })
    return this.running
  }

  private async runRefresh(): Promise<void> {
    if (this.stopped) return
    this.loading = true
    this.deps.onChange()
    let targets: ScopeTarget[] = []
    try {
      const raw = await this.deps.scopes()
      const unique = new Map<string, ScopeTarget>()
      for (const target of raw) unique.set(`${target.serverId}\u0000${target.directory}`, target)
      targets = [...unique.values()]
    } catch {
      this.loading = false
      this.deps.onChange()
      return
    }
    const previousFailedServers = new Set([...this.failures.values()].map((item) => item.serverId))
    const results = await Promise.allSettled(targets.map(async (target) => ({ target, output: await this.deps.load(target) })))
    if (this.stopped) {
      this.loading = false
      return
    }
    const failed = new Map<string, GlobalFailure>()
    const refreshedProjects = new Set<string>()
    const incoming: GlobalRow[] = []
    const connected = new Set<string>()
    let succeeded = false
    for (const settled of results) {
      if (settled.status === "rejected") {
        const target = targets[results.indexOf(settled)]!
        failed.set(`${target.serverId}\u0000${target.directory}`, { serverId: target.serverId, directory: target.directory })
        continue
      }
      const { target, output } = settled.value
      succeeded = true
      connected.add(target.serverId)
      refreshedProjects.add(`${target.serverId}\u0000${output.project.id}`)
      for (const execution of output.executions) {
        incoming.push({ serverId: target.serverId, directory: target.directory, execution })
      }
    }
    const next = new Map<string, GlobalRow>()
    for (const [key, row] of this.rows) {
      if (!refreshedProjects.has(projectGroupKey(row.serverId, row.execution))) next.set(key, row)
    }
    for (const row of incoming) next.set(executionKey(row.serverId, row.execution), row)
    this.rows = next
    this.failures = failed
    this.connectedServers = connected
    this.updatedAt = Date.now()

    const current = new Map<string, { row: GlobalRow; attention: SupervisionAttention }>()
    for (const row of this.rows.values()) {
      for (const attention of row.execution.attention) {
        current.set(attentionIdentity(row.serverId, row.execution, attention), { row, attention })
      }
    }
    const firstSnapshot = !this.baseline && succeeded
    const recoveredServers = new Set<string>()
    for (const serverId of connected) {
      if (previousFailedServers.has(serverId) && ![...failed.values()].some((item) => item.serverId === serverId)) {
        recoveredServers.add(serverId)
      }
    }
    for (const key of [...this.seen]) {
      if (!current.has(key)) this.seen.delete(key)
    }
    for (const [key, item] of current) {
      if (this.seen.has(key)) continue
      this.seen.add(key)
      if (firstSnapshot || recoveredServers.has(item.row.serverId)) continue
      if (!item.attention.notifiable) continue
      this.deps.notify({
        serverId: item.row.serverId,
        directory: item.row.directory,
        execution: item.row.execution,
        attention: item.attention,
      })
    }
    if (succeeded) this.baseline = true
    this.loading = false
    this.deps.onChange()
  }
}
