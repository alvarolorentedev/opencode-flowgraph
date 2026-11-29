// Phase 0: proves whether Codex exposes and applies custom agent roles.
// Runs Codex with a local mock Responses provider; no login or model call is needed.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startMock } from "./mock-provider.mjs";
import { freshDir, probeRoot, providerArgs, runCodex, runCodexExec, writeMockConfig } from "./lib.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const codex = process.env.CODEX_BIN ?? process.argv[2] ?? "codex";
const evidenceDir = path.join(here, "evidence");
fs.mkdirSync(evidenceDir, { recursive: true });

function readRequests(log) {
  if (!fs.existsSync(log)) return [];
  return fs
    .readFileSync(log, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .map((entry) => JSON.parse(entry.body));
}

function spawnProperties(request) {
  for (const tool of request.tools ?? []) {
    const candidates = tool.tools ?? [tool];
    const spawn = candidates.find((candidate) => candidate.name === "spawn_agent");
    if (spawn) return Object.keys(spawn.parameters?.properties ?? {});
  }
  return [];
}

function childRequests(requests) {
  return requests.filter((request) => String(request.model ?? "").startsWith("role-model-"));
}

function hasMcpTool(request) {
  return JSON.stringify(request.tools ?? []).includes("mcp__flowgraph") || JSON.stringify(request.tools ?? []).includes("flowgraph_probe");
}

function roleRollout(codexHome) {
  const sessions = path.join(codexHome, "sessions");
  if (!fs.existsSync(sessions)) return null;
  const files = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".jsonl")) files.push(full);
    }
  };
  walk(sessions);
  for (const file of files.sort().reverse()) {
    const first = fs.readFileSync(file, "utf8").split("\n")[0];
    try {
      const meta = JSON.parse(first);
      const payload = meta.payload ?? {};
      const role = payload.agent_role ?? payload.source?.subagent?.thread_spawn?.agent_role;
      if (role) {
        return {
          file,
          agentRole: role,
          parentThreadId: payload.parent_thread_id ?? payload.source?.subagent?.thread_spawn?.parent_thread_id,
          nickname: payload.agent_nickname,
        };
      }
    } catch {
      // ignore malformed probe session
    }
  }
  return null;
}

async function installProbePlugin({ codexHome, project }) {
  const marketplace = path.join(probeRoot, "marketplace");
  fs.rmSync(marketplace, { recursive: true, force: true });
  fs.mkdirSync(path.join(marketplace, ".agents", "plugins"), { recursive: true });
  fs.cpSync(path.join(here, "plugin"), path.join(marketplace, "plugin"), { recursive: true });
  fs.writeFileSync(
    path.join(marketplace, ".agents", "plugins", "marketplace.json"),
    JSON.stringify(
      {
        name: "flowgraph-spike",
        plugins: [{ name: "flowgraph", source: { source: "local", path: "./plugin" } }],
      },
      null,
      2,
    ),
  );
  const server = path.join(marketplace, "plugin", "server.mjs");
  fs.writeFileSync(
    path.join(marketplace, "plugin", ".mcp.json"),
    JSON.stringify({ mcpServers: { flowgraph: { command: "node", args: [server] } } }, null, 2),
  );
  const addMarketplace = await runCodex({
    codex,
    args: ["plugin", "marketplace", "add", marketplace, "--json"],
    cwd: project,
    codexHome,
  });
  const addPlugin = await runCodex({
    codex,
    args: ["plugin", "add", "flowgraph@flowgraph-spike", "--json"],
    cwd: project,
    codexHome,
  });
  return {
    addMarketplace: { code: addMarketplace.code, stdout: addMarketplace.stdout.trim(), stderr: addMarketplace.stderr.trim() },
    addPlugin: { code: addPlugin.code, stdout: addPlugin.stdout.trim(), stderr: addPlugin.stderr.trim() },
  };
}

const result = {
  date: new Date().toISOString(),
  codex,
  mode: "mock Responses provider; no real Codex login",
  noRoles: null,
  roles: null,
};

