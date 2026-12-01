#!/usr/bin/env node
// Local, mock-free checks for the disposable M4 probes. No Codex, Desktop, or
// mobile device is required. These checks do not pass any real gate.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  check,
  ensureDirs,
  freshDir,
  gateStatus,
  here,
  startMcpClient,
  taskStoreDir,
  writeEvidence,
} from "./lib.mjs";
import { decideApproval } from "./task-store.mjs";

const checks = [];
const evidence = {
  date: new Date().toISOString(),
  mode: "local MCP lifecycle, elicitation, approval-store and hook simulation; no Codex execution",
  probes: {},
  checks,
};

function toolValue(result) {
  assert.ok(result.value, `tool returned non-JSON: ${result.text}`);
  return result.value;
}

async function lifecycle(store) {
  const client = await startMcpClient({
    store,
    onRequest: (message, reply) => {
      if (message.method === "elicitation/create") {
        const properties = message.params?.requestedSchema?.properties ?? {};
        const options = properties.decision?.enum ?? [];
        if (options.includes("continue")) {
          const mode = process.env.SELF_TEST_ELICIT ?? "accept";
          if (mode === "accept") reply(message.id, { action: "accept", content: { decision: "continue" } });
          else if (mode === "cancel") reply(message.id, { action: "cancel" });
          else reply(message.id, { action: "decline" });
          return;
        }
        if (options.includes("approve")) {
          const content = { decision: "approve", scope: "turn" };
          for (const key of Object.keys(properties)) {
            if (key.startsWith("permission_")) content[key] = key === "permission_0";
          }
          reply(message.id, { action: "accept", content });
          return;
        }
      }
      reply(message.id, undefined, { code: -32601, message: "unexpected server request" });
    },
  });
  try {
    const tools = await client.request("tools/list", {});
    const names = tools.tools.map((tool) => tool.name);
    check(checks, "mcp_tools_discovered", names.includes("m4_start_delayed") && names.includes("m4_elicit") && names.includes("m4_native_thread_start") && names.includes("m4_native_approval_start"), "Expected probe tools are listed", { names });

    const startedAt = Date.now();
    const started = toolValue(await client.tool("m4_start_delayed", { delayMs: 250, objective: "local lifecycle" }));
    const elapsed = Date.now() - startedAt;
    check(checks, "delayed_call_returns_immediately", elapsed < 200 && started.taskID, "The tool returns a task ID without waiting for completion", { elapsed, task: started });
    const immediate = toolValue(await client.tool("m4_status", { taskID: started.taskID }));
    check(checks, "task_is_persisted", immediate.status === "pending" || immediate.status === "completed", "Task state is persisted before completion", { status: immediate.status, file: path.join(store, `${started.taskID}.json`) });
    await new Promise((resolve) => setTimeout(resolve, 400));
    const completed = toolValue(await client.tool("m4_status", { taskID: started.taskID }));
    check(checks, "delayed_task_completes", completed.status === "completed", "The delayed task completes independently", { status: completed.status });

    const elicitation = toolValue(await client.tool("m4_elicit", {
      question: "M4 local elicitation probe",
      options: ["continue", "stop"],
    }));
    check(checks, "elicitation_accepts_explicit_selection", elicitation.status === "decided" && elicitation.decision === "continue", "Explicit client selection is recorded", elicitation);

    const approval = toolValue(await client.tool("m4_approval_request", {
      method: "item/commandExecution/requestApproval",
      params: { command: "touch canary", reason: "local probe" },
    }));
    const pending = toolValue(await client.tool("m4_approval_pending", { approvalID: approval.approvalID }));
    check(checks, "approval_is_held", pending.status === "pending", "Approval starts pending and is never auto-approved", { approvalID: approval.approvalID, status: pending.status });
    const invalid = decideApproval(approval.approvalID, { decision: "approve!" });
    check(checks, "invalid_decisions_rejected", invalid.ok === false && invalid.code === "invalid_decision", "Invalid decision values are rejected without defaulting to approval", invalid);
    const stillPending = toolValue(await client.tool("m4_approval_pending", { approvalID: approval.approvalID }));
    check(checks, "invalid_decision_leaves_request_pending", stillPending.status === "pending", "An invalid decision does not release the request", { status: stillPending.status });
    // The tool ignores the model-supplied decision and uses the human elicitation result.
    const decided = toolValue(await client.tool("m4_approval_decide", { approvalID: approval.approvalID, decision: "deny" }));
    check(checks, "human_selection_authorizes_decision", decided.ok === true && decided.approval.decision === "approve" && decided.approval.scope === "turn", "The explicit elicitation selection, not the model argument, decides", decided);
    const duplicate = toolValue(await client.tool("m4_approval_decide", { approvalID: approval.approvalID, decision: "deny" }));
    check(checks, "duplicate_decisions_rejected", duplicate.ok === false && duplicate.code === "already_decided", "A duplicate or conflicting decision is rejected", duplicate);

    const fileChange = toolValue(await client.tool("m4_approval_request", {
      method: "item/fileChange/requestApproval",
      params: { changes: ["probe.txt"] },
    }));
    const fileChangeDecision = toolValue(await client.tool("m4_approval_decide", { approvalID: fileChange.approvalID }));
    check(checks, "file_change_approval_independent", fileChangeDecision.ok === true && fileChangeDecision.approval.method === "item/fileChange/requestApproval" && fileChangeDecision.approval.status === "approved", "File-change approval is exercised independently", fileChangeDecision);

    const permission = toolValue(await client.tool("m4_approval_request", {
      method: "item/permissions/requestApproval",
      params: { permissions: ["read", "write"] },
    }));
    const permissionDecision = toolValue(await client.tool("m4_approval_decide", { approvalID: permission.approvalID }));
    check(checks, "permission_subset_applied", permissionDecision.ok === true && JSON.stringify(permissionDecision.approval.permissions) === JSON.stringify(["read"]), "The human can select a requested permission subset", permissionDecision);

    const stale = toolValue(await client.tool("m4_approval_request", {
      method: "item/fileChange/requestApproval",
      params: { changes: ["probe.txt"] },
      ttlMs: 1,
    }));
    await new Promise((resolve) => setTimeout(resolve, 10));
    const expired = toolValue(await client.tool("m4_approval_decide", { approvalID: stale.approvalID }));
    check(checks, "stale_approvals_rejected", expired.ok === false && expired.code === "expired", "Expired approvals cannot be approved", expired);

    const unknown = await client.tool("m4_approval_request", { method: "unknown/request", params: {} }).then(
      () => ({ rejected: false }),
      (error) => ({ rejected: true, message: error.message }),
    );
    check(checks, "unknown_approval_methods_fail_closed", unknown.rejected === true, "Unknown approval methods are rejected", unknown);

    const background = toolValue(await client.tool("m4_start_delayed", { delayMs: 5_000, objective: "host termination probe" }));
    evidence.probes.lifecycle = { started, immediate, completed, background };
    return { client, background };
  } catch (error) {
    await client.close();
    throw error;
  }
}

