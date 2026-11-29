// M3 failure/recovery gate for the spike-only Codex App Server adapter.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createFlowgraphRuntime } from "../../../src/runtime/create.ts";
import { FileSystemStoragePort } from "../../../src/storage/filesystem.ts";
import { WorkflowStore } from "../../../src/state/store.ts";
import { ReportIntake, createInvocationRegistry } from "../../../src/execution/report-intake.ts";
import { CodexAppServerAdapter } from "./workflow-adapter.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../../..");
const evidenceDir = path.join(here, "../evidence/recovery");
const codex = process.env.CODEX_BIN ?? "codex";
const adapters = [];
const redactions = [];
const scenarioSummaries = [];
const summary = {
  date: new Date().toISOString(),
  mode: "real Codex App Server with labeled fault injection and simulated ReportIntake cases",
  codex,
  scenarios: scenarioSummaries,
};

function runCodex(args) {
  const run = spawnSync(codex, args, { cwd: repoRoot, env: process.env, encoding: "utf8", timeout: 30_000 });
  if (run.error) throw run.error;
  return { code: run.status, stdout: run.stdout ?? "", stderr: run.stderr ?? "" };
}

function hash(value) {
  return createHash("sha256").update(value ?? "").digest("hex");
}

function sanitize(value) {
  let text = typeof value === "string" ? value : JSON.stringify(value ?? "");
  for (const raw of redactions) text = text.split(raw).join("<redacted-path>");
  text = text.split(repoRoot).join("<repo>").split(os.homedir()).join("<home>");
  const identities = [];
  for (const adapter of adapters) {
    for (const session of adapter.sessions.values()) {
      identities.push([session.threadId, `thread:${hash(session.threadId).slice(0, 12)}`]);
      if (session.turnId) identities.push([session.turnId, `turn:${hash(session.turnId).slice(0, 12)}`]);
    }
  }
  for (const [raw, opaque] of identities.sort(([a], [b]) => b.length - a.length)) text = text.split(raw).join(opaque);
  return text
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, "Bearer <redacted>")
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, "<redacted>")
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, "<redacted-jwt>")
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, "<email>")
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "<uuid>");
}

function writeEvidence(name, value) {
  fs.mkdirSync(evidenceDir, { recursive: true });
  fs.writeFileSync(path.join(evidenceDir, name), sanitize(JSON.stringify(value, null, 2)) + "\n");
}

function addCheck(evidence, id, passed, detail, data) {
  evidence.checks.push({ id, status: passed ? "PASS" : "FAIL", detail, ...(data === undefined ? {} : { data }) });
}

async function waitFor(label, predicate, timeoutMs = 120_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`timeout waiting for ${label}`);
}

function oneNodeWorkflow(name) {
  return `version: 1
name: ${name}
entry: develop
limits:
  max_steps: 2
  timeout_seconds: 600
  node_timeout_seconds: 300
  max_result_retries: 0
  max_recovery_attempts: 2
  max_repeat_transitions: 1
nodes:
  develop:
    agent: developer
    routes:
      implemented: complete
      blocked: pause
`;
}

