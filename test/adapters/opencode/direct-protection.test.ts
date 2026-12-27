import { describe, expect, it } from "vitest"
import { OpenCodeAdapter, type OpenCodeConnection, type OpenCodeSessionInfo } from "../../../src/adapters/opencode/runtime.js"
import { createOpenCodeHarnessAdapter } from "../../../src/harness/opencode.js"

type Calls = {
  creates: Record<string, unknown>[]
  prompts: Record<string, unknown>[]
}

function fixture(options: {
  sessions?: OpenCodeSessionInfo[]
  calls?: Calls
  version?: string
  failGet?: (sessionID: string) => boolean
} = {}) {
  const calls = options.calls ?? { creates: [], prompts: [] }
  const sessions = new Map<string, OpenCodeSessionInfo>()
  for (const session of options.sessions ?? []) sessions.set(session.id, session)
  const connection: OpenCodeConnection = {
    app: { version: options.version ?? "2.6.6" },
    location: {
      directory: "/project",
      project: { id: "prj_1", canonical: "/project", directory: "/project" },
    },
    options: {},
    agent: {
      list: async () => ({
        data: [
          { id: "primary", name: "Primary", mode: "primary", hidden: false, model: { providerID: "test", id: "model" } },
        ],
      }),
    },
    model: {
      default: async () => ({ providerID: "test", id: "model" }),
      list: async () => ({ data: [{ providerID: "test", id: "model" }] }),
    },
    session: {
      create: async (input) => {
        const normalized = input as Record<string, unknown>
        calls.creates.push(normalized)
        const id = typeof normalized.id === "string" ? normalized.id : `ses_${calls.creates.length}`
        const created: OpenCodeSessionInfo = {
          id,
          location: (normalized.location as { directory: string } | undefined) ?? { directory: "/project" },
          ...(typeof normalized.parentID === "string" ? { parentID: normalized.parentID } : {}),
          ...(normalized.metadata === undefined || normalized.metadata === null
            ? {}
            : { metadata: normalized.metadata as Record<string, unknown> }),
          time: { created: 1, updated: 1 },
        }
        sessions.set(id, created)
        return created
      },
      get: async ({ sessionID }) => {
        if (options.failGet?.(sessionID)) throw new Error(`lookup failed for ${sessionID}`)
        const session = sessions.get(sessionID)
        if (!session) throw Object.assign(new Error("session not found"), { status: 404 })
        return session
      },
      prompt: async (input) => {
        calls.prompts.push(input as unknown as Record<string, unknown>)
        return { id: input.id }
      },
      interrupt: async () => ({ interrupted: true }),
      context: async () => [],
    },
    permission: { list: async () => [] },
  }
  return { connection, calls, sessions }
}

function idleSession(
  id: string,
  parentID?: string,
  metadata?: Record<string, unknown>,
): OpenCodeSessionInfo {
  return {
    id,
    ...(parentID === undefined ? {} : { parentID }),
    ...(metadata === undefined ? {} : { metadata }),
    location: { directory: "/project" },
    time: { created: 1, updated: 2, idle: 2 },
    outcome: "succeeded",
  }
}

const rootMetadata = { plugin: "flowgraph", kind: "workflow-run", runID: "run_1", workflowID: "sample" }
const nodeMetadata = (rootID: string) => ({
  plugin: "flowgraph",
  kind: "workflow-node",
  runSessionID: rootID,
})

function direct(sessions: OpenCodeSessionInfo[], options: { failGet?: (id: string) => boolean; calls?: Calls } = {}) {
  const state = fixture({ sessions, ...options })
  const adapter = createOpenCodeHarnessAdapter({ connection: state.connection })
  const rawAdapter = new OpenCodeAdapter(state.connection, { direct: true })
  return { ...state, adapter, rawAdapter }
}

function nestedOrdinary() {
  return [
    idleSession("ordinary", undefined, {
      "taskfeed.managed": "true",
      "taskfeed.jobID": "job_1",
      "taskfeed.kind": "primary",
    }),
    idleSession("ordinary-child", "ordinary", { runSessionID: "ordinary" }),
    idleSession("ordinary-grandchild", "ordinary-child", { runSessionID: "ordinary-child" }),
  ]
}

