#!/usr/bin/env node
// Disposable MCP feasibility probe. Not a production FlowGraph host.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import {
  APPROVAL_METHOD_NAMES,
  completeElicitation,
  createApproval,
  createElicitation,
  createTask,
  decideApproval,
  describeStore,
  getApproval,
  getTask,
  listApprovals,
  listTasks,
  updateTask,
} from "./task-store.mjs";

const tools = [
  {
    name: "m4_environment",
    description: "Report the probe host environment without secrets.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "m4_start_delayed",
    description: "Start a delayed local task and return immediately with a task ID and status.",
    inputSchema: {
      type: "object",
      properties: {
        delayMs: { type: "number", minimum: 0, maximum: 300_000 },
        objective: { type: "string" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "m4_status",
    description: "Read persisted probe task state.",
    inputSchema: {
      type: "object",
      properties: { taskID: { type: "string" } },
      additionalProperties: false,
    },
  },
  {
    name: "m4_task_list",
    description: "List persisted probe tasks visible to this MCP host.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "m4_elicit",
    description: "Ask the human to choose one declared outcome using MCP elicitation. Never selects automatically.",
    inputSchema: {
      type: "object",
      properties: {
        question: { type: "string" },
        options: { type: "array", items: { type: "string" }, minItems: 2, maxItems: 8 },
      },
      required: ["question", "options"],
      additionalProperties: false,
    },
  },
  {
    name: "m4_native_thread_start",
    description: "Start the B3 native-thread probe as an MCP-host-owned child process and return immediately.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "m4_native_approval_start",
    description: "Start the real App Server approval bridge as a probe child process and return immediately.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "m4_approval_request",
    description: "Create a held approval request for delayed decision probing.",
    inputSchema: {
      type: "object",
      properties: {
        method: { type: "string", enum: APPROVAL_METHOD_NAMES },
        params: { type: "object" },
        ttlMs: { type: "number", minimum: 0, maximum: 86_400_000 },
      },
      required: ["method"],
      additionalProperties: false,
    },
  },
  {
    name: "m4_approval_pending",
    description: "Read pending or decided approval probes. Never answers them.",
    inputSchema: {
      type: "object",
      properties: { approvalID: { type: "string" } },
      additionalProperties: false,
    },
  },
  {
    name: "m4_approval_decide",
    description: "Present the native approval details to the human and apply their explicit decision. Model-supplied decisions are ignored.",
    inputSchema: {
      type: "object",
      properties: {
        approvalID: { type: "string" },
        fingerprint: { type: "string" },
      },
      required: ["approvalID"],
      additionalProperties: false,
    },
  },
];

let buffer = "";
let nextServerRequest = 0;
let clientCapabilities = {};
const pendingClientRequests = new Map();
const scheduled = new Map();

function send(message) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
}

function reply(id, result, error) {
  send(error === undefined ? { id, result } : { id, error });
}

function requestClient(method, params, timeoutMs = 120_000) {
  return new Promise((resolve, reject) => {
    const id = `srv_${++nextServerRequest}`;
    const timer = setTimeout(() => {
      pendingClientRequests.delete(id);
      reject(new Error(`timeout waiting for client ${method}`));
    }, timeoutMs);
    pendingClientRequests.set(id, { resolve, reject, timer });
    send({ id, method, params });
  });
}

function text(value) {
  return { content: [{ type: "text", text: JSON.stringify(value, null, 2) }] };
}

function startDelayed(args) {
  const delayMs = Math.max(0, Math.min(300_000, Number(args.delayMs ?? 5_000)));
  const task = createTask({
    kind: "delayed",
    status: "pending",
    delayMs,
    objective: String(args.objective ?? "M4 delayed MCP lifecycle probe"),
    dueAt: Date.now() + delayMs,
  });
  const finish = () => {
    try {
      updateTask(task.taskID, {
        status: "completed",
        result: { ok: true, delayMs, completedAt: Date.now() },
        completedAt: Date.now(),
      });
    } catch {
      // The host may have terminated; the persisted task then remains honest.
    }
    scheduled.delete(task.taskID);
  };
  const timer = setTimeout(finish, delayMs);
  scheduled.set(task.taskID, timer);
  return {
    taskID: task.taskID,
    status: task.status,
    dueAt: task.dueAt,
    note: "Returned immediately. Execution is independent of this MCP tool call.",
  };
}

async function elicit(args) {
  const options = Array.isArray(args.options) ? args.options.map(String).slice(0, 8) : [];
  if (options.length < 2) throw new Error("at least two options are required");
  const task = createElicitation({ question: String(args.question ?? "Choose an outcome"), options });
  if (clientCapabilities?.elicitation === undefined) {
    completeElicitation(task.taskID, { status: "unavailable", reason: "client did not declare elicitation capability" });
    return { taskID: task.taskID, status: "unavailable", reason: "client did not declare elicitation capability" };
  }
  try {
    const response = await requestClient("elicitation/create", {
      message: task.question,
      requestedSchema: {
        type: "object",
        properties: {
          decision: { type: "string", title: "Decision", enum: options },
        },
        required: ["decision"],
        additionalProperties: false,
      },
    }, Number(process.env.M4_ELICIT_TIMEOUT_MS ?? 120_000));
    const action = response?.action;
    const decision = response?.content?.decision;
    if (action === "accept" && options.includes(decision)) {
      completeElicitation(task.taskID, { status: "decided", decision, action, decidedAt: Date.now() });
      return { taskID: task.taskID, status: "decided", decision };
    }
    if (action === "accept") {
      completeElicitation(task.taskID, { status: "invalid", decision: decision ?? null, action });
      return { taskID: task.taskID, status: "invalid", reason: "selection was not one of the declared options" };
    }
    completeElicitation(task.taskID, { status: action === "cancel" ? "cancelled" : "declined", action });
    return { taskID: task.taskID, status: action === "cancel" ? "cancelled" : "declined" };
  } catch (error) {
    completeElicitation(task.taskID, { status: "unavailable", reason: String(error.message ?? error) });
    return { taskID: task.taskID, status: "unavailable", reason: String(error.message ?? error) };
  }
}

async function callTool(name, args) {
  switch (name) {
    case "m4_environment":
      return text({
        pid: process.pid,
        node: process.version,
        platform: process.platform,
        arch: process.arch,
        cwd: process.cwd(),
        store: describeStore(),
        codexHomePresent: Boolean(process.env.CODEX_HOME && fs.existsSync(process.env.CODEX_HOME)),
        codexBin: process.env.CODEX_BIN ?? null,
        scheduling: "setTimeout in the MCP host process; no daemon or second scheduler",
      });
    case "m4_start_delayed":
      return text(startDelayed(args));
    case "m4_status": {
      const task = getTask(String(args.taskID ?? ""));
      if (!task) throw new Error("task not found");
      return text(task);
    }
    case "m4_task_list":
      return text({ tasks: listTasks() });
    case "m4_elicit":
      return text(await elicit(args));
    case "m4_native_thread_start": {
      const child = spawn(process.execPath, [path.join(path.dirname(fileURLToPath(import.meta.url)), "native-threads.mjs")], {
        env: { ...process.env },
        detached: true,
        stdio: "ignore",
      });
      child.unref();
      return text({
        status: "started",
        pid: child.pid ?? null,
        note: "The B3 probe is owned by this MCP host process. Kill the MCP host to test host-loss recovery.",
      });
    }
    case "m4_native_approval_start": {
      const approvalID = `approval_${Date.now().toString(36)}_${randomBytes(4).toString("hex")}`;
      const child = spawn(process.execPath, [path.join(path.dirname(fileURLToPath(import.meta.url)), "approvals.mjs")], {
        env: {
          ...process.env,
          ...(process.env.M4_TASK_STORE === undefined ? {} : { M4_TASK_STORE: process.env.M4_TASK_STORE }),
          M4_APPROVAL_ID: approvalID,
        },
        detached: true,
        stdio: "ignore",
      });
      child.unref();
      return text({
        status: "started",
        approvalID,
        pid: child.pid ?? null,
        note: "The originating MCP tool call returns now. Poll m4_approval_pending, then decide explicitly.",
      });
    }
    case "m4_approval_request": {
      const approval = createApproval({
        method: String(args.method),
        params: args.params && typeof args.params === "object" ? args.params : {},
        ttlMs: args.ttlMs,
      });
      return text({ approvalID: approval.approvalID, status: approval.status, method: approval.method, params: approval.params });
    }
    case "m4_approval_pending": {
      if (args.approvalID) {
        const approval = getApproval(String(args.approvalID));
        if (!approval) throw new Error("approval not found");
        return text(approval);
      }
      return text({ approvals: listApprovals() });
    }
    case "m4_approval_decide": {
      const approvalID = String(args.approvalID);
      const approval = getApproval(approvalID);
      if (!approval) return text({ ok: false, code: "not_found", message: "approval request not found" });
      if (approval.status === "expired") {
        return text({ ok: false, code: "expired", message: "approval request expired", approval });
      }
      if (approval.status !== "pending") {
        return text({ ok: false, code: "already_decided", message: `approval is ${approval.status}`, approval });
      }
      if (args.fingerprint !== undefined && args.fingerprint !== approval.fingerprint) {
        return text({ ok: false, code: "mismatched_fingerprint", message: "approval fingerprint does not match" });
      }
      if (clientCapabilities?.elicitation === undefined) {
        return text({ ok: false, code: "human_interaction_unavailable", message: "client did not declare elicitation; no decision applied" });
      }
      const requested = Array.isArray(approval.params?.permissions) ? approval.params.permissions : [];
      const properties = {
        decision: { type: "string", title: "Decision", enum: ["approve", "deny"] },
        scope: { type: "string", title: "Grant scope", enum: ["turn", "session"], default: "turn" },
        ...Object.fromEntries(requested.map((permission, index) => [
          `permission_${index}`,
          { type: "boolean", title: `Grant: ${permission}`, default: false },
        ])),
      };
      try {
        const response = await requestClient("elicitation/create", {
          message: [
            "Native FlowGraph approval request. Choose explicitly; nothing is approved automatically.",
            JSON.stringify({ approvalID, method: approval.method, params: approval.params, fingerprint: approval.fingerprint }, null, 2),
          ].join("\n\n"),
          requestedSchema: {
            type: "object",
            properties,
            required: ["decision"],
            additionalProperties: false,
          },
        }, Number(process.env.M4_APPROVAL_TIMEOUT_MS ?? 900_000));
        if (response?.action !== "accept") {
          return text({
            ok: false,
            code: response?.action === "cancel" ? "cancelled" : "declined",
            message: "no native decision was applied",
          });
        }
        const decision = response?.content?.decision;
        if (decision !== "approve" && decision !== "deny") {
          return text({ ok: false, code: "invalid_decision", message: "selection must be approve or deny" });
        }
        const permissions = decision === "approve"
          ? requested.filter((_permission, index) => response?.content?.[`permission_${index}`] === true)
          : [];
        const scope = response?.content?.scope === "session" ? "session" : "turn";
        return text(decideApproval(approvalID, { decision, scope, permissions }));
      } catch (error) {
        return text({ ok: false, code: "human_interaction_unavailable", message: String(error?.message ?? error) });
      }
    }
    default:
      throw new Error(`unknown tool: ${name}`);
  }
}

async function handle(message) {
  const { id, method, params = {} } = message;
  if (id !== undefined && method === undefined) {
    const waiter = pendingClientRequests.get(id);
    if (!waiter) return;
    pendingClientRequests.delete(id);
    clearTimeout(waiter.timer);
    if (message.error) waiter.reject(new Error(message.error.message ?? "client request failed"));
    else waiter.resolve(message.result);
    return;
  }
  if (method === "initialize") {
    clientCapabilities = params.capabilities ?? {};
    reply(id, {
      protocolVersion: params.protocolVersion ?? "2024-11-05",
      capabilities: { tools: {} },
      serverInfo: { name: "flowgraph-m4-probe", version: "0.0.1" },
    });
    return;
  }
  if (method === "notifications/initialized" || method === "initialized") return;
  if (method === "ping") {
    reply(id, {});
    return;
  }
  if (method === "tools/list") {
    reply(id, { tools });
    return;
  }
  if (method === "tools/call") {
    try {
      const result = await callTool(params.name, params.arguments ?? {});
      reply(id, result);
    } catch (error) {
      reply(id, undefined, { code: -32602, message: String(error.message ?? error) });
    }
    return;
  }
  if (id !== undefined) reply(id, undefined, { code: -32601, message: `unsupported method: ${method}` });
}

process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let newline;
  while ((newline = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, newline).trim();
    buffer = buffer.slice(newline + 1);
    if (!line) continue;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      continue;
    }
    void handle(message);
  }
});

process.on("SIGTERM", () => {
  for (const timer of scheduled.values()) clearTimeout(timer);
  process.exit(0);
});

export { path };
