import type { ToolAudit, UsageEstimate } from "../../state/types.js"
import { mergeUsage } from "../../execution/results.js"
import type { SessionMessage } from "./types.js"

const MUTATING_TOOLS = new Set(["edit", "write", "patch", "shell"])

export function auditFromMessages(messages: readonly SessionMessage[]): ToolAudit {
  const toolCalls: ToolAudit["toolCalls"] = []
  let mutatingToolCalls = 0
  for (const message of messages) {
    if (message.type !== "assistant") continue
    for (const part of message.content ?? []) {
      if (part.type !== "tool") continue
      const tool = part
      if (tool.name === undefined) continue
      const raw = tool.state?.status
      const status = raw === "completed" || raw === "error" || raw === "running" ? raw : "completed"
      const mutating =
        MUTATING_TOOLS.has(tool.name) &&
        (tool.executed === true || raw === "completed" || raw === "error" || raw === "running")
      if (mutating) mutatingToolCalls += 1
      toolCalls.push({
        name: tool.name,
        status,
        at: message.time?.created ?? 0,
        mutating,
        ...(typeof tool.id === "string" ? { nativeID: tool.id } : {}),
      })
    }
  }
  return { toolCalls, mutatingToolCalls }
}

export function hasProviderAccounting(session: {
  cost?: unknown
  tokens?: { input?: unknown; output?: unknown; reasoning?: unknown; cache?: { read?: unknown; write?: unknown } }
}): boolean {
  const count = (value: unknown) => typeof value === "number" && Number.isFinite(value)
  return count(session.cost) &&
    count(session.tokens?.input) &&
    count(session.tokens?.output) &&
    count(session.tokens?.reasoning) &&
    count(session.tokens?.cache?.read) &&
    count(session.tokens?.cache?.write)
}

export function usageFromSession(session: {
  cost: number
  tokens: { input: number; output: number; reasoning: number; cache: { read: number; write: number } }
}, complete = true): UsageEstimate {
  return {
    input: session.tokens.input ?? 0,
    output: session.tokens.output ?? 0,
    reasoning: session.tokens.reasoning ?? 0,
    cacheRead: session.tokens.cache.read ?? 0,
    cacheWrite: session.tokens.cache.write ?? 0,
    costUSD: session.cost ?? 0,
    estimated: true,
    enforced: false,
    source: "provider_reported",
    complete,
  }
}

export function addUsage(base: UsageEstimate, session: Parameters<typeof usageFromSession>[0]): UsageEstimate {
  return mergeUsage(base, usageFromSession(session))
}

export function latestIdle(messages: readonly SessionMessage[]): SessionMessage | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index]!.type === "idle") return messages[index]
  }
  return undefined
}