describe("direct OpenCode run-scope protections", () => {
  it("disables run scopes in direct mode and omits createRunScope", async () => {
    const state = fixture()
    const adapter = createOpenCodeHarnessAdapter({ connection: state.connection })
    expect(adapter.capabilities.sessions.runScope).toBe(false)
    expect("createRunScope" in adapter).toBe(false)
    const plugin = new OpenCodeAdapter(state.connection)
    expect(plugin.capabilities.sessions.runScope).toBe(true)
    const directAdapter = new OpenCodeAdapter(state.connection, { direct: true })
    await expect(directAdapter.createRunScope({ metadata: rootMetadata })).rejects.toThrow(/cannot create run scopes/u)
  })

  it("rejects direct submission to a root and root-linked workflow children", async () => {
    const root = idleSession("root", undefined, rootMetadata)
    const child = idleSession("child", "root", nodeMetadata("root"))
    const state = direct([root, child])
    await expect(state.adapter.submit({ session: "root", submission: "m1", text: "do it" }))
      .rejects.toThrow(/connected to workflow run-scope root|run-scope/u)
    await expect(state.adapter.submit({ session: "child", submission: "m2", text: "do it" }))
      .rejects.toThrow(/run-scope/u)
    expect(state.calls.prompts).toHaveLength(0)
  })

  it("rejects submission to a native subagent below root -> workflow-node", async () => {
    const root = idleSession("root", undefined, rootMetadata)
    const node = idleSession("node", "root", nodeMetadata("root"))
    // Native subagent sessions carry no FlowGraph metadata; only their parent chain connects them to the root.
    const subagent = idleSession("subagent", "node")
    const state = direct([root, node, subagent])
    await expect(state.adapter.submit({ session: "subagent", submission: "m1", text: "work" }))
      .rejects.toThrow(/run-scope/u)
    expect(state.calls.prompts).toHaveLength(0)
  })

  it("rejects missing, malformed, and conflicting runSessionID associations", async () => {
    const root = idleSession("root", undefined, rootMetadata)
    const missing = idleSession("missing", "ordinary", { plugin: "flowgraph", kind: "workflow-node" })
    const nonString = idleSession("non-string", "ordinary", {
      plugin: "flowgraph", kind: "workflow-node", runSessionID: 7,
    })
    const conflict = idleSession("conflict", "root", {
      plugin: "flowgraph", kind: "workflow-node", runSessionID: "other-root",
    })
    const badAssociation = idleSession("bad-association", "ordinary", {
      plugin: "flowgraph", kind: "workflow-node", runSessionID: "ordinary",
    })
    const state = direct([
      root,
      idleSession("ordinary"),
      missing,
      nonString,
      conflict,
      badAssociation,
    ])
    for (const sessionID of ["missing", "non-string", "conflict", "bad-association"]) {
      await expect(state.adapter.submit({ session: sessionID, submission: `m-${sessionID}`, text: "work" }), sessionID)
        .rejects.toThrow(/runSessionID|ancestry|run-scope|workflow-node/u)
    }
    expect(state.calls.prompts).toHaveLength(0)
  })

  it("fails closed when a parent lookup fails at any intermediate level", async () => {
    const root = idleSession("root", undefined, rootMetadata)
    const node = idleSession("node", "root", nodeMetadata("root"))
    const intermediate = idleSession("intermediate", "node")
    const leaf = idleSession("leaf", "intermediate")
    const state = direct([root, node, intermediate, leaf], { failGet: (id) => id === "intermediate" })
    await expect(state.adapter.submit({ session: "leaf", submission: "m1", text: "work" }))
      .rejects.toThrow(/cannot verify direct OpenCode session ancestry/u)
    expect(state.calls.prompts).toHaveLength(0)

    const ordinaryChain = [
      idleSession("ordinary"),
      idleSession("ordinary-child", "ordinary", { runSessionID: "ordinary" }),
      idleSession("ordinary-grandchild", "ordinary-child", { runSessionID: "ordinary-child" }),
    ]
    const failing = direct(ordinaryChain, { failGet: (id) => id === "ordinary-child" })
    await expect(failing.adapter.submit({ session: "ordinary-grandchild", submission: "m1", text: "work" }))
      .rejects.toThrow(/cannot verify direct OpenCode session ancestry/u)
    expect(failing.calls.prompts).toHaveLength(0)
  })

  it("keeps ordinary nested sessions usable for submit, create, recover, and resume", async () => {
    const sessions = nestedOrdinary()
    sessions[2] = {
      ...sessions[2]!,
      agent: "primary",
      model: { providerID: "test", id: "model" },
      metadata: { continuityKey: "continuity_1", runSessionID: "ordinary-child" },
    }
    const state = direct(sessions)
    await expect(state.adapter.submit({ session: "ordinary-grandchild", submission: "m1", text: "continue" }))
      .resolves.toBeUndefined()
    expect(state.calls.prompts).toHaveLength(1)
    const created = await state.adapter.createSession({
      agentRef: "primary",
      parent: "ordinary-grandchild",
      metadata: { owner: "host" },
    })
    expect(created.ref).toBe("ses_1")
    await expect(state.adapter.recoverSession({
      ref: "ordinary-grandchild",
      parent: "ordinary-child",
      metadata: { continuityKey: "continuity_1" },
      workspace: "/project",
    })).resolves.toBe("created")
    await expect(state.rawAdapter.resumeSession!({
      ref: "ordinary-grandchild",
      agentRef: "primary",
      parent: "ordinary-child",
      metadata: { continuityKey: "continuity_1" },
    })).resolves.toBe("reusable")
  })

  it("rejects cyclic and excessively deep ancestry", async () => {
    const selfCycle = idleSession("self", "self")
    const first = idleSession("a", "b")
    const second = idleSession("b", "a")
    const twoCycle = direct([selfCycle, first, second])
    await expect(twoCycle.adapter.submit({ session: "self", submission: "m1", text: "work" }))
      .rejects.toThrow(/cycle/u)
    await expect(twoCycle.adapter.submit({ session: "a", submission: "m2", text: "work" }))
      .rejects.toThrow(/cycle/u)

    const deep: OpenCodeSessionInfo[] = []
    for (let index = 0; index < 33; index += 1) {
      deep.push(idleSession(`deep-${index}`, index === 0 ? undefined : `deep-${index - 1}`))
    }
    const tooDeep = direct(deep)
    await expect(tooDeep.adapter.submit({ session: "deep-32", submission: "m3", text: "work" }))
      .rejects.toThrow(/exceeds 32 sessions/u)
    expect(tooDeep.calls.prompts).toHaveLength(0)
  })

  it("rejects direct creation of root-like metadata or under unsafe ancestry before create", async () => {
    const root = idleSession("root", undefined, rootMetadata)
    const unsafeParent = idleSession("node", "root", nodeMetadata("root"))
    const state = direct([root, unsafeParent])
    for (const metadata of [
      rootMetadata,
      { plugin: "flowgraph" },
      { kind: "workflow-run" },
      { plugin: 1 },
      { plugin: "flowgraph", kind: "workflow-node" },
      { plugin: "flowgraph", kind: "workflow-node", runSessionID: "root" },
    ]) {
      await expect(state.adapter.createSession({
        agentRef: "primary",
        metadata: metadata as Record<string, string>,
      }), JSON.stringify(metadata)).rejects.toThrow(/root-like|cannot verify|runSessionID/u)
    }
    await expect(state.adapter.createSession({
      agentRef: "primary",
      parent: "root",
      metadata: { owner: "host" },
    })).rejects.toThrow(/run-scope/u)
    await expect(state.adapter.createSession({
      agentRef: "primary",
      parent: "node",
      metadata: { owner: "host" },
    })).rejects.toThrow(/run-scope/u)
    await expect(state.adapter.createSession({
      agentRef: "primary",
      metadata: { runSessionID: "root" } as Record<string, string>,
    })).rejects.toThrow(/runSessionID|parentID/u)
    expect(state.calls.creates).toHaveLength(0)

    const failing = direct([idleSession("ordinary")], { failGet: (id) => id === "ordinary" })
    await expect(failing.adapter.createSession({
      agentRef: "primary",
      parent: "ordinary",
      metadata: { owner: "host" },
    })).rejects.toThrow(/cannot verify direct OpenCode session ancestry/u)
    expect(failing.calls.creates).toHaveLength(0)
  })

  it("fails closed for direct recover and resume when ancestry is unsafe or unverifiable", async () => {
    const root = idleSession("root", undefined, rootMetadata)
    const node = idleSession("node", "root", nodeMetadata("root"))
    const state = direct([root, node])
    await expect(state.adapter.recoverSession({
      ref: "node",
      metadata: { plugin: "flowgraph", kind: "workflow-node", runSessionID: "root" },
      workspace: "/project",
    })).resolves.toBe("unknown")
    const missingAssociation = idleSession("missing-association", "root", {
      plugin: "flowgraph", kind: "workflow-node",
    })
    const missingState = direct([root, missingAssociation])
    await expect(missingState.adapter.recoverSession({
      ref: "missing-association",
      parent: "root",
      metadata: { plugin: "flowgraph", kind: "workflow-node" },
      workspace: "/project",
    })).resolves.toBe("unknown")
    await expect(state.rawAdapter.resumeSession!({
      ref: "node",
      agentRef: "primary",
      metadata: { continuityKey: "x" },
    })).resolves.toBe("unknown")

    const missingParent = direct([idleSession("ordinary-child", "missing", { runSessionID: "missing" })])
    await expect(missingParent.adapter.recoverSession({
      ref: "ordinary-child",
      metadata: {},
      workspace: "/project",
    })).resolves.toBe("unknown")
    await expect(missingParent.rawAdapter.resumeSession!({
      ref: "ordinary-child",
      agentRef: "primary",
      metadata: {},
    })).resolves.toBe("unknown")
    expect(state.calls.prompts).toHaveLength(0)
  })
})