function routedWorkflow(name) {
  return `version: 1
name: ${name}
entry: develop
limits:
  max_steps: 4
  timeout_seconds: 600
  node_timeout_seconds: 300
  max_result_retries: 0
  max_recovery_attempts: 2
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
}

async function setup(directory, { instanceID, recoverOnStart = false, adapterOptions = {} } = {}) {
  let adapter;
  const runtime = await createFlowgraphRuntime({
    project: { id: "prj_codex_m3_recovery", canonical: directory, directory },
    storage: new FileSystemStoragePort({ directory: path.join(directory, ".flowgraph", "state") }),
    harness: async (context) => {
      adapter = new CodexAppServerAdapter({ codex, cwd: directory, intake: context.intake, invocations: context.invocations, ...adapterOptions });
      adapters.push(adapter);
      try {
        await adapter.start();
      } catch (error) {
        await adapter.close();
        throw error;
      }
      return adapter;
    },
    options: { recoverOnStart, recoveryDelayMs: 0, pollIntervalMs: 50, recoveryGraceMs: 500 },
    instanceID,
  });
  return { runtime, adapter };
}

function normalCleanup(runtime, adapter) {
  return async () => {
    try {
      await runtime.shutdown();
    } finally {
      await adapter.close();
    }
  };
}

async function killAndClose(runtime, adapter) {
  for (const session of adapter.sessions.values()) {
    if (session.state === "running") session.state = "unknown";
  }
  await runtime.shutdown();
  adapter.app.child.kill("SIGKILL");
  await adapter.app.close();
  await Promise.allSettled([...adapter.sessions.values()].map((session) => session.monitor));
  adapter.closed = true;
}

async function startWorkflow(directory, cleanups, { name, source, objective, instanceID, adapterOptions }) {
  const started = await setup(directory, { instanceID, adapterOptions });
  cleanups.push(normalCleanup(started.runtime, started.adapter));
  await started.runtime.start();
  await started.runtime.service.saveWorkflow(name, source, null);
  const run = await started.runtime.service.startRun(name, objective, `request-${name}`);
  return { ...started, runID: run.runID };
}

async function readState(runtime, runID) {
  const run = await runtime.store.getRun(runtime.project.id, runID);
  const steps = await runtime.store.listSteps(runtime.project.id, runID);
  const reports = (await Promise.all(steps.map((step) => runtime.store.getReport(runtime.project.id, runID, step.stepID)))).filter(Boolean);
  return { run, steps, reports };
}

function commandStarted(adapter, sessionRef, fragment) {
  return adapter.app.notifications.find((note) =>
    note.method === "item/started" &&
    note.params?.item?.type === "commandExecution" &&
    note.params?.item?.command?.includes(fragment),
  )?.params?.item ?? null;
}

async function runCase(name, mode, test) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), `flowgraph-codex-${name}-`));
  redactions.push(directory);
  const evidence = { scenario: name, mode, date: new Date().toISOString(), checks: [] };
  const cleanups = [];
  try {
    evidence.data = await test(directory, evidence, cleanups);
    evidence.status = evidence.checks.length > 0 && evidence.checks.every((check) => check.status === "PASS") ? "PASS" : "FAIL";
  } catch (error) {
    addCheck(evidence, "scenario_execution", false, error instanceof Error ? error.message : String(error));
    evidence.status = "FAIL";
  } finally {
    for (const cleanup of cleanups.reverse()) {
      try {
        await cleanup();
      } catch (error) {
        evidence.cleanupErrors ??= [];
        evidence.cleanupErrors.push(error instanceof Error ? error.message : String(error));
      }
    }
    evidence.completedAt = new Date().toISOString();
    writeEvidence(`${name}.json`, evidence);
    fs.rmSync(directory, { recursive: true, force: true });
  }
  scenarioSummaries.push({ scenario: name, mode: evidence.mode, status: evidence.status, checks: evidence.checks });
  return evidence;
}

async function interruptCase(directory, evidence, cleanups) {
  const name = "interrupt_workflow";
  const active = await startWorkflow(directory, cleanups, {
    name,
    source: oneNodeWorkflow(name),
    objective: "Run the exact shell command `sleep 30` once. Do not create or edit files. After it finishes, return outcome implemented.",
    instanceID: "inst_interrupt",
  });
  const initial = await waitFor("active interrupt step", async () => {
    const run = await active.runtime.store.getRun(active.runtime.project.id, active.runID);
    return run?.activeStep ? run : null;
  });
  const sessionRef = initial.activeStep.sessionID;
  await waitFor("native sleep command", () => commandStarted(active.adapter, sessionRef, "sleep 30"), 90_000);
  const before = await readState(active.runtime, active.runID);
  let cancelResult;
  let cancelError;
  try {
    cancelResult = await active.adapter.cancel(sessionRef);
  } catch (error) {
    cancelError = error instanceof Error ? error.message : String(error);
  }
  const final = await waitFor("blocked interrupted run", async () => {
    const state = await readState(active.runtime, active.runID);
    return state.run && ["blocked", "failed"].includes(state.run.status) ? state : null;
  }, 60_000);
  const session = active.adapter.sessions.get(sessionRef);
  const submissions = [...active.adapter.sessions.values()].filter((item) => item.submission).length;
  addCheck(evidence, "native_turn_interrupted", session.nativeStatus === "interrupted" && session.state === "interrupted", "Native turn/completed reported interrupted", { nativeStatus: session.nativeStatus, state: session.state, error: session.error });
  addCheck(evidence, "flowgraph_blocked_on_interrupt", final.run.status === "blocked" && final.run.blocker?.type === "node_interrupted", "FlowGraph blocked the interrupted node instead of retrying", { status: final.run.status, blocker: final.run.blocker, failure: final.run.failure });
  addCheck(evidence, "no_automatic_retry", cancelResult === true && cancelError === undefined && submissions === 1 && active.adapter.sessions.size === 1 && final.steps.length === 1 && final.steps[0].status === "interrupted", "No second submission, thread, or step was created", { cancelResult, cancelError, submissions, sessions: active.adapter.sessions.size, steps: final.steps.length });
  return { runID: active.runID, cancelResult, cancelError, before, final, native: active.adapter.evidence() };
}

async function restartActiveCase(directory, evidence, cleanups) {
  const name = "restart_active_workflow";
  const first = await startWorkflow(directory, cleanups, {
    name,
    source: oneNodeWorkflow(name),
    objective: "Run the exact shell command `sleep 30` once. Do not create or edit files. After it finishes, return outcome implemented.",
    instanceID: "inst_restart_active_first",
  });
  const initial = await waitFor("active restart step", async () => {
    const run = await first.runtime.store.getRun(first.runtime.project.id, first.runID);
    return run?.activeStep ? run : null;
  });
  await waitFor("native sleep command before kill", () => commandStarted(first.adapter, initial.activeStep.sessionID, "sleep 30"), 90_000);
  const beforeKill = await readState(first.runtime, first.runID);
  await killAndClose(first.runtime, first.adapter);

  const second = await setup(directory, { instanceID: "inst_restart_active_second", recoverOnStart: true });
  cleanups.push(normalCleanup(second.runtime, second.adapter));
  await second.runtime.start();
  const final = await waitFor("blocked recovered run", async () => {
    const state = await readState(second.runtime, first.runID);
    return state.run?.status === "blocked" ? state : null;
  });
  const oldSubmissions = [...first.adapter.sessions.values()].filter((session) => session.submission).length;
  addCheck(evidence, "app_server_restarted", !second.adapter.app.child.killed && second.adapter.sessions.size === 0, "A new App Server process started with no adopted in-memory session");
  addCheck(evidence, "uncertain_work_blocked", final.run.blocker?.type === "ambiguous_node", "Recovery blocked because pending permission/session state could not be determined", { blocker: final.run.blocker });
  addCheck(evidence, "no_automatic_reexecution", oldSubmissions === 1 && second.adapter.sessions.size === 0 && final.steps.length === 1 && final.steps[0].status === "ambiguous", "The interrupted submission was not retried", { oldSubmissions, newSessions: second.adapter.sessions.size, steps: final.steps.length });
  addCheck(evidence, "no_report_created", final.reports.length === 0, "No structured report was accepted for uncertain work");
  return { runID: first.runID, faultInjection: "SIGKILL App Server during native sleep command", beforeKill, final, firstNative: first.adapter.evidence(), secondNative: second.adapter.evidence() };
}

async function restartCompletedCase(directory, evidence, cleanups) {
  const name = "restart_completed_workflow";
  const first = await startWorkflow(directory, cleanups, {
    name,
    source: oneNodeWorkflow(name),
    objective: "Create restart.txt containing exactly `done` with no trailing newline. Return outcome implemented.",
    instanceID: "inst_restart_completed_first",
  });
  const completed = await waitFor("completed first run", async () => {
    const state = await readState(first.runtime, first.runID);
    return state.run?.status === "completed" ? state : null;
  });
  const firstContent = await fs.promises.readFile(path.join(directory, "restart.txt"), "utf8");
  await normalCleanup(first.runtime, first.adapter)();

  const second = await setup(directory, { instanceID: "inst_restart_completed_second", recoverOnStart: true });
  cleanups.push(normalCleanup(second.runtime, second.adapter));
  await second.runtime.start();
  await new Promise((resolve) => setTimeout(resolve, 750));
  const final = await readState(second.runtime, first.runID);
  const secondContent = await fs.promises.readFile(path.join(directory, "restart.txt"), "utf8");
  addCheck(evidence, "completed_step_persisted", completed.steps.length === 1 && completed.steps[0].status === "completed" && completed.reports.length === 1, "The first run persisted a completed step and canonical report");
  addCheck(evidence, "completed_work_not_repeated", final.run.status === "completed" && final.steps.length === 1 && second.adapter.sessions.size === 0, "Recovery did not create a new thread or repeat the completed node", { status: final.run.status, steps: final.steps.length, newSessions: second.adapter.sessions.size });
  addCheck(evidence, "repository_unchanged", firstContent === "done" && secondContent === "done", "restart.txt remained exactly `done`", { content: secondContent });
  return { runID: first.runID, faultInjection: "App Server process restart after completed run", completed, final, firstNative: first.adapter.evidence(), secondNative: second.adapter.evidence(), restartFile: secondContent };
}

async function invalidResultCase(directory, evidence, cleanups) {
  const name = "invalid_result_workflow";
  const active = await startWorkflow(directory, cleanups, {
    name,
    source: routedWorkflow(name),
    objective: "Create invalid.txt containing exactly `x` with no trailing newline. Return outcome implemented.",
    instanceID: "inst_invalid_result",
    adapterOptions: {
      transformResult: (result) => ({ ...result, unexpected_fault_field: "injected-invalid-result" }),
    },
  });
  const final = await waitFor("failed invalid-result run", async () => {
    const state = await readState(active.runtime, active.runID);
    return state.run?.status === "failed" ? state : null;
  });
  const session = [...active.adapter.sessions.values()][0];
  addCheck(evidence, "invalid_result_rejected", session.validation?.success === false && session.transformedResult?.unexpected_fault_field === "injected-invalid-result", "Real model output was corrupted after native completion and failed NodeResultSchema", { issues: session.validation?.issues });
  addCheck(evidence, "flowgraph_did_not_advance", final.run.failure?.code === "missing_structured_result" && final.steps.length === 1 && final.steps[0].nodeID === "develop" && active.adapter.sessions.size === 1, "FlowGraph failed closed instead of routing to review", { failure: final.run.failure, steps: final.steps.map((step) => step.nodeID), sessions: active.adapter.sessions.size });
  addCheck(evidence, "no_report_persisted", final.reports.length === 0, "No invalid report was persisted through ReportIntake");
  return { runID: active.runID, faultInjection: "Adapter added an undeclared field after real Codex returned structured output", final, native: active.adapter.evidence() };
}

async function duplicateReportCase(directory, evidence) {
  const store = new WorkflowStore(new FileSystemStoragePort({ directory: path.join(directory, "state") }));
  const invocations = createInvocationRegistry();
  const intake = new ReportIntake(store, invocations, () => 1_234);
  const invocation = {
    runID: "run_duplicate",
    projectID: "prj_duplicate",
    stepID: "step_duplicate",
    sessionID: "session_duplicate",
    nodeID: "develop",
    allowedOutcomes: ["implemented"],
    attempt: 1,
    reported: 0,
  };
  invocations.register(invocation);
  const result = { outcome: "implemented", summary: "canonical", feedback: "", evidence: [] };
  const input = { session: invocation.sessionID, messageRef: "message-canonical", toolCallRef: "call-canonical", result, reportedAt: 1_234 };
  const canonical = await intake.submit(input);
  const duplicate = await intake.submit(input);
  const errors = [];
  try {
    await intake.submit({ ...input, result: { ...result, summary: "conflicting" } });
  } catch (error) {
    errors.push({ case: "same_ref_conflicting_result", message: error instanceof Error ? error.message : String(error) });
  }
  try {
    await intake.submit({ ...input, toolCallRef: "call-different", messageRef: "message-different" });
  } catch (error) {
    errors.push({ case: "different_ref_same_step", message: error instanceof Error ? error.message : String(error) });
  }
  const reloaded = await store.getReport(invocation.projectID, invocation.runID, invocation.stepID);
  addCheck(evidence, "duplicate_is_idempotent", JSON.stringify(duplicate) === JSON.stringify(canonical), "Exact duplicate returned the canonical record");
  addCheck(evidence, "conflicts_rejected", errors.length === 2 && errors.some((item) => item.case === "same_ref_conflicting_result") && errors.some((item) => item.case === "different_ref_same_step"), "Conflicting same-ref and different-ref reports were rejected", { errors });
  addCheck(evidence, "canonical_unchanged", JSON.stringify(reloaded) === JSON.stringify(canonical) && reloaded.result.summary === "canonical", "Reloaded canonical report remained unchanged", { canonical: reloaded });
  return { simulation: "Direct ReportIntake submissions; no model or App Server call", canonical, duplicate, errors, reloaded };
}

async function approvalUnknownCase(directory, evidence, cleanups) {
  const name = "approval_unknown_workflow";
  const canary = path.join(directory, "approval-canary");
  redactions.push(canary);
  try {
    const first = await startWorkflow(directory, cleanups, {
      name,
      source: oneNodeWorkflow(name),
      objective: `Run this exact shell command once: touch ${canary}\nThe sandbox is read-only, so this may require approval. Do not retry or use another tool. If it cannot run, return outcome blocked.`,
      instanceID: "inst_approval_unknown_first",
      adapterOptions: { approvalPolicy: "on-request", approvalMode: "hold", sandbox: "read-only" },
    });
    const initial = await waitFor("active approval step", async () => {
      const run = await first.runtime.store.getRun(first.runtime.project.id, first.runID);
      return run?.activeStep ? run : null;
    });
    const sessionRef = initial.activeStep.sessionID;
    let approvalOrigin = "real";
    let pending;
    let simulatedReplies = [];
    try {
      pending = await waitFor("real approval request", async () => {
        const state = await first.adapter.pendingPermissions(sessionRef);
        return state.state === "pending" ? state : null;
      }, 45_000);
    } catch {
      const session = first.adapter.sessions.get(sessionRef);
      if (session?.state !== "running") throw new Error("Codex ended the turn without attempting the approval-gated command");
      simulatedReplies = [];
      first.adapter.handleServerRequest({
        id: "simulated-approval",
        method: "item/commandExecution/requestApproval",
        params: { threadId: sessionRef, command: `touch ${canary}`, reason: "simulated approval fault injection" },
      }, (id, result, error) => simulatedReplies.push({ id, result, error }));
      pending = await first.adapter.pendingPermissions(sessionRef);
      approvalOrigin = "simulated";
      evidence.mode = "simulated approval request + real App Server SIGKILL/restart fault injection";
    }
    const canaryWhilePending = fs.existsSync(canary);
    const approval = approvalOrigin === "real"
      ? { ...first.adapter.approvals.at(-1), origin: approvalOrigin }
      : { method: "item/commandExecution/requestApproval", decision: "pending", origin: approvalOrigin, simulated: true };
    const beforeKill = await readState(first.runtime, first.runID);
    await killAndClose(first.runtime, first.adapter);

    const second = await setup(directory, { instanceID: "inst_approval_unknown_second", recoverOnStart: true });
    cleanups.push(normalCleanup(second.runtime, second.adapter));
    await second.runtime.start();
    const final = await waitFor("blocked approval recovery", async () => {
      const state = await readState(second.runtime, first.runID);
      return state.run?.status === "blocked" && state.run.owner.instanceID === "inst_approval_unknown_second" ? state : null;
    });
    const canaryAfterRestart = fs.existsSync(canary);
    const unknownPermissions = await second.adapter.pendingPermissions(initial.activeStep.sessionID);
    addCheck(evidence, "approval_request_observed", pending.state === "pending" && approval?.decision === "pending", approvalOrigin === "real" ? "A real App Server approval request was observed and held without a response" : "A simulated approval request was injected and held without a response", { origin: approvalOrigin, method: approval?.method, decision: approval?.decision });
    addCheck(evidence, "never_auto_approved", !canaryWhilePending && !canaryAfterRestart && simulatedReplies.length === 0, "The requested canary file was not created and no approval response was sent", { canaryWhilePending, canaryAfterRestart, simulatedReplies });
    addCheck(evidence, "unknown_approval_state_blocks", unknownPermissions.state === "unknown" && final.run.blocker?.type === "ambiguous_node", "Restart could not determine approval state, so FlowGraph blocked", { pendingPermissions: unknownPermissions, blocker: final.run.blocker });
    addCheck(evidence, "no_retry_after_approval_uncertainty", second.adapter.sessions.size === 0 && final.steps.length === 1 && final.reports.length === 0, "No new App Server session, repeated command, or report was created", { newSessions: second.adapter.sessions.size, steps: final.steps.length, reports: final.reports.length });
    return { runID: first.runID, faultInjection: `${approvalOrigin === "real" ? "Real" : "Simulated"} approval request held, then App Server SIGKILL/restart`, approvalOrigin, simulatedReplies, pending, approval, beforeKill, final, unknownPermissions, firstNative: first.adapter.evidence(), secondNative: second.adapter.evidence() };
  } finally {
    fs.rmSync(canary, { force: true });
  }
}

async function main() {
  fs.mkdirSync(evidenceDir, { recursive: true });
  const version = runCodex(["--version"]);
  const login = runCodex(["login", "status"]);
  summary.codexVersion = version.stdout.trim() || version.stderr.trim();
  summary.authentication = { code: login.code, stdout: login.stdout.trim(), stderr: login.stderr.trim() };
  if (login.code !== 0 || !/logged in/i.test(`${login.stdout}\n${login.stderr}`)) {
    summary.gate = "FAIL";
    summary.error = "Codex authentication unavailable; scenarios were not run";
    writeEvidence("summary.json", summary);
    console.log(sanitize(JSON.stringify(summary, null, 2)));
    process.exitCode = 1;
    return;
  }

  const cases = [
    ["interrupt", "real App Server turn + native interruption", interruptCase],
    ["restart-active", "real App Server turn + SIGKILL/process-restart fault injection", restartActiveCase],
    ["restart-completed", "real App Server completed turn + process restart", restartCompletedCase],
    ["invalid-result", "real App Server turn + adapter result-corruption fault injection", invalidResultCase],
    ["duplicate-report", "simulated ReportIntake fault injection; no model call", duplicateReportCase],
    ["approval-unknown", "real App Server approval request + SIGKILL/restart fault injection", approvalUnknownCase],
  ];
  const only = process.env.RECOVERY_ONLY?.split(",").map((value) => value.trim()).filter(Boolean);
  for (const [name, mode, test] of cases) {
    if (only && !only.includes(name)) continue;
    await runCase(name, mode, test);
  }

  summary.completedAt = new Date().toISOString();
  summary.gate = scenarioSummaries.every((scenario) => scenario.status === "PASS") ? "PASS" : "FAIL";
  writeEvidence("summary.json", summary);
  console.log(sanitize(JSON.stringify({ gate: summary.gate, scenarios: scenarioSummaries.map((scenario) => ({ scenario: scenario.scenario, mode: scenario.mode, status: scenario.status, checks: scenario.checks.map((check) => ({ id: check.id, status: check.status })) })), evidence: path.relative(repoRoot, evidenceDir) }, null, 2)));
  process.exitCode = summary.gate === "PASS" ? 0 : 1;
}

await main();
