import { once } from "node:events"
import { spawn } from "node:child_process"
import { createServer, type Server as HttpServer } from "node:http"
import path from "node:path"

const bin = process.env.OPENCODE_BIN ?? "opencode"
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

export type OpenCodeServer = {
  baseURL: string
  authorization: string
  logs: () => string
  stop: () => Promise<void>
  /** Abrupt termination with no graceful shutdown or checkpoint flush. */
  crash: () => Promise<void>
}

export async function listenLoopback(server: HttpServer): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolve)
  })
  const address = server.address()
  if (!address || typeof address === "string") throw new Error("local server did not bind a TCP port")
  return address.port
}

async function freePort(): Promise<number> {
  const server = createServer()
  const port = await listenLoopback(server)
  await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())))
  return port
}

export async function serve(directory: string, home: string): Promise<OpenCodeServer> {
  const port = await freePort()
  const password = "flowgraph-test-password"
  const authorization = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`
  let logs = ""
  const child = spawn(bin, ["serve", "--hostname", "127.0.0.1", "--port", String(port)], {
    cwd: directory,
    env: {
      ...process.env,
      HOME: home,
      XDG_CONFIG_HOME: path.join(home, ".config"),
      XDG_DATA_HOME: path.join(home, ".local", "share"),
      OPENCODE_SERVER_PASSWORD: password,
    },
    stdio: ["ignore", "pipe", "pipe"],
  })
  for (const stream of [child.stdout, child.stderr]) {
    stream?.on("data", (chunk: Buffer) => {
      logs = `${logs}${chunk.toString()}`.slice(-8_000)
    })
  }
  const baseURL = `http://127.0.0.1:${port}`
  const stop = async () => {
    if (child.exitCode !== null) return
    child.kill("SIGTERM")
    await Promise.race([once(child, "exit"), wait(3_000)])
    if (child.exitCode === null) child.kill("SIGKILL")
  }
  const crash = async () => {
    if (child.exitCode !== null) return
    child.kill("SIGKILL")
    await once(child, "exit")
  }
  for (let attempt = 0; attempt < 120; attempt++) {
    if (child.exitCode !== null) throw new Error(`OpenCode exited before startup: ${logs}`)
    try {
      const response = await fetch(`${baseURL}/global/health`, { headers: { authorization } })
      if (response.ok) return { baseURL, authorization, logs: () => logs, stop, crash }
    } catch {
      // The listener is not ready yet.
    }
    await wait(250)
  }
  await stop()
  throw new Error(`OpenCode did not become ready: ${logs}`)
}

export async function route(
  server: OpenCodeServer,
  method: string,
  input: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const deadline = Date.now() + 20_000
  for (;;) {
    const response = await fetch(`${server.baseURL}/api/rpc/flowgraph/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: server.authorization },
      body: JSON.stringify({ input }),
    })
    const result = (await response.json()) as {
      output?: Record<string, unknown>
      type?: string
      message?: string
      code?: string
    }
    if (response.ok && result.output) return result.output
    // OpenCode 2.3+ loads plugins lazily, so the request that triggers loading can lose the race.
    const transient =
      result.type === "rpc.unavailable" || result.code === "service_starting" || response.status === 503
    if (!transient || Date.now() > deadline) {
      throw new Error(`${method} failed (${response.status}): ${JSON.stringify(result)}`)
    }
    await wait(250)
  }
}

export async function waitForWorkflow(server: OpenCodeServer, workflowID: string): Promise<void> {
  const deadline = Date.now() + 20_000
  for (;;) {
    const result = await route(server, "listWorkflows", {})
    const workflows = result.workflows as Array<{ id: string; valid: boolean }>
    if (workflows.find((workflow) => workflow.id === workflowID)?.valid) return
    if (Date.now() > deadline) {
      throw new Error(`workflow ${workflowID} did not become valid: ${JSON.stringify(result)}`)
    }
    await wait(250)
  }
}
