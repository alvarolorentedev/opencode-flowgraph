// M3 end-to-end workflow gate: real Codex turns driven by the portable FlowGraph runtime.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createFlowgraphRuntime } from "../../../src/runtime/create.ts";
import { FileSystemStoragePort } from "../../../src/storage/filesystem.ts";
import { NodeResultJsonSchema } from "../../../src/core.ts";
import { buildGraph, resolveTransition } from "../../../src/workflow/graph.ts";
import { CodexAppServerAdapter } from "./workflow-adapter.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../../..");
const evidenceDir = path.join(here, "../evidence/workflow");
const codex = process.env.CODEX_BIN ?? "codex";
const project = fs.mkdtempSync(path.join(os.tmpdir(), "flowgraph-codex-workflow-"));
const workflowSource = `version: 1
name: hello_workflow
entry: develop
limits:
  max_steps: 4
  timeout_seconds: 900
  node_timeout_seconds: 240
  max_result_retries: 0
  max_recovery_attempts: 0
  max_repeat_transitions: 2
nodes:
  develop:
    agent: developer
    routes:
      implemented: review
      blocked: pause
  review:
    agent: reviewer
    routes:
      approved: complete
      changes_requested: develop
      blocked: pause
`;
const objective = [
  "Staged hello exercise.",
  'Initial developer work: create hello.txt containing exactly "hello" with no trailing newline.',
  'Final acceptance: hello.txt contains exactly "hello world" with no trailing newline.',
  "Developer performs the initial stage when there is no previous reviewer feedback; after changes_requested, update the file to final acceptance.",
  "Reviewer reads the raw file and returns changes_requested until final acceptance is met, then approved.",
  "Neither role selects a next node; return only the declared outcome in the structured result.",
].join(" ");
const checkIds = [
  "authentication",
  "runtime_adapter",
  "workflow_completed",
  "expected_graph_transitions",
  "reports_after_native_terminal",
  "report_intake_persistence",
  "native_thread_turn_identity",
  "native_codex_execution",
  "final_repository_content",
  "no_agent_selected_next_node",
];
const checks = Object.fromEntries(checkIds.map((id) => [id, { status: "NOT_RUN" }]));
const report = {
  date: new Date().toISOString(),
  mode: "real Codex App Server workflow through createFlowgraphRuntime",
  codex,
  workflow: "hello_workflow",
  checks,
};

function setCheck(id, status, detail, data) {
  checks[id] = { status, detail, ...(data === undefined ? {} : { data }) };
}

function runCodex(args) {
  const run = spawnSync(codex, args, { cwd: repoRoot, env: process.env, encoding: "utf8", timeout: 30_000 });
  if (run.error) throw run.error;
  return { code: run.status, stdout: run.stdout ?? "", stderr: run.stderr ?? "" };
}

function hash(value) {
  return createHash("sha256").update(value).digest("hex");
}

function sanitize(value, adapter) {
  let text = typeof value === "string" ? value : JSON.stringify(value ?? "");
  for (const [from, to] of [
    [project, "<project>"],
    [repoRoot, "<repo>"],
    [os.homedir(), "<home>"],
  ]) text = text.split(from).join(to);
  const identities = [];
  for (const session of adapter?.sessions.values() ?? []) {
    identities.push([session.threadId, `thread:${hash(session.threadId).slice(0, 12)}`]);
    if (session.turnId) identities.push([session.turnId, `turn:${hash(session.turnId).slice(0, 12)}`]);
  }
  for (const [raw, opaque] of identities.sort(([a], [b]) => b.length - a.length)) text = text.split(raw).join(opaque);
  return text
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, "Bearer <redacted>")
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, "<redacted>")
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, "<redacted-jwt>")
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, "<email>")
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "<uuid>");
}

async function snapshotRepository(root) {
  const files = [];
  const walk = async (directory) => {
    const entries = await fs.promises.readdir(directory, { withFileTypes: true });
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (entry.isFile()) files.push({ path: path.relative(root, full).split(path.sep).join("/"), content: await fs.promises.readFile(full, "utf8") });
    }
  };
  await walk(root);
  return files;
}

function transitionsOf(run, steps) {
  const graph = buildGraph(run.workflowSnapshot);
  return steps.filter((step) => step.status === "completed" && step.result).map((step) => {
    const target = resolveTransition(graph, step.nodeID, step.result.outcome);
    return {
      stepID: step.stepID,
      from: step.nodeID,
      outcome: step.result.outcome,
      to: target,
      terminal: target === "complete" || target === "pause",
      selectedBy: "flowgraph.resolveTransition",
    };
  });
}