function hookProbe(project) {
  const hook = path.join(here, "hooks", "protected-path.mjs");
  const protectedPath = path.join(project, "protected.txt");
  const runHook = (payload, mode = "enforce") => spawnSync(process.execPath, [hook, "--protected", protectedPath], {
    encoding: "utf8",
    input: JSON.stringify(payload),
    env: { ...process.env, M4_HOOK_MODE: mode },
    timeout: 2_000,
  });
  const allowed = runHook({ tool_name: "Shell", tool_input: { command: "echo safe > allowed.txt" } });
  const denied = runHook({ tool_name: "Write", tool_input: { file_path: protectedPath } });
  const error = runHook({ tool_name: "Write", tool_input: { file_path: protectedPath } }, "error");
  const deniedDecision = JSON.parse(denied.stdout || "{}");
  check(checks, "hook_allows_unrelated_paths", allowed.status === 0 && !allowed.stdout.includes("block"), "Unrelated writes are not blocked by the probe hook", { stdout: allowed.stdout });
  check(checks, "hook_blocks_protected_path", denied.status === 0 && deniedDecision.decision === "block", "Protected paths are denied by the hook script", { stdout: denied.stdout });
  check(checks, "hook_error_is_not_authorization", error.status !== 0, "A hook error is not interpreted as approval", { status: error.status, stderr: error.stderr });
}

async function main() {
  ensureDirs();
  const root = freshDir("self-test");
  const store = path.join(root, "tasks");
  const project = path.join(root, "project");
  fs.mkdirSync(project, { recursive: true });
  process.env.M4_TASK_STORE = store;
  const lifecycleResult = await lifecycle(store);
  const { background } = lifecycleResult;
  await lifecycleResult.client.close();
  const persisted = JSON.parse(fs.readFileSync(path.join(store, `${background.taskID}.json`), "utf8"));
  check(checks, "task_survives_host_exit", persisted.status === "pending" || persisted.status === "completed", "The task record survives MCP host termination", { status: persisted.status });

  const second = await startMcpClient({ store });
  try {
    const status = toolValue(await second.tool("m4_status", { taskID: background.taskID }));
    check(checks, "new_host_reads_shared_state", status.taskID === background.taskID && status.ownerAlive === false, "A new MCP host reads the persisted task and sees the old owner is gone", { status: status.status, ownerAlive: status.ownerAlive });
  } finally {
    await second.close();
  }

  hookProbe(project);
  evidence.status = gateStatus(checks);
  evidence.store = store;
  evidence.completedAt = new Date().toISOString();
  const subset = (ids) => checks.filter((item) => ids.includes(item.id));
  const b2 = subset(["delayed_call_returns_immediately", "task_is_persisted", "delayed_task_completes", "task_survives_host_exit", "new_host_reads_shared_state"]);
  const b4 = subset(["elicitation_accepts_explicit_selection"]);
  const b5 = subset([
    "approval_is_held",
    "invalid_decisions_rejected",
    "invalid_decision_leaves_request_pending",
    "human_selection_authorizes_decision",
    "duplicate_decisions_rejected",
    "file_change_approval_independent",
    "permission_subset_applied",
    "stale_approvals_rejected",
    "unknown_approval_methods_fail_closed",
  ]);
  const localGate = (items) => ({ status: gateStatus(items), mode: "local MCP probe; not a Desktop or mobile pass", desktopValidation: "NOT RUN", mobileValidation: "NOT RUN", checks: items });
  writeEvidence("b2-lifecycle.json", { date: new Date().toISOString(), ...localGate(b2), note: "Delayed execution proves MCP host lifetime locally. Desktop conversation lifetime remains a manual gate." });
  writeEvidence("b4-elicitation.json", { date: new Date().toISOString(), ...localGate(b4), note: "Local client selection proves protocol handling only. Desktop/mobile elicitation remains a manual gate." });
  writeEvidence("b5-approval-local.json", { date: new Date().toISOString(), ...localGate(b5), note: "Approval store logic only. Native App Server approval bridge remains a real-Codex gate." });
  const file = writeEvidence("local-self-test.json", evidence);
  console.log(JSON.stringify({ status: evidence.status, checks: checks.map(({ id, status }) => ({ id, status })), evidence: path.relative(process.cwd(), file) }, null, 2));
  process.exitCode = evidence.status === "PASS" ? 0 : 1;
}

await main();
