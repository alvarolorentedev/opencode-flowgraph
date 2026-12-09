import { spawn } from "node:child_process"
import { createInterface } from "node:readline"
import { PLUGIN_VERSION } from "../../version.js"

type Message = Record<string, any>

export type AppServer = ReturnType<typeof startAppServer>

export function startAppServer(input: {
  codex: string
  cwd: string
  env?: NodeJS.ProcessEnv
  onServerRequest: (request: Message, reply: (id: string | number, result?: unknown, error?: { code: number; message: string }) => void) => void
}) {
  const child = spawn(input.codex, [
    "app-server",
    "-c", "mcp_servers={}",
    "-c", "features.apps=false",
    "-c", "features.plugins=false",
    "-c", "features.hooks=false",
    "-c", "features.memories=false",
    "-c", "features.multi_agent=false",
    "-c", "agents.enabled=false",
    "-c", 'web_search="disabled"',
  ], {
    cwd: input.cwd,
    env: input.env ?? process.env,
    stdio: ["pipe", "pipe", "inherit"],
  })
  child.stdin.on("error", () => undefined)

  const pending = new Map<number, { resolve: (message: Message) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>()
  const notifications: Message[] = []
  const waiters: Array<{ method: string; predicate: (message: Message) => boolean; resolve: (message: Message) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }> = []
  let nextID = 0
  let closed = false
  const readline = createInterface({ input: child.stdout })

  const reply = (id: string | number, result?: unknown, error?: { code: number; message: string }) => {
    child.stdin.write(`${JSON.stringify({ id, ...(error ? { error } : { result }) })}\n`)
  }
  const failAll = (error: Error) => {
    if (closed) return
    closed = true
    for (const entry of pending.values()) {
      clearTimeout(entry.timer)
      entry.reject(error)
    }
    pending.clear()
    for (const waiter of waiters.splice(0)) {
      clearTimeout(waiter.timer)
      waiter.reject(error)
    }
  }
  const flush = () => {
    for (let index = waiters.length - 1; index >= 0; index -= 1) {
      const waiter = waiters[index]!
      const found = notifications.findIndex((message) => message.method === waiter.method && waiter.predicate(message))
      if (found < 0) continue
      const [message] = notifications.splice(found, 1)
      clearTimeout(waiter.timer)
      waiters.splice(index, 1)
      waiter.resolve(message!)
    }
  }

  readline.on("line", (line) => {
    let message: Message
    try { message = JSON.parse(line) } catch { return }
    if (message.id !== undefined && pending.has(message.id)) {
      const entry = pending.get(message.id)!
      clearTimeout(entry.timer)
      pending.delete(message.id)
      if (message.error) entry.reject(new Error(message.error.message ?? "App Server request failed"))
      else entry.resolve(message)
      return
    }
    if (message.id !== undefined && message.method) {
      try { input.onServerRequest(message, reply) }
      catch (error) { reply(message.id, undefined, { code: -32603, message: String(error) }) }
      return
    }
    if (message.method) {
      notifications.push(message)
      flush()
    }
  })
  child.once("error", (error) => failAll(error))
  child.once("exit", (code, signal) => failAll(new Error(`Codex App Server exited (${code ?? signal ?? "unknown"})`)))

  return {
    child,
    async send(method: string, params: Record<string, unknown> = {}, timeoutMs = 30_000) {
      if (closed) throw new Error("Codex App Server is closed")
      const id = ++nextID
      const response = new Promise<Message>((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id)
          reject(new Error(`timeout waiting for ${method}`))
        }, timeoutMs)
        pending.set(id, { resolve, reject, timer })
      })
      child.stdin.write(`${JSON.stringify({ method, id, params })}\n`)
      const message = await response
      if (message.error) throw new Error(`${method}: ${message.error.message}`)
      return message.result
    },
    waitFor(method: string, timeoutMs = 30_000, predicate: (message: Message) => boolean = () => true) {
      const found = notifications.findIndex((message) => message.method === method && predicate(message))
      if (found >= 0) return Promise.resolve(notifications.splice(found, 1)[0]!)
      if (closed) return Promise.reject(new Error("Codex App Server is closed"))
      return new Promise<Message>((resolve, reject) => {
        const timer = setTimeout(() => {
          const index = waiters.findIndex((waiter) => waiter.timer === timer)
          if (index >= 0) waiters.splice(index, 1)
          reject(new Error(`timeout waiting for ${method}`))
        }, timeoutMs)
        waiters.push({ method, predicate, resolve, reject, timer })
      })
    },
    takeNotifications(method: string, predicate: (message: Message) => boolean = () => true) {
      const found: Message[] = []
      for (let index = notifications.length - 1; index >= 0; index -= 1) {
        const message = notifications[index]!
        if (message.method !== method || !predicate(message)) continue
        found.unshift(...notifications.splice(index, 1))
      }
      return found
    },
    async initialize() {
      const result = await this.send("initialize", {
        clientInfo: { name: "flowgraph", title: "FlowGraph", version: PLUGIN_VERSION },
      capabilities: { experimentalApi: true, requiredHumanApproval: true },
      })
      child.stdin.write(`${JSON.stringify({ method: "initialized", params: {} })}\n`)
      return result
    },
    async close() {
      if (!closed) {
        child.kill("SIGTERM")
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => { child.kill("SIGKILL"); resolve() }, 2_000)
          child.once("exit", () => { clearTimeout(timer); resolve() })
        })
      }
      failAll(new Error("Codex App Server closed"))
    },
  }
}
