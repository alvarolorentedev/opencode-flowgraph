import { describe, expect, it } from "vitest"
import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import { route, serve, waitForWorkflow } from "./opencode-fixture.js"

const enabled = process.env.OPENCODE_SMOKE === "1"
const repo = process.cwd()
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

describe.skipIf(!enabled)("OpenCode V2 plugin loading and RPC smoke test", () => {
  it("loads the plugin source configured by the project", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "awf-opencode-project-config-"))
    const project = path.join(dir, "project")
    const home = path.join(dir, "home")
    await fs.mkdir(project, { recursive: true })
    await fs.mkdir(home, { recursive: true })
    await fs.writeFile(
      path.join(project, "opencode.jsonc"),
      JSON.stringify({ $schema: "https://opencode.ai/config.json", plugins: [repo] }, null, 2),
    )
    let server: Awaited<ReturnType<typeof serve>> | undefined
    try {
      server = await serve(project, home)
      const capabilities = (await route(server, "capabilities", {})) as { rpc: { id: string } }
      expect(capabilities.rpc.id).toBe("flowgraph")
    } finally {
      if (server) await server.stop()
      await fs.rm(dir, { recursive: true, force: true })
    }
  })

  it("loads the plugin and serves typed RPC without model calls", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "awf-opencode-smoke-"))
    const home = path.join(dir, "home")
    await fs.mkdir(home, { recursive: true })
    try {
      await fs.mkdir(path.join(dir, ".opencode", "agents"), { recursive: true })
      await fs.mkdir(path.join(dir, ".opencode", "workflows"), { recursive: true })
      await fs.writeFile(
        path.join(dir, "opencode.jsonc"),
        JSON.stringify({ $schema: "https://opencode.ai/config.json", plugins: [repo] }, null, 2),
      )
      await fs.writeFile(
        path.join(dir, ".opencode", "agents", "developer.md"),
        "---\ndescription: Developer\nmode: primary\n---\nDo the work.\n",
      )
      await fs.writeFile(
        path.join(dir, ".opencode", "agents", "reviewer.md"),
        "---\ndescription: Reviewer\nmode: primary\n---\nReview the work.\n",
      )
      await fs.writeFile(
        path.join(dir, ".opencode", "workflows", "checks.yaml"),
        `version: 1
name: checks
entry: review
limits: { max_steps: 1 }
nodes:
  review: { agent: reviewer, routes: { approved: complete, blocked: fail } }
`,
      )
      await fs.writeFile(
        path.join(dir, ".opencode", "workflows", "sample.yaml"),
        `version: 1
name: sample
entry: dispatch
limits: { max_steps: 4, timeout_seconds: 60 }
nodes:
  dispatch: { fork: [developer, check], join: integrate }
  developer: { agent: developer, next: integrate }
  check: { workflow: checks, routes: { complete: integrate, fail: integrate } }
  integrate: { agent: reviewer, next: complete }
`,
      )

      const server = await serve(dir, home)
      try {
        const capabilities = (await route(server, "capabilities", {})) as {
          rpc: { id: string }
          features: { structuredResults: string; parallelBranches: boolean; nestedWorkflows: boolean }
          limits: { maxObjectiveBytes: number | null }
        }
        expect(capabilities.rpc.id).toBe("flowgraph")
        expect(capabilities.features).toMatchObject({
          structuredResults: "tool", parallelBranches: true, nestedWorkflows: true,
        })
        expect(capabilities.limits.maxObjectiveBytes).toBeNull()

        await waitForWorkflow(server, "sample")
        const workflows = (await route(server, "listWorkflows", {})) as {
          workflows: Array<{ id: string; valid: boolean }>
        }
        expect(workflows.workflows.find((workflow) => workflow.id === "sample")?.valid).toBe(true)

        const workflow = (await route(server, "getWorkflow", { workflowID: "sample" })) as {
          valid: boolean
          mermaid: string
          definition?: { name: string }
        }
        expect(workflow.valid).toBe(true)
        expect(workflow.mermaid).toContain("flowchart TD")
        expect(workflow.mermaid).toContain("Check (checks)")
        expect(workflow.definition?.name).toBe("sample")

        const saved = (await route(server, "saveWorkflow", {
          workflowID: "saved",
          yaml: `version: 1
name: saved
entry: developer
limits: { max_steps: 2 }
nodes:
  developer: { agent: developer, next: complete }
`,
          expectedHash: null,
        })) as { hash: string }
        expect(saved.hash).toHaveLength(64)

        const deleted = (await route(server, "deleteWorkflow", {
          workflowID: "saved",
          expectedHash: saved.hash,
        })) as { deleted: boolean }
        expect(deleted.deleted).toBe(true)
      } finally {
        await server.stop()
      }
    } finally {
      await fs.rm(dir, { recursive: true, force: true })
    }
  })

  it("runs the human-only lifecycle, pause/resume, and cancel over RPC", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "awf-opencode-lifecycle-"))
    const project = path.join(dir, "project")
    const home = path.join(dir, "home")
    await fs.mkdir(path.join(project, ".opencode", "workflows"), { recursive: true })
    await fs.mkdir(home, { recursive: true })
    await fs.writeFile(
      path.join(project, "opencode.jsonc"),
      JSON.stringify({ $schema: "https://opencode.ai/config.json", plugins: [repo] }, null, 2),
    )
    await fs.writeFile(
      path.join(project, ".opencode", "workflows", "human.yaml"),
      `version: 1
name: human
entry: approve
limits: { max_steps: 4, timeout_seconds: 60 }
nodes:
  approve: { human: true, routes: { approved: confirm } }
  confirm: { human: true, routes: { approved: complete, rejected: fail } }
`,
    )

    const server = await serve(project, home)
    type RunView = {
      run: {
        status: string
        revision: number
        objective: string
        harness?: { id: string }
        readOnly?: true
        blocker: null | { type: string; nodeID?: string; outcomes?: string[] }
      }
      resumable: boolean
    }
    const getRun = (runID: string) => route(server, "getRun", { runID }) as Promise<RunView>
    const until = async (
      runID: string,
      predicate: (run: RunView["run"]) => boolean,
    ): Promise<RunView["run"]> => {
      for (let attempt = 0; attempt < 240; attempt++) {
        const current = await getRun(runID)
        if (predicate(current.run)) return current.run
        await wait(250)
      }
      throw new Error(`run did not reach the expected state\n${server.logs()}`)
    }

    try {
      const harness = (await route(server, "harnessCapabilities", {})) as {
        id: string
        version: string
        security: { backgroundWork: string; protectedPaths: string }
        permissions: { survivesRestart: boolean }
      }
      expect(harness.id).toBe("opencode")
      expect(typeof harness.version).toBe("string")
      // Defaults reject background work; the unobservable claim needs the opt-out.
      expect(harness.security.backgroundWork).toBe("blocked")
      // Capability honesty end-to-end: the real adapter must not claim full tool-level interception.
      expect(harness.security.protectedPaths).toBe("best_effort")
      expect(harness.permissions.survivesRestart).toBe(false)

      const objective = `${"x".repeat(17_729)}任务`
      expect(Buffer.byteLength(objective, "utf8")).toBe(17_735)
      const started = await route(server, "startRun", {
        workflowID: "human",
        objective,
        requestID: "lifecycle-start",
      })
      const runID = String(started.runID)
      const waiting = await until(runID, (run) => run.status === "blocked" && run.blocker?.nodeID === "approve")
      expect(waiting.objective).toBe(objective)
      // The active harness owns the run, so no foreign identity and no read-only view.
      expect(waiting.harness).toBeUndefined()
      expect(waiting.readOnly).toBeUndefined()
      expect(waiting.blocker?.outcomes).toEqual(["approved"])
      const graph = (await route(server, "getRunGraph", { runID })) as {
        harness?: { id: string }
        readOnly?: true
        controls: { canRespond: boolean; canPause: boolean }
      }
      expect(graph.harness).toBeUndefined()
      expect(graph.readOnly).toBeUndefined()
      expect(graph.controls.canRespond).toBe(true)
      expect((await getRun(runID)).resumable).toBe(false)

      await route(server, "pauseRun", { runID, requestID: "lifecycle-pause", expectedRevision: waiting.revision })
      const paused = await until(runID, (run) => run.status === "paused")
      await route(server, "resumeRun", { runID, requestID: "lifecycle-resume", expectedRevision: paused.revision })
      const resumed = await until(runID, (run) => run.blocker?.nodeID === "approve" && run.status !== "paused")
      expect(resumed.blocker?.type).toBe("human_input")

      await route(server, "respondRun", {
        runID,
        requestID: "lifecycle-respond",
        expectedRevision: resumed.revision,
        nodeID: "approve",
        outcome: "approved",
        feedback: "ship it",
      })
      const second = await until(runID, (run) => run.blocker?.nodeID === "confirm")
      expect(second.blocker?.outcomes).toEqual(["approved", "rejected"])
      await route(server, "respondRun", {
        runID,
        requestID: "lifecycle-approve",
        expectedRevision: second.revision,
        nodeID: "confirm",
        outcome: "approved",
        feedback: "confirmed",
      })
      await until(runID, (run) => run.status === "completed")
      expect((await getRun(runID)).resumable).toBe(false)

      const cancelRun = await route(server, "startRun", {
        workflowID: "human",
        objective: "verify cancellation",
        requestID: "lifecycle-start-cancel",
      })
      const cancelID = String(cancelRun.runID)
      const cancelBlocker = await until(cancelID, (run) => run.status === "blocked" && run.blocker?.nodeID === "approve")
      await route(server, "cancelRun", {
        runID: cancelID,
        requestID: "lifecycle-cancel",
        expectedRevision: cancelBlocker.revision,
      })
      const cancelled = await until(cancelID, (run) => run.status === "cancelled")
      expect(cancelled.status).toBe("cancelled")
      expect((await getRun(cancelID)).resumable).toBe(false)
    } finally {
      await server.stop().catch(() => undefined)
      await fs.rm(dir, { recursive: true, force: true })
    }
  }, 120_000)
})
