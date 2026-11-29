// Minimal OpenAI Responses API mock for Phase 0. No dependencies, no real model.
// It captures request bodies so the probe can inspect the actual Codex tool/schema surface.
import http from "node:http";
import fs from "node:fs";
import { pathToFileURL } from "node:url";

const sse = (res, events) => {
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  for (const event of events) res.write(`data: ${JSON.stringify(event)}\n\n`);
  res.end();
};

const created = (id) => ({ type: "response.created", response: { id } });
const completed = (id) => ({
  type: "response.completed",
  response: {
    id,
    usage: { input_tokens: 0, input_tokens_details: null, output_tokens: 0, output_tokens_details: null, total_tokens: 0 },
  },
});
const message = (id, text) => ({
  type: "response.output_item.done",
  item: { type: "message", role: "assistant", id, content: [{ type: "output_text", text }] },
});
const functionCall = (callId, namespace, name, args) => ({
  type: "response.output_item.done",
  item: { type: "function_call", call_id: callId, ...(namespace ? { namespace } : {}), name, arguments: JSON.stringify(args) },
});

const defaultResult = JSON.stringify({
  outcome: "approved",
  summary: "probe ok",
  feedback: "",
  evidence: [],
});

export function startMock({ log = "/tmp/opencode/flowgraph-codex-mock.jsonl", delayMs = 5_000 } = {}) {
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      fs.appendFileSync(log, JSON.stringify({ path: req.url, body }) + "\n");
      let request = {};
      try {
        request = JSON.parse(body);
      } catch {
        // keep the raw request in the log; return a harmless response
      }
      const input = request.input ?? [];
      const text = JSON.stringify(input);
      const model = String(request.model ?? "");

      if (model.startsWith("role-model-")) {
        return sse(res, [created("resp-child"), message("msg-child", "CHILD_DONE"), completed("resp-child")]);
      }

      // App Server probe: outputSchema turn. SLOW lets the client interrupt mid-turn.
      if (!text.includes("spawn")) {
        const send = () => sse(res, [created("resp-app"), message("msg-app", defaultResult), completed("resp-app")]);
        if (text.includes("SLOW")) return setTimeout(send, delayMs);
        return send();
      }

      const calls = input.filter((item) => item.type === "function_call");
      const outputs = input.filter((item) => item.type === "function_call_output");
      if (calls.some((call) => call.name === "wait_agent")) {
        return sse(res, [created("resp-root-done"), message("msg-root-done", "ROOT_DONE"), completed("resp-root-done")]);
      }
      const spawnOutput = outputs.find((item) => String(item.output ?? "").includes("agent_id"));
      if (spawnOutput) {
        let agentId = "";
        try {
          const parsed = typeof spawnOutput.output === "string" ? JSON.parse(spawnOutput.output) : spawnOutput.output;
          agentId = parsed.agent_id ?? parsed.agentId ?? "";
        } catch {
          // ignore malformed probe output
        }
        if (agentId) {
          return sse(res, [
            created("resp-wait"),
            functionCall("call-wait-1", "multi_agent_v1", "wait_agent", { targets: [agentId], timeout_ms: 60000 }),
            completed("resp-wait"),
          ]);
        }
      }
      return sse(res, [
        created("resp-spawn"),
        functionCall("call-spawn-1", "multi_agent_v1", "spawn_agent", {
          message: "Call the role proof tool with the phrase from your developer instructions, then report CHILD_DONE.",
          agent_type: "flowgraph_developer",
          fork_context: false,
        }),
        completed("resp-spawn"),
      ]);
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({
        port: server.address().port,
        baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const mock = await startMock({ log: process.env.MOCK_LOG ?? "/tmp/opencode/flowgraph-codex-mock.jsonl" });
  console.log(`PORT ${mock.port}`);
}
