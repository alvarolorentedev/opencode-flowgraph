import { describe, expect, it } from "vitest"
import { OpenCodeAdapter, type OpenCodePluginContext } from "../../../src/adapters/opencode/runtime.js"

type Calls = {
  create?: Record<string, unknown>
  creates?: Record<string, unknown>[]
  prompt?: Record<string, unknown>
  interrupt?: Record<string, unknown>
}

function context(options: {
  version?: string
  defaultModel?: { providerID: string; id: string } | undefined
  models?: { providerID: string; id: string }[]
  session?: Record<string, unknown>
  messages?: unknown[]
  permissions?: unknown[]
  calls?: Calls
  options?: Record<string, unknown>
  locationDirectory?: string
  subscribe?: (options?: { types?: readonly string[]; signal?: AbortSignal }) => AsyncIterable<unknown>
} = {}): OpenCodePluginContext {
  const calls = options.calls ?? {}
  return {
    app: { version: options.version ?? "2.2.5" },
    location: {
      directory: options.locationDirectory ?? "/project",
      project: { id: "prj_1", canonical: "/project", directory: "/project" },
    },
    options: options.options ?? {},
    event: {
      subscribe: options.subscribe ?? (() => (async function* () {})()),
    },
    agent: {
      list: async () => ({
        data: [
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
      create: async (input: Record<string, unknown>) => {
        calls.create = input
        calls.creates ??= []
        calls.creates.push(input)
        return {
          id: typeof input.id === "string" ? input.id : `sess_node_${calls.creates.length}`,
          location: (input.location as { directory: string } | undefined) ?? {
            directory: options.locationDirectory ?? "/project",
          },
          ...(typeof input.parentID === "string" ? { parentID: input.parentID } : {}),
          ...(input.metadata === undefined || input.metadata === null
            ? {}
            : { metadata: input.metadata as Record<string, unknown> }),
        }
      },
      prompt: async (input: Record<string, unknown>) => {
        calls.prompt = input
        return { id: String(input.id) }
      },
      interrupt: async (input: Record<string, unknown>) => {
        calls.interrupt = input
        return { interrupted: true }
      },
      get: async () => options.session ?? {
        id: "sess_1",
        time: { created: 1, updated: 2, idle: 3 },
        outcome: "succeeded",
        cost: 0.5,
        tokens: { input: 10, output: 20, reasoning: 5, cache: { read: 1, write: 2 } },
      },
      context: async () => options.messages ?? [],
    },
    permission: {
      list: async () => options.permissions ?? [],
    },
  } as unknown as OpenCodePluginContext
}

function eventFeed() {
  const queue: unknown[] = []
  let wait: (() => void) | undefined
  let closed = false
  const wake = () => {
    const resolve = wait
    wait = undefined
    resolve?.()
  }
  return {
    push(event: unknown) {
      queue.push(event)
      wake()
    },
    close() {
      closed = true
      wake()
    },
    async *stream(signal?: AbortSignal): AsyncIterable<unknown> {
      while (!closed && !signal?.aborted) {
        if (queue.length === 0) {
          await new Promise<void>((resolve) => {
            wait = resolve
            signal?.addEventListener("abort", () => {
              if (wait === resolve) wait = undefined
              resolve()
            }, { once: true })
          })
          continue
        }
        yield queue.shift()
      }
    },
  }
}

describe("OpenCodeAdapter", () => {
  it("reserves native session references on supported OpenCode releases", () => {
    expect(new OpenCodeAdapter(context({ version: "2.6.6" })).reserveSessionRef()).toMatch(/^ses_[0-9a-f]{32}$/u)
    expect(new OpenCodeAdapter(context({ version: "2.3.2" })).reserveSessionRef()).toMatch(/^ses_[0-9a-f]{32}$/u)
    expect(new OpenCodeAdapter(context({ version: "2.2.5" })).reserveSessionRef()).toBeUndefined()
  })

  it("reports background work as blocked unless the option opts out", () => {
    expect(new OpenCodeAdapter(context()).capabilities.security.backgroundWork).toBe("blocked")
    expect(
      new OpenCodeAdapter(context({ options: { allowBackgroundWork: true } })).capabilities.security.backgroundWork,
    ).toBe("unobservable")
  })

  it("reports protected paths as best-effort, not a full interception guarantee", () => {
    const capabilities = new OpenCodeAdapter(context()).capabilities
    expect(capabilities.security.protectedPaths).toBe("best_effort")
    expect(capabilities.security.nativePermissions).toBe(true)
  })

  it("maps native agents to selectable descriptors", async () => {
    const adapter = new OpenCodeAdapter(context({ defaultModel: { providerID: "test", id: "model" } }))
    const agents = await adapter.listAgents()
    expect(agents.find((agent) => agent.id === "primary")).toMatchObject({ selectable: true, mode: "primary" })
    expect(agents.find((agent) => agent.id === "hidden")).toMatchObject({
      selectable: false,
      reason: { code: "hidden_agent" },
    })
    expect(agents.find((agent) => agent.id === "sub")).toMatchObject({
      selectable: false,
      reason: { code: "subagent_agent_not_selectable" },
    })
    expect(agents.find((agent) => agent.id === "modeled")).toMatchObject({
      selectable: true,
      model: { providerID: "test", id: "model" },
    })
  })

  it("rejects an agent with no model when there is no default", async () => {
    const adapter = new OpenCodeAdapter(context({ defaultModel: undefined }))
    const agents = await adapter.listAgents()
    expect(agents.find((agent) => agent.id === "primary")).toMatchObject({
      selectable: false,
      reason: { code: "agent_missing_model" },
    })
  })

  it("creates, submits, inspects, and cancels native work", async () => {
    const calls: Calls = {}
    const adapter = new OpenCodeAdapter(context({
      defaultModel: { providerID: "test", id: "model" },
      calls,
      messages: [
        { id: "msg_1", type: "user", time: { created: 1 } },
        {
          id: "msg_2",
          type: "assistant",
          time: { created: 2 },
          content: [{ type: "tool", name: "edit", executed: true, state: { status: "completed" } }],
        },
      ],
    }))

    const scope = await adapter.createRunScope!({ title: "run", metadata: { runID: "run_1" } })
    expect(scope.ref).toBe("sess_node_1")
    const session = await adapter.createSession({
      parent: scope.ref,
      agentRef: "primary",
      title: "node",
      metadata: {},
    })
    expect(session.ref).toBe("sess_node_2")
    expect(calls.create).toMatchObject({
      parentID: "sess_node_1",
      title: "node",
      metadata: { runSessionID: "sess_node_1" },
      model: { providerID: "test", id: "model" },
    })

    await adapter.submit({ session: session.ref, submission: "msg_1", text: "do it" })
    expect(calls.prompt).toMatchObject({ sessionID: "sess_node_2", id: "msg_1", text: "do it" })

    const snapshot = await adapter.inspect(session.ref)
    expect(snapshot).toMatchObject({
      state: "succeeded",
      finishedAt: 3,
      usage: { input: 10, output: 20, costUSD: 0.5 },
      audit: { mutatingToolCalls: 1 },
    })
    expect(snapshot.audit?.toolCalls[0]).toMatchObject({ name: "edit", mutating: true })

    expect(await adapter.pendingPermissions(session.ref)).toEqual({ state: "none" })
    expect(await adapter.submissionState!(session.ref, "msg_1")).toBe("admitted")
    expect(await adapter.cancel(session.ref)).toBe(true)
    expect(calls.interrupt).toMatchObject({ sessionID: "sess_node_2", resume: false })
  })

  it("forwards long multibyte prompt text unchanged to the native session", async () => {
    const calls: Calls = {}
    const adapter = new OpenCodeAdapter(context({ defaultModel: { providerID: "test", id: "model" }, calls }))
    const text = `# Workflow node: developer\n<objective>\n${"任务🙂é".repeat(10_000)}${"x".repeat(128 * 1024)}\n</objective>\n`
    await adapter.submit({ session: "sess_node", submission: "msg_long", text })
    expect(calls.prompt).toMatchObject({ sessionID: "sess_node", id: "msg_long", text })
    expect((calls.prompt?.text as string).length).toBe(text.length)
    expect(calls.prompt?.text).not.toContain("[truncated]")
  })

  it("omits title when unspecified so OpenCode can name sessions natively", async () => {
    const calls: Calls = {}
    const adapter = new OpenCodeAdapter(context({
      defaultModel: { providerID: "test", id: "model" },
      calls,
    }))

    const scope = await adapter.createRunScope!({ metadata: { runID: "run_1" } })
    expect(calls.create).not.toHaveProperty("title")
    await adapter.createSession({
      parent: scope.ref,
      agentRef: "primary",
      metadata: { runID: "run_1" },
    })
    expect(calls.create).not.toHaveProperty("title")
    expect(calls.create).toMatchObject({ parentID: scope.ref, metadata: { runSessionID: scope.ref } })

    await adapter.createRunScope!({ title: "Development · Implement dark mode", metadata: {} })
    expect(calls.create).toHaveProperty("title", "Development · Implement dark mode")
  })

  it("does not reject a recovered session whose title was changed by the user", async () => {
    const adapter = new OpenCodeAdapter(context({
      defaultModel: { providerID: "test", id: "model" },
      session: {
        id: "ses_custom",
        title: "Renamed by user",
        location: { directory: "/project" },
        parentID: "ses_parent",
        metadata: { runID: "run_1" },
      },
    }))
    await expect(adapter.recoverSession({
      ref: "ses_custom",
      parent: "ses_parent",
      metadata: { runID: "run_1" },
    })).resolves.toBe("created")
  })

  it("verifies root creation without a reserved session ID and rejects wrong returned metadata", async () => {
    const roots: string[] = []
    const ctx = context({ version: "2.6.6", defaultModel: { providerID: "test", id: "model" } })
    const originalCreate = ctx.session.create.bind(ctx.session)
    const adapter = new OpenCodeAdapter(ctx, { runScopes: { registerRoot: (id) => roots.push(id) } })
    expect(adapter.reserveSessionRef()).toBeDefined()
    const noReserve = new OpenCodeAdapter(
      context({ version: "2.6.7", defaultModel: { providerID: "test", id: "model" } }),
    )
    expect(noReserve.reserveSessionRef()).toBeUndefined()

    const rootMetadata = { plugin: "flowgraph", kind: "workflow-run", runID: "run_1", workflowID: "sample" }
    ;(ctx.session as unknown as { create: typeof originalCreate }).create = async () => ({
      id: "sess_generated",
      location: { directory: "/project" },
      metadata: { plugin: "flowgraph", kind: "workflow-node" },
    })
    await expect(adapter.createRunScope({ metadata: rootMetadata })).rejects.toThrow(/requested execution identity/u)
    ;(ctx.session as unknown as { create: typeof originalCreate }).create = async () => ({
      id: "sess_generated",
      location: { directory: "/project" },
      metadata: { ...rootMetadata },
      parentID: "unexpected-parent",
    })
    await expect(adapter.createRunScope({ metadata: rootMetadata })).rejects.toThrow(/requested execution identity/u)
    ;(ctx.session as unknown as { create: typeof originalCreate }).create = async () => ({
      id: "sess_generated",
      location: { directory: "/other" },
      metadata: { ...rootMetadata },
    })
    await expect(adapter.createRunScope({ metadata: rootMetadata })).rejects.toThrow(/requested execution identity/u)
    ;(ctx.session as unknown as { create: typeof originalCreate }).create = async () => ({
      id: "sess_generated",
      location: { directory: "/project" },
      metadata: { ...rootMetadata },
    })
    await expect(adapter.createRunScope({ metadata: rootMetadata })).resolves.toEqual({ ref: "sess_generated" })
    expect(roots).toEqual(["sess_generated"])

    const reserved = new OpenCodeAdapter(ctx, { runScopes: { registerRoot: (id) => roots.push(id) } })
    ;(ctx.session as unknown as { create: typeof originalCreate }).create = async () => ({
      id: "sess_other",
      location: { directory: "/project" },
      metadata: { ...rootMetadata },
    })
    await expect(reserved.createRunScope({ ref: "ses_reserved", metadata: rootMetadata }))
      .rejects.toThrow(/requested execution identity/u)
  })

  it("verifies derived child runSessionID metadata even without a reserved ID", async () => {
    const ctx = context({ defaultModel: { providerID: "test", id: "model" } })
    ;(ctx.session as unknown as { create: (input: Record<string, unknown>) => Promise<Record<string, unknown>> }).create =
      async (input) => ({
        id: "sess_child",
        location: { directory: "/project" },
        parentID: input.parentID,
        metadata: input.metadata,
      })
    const adapter = new OpenCodeAdapter(ctx)
    const session = await adapter.createRunScope({ metadata: { plugin: "flowgraph", kind: "workflow-run" } })
    ;(ctx.session as unknown as { create: (input: Record<string, unknown>) => Promise<Record<string, unknown>> }).create =
      async (input) => ({
        id: "sess_child",
        location: { directory: "/project" },
        parentID: input.parentID,
        metadata: { nodeID: "node" },
      })
    await expect(adapter.createSession({
      parent: session.ref,
      agentRef: "primary",
      metadata: { nodeID: "node" },
    })).rejects.toThrow(/requested execution identity/u)
  })

  it("registers verified recovered roots but not child sessions", async () => {
    const roots: string[] = []
    const rootAdapter = new OpenCodeAdapter(context({
      session: {
        id: "sess_root",
        location: { directory: "/project" },
        metadata: { plugin: "flowgraph", kind: "workflow-run", runID: "run_1", workflowID: "sample" },
      },
    }), { runScopes: { registerRoot: (id) => roots.push(id) } })
    await expect(rootAdapter.recoverSession({
      ref: "sess_root",
      metadata: { plugin: "flowgraph", kind: "workflow-run", runID: "run_1", workflowID: "sample" },
    })).resolves.toBe("created")
    const childAdapter = new OpenCodeAdapter(context({
      session: {
        id: "sess_child",
        parentID: "sess_root",
        location: { directory: "/project" },
        metadata: { plugin: "flowgraph", kind: "workflow-node", runID: "run_1", runSessionID: "sess_root" },
      },
    }), { runScopes: { registerRoot: (id) => roots.push(id) } })
    await expect(childAdapter.recoverSession({
      ref: "sess_child",
      parent: "sess_root",
      metadata: { plugin: "flowgraph", kind: "workflow-node", runID: "run_1" },
    })).resolves.toBe("created")
    expect(roots).toEqual(["sess_root"])
  })

  it("uses the optional coordinator model for the run scope only", async () => {
    const calls: Calls = {}
    const adapter = new OpenCodeAdapter(context({
      defaultModel: { providerID: "test", id: "model" },
      models: [
        { providerID: "test", id: "model" },
        { providerID: "test", id: "coordinator" },
      ],
      calls,
      options: { coordinatorModel: "test/coordinator#low" },
    }))

    await adapter.createRunScope!({ title: "run", metadata: { runID: "run_1" } })
    expect(calls.create).toMatchObject({
      model: { providerID: "test", id: "coordinator", variant: "low" },
    })
    expect(calls.create).not.toHaveProperty("permissions")

    await adapter.createSession({ agentRef: "modeled", title: "node", metadata: {} })
    expect(calls.create).toMatchObject({ model: { providerID: "test", id: "model" } })
    expect(calls.create).not.toHaveProperty("permissions")
  })

  it("ignores a malformed coordinator model instead of failing the run", async () => {
    const calls: Calls = {}
    const adapter = new OpenCodeAdapter(context({
      calls,
      options: { coordinatorModel: "not-a-model-reference" },
    }))

    await expect(adapter.createRunScope!({ title: "run", metadata: {} })).resolves.toMatchObject({
      ref: "sess_node_1",
    })
    expect(calls.create).not.toHaveProperty("model")
  })

  it("omits an unavailable coordinator model instead of failing the run", async () => {
    const calls: Calls = {}
    const adapter = new OpenCodeAdapter(context({
      calls,
      models: [{ providerID: "test", id: "model" }],
      options: { coordinatorModel: "test/coordinator#low" },
    }))

    await expect(adapter.createRunScope!({ title: "run", metadata: {} })).resolves.toMatchObject({
      ref: "sess_node_1",
    })
    expect(calls.create).not.toHaveProperty("model")
  })

  it("marks running observations partial and terminal observations complete only with final totals", async () => {
    const running = new OpenCodeAdapter(context({
      defaultModel: { providerID: "test", id: "model" },
      session: {
        id: "sess_running",
        time: { created: 1, updated: 2 },
        cost: 0.5,
        tokens: { input: 10, output: 20, reasoning: 5, cache: { read: 1, write: 2 } },
      },
    }))
    const runningSnapshot = await running.inspect("sess_running")
    expect(runningSnapshot.state).toBe("running")
    expect(runningSnapshot.usage?.complete).toBe(false)

    const interrupted = new OpenCodeAdapter(context({
      defaultModel: { providerID: "test", id: "model" },
      session: {
        id: "sess_interrupted",
        time: { created: 1, updated: 2, idle: 3 },
        outcome: "interrupted",
        cost: 0.5,
        tokens: { input: 10, output: 20, reasoning: 5, cache: { read: 1, write: 2 } },
      },
    }))
    expect((await interrupted.inspect("sess_interrupted")).usage?.complete).toBe(true)

    const unavailable = new OpenCodeAdapter(context({
      defaultModel: { providerID: "test", id: "model" },
      session: {
        id: "sess_failed",
        time: { created: 1, updated: 2, idle: 3 },
        outcome: "failed",
        cost: 0.5,
      },
    }))
    const unavailableSnapshot = await unavailable.inspect("sess_failed")
    expect(unavailableSnapshot.usage).toBeUndefined()
  })

  it("does not fabricate complete usage when the native session cannot be retrieved", async () => {
    const adapter = new OpenCodeAdapter({
      ...context({ defaultModel: { providerID: "test", id: "model" } }),
      session: {
        ...context().session,
        get: async () => { throw new Error("native session unavailable") },
      },
    } as unknown as OpenCodePluginContext)
    await expect(adapter.inspect("sess_missing")).rejects.toThrow(/unavailable/)
  })

  it("treats a new busy timestamp as running when a previous outcome remains on the session", async () => {
    const adapter = new OpenCodeAdapter(context({
      session: { id: "sess_node", time: { created: 1, updated: 4, idle: 3, busy: 4 }, outcome: "succeeded" },
    }))
    const snapshot = await adapter.inspect("sess_node")
    expect(snapshot.state).toBe("running")
    expect(snapshot.finishedAt).toBeUndefined()
  })

  it("resumes only compatible, quiescent sessions and never submits during resume", async () => {
    const calls: Calls = {}
    const session = {
      id: "sess_reuse",
      agent: "modeled",
      model: { providerID: "test", id: "model" },
      location: { directory: "/project" },
      metadata: { continuityKey: "continuity_1" },
      time: { created: 1, updated: 2, idle: 3 },
      outcome: "succeeded",
    }
    const adapterFor = (value: Record<string, unknown>, permissions: unknown[] = [], callsFor = {}) => new OpenCodeAdapter(context({
      defaultModel: { providerID: "test", id: "model" },
      calls: callsFor,
      session: value,
      permissions,
    }))
    const input = { ref: "sess_reuse", agentRef: "modeled", metadata: { continuityKey: "continuity_1" } }
    const callsFresh: Calls = {}
    const adapter = adapterFor(session, [], callsFresh)
    expect(adapter.capabilities.sessions.reuse).toBe(true)
    expect(await adapter.resumeSession!(input)).toBe("reusable")
    expect(callsFresh.prompt).toBeUndefined()

    expect(await adapterFor({ ...session, agent: "primary" }).resumeSession!(input)).toBe("incompatible")
    expect(await adapterFor({ ...session, model: { providerID: "test", id: "other" } }).resumeSession!(input)).toBe("incompatible")
    expect(await adapterFor({ ...session, metadata: { continuityKey: "other" } }).resumeSession!(input)).toBe("incompatible")
    expect(await adapterFor({ ...session, location: { directory: "/other" } }).resumeSession!(input)).toBe("incompatible")
    expect(await adapterFor({ ...session, outcome: "failed" }).resumeSession!(input)).toBe("incompatible")
    expect(await adapterFor({ ...session, time: { created: 1, updated: 4, busy: 4, idle: 3 } }).resumeSession!(input)).toBe("active")
    expect(await adapterFor(session, [{ id: "perm_1" }]).resumeSession!(input)).toBe("active")
    expect(await adapterFor({ ...session, time: { created: 1, updated: 2 }, outcome: undefined }).resumeSession!(input)).toBe("unknown")

    const missing = adapterFor(session)
    ;(missing as unknown as { ctx: OpenCodePluginContext }).ctx.session.get = async () => { throw { status: 404 } }
    expect(await missing.resumeSession!(input)).toBe("missing")
    const failingPermissions = new OpenCodeAdapter({
      ...context({ defaultModel: { providerID: "test", id: "model" } }),
      location: { directory: "/project" },
      session: { ...session },
      permission: { list: async () => { throw new Error("unavailable") } },
    } as unknown as OpenCodePluginContext)
    expect(await failingPermissions.resumeSession!(input)).toBe("unknown")
    expect(calls.prompt).toBeUndefined()
  })

  it("fails closed instead of submitting an overlapping turn and reports the current submission", async () => {
    const calls: Calls = {}
    const active = new OpenCodeAdapter(context({
      defaultModel: { providerID: "test", id: "model" },
      calls,
      session: {
        id: "sess_active",
        time: { created: 1, updated: 4, busy: 4, idle: 3 },
        outcome: "succeeded",
      },
    }))
    await expect(active.submit({ session: "sess_active", submission: "msg_new", text: "next" }))
      .rejects.toThrow(/already has a running turn/)
    expect(calls.prompt).toBeUndefined()

    const inspecting = new OpenCodeAdapter(context({
      defaultModel: { providerID: "test", id: "model" },
      session: {
        id: "sess_inspect",
        time: { created: 1, updated: 2, idle: 3 },
        outcome: "succeeded",
        cost: 0.1,
        tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
      },
      messages: [
        { id: "msg_old", type: "user", time: { created: 1 } },
        { id: "msg_current", type: "user", time: { created: 2 } },
        { id: "msg_assistant", type: "assistant", time: { created: 3 }, content: [] },
      ],
    }))
    expect((await inspecting.inspect("sess_inspect")).submission).toBe("msg_current")
  })

  it("notifies session changes from terminal events in the active location and stops on unsubscribe", async () => {
    const feed = eventFeed()
    let subscribed: { types?: readonly string[]; signal?: AbortSignal } | undefined
    const adapter = new OpenCodeAdapter(context({
      subscribe: (options) => {
        subscribed = options
        return feed.stream(options?.signal)
      },
    }))
    const seen: string[] = []
    const unsubscribe = adapter.observeSessionChanges((session) => seen.push(session))
    expect(subscribed?.types).toEqual([
      "session.idle",
      "session.status",
      "session.execution.succeeded",
      "session.execution.failed",
      "session.execution.interrupted",
    ])
    feed.push({ type: "session.idle", location: { directory: "/project" }, data: { sessionID: "sess_idle" } })
    feed.push({ type: "session.idle", location: { directory: "/other" }, data: { sessionID: "sess_other" } })
    feed.push({ type: "session.execution.succeeded", location: { directory: "/project" }, data: { sessionID: "sess_ok" } })
    feed.push({ type: "session.execution.failed", location: { directory: "/project" }, data: { sessionID: "sess_fail" } })
    feed.push({ type: "session.execution.interrupted", location: { directory: "/project" }, data: { sessionID: "sess_stop" } })
    feed.push({ type: "session.status", location: { directory: "/project" }, data: { sessionID: "sess_busy", status: { type: "busy" } } })
    feed.push({ type: "session.status", location: { directory: "/project" }, data: { sessionID: "sess_ready", status: { type: "idle" } } })
    feed.push({ type: "session.execution.started", location: { directory: "/project" }, data: { sessionID: "sess_started" } })
    feed.push({ type: "session.text.delta", location: { directory: "/project" }, data: { sessionID: "sess_text" } })
    await expect.poll(() => seen).toEqual(["sess_idle", "sess_ok", "sess_fail", "sess_stop", "sess_ready"])

    unsubscribe()
    expect(subscribed?.signal?.aborted).toBe(true)
    feed.push({ type: "session.idle", location: { directory: "/project" }, data: { sessionID: "sess_late" } })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(seen).toEqual(["sess_idle", "sess_ok", "sess_fail", "sess_stop", "sess_ready"])
    feed.close()
  })

  it("falls back to polling when session change subscription is unavailable", async () => {
    const adapter = new OpenCodeAdapter(context({
      subscribe: () => { throw new Error("event stream unavailable") },
    }))
    const seen: string[] = []
    const unsubscribe = adapter.observeSessionChanges((session) => seen.push(session))
    expect(typeof unsubscribe).toBe("function")
    await new Promise((resolve) => setTimeout(resolve, 20))
    unsubscribe()
    expect(seen).toEqual([])
  })

  it("maps pending permissions and returns unknown when the permission query fails", async () => {
    const adapter = new OpenCodeAdapter(context({
      defaultModel: { providerID: "test", id: "model" },
      permissions: [{ id: "perm_1", action: "shell", resources: ["git status"] }],
    }))
    expect(await adapter.pendingPermissions("sess_1")).toEqual({
      state: "pending",
      items: [{ requestID: "perm_1", action: "shell", resources: ["git status"] }],
    })

    const failing = new OpenCodeAdapter({
      ...context({ defaultModel: { providerID: "test", id: "model" } }),
      permission: { list: async () => { throw new Error("unavailable") } },
    } as unknown as OpenCodePluginContext)
    expect(await failing.pendingPermissions("sess_1")).toEqual({ state: "unknown" })
  })
})