async function main() {
  fs.mkdirSync(evidenceDir, { recursive: true });
  let adapter;
  let runtime;
  let finalRun;
  let steps = [];
  let reports = [];
  let graph;
  let native;
  let repository = [];
  let transitions = [];
  let login;

  try {
    const version = runCodex(["--version"]);
    report.codexVersion = version.stdout.trim() || version.stderr.trim();
    login = runCodex(["login", "status"]);
    const loginText = `${login.stdout}\n${login.stderr}`.trim();
    const authenticated = login.code === 0 && /logged in/i.test(loginText);
    setCheck("authentication", authenticated ? "PASS" : "FAIL", loginText || "codex login status returned no output");
    if (!authenticated) return;

    runtime = await createFlowgraphRuntime({
      project: { id: "prj_codex_m3_workflow", canonical: project, directory: project },
      storage: new FileSystemStoragePort({ directory: path.join(project, ".flowgraph", "state") }),
      harness: async (context) => {
        adapter = new CodexAppServerAdapter({
          codex,
          cwd: project,
          intake: context.intake,
          invocations: context.invocations,
        });
        await adapter.start();
        return adapter;
      },
      options: { recoverOnStart: false, pollIntervalMs: 100, recoveryGraceMs: 1_000 },
      instanceID: "inst_codex_m3_workflow",
    });
    await runtime.start();
    setCheck("runtime_adapter", "PASS", "createFlowgraphRuntime composed the Codex adapter with ReportIntake and FileSystemStoragePort", {
      config: adapter.config,
      capabilities: adapter.capabilities,
    });

    const saved = await runtime.service.saveWorkflow("hello_workflow", workflowSource, null);
    const view = await runtime.service.getWorkflow("hello_workflow");
    if (!view.valid) throw new Error(`workflow validation failed: ${JSON.stringify(view.errors)}`);
    report.workflowHash = saved.hash;
    const started = await runtime.service.startRun("hello_workflow", objective, "codex-m3-real-workflow");
    report.runID = started.runID;

    const deadline = Date.now() + 900_000;
    while (Date.now() < deadline) {
      finalRun = await runtime.store.getRun(runtime.project.id, started.runID);
      if (finalRun && ["completed", "failed", "cancelled", "blocked", "paused"].includes(finalRun.status)) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    if (!finalRun) throw new Error("workflow run was not persisted");
    report.finalStatus = finalRun.status;
    setCheck("workflow_completed", finalRun.status === "completed" ? "PASS" : "FAIL", `FlowGraph final status: ${finalRun.status}`, {
      failure: finalRun.failure,
      blocker: finalRun.blocker,
    });

    steps = await runtime.store.listSteps(runtime.project.id, started.runID);
    reports = (await Promise.all(steps.map((step) => runtime.store.getReport(runtime.project.id, started.runID, step.stepID)))).filter(Boolean);
    graph = await runtime.service.getRunGraph(started.runID);
    transitions = transitionsOf(finalRun, steps);
    native = { sessions: adapter.evidence(), approvals: adapter.approvals, unsupportedRequests: adapter.unsupportedRequests };

    const expectedSteps = [
      ["develop", "implemented"],
      ["review", "changes_requested"],
      ["develop", "implemented"],
      ["review", "approved"],
    ];
    const actualSteps = steps.map((step) => [step.nodeID, step.result?.outcome]);
    const expectedTransitions = [
      ["develop", "implemented", "review"],
      ["review", "changes_requested", "develop"],
      ["develop", "implemented", "review"],
      ["review", "approved", "complete"],
    ];
    const actualTransitions = transitions.map((item) => [item.from, item.outcome, item.to]);
    const sequencePass = JSON.stringify(actualSteps) === JSON.stringify(expectedSteps) && JSON.stringify(actualTransitions) === JSON.stringify(expectedTransitions);
    setCheck("expected_graph_transitions", sequencePass ? "PASS" : "FAIL", "FlowGraph selected develop → review → develop → review → complete", {
      expectedSteps,
      actualSteps,
      expectedTransitions,
      actualTransitions,
    });

    const reportAfterTerminal = native.sessions.length === 4 && native.sessions.every((session) => session.reportAfterTerminal && session.nativeStatus === "completed");
    setCheck("reports_after_native_terminal", reportAfterTerminal ? "PASS" : "FAIL", "Every ReportIntake submission occurred at or after native turn/completed", {
      sessions: native.sessions.map((session) => ({
        agent: session.agentRef,
        nativeStatus: session.nativeStatus,
        turnCompletedAt: session.events.turnCompletedAt,
        reportedAt: session.report?.reportedAt,
        reportAfterTerminal: session.reportAfterTerminal,
      })),
    });

    const persisted = reports.length === steps.length && steps.every((step) => {
      const record = reports.find((item) => item.stepID === step.stepID);
      return record?.sessionID === step.sessionID && JSON.stringify(record.result) === JSON.stringify(step.result);
    });
    setCheck("report_intake_persistence", persisted ? "PASS" : "FAIL", "All structured reports were persisted through ReportIntake and match completed steps", {
      reportCount: reports.length,
      stepCount: steps.length,
    });

    const identities = native.sessions.map((session) => ({ threadId: session.threadId, turnId: session.turnId }));
    const identityPass = identities.length === 4 && identities.every((item) => item.threadId && item.turnId) &&
      new Set(identities.map((item) => item.threadId)).size === 4 && new Set(identities.map((item) => item.turnId)).size === 4 &&
      native.sessions.every((session) => session.events.turnStarted && session.events.turnCompleted);
    setCheck("native_thread_turn_identity", identityPass ? "PASS" : "FAIL", "Each node used a distinct native Codex thread and turn with native start/terminal events", {
      identities: identities.map((item) => ({ threadId: hash(item.threadId ?? "").slice(0, 12), turnId: hash(item.turnId ?? "").slice(0, 12) })),
    });

    const nativeExecutionPass = native.sessions.length === 4 && native.sessions.every((session) => session.toolItems.length > 0);
    setCheck("native_codex_execution", nativeExecutionPass ? "PASS" : "FAIL", "Native Codex item/completed events show tool execution in every Developer and Reviewer turn", {
      sessions: native.sessions.map((session) => ({
        agent: session.agentRef,
        tools: session.toolItems.map((item) => ({ type: item.type, command: item.command, status: item.status, exitCode: item.exitCode })),
      })),
    });

    repository = await snapshotRepository(project);
    const hello = repository.find((file) => file.path === "hello.txt")?.content;
    setCheck("final_repository_content", hello === "hello world" ? "PASS" : "FAIL", 'hello.txt contains exactly "hello world" with no trailing newline', {
      hello,
      bytes: hello === undefined ? null : Buffer.byteLength(hello),
    });

    const resultKeysValid = reports.every((record) => Object.keys(record.result).sort().join(",") === "evidence,feedback,outcome,summary");
    const promptsBound = native.sessions.every((session) => session.prompt?.includes("The orchestrator, not you, decides the next node") && session.developerInstructions.includes("Do not choose a next node"));
    const noAgentTarget = NodeResultJsonSchema.additionalProperties === false && resultKeysValid && promptsBound && transitions.every((item) => item.selectedBy === "flowgraph.resolveTransition");
    setCheck("no_agent_selected_next_node", noAgentTarget ? "PASS" : "FAIL", "Strict NodeResult has no target field; native prompts delegate transitions to FlowGraph", {
      resultKeysValid,
      promptsBound,
      transitionAuthority: "flowgraph.resolveTransition",
    });
  } catch (error) {
    const failed = checkIds.find((id) => checks[id].status === "NOT_RUN");
    if (failed) setCheck(failed, "FAIL", error instanceof Error ? error.message : String(error));
    report.error = error instanceof Error ? error.message : String(error);
  } finally {
    if (runtime) await runtime.shutdown().catch(() => undefined);
    if (adapter) await adapter.close().catch(() => undefined);
    if (fs.existsSync(project)) repository = await snapshotRepository(project).catch(() => repository);
    report.completedAt = new Date().toISOString();
    report.gate = checkIds.every((id) => checks[id].status === "PASS") ? "PASS" : "FAIL";
    const execution = {
      ...report,
      login: login ? { code: login.code, stdout: login.stdout.trim(), stderr: login.stderr.trim() } : null,
      finalRun,
      steps,
      transitions,
      graph,
    };
    const write = (name, value) => fs.writeFileSync(path.join(evidenceDir, name), sanitize(JSON.stringify(value, null, 2), adapter) + "\n");
    write("workflow-execution.json", execution);
    write("reports.json", reports);
    write("native-execution.json", native ?? { sessions: [], approvals: adapter?.approvals ?? [], unsupportedRequests: adapter?.unsupportedRequests ?? [] });
    write("final-repository.json", { project, files: repository });
    fs.writeFileSync(path.join(evidenceDir, "workflow.yaml"), workflowSource);
    process.exitCode = report.gate === "PASS" ? 0 : 1;
    console.log(sanitize(JSON.stringify({
      gate: report.gate,
      finalStatus: report.finalStatus,
      checks,
      transitions,
      hello: repository.find((file) => file.path === "hello.txt")?.content,
      evidence: path.relative(repoRoot, evidenceDir),
    }, null, 2), adapter));
    fs.rmSync(project, { recursive: true, force: true });
  }
}

await main();
