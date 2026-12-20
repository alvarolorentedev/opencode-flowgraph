import { readFile } from "node:fs/promises"
import { describe, expect, it } from "vitest"
import { main, parseArgs } from "../../src/cli.js"

async function help(): Promise<string> {
  let out = ""
  await main(["--help"], { io: { stdout: (text) => { out += text }, stderr: () => undefined, isTTY: false }, handleSignals: false })
  return out
}

describe("Copilot CLI skill", () => {
  it("uses only commands and options implemented by the CLI", async () => {
    const text = await readFile("skills/flowgraph/references/cli.md", "utf8")
    const output = await help()
    const commands = new Set([...output.matchAll(/^ {2}([a-z-]+)(?: |$)/gmu)].map((match) => match[1]))
    const examples = [...text.matchAll(/```sh\n([\s\S]*?)```/gu)]
      .flatMap((block) => block[1]!.split("\n"))
      .filter((line) => line.startsWith("flowgraph "))
      .map((line) => line.slice("flowgraph ".length))
    expect(examples.length).toBeGreaterThan(0)
    for (const example of examples) {
      const parsed = parseArgs(example.split(" "))
      expect(parsed.command, example).toBeDefined()
      expect(commands.has(parsed.command!), `${example} names an unknown CLI command`).toBe(true)
    }
    for (const command of ["list", "setup", "validate", "run", "runs", "graph", "pause", "resume", "cancel", "respond"]) {
      expect(commands.has(command), `CLI is missing ${command}`).toBe(true)
    }
  })
})
