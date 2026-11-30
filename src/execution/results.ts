import type { ToolAudit, TurnAccounting, UsageEstimate } from "../state/types.js"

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

export function mergeUsage(base: UsageEstimate, extra: UsageEstimate): UsageEstimate {
  const completeness = [base.complete, extra.complete]
  const complete = completeness.includes(false)
    ? false
    : completeness.every((value) => value === true)
      ? true
      : undefined
  return {
    ...base,
    input: base.input + extra.input,
    output: base.output + extra.output,
    reasoning: base.reasoning + extra.reasoning,
    cacheRead: base.cacheRead + extra.cacheRead,
    cacheWrite: base.cacheWrite + extra.cacheWrite,
    costUSD: base.costUSD + extra.costUSD,
    ...(complete === undefined ? {} : { complete }),
  }
}

export function mergeAudit(base: ToolAudit, extra: ToolAudit): ToolAudit {
  const nativeIDs = new Set(base.toolCalls.flatMap((call) => call.nativeID === undefined ? [] : [call.nativeID]))
  const additions: ToolAudit["toolCalls"] = []
  for (const call of extra.toolCalls) {
    if (call.nativeID !== undefined && nativeIDs.has(call.nativeID)) continue
    additions.push(call)
    if (call.nativeID !== undefined) nativeIDs.add(call.nativeID)
  }
  return {
    toolCalls: [...base.toolCalls, ...additions].slice(-200),
    mutatingToolCalls: base.mutatingToolCalls + additions.filter((call) => call.mutating).length,
  }
}

export function mergeTurnAccounting(base: TurnAccounting[], extra: TurnAccounting[]): TurnAccounting[] {
  const turns = new Map(base.map((turn) => [turn.turnID, turn]))
  for (const turn of extra) {
    const previous = turns.get(turn.turnID)
    turns.set(turn.turnID, previous === undefined
      ? turn
      : { ...turn, audit: mergeAudit(previous.audit, turn.audit) })
  }
  return [...turns.values()].slice(-8)
}
