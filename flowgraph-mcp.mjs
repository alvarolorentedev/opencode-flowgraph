#!/usr/bin/env node
import { spawn } from "node:child_process"
import { existsSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const root = path.dirname(fileURLToPath(import.meta.url))
const local = path.join(root, "dist", "flowgraph-mcp.js")
const useLocal = existsSync(local)
const command = useLocal ? process.execPath : "npx"
const args = useLocal
  ? [local]
  : ["--yes", "--package", "@alvarolorentedev/opencode-flowgraph@next", "flowgraph-mcp"]

const child = spawn(command, args, { stdio: "inherit", env: process.env })
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(signal, () => {
    if (child.exitCode === null) child.kill(signal)
  })
}
child.on("error", (error) => {
  console.error(`flowgraph-mcp launcher failed: ${error.message}`)
  process.exit(1)
})
child.on("exit", (code, signal) => {
  process.exitCode = code ?? (signal === null ? 1 : 0)
})
