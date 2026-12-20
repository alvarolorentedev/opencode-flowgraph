import plugin from "@opencode/plugin"
import ui from "@opencode/ui"
import {
  activeSessionOf,
  childStepSummary,
  createFlowgraphRpc,
  directoryLabel,
  emptyRunPickerMessage,
  errorDetail,
  foreignGuiLine,
  graphControlTitle,
  harnessLines,
  harnessWarnings,
  jsonData,
  legacyReadOnlyPanelLine,
  listLocatedRuns,
  mermaidMarkdown,
  nodeDetail,
  nodeSession,
  nodeStateView,
  objectiveLabel,
  parseWorkflowCommand,
  readOnlyNoHostToast,
  readOnlyRun,
  requestID,
  runPickerSuffix,
  runPickerTitle,
  stepLabel,
  waitForRunSession,
  watchRunGraph,
  withTimeout,
  type FlowgraphRpcClient,
  type HarnessCapabilityState,
  type HttpMethod,
  type HttpSend,
  type LocatedRun,
  type RpcOptions,
  type RpcSend,
  type RunGraphNode,
  type RunGraphOutput,
} from "./model"

const TAB_ID = "graph"
const LOAD_TIMEOUT_MS = 10_000
const SESSION_WAIT_MS = 5_000

type ReadOnlyTarget = {
  /** Host session key (`server\nsession`): the panel that carries the read-only graph. */
  key: string
  directory: string
  runID: string
}

type ContextRef = {
  sessionId?: string
  serverId?: string
  directory?: string
}

type PanelState = {
  key: string
  serverId: string
  sessionId: string
  directory: string
  target?: ReadOnlyTarget
  generation: number
  loading: boolean
  error?: string
  graph?: RunGraphOutput
  runID?: string
  harness: HarnessCapabilityState
  refreshing: boolean
  expanded: Record<string, boolean>
  stopWatching?: () => void
}

