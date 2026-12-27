import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import { describe, expect, it } from "vitest"
import { OpenCode } from "@opencode/client"
import { sha256 } from "../../src/util/hash.js"
import { listenLoopback, route, serve, waitForWorkflow } from "./opencode-fixture.js"

const enabled = process.env.OPENCODE_MODEL_INTEGRATION === "1"
const repo = process.cwd()
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * A SIGKILLed controller leaves a live-looking ownership lock until the 120 s
 * stale window expires. Simulate that window elapsing so the restart test
 * exercises recovery rather than the lock heartbeat.
 */
async function clearRunLock(project: { id: string; canonical: string }, runID: string): Promise<void> {
  const key = sha256(`${project.id}\u0000${project.canonical}\u0000${runID}`).slice(0, 40)
  await fs.rm(path.join(os.tmpdir(), "opencode-flowgraph", "locks", `${key}.lock`), { recursive: true, force: true })
}

type ModelRequest = {
  model?: string
  temperature?: number
  stream?: boolean
  messages?: Array<{ role?: string; content?: string }>
  tools?: Array<{ name?: string; function?: { name?: string } }>
}

async function body(request: IncomingMessage): Promise<ModelRequest> {
  let text = ""
  for await (const chunk of request) text += chunk
  return JSON.parse(text) as ModelRequest
}

function toolResponse(
  request: ModelRequest,
  response: ServerResponse,
  name: string,
  args: Record<string, unknown>,
) {
  response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" })
  const chunk = (delta: Record<string, unknown>, finish: string | null = null) =>
    response.write(
      `data: ${JSON.stringify({
        id: "chatcmpl-flowgraph-test",
        object: "chat.completion.chunk",
        created: 1,
        model: request.model,
        choices: [{ index: 0, delta, finish_reason: finish }],
      })}\n\n`,
    )
  chunk({
    role: "assistant",
    tool_calls: [
      {
        index: 0,
        id: `call_${name}`,
        type: "function",
        function: { name, arguments: JSON.stringify(args) },
      },
    ],
  })
  chunk({}, "tool_calls")
  response.end("data: [DONE]\n\n")
}

function respond(request: ModelRequest, response: ServerResponse, modelRequests: ModelRequest[]) {
  const reportTool = request.tools?.find((tool) => (tool.function?.name ?? tool.name) === "flowgraph_report")
  const hasToolResult = request.messages?.some((message) => message.role === "tool") ?? false
  // OpenCode 2.3+ also prompts the parent run-scope session when a child completes.
  const notification = request.messages?.at(-1)?.content?.startsWith("<subagent ") ||
    request.messages?.at(-1)?.content?.startsWith("<background-result") || false
  if (reportTool && !hasToolResult && !notification) modelRequests.push(request)

  response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" })
  const chunk = (delta: Record<string, unknown>, finish: string | null = null) =>
    response.write(
      `data: ${JSON.stringify({
        id: "chatcmpl-flowgraph-test",
        object: "chat.completion.chunk",
        created: 1,
        model: request.model,
        choices: [{ index: 0, delta, finish_reason: finish }],
      })}\n\n`,
    )

  if (reportTool && !hasToolResult && !notification) {
    const name = reportTool.function?.name ?? reportTool.name!
    chunk({
      role: "assistant",
      tool_calls: [
        {
          index: 0,
          id: "call_flowgraph_report",
          type: "function",
          function: { name, arguments: JSON.stringify({ outcome: "done", summary: "mock result", feedback: "", evidence: [] }) },
        },
      ],
    })
    chunk({}, "tool_calls")
  } else {
    chunk({ role: "assistant", content: "done" })
    chunk({}, "stop")
  }
  response.end("data: [DONE]\n\n")
}

async function onceProject(providerPort: number, prefix: string, options: Record<string, unknown> = {}) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  const project = path.join(directory, "project")
  const home = path.join(directory, "home")
  await fs.mkdir(path.join(project, ".opencode", "workflows"), { recursive: true })
  await fs.mkdir(home, { recursive: true })
  await fs.writeFile(
    path.join(project, "opencode.jsonc"),
    JSON.stringify(
      {
        plugins: [Object.keys(options).length === 0 ? repo : { package: repo, options }],
        providers: {
          local: {
            name: "Local test provider",
            package: "@opencode/ai/providers/openai-compatible",
            settings: { baseURL: `http://127.0.0.1:${providerPort}/v1`, apiKey: "test" },
            models: { alpha: { name: "Alpha", capabilities: { tools: true, input: ["text"], output: ["text"] } } },
          },
        },
        agents: { alpha: { description: "Alpha", mode: "primary", model: "local/alpha" } },
      },
      null,
      2,
    ),
  )
  await fs.writeFile(
    path.join(project, ".opencode", "workflows", "once.yaml"),
    `version: 1
name: once
entry: alpha
limits: { max_steps: 2, timeout_seconds: 120 }
nodes:
  alpha: { agent: alpha, next: complete }
`,
  )
  return { directory, project, home }
}

