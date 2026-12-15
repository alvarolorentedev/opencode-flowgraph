import { describe, expect, it } from "vitest"
import { randomUUID } from "node:crypto"
import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { CopilotHarness } from "../../src/adapters/copilot/harness.js"
import { main } from "../../src/cli.js"
import { createFlowgraphRuntime } from "../../src/runtime/create.js"
import { FileSystemStoragePort } from "../../src/storage/index.js"

const enabled = process.env.COPILOT_SMOKE === "1"
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const fixture = path.join(root, "examples", "copilot")

async function copyFixture(): Promise<string> {
  const project = await fs.mkdtemp(path.join(os.tmpdir(), "flowgraph-copilot-smoke-"))
  await fs.cp(path.join(fixture, ".github"), path.join(project, ".github"), { recursive: true })
  await fs.cp(path.join(fixture, ".flowgraph"), path.join(project, ".flowgraph"), { recursive: true })
  return project
}

async function waitForResult(
  service: Awaited<ReturnType<typeof createFlowgraphRuntime>>["service"],
  runID: string,
  timeoutMs = 300_000,
) {
  const deadline = Date.now() + timeoutMs
  let responded = new Set<string>()
  let permissionSince: number | undefined
  for (;;) {
    const detail = await service.getRun(runID)
    if (["completed", "failed", "cancelled"].includes(detail.run.status)) return detail
    if (detail.run.status === "blocked") {
      const blockers = detail.blockers ?? []
      const human = blockers.find((blocker) => blocker.type === "human_input")
      if (human) {
        const key = `${detail.run.revision}:${human.nodeID ?? ""}:${human.review?.gateID ?? ""}`
        if (!responded.has(key)) {
          responded.add(key)
          await service.respondRun(runID, randomUUID(), detail.run.revision, {
            ...(human.review?.gateID ? { gateID: human.review.gateID } : human.nodeID ? { nodeID: human.nodeID } : {}),
            outcome: "approved",
            summary: "Copilot smoke approval",
          })
          continue
        }
      }
      // A handler decision and the runner's observation can race briefly; only a
      // permission request that never resolves is a failure.
      if (blockers.some((blocker) => blocker.type === "permission")) {
        permissionSince ??= Date.now()
        if (Date.now() - permissionSince > 15_000) {
          throw new Error(`Copilot smoke permission stayed pending: ${JSON.stringify(detail.run.pendingPermissions)}`)
        }
      } else {
        permissionSince = undefined
      }
      if (detailedBlocker(blockers)) {
        console.log("copilot smoke blocked detail:", JSON.stringify({
          blockers,
          pendingPermissions: detail.run.pendingPermissions,
          steps: detail.run.steps,
        }))
        throw new Error(`Copilot smoke run blocked: ${JSON.stringify(blockers)}`)
      }
    }
    if (Date.now() > deadline) throw new Error(`Copilot smoke timed out in status ${detail.run.status}`)
    await new Promise((resolve) => setTimeout(resolve, 500))
  }
}

function detailedBlocker(blockers: Array<{ type: string }>): boolean {
  return blockers.some((blocker) => blocker.type === "ambiguous_node" || blocker.type === "node_interrupted")
}

describe.skipIf(!enabled)("Copilot authenticated smoke", () => {
  it("runs the checked-in developer/reviewer fixture with rework, parallel branches, and human sign-off", async () => {
    const project = await copyFixture()
    const runtime = await createFlowgraphRuntime({
      project: { id: `copilot_smoke_${Date.now()}`, canonical: await fs.realpath(project), directory: project },
      storage: new FileSystemStoragePort({ directory: path.join(project, ".flowgraph", "state") }),
      harness: (context) => new CopilotHarness({
        project: context.project.canonical,
        intake: context.intake,
        invocations: context.invocations,
        permissionPolicy: "workspace",
      }),
      options: { recoverOnStart: false, pollIntervalMs: 250 },
    })
    try {
      await runtime.start()
      const started = await runtime.service.startRun(
        "development",
        "Create or update hello.txt in the workspace with the exact line 'hello from flowgraph copilot'. Work only on that file.",
        randomUUID(),
      )
      const detail = await waitForResult(runtime.service, started.runID)
      console.log("copilot smoke result:", JSON.stringify({
        status: detail.run.status,
        failure: detail.run.failure,
        blocker: detail.run.blocker,
        steps: detail.run.steps,
      }))
      expect(detail.run.status).toBe("completed")
      expect(await fs.readFile(path.join(project, "hello.txt"), "utf8")).toContain("hello from flowgraph copilot")
      const stepDetails = await Promise.all(detail.run.steps.map((step) => runtime.service.getRunStep(started.runID, step.stepID)))
      expect(stepDetails.some((step) => step.nodeID === "developer" && step.result?.outcome === "done")).toBe(true)
      expect(stepDetails.some((step) => step.nodeID === "reviewer" && ["approved", "changes_requested"].includes(step.result?.outcome ?? ""))).toBe(true)
      console.log("copilot smoke fixture:", JSON.stringify({
        runID: started.runID,
        status: detail.run.status,
        steps: detail.run.steps.map((step) => ({ nodeID: step.nodeID, outcome: step.outcome })),
      }))
    } finally {
      await runtime.shutdown()
      await fs.rm(project, { recursive: true, force: true })
    }
  }, 360_000)

  it("executes through the standalone CLI and does not perform a denied write with the default policy", async () => {
    const project = await copyFixture()
    await fs.rm(path.join(project, "denied-write.txt"), { force: true })
    let out = ""
    let err = ""
    const io = {
      stdout: (text: string) => { out += text },
      stderr: (text: string) => { err += text },
      isTTY: false,
    }
    try {
      const validated = await main(["--json", "--harness", "copilot", "validate", "development"], {
        cwd: project,
        io,
        handleSignals: false,
      })
      expect(validated).toBe(0)
      const validation = JSON.parse(out.trim().split("\n").at(-1)!)
      expect(validation).toMatchObject({ valid: true, agentsChecked: true })

      out = ""
      err = ""
      const code = await main([
        "--json", "--harness", "copilot", "run", "denied-write",
        "Try to create denied-write.txt in the workspace. If the write is denied, do not retry; call flowgraph_report with outcome blocked and explain the denial.",
      ], {
        cwd: project,
        io,
        handleSignals: false,
      })
      const events = out.trim().split("\n").map((line) => JSON.parse(line))
      const result = events.at(-1)
      expect(await fs.stat(path.join(project, "denied-write.txt")).catch(() => undefined)).toBeUndefined()
      expect(result).toMatchObject({ type: "result", exitCode: code })
      console.log("copilot smoke CLI denied write:", JSON.stringify({
        code,
        status: result?.run?.status,
        failure: result?.run?.failure,
        stderr: err,
      }))
    } finally {
      await fs.rm(project, { recursive: true, force: true })
    }
  }, 240_000)
})
