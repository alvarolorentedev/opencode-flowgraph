import { afterEach, describe, expect, it } from "vitest"
import { spawn, type ChildProcess } from "node:child_process"
import { once } from "node:events"
import { existsSync, promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import { createFlowgraphRuntime, type FlowgraphRuntime } from "../../src/runtime/index.js"
import { FileSystemStoragePort } from "../../src/storage/index.js"
import { sha256 } from "../../src/util/hash.js"
import { FakeHarness } from "../fixtures/fake-harness.js"

const runtimeBundle = path.resolve("dist/runtime.js")
const storageBundle = path.resolve("dist/storage.js")
const PROJECT_ID = "prj_kill_test"

const dirs: string[] = []
const runtimes: FlowgraphRuntime[] = []
const children: ChildProcess[] = []

afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL")
  }
  await Promise.all(runtimes.splice(0).map((runtime) => runtime.shutdown().catch(() => undefined)))
  await Promise.all(dirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })))
})

const workflow = (name: string) => `version: 1
name: ${name}
entry: developer
limits: { max_steps: 3, timeout_seconds: 60 }
nodes:
  developer: { agent: developer, next: complete }
`

function childScript(): string {
  return `
import path from "node:path"
import { createFlowgraphRuntime } from ${JSON.stringify(runtimeBundle)}
import { FileSystemStoragePort } from ${JSON.stringify(storageBundle)}

const [projectDir, mode, pollInterval] = process.argv.slice(2)
const projectID = ${JSON.stringify(PROJECT_ID)}
const capabilities = {
  id: "kill-test",
  displayName: "Kill Test Harness",
  version: "1.0.0",
  agents: { discovery: "configured" },
  sessions: { runScope: false, adoptLegacyRuns: true },
  results: { mechanism: "native_tool", corrections: false },
  permissions: { survivesRestart: false, approval: "none" },
  security: { nativePermissions: false, protectedPaths: "none", backgroundWork: "blocked" },
  usage: { tokens: false, cost: false },
  audit: false,
}
const agents = [
  { id: "developer", name: "Developer", selectable: true, mode: "primary", hidden: false },
  { id: "reviewer", name: "Reviewer", selectable: true, mode: "primary", hidden: false },
]

function harness(intake) {
  const sessions = new Map()
  let counter = 0
  return {
    capabilities,
    async listAgents() { return agents },
    async resolveAgent(id) { return agents.find((agent) => agent.id === id) },
    async createSession(input) {
      const ref = "sess_" + (++counter)
      sessions.set(ref, { state: "running", workflowID: input.metadata?.workflowID })
      return { ref }
    },
    async submit({ session, metadata }) {
      const state = sessions.get(session)
      if (metadata?.workflowID === "done") {
        setTimeout(() => {
          void intake.submit({
            session,
            messageRef: "msg_" + session,
            toolCallRef: "call_" + session,
            result: { outcome: "done", summary: "finished before the kill", feedback: "", evidence: [] },
          }).then(() => { state.state = "succeeded" }).catch(() => undefined)
        }, 10)
        return
      }
      if (mode === "prompting") throw new Error("submission acceptance was lost")
    },
    async inspect(session) {
      const state = sessions.get(session)
      if (!state) return { sessionRef: session, state: "unknown" }
      return { sessionRef: session, state: state.state }
    },
    async pendingPermissions() { return { state: "none" } },
    async cancel() { return true },
    // Hold the pre-acknowledgement checkpoint open until the process is killed.
    async submissionState() { return new Promise(() => undefined) },
  }
}

const runtime = await createFlowgraphRuntime({
  project: { id: projectID, canonical: projectDir, directory: projectDir },
  storage: new FileSystemStoragePort({ directory: path.join(projectDir, ".flowgraph", "state") }),
  workflowDirectory: projectDir,
  harness: (context) => harness(context.intake),
  options: { recoverOnStart: false, pollIntervalMs: Number(pollInterval) },
})
await runtime.start()

const branchPhase = (run) => run?.execution?.branches?.map((branch) => branch.active).find((active) => active)?.phase

const waitFor = async (predicate) => {
  const deadline = Date.now() + 20_000
  for (;;) {
    const value = await predicate()
    if (value) return value
    if (Date.now() > deadline) throw new Error("child timed out waiting for the checkpoint")
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

const runs = []
if (mode === "none") {
  // No admission: the process is killed before startRun.
} else if (mode === "mixed") {
  const done = await runtime.service.startRun("done", "finish before the kill", "req-done")
  const prompted = await runtime.service.startRun("sample", "stay admitted", "req-prompted")
  runs.push({ runID: done.runID, requestID: "req-done", kind: "done" })
  runs.push({ runID: prompted.runID, requestID: "req-prompted", kind: "prompted" })
  await waitFor(async () => (await runtime.store.getRun(projectID, done.runID))?.status === "completed")
  await waitFor(async () => branchPhase(await runtime.store.getRun(projectID, prompted.runID)) === "prompted")
} else {
  const requestID = mode === "prompting" ? "req-prompting" : "req-prompted"
  const started = await runtime.service.startRun("sample", "stay admitted", requestID)
  runs.push({ runID: started.runID, requestID, kind: mode })
  await waitFor(async () => {
    const phase = branchPhase(await runtime.store.getRun(projectID, started.runID))
    return mode === "prompting" ? phase === "prompting" : phase === "prompted"
  })
}

process.stdout.write(JSON.stringify({ ready: true, runs }) + "\\n")
await new Promise(() => undefined)
`
}

