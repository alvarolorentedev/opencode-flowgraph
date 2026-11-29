import { spawn } from "node:child_process";
import fs from "node:fs";
import readline from "node:readline";
import path from "node:path";

export const probeRoot = process.env.PROBE_ROOT ?? "/tmp/opencode/flowgraph-codex-probe";

export function freshDir(name) {
  const dir = path.join(probeRoot, name);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function writeMockConfig({ codexHome, project, baseUrl }) {
  fs.mkdirSync(codexHome, { recursive: true });
  fs.writeFileSync(
    path.join(codexHome, "config.toml"),
    [
      'model = "mock-model"',
      'model_provider = "mock"',
      "",
      "[model_providers.mock]",
      'name = "mock"',
      `base_url = "${baseUrl}"`,
      'env_key = "PATH"',
      'wire_api = "responses"',
      "",
      `[projects."${project}"]`,
      'trust_level = "trusted"',
      "",
    ].join("\n"),
  );
}

export function providerArgs(baseUrl) {
  return [
    "-c",
    `model_providers.mock={ name = "mock", base_url = "${baseUrl}", env_key = "PATH", wire_api = "responses" }`,
    "-c",
    'model_provider="mock"',
    "-c",
    'model="mock-model"',
  ];
}

export function runCodex({ codex, args, cwd, codexHome, timeoutMs = 60_000 }) {
  return new Promise((resolve) => {
    const child = spawn(codex, args, {
      cwd,
      env: { ...process.env, CODEX_HOME: codexHome },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr });
    });
  });
}

export function runCodexExec({ codex, cwd, codexHome, baseUrl, prompt, timeoutMs = 60_000, extraArgs = [] }) {
  return new Promise((resolve) => {
    const child = spawn(
      codex,
      ["exec", "--skip-git-repo-check", ...extraArgs, ...providerArgs(baseUrl), prompt],
      { cwd, env: { ...process.env, CODEX_HOME: codexHome }, stdio: ["ignore", "pipe", "pipe"] },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
    }, timeoutMs);
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr });
    });
  });
}

export function startAppServer({ codex, cwd, codexHome }) {
  const child = spawn(codex, ["app-server"], {
    cwd,
    env: { ...process.env, CODEX_HOME: codexHome },
    stdio: ["pipe", "pipe", "inherit"],
  });
  const rl = readline.createInterface({ input: child.stdout });
  let nextId = 0;
  const pending = new Map();
  const notifications = [];
  const waiters = [];

  const flush = () => {
    for (let index = waiters.length - 1; index >= 0; index -= 1) {
      const waiter = waiters[index];
      const found = notifications.findIndex((note) => note.method === waiter.method);
      if (found >= 0) {
        const [note] = notifications.splice(found, 1);
        clearTimeout(waiter.timer);
        waiters.splice(index, 1);
        waiter.resolve(note);
      }
    }
  };

  rl.on("line", (line) => {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (message.id !== undefined && pending.has(message.id)) {
      pending.get(message.id)(message);
      pending.delete(message.id);
      return;
    }
    if (message.method) {
      notifications.push(message);
      flush();
    }
  });

  const send = (method, params = {}) => {
    const id = ++nextId;
    child.stdin.write(JSON.stringify({ method, id, params }) + "\n");
    return new Promise((resolve) => pending.set(id, resolve));
  };

  const waitFor = (method, timeoutMs = 30_000) =>
    new Promise((resolve, reject) => {
      const found = notifications.findIndex((note) => note.method === method);
      if (found >= 0) return resolve(notifications.splice(found, 1)[0]);
      const timer = setTimeout(() => {
        const index = waiters.findIndex((waiter) => waiter.timer === timer);
        if (index >= 0) waiters.splice(index, 1);
        reject(new Error(`timeout waiting for ${method}`));
      }, timeoutMs);
      waiters.push({ method, resolve, timer });
    });

  const init = async () => {
    const response = await send("initialize", {
      clientInfo: { name: "flowgraph_probe", title: "FlowGraph Probe", version: "0.0.1" },
      capabilities: { experimentalApi: true },
    });
    child.stdin.write(JSON.stringify({ method: "initialized", params: {} }) + "\n");
    return response;
  };

  const close = () =>
    new Promise((resolve) => {
      try {
        child.stdin.end();
      } catch {
        // already closed
      }
      setTimeout(() => {
        child.kill("SIGKILL");
        resolve();
      }, 500);
    });

  return { child, send, waitFor, init, close, notifications };
}
