import { describe, expect, it } from "vitest"
import { createOpenCodeHarnessAdapter, type OpenCodeConnection, type OpenCodeSessionInfo } from "../../src/harness/opencode.js"

type Calls = {
  creates: Record<string, any>[]
  prompts: Record<string, any>[]
  interrupts: Record<string, any>[]
}

function connection(options: {
  agents?: any[]
  defaultModel?: { providerID: string; id: string } | undefined
  models?: { providerID: string; id: string }[]
  session?: OpenCodeSessionInfo
  messages?: any[]
  permissions?: any[]
  calls?: Calls
  location?: { directory: string }
  subscribe?: OpenCodeConnection["event"] extends { subscribe?: infer S } ? S : never
} = {}) {
  const calls = options.calls ?? { creates: [], prompts: [], interrupts: [] }
  const directory = options.location?.directory ?? "/workspace/project"
  const sessions = new Map<string, OpenCodeSessionInfo>()
  if (options.session) sessions.set(options.session.id, options.session)
  let messages = options.messages ?? []
  const api: OpenCodeConnection = {
    app: { version: "2.3.2" },
    location: { directory },
    options: {},
    agent: {
      list: async () => ({
        data: options.agents ?? [
          { id: "primary", name: "Primary", mode: "primary", hidden: false },
          { id: "hidden", name: "Hidden", mode: "primary", hidden: true },
          { id: "sub", name: "Sub", mode: "subagent", hidden: false },
          { id: "modeled", name: "Modeled", mode: "all", hidden: false, model: { providerID: "test", id: "model" } },
        ],
      }),
    },
    model: {
      default: async () => options.defaultModel,
      list: async () => ({ data: options.models ?? [{ providerID: "test", id: "model" }] }),
    },
    session: {
      create: async (input: any) => {
        calls.creates.push(input)
        const id = input?.id ?? `ses_${calls.creates.length}`
        const created: OpenCodeSessionInfo = {
          id,
          location: input?.location ?? { directory },
          ...(input?.parentID ? { parentID: input.parentID } : {}),
          ...(input?.metadata ? { metadata: input.metadata } : {}),
          time: { created: 1, updated: 1 },
        }
        sessions.set(id, created)
        return created
      },
      get: async ({ sessionID }: { sessionID: string }) => {
        const session = sessions.get(sessionID)
        if (!session) throw Object.assign(new Error("session not found"), { status: 404 })
        return session
      },
      prompt: async (input: any) => {
        calls.prompts.push(input)
        return { id: input.id }
      },
      interrupt: async (input: any) => {
        calls.interrupts.push(input)
        return { interrupted: true }
      },
      context: async () => messages,
    },
    permission: {
      list: async () => options.permissions ?? [],
    },
    ...(options.subscribe === undefined ? {} : { event: { subscribe: options.subscribe } }),
  }
  return {
    api,
    calls,
    sessions,
    setMessages: (next: any[]) => { messages = next },
  }
}