export default plugin.defineWindow((ctx) => {
  const Sessions = ctx.GetService("Sessions")
  const Server = ctx.GetService("Server")
  const Servers = ctx.GetService("Servers")
  const Dialog = ctx.GetService("Dialog")
  const Toast = ctx.GetService("Toast")
  const Tabs = ctx.GetService("Tabs")
  const Layout = ctx.GetService("Layout")

  const changed = ctx.CreateSignal()
  let disposed = false
  let readOnlyTarget: ReadOnlyTarget | undefined
  let active: PanelState | undefined
  const knownDirectories = new Map<string, string>()

  function toast(description: string, variant: "default" | "success" | "error" = "default") {
    Toast.Show({ title: "Workflow", description, variant })
  }

  function toastError(cause: unknown, fallback: string) {
    toast(errorDetail(cause, fallback), "error")
  }

  function currentServerKey(): string | undefined {
    const routed = Sessions.Routed()
    if (routed?.serverId) return routed.serverId
    const current = Servers.Current()
    if (current) return current
    const servers = Servers.List()
    return (servers.find((server) => server.isLocal) ?? servers.find((server) => server.current) ?? servers[0])?.key
  }

  function findSessionOn(sessionId: string, serverId?: string): Session | null {
    if (serverId) {
      const direct = Sessions.Get(sessionId, serverId)
      if (direct) return direct
      return Sessions.List({ server: serverId }).find((session) => session.id === sessionId) ?? null
    }
    const routed = Sessions.Routed()
    if (routed?.id === sessionId) return routed
    return Sessions.Get(sessionId) ?? Sessions.List({ server: "*" }).find((session) => session.id === sessionId) ?? null
  }

  function findSession(sessionId: string): Session | null {
    return findSessionOn(sessionId)
  }

  function panelDirectory(sessionId: string, serverId: string, directory?: string): string {
    const session = findSessionOn(sessionId, serverId) ?? findSession(sessionId)
    return (
      session?.directory ||
      directory ||
      knownDirectories.get(`${serverId}\n${sessionId}`) ||
      ""
    )
  }

  function rpcFor(serverId: string): FlowgraphRpcClient {
    const send: RpcSend = (rpcId, method, input, options) => {
      const next: RpcOptions = { ...(options ?? {}) }
      if (next.server === undefined && serverId) next.server = serverId
      return Server.RpcAsync(rpcId, method, input, next)
    }
    return createFlowgraphRpc(send)
  }

  function requestFor(serverId: string): HttpSend {
    return (method: HttpMethod, path: string, body?: unknown, options?: RpcOptions) => {
      const next: RpcOptions = { ...(options ?? {}) }
      if (next.server === undefined && serverId) next.server = serverId
      return Server.RequestAsync(method, path, body ?? null, next)
    }
  }

  function rpcOptions(state: Pick<PanelState, "serverId" | "directory">): RpcOptions {
    return {
      ...(state.serverId ? { server: state.serverId } : {}),
      ...(state.directory ? { directory: state.directory } : {}),
    }
  }

  function contextFor(sessionId?: string): ContextRef {
    const session = sessionId ? findSession(sessionId) : Sessions.Routed()
    if (session) {
      return { sessionId: session.id, serverId: session.serverId || currentServerKey(), directory: session.directory }
    }
    return {
      ...(sessionId ? { sessionId } : {}),
      ...(currentServerKey() ? { serverId: currentServerKey() } : {}),
    }
  }

  function hostKey(serverId: string, sessionId: string): string {
    return `${serverId}\n${sessionId}`
  }

  async function resolveSessionRunID(sessionId: string, serverId: string): Promise<string | undefined> {
    try {
      const response = await requestFor(serverId)("GET", `/api/session/${Server.EncodeUri(sessionId)}`, null, {
        ...(serverId ? { server: serverId } : {}),
      })
      if (!response.ok) return undefined
      const info = jsonData(response)
      if (info === null || typeof info !== "object") return undefined
      const metadata = (info as { metadata?: unknown }).metadata
      if (metadata !== null && typeof metadata === "object") {
        const runID = (metadata as { runID?: unknown }).runID
        if (typeof runID === "string" && runID.length > 0) return runID
      }
    } catch {
      // The panel only follows workflow sessions; use the run picker otherwise.
    }
    return undefined
  }

  function stopWatcher(state: PanelState | undefined) {
    if (!state) return
    state.stopWatching?.()
    state.stopWatching = undefined
    state.generation += 1
  }

  function updateIfActive(state: PanelState) {
    if (!disposed && active === state) changed.Fire()
  }

  async function loadGraph(state: PanelState, runID: string, expectedGeneration: number): Promise<boolean> {
    try {
      const result = await rpcFor(state.serverId).getRunGraph({ runID }, rpcOptions(state))
      if (state.generation !== expectedGeneration) return false
      state.graph = result
      state.error = undefined
      updateIfActive(state)
      return true
    } catch (cause) {
      if (state.generation !== expectedGeneration) return false
      state.error = errorDetail(cause, "Unable to load the workflow graph")
      updateIfActive(state)
      return false
    }
  }

  async function refreshGraph(state: PanelState, runID: string) {
    if (state.refreshing) return
    const expected = state.generation
    state.refreshing = true
    try {
      await loadGraph(state, runID, expected)
    } finally {
      state.refreshing = false
    }
  }

  function startLoad(state: PanelState) {
    const current = ++state.generation
    state.loading = true
    state.error = undefined
    state.graph = undefined
    state.runID = undefined
    state.refreshing = false
    state.harness = { status: "loading" }

    const rpc = rpcFor(state.serverId)
    const options = rpcOptions(state)
    void rpc
      .harnessCapabilities(options)
      .then((capabilities) => {
        if (state.generation !== current) return
        state.harness = { status: "ready", capabilities }
        updateIfActive(state)
      })
      .catch(() => {
        if (state.generation !== current) return
        state.harness = { status: "error" }
        updateIfActive(state)
      })

    void (async () => {
      try {
        let runID = state.target?.runID
        if (!runID) {
          runID = await withTimeout(
            resolveSessionRunID(state.sessionId, state.serverId),
            LOAD_TIMEOUT_MS,
            "Workflow RPC timed out while resolving the run; is the plugin loaded on this server?",
          )
        }
        if (state.generation !== current) return
        if (!runID) {
          state.error = "This session is not a workflow run. Use Runs to choose one."
          return
        }
        state.runID = runID
        const loaded = await withTimeout(loadGraph(state, runID, current), LOAD_TIMEOUT_MS, "Workflow RPC timed out while loading the graph")
        if (state.generation !== current || !loaded) return
        state.stopWatching = watchRunGraph({
          runID,
          refresh: () => {
            void refreshGraph(state, runID)
          },
          subscribe: (listener) => {
            if (!state.serverId) return () => {}
            const connection = Server.OnEvent("rpc.flowgraph.runUpdated", { server: state.serverId }).Connect((event) => {
              const data = event.data
              const record = data !== null && typeof data === "object" ? (data as Record<string, unknown>) : undefined
              const nested = record?.data !== null && typeof record?.data === "object"
                ? (record.data as Record<string, unknown>)
                : undefined
              const eventRunID =
                typeof record?.runID === "string"
                  ? record.runID
                  : typeof nested?.runID === "string"
                    ? nested.runID
                    : undefined
              listener(eventRunID)
            })
            return () => connection.Disconnect()
          },
        })
      } catch (cause) {
        if (state.generation !== current) return
        state.error = errorDetail(cause, "Unable to load the workflow graph")
      } finally {
        if (state.generation === current) {
          state.loading = false
          updateIfActive(state)
        }
      }
    })()
  }

  function ensureActive(parts: {
    key: string
    serverId: string
    sessionId: string
    directory: string
    target?: ReadOnlyTarget
  }): PanelState {
    if (active && active.key === parts.key) return active
    stopWatcher(active)
    const state: PanelState = {
      ...parts,
      generation: 0,
      loading: true,
      harness: { status: "loading" },
      refreshing: false,
      expanded: {},
    }
    active = state
    startLoad(state)
    return state
  }

  function panelTarget(serverId: string, sessionId: string): ReadOnlyTarget | undefined {
    const key = hostKey(serverId, sessionId)
    return readOnlyTarget?.key === key ? readOnlyTarget : undefined
  }

  function panelKey(serverId: string, sessionId: string, target: ReadOnlyTarget | undefined, directory: string): string {
    return `${hostKey(serverId, sessionId)}\n${target?.runID ?? ""}\n${directory}`
  }

  function openSession(serverId: string, sessionId: string) {
    Tabs.Open({ ...(serverId ? { server: serverId } : {}), sessionId, focus: true })
  }

  function openRun(serverId: string, runSessionID: string, directory?: string) {
    readOnlyTarget = undefined
    if (directory) knownDirectories.set(`${serverId}\n${runSessionID}`, directory)
    changed.Fire()
    openSession(serverId, runSessionID)
    task.spawn(async () => {
      const deadline = Date.now() + SESSION_WAIT_MS
      while (!disposed && Date.now() < deadline) {
        if (findSessionOn(runSessionID, serverId)) break
        await task.wait(0.25)
      }
      if (!disposed) Layout.OpenPanel(TAB_ID, { sessionId: runSessionID })
    })
  }

  async function pickRun(context?: ContextRef) {
    const session = context?.sessionId ? findSession(context.sessionId) : Sessions.Routed()
    const serverId = context?.serverId ?? session?.serverId ?? currentServerKey()
    if (!serverId) {
      toast("No server is reachable.", "error")
      return
    }
    const directory = context?.directory ?? session?.directory
    const rpc = rpcFor(serverId)
    const request = requestFor(serverId)
    try {
      const result = await listLocatedRuns({
        request,
        rpc,
        currentDirectory: directory,
        ...(serverId ? { server: serverId } : {}),
      })
      if (result.runs.length === 0) {
        toast(emptyRunPickerMessage(result.unavailable.length))
        return
      }
      const picked = await Dialog.SelectAsync({
        title: runPickerTitle(result.unavailable.length),
        placeholder: "Search runs",
        options: result.runs.map((item: LocatedRun, index: number) => ({
          value: String(index),
          label: `${item.run.workflowID} · ${item.run.status}${runPickerSuffix(item.run)}`,
          description: `${directoryLabel(item.directory)} · ${objectiveLabel(item.run.objective)}`,
        })),
      })
      if (picked === null || picked === undefined) return
      const index = Number(picked)
      const selected = Number.isInteger(index) ? result.runs[index] : undefined
      if (!selected) return
      if (readOnlyRun(selected.run)) {
        const host = context?.sessionId ? findSession(context.sessionId) : Sessions.Routed()
        if (!host) {
          toast(readOnlyNoHostToast)
          return
        }
        const hostServer = host.serverId || context?.serverId || currentServerKey() || ""
        readOnlyTarget = {
          key: hostKey(hostServer, host.id),
          directory: selected.directory,
          runID: selected.run.runID,
        }
        changed.Fire()
        Layout.OpenPanel(TAB_ID, { sessionId: host.id })
        return
      }
      readOnlyTarget = undefined
      changed.Fire()
      const runSessionID =
        selected.run.runSessionID ??
        (await waitForRunSession(rpc, selected.directory, selected.run.runID, { server: serverId }))
      if (!runSessionID) {
        toast("The workflow run has no session yet.", "error")
        return
      }
      openRun(serverId, runSessionID, selected.directory)
    } catch (cause) {
      toastError(cause, "Unable to list workflow runs")
    }
  }

  async function open(sessionId?: string) {
    const session = sessionId ? findSession(sessionId) : Sessions.Routed()
    if (!session) {
      await pickRun(sessionId ? { sessionId } : undefined)
      return
    }
    const serverId = session.serverId || currentServerKey() || ""
    let runID: string | undefined
    try {
      runID = await resolveSessionRunID(session.id, serverId)
    } catch {
      // Not a workflow session; offer the run picker.
    }
    if (runID) {
      readOnlyTarget = undefined
      changed.Fire()
      Layout.OpenPanel(TAB_ID, { sessionId: session.id })
      return
    }
    await pickRun({ sessionId: session.id, serverId, directory: session.directory })
  }

  async function pickWorkflow(context?: ContextRef): Promise<string | undefined> {
    const session = context?.sessionId ? findSession(context.sessionId) : Sessions.Routed()
    if (!session) {
      toast("Open a session before starting a workflow.")
      return undefined
    }
    const serverId = session.serverId || context?.serverId || currentServerKey() || ""
    const directory = session.directory || context?.directory || ""
    try {
      const result = await rpcFor(serverId).listWorkflows({
        ...(serverId ? { server: serverId } : {}),
        ...(directory ? { directory } : {}),
      })
      if (result.workflows.length === 0) {
        toast(`No workflows found in ${result.directory}`)
        return undefined
      }
      const selected = await Dialog.SelectAsync({
        title: "Start workflow",
        placeholder: "Search workflows",
        options: result.workflows.map((workflow) => {
          const description = workflow.description ?? (workflow.valid ? undefined : workflow.errors[0]?.message)
          return {
            value: workflow.id,
            label: workflow.id,
            ...(description ? { description } : {}),
          }
        }),
      })
      return selected ?? undefined
    } catch (cause) {
      toastError(cause, "Unable to list workflows")
      return undefined
    }
  }

  async function start(context: ContextRef | undefined, workflowID: string, objective: string) {
    const session = context?.sessionId ? findSession(context.sessionId) : Sessions.Routed()
    if (!session) {
      toast("Open a session before starting a workflow.")
      return
    }
    const serverId = session.serverId || context?.serverId || currentServerKey() || ""
    const directory = session.directory || context?.directory || ""
    const rpc = rpcFor(serverId)
    const options: RpcOptions = {
      ...(serverId ? { server: serverId } : {}),
      ...(directory ? { directory } : {}),
    }
    try {
      const run = await rpc.startRun(
        { workflowID, objective, requestID: requestID() },
        options,
      )
      toast(`Started ${workflowID} (${run.runID})`, "success")
      const runSessionID = await waitForRunSession(rpc, directory, run.runID, { server: serverId })
      if (runSessionID) openRun(serverId, runSessionID, directory)
      else toast("Workflow started, but its session is not ready yet.")
    } catch (cause) {
      toastError(cause, "Unable to start workflow")
    }
  }

  async function runCommand(input?: string) {
    const command = parseWorkflowCommand(input)
    const context = contextFor()
    if (command.type === "graph") {
      await open()
      return
    }
    if (command.type === "runs") {
      await pickRun(context)
      return
    }

    const workflowID = command.type === "run" && command.workflowID ? command.workflowID : await pickWorkflow(context)
    if (!workflowID) return

    const objective =
      command.type === "run" && command.objective
        ? command.objective
        : await Dialog.PromptAsync({
            title: `Objective for ${workflowID}`,
            placeholder: "What should the workflow do?",
          })
    if (!objective) return

    await start(context, workflowID, objective)
  }

  async function pause(state: PanelState) {
    const value = state.graph
    if (!value || readOnlyRun(value)) return
    try {
      await rpcFor(state.serverId).pauseRun(
        { runID: value.runID, requestID: requestID(), expectedRevision: value.revision },
        rpcOptions(state),
      )
      if (state.runID) void refreshGraph(state, state.runID)
    } catch (cause) {
      toastError(cause, "Pause failed")
    }
  }

  async function resume(state: PanelState) {
    const value = state.graph
    if (!value || readOnlyRun(value)) return
    const confirm = value.controls.resumeRequiresConfirmation
    if (confirm) {
      const ok = await Dialog.ConfirmAsync({
        title: "Retry ambiguous workflow steps?",
        body: "Retrying ambiguous steps may repeat work.",
        confirmLabel: "Retry",
        cancelLabel: "Cancel",
      })
      if (!ok) return
    }
    try {
      await rpcFor(state.serverId).resumeRun(
        {
          runID: value.runID,
          requestID: requestID(),
          expectedRevision: value.revision,
          confirmRetry: confirm,
        },
        rpcOptions(state),
      )
      if (state.runID) void refreshGraph(state, state.runID)
    } catch (cause) {
      toastError(cause, "Resume failed")
    }
  }

  async function respond(state: PanelState) {
    const value = state.graph
    if (!value || readOnlyRun(value)) return
    const blockers = (value.blockers ?? []).filter(
      (blocker) => blocker.type === "human_input" && blocker.nodeID !== undefined,
    )
    if (blockers.length === 0) return
    let blocker = blockers[0]!
    if (blockers.length > 1) {
      const nodeID = await Dialog.SelectAsync({
        title: "Human steps",
        options: blockers.map((item) => ({
          label: item.nodeID!,
          description: item.message,
          value: item.nodeID!,
        })),
      })
      if (!nodeID) return
      blocker = blockers.find((item) => item.nodeID === nodeID)!
    }
    const outcomes = blocker.outcomes ?? []
    if (outcomes.length === 0) {
      toast(`No outcomes declared for ${blocker.nodeID}`, "error")
      return
    }
    const outcome =
      outcomes.length === 1
        ? outcomes[0]!
        : await Dialog.SelectAsync({
            title: `Decide ${blocker.nodeID}`,
            options: outcomes.map((value) => ({ label: value, value })),
          })
    if (!outcome) return
    const feedback = await Dialog.PromptAsync({
      title: "Feedback for the next node (optional)",
      placeholder: "What should the next node know?",
    })
    try {
      await rpcFor(state.serverId).respondRun(
        {
          runID: value.runID,
          requestID: requestID(),
          expectedRevision: value.revision,
          nodeID: blocker.nodeID!,
          outcome,
          ...(feedback?.trim() ? { feedback: feedback.trim() } : {}),
        },
        rpcOptions(state),
      )
      if (state.runID) void refreshGraph(state, state.runID)
    } catch (cause) {
      toastError(cause, "Human decision failed")
    }
  }

  async function cancel(state: PanelState) {
    const value = state.graph
    if (!value || readOnlyRun(value)) return
    const ok = await Dialog.ConfirmAsync({
      title: "Cancel workflow run?",
      body: "Active sessions will receive an interrupt request.",
      confirmLabel: "Cancel run",
      cancelLabel: "Keep running",
      destructive: true,
    })
    if (!ok) return
    try {
      await rpcFor(state.serverId).cancelRun(
        { runID: value.runID, requestID: requestID(), expectedRevision: value.revision },
        rpcOptions(state),
      )
      if (state.runID) void refreshGraph(state, state.runID)
    } catch (cause) {
      toastError(cause, "Cancel failed")
    }
  }

  function warningLine(text: string, key: string): UiNode {
    return ui.text(text, { key, size: 11, color: "status-warning", wrap: true, w: "full" })
  }

  function mutedLine(text: string, key: string): UiNode {
    return ui.text(text, { key, size: 11, color: "text-weak", wrap: true, w: "full" })
  }

  function renderNode(view: View, state: PanelState, value: RunGraphOutput, node: RunGraphNode): UiNode {
    const locked = readOnlyRun(value)
    const stateView = nodeStateView(node)
    const sessionID = nodeSession(node)
    const targetNote = sessionID ? (locked ? "Read-only" : "Open session") : locked ? "Read-only" : "No session yet"
    const rowProps: UiBoxProps = {
      key: `node-${node.nodeID}`,
      w: "full",
      gap: 8,
      px: 8,
      py: 6,
      align: "center" as const,
      radius: 6,
      fill: "surface-1",
      ...(locked
        ? {}
        : {
            role: "button" as const,
            focusable: true,
            hover: "surface-hover" as const,
            cursor: "pointer" as const,
            label: `${node.label}: ${stateView.label}`,
            onPress: view.Handler(() => {
              if (!sessionID) {
                toast(
                  value.status === "failed"
                    ? `Node "${node.label}" has no session: the run failed before it started.`
                    : `Node "${node.label}" has no session yet.`,
                )
                return
              }
              openSession(state.serverId, sessionID)
            }),
          }),
    }
    const children: UiNode[] = [
      ui.badge({ key: `badge-${node.nodeID}`, text: stateView.label, variant: stateView.variant }),
      ui.col({ key: `body-${node.nodeID}`, grow: 1, minW: 0, gap: 1 }, [
        ui.text(node.label, { key: `label-${node.nodeID}`, size: 12, weight: "semibold", color: "text-strong", wrap: true }),
        ui.text(nodeDetail(node), { key: `detail-${node.nodeID}`, size: 11, color: "text-weak", wrap: true }),
      ]),
      ui.text(targetNote, { key: `action-${node.nodeID}`, size: 11, color: "text-weaker", noWrap: true }),
    ]
    return ui.row(rowProps, children)
  }

  function renderChildSteps(view: View, state: PanelState, value: RunGraphOutput, node: RunGraphNode): UiNode | null {
    const childSteps = node.childSteps
    if (!childSteps || childSteps.length === 0) return null
    const locked = readOnlyRun(value)
    const open = state.expanded[node.nodeID] === true
    const help = graphControlTitle(value)
    return ui.collapsible(
      {
        key: `children-${node.nodeID}`,
        title: childStepSummary(node),
        open,
        size: "small",
        onToggle: view.Handler((event) => {
          state.expanded[node.nodeID] = event.open === true
          changed.Fire()
        }),
      },
      [
        ui.row({ key: `child-actions-${node.nodeID}`, w: "full", gap: 6, wrap: true, pt: 4 }, [
          ...childSteps.map((step) =>
            ui.button({
              key: `step-${step.stepID}`,
              text: stepLabel(step),
              size: "small",
              variant: "outline",
              disabled: locked,
              help,
              onPress: view.Handler(() => {
                openSession(state.serverId, step.sessionID)
              }),
            }),
          ),
        ]),
      ],
    )
  }

  function renderPanel(view: View, props: PanelProps): UiNode | null {
    const found = findSession(props.sessionId)
    const serverId = found?.serverId ?? currentServerKey() ?? ""
    const target = panelTarget(serverId, props.sessionId)
    const directory = target?.directory ?? panelDirectory(props.sessionId, serverId, props.directory)
    const key = panelKey(serverId, props.sessionId, target, directory)
    const state = ensureActive({
      key,
      serverId,
      sessionId: props.sessionId,
      directory,
      ...(target ? { target } : {}),
    })

    return view.Memo("flowgraph-panel", `${state.key}:${changed.Version()}:${props.sessionId}:${props.width}:${props.height}`, () => {
      const value = state.graph
      const locked = value ? readOnlyRun(value) : false
      const children: UiNode[] = []

      if (state.error) {
        children.push(
          ui.text(state.error, { key: "error", size: 12, color: "status-danger", wrap: true, w: "full", role: "alert" }),
        )
      }

      if (!value) {
        const message = state.loading
          ? "Loading workflow graph…"
          : state.error
            ? ""
            : "No workflow run selected."
        if (message) children.push(mutedLine(message, "empty"))
        children.push(
          ui.row({ key: "empty-actions", w: "full", gap: 6, wrap: true, align: "center" }, [
            ui.button({
              key: "pick-run",
              text: "Runs",
              size: "small",
              variant: "outline",
              onPress: view.Handler(() => {
                const hostDirectory = findSessionOn(state.sessionId, state.serverId)?.directory ?? state.directory
                void pickRun({
                  sessionId: state.sessionId,
                  serverId: state.serverId,
                  ...(hostDirectory ? { directory: hostDirectory } : {}),
                })
              }),
            }),
          ]),
        )
        return ui.col(
          { key: "panel", w: "full", h: "full", minH: 0, pad: 12, gap: 10, scrollY: true, fill: "bg-base" },
          children,
        )
      }

      const completed = value.nodes.filter((node) => node.state === "completed").length
      const headerChildren: UiNode[] = [
        ui.text(
          `Inspecting ${value.workflowID} · ${value.status} · ${completed}/${value.nodes.length} nodes`,
          { key: "title", size: 13, weight: "semibold", color: "text-strong", wrap: true, w: "full" },
        ),
        mutedLine(
          `Run ${value.runID} · ${state.directory} · revision ${value.revision}`,
          "run-meta",
        ),
        mutedLine(
          `Current node: ${value.activeNode ?? value.currentNode ?? "none"}`,
          "current-node",
        ),
      ]

      for (const [index, line] of harnessLines(state.harness).entries()) {
        headerChildren.push(mutedLine(line, `harness-${index}`))
      }
      for (const [index, line] of harnessWarnings(state.harness).entries()) {
        headerChildren.push(warningLine(line, `harness-warning-${index}`))
      }
      if (value.harness !== undefined) {
        headerChildren.push(warningLine(foreignGuiLine(value.harness.id), "foreign-harness"))
      } else if (value.readOnly === true) {
        headerChildren.push(warningLine(legacyReadOnlyPanelLine, "legacy-read-only"))
      }
      const blockers = value.blockers ?? (value.blocker ? [value.blocker] : [])
      for (const [index, blocker] of blockers.entries()) {
        headerChildren.push(warningLine(`Blocked: ${blocker.message}`, `blocker-${index}`))
      }
      if (value.failure) {
        headerChildren.push(
          ui.text(
            `Failed: ${value.failure.code} — ${value.failure.message}` +
              (value.failure.nodeID
                ? ` (${value.failure.nodeID}${value.failure.stepID ? ` / ${value.failure.stepID}` : ""})`
                : ""),
            { key: "failure", size: 11, color: "status-danger", wrap: true, w: "full" },
          ),
        )
      }
      if (value.pendingPermissions.length > 0) {
        headerChildren.push(
          warningLine(
            `Waiting for ${value.pendingPermissions.length} native permission request(s)`,
            "pending-permissions",
          ),
        )
      }
      children.push(ui.col({ key: "header", w: "full", gap: 2 }, headerChildren))

      const help = graphControlTitle(value)
      const activeSession = activeSessionOf(value)
      children.push(
        ui.row({ key: "actions", w: "full", gap: 6, wrap: true, align: "center" }, [
          ui.button({
            key: "pick-run",
            text: "Runs",
            size: "small",
            variant: "outline",
            onPress: view.Handler(() => {
              const hostDirectory = findSessionOn(state.sessionId, state.serverId)?.directory ?? state.directory
              void pickRun({
                sessionId: state.sessionId,
                serverId: state.serverId,
                ...(hostDirectory ? { directory: hostDirectory } : {}),
              })
            }),
          }),
          ui.button({
            key: "open-active",
            text: "Open active session",
            size: "small",
            variant: "outline",
            disabled: !activeSession || locked,
            help,
            onPress: view.Handler(() => {
              if (activeSession && !locked) openSession(state.serverId, activeSession)
            }),
          }),
          ui.button({
            key: "pause",
            text: "Pause",
            size: "small",
            variant: "outline",
            disabled: !value.controls.canPause || locked,
            help,
            onPress: view.Handler(() => {
              void pause(state)
            }),
          }),
          ui.button({
            key: "resume",
            text: "Resume",
            size: "small",
            variant: "outline",
            disabled: !value.controls.canResume || locked,
            help,
            onPress: view.Handler(() => {
              void resume(state)
            }),
          }),
          ui.button({
            key: "respond",
            text: "Respond",
            size: "small",
            variant: "outline",
            disabled: !value.controls.canRespond || locked,
            help,
            onPress: view.Handler(() => {
              void respond(state)
            }),
          }),
          ui.button({
            key: "cancel",
            text: "Cancel",
            size: "small",
            variant: "outline",
            disabled: !value.controls.canCancel || locked,
            help,
            onPress: view.Handler(() => {
              void cancel(state)
            }),
          }),
        ]),
      )

      children.push(
        ui.frame(
          {
            key: "graph-frame",
            w: "full",
            minH: 140,
            pad: 12,
            gap: 8,
            radius: 6,
            fill: "surface-1",
            border: "border-weak",
            borderWidth: 1,
          },
          [
            ui.text("Workflow graph", { key: "graph-title", size: 12, weight: "semibold", color: "text-weak" }),
            ui.markdown({
              key: "mermaid",
              source: mermaidMarkdown(value),
              w: "full",
              selectable: true,
            }),
          ],
        ),
      )

      if (value.nodes.length > 0) {
        const nodeChildren: UiNode[] = [
          ui.text("Nodes", { key: "nodes-title", size: 12, weight: "semibold", color: "text-weak" }),
        ]
        for (const node of value.nodes) {
          nodeChildren.push(renderNode(view, state, value, node))
          const childSteps = renderChildSteps(view, state, value, node)
          if (childSteps) nodeChildren.push(childSteps)
        }
        children.push(ui.col({ key: "nodes", w: "full", gap: 6 }, nodeChildren))
      }

      if (!locked) {
        children.push(mutedLine("Click a node to open its native session.", "node-hint"))
      }

      return ui.col(
        { key: "panel", w: "full", h: "full", minH: 0, pad: 12, gap: 10, scrollY: true, fill: "bg-base" },
        children,
      )
    })
  }

  ctx.Disposing.Connect(() => {
    disposed = true
    stopWatcher(active)
    active = undefined
  })

  ctx.AddCommand({
    id: "graph",
    title: "Workflow",
    description: "Open the graph, list workflows, or start a run",
    group: "Workflow",
    slash: { name: "flowgraph", arguments: true },
    run: (input) => {
      void runCommand(input).catch((cause) => toastError(cause, "Workflow command failed"))
    },
  })

  ctx.AddMenuItem({
    menu: "session.panel",
    id: "graph",
    title: "Workflow graph",
    keybind: `${ctx.id}.graph`,
    opened: (sessionId) => Layout.PanelState(TAB_ID, sessionId) !== "closed",
    run: (sessionId) => {
      void open(sessionId).catch((cause) => toastError(cause, "Unable to open workflow graph"))
    },
  })

  ctx.AddPanel({
    id: TAB_ID,
    title: "Workflow graph",
    fallback: true,
    mobile: { title: "Workflow", order: 50, kind: "menu" },
    render: (view, props) => renderPanel(view, props),
    onClose: (props) => {
      const found = findSession(props.sessionId)
      const serverId = found?.serverId ?? currentServerKey() ?? ""
      const key = hostKey(serverId, props.sessionId)
      if (readOnlyTarget?.key === key) {
        readOnlyTarget = undefined
        changed.Fire()
      }
      if (active && active.sessionId === props.sessionId && active.serverId === serverId) {
        stopWatcher(active)
        active = undefined
      }
    },
  })
})
