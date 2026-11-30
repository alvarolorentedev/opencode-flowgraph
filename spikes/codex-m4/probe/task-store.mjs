import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const APPROVAL_METHODS = new Set([
  "item/commandExecution/requestApproval",
  "item/fileChange/requestApproval",
  "item/permissions/requestApproval",
]);

export const APPROVAL_METHOD_NAMES = [...APPROVAL_METHODS];

function storeDir() {
  return process.env.M4_TASK_STORE ?? path.join(os.tmpdir(), "opencode", "flowgraph-codex-m4", "tasks");
}

function ensure() {
  fs.mkdirSync(storeDir(), { recursive: true });
  fs.mkdirSync(path.join(storeDir(), "approvals"), { recursive: true });
}

function id(prefix) {
  return `${prefix}_${Date.now().toString(36)}_${randomBytes(4).toString("hex")}`;
}

function fileFor(kind, recordID) {
  return path.join(storeDir(), kind === "approval" ? "approvals" : "", `${recordID}.json`);
}

function withLock(fn) {
  ensure();
  const lock = path.join(storeDir(), ".lock");
  const deadline = Date.now() + 2_000;
  while (true) {
    try {
      fs.mkdirSync(lock);
      break;
    } catch (error) {
      if (Date.now() >= deadline) throw new Error(`task store lock timeout: ${error.message}`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
  try {
    return fn();
  } finally {
    fs.rmSync(lock, { recursive: true, force: true });
  }
}

function readRecord(kind, recordID) {
  if (!/^[a-z]+_[A-Za-z0-9_]+$/u.test(recordID)) return undefined;
  const file = fileFor(kind, recordID);
  if (!fs.existsSync(file)) return undefined;
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
}

function writeRecord(kind, record) {
  const file = fileFor(kind, record.taskID ?? record.approvalID);
  const temp = `${file}.${process.pid}.${randomBytes(3).toString("hex")}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(record, null, 2)}\n`);
  fs.renameSync(temp, file);
  return record;
}

function ownerAlive(record) {
  if (!record?.owner?.pid) return false;
  try {
    process.kill(record.owner.pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function describeStore() {
  return { directory: storeDir(), approvals: path.join(storeDir(), "approvals") };
}

export function listTasks() {
  ensure();
  return fs.readdirSync(storeDir())
    .filter((name) => name.endsWith(".json"))
    .map((name) => readRecord("task", name.slice(0, -5)))
    .filter(Boolean)
    .map((task) => ({ ...task, ownerAlive: ownerAlive(task) }))
    .sort((a, b) => b.createdAt - a.createdAt);
}

export function getTask(taskID) {
  const task = readRecord("task", taskID);
  return task ? { ...task, ownerAlive: ownerAlive(task) } : undefined;
}

export function createTask(input) {
  return withLock(() => {
    const now = Date.now();
    const task = {
      taskID: input.taskID ?? id("task"),
      kind: input.kind ?? "delayed",
      status: input.status ?? "pending",
      createdAt: now,
      updatedAt: now,
      expiresAt: input.expiresAt ?? now + (input.ttlMs ?? 3_600_000),
      owner: {
        instanceID: process.env.M4_HOST_INSTANCE_ID ?? `m4_${process.pid}`,
        pid: process.pid,
        hostname: os.hostname(),
      },
      ...input,
    };
    return writeRecord("task", task);
  });
}

export function updateTask(taskID, patch) {
  return withLock(() => {
    const current = readRecord("task", taskID);
    if (!current) throw new Error(`task not found: ${taskID}`);
    return writeRecord("task", {
      ...current,
      ...patch,
      taskID,
      updatedAt: Date.now(),
    });
  });
}

export function createApproval(input) {
  return withLock(() => {
    const now = Date.now();
    if (!APPROVAL_METHODS.has(input.method)) throw new Error(`unsupported approval method: ${input.method}`);
    const approval = {
      approvalID: input.approvalID ?? id("approval"),
      kind: "approval",
      status: "pending",
      createdAt: now,
      updatedAt: now,
      expiresAt: input.expiresAt ?? now + (input.ttlMs ?? 900_000),
      method: input.method,
      params: input.params ?? {},
      fingerprint: createHash("sha256").update(JSON.stringify([input.method, input.params ?? {}])).digest("hex"),
      owner: {
        instanceID: process.env.M4_HOST_INSTANCE_ID ?? `m4_${process.pid}`,
        pid: process.pid,
        hostname: os.hostname(),
      },
      decision: null,
      scope: null,
      permissions: null,
    };
    return writeRecord("approval", approval);
  });
}

export function getApproval(approvalID) {
  const approval = readRecord("approval", approvalID);
  if (!approval) return undefined;
  if (approval.status === "pending" && Date.now() >= approval.expiresAt) {
    return { ...approval, status: "expired" };
  }
  return { ...approval, ownerAlive: ownerAlive(approval) };
}

export function listApprovals({ status } = {}) {
  ensure();
  const dir = path.join(storeDir(), "approvals");
  return fs.readdirSync(dir)
    .filter((name) => name.endsWith(".json"))
    .map((name) => getApproval(name.slice(0, -5)))
    .filter(Boolean)
    .filter((approval) => status === undefined || approval.status === status)
    .sort((a, b) => b.createdAt - a.createdAt);
}

export function decideApproval(approvalID, input) {
  return withLock(() => {
    const current = readRecord("approval", approvalID);
    if (!current) return { ok: false, code: "not_found", message: "approval request not found" };
    if (current.status !== "pending") {
      return { ok: false, code: "already_decided", message: `approval is ${current.status}`, approval: getApproval(approvalID) };
    }
    if (Date.now() >= current.expiresAt) {
      const expired = writeRecord("approval", { ...current, status: "expired", updatedAt: Date.now() });
      return { ok: false, code: "expired", message: "approval request expired", approval: expired };
    }
    if (input.fingerprint !== undefined && input.fingerprint !== current.fingerprint) {
      return { ok: false, code: "mismatched_fingerprint", message: "approval fingerprint does not match" };
    }
    if (input.decision !== "approve" && input.decision !== "deny") {
      return { ok: false, code: "invalid_decision", message: "decision must be approve or deny" };
    }
    const requested = Array.isArray(current.params?.permissions) ? current.params.permissions : [];
    const selected = Array.isArray(input.permissions) ? [...new Set(input.permissions)] : requested;
    if (input.permissions !== undefined && selected.some((permission) => !requested.includes(permission))) {
      return { ok: false, code: "invalid_permissions", message: "selected permissions are not a subset of the request" };
    }
    const scope = input.scope ?? "turn";
    if (scope !== "turn" && scope !== "session") {
      return { ok: false, code: "invalid_scope", message: "scope must be turn or session" };
    }
    const decided = writeRecord("approval", {
      ...current,
      status: input.decision === "approve" ? "approved" : "denied",
      decision: input.decision,
      scope,
      permissions: input.decision === "approve" ? selected : [],
      decidedAt: Date.now(),
      updatedAt: Date.now(),
    });
    return { ok: true, approval: decided };
  });
}

export function createElicitation(input) {
  return withLock(() => {
    const now = Date.now();
    const record = {
      taskID: input.taskID ?? id("elicit"),
      kind: "elicitation",
      status: "pending",
      createdAt: now,
      updatedAt: now,
      expiresAt: now + (input.ttlMs ?? 300_000),
      question: input.question,
      options: input.options,
      decision: null,
      owner: {
        instanceID: process.env.M4_HOST_INSTANCE_ID ?? `m4_${process.pid}`,
        pid: process.pid,
        hostname: os.hostname(),
      },
    };
    return writeRecord("task", record);
  });
}

export function completeElicitation(taskID, patch) {
  return updateTask(taskID, { ...patch, updatedAt: Date.now() });
}

export function approvalResponse(approval, decision) {
  if (approval.method === "item/permissions/requestApproval") {
    if (decision === "approve") {
      const permissions = approval.params?.permissions ?? approval.params?.requestedPermissions ?? approval.permissions ?? [];
      return { result: { permissions } };
    }
    return { error: { code: -32601, message: "permission grant declined by user" } };
  }
  return { result: { decision: decision === "approve" ? "accept" : "decline" } };
}