describe("direct OpenCode harness entrypoint", () => {
  it("exposes honest direct capabilities and validates native agents", async () => {
    const { api } = connection({ defaultModel: undefined })
    const adapter = createOpenCodeHarnessAdapter({ connection: api })
    expect(adapter.capabilities).toMatchObject({
      id: "opencode",
      agents: { discovery: "native" },
      sessions: { runScope: false, adoptLegacyRuns: false },
      results: { mechanism: "none", corrections: false },
      security: { nativePermissions: true, protectedPaths: "none", backgroundWork: "unobservable" },
    })
    expect("createRunScope" in adapter).toBe(false)
    const agents = await adapter.listAgents()
    expect(agents.find((agent) => agent.id === "primary")).toMatchObject({ selectable: false, reason: { code: "agent_missing_model" } })
    expect(agents.find((agent) => agent.id === "hidden")).toMatchObject({ selectable: false, reason: { code: "hidden_agent" } })
    expect(agents.find((agent) => agent.id === "sub")).toMatchObject({ selectable: false, reason: { code: "subagent_agent_not_selectable" } })
    await expect(adapter.createSession({ agentRef: "hidden", metadata: {} })).rejects.toThrow(/hidden and cannot be selected/u)
    expect(await adapter.resolveAgent("missing")).toBeUndefined()
  })

  it("requires a workspace for direct use", () => {
    const { api } = connection({ location: { directory: "" } })
    expect(() => createOpenCodeHarnessAdapter({ connection: api })).toThrow(/workspace/u)
  })

  it("creates a session with host workspace and preserves native permissions and long prompts", async () => {
    const calls: Calls = { creates: [], prompts: [], interrupts: [] }
    const fixture = connection({
      defaultModel: { providerID: "test", id: "model" },
      calls,
    })
    const adapter = createOpenCodeHarnessAdapter({ connection: fixture.api, workspace: "/workspace/other" })
    const session = await adapter.createSession({
      agentRef: "primary",
      title: "direct session",
      metadata: { owner: "host" },
    })
    expect(session.ref).toBe("ses_1")
    expect(calls.creates[0]).toMatchObject({
      agent: "primary",
      title: "direct session",
      location: { directory: "/workspace/other" },
      metadata: { owner: "host" },
      model: { providerID: "test", id: "model" },
    })
    expect(calls.creates[0]).not.toHaveProperty("permissions")

    const prompt = `任务🙂é ${"x".repeat(128 * 1024 + 1)}`
    await adapter.submit({ session: session.ref, submission: "msg_1", text: prompt })
    await adapter.submit({ session: session.ref, submission: "msg_2", text: "continue on the same session" })
    expect(calls.prompts).toEqual([
      { sessionID: "ses_1", id: "msg_1", text: prompt },
      { sessionID: "ses_1", id: "msg_2", text: "continue on the same session" },
    ])
    expect((calls.prompts[0]!.text as string).length).toBe(prompt.length)
  })

  it("observes terminal summaries, accounting, permissions, admission, cancellation, and recovery", async () => {
    const fixture = connection({
      defaultModel: { providerID: "test", id: "model" },
      session: {
        id: "ses_live",
        location: { directory: "/workspace/project" },
        time: { created: 1, busy: 4 },
        outcome: "succeeded",
        cost: 0.5,
        tokens: { input: 10, output: 20, reasoning: 5, cache: { read: 1, write: 2 } },
      },
      messages: [
        { id: "msg_1", type: "user", time: { created: 1 } },
        {
          id: "msg_2",
          type: "assistant",
          time: { created: 2 },
          content: [
            { type: "text", text: "finished direct work" },
            { type: "tool", name: "edit", executed: true, state: { status: "completed" } },
          ],
        },
      ],
      permissions: [{ id: "perm_1", action: "shell", resources: ["git status"] }],
    })
    const adapter = createOpenCodeHarnessAdapter({ connection: fixture.api })

    const running = await adapter.inspect("ses_live")
    expect(running).toMatchObject({ state: "running", usage: { complete: false } })
    expect(running.summary).toBeUndefined()

    fixture.sessions.set("ses_live", {
      ...fixture.sessions.get("ses_live")!,
      time: { created: 1, updated: 5, idle: 5, busy: 4 },
    })
    const done = await adapter.inspect("ses_live")
    expect(done).toMatchObject({
      state: "succeeded",
      finishedAt: 5,
      summary: "finished direct work",
      usage: { input: 10, output: 20, costUSD: 0.5, complete: true },
      audit: { mutatingToolCalls: 1 },
    })

    expect(await adapter.pendingPermissions("ses_live")).toEqual({
      state: "pending",
      items: [{ requestID: "perm_1", action: "shell", resources: ["git status"] }],
    })
    expect(await adapter.submissionState("ses_live", "msg_1")).toBe("admitted")
    expect(await adapter.submissionState("ses_live", "msg_missing")).toBe("unknown")

    expect(await adapter.cancel("ses_live")).toBe(true)
    expect(fixture.calls.interrupts).toEqual([{ sessionID: "ses_live", resume: false }])
    // Acceptance is not termination: without a terminal native observation it still runs.
    fixture.sessions.set("ses_live", {
      ...fixture.sessions.get("ses_live")!,
      time: { created: 1, updated: 5, idle: 5, busy: 6 },
    })
    expect((await adapter.inspect("ses_live")).state).toBe("running")
    fixture.sessions.set("ses_live", {
      ...fixture.sessions.get("ses_live")!,
      time: { created: 1, updated: 7, idle: 7, busy: 6 },
      outcome: "interrupted",
    })
    fixture.setMessages([
      { id: "msg_1", type: "user", time: { created: 1 } },
      {
        id: "msg_idle", type: "idle", time: { created: 7 }, outcome: "interrupted",
        error: { type: "ProviderRateLimit", message: "rate limited", status: 429, retryAfterMs: 9_000 },
      },
    ])
    expect(await adapter.inspect("ses_live")).toMatchObject({
      state: "interrupted",
      error: { message: "rate limited", type: "ProviderRateLimit", retryAfterMs: 9_000 },
      interruption: { cause: "transient_provider_failure", retryable: true, type: "ProviderRateLimit", retryAfterMs: 9_000 },
    })

    await expect(adapter.recoverSession({
      ref: "ses_live",
      metadata: {},
      workspace: "/workspace/project",
    })).resolves.toBe("created")
    await expect(adapter.recoverSession({ ref: "ses_missing", metadata: {} })).resolves.toBe("missing")
  })

  it("returns unknown when permission or admission inspection cannot be proven", async () => {
    const fixture = connection({
      defaultModel: { providerID: "test", id: "model" },
      session: {
        id: "ses_unknown",
        location: { directory: "/workspace/project" },
        time: { created: 1, idle: 2 },
        outcome: "succeeded",
      },
    })
    const adapter = createOpenCodeHarnessAdapter({ connection: fixture.api })
    const failing = createOpenCodeHarnessAdapter({
      connection: {
        ...fixture.api,
        permission: { list: async () => { throw new Error("permission API unavailable") } },
        session: {
          ...fixture.api.session,
          context: async () => { throw new Error("history unavailable") },
          interrupt: async () => ({ interrupted: false }),
        },
      },
    })
    expect(await failing.pendingPermissions("ses_unknown")).toEqual({ state: "unknown" })
    expect(await failing.submissionState("ses_unknown", "msg_1")).toBe("unknown")
    expect(await failing.cancel("ses_unknown")).toBe(false)
    await expect(failing.recoverSession({
      ref: "ses_unknown",
      metadata: {},
    })).resolves.toBe("created")
  })
})
