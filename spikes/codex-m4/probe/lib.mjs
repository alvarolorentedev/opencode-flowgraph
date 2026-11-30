import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

export const here = path.dirname(fileURLToPath(import.meta.url));
export const spikeRoot = path.resolve(here, "..");
export const repoRoot = path.resolve(spikeRoot, "..", "..");
export const evidenceDir = path.join(spikeRoot, "evidence");
export const probeRoot = process.env.M4_PROBE_ROOT ?? path.join(os.tmpdir(), "opencode", "flowgraph-codex-m4");
export const runtimeDir = path.join(probeRoot, "runtime");
export const taskStoreDir = process.env.M4_TASK_STORE ?? path.join(probeRoot, "tasks");
export const codexBin = process.env.CODEX_BIN ?? "codex";

export function ensureDirs() {
  for (const dir of [evidenceDir, probeRoot, runtimeDir, taskStoreDir]) fs.mkdirSync(dir, { recursive: true });
}

export function freshDir(name) {
  const dir = path.join(probeRoot, name);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function hash(value) {
  return createHash("sha256").update(typeof value === "string" ? value : JSON.stringify(value ?? null)).digest("hex");
}

export function redact(text) {
  let value = String(text ?? "");
  for (const [raw, replacement] of [
    [repoRoot, "<repo>"],
    [probeRoot, "<probe>"],
    [process.env.CODEX_HOME ?? "", "<codex-home>"],
    [os.homedir(), "<home>"],
  ]) {
    if (raw) value = value.split(raw).join(replacement);
  }
  return value
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, "Bearer <redacted>")
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, "<redacted>")
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, "<redacted-jwt>")
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, "<email>")
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "<uuid>");
}

export function writeEvidence(name, value) {
  ensureDirs();
  const file = path.join(evidenceDir, name);
  fs.writeFileSync(file, `${JSON.stringify(JSON.parse(redact(JSON.stringify(value, null, 2))), null, 2)}\n`);
  return file;
}

export function readEvidence(name) {
  const file = path.join(evidenceDir, name);
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : undefined;
}

export function check(checks, id, passed, detail, data) {
  checks.push({ id, status: passed ? "PASS" : "FAIL", detail, ...(data === undefined ? {} : { data }) });
  return passed;
}

export function gateStatus(checks) {
  if (checks.length === 0) return "NOT RUN";
  return checks.every((item) => item.status === "PASS") ? "PASS" : "FAIL";
}

export function run(command, args, { cwd = repoRoot, env = {}, timeout = 30_000 } = {}) {
  const result = spawnSync(command, args, {
    cwd,
    env: { ...process.env, ...env },
    encoding: "utf8",
    timeout,
  });
  return {
    available: result.error === undefined,
    error: result.error ? String(result.error.message ?? result.error) : undefined,
    code: result.status,
    signal: result.signal,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

export function codexVersion() {
  const version = run(codexBin, ["--version"], { timeout: 15_000 });
  const login = run(codexBin, ["login", "status"], { timeout: 15_000 });
  return {
    bin: codexBin,
    available: version.available && version.code === 0,
    version: (version.stdout || version.stderr).trim(),
    versionError: version.error,
    login: {
      checked: login.available,
      code: login.code,
      output: redact((login.stdout || login.stderr).trim()),
    },
  };
}

export function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

export function waitFor(label, predicate, timeoutMs = 60_000, intervalMs = 50) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = async () => {
      try {
        const value = await predicate();
        if (value) return resolve(value);
      } catch (error) {
        if (Date.now() - started >= timeoutMs) return reject(error);
      }
      if (Date.now() - started >= timeoutMs) return reject(new Error(`timeout waiting for ${label}`));
      setTimeout(tick, intervalMs);
    };
    void tick();
  });
}

/**
 * Minimal newline-delimited JSON-RPC client used by the local MCP lifecycle
 * probes. `onRequest` answers server-initiated requests such as elicitation.
 */
export function startJsonRpcClient({ command, args, cwd, env, onRequest }) {
  const child = spawn(command, args, {
    cwd,
    env: { ...process.env, ...env },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const pending = new Map();
  const serverRequests = [];
  let nextId = 0;
  let stderr = "";
  child.stderr.on("data", (chunk) => (stderr += chunk));
  child.stdin.on("error", () => undefined);
  const rl = readline.createInterface({ input: child.stdout });

  const reply = (id, result, error) => {
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, ...(error === undefined ? { result } : { error }) })}\n`);
  };

  rl.on("line", (line) => {
    const message = parseJson(line);
    if (!message) return;
    if (message.id !== undefined && message.method === undefined) {
      const waiter = pending.get(message.id);
      if (!waiter) return;
      pending.delete(message.id);
      clearTimeout(waiter.timer);
      if (message.error) waiter.reject(new Error(`${message.error.code}: ${message.error.message}`));
      else waiter.resolve(message.result);
      return;
    }
    if (message.id !== undefined && message.method) {
      serverRequests.push(message);
      if (onRequest) {
        try {
          onRequest(message, reply);
        } catch (error) {
          reply(message.id, undefined, { code: -32603, message: String(error) });
        }
      } else {
        reply(message.id, undefined, { code: -32601, message: "unsupported server request" });
      }
      return;
    }
  });

  const request = (method, params = {}, timeoutMs = 30_000) => new Promise((resolve, reject) => {
    const id = ++nextId;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`timeout waiting for ${method}`));
    }, timeoutMs);
    pending.set(id, { resolve, reject, timer });
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  });

  const notify = (method, params = {}) => {
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
  };

  const close = () => new Promise((resolve) => {
    for (const [id, waiter] of pending) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error("json-rpc process closed"));
      pending.delete(id);
    }
    try {
      child.stdin.end();
    } catch {
      // already closed
    }
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      resolve();
    }, 500);
    child.once("close", () => {
      clearTimeout(timer);
      resolve();
    });
  });

  return { child, request, notify, reply, close, serverRequests, stderr: () => stderr };
}

export async function startMcpClient({ store = taskStoreDir, onRequest, env = {} } = {}) {
  const client = startJsonRpcClient({
    command: process.execPath,
    args: [path.join(here, "mcp-server.mjs")],
    cwd: repoRoot,
    env: { M4_TASK_STORE: store, ...env },
    onRequest,
  });
  const init = await client.request("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: { elicitation: {} },
    clientInfo: { name: "flowgraph-m4-local-client", version: "0.0.1" },
  });
  client.notify("notifications/initialized", {});
  const tool = async (name, args = {}) => {
    const result = await client.request("tools/call", { name, arguments: args });
    const text = result?.content?.find((item) => item.type === "text")?.text;
    return { raw: result, value: parseJson(text), text };
  };
  return { ...client, init, tool };
}
