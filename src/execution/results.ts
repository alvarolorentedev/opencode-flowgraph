import type { ToolAudit, TurnAccounting, UsageEstimate } from "../state/types.js"

export const AUDIT_RETENTION = 200
export const TURN_RETENTION = 8

export function zeroUsage(): UsageEstimate {
  return {
    input: 0,
    output: 0,
    reasoning: 0,
    cacheRead: 0,
    cacheWrite: 0,
    costUSD: 0,
    estimated: true,
    enforced: false,
    source: "provider_reported",
    complete: true,
  }
}

export function incompleteUsage(): UsageEstimate {
  return { ...zeroUsage(), complete: false }
}

function mergedCompleteness(values: Array<boolean | undefined>): boolean | undefined {
  if (values.some((value) => value === false)) return false
  if (values.every((value) => value === true)) return true
  return undefined
}

export function usageTotal(usage: UsageEstimate): number {
  return usage.input + usage.output + usage.reasoning + usage.cacheRead + usage.cacheWrite
}

/**
 * Merges independent usage contributions. Completeness is order-independent and
 * a legacy/unknown side can never turn an aggregate into a confirmed complete one.
 */
export function mergeUsage(base: UsageEstimate, extra: UsageEstimate): UsageEstimate {
  const { complete: _baseComplete, ...rest } = base
  const complete = mergedCompleteness([base.complete, extra.complete])
  return {
    ...rest,
    input: base.input + extra.input,
    output: base.output + extra.output,
    reasoning: base.reasoning + extra.reasoning,
    cacheRead: base.cacheRead + extra.cacheRead,
    cacheWrite: base.cacheWrite + extra.cacheWrite,
    costUSD: base.costUSD + extra.costUSD,
    ...(complete === undefined ? {} : { complete }),
  }
}

/**
 * Reconciles repeated cumulative snapshots of the same native step/turn. A newer
 * complete observation replaces an older one; an unavailable or partial later
 * observation never erases a known complete or larger partial observation.
 */
export function reconcileUsage(existing: UsageEstimate | undefined, observed: UsageEstimate): UsageEstimate {
  if (existing === undefined) return observed
  if (observed.complete === true) return observed
  if (existing.complete === true) return existing
  const complete = mergedCompleteness([existing.complete, observed.complete])
  const chosen = usageTotal(observed) >= usageTotal(existing) ? observed : existing
  const { complete: _chosenComplete, ...rest } = chosen
  return { ...rest, ...(complete === undefined ? {} : { complete }) }
}

export function scopeAudit(audit: ToolAudit, scope: string): ToolAudit {
  const prefix = `${scope}/`
  const toolCalls = audit.toolCalls.slice(-AUDIT_RETENTION).map((call) =>
    call.nativeID === undefined || call.nativeID.startsWith(prefix)
      ? call
      : { ...call, nativeID: `${prefix}${call.nativeID}` })
  return {
    toolCalls,
    mutatingToolCalls: Math.max(audit.mutatingToolCalls, toolCalls.filter((call) => call.mutating).length),
  }
}

export function mergeAudit(base: ToolAudit, extra: ToolAudit): ToolAudit {
  const toolCalls = [...base.toolCalls]
  const indexes = new Map<string, number>()
  toolCalls.forEach((call, index) => {
    if (call.nativeID !== undefined) indexes.set(call.nativeID, index)
  })
  const earliestRetained = toolCalls[0]?.at
  let addedMutations = 0
  for (const call of extra.toolCalls) {
    if (call.nativeID !== undefined) {
      const index = indexes.get(call.nativeID)
      if (index !== undefined) {
        toolCalls[index] = call
        continue
      }
    }
    if (
      toolCalls.length >= AUDIT_RETENTION &&
      earliestRetained !== undefined &&
      call.at < earliestRetained
    ) {
      // A replay older than the retained window cannot be a new observation.
      // Exact reconciliation of same-timestamp or out-of-order replays is not
      // possible without unbounded identity history; that bounded-history
      // limitation is documented instead.
      continue
    }
    if (call.nativeID !== undefined) indexes.set(call.nativeID, toolCalls.length)
    if (call.mutating) addedMutations += 1
    toolCalls.push(call)
  }
  const retained = toolCalls.slice(-AUDIT_RETENTION)
  return {
    toolCalls: retained,
    mutatingToolCalls: Math.max(
      base.mutatingToolCalls + addedMutations,
      retained.filter((call) => call.mutating).length,
    ),
  }
}

export function usageFromTurnAccounting(turns: TurnAccounting[]): UsageEstimate {
  return turns.reduce((usage, turn) => mergeUsage(usage, turn.usage), zeroUsage())
}

export function mergeTurnAccounting(base: TurnAccounting[], extra: TurnAccounting[]): TurnAccounting[] {
  const turns = new Map(base.map((turn) => [turn.turnID, turn]))
  for (const incoming of extra) {
    const previous = turns.get(incoming.turnID)
    const scopedAudit = scopeAudit(incoming.audit, `turn:${incoming.turnID}`)
    turns.set(incoming.turnID, previous === undefined
      ? { ...incoming, audit: scopedAudit }
      : {
          turnID: incoming.turnID,
          usage: reconcileUsage(previous.usage, incoming.usage),
          audit: mergeAudit(previous.audit, scopedAudit),
        })
  }
  return [...turns.values()].slice(-TURN_RETENTION)
}
