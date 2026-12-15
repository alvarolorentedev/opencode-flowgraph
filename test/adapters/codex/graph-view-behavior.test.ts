import { describe, expect, it } from "vitest"
import vm from "node:vm"
import {
  APP_CONTEXT_META,
  APP_PERMISSION_TOOL_NAME,
  APP_RESPOND_TOOL_NAME,
  GRAPH_VIEW_HTML,
} from "../../../src/adapters/codex/graph-view.js"

type Message = Record<string, any>

class FakeElement {
  readonly tagName: string
  readonly attributes = new Map<string, string>()
  readonly listeners = new Map<string, Array<(event?: any) => void>>()
  readonly style: Record<string, string> = {}
  children: FakeElement[] = []
  parent?: FakeElement
  className = ""
  text = ""
  hidden = false
  disabled = false
  type = ""
  id: string

  constructor(tagName: string, id = "") {
    this.tagName = tagName.toLowerCase()
    this.id = id
  }

  get textContent(): string {
    return this.text
  }

  set textContent(value: string) {
    this.text = String(value ?? "")
    this.children = []
  }

  get childNodes(): FakeElement[] {
    return this.children
  }

  appendChild(child: FakeElement): FakeElement {
    this.children.push(child)
    child.parent = this
    return child
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, String(value))
  }

  getAttribute(name: string): string | undefined {
    return this.attributes.get(name)
  }

  addEventListener(type: string, listener: (event?: any) => void): void {
    const list = this.listeners.get(type) ?? []
    list.push(listener)
    this.listeners.set(type, list)
  }

  dispatch(type: string, event?: any): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event)
  }

  click(): void {
    if (!this.disabled) this.dispatch("click", {})
  }

  querySelector(selector: string): FakeElement | null {
    if (selector === "svg") {
      for (const child of this.children) {
        if (child.tagName === "svg") return child
      }
    }
    return null
  }

  descendants(): FakeElement[] {
    return this.children.flatMap((child) => [child, ...child.descendants()])
  }
}

const ELEMENT_IDS = [
  "status",
  "subtitle",
  "run-line",
  "ownership",
  "fallback",
  "controls",
  "action-error",
  "zoom-out",
  "zoom-level",
  "zoom-in",
  "zoom-reset",
  "refresh",
  "empty",
  "graph",
  "text-view",
  "diagram",
  "identifiers",
  "identifiers-text",
  "blockers",
]

function snapshot(overrides: Message = {}): Message {
  return {
    runID: "run_1",
    workflowID: "dev",
    revision: 1,
    status: "running",
    runSessionID: "sess_run_1",
    activeNode: "developer",
    blockers: [],
    pendingPermissions: [],
    failure: null,
    controls: { canPause: true, canResume: false, canCancel: true, canRespond: false, resumeRequiresConfirmation: false },
    readOnly: false,
    appActions: { pause: true, resume: true, cancel: true, respond: true, permission: true },
    nodes: [
      { nodeID: "developer", label: "Developer", agent: "developer", state: "active", routedBack: false, sessionIDs: ["sess_dev_1"], stepCount: 1 },
      { nodeID: "reviewer", label: "Reviewer", agent: "reviewer", state: "pending", routedBack: false, sessionIDs: [], stepCount: 0 },
    ],
    edges: [{ from: "developer", to: "reviewer", outcome: "done", kind: "next", terminal: false }],
    mermaid: "flowchart TD",
    diagram: { lines: [], width: 0, height: 0 },
    diagramText: "graph text",
    terminal: false,
    ...overrides,
  }
}

function resultFor(payload: Message, token?: string): Message {
  return {
    content: [{ type: "text", text: JSON.stringify(payload) }],
    structuredContent: payload,
    ...(token === undefined ? {} : { _meta: { [APP_CONTEXT_META]: token } }),
  }
}

