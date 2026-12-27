import { describe, expect, it } from "vitest"
import { registerToolHooks } from "../../src/adapters/opencode/tool-hooks.js"
import { RunScopeGuard } from "../../src/adapters/opencode/run-scope-guard.js"
import { createInvocationRegistry } from "../../src/execution/report-intake.js"

type Hook = (event: {
  tool: string
  sessionID: string
  agent: string
  messageID: string
  id: string
  input: unknown
}) => Promise<void> | void

type SessionEntry = { id: string; metadata?: Record<string, unknown>; parentID?: string }
type Lookup = (sessionID: string) => Promise<SessionEntry>

async function setup(
  protectedPaths: string[] = [],
  allowBackgroundWork = false,
  options: { sessions?: Map<string, SessionEntry>; lookup?: Lookup; roots?: string[] } = {},
) {
  let hook: Hook | undefined
  const sessions = options.sessions ?? new Map<string, SessionEntry>()
  sessions.set("session_1", { id: "session_1", metadata: { kind: "workflow-node" } })
  sessions.set("other_session", { id: "other_session" })
  const lookup: Lookup = options.lookup ?? (async (sessionID) => {
    const session = sessions.get(sessionID)
    if (!session) throw new Error(`missing session ${sessionID}`)
    return session
  })
  const runScopes = new RunScopeGuard(lookup)
  for (const root of options.roots ?? []) runScopes.registerRoot(root)
  const ctx = {
    location: { project: { directory: "/project" } },
    session: {
      get: async ({ sessionID }: { sessionID: string }) => lookup(sessionID),
    },
    tool: {
      hook: async (_name: string, callback: Hook) => {
        hook = callback
        return () => undefined
      },
    },
  } as never
  const invocations = createInvocationRegistry()
  invocations.register({
    runID: "run_1",
    projectID: "project_1",
    stepID: "step_1",
    sessionID: "session_1",
    nodeID: "developer",
    allowedOutcomes: [],
    attempt: 1,
    reported: 0,
  })
  await registerToolHooks(ctx, invocations, { allowBackgroundWork, protectedPaths }, runScopes)
  if (!hook) throw new Error("hook was not registered")
  return {
    hook,
    invocations,
    runScopes,
    sessions,
  }
}

function event(tool: string, input: unknown, sessionID = "session_1") {
  return { tool, sessionID, agent: "developer", messageID: "message_1", id: "call_1", input }
}