async function project(): Promise<string> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "awf-kill-"))
  dirs.push(directory)
  await fs.mkdir(path.join(directory, ".flowgraph"), { recursive: true })
  await fs.writeFile(path.join(directory, ".flowgraph", "sample.yaml"), workflow("sample"))
  await fs.writeFile(path.join(directory, ".flowgraph", "done.yaml"), workflow("done"))
  return directory
}

async function startChild(directory: string, mode: string, pollInterval: number) {
  const script = path.join(directory, `child-${mode}.mjs`)
  await fs.writeFile(script, childScript())
  const child = spawn(process.execPath, [script, directory, mode, String(pollInterval)], {
    stdio: ["ignore", "pipe", "pipe"],
  })
  children.push(child)
  let output = ""
  let errors = ""
  child.stdout?.on("data", (chunk: Buffer) => { output += chunk.toString() })
  child.stderr?.on("data", (chunk: Buffer) => { errors += chunk.toString() })
  const ready = new Promise<{ runs: Array<{ runID: string; requestID: string; kind: string }> }>((resolve, reject) => {
    const deadline = setTimeout(() => reject(new Error(`child did not become ready\nstdout: ${output}\nstderr: ${errors}`)), 30_000)
    child.stdout?.on("data", () => {
      const line = output.split("\n").find((item) => item.includes('"ready":true'))
      if (!line) return
      clearTimeout(deadline)
      resolve(JSON.parse(line) as { runs: Array<{ runID: string; requestID: string; kind: string }> })
    })
    child.once("exit", (code) => {
      clearTimeout(deadline)
      reject(new Error(`child exited before it was ready (${code})\nstdout: ${output}\nstderr: ${errors}`))
    })
  })
  const result = await ready
  child.kill("SIGKILL")
  await once(child, "exit")
  return result
}

function lockDirectory(directory: string, runID: string): string {
  const key = sha256(`${PROJECT_ID}\u0000${directory}\u0000${runID}`).slice(0, 40)
  return path.join(os.tmpdir(), "opencode-flowgraph", "locks", `${key}.lock`)
}