describe.skipIf(!enabled)("OpenCode model inference integration", () => {
  it("reuses explicit session and prompt IDs without repeating provider work", async () => {
    let turns = 0
    const provider = createServer(async (request, response) => {
      const input = await body(request)
      if (input.messages?.some((message) => message.content === "Flowgraph identity probe")) turns += 1
      respond(input, response, [])
    })
    const { directory, project, home } = await onceProject(await listenLoopback(provider), "flowgraph-native-identity-")
    const server = await serve(project, home)
    try {
      const client = OpenCode.make({ baseUrl: server.baseURL, headers: { authorization: server.authorization } })
      const id = "ses_123456789abcFlowgraphProbe"
      const input = { id, title: "Identity probe", agent: "alpha", metadata: { probe: "original" } }
      const first = await client.session.create(input)
      const second = await client.session.create({ ...input, title: "Duplicate", metadata: { probe: "duplicate" } })
      expect(second).toMatchObject({ id: first.id, title: input.title, metadata: input.metadata })
      expect(first.id).toBe(id)

      const prompt = { sessionID: id, id: "msg_flowgraph_identity_probe", text: "Flowgraph identity probe" }
      await client.session.prompt(prompt)
      await expect.poll(async () => (await client.session.get({ sessionID: id })).outcome, { timeout: 15_000 }).toBe("succeeded")
      await wait(500)
      const beforeReplay = turns
      expect(beforeReplay).toBeGreaterThan(0)
      await client.session.prompt(prompt)
      await wait(500)
      expect((await client.session.context({ sessionID: id })).filter((message) => message.id === prompt.id)).toHaveLength(1)
      expect(turns).toBe(beforeReplay)
    } finally {
      await server.stop()
      provider.closeAllConnections()
      await new Promise<void>((resolve) => provider.close(() => resolve()))
      await fs.rm(directory, { recursive: true, force: true })
    }
  }, 30_000)

  it("reconciles an accepted cancellation of an active native turn", async () => {
    let turns = 0
    const provider = createServer(async (request, response) => {
      const input = await body(request)
      if (input.tools?.some((tool) => (tool.function?.name ?? tool.name) === "flowgraph_report")) {
        turns += 1
        response.writeHead(200, { "content-type": "text/event-stream" })
        response.flushHeaders()
        return
      }
      respond(input, response, [])
    })
    const { directory, project, home } = await onceProject(await listenLoopback(provider), "flowgraph-native-cancel-")
    const server = await serve(project, home)
    try {
      await waitForWorkflow(server, "once")
      const { runID } = await route(server, "startRun", { workflowID: "once", objective: "cancel active work", requestID: "cancel-start" })
      await expect.poll(() => turns, { timeout: 15_000 }).toBe(1)
      const before = await route(server, "getRun", { runID }) as {
        run: { revision: number }; currentStep: { sessionID: string }
      }
      await route(server, "cancelRun", { runID, expectedRevision: before.run.revision, requestID: "cancel-active" })
      await expect.poll(async () => (await route(server, "getRun", { runID })).run, { timeout: 15_000 })
        .toMatchObject({ status: "cancelled", activeStep: null, cancel: { nativeStopConfirmed: true } })
      const client = OpenCode.make({ baseUrl: server.baseURL, headers: { authorization: server.authorization } })
      expect((await client.session.get({ sessionID: before.currentStep.sessionID })).outcome).toBe("interrupted")
      expect(turns).toBe(1)
    } finally {
      await server.stop()
      provider.closeAllConnections()
      await new Promise<void>((resolve) => provider.close(() => resolve()))
      await fs.rm(directory, { recursive: true, force: true })
    }
  }, 45_000)

  it("uses configured models, the default, variants, and the default for an unavailable model", async () => {
    const modelRequests: ModelRequest[] = []
    const mockProvider = createServer(async (request, response) => {
      try {
        respond(await body(request), response, modelRequests)
      } catch (error) {
        response.writeHead(500).end(error instanceof Error ? error.message : "mock provider error")
      }
    })
    const providerPort = await listenLoopback(mockProvider)
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "flowgraph-model-integration-"))
    const project = path.join(directory, "project")
    const home = path.join(directory, "home")
    await fs.mkdir(path.join(project, ".opencode", "workflows"), { recursive: true })
    await fs.mkdir(home, { recursive: true })

    const model = (name: string) => ({ name, capabilities: { tools: true, input: ["text"], output: ["text"], temperature: true } })
    await fs.writeFile(
      path.join(project, "opencode.jsonc"),
      JSON.stringify(
        {
          plugins: [repo],
          model: "local/default",
          providers: {
            local: {
              name: "Local test provider",
              package: "@opencode/ai/providers/openai-compatible",
              settings: { baseURL: `http://127.0.0.1:${providerPort}/v1`, apiKey: "test" },
              models: {
                alpha: model("Alpha"),
                beta: model("Beta"),
                default: model("Default"),
                gamma: { ...model("Variant"), variants: [{ id: "low", body: { temperature: 0.17 } }] },
              },
            },
          },
          agents: {
            alpha: { description: "Alpha", mode: "primary", model: "local/alpha" },
            beta: { description: "Beta", mode: "primary", model: "local/beta" },
            fallback: { description: "Default fallback", mode: "primary" },
            variant: {
              description: "Variant",
              mode: "primary",
              model: { providerID: "local", model: "gamma", variant: "low" },
            },
            unavailable: { description: "Unavailable", mode: "primary", model: "local/missing" },
          },
        },
        null,
        2,
      ),
    )
    await fs.writeFile(
      path.join(project, ".opencode", "workflows", "models.yaml"),
      `version: 1
name: models
entry: alpha
limits: { max_steps: 5, timeout_seconds: 120 }
nodes:
  alpha: { agent: alpha, next: beta }
  beta: { agent: beta, next: fallback }
  fallback: { agent: fallback, next: variant }
  variant: { agent: variant, next: unavailable }
  unavailable: { agent: unavailable, next: complete }
`,
    )

    const server = await serve(project, home)
    try {
      await waitForWorkflow(server, "models")
      const started = await route(server, "startRun", {
        workflowID: "models",
        objective: "verify model routing",
        requestID: "model-routing-integration",
      })
      const runID = started.runID
      if (typeof runID !== "string") throw new Error("startRun did not return a run ID")

      let run: Record<string, unknown> | undefined
      for (let attempt = 0; attempt < 240; attempt++) {
        const response = await route(server, "getRun", { runID })
        run = response.run as Record<string, unknown>
        if (["completed", "failed", "blocked", "cancelled"].includes(String(run.status))) break
        await wait(250)
      }
      expect(run?.status, `${JSON.stringify(run?.failure)}\n${server.logs()}`).toBe("completed")
      expect(modelRequests.map((request) => request.model)).toEqual(["alpha", "beta", "default", "gamma", "default"])
      expect(modelRequests.find((request) => request.model === "gamma")?.temperature).toBe(0.17)
    } finally {
      await server.stop().catch(() => undefined)
      await new Promise<void>((resolve) => mockProvider.close(() => resolve()))
      await fs.rm(directory, { recursive: true, force: true })
    }
  }, 120_000)

  it("completes explicit agent models when the global default model is unavailable", async () => {
    const modelRequests: ModelRequest[] = []
    const mockProvider = createServer(async (request, response) => {
      try {
        const parsed = await body(request)
        // Record the run scope's default-model turn and fail it; its error must not
        // fail or block the explicit agent nodes.
        if (parsed.model === "missing") {
          modelRequests.push(parsed)
          response
            .writeHead(503, { "content-type": "application/json" })
            .end(JSON.stringify({ error: { message: "model backend unavailable" } }))
          return
        }
        respond(parsed, response, modelRequests)
      } catch (error) {
        response.writeHead(500).end(error instanceof Error ? error.message : "mock provider error")
      }
    })
    const providerPort = await listenLoopback(mockProvider)
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "flowgraph-explicit-model-integration-"))
    const project = path.join(directory, "project")
    const home = path.join(directory, "home")
    await fs.mkdir(path.join(project, ".opencode", "workflows"), { recursive: true })
    await fs.mkdir(home, { recursive: true })

    const model = (name: string) => ({ name, capabilities: { tools: true, input: ["text"], output: ["text"] } })
    await fs.writeFile(
      path.join(project, "opencode.jsonc"),
      JSON.stringify(
        {
          plugins: [repo],
          model: "local/missing",
          providers: {
            local: {
              name: "Local test provider",
              package: "@opencode/ai/providers/openai-compatible",
              settings: { baseURL: `http://127.0.0.1:${providerPort}/v1`, apiKey: "test" },
              models: {
                alpha: model("Alpha"),
                beta: model("Beta"),
                missing: model("Missing"),
              },
            },
          },
          agents: {
            alpha: { description: "Alpha", mode: "primary", model: "local/alpha" },
            beta: { description: "Beta", mode: "primary", model: "local/beta" },
          },
        },
        null,
        2,
      ),
    )
    await fs.writeFile(
      path.join(project, ".opencode", "workflows", "explicit.yaml"),
      `version: 1
name: explicit
entry: alpha
limits: { max_steps: 3, timeout_seconds: 120 }
nodes:
  alpha: { agent: alpha, next: beta }
  beta: { agent: beta, next: complete }
`,
    )

    const server = await serve(project, home)
    try {
      await waitForWorkflow(server, "explicit")
      const started = await route(server, "startRun", {
        workflowID: "explicit",
        objective: "verify explicit models without a default",
        requestID: "explicit-models-integration",
      })
      const runID = String(started.runID)

      let run: Record<string, unknown> | undefined
      for (let attempt = 0; attempt < 240; attempt++) {
        const response = await route(server, "getRun", { runID })
        run = response.run as Record<string, unknown>
        if (["completed", "failed", "blocked", "cancelled"].includes(String(run.status))) break
        await wait(250)
      }
      expect(run?.status, `${JSON.stringify(run?.failure)}\n${server.logs()}`).toBe("completed")
      // OpenCode wakes the run scope after child activity. Its failed default-model
      // turn is expected here and must not affect the node results below.
      for (let attempt = 0; attempt < 40 && !modelRequests.some((request) => request.model === "missing"); attempt++) {
        await wait(250)
      }
      expect(modelRequests.some((request) => request.model === "missing")).toBe(true)
      // Explicit node agents keep their models.
      expect(modelRequests.filter((request) => request.model !== "missing").map((request) => request.model)).toEqual([
        "alpha",
        "beta",
      ])
    } finally {
      await server.stop().catch(() => undefined)
      await new Promise<void>((resolve) => mockProvider.close(() => resolve()))
      await fs.rm(directory, { recursive: true, force: true })
    }
  }, 120_000)

  it("blocks after a server restart mid-agent-step without re-prompting", async () => {
    let requests = 0
    let announced!: () => void
    const firstPrompt = new Promise<void>((resolve) => {
      announced = resolve
    })
    const mockProvider = createServer(async (request, response) => {
      try {
        const parsed = await body(request)
        const reportTool = parsed.tools?.find((tool) => (tool.function?.name ?? tool.name) === "flowgraph_report")
        if (reportTool) {
          requests += 1
          announced()
          // Hold the turn open; the server is killed before it terminates.
          return
        }
        response.writeHead(200, { "content-type": "text/event-stream" })
        response.end("data: [DONE]\n\n")
      } catch (error) {
        response.writeHead(500).end(error instanceof Error ? error.message : "mock provider error")
      }
    })
    const providerPort = await listenLoopback(mockProvider)
    const { directory, project, home } = await onceProject(providerPort, "flowgraph-restart-integration-")

    let server = await serve(project, home)
    try {
      await waitForWorkflow(server, "once")
      const started = await route(server, "startRun", {
        workflowID: "once",
        objective: "verify restart recovery",
        requestID: "restart-start",
      })
      const runID = String(started.runID)
      await Promise.race([
        firstPrompt,
        wait(60_000).then(() => {
          throw new Error(`the mock provider never received a prompt\n${server.logs()}`)
        }),
      ])
      expect(requests).toBe(1)

      const before = (await route(server, "getRun", { runID })) as {
        run: { stepCount: number }
        currentStep: { stepID: string; sessionID: string } | null
      }
      expect(before.currentStep).not.toBeNull()

      // Graceful shutdown lets the adapter stop the native turn. The abrupt
      // equivalent is covered by the core SIGKILL suite and the report-restart
      // case below.
      await server.stop()
      await wait(500)
      server = await serve(project, home)

      let run: Record<string, unknown> | undefined
      for (let attempt = 0; attempt < 240; attempt++) {
        const response = await route(server, "getRun", { runID })
        run = response.run as Record<string, unknown>
        if (["blocked", "failed", "completed", "cancelled"].includes(String(run.status))) break
        await wait(250)
      }
      expect(["blocked", "failed"]).toContain(String(run?.status))
      // A conservative recovery blocks; it never re-sends the prompt.
      expect(requests).toBe(1)
      // Durable proof, not just request counts: the same step and session remain.
      expect(run?.stepCount).toBe(before.run.stepCount)
      const step = (await route(
        server,
        "getRunStep",
        { runID, stepID: before.currentStep!.stepID },
      )) as { sessionID: string }
      expect(step.sessionID).toBe(before.currentStep!.sessionID)
      const harness = await route(server, "harnessCapabilities", {})
      expect(harness.id).toBe("opencode")
      // Capability honesty end-to-end: the real adapter must not claim full tool-level interception.
      expect((harness.security as { protectedPaths: string }).protectedPaths).toBe("best_effort")
    } finally {
      await server.stop().catch(() => undefined)
      mockProvider.closeAllConnections()
      await new Promise<void>((resolve) => mockProvider.close(() => resolve()))
      await fs.rm(directory, { recursive: true, force: true })
    }
  }, 180_000)

  it("completes from a persisted report after a server restart", async () => {
    let reports = 0
    let followUpReached = false
    let announced!: () => void
    const followUp = new Promise<void>((resolve) => {
      announced = resolve
    })
    const mockProvider = createServer(async (request, response) => {
      try {
        const parsed = await body(request)
        const reportTool = parsed.tools?.find((tool) => (tool.function?.name ?? tool.name) === "flowgraph_report")
        const hasToolResult = parsed.messages?.some((message) => message.role === "tool") ?? false
        if (reportTool && !hasToolResult) reports += 1
        if (reportTool && hasToolResult) {
          followUpReached = true
          announced()
        }
        // Let every turn reach a terminal state; the kill happens after this turn ends.
        respond(parsed, response, [])
      } catch (error) {
        response.writeHead(500).end(error instanceof Error ? error.message : "mock provider error")
      }
    })
    const providerPort = await listenLoopback(mockProvider)
    // Keep a long fallback poll interval while native completion notifications may
    // still route promptly; restarting must preserve the completed result either way.
    const { directory, project, home } = await onceProject(providerPort, "flowgraph-report-restart-integration-", {
      pollIntervalMs: 60_000,
      allowBackgroundWork: true,
    })

    let server = await serve(project, home)
    try {
      const harness = (await route(server, "harnessCapabilities", {})) as {
        security: { backgroundWork: string }
      }
      // The reported capability follows the plugin option end to end.
      expect(harness.security.backgroundWork).toBe("unobservable")

      await waitForWorkflow(server, "once")
      const started = await route(server, "startRun", {
        workflowID: "once",
        objective: "verify durable report across restart",
        requestID: "report-restart-start",
      })
      const runID = String(started.runID)
      await Promise.race([
        followUp,
        wait(60_000).then(() => {
          throw new Error(`the mock provider never received the post-report turn\n${server.logs()}`)
        }),
      ])
      expect(reports).toBe(1)
      expect(followUpReached).toBe(true)

      // The turn and its report are durable before the kill. Restarting must preserve
      // the completed result, or reconcile the persisted report, without re-sending work.
      await wait(2_000)
      const beforeCrash = (await route(server, "getRun", { runID })) as {
        run: { project: { id: string; canonical: string } }
      }
      await server.crash()
      await clearRunLock(beforeCrash.run.project, runID)
      server = await serve(project, home)

      const found = (await route(server, "findRun", { requestID: "report-restart-start" })) as {
        state: string
        run?: { runID: string }
      }
      expect(found).toMatchObject({ state: "found", run: { runID } })
      expect(await route(server, "findRun", { requestID: "never-admitted" })).toEqual({ state: "not_found" })

      let run: Record<string, unknown> | undefined
      for (let attempt = 0; attempt < 240; attempt++) {
        const response = await route(server, "getRun", { runID })
        run = response.run as Record<string, unknown>
        if (["blocked", "failed", "completed", "cancelled"].includes(String(run.status))) break
        await wait(250)
      }
      expect(String(run?.status), `${JSON.stringify(run)}\n${server.logs()}`).toBe("completed")
      expect((run?.lastStep as { outcome?: string } | null)?.outcome).toBe("done")
      // The persisted report is reconciled; the prompt is never re-sent.
      expect(reports).toBe(1)
    } finally {
      await server.stop().catch(() => undefined)
      mockProvider.closeAllConnections()
      await new Promise<void>((resolve) => mockProvider.close(() => resolve()))
      await fs.rm(directory, { recursive: true, force: true })
    }
  }, 180_000)

  it("reuses native agent sessions across loop revisits and a later same-context run after restart", async () => {
    let implementTurns = 0
    let reviewTurns = 0
    const alphaRequests: ModelRequest[] = []
    const mockProvider = createServer(async (request, response) => {
      try {
        const parsed = await body(request)
        const reportTool = parsed.tools?.find((tool) => (tool.function?.name ?? tool.name) === "flowgraph_report")
        const messages = parsed.messages ?? []
        let lastUser = -1
        for (let index = 0; index < messages.length; index += 1) {
          if (messages[index]?.role === "user") lastUser = index
        }
        const hasToolResult = messages.slice(lastUser + 1).some((message) => message.role === "tool")
        const last = messages.at(-1)?.content
        const notification = typeof last === "string" && (last.startsWith("<subagent ") || last.startsWith("<background-result"))
        if (!reportTool || notification) {
          respond(parsed, response, [])
          return
        }
        if (parsed.model === "alpha") {
          alphaRequests.push(parsed)
          if (hasToolResult) {
            respond(parsed, response, [])
            return
          }
          implementTurns += 1
          toolResponse(parsed, response, "flowgraph_report", {
            outcome: "done", summary: `implemented ${implementTurns}`, feedback: "", evidence: [],
          })
          return
        }
        if (parsed.model === "beta") {
          if (hasToolResult) {
            respond(parsed, response, [])
            return
          }
          reviewTurns += 1
          toolResponse(parsed, response, "flowgraph_report", reviewTurns === 1
            ? { outcome: "changes_requested", summary: "needs a fix", feedback: "fix the regression", evidence: [] }
            : { outcome: "approved", summary: "approved", feedback: "", evidence: [] })
          return
        }
        respond(parsed, response, [])
      } catch (error) {
        response.writeHead(500).end(error instanceof Error ? error.message : "mock provider error")
      }
    })
    const providerPort = await listenLoopback(mockProvider)
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "flowgraph-reuse-integration-"))
    const project = path.join(directory, "project")
    const home = path.join(directory, "home")
    await fs.mkdir(path.join(project, ".opencode", "workflows"), { recursive: true })
    await fs.mkdir(home, { recursive: true })
    const model = (name: string) => ({ name, capabilities: { tools: true, input: ["text"], output: ["text"] } })
    await fs.writeFile(
      path.join(project, "opencode.jsonc"),
      JSON.stringify(
        {
          plugins: [repo],
          model: "local/alpha",
          providers: {
            local: {
              name: "Local test provider",
              package: "@opencode/ai/providers/openai-compatible",
              settings: { baseURL: `http://127.0.0.1:${providerPort}/v1`, apiKey: "test" },
              models: { alpha: model("Alpha"), beta: model("Beta") },
            },
          },
          agents: {
            alpha: { description: "Alpha", mode: "primary", model: "local/alpha" },
            beta: { description: "Beta", mode: "primary", model: "local/beta" },
          },
        },
        null,
        2,
      ),
    )
    await fs.writeFile(
      path.join(project, ".opencode", "workflows", "reuse.yaml"),
      `version: 1
name: reuse
entry: implement
limits: { max_steps: 8, timeout_seconds: 120, max_repeat_transitions: 4 }
nodes:
  implement: { agent: alpha, next: review }
  review:
    agent: beta
    routes: { changes_requested: implement, approved: complete }
`,
    )

    let server = await serve(project, home)
    try {
      await waitForWorkflow(server, "reuse")
      const waitRun = async (runID: string) => {
        let run: Record<string, unknown> | undefined
        for (let attempt = 0; attempt < 240; attempt++) {
          const response = await route(server, "getRun", { runID })
          run = response.run as Record<string, unknown>
          if (["completed", "failed", "blocked", "cancelled"].includes(String(run.status))) break
          await wait(250)
        }
        expect(String(run?.status), `${JSON.stringify(run?.failure)}\n${server.logs()}`).toBe("completed")
        return run!
      }
      const first = await route(server, "startRun", {
        workflowID: "reuse",
        objective: "first task",
        requestID: "reuse-run-1",
        contextID: "task-context-e2e",
      })
      const firstRun = await waitRun(String(first.runID))
      const firstSteps = firstRun.steps as Array<{ nodeID: string; stepID: string; sessionID: string }>
      expect(firstSteps.map((step) => step.nodeID)).toEqual(["implement", "review", "implement", "review"])
      const implementSession = firstSteps[0]!.sessionID
      const reviewSession = firstSteps[1]!.sessionID
      expect(firstSteps[2]!.sessionID).toBe(implementSession)
      expect(firstSteps[3]!.sessionID).toBe(reviewSession)
      expect(new Set(firstSteps.map((step) => step.stepID)).size).toBe(4)
      expect(alphaRequests.some((request) =>
        request.messages?.some((message) => typeof message.content === "string" && message.content.includes("fix the regression")))).toBe(true)

      // Restart the server, then run authorized rework for the same task context.
      await server.stop()
      await wait(500)
      server = await serve(project, home)
      await waitForWorkflow(server, "reuse")
      const second = await route(server, "startRun", {
        workflowID: "reuse",
        objective: "authorized rework",
        requestID: "reuse-run-2",
        contextID: "task-context-e2e",
      })
      const secondRun = await waitRun(String(second.runID))
      const secondSteps = secondRun.steps as Array<{ nodeID: string; stepID: string; sessionID: string }>
      expect(secondSteps.map((step) => step.nodeID)).toEqual(["implement", "review"])
      expect(secondSteps[0]!.sessionID).toBe(implementSession)
      expect(secondSteps[1]!.sessionID).toBe(reviewSession)
    } finally {
      await server.stop().catch(() => undefined)
      mockProvider.closeAllConnections()
      await new Promise<void>((resolve) => mockProvider.close(() => resolve()))
      await fs.rm(directory, { recursive: true, force: true })
    }
  }, 180_000)

  it("uses objective-based parent titles and deterministic child titles without run IDs", async () => {
    const mockProvider = createServer(async (request, response) => {
      try {
        respond(await body(request), response, [])
      } catch (error) {
        response.writeHead(500).end(error instanceof Error ? error.message : "mock provider error")
      }
    })
    const providerPort = await listenLoopback(mockProvider)
    const { directory, project, home } = await onceProject(providerPort, "flowgraph-title-integration-")
    const server = await serve(project, home)
    try {
      await waitForWorkflow(server, "once")
      const started = await route(server, "startRun", {
        workflowID: "once",
        objective: "Implement dark mode\nwith a readable session title",
        requestID: "title-integration",
      })
      const runID = String(started.runID)
      let run: Record<string, unknown> | undefined
      for (let attempt = 0; attempt < 240; attempt++) {
        const response = await route(server, "getRun", { runID })
        run = response.run as Record<string, unknown>
        if (["completed", "failed", "blocked", "cancelled"].includes(String(run.status))) break
        await wait(250)
      }
      expect(String(run?.status), `${JSON.stringify(run)}\n${server.logs()}`).toBe("completed")
      const client = OpenCode.make({ baseUrl: server.baseURL, headers: { authorization: server.authorization } })
      const scope = await client.session.get({ sessionID: String(run!.runSessionID) })
      const step = (run!.steps as Array<{ sessionID: string; stepID: string }>)[0]!
      const child = await client.session.get({ sessionID: step.sessionID })
      expect(scope.title).toBe("Once · Implement dark mode with a readable session title")
      expect(scope.title).not.toContain(runID)
      expect(scope.metadata).toMatchObject({ plugin: "flowgraph", kind: "workflow-run", runID, workflowID: "once" })
      expect(child.title).toBe("Alpha · Step 1")
      expect(child.title).not.toContain(runID)
      expect(child.title).not.toContain(step.stepID)
      expect(child.parentID).toBe(scope.id)
      expect(child.metadata).toMatchObject({
        plugin: "flowgraph", kind: "workflow-node", runID, workflowID: "once", nodeID: "alpha", stepID: step.stepID,
      })
    } finally {
      await server.stop().catch(() => undefined)
      mockProvider.closeAllConnections()
      await new Promise<void>((resolve) => mockProvider.close(() => resolve()))
      await fs.rm(directory, { recursive: true, force: true })
    }
  }, 60_000)


  it("keeps each agent's configured native permissions in workflow child sessions", async () => {
    const mockProvider = createServer(async (request, response) => {
      try {
        const parsed = await body(request)
        const reportTool = parsed.tools?.find((tool) => (tool.function?.name ?? tool.name) === "flowgraph_report")
        const last = parsed.messages?.at(-1)?.content
        const notification = typeof last === "string" && (last.startsWith("<subagent ") || last.startsWith("<background-result"))
        if (!reportTool || notification) {
          respond(parsed, response, [])
          return
        }
        const toolResults = parsed.messages?.filter((message) => message.role === "tool").length ?? 0
        if (parsed.model === "alpha") {
          if (toolResults === 0) {
            toolResponse(parsed, response, "write", { path: "implementer.txt", content: "written by implementer" })
          } else if (toolResults === 1) {
            toolResponse(parsed, response, "shell", { command: "cat implementer.txt" })
          } else if (toolResults === 2) {
            toolResponse(parsed, response, "flowgraph_report", {
              outcome: "done", summary: "implemented", feedback: "", evidence: [],
            })
          } else {
            respond(parsed, response, [])
          }
          return
        }
        if (parsed.model === "beta") {
          if (toolResults === 0) {
            toolResponse(parsed, response, "write", { path: "reviewer.txt", content: "reviewer must not write" })
          } else if (toolResults === 1) {
            toolResponse(parsed, response, "flowgraph_report", {
              outcome: "done", summary: "reviewed", feedback: "", evidence: [],
            })
          } else {
            respond(parsed, response, [])
          }
          return
        }
        respond(parsed, response, [])
      } catch (error) {
        response.writeHead(500).end(error instanceof Error ? error.message : "mock provider error")
      }
    })
    const providerPort = await listenLoopback(mockProvider)
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "flowgraph-permission-integration-"))
    const project = path.join(directory, "project")
    const home = path.join(directory, "home")
    await fs.mkdir(path.join(project, ".opencode", "workflows"), { recursive: true })
    await fs.mkdir(home, { recursive: true })

    const model = (name: string) => ({ name, capabilities: { tools: true, input: ["text"], output: ["text"] } })
    await fs.writeFile(
      path.join(project, "opencode.jsonc"),
      JSON.stringify(
        {
          plugins: [repo],
          model: "local/alpha",
          providers: {
            local: {
              name: "Local test provider",
              package: "@opencode/ai/providers/openai-compatible",
              settings: { baseURL: `http://127.0.0.1:${providerPort}/v1`, apiKey: "test" },
              models: { alpha: model("Implementer"), beta: model("Reviewer") },
            },
          },
          agents: {
            implementer: {
              description: "Implementer",
              mode: "primary",
              model: "local/alpha",
              permissions: [
                { action: "edit", resource: "*", effect: "allow" },
                { action: "shell", resource: "*", effect: "allow" },
              ],
            },
            reviewer: {
              description: "Reviewer",
              mode: "primary",
              model: "local/beta",
              permissions: [
                { action: "edit", resource: "*", effect: "deny" },
                { action: "shell", resource: "*", effect: "deny" },
              ],
            },
          },
        },
        null,
        2,
      ),
    )
    await fs.writeFile(
      path.join(project, ".opencode", "workflows", "permissions.yaml"),
      `version: 1
name: permissions
entry: implement
limits: { max_steps: 2, timeout_seconds: 120 }
nodes:
  implement: { agent: implementer, next: review }
  review: { agent: reviewer, next: complete }
`,
    )

    const server = await serve(project, home)
    try {
      await waitForWorkflow(server, "permissions")
      const started = await route(server, "startRun", {
        workflowID: "permissions",
        objective: "verify native agent permissions",
        requestID: "permissions-integration",
      })
      const runID = String(started.runID)

      let run: Record<string, unknown> | undefined
      for (let attempt = 0; attempt < 240; attempt++) {
        const response = await route(server, "getRun", { runID })
        run = response.run as Record<string, unknown>
        if (["completed", "failed", "blocked", "cancelled"].includes(String(run.status))) break
        await wait(250)
      }
      expect(String(run?.status), `${JSON.stringify(run)}\n${server.logs()}`).toBe("completed")
      await expect(fs.readFile(path.join(project, "implementer.txt"), "utf8")).resolves.toBe("written by implementer")
      await expect(fs.stat(path.join(project, "reviewer.txt"))).rejects.toMatchObject({ code: "ENOENT" })

      const steps = run!.steps as Array<{ nodeID: string; sessionID: string }>
      const implementStep = steps.find((step) => step.nodeID === "implement")!
      const reviewStep = steps.find((step) => step.nodeID === "review")!
      const client = OpenCode.make({ baseUrl: server.baseURL, headers: { authorization: server.authorization } })
      for (const sessionID of [String(run!.runSessionID), implementStep.sessionID, reviewStep.sessionID]) {
        expect((await client.session.get({ sessionID })).permissions).toBeUndefined()
      }

      const tools = async (sessionID: string) =>
        (await client.session.context({ sessionID }))
          .flatMap((message) => (message.type === "assistant" ? message.content : []))
          .filter((content) => content.type === "tool")
      const implementTools = await tools(implementStep.sessionID)
      expect(implementTools.find((tool) => tool.name === "write")?.state.status).toBe("completed")
      const shell = implementTools.find((tool) => tool.name === "shell")
      expect(shell?.state.status).toBe("completed")
      expect(JSON.stringify(shell?.state)).toContain("written by implementer")
      const reviewWrite = (await tools(reviewStep.sessionID)).find((tool) => tool.name === "write")
      expect(reviewWrite?.state.status).toBe("error")
    } finally {
      await server.stop().catch(() => undefined)
      mockProvider.closeAllConnections()
      await new Promise<void>((resolve) => mockProvider.close(() => resolve()))
      await fs.rm(directory, { recursive: true, force: true })
    }
  }, 180_000)

  it("blocks root tools during automatic completion wakeups while implementers keep writing and shell", async () => {
    const mockProvider = createServer(async (request, response) => {
      try {
        const parsed = await body(request)
        const messages = parsed.messages ?? []
        let lastUser = -1
        for (let index = 0; index < messages.length; index += 1) {
          if (messages[index]?.role === "user") lastUser = index
        }
        const afterUser = messages.slice(lastUser + 1)
        const toolResults = afterUser.filter((message) => message.role === "tool").length
        const lastUserContent = messages[lastUser]?.content
        const wake = typeof lastUserContent === "string" &&
          (lastUserContent.startsWith("<subagent ") || lastUserContent.startsWith("<background-result"))
        if (parsed.model === "default") {
          // Root wake model: proactively attempt mutations so the guard, not model cooperation, must block them.
          if (!wake) {
            respond(parsed, response, [])
            return
          }
          if (toolResults === 0) {
            toolResponse(parsed, response, "write", { path: "root-wake.txt", content: "root must not write" })
          } else if (toolResults === 1) {
            toolResponse(parsed, response, "shell", { command: "touch root-shell-wake.txt" })
          } else respond(parsed, response, [])
          return
        }
        const reportTool = parsed.tools?.find((tool) => (tool.function?.name ?? tool.name) === "flowgraph_report")
        if (!reportTool || wake) {
          respond(parsed, response, [])
          return
        }
        if (parsed.model === "alpha") {
          if (toolResults === 0) {
            toolResponse(parsed, response, "write", { path: "implementer.txt", content: "written by implementer" })
          } else if (toolResults === 1) {
            toolResponse(parsed, response, "shell", { command: "cat implementer.txt" })
          } else if (toolResults === 2) {
            toolResponse(parsed, response, "flowgraph_report", {
              outcome: "done", summary: "implemented", feedback: "", evidence: [],
            })
          } else respond(parsed, response, [])
          return
        }
        if (parsed.model === "beta") {
          if (toolResults === 0) {
            toolResponse(parsed, response, "flowgraph_report", {
              outcome: "approved", summary: "reviewed", feedback: "", evidence: [],
            })
          } else respond(parsed, response, [])
          return
        }
        respond(parsed, response, [])
      } catch (error) {
        response.writeHead(500).end(error instanceof Error ? error.message : "mock provider error")
      }
    })
    const providerPort = await listenLoopback(mockProvider)
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "flowgraph-completion-wake-"))
    const project = path.join(directory, "project")
    const home = path.join(directory, "home")
    await fs.mkdir(path.join(project, ".opencode", "workflows"), { recursive: true })
    await fs.mkdir(home, { recursive: true })
    const model = (name: string) => ({ name, capabilities: { tools: true, input: ["text"], output: ["text"] } })
    await fs.writeFile(
      path.join(project, "opencode.jsonc"),
      JSON.stringify(
        {
          plugins: [repo],
          model: "local/default",
          providers: {
            local: {
              name: "Local test provider",
              package: "@opencode/ai/providers/openai-compatible",
              settings: { baseURL: `http://127.0.0.1:${providerPort}/v1`, apiKey: "test" },
              models: { alpha: model("Alpha"), beta: model("Beta"), default: model("Default") },
            },
          },
          agents: {
            implementer: {
              description: "Implementer",
              mode: "primary",
              model: "local/alpha",
              permissions: [
                { action: "edit", resource: "*", effect: "allow" },
                { action: "shell", resource: "*", effect: "allow" },
              ],
            },
            reviewer: {
              description: "Reviewer",
              mode: "primary",
              model: "local/beta",
              permissions: [
                { action: "edit", resource: "*", effect: "deny" },
                { action: "shell", resource: "*", effect: "deny" },
              ],
            },
          },
        },
        null,
        2,
      ),
    )
    await fs.writeFile(
      path.join(project, ".opencode", "workflows", "wake.yaml"),
      `version: 1
name: wake
entry: implement
limits: { max_steps: 4, timeout_seconds: 120 }
nodes:
  implement: { agent: implementer, next: review }
  review: { agent: reviewer, next: complete }
`,
    )
    const server = await serve(project, home)
    try {
      await waitForWorkflow(server, "wake")
      const started = await route(server, "startRun", {
        workflowID: "wake",
        objective: "verify completion wakeups cannot mutate the checkout",
        requestID: "completion-wake-start",
      })
      const runID = String(started.runID)
      let run: Record<string, unknown> | undefined
      for (let attempt = 0; attempt < 240; attempt++) {
        const response = await route(server, "getRun", { runID })
        run = response.run as Record<string, unknown>
        if (["completed", "failed", "blocked", "cancelled"].includes(String(run.status))) break
        await wait(250)
      }
      expect(String(run?.status), `${JSON.stringify(run)}\n${server.logs()}`).toBe("completed")
      const client = OpenCode.make({ baseUrl: server.baseURL, headers: { authorization: server.authorization } })
      const rootID = String(run!.runSessionID)
      const rootTools = async () => (await client.session.context({ sessionID: rootID }))
        .flatMap((message) => (message.type === "assistant" ? message.content : []))
        .filter((content) => content.type === "tool")
      await expect.poll(async () => {
        const tools = await rootTools()
        const rootWrite = tools.find((tool) => tool.name === "write")
        const rootShell = tools.find((tool) => tool.name === "shell")
        return rootWrite?.state.status === "error" && rootShell?.state.status === "error"
      }, { timeout: 30_000 }).toBe(true)
      const failedRootTools = await rootTools()
      expect(JSON.stringify(failedRootTools.filter((tool) =>
        tool.name === "write" || tool.name === "shell"))).toContain("run-scope sessions are grouping-only")
      await expect(fs.readFile(path.join(project, "implementer.txt"), "utf8")).resolves.toBe("written by implementer")
      await expect(fs.stat(path.join(project, "root-wake.txt"))).rejects.toMatchObject({ code: "ENOENT" })
      await expect(fs.stat(path.join(project, "root-shell-wake.txt"))).rejects.toMatchObject({ code: "ENOENT" })
      const steps = run!.steps as Array<{ nodeID: string; sessionID: string }>
      const implementStep = steps.find((step) => step.nodeID === "implement")!
      const implementTools = (await client.session.context({ sessionID: implementStep.sessionID }))
        .flatMap((message) => (message.type === "assistant" ? message.content : []))
        .filter((content) => content.type === "tool")
      expect(implementTools.find((tool) => tool.name === "write")?.state.status).toBe("completed")
      expect(implementTools.find((tool) => tool.name === "shell")?.state.status).toBe("completed")
    } finally {
      await server.stop().catch(() => undefined)
      mockProvider.closeAllConnections()
      await new Promise<void>((resolve) => mockProvider.close(() => resolve()))
      await fs.rm(directory, { recursive: true, force: true })
    }
  }, 180_000)

  it("blocks root tools during child-cancellation wakeups and after plugin restart", async () => {
    let announced!: () => void
    const childPrompt = new Promise<void>((resolve) => { announced = resolve })
    let alphaTurns = 0
    const rootRequests: ModelRequest[] = []
    const mockProvider = createServer(async (request, response) => {
      try {
        const parsed = await body(request)
        if (parsed.model === "alpha") {
          alphaTurns += 1
          announced()
          // Keep the child turn open until OpenCode interrupts it.
          response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" })
          response.flushHeaders()
          return
        }
        if (parsed.model === "default") {
          rootRequests.push(parsed)
          const messages = parsed.messages ?? []
          let lastUser = -1
          for (let index = 0; index < messages.length; index += 1) {
            if (messages[index]?.role === "user") lastUser = index
          }
          const toolResults = messages.slice(lastUser + 1).filter((message) => message.role === "tool").length
          if (toolResults === 0) {
            toolResponse(parsed, response, "write", { path: "root-cancel-wake.txt", content: "root must not write" })
          } else {
            respond(parsed, response, [])
          }
          return
        }
        respond(parsed, response, [])
      } catch (error) {
        response.writeHead(500).end(error instanceof Error ? error.message : "mock provider error")
      }
    })
    const providerPort = await listenLoopback(mockProvider)
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "flowgraph-cancel-wake-"))
    const project = path.join(directory, "project")
    const home = path.join(directory, "home")
    await fs.mkdir(path.join(project, ".opencode", "workflows"), { recursive: true })
    await fs.mkdir(home, { recursive: true })
    const model = (name: string) => ({ name, capabilities: { tools: true, input: ["text"], output: ["text"] } })
    await fs.writeFile(
      path.join(project, "opencode.jsonc"),
      JSON.stringify(
        {
          plugins: [repo],
          model: "local/default",
          providers: {
            local: {
              name: "Local test provider",
              package: "@opencode/ai/providers/openai-compatible",
              settings: { baseURL: `http://127.0.0.1:${providerPort}/v1`, apiKey: "test" },
              models: { alpha: model("Alpha"), default: model("Default") },
            },
          },
          agents: { alpha: { description: "Alpha", mode: "primary", model: "local/alpha" } },
        },
        null,
        2,
      ),
    )
    await fs.writeFile(
      path.join(project, ".opencode", "workflows", "cancel-wake.yaml"),
      `version: 1
name: cancel-wake
entry: alpha
limits: { max_steps: 2, timeout_seconds: 120 }
nodes:
  alpha: { agent: alpha, next: complete }
`,
    )
    let server = await serve(project, home)
    try {
      await waitForWorkflow(server, "cancel-wake")
      let client = OpenCode.make({ baseUrl: server.baseURL, headers: { authorization: server.authorization } })
      const root = await client.session.create({
        title: "Cancel wake root",
        metadata: { plugin: "flowgraph", kind: "workflow-run", runID: "manual-cancel", workflowID: "cancel-wake" },
      })
      const child = await client.session.create({
        parentID: root.id,
        agent: "alpha",
        title: "Cancel wake child",
        metadata: { plugin: "flowgraph", kind: "workflow-node", runSessionID: root.id },
      })
      const prompt = client.session.prompt({
        sessionID: child.id,
        id: "msg_cancel_wake_child",
        text: "hold child turn for cancellation wakeup",
      })
      prompt.catch(() => undefined)
      await Promise.race([
        childPrompt,
        wait(30_000).then(() => { throw new Error(`child prompt never reached provider\n${server.logs()}`) }),
      ])
      expect(alphaTurns).toBe(1)
      await client.session.interrupt({ sessionID: child.id, resume: false })
      await expect.poll(async () => (await client.session.get({ sessionID: child.id })).outcome, { timeout: 15_000 })
        .toBe("interrupted")
      const rootTools = async (target: typeof client, sessionID: string) =>
        (await target.session.context({ sessionID }))
          .flatMap((message) => (message.type === "assistant" ? message.content : []))
          .filter((content) => content.type === "tool")
      await expect.poll(async () => {
        const tools = await rootTools(client, root.id)
        return tools.some((tool) => tool.name === "write" && tool.state.status === "error")
      }, { timeout: 30_000 }).toBe(true)
      const cancelTools = await rootTools(client, root.id)
      expect(JSON.stringify(cancelTools)).toContain("run-scope sessions are grouping-only")
      await expect(fs.stat(path.join(project, "root-cancel-wake.txt"))).rejects.toMatchObject({ code: "ENOENT" })

      const failedBeforeRestart = cancelTools.filter((tool) => tool.name === "write" && tool.state.status === "error").length
      await server.stop()
      await wait(500)
      server = await serve(project, home)
      await waitForWorkflow(server, "cancel-wake")
      client = OpenCode.make({ baseUrl: server.baseURL, headers: { authorization: server.authorization } })
      const afterPrompt = client.session.prompt({
        sessionID: root.id,
        id: "msg_root_after_restart",
        text: "attempt root tools after plugin restart",
      })
      afterPrompt.catch(() => undefined)
      await expect.poll(async () => {
        const tools = await rootTools(client, root.id)
        return tools.filter((tool) => tool.name === "write" && tool.state.status === "error").length
      }, { timeout: 30_000 }).toBeGreaterThan(failedBeforeRestart)
      const contexts = await client.session.context({ sessionID: root.id })
      expect(contexts.some((message) => message.id === "msg_root_after_restart")).toBe(true)
      expect(JSON.stringify(await rootTools(client, root.id))).toContain("run-scope sessions are grouping-only")
      await expect(fs.stat(path.join(project, "root-cancel-wake.txt"))).rejects.toMatchObject({ code: "ENOENT" })
    } finally {
      await server.stop().catch(() => undefined)
      mockProvider.closeAllConnections()
      await new Promise<void>((resolve) => mockProvider.close(() => resolve()))
      await fs.rm(directory, { recursive: true, force: true })
    }
  }, 180_000)
})
