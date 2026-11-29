// Phase 0: installs a local plugin with a bundled stdio MCP server and proves
// Codex starts it and exposes its tools to a thread.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { freshDir, probeRoot, runCodex, startAppServer, writeMockConfig } from "./lib.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const evidenceDir = path.join(here, "evidence");
fs.mkdirSync(evidenceDir, { recursive: true });
const codex = process.env.CODEX_BIN ?? process.argv[2] ?? "codex";

const project = freshDir("plugin-project");
const codexHome = freshDir("plugin-home");
fs.mkdirSync(project, { recursive: true });
fs.writeFileSync(path.join(project, "README.md"), "phase 0 plugin probe\n");
writeMockConfig({ codexHome, project, baseUrl: "http://127.0.0.1:1/v1" });

const marketplace = path.join(probeRoot, "plugin-marketplace");
fs.rmSync(marketplace, { recursive: true, force: true });
fs.mkdirSync(path.join(marketplace, ".agents", "plugins"), { recursive: true });
fs.cpSync(path.join(here, "plugin"), path.join(marketplace, "plugin"), { recursive: true });
fs.writeFileSync(
  path.join(marketplace, ".agents", "plugins", "marketplace.json"),
  JSON.stringify(
    { name: "flowgraph-spike", plugins: [{ name: "flowgraph", source: { source: "local", path: "./plugin" } }] },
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
let installed = null;
try {
  installed = JSON.parse(addPlugin.stdout);
} catch {
  installed = null;
}

const app = startAppServer({ codex, cwd: project, codexHome });
await app.init();
const thread = await app.send("thread/start", {
  cwd: project,
  model: "mock-model",
  modelProvider: "mock",
  approvalPolicy: "never",
  sandbox: "workspace-write",
  serviceName: "flowgraph_probe",
});
const threadId = thread.result?.thread?.id;
let status = null;
for (let attempt = 0; attempt < 50; attempt += 1) {
  const response = await app.send("mcpServerStatus/list", { threadId, detail: "full" });
  status = response.result?.data?.find((entry) => entry.name === "flowgraph") ?? null;
  if (status?.runtimeStatus === "connected" || status?.toolsError) break;
  await new Promise((resolve) => setTimeout(resolve, 200));
}
await app.close();

const result = {
  date: new Date().toISOString(),
  codex,
  mode: "local plugin install; no real Codex login",
  marketplaceAdd: { code: addMarketplace.code, stdout: addMarketplace.stdout.trim(), stderr: addMarketplace.stderr.trim() },
  pluginAdd: { code: addPlugin.code, stdout: addPlugin.stdout.trim(), stderr: addPlugin.stderr.trim(), installed },
  threadId: threadId ?? null,
  mcp: status
    ? {
        name: status.name,
        pluginId: status.pluginId,
        runtimeStatus: status.runtimeStatus,
        serverInfo: status.serverInfo,
        tools: Object.keys(status.tools ?? {}),
        toolsError: status.toolsError,
      }
    : null,
};
const out = path.join(evidenceDir, "plugin-install.json");
fs.writeFileSync(out, JSON.stringify(result, null, 2));
console.log(JSON.stringify(result, null, 2));
console.log(`\nWrote ${out}`);