async function restart(directory: string): Promise<{ runtime: FlowgraphRuntime; native: FakeHarness }> {
  let native!: FakeHarness
  const runtime = await createFlowgraphRuntime({
    project: { id: PROJECT_ID, canonical: directory, directory },
    storage: new FileSystemStoragePort({ directory: path.join(directory, ".flowgraph", "state") }),
    workflowDirectory: directory,
    harness: (context) => {
      native = new FakeHarness(context.intake, () => ({
        report: { outcome: "done", summary: "unexpected duplicate submission", feedback: "", evidence: [] },
      }), { id: "kill-test", runScope: false, adoptLegacyRuns: true, corrections: false })
      return native
    },
    options: { recoverOnStart: false, pollIntervalMs: 25, recoveryGraceMs: 0 },
  })
  runtimes.push(runtime)
  await runtime.start()
  return { runtime, native }
}

describe.skipIf(!existsSync(runtimeBundle) || !existsSync(storageBundle))("durable admission across SIGKILL", () => {
  it("reports not_found when the process died before durable admission", async () => {
    const directory = await project()
    const { runs } = await startChild(directory, "none", 60_000)
    expect(runs).toEqual([])

    const { runtime } = await restart(directory)
    expect(await runtime.service.findRun("req-never-admitted")).toBeUndefined()
  }, 60_000)

  it("finds a checkpoint written before acknowledgement and never re-prompts it", async () => {
    const directory = await project()
    const { runs } = await startChild(directory, "prompting", 60_000)
    const [run] = runs
    expect(run?.kind).toBe("prompting")
    await fs.rm(lockDirectory(directory, run!.runID), { recursive: true, force: true })

    const { runtime, native } = await restart(directory)
    const found = await runtime.service.findRun(run!.requestID)
    expect(found).toMatchObject({ runID: run!.runID, requestID: run!.requestID, status: "running" })
    const detail = await runtime.service.getRun(run!.runID)
    const active = detail.run.execution?.branches.map((branch) => branch.active).find((step) => step !== undefined)
    expect(active?.phase).toBe("prompting")
    expect(detail.currentSteps).toHaveLength(1)

    const retried = await runtime.service.startRun("sample", "stay admitted", run!.requestID)
    expect(retried.runID).toBe(run!.runID)
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(native.prompts).toHaveLength(0)
    expect((await runtime.store.getRun(PROJECT_ID, run!.runID))?.blocker?.type).toBe("ambiguous_node")
  }, 60_000)

  it("finds an acknowledged checkpoint and a terminal run after SIGKILL", async () => {
    const directory = await project()
    const { runs } = await startChild(directory, "mixed", 25)
    const done = runs.find((run) => run.kind === "done")!
    const prompted = runs.find((run) => run.kind === "prompted")!
    await Promise.all([
      fs.rm(lockDirectory(directory, done.runID), { recursive: true, force: true }),
      fs.rm(lockDirectory(directory, prompted.runID), { recursive: true, force: true }),
    ])

    const { runtime, native } = await restart(directory)
    expect(await runtime.service.findRun(done.requestID)).toMatchObject({
      runID: done.runID, requestID: done.requestID, status: "completed",
    })
    expect(await runtime.service.findRun(prompted.requestID)).toMatchObject({
      runID: prompted.runID, requestID: prompted.requestID, status: "running",
    })

    const completed = await runtime.service.getRun(done.runID)
    expect(completed.run.status).toBe("completed")
    expect(completed.currentStep).toBeNull()
    const step = completed.run.steps.at(-1)!
    expect((await runtime.service.getRunStep(done.runID, step.stepID)).result?.outcome).toBe("done")

    const retriedDone = await runtime.service.startRun("done", "finish before the kill", done.requestID)
    const retriedPrompted = await runtime.service.startRun("sample", "stay admitted", prompted.requestID)
    expect(retriedDone.runID).toBe(done.runID)
    expect(retriedPrompted.runID).toBe(prompted.runID)
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(native.prompts).toHaveLength(0)
    expect((await runtime.store.listRuns(PROJECT_ID)).filter((run) => run.requestID === done.requestID)).toHaveLength(1)
  }, 60_000)
})
