import { EXTENSION_ID, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server"
import type { RunGraphOutput } from "../../contract.js"
import type { RunSummary } from "../../state/types.js"
import { isTerminalStatus } from "../../execution/lifecycle.js"
import { renderRunGraphDiagram, type DiagramLine } from "../../ui/graph.js"
import { PLUGIN_VERSION } from "../../version.js"

export const GRAPH_TOOL_NAME = "flowgraph_graph"
export const GRAPH_RESOURCE_URI = "ui://flowgraph/graph.html"
export const GRAPH_RESOURCE_MIME = RESOURCE_MIME_TYPE
export const APP_CONTEXT_META = "flowgraph/appContext"
export const APP_RESPOND_TOOL_NAME = "flowgraph_app_respond"
export const APP_PERMISSION_TOOL_NAME = "flowgraph_app_permission"

type Message = Record<string, any>

export type GraphSnapshotNode = {
  nodeID: string
  label: string
  agent?: string
  human?: true
  workflow?: string
  join?: string
  state: RunGraphOutput["nodes"][number]["state"]
  routedBack: boolean
  sessionIDs: string[]
  stepCount: number
}

export type GraphDiagram =
  | { lines: DiagramLine[]; width: number; height: number }
  | { reason: string }

export type GraphSnapshotBlocker = NonNullable<RunGraphOutput["blockers"]>[number] & {
  gateID?: string
}

export type GraphAppActions = {
  pause: boolean
  resume: boolean
  cancel: boolean
  respond: boolean
  permission: boolean
}

export type GraphSnapshotOptions = {
  blockers?: readonly { type?: string; nodeID?: string; review?: { gateID?: string } }[]
  appActions?: Partial<GraphAppActions>
}

export type GraphSnapshot = {
  runID: string
  workflowID: string
  revision: number
  status: RunGraphOutput["status"]
  runSessionID: string | null
  activeNode: string | null
  blockers: GraphSnapshotBlocker[]
  pendingPermissions: RunGraphOutput["pendingPermissions"]
  failure: RunGraphOutput["failure"]
  controls: RunGraphOutput["controls"]
  readOnly: boolean
  harness?: RunGraphOutput["harness"]
  appActions: GraphAppActions
  nodes: GraphSnapshotNode[]
  edges: RunGraphOutput["edges"]
  mermaid: string
  diagram: GraphDiagram
  diagramText: string
  terminal: boolean
}

export type HostSurfaces = {
  inline: boolean
  thread: boolean
}

function record(value: unknown): Message | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Message : undefined
}

function hasExtension(capabilities: unknown, name: string): boolean {
  const caps = record(capabilities)
  if (!caps) return false
  for (const key of ["extensions", "experimental"]) {
    const table = record(caps[key])
    if (table && table[name] !== undefined && table[name] !== false) return true
  }
  return false
}

export function hostSurfaces(capabilities: unknown): HostSurfaces {
  return {
    inline: hasExtension(capabilities, EXTENSION_ID),
    thread: hasExtension(capabilities, "openai/ui"),
  }
}

export function graphToolMeta(surfaces: HostSurfaces): Message | undefined {
  const meta: Message = {}
  if (surfaces.inline) {
    meta.ui = { resourceUri: GRAPH_RESOURCE_URI }
    meta["openai/outputTemplate"] = GRAPH_RESOURCE_URI
  }
  if (surfaces.thread) meta["openai/ui"] = { entrypoints: [{ type: "thread" }] }
  return Object.keys(meta).length > 0 ? meta : undefined
}

export function graphResultMeta(surfaces: HostSurfaces, appContext?: string): Message | undefined {
  if (!surfaces.inline) return undefined
  return {
    ui: { resourceUri: GRAPH_RESOURCE_URI },
    "openai/outputTemplate": GRAPH_RESOURCE_URI,
    ...(appContext === undefined ? {} : { [APP_CONTEXT_META]: appContext }),
  }
}

function snapshotBlockerGateID(
  blocker: NonNullable<RunGraphOutput["blockers"]>[number],
  index: number,
  detail: GraphSnapshotOptions["blockers"],
): string | undefined {
  if (!detail || detail.length === 0) return undefined
  const candidate = detail[index]
  const matched = candidate && candidate.type === blocker.type && candidate.nodeID === blocker.nodeID
    ? candidate
    : detail.find((item) => item.type === blocker.type && item.nodeID === blocker.nodeID)
  return matched?.review?.gateID
}

export function graphSnapshot(graph: RunGraphOutput, options: GraphSnapshotOptions = {}): GraphSnapshot {
  const rendered = renderRunGraphDiagram(graph, { width: 100, maxLines: 80 })
  const diagram: GraphDiagram = "lines" in rendered
    ? { lines: rendered.lines, width: rendered.width, height: rendered.height }
    : { reason: rendered.reason }
  const diagramText = "lines" in rendered
    ? rendered.lines.map((line) => line.map((span) => span.text).join("")).join("\n")
    : `Graph unavailable: ${rendered.reason}`
  const actions = options.appActions ?? {}
  const appActions: GraphAppActions = {
    pause: actions.pause === true,
    resume: actions.resume === true,
    cancel: actions.cancel === true,
    respond: actions.respond === true,
    permission: actions.permission === true,
  }
  return {
    runID: graph.runID,
    workflowID: graph.workflowID,
    revision: graph.revision,
    status: graph.status,
    runSessionID: graph.runSessionID,
    activeNode: graph.activeNode,
    blockers: (graph.blockers ?? []).map((blocker, index): GraphSnapshotBlocker => {
      const gateID = snapshotBlockerGateID(blocker, index, options.blockers)
      return { ...blocker, ...(gateID === undefined ? {} : { gateID }) }
    }),
    pendingPermissions: graph.pendingPermissions,
    failure: graph.failure,
    controls: graph.controls,
    readOnly: graph.readOnly === true,
    ...(graph.harness === undefined ? {} : { harness: graph.harness }),
    appActions,
    nodes: graph.nodes.map((node) => ({
      nodeID: node.nodeID,
      label: node.label,
      ...(node.agent === undefined ? {} : { agent: node.agent }),
      ...(node.human === undefined ? {} : { human: node.human }),
      ...(node.workflow === undefined ? {} : { workflow: node.workflow }),
      ...(node.join === undefined ? {} : { join: node.join }),
      state: node.state,
      routedBack: node.routedBack === true,
      sessionIDs: node.sessionIDs,
      stepCount: node.stepCount,
    })),
    edges: graph.edges,
    mermaid: graph.mermaid,
    diagram,
    diagramText,
    terminal: graph.status === "completed" || graph.status === "failed" || graph.status === "cancelled",
  }
}