// Scenario A: no custom agent roles. The spawn_agent schema should not expose agent_type.
{
  const project = freshDir("no-roles-project");
  const codexHome = freshDir("no-roles-home");
  const log = path.join(probeRoot, "no-roles-requests.jsonl");
  fs.rmSync(log, { force: true });
  fs.mkdirSync(project, { recursive: true });
  fs.writeFileSync(path.join(project, "README.md"), "phase 0 probe\n");
  const mock = await startMock({ log });
  writeMockConfig({ codexHome, project, baseUrl: mock.baseUrl });
  const run = await runCodexExec({
    codex,
    cwd: project,
    codexHome,
    baseUrl: mock.baseUrl,
    prompt: "say hi",
    extraArgs: ["--model", "mock-model"],
  });
  const requests = readRequests(log);
  const first = requests[0] ?? {};
  result.noRoles = {
    exitCode: run.code,
    requestCount: requests.length,
    spawnProperties: spawnProperties(first),
    agentTypePresent: spawnProperties(first).includes("agent_type"),
    stderrTail: run.stderr.trim().split("\n").slice(-3),
  };
  await mock.close();
}

// Scenario B: two custom roles + probe plugin. The child must use the role model/instructions
// and must see the plugin MCP tools.
{
  const project = freshDir("roles-project");
  const codexHome = freshDir("roles-home");
  const log = path.join(probeRoot, "roles-requests.jsonl");
  fs.rmSync(log, { force: true });
  fs.mkdirSync(project, { recursive: true });
  fs.writeFileSync(path.join(project, "README.md"), "phase 0 probe\n");
  fs.mkdirSync(path.join(project, ".codex", "agents"), { recursive: true });
  fs.writeFileSync(
    path.join(project, ".codex", "agents", "flowgraph_developer.toml"),
    [
      'name = "flowgraph_developer"',
      'description = "FlowGraph Developer: implements the assigned node and returns a structured outcome."',
      'developer_instructions = "ROLE_PROOF_DEVELOPER_7f3a. You are the FlowGraph Developer. Implement only the assigned task."',
      'model = "role-model-developer"',
      "",
    ].join("\n"),
  );
  fs.writeFileSync(
    path.join(project, ".codex", "agents", "flowgraph_reviewer.toml"),
    [
      'name = "flowgraph_reviewer"',
      'description = "FlowGraph Reviewer: reviews read-only and returns a structured outcome."',
      'developer_instructions = "ROLE_PROOF_REVIEWER_9c1b. You are the FlowGraph Reviewer. Do not edit files."',
      'model = "role-model-reviewer"',
      "",
    ].join("\n"),
  );
  const mock = await startMock({ log });
  writeMockConfig({ codexHome, project, baseUrl: mock.baseUrl });
  const install = await installProbePlugin({ codexHome, project });
  const run = await runCodexExec({
    codex,
    cwd: project,
    codexHome,
    baseUrl: mock.baseUrl,
    prompt: "spawn a developer and wait",
    extraArgs: ["--model", "mock-model"],
    timeoutMs: 90_000,
  });
  const requests = readRequests(log);
  const root = requests.find((request) => spawnProperties(request).length > 0) ?? requests[0] ?? {};
  const children = childRequests(requests);
  const child = children[0] ?? {};
  result.roles = {
    exitCode: run.code,
    requestCount: requests.length,
    install,
    rootSpawnProperties: spawnProperties(root),
    agentTypePresent: spawnProperties(root).includes("agent_type"),
    childModel: child.model ?? null,
    childHasDeveloperProof: JSON.stringify(child).includes("ROLE_PROOF_DEVELOPER_7f3a"),
    childHasMcpTool: hasMcpTool(child),
    childRollout: roleRollout(codexHome),
    stderrTail: run.stderr.trim().split("\n").slice(-3),
  };
  await mock.close();
}

const out = path.join(evidenceDir, "role-selection.json");
fs.writeFileSync(out, JSON.stringify(result, null, 2));
fs.writeFileSync(
  path.join(evidenceDir, "spawn-schema.json"),
  JSON.stringify(
    {
      withoutCustomRoles: {
        spawnProperties: result.noRoles?.spawnProperties ?? [],
        agentTypePresent: result.noRoles?.agentTypePresent ?? null,
      },
      withCustomRoles: {
        spawnProperties: result.roles?.rootSpawnProperties ?? [],
        agentTypePresent: result.roles?.agentTypePresent ?? null,
      },
    },
    null,
    2,
  ),
);
console.log(JSON.stringify(result, null, 2));
console.log(`\nWrote ${out}`);
