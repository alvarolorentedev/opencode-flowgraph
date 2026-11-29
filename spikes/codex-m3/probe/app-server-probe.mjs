// Phase 0: proves the App Server primitives FlowGraph needs.
// Uses the local mock Responses provider; no Codex login or real model is required.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startMock } from "./mock-provider.mjs";
import { freshDir, probeRoot, startAppServer, writeMockConfig } from "./lib.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const evidenceDir = path.join(here, "evidence");
fs.mkdirSync(evidenceDir, { recursive: true });
const codex = process.env.CODEX_BIN ?? process.argv[2] ?? "codex";

const outputSchema = {
  type: "object",
  properties: {
    outcome: { type: "string" },
    summary: { type: "string" },
    feedback: { type: "string" },
    evidence: { type: "array", items: { type: "object" } },
  },
  required: ["outcome", "summary"],
  additionalProperties: false,
};

const project = freshDir("app-server-project");
const codexHome = freshDir("app-server-home");
fs.mkdirSync(project, { recursive: true });
fs.writeFileSync(path.join(project, "README.md"), "phase 0 app-server probe\n");
const log = path.join(probeRoot, "app-server-requests.jsonl");
fs.rmSync(log, { force: true });
const mock = await startMock({ log });
writeMockConfig({ codexHome, project, baseUrl: mock.baseUrl });

const result = {
  date: new Date().toISOString(),
  codex,
  mode: "mock Responses provider; no real Codex login",
  threadIdBeforeTurn: false,
  developerInstructionsSent: false,
  outputSchema: null,
  firstTurn: null,
  interrupt: null,
  read: null,
  resumeSameProcess: null,
  resumeAfterRestart: null,
};

const first = startAppServer({ codex, cwd: project, codexHome });
await first.init();
const started = await first.send("thread/start", {
  cwd: project,
  model: "mock-model",
  modelProvider: "mock",
  approvalPolicy: "never",
  sandbox: "workspace-write",
  developerInstructions: "ROLE_PROOF_APP_SERVER_DEVELOPER. Implement only the assigned node.",
  serviceName: "flowgraph_probe",
});
const threadId = started.result?.thread?.id;
result.threadIdBeforeTurn = typeof threadId === "string" && threadId.length > 0;
result.threadModel = started.result?.thread?.model ?? null;

const turn = await first.send("turn/start", {
  threadId,
  input: [{ type: "text", text: "probe node" }],
  outputSchema,
});
const firstDone = await first.waitFor("turn/completed", 30_000);
const firstMessages = first.notifications
  .filter((note) => note.method === "item/completed" && note.params?.item?.type === "agentMessage")
  .map((note) => note.params.item.text);
result.firstTurn = {
  turnId: turn.result?.turn?.id ?? null,
  status: firstDone.params?.turn?.status ?? null,
  agentMessages: firstMessages,
  jsonParses: firstMessages.every((text) => {
    try {
      JSON.parse(text);
      return true;
    } catch {
      return false;
    }
  }),
};
const read = await first.send("thread/read", { threadId });
result.read = read.result?.thread?.status ?? null;
const resume = await first.send("thread/resume", { threadId, excludeTurns: true });
result.resumeSameProcess = resume.result?.thread?.id ?? null;

// Interrupt a second thread while the mock provider is deliberately slow.
const slowThread = await first.send("thread/start", {
  cwd: project,
  model: "mock-model",
  modelProvider: "mock",
  approvalPolicy: "never",
  sandbox: "workspace-write",
  developerInstructions: "ROLE_PROOF_APP_SERVER_REVIEWER. Review read-only.",
  serviceName: "flowgraph_probe",
});
const slowTurn = await first.send("turn/start", {
  threadId: slowThread.result?.thread?.id,
  input: [{ type: "text", text: "SLOW probe" }],
  outputSchema,
});
await new Promise((resolve) => setTimeout(resolve, 800));
const interrupt = await first.send("turn/interrupt", {
  threadId: slowThread.result?.thread?.id,
  turnId: slowTurn.result?.turn?.id,
});
const interrupted = await first.waitFor("turn/completed", 20_000);
result.interrupt = {
  response: interrupt.result ?? null,
  status: interrupted.params?.turn?.status ?? null,
};
await first.close();

// Restart the app-server process and resume the first thread.
const second = startAppServer({ codex, cwd: project, codexHome });
await second.init();
const resumed = await second.send("thread/resume", { threadId, excludeTurns: true });
result.resumeAfterRestart = resumed.result?.thread?.id ?? null;
const resumedTurn = await second.send("turn/start", {
  threadId,
  input: [{ type: "text", text: "resume probe" }],
  outputSchema,
});
const resumedDone = await second.waitFor("turn/completed", 20_000);
result.resumeAfterRestartTurn = {
  status: resumedDone.params?.turn?.status ?? null,
  turnId: resumedTurn.result?.turn?.id ?? null,
};
await second.close();

// Inspect the mock provider's captured request for the actual schema/instruction transport.
const requests = fs
  .readFileSync(log, "utf8")
  .trim()
  .split("\n")
  .filter(Boolean)
  .map((line) => JSON.parse(JSON.parse(line).body));
const firstRequest = requests.find((request) => String(request.input ?? "").length > 0 && request.model === "mock-model") ?? requests[0] ?? {};
result.developerInstructionsSent = JSON.stringify(firstRequest).includes("ROLE_PROOF_APP_SERVER_DEVELOPER");
result.reviewerInstructionsSent = requests.some((request) =>
  JSON.stringify(request).includes("ROLE_PROOF_APP_SERVER_REVIEWER"),
);
result.outputSchema = firstRequest.text?.format ?? null;

await mock.close();
const out = path.join(evidenceDir, "app-server.json");
fs.writeFileSync(out, JSON.stringify(result, null, 2));
console.log(JSON.stringify(result, null, 2));
console.log(`\nWrote ${out}`);