describe("workflow tool hooks", () => {
  it("blocks edits to OpenCode configuration", async () => {
    const { hook } = await setup()
    await expect(hook(event("edit", { path: ".opencode/agents/po.md", oldString: "a", newString: "b" }))).rejects.toThrow(
      /protected configuration path "\.opencode"/,
    )
    await expect(hook(event("write", { path: "opencode.json", content: "{}" }))).rejects.toThrow(/protected configuration path/)
    await expect(hook(event("write", { path: ".flowgraph/development.yaml", content: "" }))).rejects.toThrow(
      /protected configuration path "\.flowgraph"/,
    )
    await expect(hook(event("write", { path: ".flowgraph/state/record.json", content: "" }))).rejects.toThrow(
      /protected configuration path "\.flowgraph"/,
    )
  })

  it("blocks every known file tool on an add, update, delete, or move", async () => {
    const { hook } = await setup()
    for (const tool of ["edit", "write"]) {
      await expect(hook(event(tool, { path: ".opencode/agents/po.md" }))).rejects.toThrow(/protected configuration path/)
    }
    for (const patchText of [
      "*** Begin Patch\n*** Add File: .opencode/agents/new.md\n*** End Patch",
      "*** Begin Patch\n*** Update File: opencode.json\n*** End Patch",
      "*** Begin Patch\n*** Delete File: .opencode/workflows/development.yaml\n*** End Patch",
      "*** Begin Patch\n*** Update File: src/app.ts\n*** Move to: AGENTS.md\n*** End Patch",
    ]) {
      await expect(hook(event("patch", { patchText }))).rejects.toThrow(/protected configuration path/)
    }
  })

  it("normalizes relative, absolute, and traversal paths before matching", async () => {
    const { hook } = await setup()
    await expect(hook(event("write", { path: "/project/.opencode/agents/po.md", content: "" }))).rejects.toThrow(
      /protected configuration path "\.opencode"/,
    )
    await expect(hook(event("write", { path: "./.github/workflows/release.yml", content: "" }))).rejects.toThrow(
      /protected configuration path "\.github"/,
    )
    await expect(hook(event("write", { path: "src/../opencode.jsonc", content: "" }))).rejects.toThrow(
      /protected configuration path "opencode\.jsonc"/,
    )
    await expect(hook(event("write", { path: "../outside/opencode.json", content: "" }))).resolves.toBeUndefined()
    await expect(hook(event("write", { path: "/tmp/opencode.json", content: "" }))).resolves.toBeUndefined()
  })

  it("blocks destructive shell commands against configuration", async () => {
    const { hook } = await setup()
    for (const command of [
      "rm -rf .opencode",
      "rm -rf .flowgraph",
      "rmdir .opencode",
      "mv build .opencode/agents",
      "cp secret opencode.json",
      "install -m 644 x .github/workflows/x.yml",
      "truncate -s 0 AGENTS.md",
      "shred -u .git/config",
      "echo x | tee .opencode/workflows/x.yaml",
      "sed -i s/reviewer/review/ .opencode/agents/po.md",
      "perl -i -pe s/a/b/ opencode.json",
      "find .opencode -delete",
      "git rm -r .opencode/workflows",
      "git clean -fd",
      "git reset --hard .opencode",
      "git restore .github",
      "git checkout -- .opencode/agents",
      "echo x > opencode.json",
      "echo x >> AGENTS.md",
    ]) {
      await expect(hook(event("shell", { command })), command).rejects.toThrow(/protected configuration path/)
    }
  })

  it("blocks a mutation from a protected working directory", async () => {
    const { hook } = await setup()
    await expect(hook(event("shell", { command: "rm -rf build", workdir: ".opencode" }))).rejects.toThrow(
      /protected configuration path "\.opencode"/,
    )
    await expect(hook(event("shell", { command: "rm -rf build", workdir: "/project/.git" }))).rejects.toThrow(
      /protected configuration path "\.git"/,
    )
    await expect(hook(event("shell", { command: "rm -rf build", workdir: "src" }))).resolves.toBeUndefined()
  })

  it("allows normal edits and read-only access", async () => {
    const { hook } = await setup()
    await expect(hook(event("edit", { path: "src/app.ts", oldString: "a", newString: "b" }))).resolves.toBeUndefined()
    await expect(hook(event("shell", { command: "cat .opencode/workflows/product-delivery.yaml" }))).resolves.toBeUndefined()
    await expect(hook(event("shell", { command: "git status" }))).resolves.toBeUndefined()
  })

  it("blocks background execution unless allowBackgroundWork opts out", async () => {
    const { hook } = await setup()
    await expect(hook(event("shell", { command: "sleep 1", background: true }))).rejects.toThrow(/background shell execution is disabled/)
    await expect(hook(event("subagent", { background: true }))).rejects.toThrow(/background subagent execution is disabled/)

    const { hook: optedOut } = await setup([], true)
    await expect(optedOut(event("shell", { command: "sleep 1", background: true }))).resolves.toBeUndefined()
  })

  // Heuristic only: these commands can modify protected paths, but the guard does not
  // parse interpreters. Native permissions remain the security boundary.
  it("does not classify interpreter commands or symlink targets", async () => {
    const { hook } = await setup()
    await expect(
      hook(event("shell", { command: "python -c \"open('.opencode/agents/po.md','w').write('x')\"" })),
    ).resolves.toBeUndefined()
    await expect(
      hook(event("shell", { command: "node -e \"require('fs').rmSync('.git',{recursive:true})\"" })),
    ).resolves.toBeUndefined()
    await expect(hook(event("shell", { command: 'bash -c "rm -rf .opencode"' }))).resolves.toBeUndefined()
    await expect(hook(event("write", { path: "config-link/agents/po.md", content: "" }))).resolves.toBeUndefined()
  })

  it("ignores non-workflow ordinary sessions", async () => {
    const { hook } = await setup()
    await expect(hook(event("edit", { path: ".opencode/agents/po.md" }, "other_session"))).resolves.toBeUndefined()
  })

  it("accepts extra protected paths", async () => {
    const { hook } = await setup(["infra"])
    await expect(hook(event("write", { path: "infra/main.tf", content: "" }))).rejects.toThrow(/protected configuration path "infra"/)
  })

  it("blocks all root-session tool categories, including read-only and custom tools", async () => {
    const { hook } = await setup([], false, {
      sessions: new Map([
        ["root", {
          id: "root",
          metadata: { plugin: "flowgraph", kind: "workflow-run", runID: "run_1", workflowID: "sample" },
        }],
      ]),
    })
    for (const [tool, input] of [
      ["edit", { path: "src/app.ts", oldString: "a", newString: "b" }],
      ["write", { path: "src/new.ts", content: "x" }],
      ["patch", { patchText: "*** Begin Patch\n*** Add File: src/new.ts\n*** End Patch" }],
      ["shell", { command: "echo hi" }],
      ["shell", { command: "git status" }],
      ["shell", { command: "git commit -m nope" }],
      ["shell", { command: "sleep 1", background: true }],
      ["subagent", { prompt: "do work" }],
      ["mcp__custom__tool", { value: 1 }],
      ["custom-tool", {}],
      ["flowgraph_report", { outcome: "done", summary: "x", feedback: "", evidence: [] }],
      ["flowgraph_memory", { action: "list" }],
    ] as const) {
      await expect(hook(event(tool, input, "root")), tool).rejects.toThrow(/run-scope sessions are grouping-only/u)
    }
  })

  it("blocks a metadata-identified root after a cold process start", async () => {
    const { hook } = await setup([], false, {
      sessions: new Map([
        ["root", {
          id: "root",
          metadata: { plugin: "flowgraph", kind: "workflow-run" },
        }],
      ]),
    })
    await expect(hook(event("write", { path: "src/new.ts", content: "x" }, "root")))
      .rejects.toThrow(/run-scope sessions are grouping-only/u)
  })

  it("keeps child node sessions fully executable when not registered as roots", async () => {
    const { hook, sessions } = await setup()
    sessions.set("child", {
      id: "child",
      parentID: "root",
      metadata: { plugin: "flowgraph", kind: "workflow-node", runSessionID: "root" },
    })
    // Even legacy node metadata without the full workflow marker remains executable.
    await expect(hook(event("write", { path: "src/child.ts", content: "ok" }, "child"))).resolves.toBeUndefined()
    sessions.set("ordinary", { id: "ordinary" })
    await expect(hook(event("shell", { command: "git commit -m ok" }, "ordinary"))).resolves.toBeUndefined()
  })

  it("fails closed on lookup failure without caching, then retries classification", async () => {
    let calls = 0
    const { hook } = await setup([], false, {
      lookup: async (sessionID) => {
        calls += 1
        if (calls === 1) throw new Error("metadata unavailable")
        return { id: sessionID, metadata: { plugin: "flowgraph", kind: "workflow-run" } }
      },
    })
    await expect(hook(event("write", { path: "src/new.ts", content: "x" }, "root")))
      .rejects.toThrow(/cannot verify whether session/u)
    await expect(hook(event("write", { path: "src/new.ts", content: "x" }, "root")))
      .rejects.toThrow(/run-scope sessions are grouping-only/u)
    expect(calls).toBe(2)
  })

  it("rejects unknown-session tools when lookup fails and allows after successful verification", async () => {
    let calls = 0
    const { hook } = await setup([], false, {
      lookup: async (sessionID) => {
        calls += 1
        if (calls === 1) throw new Error("metadata unavailable")
        return { id: sessionID }
      },
    })
    await expect(hook(event("write", { path: "src/ordinary.ts", content: "x" }, "normal")))
      .rejects.toThrow(/cannot verify whether session/u)
    await expect(hook(event("write", { path: "src/ordinary.ts", content: "x" }, "normal")))
      .resolves.toBeUndefined()
    expect(calls).toBe(2)
  })

  it("rejects malformed, partial, and conflicting reserved metadata", async () => {
    const { hook } = await setup([], false, {
      sessions: new Map([
        ["partial", { id: "partial", metadata: { plugin: "flowgraph" } }],
        ["kind-only", { id: "kind-only", metadata: { kind: "workflow-run" } }],
        ["malformed", { id: "malformed", metadata: { plugin: 3 } }],
        ["node-only", { id: "node-only", metadata: { plugin: "flowgraph", kind: "workflow-node" } }],
      ]),
    })
    await expect(hook(event("write", { path: "a", content: "x" }, "partial"))).rejects.toThrow(/cannot verify/u)
    await expect(hook(event("write", { path: "a", content: "x" }, "kind-only"))).rejects.toThrow(/cannot verify/u)
    await expect(hook(event("write", { path: "a", content: "x" }, "malformed"))).rejects.toThrow(/cannot verify/u)
    // A workflow-node marker alone is ordinary for root guarding; child permissions are not restricted here.
    await expect(hook(event("write", { path: "a", content: "x" }, "node-only"))).resolves.toBeUndefined()
  })
})
