// Phase 0: captures the real Codex lifecycle hook payloads used by a host-driven prototype.
// Hooks are logged only; FlowGraph would treat them as supplementary signals, never as authority.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startMock } from "./mock-provider.mjs";
import { freshDir, probeRoot, runCodexExec, writeMockConfig } from "./lib.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const evidenceDir = path.join(here, "evidence");
fs.mkdirSync(evidenceDir, { recursive: true });
const codex = process.env.CODEX_BIN ?? process.argv[2] ?? "codex";

const project = freshDir("hooks-project");
const codexHome = freshDir("hooks-home");
const hookLog = path.join(probeRoot, "hooks.jsonl");
fs.rmSync(hookLog, { force: true });
fs.mkdirSync(path.join(project, ".codex", "hooks"), { recursive: true });
fs.mkdirSync(path.join(project, ".codex", "agents"), { recursive: true });
fs.writeFileSync(path.join(project, "README.md"), "phase 0 hooks probe\n");
fs.writeFileSync(
  path.join(project, ".codex", "agents", "flowgraph_developer.toml"),
  [
    'name = "flowgraph_developer"',
    'description = "FlowGraph Developer: implements the assigned node and returns a structured outcome."',
    'developer_instructions = "ROLE_PROOF_DEVELOPER_7f3a. You are the FlowGraph Developer."',
    'model = "role-model-developer"',
    "",
  ].join("\n"),
);
fs.writeFileSync(
  path.join(project, ".codex", "hooks", "probe.sh"),
  `#!/bin/sh\ninput=$(cat)\nprintf '%s\\n' "$input" >> ${hookLog}\necho '{}'\n`,
  { mode: 0o755 },
);
const command = path.join(project, ".codex", "hooks", "probe.sh");
fs.writeFileSync(
  path.join(project, ".codex", "hooks.json"),
  JSON.stringify(
    {
      hooks: Object.fromEntries(
        ["SubagentStart", "SubagentStop", "Stop", "Interrupt"].map((event) => [
          event,
          [{ hooks: [{ type: "command", command }] }],
        ]),
      ),
    },
    null,
    2,
  ),
);

const log = path.join(probeRoot, "hooks-requests.jsonl");
fs.rmSync(log, { force: true });
const mock = await startMock({ log });
writeMockConfig({ codexHome, project, baseUrl: mock.baseUrl });
const run = await runCodexExec({
  codex,
  cwd: project,
  codexHome,
  baseUrl: mock.baseUrl,
  prompt: "spawn a developer and wait",
  extraArgs: ["--dangerously-bypass-hook-trust", "--model", "mock-model"],
  timeoutMs: 90_000,
});
await mock.close();

const events = fs.existsSync(hookLog)
  ? fs
      .readFileSync(hookLog, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line))
  : [];
const byEvent = Object.fromEntries(events.map((event) => [event.hook_event_name, event]));
const result = {
  date: new Date().toISOString(),
  codex,
  mode: "mock Responses provider; hooks executed with --dangerously-bypass-hook-trust",
  exitCode: run.code,
  events: events.map((event) => ({
    event: event.hook_event_name,
    session_id: event.session_id,
    turn_id: event.turn_id,
    agent_id: event.agent_id,
    agent_type: event.agent_type,
    last_assistant_message: event.last_assistant_message,
    agent_transcript_path: event.agent_transcript_path,
  })),
  observed: {
    subagentStart: Boolean(byEvent.SubagentStart),
    subagentStop: Boolean(byEvent.SubagentStop),
    stop: Boolean(byEvent.Stop),
    subagentStopLastMessage: byEvent.SubagentStop?.last_assistant_message ?? null,
  },
  notes: [
    "SubagentStop fired only after the child finished naturally and the parent waited.",
    "SubagentStart cannot prevent a spawn; Interrupt is scoped to the main turn.",
    "A missing SubagentStop must mean unknown/block, never a transition.",
  ],
};
const out = path.join(evidenceDir, "hooks.json");
fs.writeFileSync(out, JSON.stringify(result, null, 2));
console.log(JSON.stringify(result, null, 2));
console.log(`\nWrote ${out}`);