function mountView() {
  const elements = new Map<string, FakeElement>()
  for (const id of ELEMENT_IDS) elements.set(id, new FakeElement("div", id))
  const outbound: Message[] = []
  const windowListeners = new Map<string, Array<(event?: any) => void>>()
  const documentListeners = new Map<string, Array<(event?: any) => void>>()
  const parent = {
    postMessage(message: Message) {
      outbound.push(message)
    },
  }
  const timers = new Map<number, { fn: () => void; ms: number }>()
  let timerID = 0
  const document = {
    visibilityState: "visible",
    getElementById(id: string) {
      return elements.get(id) ?? null
    },
    createElement(tag: string) {
      return new FakeElement(tag)
    },
    createElementNS(_ns: string, tag: string) {
      return new FakeElement(tag)
    },
    addEventListener(type: string, listener: (event?: any) => void) {
      const list = documentListeners.get(type) ?? []
      list.push(listener)
      documentListeners.set(type, list)
    },
    dispatch(type: string, event?: any) {
      for (const listener of documentListeners.get(type) ?? []) listener(event)
    },
  }
  const window = {
    parent,
    addEventListener(type: string, listener: (event?: any) => void) {
      const list = windowListeners.get(type) ?? []
      list.push(listener)
      windowListeners.set(type, list)
    },
    dispatch(type: string, event?: any) {
      for (const listener of windowListeners.get(type) ?? []) listener(event)
    },
  }
  const context = vm.createContext({
    window,
    document,
    console,
    Map,
    Set,
    Promise,
    setTimeout(fn: () => void, ms = 0) {
      const id = ++timerID
      timers.set(id, { fn, ms })
      return id
    },
    clearTimeout(id: number) {
      timers.delete(id)
    },
  })
  const script = /<script>([\s\S]*)<\/script>/u.exec(GRAPH_VIEW_HTML)?.[1]
  if (!script) throw new Error("graph view script missing")
  new vm.Script(script, { filename: "graph-view.js" }).runInContext(context)

  const flush = async () => {
    for (let index = 0; index < 5; index += 1) await Promise.resolve()
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
  const send = async (message: Message) => {
    window.dispatch("message", { source: parent, data: message })
    await flush()
  }
  const requests = (method?: string, toolName?: string) => outbound.filter((message) =>
    message.id !== undefined &&
    (method === undefined || message.method === method) &&
    (toolName === undefined || message.params?.name === toolName))
  const lastRequest = (method: string, toolName?: string) => {
    const list = requests(method, toolName)
    return list[list.length - 1]
  }
  const respond = async (id: number, result: Message) => {
    await send({ jsonrpc: "2.0", id, result })
  }
  const answerInitialize = async (serverTools = true) => {
    const request = lastRequest("ui/initialize")
    if (!request) throw new Error("ui/initialize was not requested")
    await respond(request.id, {
      protocolVersion: "2026-01-26",
      hostInfo: { name: "test", version: "1.0.0" },
      hostCapabilities: serverTools ? { serverTools: {} } : {},
      hostContext: {},
    })
  }
  const sendToolResult = async (payload: Message, token?: string) => {
    await send({
      jsonrpc: "2.0",
      method: "ui/notifications/tool-result",
      params: resultFor(payload, token),
    })
  }
  const answerToolCall = async (result: Message) => {
    const request = lastRequest("tools/call")
    if (!request) throw new Error("tools/call was not requested")
    await respond(request.id, result)
  }
  const fireTimer = async () => {
    const first = timers.entries().next()
    if (first.done) return undefined
    const [id, timer] = first.value
    timers.delete(id)
    timer.fn()
    await flush()
    return timer.ms
  }
  const element = (id: string) => {
    const found = elements.get(id)
    if (!found) throw new Error(`missing element ${id}`)
    return found
  }
  const buttons = (root: FakeElement) => root.descendants().filter((item) => item.tagName === "button")
  return {
    document,
    window,
    outbound,
    requests,
    lastRequest,
    send,
    respond,
    answerInitialize,
    sendToolResult,
    answerToolCall,
    fireTimer,
    element,
    buttons,
    flush,
    timers,
  }
}

describe("inline graph view behavior", () => {
  it("renders controls only with serverTools, app token, server actions, and ownership and sends expectedRevision", async () => {
    const view = mountView()
    await view.answerInitialize(true)
    await view.sendToolResult(snapshot(), "panel-token")

    expect(view.element("status").textContent).toBe("running")
    expect(view.element("subtitle").textContent).toContain("active: Developer · developer")
    expect(view.element("graph").hidden).toBe(false)
    expect(view.element("diagram").textContent).toBe("graph text")
    expect(view.element("identifiers-text").textContent).toContain("Run ID: run_1")
    expect(view.element("identifiers-text").textContent).toContain("Run session: sess_run_1")
    expect(view.element("identifiers-text").textContent).toContain("Node developer sessions: sess_dev_1")
    expect(view.element("controls").hidden).toBe(false)
    const pause = view.buttons(view.element("controls")).find((button) => button.textContent === "Pause")!
    expect(pause).toBeTruthy()
    pause.click()
    await view.flush()
    const request = view.lastRequest("tools/call")
    expect(request.params).toMatchObject({
      name: "flowgraph_pause",
      arguments: { runID: "run_1", expectedRevision: 1 },
      _meta: { [APP_CONTEXT_META]: "panel-token" },
    })
    await view.respond(request.id, resultFor({ status: "pausing" }))
    const refresh = view.lastRequest("tools/call", "flowgraph_status")
    expect(refresh.params._meta).toEqual({ [APP_CONTEXT_META]: "panel-token" })
    await view.respond(refresh.id, resultFor(snapshot({ status: "pausing", revision: 2 })))

    await view.sendToolResult(snapshot({
      revision: 3,
      readOnly: true,
      harness: { id: "other", version: "1.0.0" },
      controls: { canPause: false, canResume: false, canCancel: false, canRespond: false, resumeRequiresConfirmation: false },
    }), "panel-token")
    expect(view.element("ownership").hidden).toBe(false)
    expect(view.element("ownership").textContent).toContain("Read-only")
    expect(view.element("ownership").textContent).toContain("other")
    expect(view.element("controls").hidden).toBe(true)
    expect(view.element("fallback").textContent).toContain("Read-only view")
  })

  it("keeps initial render and text fallback but disables polling and controls when unsupported", async () => {
    const noCapabilities = mountView()
    await noCapabilities.answerInitialize(false)
    await noCapabilities.sendToolResult(snapshot(), "panel-token")
    expect(noCapabilities.element("graph").hidden).toBe(false)
    expect(noCapabilities.element("diagram").textContent).toBe("graph text")
    expect(noCapabilities.element("controls").hidden).toBe(true)
    expect(noCapabilities.element("fallback").hidden).toBe(false)
    expect(noCapabilities.element("fallback").textContent).toContain("Use the chat")
    expect(noCapabilities.element("refresh").disabled).toBe(true)
    expect(noCapabilities.timers.size).toBe(0)

    const noToken = mountView()
    await noToken.answerInitialize(true)
    await noToken.sendToolResult(snapshot())
    expect(noToken.element("graph").hidden).toBe(false)
    expect(noToken.element("diagram").textContent).toBe("graph text")
    expect(noToken.element("controls").hidden).toBe(true)
    expect(noToken.element("fallback").textContent).toContain("panel context")
    expect(noToken.element("refresh").disabled).toBe(true)
    expect(noToken.timers.size).toBe(0)

    await noToken.sendToolResult(snapshot(), "reconnected-token")
    expect(noToken.element("controls").hidden).toBe(false)
    expect(noToken.element("fallback").hidden).toBe(true)
    expect(noToken.timers.size).toBe(1)
  })

  it("ignores stale runs and revisions, recovers on re-init, and bounds error retries", async () => {
    const view = mountView()
    await view.answerInitialize(true)
    await view.sendToolResult(snapshot({ revision: 5 }), "panel-token")
    expect(view.element("run-line").textContent).toContain("revision 5")

    await view.sendToolResult(snapshot({ runID: "run_other", revision: 99 }), "panel-token")
    expect(view.element("run-line").textContent).toContain("run_1")
    await view.sendToolResult(snapshot({ revision: 4 }), "panel-token")
    expect(view.element("run-line").textContent).toContain("revision 5")
    await view.sendToolResult(snapshot({ revision: 6 }), "panel-token")
    expect(view.element("run-line").textContent).toContain("revision 6")

    for (let attempt = 0; attempt < 4; attempt += 1) {
      await view.fireTimer()
      const request = view.lastRequest("tools/call", "flowgraph_status")
      await view.respond(request.id, { content: [{ type: "text", text: "boom" }], isError: true })
    }
    expect(view.element("status").textContent).toBe("unavailable")
    expect(view.timers.size).toBe(0)
    view.element("refresh").click()
    await view.flush()
    expect(view.requests("tools/call", "flowgraph_status").length).toBeGreaterThan(1)
  })

  it("polls only while visible and non-terminal, stops on teardown, and gates human and permission controls", async () => {
    const view = mountView()
    await view.answerInitialize(true)
    const blocked = snapshot({
      revision: 3,
      status: "blocked",
      terminal: false,
      controls: { canPause: false, canResume: false, canCancel: true, canRespond: true, resumeRequiresConfirmation: false },
      blockers: [
        {
          type: "human_input",
          message: "waiting for a human decision on Approve",
          since: 1,
          nodeID: "approve",
          outcomes: ["approved", "rejected"],
          gateID: "fg_gate_1",
        },
      ],
      pendingPermissions: [
        { requestID: "perm_1", action: "shell", resources: ["git status"], message: "" },
      ],
    })
    await view.sendToolResult(blocked, "panel-token")
    expect(view.timers.size).toBe(1)
    view.document.visibilityState = "hidden"
    view.document.dispatch("visibilitychange")
    expect(view.timers.size).toBe(0)
    view.document.visibilityState = "visible"
    view.document.dispatch("visibilitychange")
    expect(view.timers.size).toBe(1)

    const blockerButtons = view.buttons(view.element("blockers"))
    const approve = blockerButtons.find((button) => button.textContent === "approved")!
    expect(approve).toBeTruthy()
    expect(view.element("identifiers-text").textContent).toContain("fg_gate_1")
    approve.click()
    await view.flush()
    const respondCall = view.lastRequest("tools/call")
    expect(respondCall.params).toMatchObject({
      name: APP_RESPOND_TOOL_NAME,
      arguments: {
        runID: "run_1",
        expectedRevision: 3,
        nodeID: "approve",
        gateID: "fg_gate_1",
        outcome: "approved",
      },
      _meta: { [APP_CONTEXT_META]: "panel-token" },
    })
    await view.respond(respondCall.id, resultFor({ status: "completed" }))
    const refresh = view.lastRequest("tools/call", "flowgraph_status")
    await view.respond(refresh.id, resultFor(snapshot({ revision: 4, terminal: true, status: "completed" })))
    expect(view.timers.size).toBe(0)

    await view.sendToolResult({ ...blocked, revision: 5 }, "panel-token")
    const permissionApprove = view.buttons(view.element("blockers"))
      .find((button) => button.textContent === "Approve once")!
    expect(permissionApprove).toBeTruthy()
    permissionApprove.click()
    await view.flush()
    const permissionCall = view.lastRequest("tools/call")
    expect(permissionCall.params).toMatchObject({
      name: APP_PERMISSION_TOOL_NAME,
      arguments: {
        runID: "run_1",
        expectedRevision: 5,
        requestID: "perm_1",
        decision: "approve-once",
      },
      _meta: { [APP_CONTEXT_META]: "panel-token" },
    })

    const teardownID = 9001
    await view.send({ jsonrpc: "2.0", id: teardownID, method: "ui/resource-teardown", params: {} })
    const reply = view.outbound.find((message) => message.id === teardownID)
    expect(reply).toEqual({ jsonrpc: "2.0", id: teardownID, result: {} })
    expect(view.timers.size).toBe(0)
    const count = view.outbound.length
    await view.sendToolResult(snapshot({ revision: 5 }), "panel-token")
    expect(view.outbound.length).toBe(count)
  })

  it("recovers when initialization fails and a later tool result provides the token", async () => {
    const view = mountView()
    const firstInit = view.lastRequest("ui/initialize")
    await view.send({ jsonrpc: "2.0", id: firstInit.id, error: { code: -32603, message: "host reconnecting" } })
    expect(view.element("status").textContent).toBe("unavailable")
    await view.sendToolResult(snapshot(), "panel-token")
    const retryInit = view.lastRequest("ui/initialize")
    expect(retryInit.id).not.toBe(firstInit.id)
    await view.answerInitialize(true)
    expect(view.element("status").textContent).toBe("running")
    expect(view.timers.size).toBe(1)
  })
})