export async function latestRunID(api: { listRuns(): Promise<RunSummary[]> }): Promise<string | undefined> {
  const runs = await api.listRuns()
  const active = runs.filter((run) => !isTerminalStatus(run.status))
  const pool = active.length > 0 ? active : runs
  return [...pool].sort((a, b) => b.updatedAt - a.updatedAt)[0]?.runID
}

// shortcut: the view keeps the small standard-protocol bridge instead of inlining
// ext-apps' ~337 KB ESM App bundle, which would bloat the self-contained packaged
// HTML and codex-mcp bundle and need its exports rewritten for a classic script.
const GRAPH_VIEW_TEMPLATE = String.raw`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="color-scheme" content="light dark">
<title>FlowGraph</title>
<style>
  :root {
    color-scheme: light dark;
    font-family: system-ui, -apple-system, "Segoe UI", sans-serif;
    --muted: #5b6472;
    --border: rgba(127, 127, 127, 0.28);
    --panel: rgba(127, 127, 127, 0.06);
    --active: #9a6700;
    --completed: #1f7a4d;
    --failed: #b42318;
    --paused: #6941c6;
    --node-bg: #edf2f7;
    --node-border: #a0aec0;
    --node-text: #1a202c;
    --panel-solid: #ffffff;
    --active-bg: #f4c95d;
    --active-text: #1a202c;
    --completed-bg: #2f855a;
    --completed-text: #f7fafc;
    --failed-bg: #9b2c2c;
    --failed-text: #fff5f5;
    --paused-bg: #553c9a;
    --paused-text: #faf5ff;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --muted: #a7b0bd;
      --border: rgba(200, 200, 200, 0.24);
      --panel: rgba(200, 200, 200, 0.07);
      --active: #f5d565;
      --completed: #6ee7a8;
      --failed: #fda29b;
      --paused: #c4b5fd;
      --node-bg: #2d3748;
      --node-border: #718096;
      --node-text: #f7fafc;
      --panel-solid: #1a202c;
    }
  }
  html, body { margin: 0; min-height: 100%; }
  body { padding: 12px; background: transparent; color: CanvasText; font-size: 12px; }
  header { display: flex; flex-direction: column; gap: 8px; margin-bottom: 10px; }
  .title-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
  .title { font-size: 13px; font-weight: 650; }
  .chip { border: 1px solid var(--border); border-radius: 999px; padding: 2px 8px; color: var(--muted); font-size: 11px; }
  .chip.running, .chip.pausing { color: var(--active); border-color: currentColor; }
  .chip.completed { color: var(--completed); border-color: currentColor; }
  .chip.failed, .chip.cancelled { color: var(--failed); border-color: currentColor; }
  .chip.paused, .chip.blocked { color: var(--paused); border-color: currentColor; }
  .subtitle { color: var(--muted); overflow-wrap: anywhere; }
  .actions { display: flex; align-items: center; justify-content: flex-end; gap: 4px; }
  .zoom-level { color: var(--muted); font-size: 11px; min-width: 34px; text-align: center; }
  button { border: 1px solid var(--border); background: transparent; color: inherit; border-radius: 6px; padding: 4px 10px; font: inherit; cursor: pointer; }
  button:disabled { opacity: 0.5; cursor: default; }
  .graph { padding: 8px; border: 1px solid var(--border); border-radius: 8px; background: var(--panel); overflow: auto; min-height: 80px; }
  .graph svg { display: block; margin: 0 auto; max-width: 100%; height: auto; font-family: inherit; }
  .node rect { fill: var(--node-bg); stroke: var(--node-border); stroke-width: 1.2; }
  .node.state-active rect { fill: var(--active-bg); stroke: var(--active); stroke-width: 2; }
  .node.state-completed rect { fill: var(--completed-bg); stroke: var(--completed); }
  .node.state-failed rect { fill: var(--failed-bg); stroke: var(--failed); }
  .node.state-paused rect { fill: var(--paused-bg); stroke: var(--paused); }
  .node.terminal rect { stroke-dasharray: 4 3; }
  .node-label { fill: var(--node-text); font-size: 12px; font-weight: 600; }
  .node-sub { fill: var(--muted); font-size: 10px; }
  .node.state-active .node-label { fill: var(--active-text); }
  .node.state-active .node-sub { fill: var(--active-text); opacity: 0.75; }
  .node.state-completed .node-label, .node.state-failed .node-label, .node.state-paused .node-label { fill: var(--completed-text); }
  .node.state-completed .node-sub, .node.state-failed .node-sub, .node.state-paused .node-sub { fill: var(--completed-text); opacity: 0.75; }
  .edge { fill: none; stroke: var(--muted); stroke-width: 1.4; }
  .edge-label { fill: var(--muted); font-size: 10.5px; paint-order: stroke; stroke: var(--panel-solid); stroke-width: 4px; stroke-linejoin: round; }
  .arrow { fill: var(--muted); }
  .text-view { margin-top: 8px; color: var(--muted); }
  .text-view summary { cursor: pointer; font-size: 11px; }
  pre { margin: 6px 0 0; padding: 10px; border: 1px solid var(--border); border-radius: 8px; background: var(--panel); font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 11px; line-height: 1.35; white-space: pre; overflow: auto; }
  .blockers { display: flex; flex-direction: column; gap: 8px; margin-top: 10px; }
  .blocker { border-left: 3px solid var(--paused); background: var(--panel); border-radius: 4px; padding: 6px 8px; }
  .blocker.failure { border-left-color: var(--failed); }
  .blocker strong { display: block; margin-bottom: 2px; }
  .blocker p { margin: 0; color: var(--muted); overflow-wrap: anywhere; }
  .empty { color: var(--muted); padding: 12px; border: 1px dashed var(--border); border-radius: 8px; }
  .notice { margin-top: 8px; padding: 6px 8px; border-left: 3px solid var(--paused); background: var(--panel); border-radius: 4px; color: var(--muted); overflow-wrap: anywhere; }
  .notice.failure { border-left-color: var(--failed); }
  .controls { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 8px; }
  .actions-row { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 6px; }
  .blocker .hint { margin-top: 4px; color: var(--muted); }
  [hidden] { display: none !important; }
</style>
</head>
<body>
<header>
  <div class="title-row">
    <span class="title">FlowGraph</span>
    <span id="status" class="chip">loading</span>
  </div>
  <div id="subtitle" class="subtitle">Waiting for workflow data…</div>
  <div id="run-line" class="subtitle"></div>
  <div id="ownership" class="notice" hidden></div>
  <div id="fallback" class="notice" hidden></div>
  <div id="controls" class="controls" hidden></div>
  <div id="action-error" class="notice failure" hidden></div>
  <div class="actions">
    <button id="zoom-out" type="button" aria-label="Zoom out">&minus;</button>
    <span id="zoom-level" class="zoom-level">100%</span>
    <button id="zoom-in" type="button" aria-label="Zoom in">+</button>
    <button id="zoom-reset" type="button">1:1</button>
    <button id="refresh" type="button">Refresh</button>
  </div>
</header>
<main>
  <div id="empty" class="empty" hidden></div>
  <div id="graph" class="graph" aria-live="polite">Loading FlowGraph…</div>
  <details id="text-view" class="text-view" hidden>
    <summary>Text diagram</summary>
    <pre id="diagram"></pre>
  </details>
  <details id="identifiers" class="text-view" hidden>
    <summary>Identifiers</summary>
    <pre id="identifiers-text"></pre>
  </details>
  <div id="blockers" class="blockers"></div>
</main>
<script>
(function () {
  "use strict";
  var runID = null;
  var pinnedRunID = null;
  var terminal = false;
  var currentStatus = "";
  var disposed = false;
  var refreshing = false;
  var actionBusy = false;
  var timer = null;
  var pending = new Map();
  var nextRequestID = 0;
  var bridgeReady = null;
  var zoom = 1;
  var graphWidth = 0;
  var currentRevision = null;
  var lastRenderedRunID = null;
  var currentPayload = null;
  var consecutiveErrors = 0;
  var requestSequence = 0;
  var appToken = null;
  var hostCapabilities = {};
  var serverTools = false;
  var APP_CONTEXT_META = "flowgraph/appContext";
  var MAX_ERROR_RETRIES = 3;
  var SVG_NS = "http://www.w3.org/2000/svg";

  function post(message) {
    if (window.parent === window) return;
    window.parent.postMessage(message, "*");
  }
  function notify(method, params) {
    post({ jsonrpc: "2.0", method: method, params: params || {} });
  }
  function rpc(method, params) {
    return new Promise(function (resolve, reject) {
      if (disposed) {
        reject(new Error("FlowGraph panel was disposed."));
        return;
      }
      var id = ++nextRequestID;
      pending.set(id, { resolve: resolve, reject: reject });
      post({ jsonrpc: "2.0", id: id, method: method, params: params || {} });
    });
  }
  function element(id) { return document.getElementById(id); }
  function string(value) { return typeof value === "string" ? value : ""; }
  function hasOwn(value, key) { return Object.prototype.hasOwnProperty.call(value, key); }
  function dispose() {
    if (disposed) return;
    disposed = true;
    if (timer !== null) { clearTimeout(timer); timer = null; }
    pending.forEach(function (waiter) { waiter.reject(new Error("FlowGraph panel was disposed.")); });
    pending.clear();
  }
  function contentText(result) {
    if (!result || !Array.isArray(result.content)) return "";
    for (var index = 0; index < result.content.length; index++) {
      var item = result.content[index];
      if (item && item.type === "text" && typeof item.text === "string") return item.text;
    }
    return "";
  }
  function structured(result) {
    if (!result || typeof result !== "object") return null;
    if (result.structuredContent && typeof result.structuredContent === "object") return result.structuredContent;
    try {
      var value = JSON.parse(contentText(result));
      return value && typeof value === "object" ? value : null;
    } catch (error) {
      return null;
    }
  }
  function errorMessage(result, fallback) {
    var text = contentText(result);
    try {
      var parsed = JSON.parse(text);
      if (parsed && typeof parsed.error === "string") return parsed.error;
    } catch (error) {
      // Keep the raw text.
    }
    return text || fallback;
  }
  function extractToken(result) {
    if (!result || typeof result !== "object") return null;
    var meta = result._meta;
    if (!meta || typeof meta !== "object" || Array.isArray(meta)) return null;
    var token = meta[APP_CONTEXT_META];
    return typeof token === "string" && token.length > 0 ? token : null;
  }
  function canRefresh() {
    return !disposed && serverTools && typeof appToken === "string" && appToken.length > 0 &&
      typeof runID === "string" && runID.length > 0;
  }
  function canPoll() {
    return canRefresh() && !terminal;
  }
  function setActionError(message) {
    var box = element("action-error");
    if (!box) return;
    box.hidden = !message;
    box.textContent = message || "";
  }
  function showEmpty(message) {
    runID = null;
    pinnedRunID = null;
    terminal = false;
    currentStatus = "";
    currentRevision = null;
    lastRenderedRunID = null;
    currentPayload = null;
    consecutiveErrors = 0;
    if (timer !== null) { clearTimeout(timer); timer = null; }
    var status = element("status");
    status.textContent = "idle";
    status.className = "chip";
    element("subtitle").textContent = message || "No FlowGraph run is available.";
    element("run-line").textContent = "";
    element("ownership").hidden = true;
    element("ownership").textContent = "";
    element("fallback").hidden = true;
    element("fallback").textContent = "";
    element("controls").textContent = "";
    element("controls").hidden = true;
    setActionError("");
    var graph = element("graph");
    graph.hidden = true;
    graph.textContent = "";
    element("text-view").hidden = true;
    element("diagram").textContent = "";
    element("identifiers").hidden = true;
    element("identifiers-text").textContent = "";
    var empty = element("empty");
    empty.hidden = false;
    empty.textContent = "Ask FlowGraph to start a workflow run, then reopen this panel.";
    element("blockers").textContent = "";
    element("refresh").disabled = true;
  }
  function showRefreshError(message) {
    if (disposed) return;
    var detail = message || "Unable to refresh the FlowGraph run.";
    element("subtitle").textContent = detail;
    if (pinnedRunID === null) element("run-line").textContent = "";
    var status = element("status");
    status.textContent = "unavailable";
    status.className = "chip failed";
    element("refresh").disabled = !canRefresh() || refreshing;
    if (pinnedRunID === null) {
      var graph = element("graph");
      graph.hidden = true;
      graph.textContent = "";
      element("text-view").hidden = true;
      element("diagram").textContent = "";
      element("identifiers").hidden = true;
      element("identifiers-text").textContent = "";
      var empty = element("empty");
      empty.hidden = false;
      empty.textContent = detail;
      element("blockers").textContent = "";
      element("refresh").disabled = true;
    }
  }
  function svgElement(name, attributes) {
    var node = document.createElementNS(SVG_NS, name);
    if (attributes) {
      for (var key in attributes) {
        if (Object.prototype.hasOwnProperty.call(attributes, key)) node.setAttribute(key, String(attributes[key]));
      }
    }
    return node;
  }
  function terminalLabel(id) {
    if (id === "complete") return "Complete";
    if (id === "fail") return "Failed";
    if (id === "pause") return "Failed (legacy pause)";
    return id;
  }
  function clip(value, max) {
    return value.length <= max ? value : value.slice(0, Math.max(0, max - 3)) + "...";
  }
  function setTextDiagram(payload) {
    var text = string(payload && payload.diagramText);
    var pre = element("diagram");
    pre.textContent = text;
    element("text-view").hidden = !text;
  }
  function graphNodes(payload) {
    var source = Array.isArray(payload.nodes) ? payload.nodes : [];
    if (source.length === 0) return null;
    var nodes = [];
    var byID = new Map();
    for (var index = 0; index < source.length; index++) {
      var item = source[index];
      if (!item || typeof item.nodeID !== "string") continue;
      var node = {
        id: item.nodeID,
        label: clip(string(item.label) || item.nodeID, 32),
        sub: clip(string(item.agent) || (item.human ? "human" : string(item.workflow)) || (item.join ? "join at " + item.join : ""), 36),
        state: string(item.state) || "pending",
        index: nodes.length
      };
      nodes.push(node);
      byID.set(node.id, node);
    }
    if (nodes.length === 0 || nodes.length > 40) return null;
    var edges = (Array.isArray(payload.edges) ? payload.edges : []).filter(function (edge) {
      return edge && byID.has(edge.from);
    });
    for (var edgeIndex = 0; edgeIndex < edges.length; edgeIndex++) {
      var edge = edges[edgeIndex];
      if (!edge.terminal || !edge.to || byID.has(edge.to)) continue;
      var terminalState = edge.to === "complete" && payload.status === "completed"
        ? "completed"
        : (edge.to === "fail" || edge.to === "pause") && payload.status === "failed"
          ? "failed"
          : edge.to === "pause" && payload.status === "paused"
            ? "paused"
            : "pending";
      var terminal = {
        id: edge.to,
        label: terminalLabel(edge.to),
        sub: "",
        state: terminalState,
        index: nodes.length
      };
      nodes.push(terminal);
      byID.set(terminal.id, terminal);
    }
    return { nodes: nodes, edges: edges, byID: byID };
  }
  function graphLayout(model) {
    var nodes = model.nodes;
    var byID = model.byID;
    var edges = model.edges.filter(function (edge) { return byID.has(edge.from) && byID.has(edge.to); });
    var outgoing = new Map();
    for (var nodeIndex = 0; nodeIndex < nodes.length; nodeIndex++) outgoing.set(nodes[nodeIndex].id, []);
    for (var edgeIndex = 0; edgeIndex < edges.length; edgeIndex++) outgoing.get(edges[edgeIndex].from).push(edges[edgeIndex]);
    var visiting = new Set();
    var visited = new Set();
    var back = new Set();
    function visit(id) {
      if (visited.has(id) || visiting.has(id)) return;
      visiting.add(id);
      var list = outgoing.get(id) || [];
      for (var index = 0; index < list.length; index++) {
        var edge = list[index];
        if (visiting.has(edge.to)) back.add(edge);
        else visit(edge.to);
      }
      visiting.delete(id);
      visited.add(id);
    }
    for (var visitIndex = 0; visitIndex < nodes.length; visitIndex++) visit(nodes[visitIndex].id);
    var indegree = new Map();
    for (var degreeIndex = 0; degreeIndex < nodes.length; degreeIndex++) indegree.set(nodes[degreeIndex].id, 0);
    for (var forwardIndex = 0; forwardIndex < edges.length; forwardIndex++) {
      if (!back.has(edges[forwardIndex])) indegree.set(edges[forwardIndex].to, indegree.get(edges[forwardIndex].to) + 1);
    }
    var rank = new Map();
    var queue = [];
    for (var rankIndex = 0; rankIndex < nodes.length; rankIndex++) {
      rank.set(nodes[rankIndex].id, 0);
      if (indegree.get(nodes[rankIndex].id) === 0) queue.push(nodes[rankIndex].id);
    }
    var cursor = 0;
    while (cursor < queue.length) {
      var id = queue[cursor++];
      var list = outgoing.get(id) || [];
      for (var listIndex = 0; listIndex < list.length; listIndex++) {
        var edge = list[listIndex];
        if (back.has(edge)) continue;
        if (rank.get(id) + 1 > rank.get(edge.to)) rank.set(edge.to, rank.get(id) + 1);
        var remaining = indegree.get(edge.to) - 1;
        indegree.set(edge.to, remaining);
        if (remaining === 0) queue.push(edge.to);
      }
    }
    var maxRank = 0;
    for (var maxIndex = 0; maxIndex < nodes.length; maxIndex++) maxRank = Math.max(maxRank, rank.get(nodes[maxIndex].id) || 0);
    var groups = [];
    for (var groupIndex = 0; groupIndex <= maxRank; groupIndex++) groups.push([]);
    for (var orderIndex = 0; orderIndex < nodes.length; orderIndex++) {
      var node = nodes[orderIndex];
      groups[rank.get(node.id) || 0].push(node);
    }
    var NODE_HEIGHT = 42;
    var GAP_X = 22;
    var GAP_Y = 54;
    var MARGIN_X = 24;
    var MARGIN_Y = 20;
    for (var sizeIndex = 0; sizeIndex < nodes.length; sizeIndex++) {
      var sized = nodes[sizeIndex];
      var labelWidth = Math.min(210, Math.max(104, sized.label.length * 7.2 + 30));
      var subWidth = sized.sub ? Math.min(210, sized.sub.length * 6.2 + 30) : 0;
      sized.w = Math.max(104, labelWidth, subWidth);
      sized.h = NODE_HEIGHT;
    }
    var canvasWidth = MARGIN_X * 2;
    for (var widthIndex = 0; widthIndex < groups.length; widthIndex++) {
      var group = groups[widthIndex];
      var total = 0;
      for (var itemIndex = 0; itemIndex < group.length; itemIndex++) {
        total += group[itemIndex].w + (itemIndex > 0 ? GAP_X : 0);
      }
      canvasWidth = Math.max(canvasWidth, total + MARGIN_X * 2);
    }
    canvasWidth += Math.min(back.size, 3) * 14;
    var y = MARGIN_Y;
    for (var placeIndex = 0; placeIndex < groups.length; placeIndex++) {
      var placed = groups[placeIndex];
      var placedWidth = 0;
      for (var measureIndex = 0; measureIndex < placed.length; measureIndex++) {
        placedWidth += placed[measureIndex].w + (measureIndex > 0 ? GAP_X : 0);
      }
      var x = (canvasWidth - placedWidth) / 2;
      for (var positionIndex = 0; positionIndex < placed.length; positionIndex++) {
        var positioned = placed[positionIndex];
        positioned.x = x;
        positioned.y = y;
        x += positioned.w + GAP_X;
      }
      y += NODE_HEIGHT + GAP_Y;
    }
    return {
      nodes: nodes,
      edges: edges,
      back: back,
      width: canvasWidth,
      height: y - GAP_Y + MARGIN_Y
    };
  }
  function buildGraphSvg(payload) {
    var model = graphNodes(payload);
    if (!model) return null;
    var layout = graphLayout(model);
    var svg = svgElement("svg", {
      viewBox: "0 0 " + layout.width + " " + layout.height,
      width: layout.width,
      height: layout.height,
      role: "img",
      "aria-label": "FlowGraph workflow: " + (string(payload.workflowID) || "workflow") + ", " + (string(payload.status) || "unknown")
    });
    var defs = svgElement("defs");
    var marker = svgElement("marker", {
      id: "flowgraph-arrow",
      viewBox: "0 0 10 10",
      refX: 9,
      refY: 5,
      markerWidth: 6,
      markerHeight: 6,
      orient: "auto-start-reverse",
      markerUnits: "strokeWidth"
    });
    marker.appendChild(svgElement("path", { d: "M 0 0 L 10 5 L 0 10 z", class: "arrow" }));
    defs.appendChild(marker);
    svg.appendChild(defs);
    var backIndex = 0;
    for (var edgeIndex = 0; edgeIndex < layout.edges.length; edgeIndex++) {
      var edge = layout.edges[edgeIndex];
      var from = model.byID.get(edge.from);
      var to = model.byID.get(edge.to);
      if (!from || !to) continue;
      var sx;
      var sy;
      var tx;
      var ty;
      var labelX;
      var labelY;
      var path;
      if (layout.back.has(edge)) {
        var rail = layout.width - 14 - (backIndex % 3) * 12;
        backIndex += 1;
        sx = from.x + from.w;
        sy = from.y + from.h / 2;
        tx = to.x + to.w;
        ty = to.y + to.h / 2;
        path = "M " + sx + " " + sy + " C " + rail + " " + sy + ", " + rail + " " + ty + ", " + tx + " " + ty;
        labelX = rail - 8;
        labelY = (sy + ty) / 2;
      } else {
        sx = from.x + from.w / 2;
        sy = from.y + from.h;
        tx = to.x + to.w / 2;
        ty = to.y;
        path = "M " + sx + " " + sy + " C " + sx + " " + (sy + 28) + ", " + tx + " " + (ty - 28) + ", " + tx + " " + ty;
        labelX = (sx + tx) / 2;
        labelY = (sy + ty) / 2;
      }
      svg.appendChild(svgElement("path", { d: path, class: "edge", "marker-end": "url(#flowgraph-arrow)" }));
      var outcome = string(edge.outcome);
      if (outcome) {
        var label = svgElement("text", { x: labelX, y: labelY, class: "edge-label", "text-anchor": "middle", "dominant-baseline": "middle" });
        label.textContent = outcome.replace(/_/g, " ").slice(0, 24);
        svg.appendChild(label);
      }
    }
    for (var nodeIndex = 0; nodeIndex < layout.nodes.length; nodeIndex++) {
      var node = layout.nodes[nodeIndex];
      var group = svgElement("g", {
        class: "node state-" + node.state + (node.sub ? " has-sub" : "") + (node.id === "complete" || node.id === "fail" || node.id === "pause" ? " terminal" : "")
      });
      var title = svgElement("title");
      title.textContent = node.label + (node.sub ? " · " + node.sub : "") + " · " + node.state;
      group.appendChild(title);
      group.appendChild(svgElement("rect", { x: node.x, y: node.y, width: node.w, height: node.h, rx: 6, ry: 6 }));
      var labelText = svgElement("text", {
        x: node.x + node.w / 2,
        y: node.y + (node.sub ? 17 : 26),
        class: "node-label",
        "text-anchor": "middle"
      });
      labelText.textContent = node.label;
      group.appendChild(labelText);
      if (node.sub) {
        var subText = svgElement("text", {
          x: node.x + node.w / 2,
          y: node.y + 32,
          class: "node-sub",
          "text-anchor": "middle"
        });
        subText.textContent = node.sub;
        group.appendChild(subText);
      }
      svg.appendChild(group);
    }
    graphWidth = layout.width;
    return svg;
  }
  function applyZoom() {
    var graph = element("graph");
    var svg = graph.querySelector("svg");
    if (!svg) return;
    svg.style.width = (graphWidth * zoom) + "px";
    svg.style.height = "auto";
    svg.style.maxWidth = zoom <= 1 ? "100%" : "none";
    element("zoom-level").textContent = Math.round(zoom * 100) + "%";
  }
  function renderGraph(payload) {
    var graph = element("graph");
    graph.textContent = "";
    var svg = buildGraphSvg(payload);
    if (!svg) {
      graph.textContent = string(payload.diagramText) || "Graph unavailable.";
      setTextDiagram(payload);
      return;
    }
    graph.appendChild(svg);
    applyZoom();
    setTextDiagram(payload);
  }
  function activeLabel(payload) {
    var nodes = Array.isArray(payload.nodes) ? payload.nodes : [];
    var active = [];
    for (var index = 0; index < nodes.length; index++) {
      var node = nodes[index];
      if (!node || node.state !== "active") continue;
      var label = string(node.label);
      var agent = string(node.agent);
      var text = label && agent ? label + " · " + agent : label || agent || string(node.nodeID);
      if (text) active.push(text);
    }
    if (active.length > 0) return active.join(", ");
    for (var activeIndex = 0; activeIndex < nodes.length; activeIndex++) {
      var candidate = nodes[activeIndex];
      if (!candidate || candidate.nodeID !== payload.activeNode) continue;
      var candidateLabel = string(candidate.label);
      var candidateAgent = string(candidate.agent);
      return candidateLabel && candidateAgent ? candidateLabel + " · " + candidateAgent : candidateLabel || candidateAgent;
    }
    return string(payload.activeNode);
  }
  function createButton(label, handler) {
    var button = document.createElement("button");
    button.type = "button";
    button.textContent = label;
    button.addEventListener("click", handler);
    return button;
  }
  function controlAllowed(payload) {
    if (!canRefresh() || !payload || payload.readOnly === true) return false;
    return Boolean(payload.appActions && typeof payload.appActions === "object");
  }
  function sendControl(name, args) {
    if (disposed || actionBusy || refreshing || !canRefresh()) return;
    actionBusy = true;
    setActionError("");
    var params = { name: name, arguments: args };
    params._meta = {};
    params._meta[APP_CONTEXT_META] = appToken;
    ensureBridge().then(function () {
      if (disposed) return null;
      return rpc("tools/call", params);
    }).then(function (result) {
      actionBusy = false;
      if (disposed || !result) return;
      if (result.isError === true) {
        setActionError(errorMessage(result, "The FlowGraph action failed."));
        return;
      }
      return refresh(true);
    }).catch(function (error) {
      actionBusy = false;
      if (disposed) return;
      setActionError(error && error.message ? String(error.message) : "The FlowGraph action failed.");
    });
  }
  function renderControls(payload) {
    var container = element("controls");
    container.textContent = "";
    var actions = payload.appActions && typeof payload.appActions === "object" ? payload.appActions : {};
    var controls = payload.controls && typeof payload.controls === "object" ? payload.controls : {};
    var allowed = controlAllowed(payload);
    if (allowed && actions.pause === true && controls.canPause === true) {
      container.appendChild(createButton("Pause", function () {
        void sendControl("flowgraph_pause", { runID: runID, expectedRevision: currentRevision });
      }));
    }
    if (allowed && actions.resume === true && controls.canResume === true) {
      container.appendChild(createButton("Resume", function () {
        void sendControl("flowgraph_resume", { runID: runID, expectedRevision: currentRevision });
      }));
    }
    if (allowed && actions.cancel === true && controls.canCancel === true) {
      container.appendChild(createButton("Cancel", function () {
        void sendControl("flowgraph_cancel", { runID: runID, expectedRevision: currentRevision });
      }));
    }
    container.hidden = container.childNodes.length === 0;
  }
  function renderPermissionActions(permission) {
    var requestID = string(permission && permission.requestID);
    if (!requestID) return null;
    var row = document.createElement("div");
    row.className = "actions-row";
    var payload = currentPayload || {};
    var actions = payload.appActions && typeof payload.appActions === "object" ? payload.appActions : {};
    if (controlAllowed(payload) && actions.permission === true) {
      row.appendChild(createButton("Approve once", function () {
        void sendControl("flowgraph_app_permission", {
          runID: runID,
          expectedRevision: currentRevision,
          requestID: requestID,
          decision: "approve-once"
        });
      }));
      row.appendChild(createButton("Reject", function () {
        void sendControl("flowgraph_app_permission", {
          runID: runID,
          expectedRevision: currentRevision,
          requestID: requestID,
          decision: "reject"
        });
      }));
    } else {
      var hint = document.createElement("p");
      hint.className = "hint";
      hint.textContent = "Use the chat for one-shot approve-once or reject on this request.";
      row.appendChild(hint);
    }
    return row;
  }
  function addDecisionButtons(row, blocker, outcomes) {
    outcomes.forEach(function (outcome) {
      row.appendChild(createButton(outcome.replace(/_/g, " "), function () {
        var args = {
          runID: runID,
          expectedRevision: currentRevision,
          nodeID: blocker.nodeID,
          outcome: outcome
        };
        if (typeof blocker.gateID === "string" && blocker.gateID) args.gateID = blocker.gateID;
        void sendControl("flowgraph_app_respond", args);
      }));
    });
  }
  function renderBlockers(payload) {
    var container = element("blockers");
    container.textContent = "";
    var failure = payload.failure;
    if (failure && typeof failure.message === "string" && failure.message) {
      var failureBox = document.createElement("div");
      failureBox.className = "blocker failure";
      var failureTitle = document.createElement("strong");
      failureTitle.textContent = "Workflow failed";
      var failureMessage = document.createElement("p");
      failureMessage.textContent = failure.message;
      failureBox.appendChild(failureTitle);
      failureBox.appendChild(failureMessage);
      container.appendChild(failureBox);
    }
    var actions = payload.appActions && typeof payload.appActions === "object" ? payload.appActions : {};
    var controls = payload.controls && typeof payload.controls === "object" ? payload.controls : {};
    var items = Array.isArray(payload.blockers) ? payload.blockers : [];
    for (var index = 0; index < items.length; index++) {
      var blocker = items[index];
      if (!blocker) continue;
      var box = document.createElement("div");
      box.className = "blocker";
      var title = document.createElement("strong");
      title.textContent = blocker.nodeID ? "Blocked at " + blocker.nodeID : "Blocked";
      var message = document.createElement("p");
      message.textContent = string(blocker.message) || "The workflow is waiting for input.";
      box.appendChild(title);
      box.appendChild(message);
      var outcomes = Array.isArray(blocker.outcomes)
        ? blocker.outcomes.filter(function (item) { return typeof item === "string"; })
        : [];
      if (outcomes.length > 0) {
        var choices = document.createElement("p");
        choices.className = "hint";
        choices.textContent = "Declared outcomes: " + outcomes.join(", ");
        box.appendChild(choices);
      }
      if (typeof blocker.gateID === "string" && blocker.gateID) {
        var gate = document.createElement("p");
        gate.className = "hint";
        gate.textContent = "Gate: " + blocker.gateID;
        box.appendChild(gate);
      }
      if (blocker.type === "human_input") {
        var canRespond = controlAllowed(payload) && actions.respond === true && controls.canRespond === true &&
          typeof blocker.nodeID === "string" && outcomes.length > 0;
        if (canRespond) {
          var row = document.createElement("div");
          row.className = "actions-row";
          addDecisionButtons(row, blocker, outcomes);
          box.appendChild(row);
        } else {
          var humanHint = document.createElement("p");
          humanHint.className = "hint";
          humanHint.textContent = "Answer this decision in the chat.";
          box.appendChild(humanHint);
        }
      }
      container.appendChild(box);
    }
    var waiting = Array.isArray(payload.pendingPermissions) ? payload.pendingPermissions : [];
    for (var permissionIndex = 0; permissionIndex < waiting.length; permissionIndex++) {
      var permission = waiting[permissionIndex];
      if (!permission) continue;
      var permissionBox = document.createElement("div");
      permissionBox.className = "blocker";
      var permissionTitle = document.createElement("strong");
      permissionTitle.textContent = "Permission required";
      var permissionMessage = document.createElement("p");
      var resources = Array.isArray(permission.resources)
        ? permission.resources.filter(function (item) { return typeof item === "string"; })
        : [];
      permissionMessage.textContent = (string(permission.action) ? string(permission.action) + ": " : "") +
        (resources.join(", ") || string(permission.message) || "Review the request.");
      permissionBox.appendChild(permissionTitle);
      permissionBox.appendChild(permissionMessage);
      var permissionActions = renderPermissionActions(permission);
      if (permissionActions) permissionBox.appendChild(permissionActions);
      container.appendChild(permissionBox);
    }
  }
  function renderOwnership(payload) {
    var node = element("ownership");
    if (payload.readOnly === true || payload.harness) {
      node.hidden = false;
      if (payload.harness && typeof payload.harness.id === "string" && payload.harness.id) {
        node.textContent = "Read-only: this run belongs to " + payload.harness.id +
          ". Another FlowGraph controller owns it; controls are disabled here.";
      } else {
        node.textContent = "Read-only: another FlowGraph controller owns this run. Controls are disabled here.";
      }
    } else {
      node.hidden = true;
      node.textContent = "";
    }
  }
  function renderFallback(payload) {
    var node = element("fallback");
    var actions = payload.appActions && typeof payload.appActions === "object" ? payload.appActions : {};
    var hasActions = actions.pause === true || actions.resume === true || actions.cancel === true ||
      actions.respond === true || actions.permission === true;
    var text = "";
    if (!serverTools) {
      text = "This client cannot proxy panel tool calls. Use the chat to pause, resume, cancel, answer human decisions, or respond to permissions. The text diagram remains available.";
    } else if (typeof appToken !== "string" || appToken.length === 0) {
      text = "Live refresh and controls are unavailable without the panel context from flowgraph_graph. Use the chat to pause, resume, cancel, answer human decisions, or respond to permissions.";
    } else if (payload.readOnly === true) {
      text = "Read-only view. Use the conversation that owns this run to pause, resume, cancel, answer human decisions, or respond to permissions.";
    } else if (!hasActions) {
      text = "Panel controls are unavailable in this client. Use the chat to pause, resume, cancel, answer human decisions, or respond to permissions.";
    }
    node.hidden = !text;
    node.textContent = text;
  }
  function renderIdentifiers(payload) {
    var lines = [];
    if (typeof payload.runID === "string" && payload.runID) lines.push("Run ID: " + payload.runID);
    if (typeof payload.runSessionID === "string" && payload.runSessionID) lines.push("Run session: " + payload.runSessionID);
    if (payload.harness && typeof payload.harness === "object") {
      var harnessID = string(payload.harness.id);
      var harnessVersion = string(payload.harness.version);
      if (harnessID) lines.push("Harness: " + harnessID + (harnessVersion ? " " + harnessVersion : ""));
    }
    var nodes = Array.isArray(payload.nodes) ? payload.nodes : [];
    for (var nodeIndex = 0; nodeIndex < nodes.length; nodeIndex++) {
      var node = nodes[nodeIndex];
      if (!node || typeof node.nodeID !== "string") continue;
      var sessionIDs = Array.isArray(node.sessionIDs)
        ? node.sessionIDs.filter(function (item) { return typeof item === "string"; })
        : [];
      if (sessionIDs.length > 0) lines.push("Node " + node.nodeID + " sessions: " + sessionIDs.join(", "));
    }
    var blockers = Array.isArray(payload.blockers) ? payload.blockers : [];
    for (var blockerIndex = 0; blockerIndex < blockers.length; blockerIndex++) {
      var blocker = blockers[blockerIndex];
      if (!blocker || typeof blocker.gateID !== "string" || !blocker.gateID) continue;
      lines.push("Human gate " + (blocker.nodeID ? blocker.nodeID + " " : "") + ": " + blocker.gateID);
    }
    var permissions = Array.isArray(payload.pendingPermissions) ? payload.pendingPermissions : [];
    for (var permissionIndex = 0; permissionIndex < permissions.length; permissionIndex++) {
      var permission = permissions[permissionIndex];
      if (!permission || typeof permission.requestID !== "string" || !permission.requestID) continue;
      lines.push("Permission request: " + permission.requestID);
    }
    var box = element("identifiers");
    var pre = element("identifiers-text");
    pre.textContent = lines.join("\n");
    box.hidden = lines.length === 0;
  }
  function render(payload) {
    if (!payload || typeof payload !== "object") return false;
    if (payload.empty === true) {
      if (pinnedRunID === null) {
        showEmpty(string(payload.message));
        return true;
      }
      return false;
    }
    if (typeof payload.runID === "string" && payload.runID) {
      if (pinnedRunID === null) pinnedRunID = payload.runID;
      if (payload.runID !== pinnedRunID) return false;
      runID = pinnedRunID;
    }
    var payloadRevision = typeof payload.revision === "number" ? payload.revision : null;
    if (lastRenderedRunID === pinnedRunID && payloadRevision !== null && currentRevision !== null &&
        payloadRevision < currentRevision) return false;
    if (payloadRevision !== null) currentRevision = payloadRevision;
    lastRenderedRunID = pinnedRunID;
    terminal = payload.terminal === true;
    currentStatus = string(payload.status) || "unknown";
    consecutiveErrors = 0;
    currentPayload = payload;
    setActionError("");
    var chip = element("status");
    chip.textContent = currentStatus;
    chip.className = "chip " + currentStatus;
    var workflow = string(payload.workflowID) || "workflow";
    var nodeList = Array.isArray(payload.nodes) ? payload.nodes : [];
    var completed = 0;
    for (var nodeIndex = 0; nodeIndex < nodeList.length; nodeIndex++) {
      if (nodeList[nodeIndex] && nodeList[nodeIndex].state === "completed") completed += 1;
    }
    var header = "Workflow " + workflow + " · " + currentStatus;
    if (nodeList.length > 0) header += " · " + completed + "/" + nodeList.length + " nodes";
    var active = activeLabel(payload);
    if (active) header += " · active: " + active;
    element("subtitle").textContent = header;
    element("run-line").textContent = runID
      ? "Run " + runID + " · revision " + (payload.revision === undefined ? "unknown" : payload.revision)
      : "";
    element("empty").hidden = true;
    element("graph").hidden = false;
    element("refresh").disabled = refreshing || !canRefresh();
    renderControls(payload);
    renderGraph(payload);
    renderBlockers(payload);
    renderOwnership(payload);
    renderFallback(payload);
    renderIdentifiers(payload);
    if (terminal && timer !== null) { clearTimeout(timer); timer = null; }
    return true;
  }
  function schedule(delay) {
    if (timer !== null) { clearTimeout(timer); timer = null; }
    if (disposed || terminal || !runID || !canPoll() || document.visibilityState === "hidden") return;
    if (consecutiveErrors > MAX_ERROR_RETRIES) return;
    var wait = delay;
    if (wait === undefined) {
      if (consecutiveErrors > 0) wait = Math.min(5000, 1000 * Math.pow(2, consecutiveErrors - 1));
      else wait = currentStatus === "blocked" || currentStatus === "paused" ? 5000 : 3000;
    }
    timer = setTimeout(function () {
      timer = null;
      void refresh(false);
    }, wait);
  }
  function handleFailure(message) {
    if (disposed) return;
    consecutiveErrors += 1;
    showRefreshError(message);
    if (consecutiveErrors <= MAX_ERROR_RETRIES) schedule();
  }
  function handleResult(result) {
    if (disposed) return;
    var token = extractToken(result);
    if (token !== null) appToken = token;
    if (result && result.isError === true) {
      handleFailure(errorMessage(result, "Unable to load the FlowGraph run."));
      return;
    }
    var payload = structured(result);
    if (!payload) {
      handleFailure("FlowGraph returned no workflow data.");
      return;
    }
    if (render(payload)) {
      if (bridgeReady === null) ensureBridge().catch(function () {});
      schedule();
    }
  }
  async function refresh(manual) {
    if (disposed || refreshing || !runID || !canRefresh()) return;
    if (timer !== null) { clearTimeout(timer); timer = null; }
    if (manual === true) consecutiveErrors = 0;
    refreshing = true;
    var sequence = ++requestSequence;
    element("refresh").disabled = true;
    try {
      await ensureBridge();
      if (disposed || sequence !== requestSequence) return;
      var params = { name: "flowgraph_status", arguments: { runID: runID } };
      params._meta = {};
      params._meta[APP_CONTEXT_META] = appToken;
      var result = await rpc("tools/call", params);
      if (disposed || sequence !== requestSequence) return;
      handleResult(result);
    } catch (error) {
      if (!disposed && sequence === requestSequence) {
        handleFailure(error && error.message ? String(error.message) : "Unable to refresh the FlowGraph run.");
      }
    } finally {
      if (!disposed) {
        refreshing = false;
        element("refresh").disabled = !canRefresh();
      }
    }
  }
  function captureCapabilities(result) {
    var capabilities = result && result.hostCapabilities && typeof result.hostCapabilities === "object"
      ? result.hostCapabilities
      : {};
    hostCapabilities = capabilities;
    serverTools = Boolean(capabilities.serverTools);
  }
  function initialize() {
    return rpc("ui/initialize", {
      appInfo: { name: "flowgraph-graph", version: "__VERSION__" },
      appCapabilities: {},
      protocolVersion: "2026-01-26"
    }).then(function (result) {
      if (disposed) return result;
      captureCapabilities(result);
      notify("ui/notifications/initialized", {});
      if (currentPayload) render(currentPayload);
      if (runID !== null && !terminal) schedule();
      return result;
    });
  }
  function ensureBridge() {
    if (bridgeReady === null) {
      bridgeReady = initialize();
      bridgeReady.catch(function (error) {
        bridgeReady = null;
        if (!disposed) showRefreshError("FlowGraph panel initialization failed: " + (error && error.message ? error.message : "unknown error"));
      });
    }
    return bridgeReady;
  }

  window.addEventListener("message", function (event) {
    if (event.source !== window.parent) return;
    var message = event.data;
    if (!message || message.jsonrpc !== "2.0") return;
    if (message.method === "ui/resource-teardown") {
      dispose();
      post({ jsonrpc: "2.0", id: message.id, result: {} });
      return;
    }
    if (message.method === "ui/notifications/request-teardown") {
      dispose();
      return;
    }
    if (disposed) return;
    if (typeof message.id === "number" && typeof message.method === "string") {
      post({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not found" } });
      return;
    }
    if (typeof message.id === "number") {
      var waiter = pending.get(message.id);
      if (!waiter) return;
      pending.delete(message.id);
      if (message.error) waiter.reject(new Error(message.error.message || "MCP request failed"));
      else waiter.resolve(message.result);
      return;
    }
    if (message.method === "ui/notifications/tool-result") handleResult(message.params);
  });
  document.addEventListener("visibilitychange", function () {
    if (disposed) return;
    if (document.visibilityState === "visible") {
      consecutiveErrors = 0;
      schedule();
    } else if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  });
  window.addEventListener("pagehide", dispose);
  element("refresh").addEventListener("click", function () {
    consecutiveErrors = 0;
    void refresh(true);
  });
  element("zoom-out").addEventListener("click", function () { zoom = Math.max(0.5, Math.round((zoom - 0.1) * 10) / 10); applyZoom(); });
  element("zoom-in").addEventListener("click", function () { zoom = Math.min(2, Math.round((zoom + 0.1) * 10) / 10); applyZoom(); });
  element("zoom-reset").addEventListener("click", function () { zoom = 1; applyZoom(); });
  ensureBridge();
})();
</script>
</body>
</html>
`

export const GRAPH_VIEW_HTML = GRAPH_VIEW_TEMPLATE.replace("__VERSION__", PLUGIN_VERSION)
