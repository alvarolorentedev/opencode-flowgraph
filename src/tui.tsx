/** @jsxImportSource @opentui/solid */
import { createSignal, onCleanup, onMount } from "solid-js"
import { Plugin, usePlugin } from "@opencode/plugin/tui"
import type { PanelInput, Route } from "@opencode/plugin/tui/context"
import type { RpcClient } from "@opencode/client/promise"
import { FlowgraphRpc, type FlowgraphRpcDefinition } from "./rpc.js"
import type { RunGraphOutput, RunGraphNode, WorkflowSummaryView } from "./contract.js"
import type { RunStatus } from "./state/types.js"
import { parseWorkflowCommand } from "./command.js"
import { listLocatedRuns, waitForRunSession, watchRunGraph, type LocatedRun } from "./ui/runs.js"
import { leavePageDestination } from "./ui/navigation.js"
import { errorDetail } from "./util/redact.js"
import { withTimeout } from "./util/timeout.js"
import { PLUGIN_VERSION } from "./version.js"
import { renderRunGraphDiagram, type GraphTone } from "./ui/graph.js"
import { terminalLabel } from "./workflow/graph.js"
import {
  foreignControlToast,
  foreignPanelLine,
  foreignSessionToast,
  harnessLines,
  harnessWarnings,
  legacyReadOnlyPanelLine,
  legacyReadOnlyToast,
  readOnlyRun,
  runSuffix,
  type HarnessCapabilityState,
} from "./ui/harness.js"

const PANEL = "flowgraph.graph"
const PAGE = "workflow"

type FlowgraphRpcClient = RpcClient<FlowgraphRpcDefinition>

type GraphSource = {
  rpc: FlowgraphRpcClient
  directory: string
  runID: string
}

function requestID(): string {
  return `tui-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
}

function nodeMarker(node: RunGraphNode): string {
  if (node.state === "completed" && node.routedBack === true) return "✗"
  switch (node.state) {
    case "active":
      return "▶"
    case "completed":
      return "✓"
    case "failed":
      return "✗"
    case "paused":
      return "⏸"
    default:
      return "○"
  }
}

function statusMarker(status: RunStatus): string {
  switch (status) {
    case "running":
      return "▶"
    case "pausing":
    case "paused":
      return "⏸"
    case "blocked":
      return "!"
    case "completed":
      return "✓"
    case "failed":
      return "✗"
    default:
      return "×"
  }
}

function directoryLabel(directory: string): string {
  return directory.split(/[\\/]/u).filter(Boolean).at(-1) ?? directory
}

function objectiveLabel(objective: string): string {
  const line = objective.replace(/\s+/gu, " ").trim()
  return line.length > 64 ? `${line.slice(0, 61)}…` : line
}

function WorkflowGraph(props: {
  id: string
  source: () => GraphSource | undefined
  active?: () => boolean
  onRefresh?: () => void
  width: () => number
  maxLines: () => number
  harness?: boolean
}) {
  const context = usePlugin()
  const [pulse, setPulse] = createSignal(false)
  const [harness, setHarness] = createSignal<HarnessCapabilityState>({ status: "loading" })
  const [state, update] = context.storage.memory(`flowgraph.graph.${props.id}`, {
    initial: {
      graph: null as RunGraphOutput | null,
      sourceKey: null as string | null,
      error: null as string | null,
      loading: true,
    },
  })
  const graph = () => state.graph
  const error = () => state.error
  const loading = () => state.loading
  const rerender = () => context.renderer.requestRender()
  const setGraph = (value: RunGraphOutput | null) => {
    update((draft) => void (draft.graph = value))
    rerender()
  }
  const setError = (value: string | null) => {
    update((draft) => void (draft.error = value))
    rerender()
  }
  const setLoading = (value: boolean) => {
    update((draft) => void (draft.loading = value))
    rerender()
  }

  const foreign = () => graph()?.harness
  const readOnly = () => readOnlyRun(graph() ?? {})
  const toast = (message: string) => context.ui.toast.show({ message, variant: "warning" })
  const blockControl = (): boolean => {
    if (!foreign() && !readOnly()) return false
    toast(foreign() ? foreignControlToast(foreign()!.id) : legacyReadOnlyToast)
    return true
  }
  const blockSession = (): boolean => {
    if (!foreign() && !readOnly()) return false
    toast(foreign() ? foreignSessionToast(foreign()!.id) : legacyReadOnlyToast)
    return true
  }

  let generation = 0
  let stopWatching: (() => void) | undefined

  const load = async (source: GraphSource, current: number): Promise<boolean> => {
    try {
      const result = await withTimeout(
        source.rpc.getRunGraph({ runID: source.runID }, { location: { directory: source.directory } }),
        10_000,
        "Workflow RPC timed out while loading the graph",
      )
      if (current !== generation) return false
      const key = `${source.directory}\u0000${source.runID}`
      const previous = state.graph
      update((draft) => {
        draft.graph = result
        draft.sourceKey = key
        draft.error = null
      })
      rerender()
      // The npm-installed TUI does not repaint plugin-owned signal updates; remount the panel so the host renders the stored snapshot.
      if (
        props.id === "panel" &&
        (!previous ||
          previous.revision !== result.revision ||
          previous.status !== result.status ||
          previous.activeNode !== result.activeNode)
      ) {
        context.ui.panel.close()
        setTimeout(() => context.ui.panel.open(PANEL), 20)
      }
      return true
    } catch (cause) {
      if (current !== generation) return false
      setError(errorDetail(cause, "Unable to load the workflow graph"))
      return false
    }
  }

  let startedKey: string | undefined

  const refreshSource = () => {
    const source = props.source()
    const key = source ? `${source.directory}\u0000${source.runID}` : ""
    if (key === startedKey) return
    startedKey = key
    void start(source)
  }

  const start = async (source: GraphSource | undefined) => {
    const current = ++generation
    stopWatching?.()
    stopWatching = undefined
    setGraph(null)
    setError(null)
    setHarness({ status: "loading" })
    setLoading(source !== undefined)
    if (!source) return

    void source.rpc
      .harnessCapabilities(undefined, { location: { directory: source.directory } })
      .then((capabilities) => {
        if (current === generation) setHarness({ status: "ready", capabilities })
      })
      .catch(() => {
        if (current === generation) setHarness({ status: "error" })
      })

    try {
      const capabilities = await withTimeout(
        source.rpc.capabilities(undefined, { location: { directory: source.directory } }),
        5_000,
        "Workflow RPC unavailable on this server; is the flowgraph plugin loaded?",
      )
      if (current !== generation) return
      if (capabilities.plugin.version !== PLUGIN_VERSION) {
        setError(
          `TUI plugin ${PLUGIN_VERSION} is connected to server plugin ${capabilities.plugin.version}. ` +
            `Restart OpenCode so both parts load the same version.`,
        )
        return
      }

      const loaded = await load(source, current)
      if (current !== generation || !loaded) return
      stopWatching = watchRunGraph(source.rpc, source.runID, () => void load(source, current))
    } catch (cause) {
      if (current === generation) setError(errorDetail(cause, "Unable to load the workflow graph"))
    } finally {
      if (current === generation) setLoading(false)
    }
  }

  onMount(() => {
    const source = props.source()
    const key = source ? `${source.directory}\u0000${source.runID}` : ""
    if (source && state.graph && state.sourceKey === key) {
      startedKey = key
      const current = ++generation
      stopWatching = watchRunGraph(source.rpc, source.runID, () => void load(source, current))
      return
    }
    refreshSource()
    const poll = setInterval(refreshSource, 1_000)
    onCleanup(() => clearInterval(poll))
  })

  onMount(() => {
    const pulseTimer = setInterval(() => {
      if (!state.graph?.activeNode || !(props.active?.() ?? true)) return
      setPulse((value) => !value)
      context.renderer.requestRender()
    }, 800)
    onCleanup(() => clearInterval(pulseTimer))
  })

  onCleanup(() => {
    generation += 1
    stopWatching?.()
  })

  const activeSession = () => {
    const current = graph()
    if (!current?.activeNode) return undefined
    return current.activeSteps?.[0]?.sessionID ?? current.nodes.find((node) => node.nodeID === current.activeNode)?.sessionIDs.at(-1)
  }

  const openActive = () => {
    if (blockSession()) return
    const sessionID = activeSession()
    if (!sessionID) {
      context.ui.toast.show({ message: "No active workflow session", variant: "warning" })
      return
    }
    context.ui.router.navigate({ type: "session", sessionID })
  }

  const pickSession = async () => {
    if (blockSession()) return
    const current = graph()
    if (!current) return
    const options = current.nodes.flatMap((node) => node.childSteps
      ? node.childSteps.map((step) => ({
          title: `${node.label} / ${step.callPath?.slice(1).concat(step.nodeID).join(" / ") ?? step.nodeID}`,
          description: `${step.workflowID} · step ${step.seq} · ${step.status}`,
          value: step.sessionID,
        }))
      : node.sessionIDs.map((value, index) => ({ title: node.label, description: `Session ${index + 1}`, value })))
    if (options.length === 0) return
    const sessionID = await context.ui.dialog.select<string>({ title: "Workflow sessions", options })
    if (sessionID) context.ui.router.navigate({ type: "session", sessionID })
  }

  const pause = async () => {
    if (blockControl()) return
    const current = graph()
    const source = props.source()
    if (!current || !source) return
    try {
      await source.rpc.pauseRun(
        { runID: current.runID, requestID: requestID(), expectedRevision: current.revision },
        { location: { directory: source.directory } },
      )
    } catch (cause) {
      context.ui.toast.show({ message: errorDetail(cause, "Pause failed"), variant: "error" })
    }
  }

  const resume = async () => {
    if (blockControl()) return
    const current = graph()
    const source = props.source()
    if (!current || !source) return
    const confirm = current.controls.resumeRequiresConfirmation
    if (confirm) {
      const ok = await context.ui.dialog.confirm({
        title: "Retry ambiguous workflow steps?",
        message: "Retrying ambiguous steps may repeat work.",
        label: { confirm: "Retry", cancel: "Cancel" },
      })
      if (!ok) return
    }
    try {
      await source.rpc.resumeRun(
        { runID: current.runID, requestID: requestID(), expectedRevision: current.revision, confirmRetry: confirm },
        { location: { directory: source.directory } },
      )
    } catch (cause) {
      context.ui.toast.show({ message: errorDetail(cause, "Resume failed"), variant: "error" })
    }
  }

  const respond = async () => {
    if (blockControl()) return
    const current = graph()
    const source = props.source()
    if (!current || !source) return
    const blockers = (current.blockers ?? [])
      .filter((blocker) => blocker.type === "human_input" && blocker.nodeID !== undefined)
    if (blockers.length === 0) return
    let blocker = blockers[0]!
    if (blockers.length > 1) {
      const nodeID = await context.ui.dialog.select<string>({
        title: "Human steps",
        options: blockers.map((item) => ({
          title: item.nodeID!,
          description: item.message,
          value: item.nodeID!,
        })),
      })
      if (!nodeID) return
      blocker = blockers.find((item) => item.nodeID === nodeID)!
    }
    const outcomes = blocker.outcomes ?? []
    if (outcomes.length === 0) {
      context.ui.toast.show({ message: `No outcomes declared for ${blocker.nodeID}`, variant: "warning" })
      return
    }
    const outcome = outcomes.length === 1
      ? outcomes[0]!
      : await context.ui.dialog.select<string>({
          title: `Decide ${blocker.nodeID}`,
          options: outcomes.map((value) => ({ title: value, value })),
        })
    if (!outcome) return
    const feedback = await context.ui.dialog.prompt({
      title: "Feedback for the next node (optional)",
      placeholder: "What should the next node know?",
    })
    try {
      await source.rpc.respondRun(
        {
          runID: current.runID,
          requestID: requestID(),
          expectedRevision: current.revision,
          nodeID: blocker.nodeID!,
          outcome,
          ...(feedback?.trim() ? { feedback: feedback.trim() } : {}),
        },
        { location: { directory: source.directory } },
      )
    } catch (cause) {
      context.ui.toast.show({ message: errorDetail(cause, "Human decision failed"), variant: "error" })
    }
  }

  const cancel = async () => {
    if (blockControl()) return
    const current = graph()
    const source = props.source()
    if (!current || !source) return
    const ok = await context.ui.dialog.confirm({
      title: "Cancel workflow run?",
      message: "Active sessions will receive an interrupt request.",
      label: { confirm: "Cancel run", cancel: "Keep running" },
    })
    if (!ok) return
    try {
      await source.rpc.cancelRun(
        { runID: current.runID, requestID: requestID(), expectedRevision: current.revision },
        { location: { directory: source.directory } },
      )
    } catch (cause) {
      context.ui.toast.show({ message: errorDetail(cause, "Cancel failed"), variant: "error" })
    }
  }

  context.keymap.layer(() => ({
    mode: "global",
    priority: 20,
    enabled: () => props.active?.() ?? true,
    commands: [
      {
        id: `flowgraph.${props.id}.refresh`,
        title: "Refresh workflow graph",
        bind: "r",
        run: () => {
          void start(props.source())
          props.onRefresh?.()
        },
      },
      {
        id: `flowgraph.${props.id}.open`,
        title: "Open active workflow session",
        bind: "enter",
        run: openActive,
      },
      {
        id: `flowgraph.${props.id}.toggle`,
        title: "Pause, resume, or answer a human step",
        bind: "p",
        run: () => {
          const current = graph()
          if (!current) return
          if (current.controls.canRespond) void respond()
          else if (current.controls.canResume) void resume()
          else if (current.controls.canPause) void pause()
        },
      },
      {
        id: `flowgraph.${props.id}.sessions`,
        title: "Choose a workflow session",
        bind: "s",
        run: () => void pickSession(),
      },
      {
        id: `flowgraph.${props.id}.resume`,
        title: "Resume, retry, or answer a human step",
        bind: "u",
        run: () => {
          if (blockControl()) return
          const current = graph()
          if (current?.controls.canRespond) void respond()
          else if (current?.controls.canResume) void resume()
        },
      },
      {
        id: `flowgraph.${props.id}.cancel`,
        title: "Cancel workflow run",
        bind: "c",
        run: () => void cancel(),
      },
    ],
  }))

  const color = (node: RunGraphNode) => {
    if (node.state === "completed" && node.routedBack === true) return context.theme.text.feedback.error.base
    switch (node.state) {
      case "active":
        return context.theme.text.feedback.warning.base
      case "completed":
        return context.theme.text.feedback.success.base
      case "failed":
        return context.theme.text.feedback.error.base
      case "paused":
        return context.theme.text.feedback.warning.base
      default:
        return context.theme.text.faint
    }
  }

  const toneColor = (tone: GraphTone | undefined) => {
    switch (tone) {
      case "active":
        return pulse()
          ? context.theme.text.feedback.warning.muted
          : context.theme.text.feedback.warning.base
      case "completed":
        return context.theme.text.feedback.success.base
      case "rejected":
      case "failed":
        return context.theme.text.feedback.error.base
      case "paused":
        return context.theme.text.feedback.warning.base
      case "pending":
        return context.theme.text.faint
      case "edge":
        return context.theme.text.muted
      case "edgeLabel":
        return context.theme.text.faint
      default:
        return undefined
    }
  }

  // SpanProps omits TextNodeRenderable's fg; the reconciler applies style.fg at runtime.
  const spanStyle = (tone: GraphTone | undefined) => ({ fg: toneColor(tone) })

  const renderGraphList = (value: RunGraphOutput) => (
    <box flexDirection="column">
      {value.nodes.map((node) => {
        const edges = value.edges.filter((edge) => edge.from === node.nodeID)
        return (
          <box flexDirection="column">
            <text fg={color(node)}>
              {nodeMarker(node)} {node.label} {node.agent ? `(${node.agent})` : node.workflow ? `(${node.workflow})` : node.human ? "(human)" : `(join at ${node.join})`} · {node.stepCount} step(s)
              {node.sessionIDs.length > 0 ? ` · ${node.sessionIDs.length} session(s)` : ""}
            </text>
            {edges.map((edge) => (
              <text fg={context.theme.text.muted}>
                {"    "}
                {edge.outcome === undefined ? "→" : `${edge.outcome} →`} {terminalLabel(edge.to)}
              </text>
            ))}
          </box>
        )
      })}
    </box>
  )

  const renderGraph = (value: RunGraphOutput) => {
    const completed = value.nodes.filter((node) => node.state === "completed").length
    const blockers = value.blockers ?? (value.blocker ? [value.blocker] : [])
    const failure = value.failure
    let diagram: ReturnType<typeof renderRunGraphDiagram>
    try {
      diagram = renderRunGraphDiagram(value, {
        width: props.width(),
        maxLines: props.maxLines(),
      })
    } catch (cause) {
      diagram = { reason: errorDetail(cause, "Unable to draw the workflow graph") }
    }
    return (
      <box flexDirection="column">
        {props.harness
          ? harnessLines(harness()).map((line) => <text fg={context.theme.text.muted}>{line}</text>)
          : null}
        {props.harness
          ? harnessWarnings(harness()).map((line) => (
              <text fg={context.theme.text.feedback.warning.base}>{line}</text>
            ))
          : null}
        <text fg={context.theme.text.base}>
          Workflow {value.workflowID} · {value.status} · {completed}/{value.nodes.length} nodes
        </text>
        <text fg={context.theme.text.muted}>
          Run {value.runID} · revision {value.revision}
        </text>
        {foreign() ? (
          <text fg={context.theme.text.feedback.warning.base}>{foreignPanelLine(foreign()!.id)}</text>
        ) : readOnly() ? (
          <text fg={context.theme.text.feedback.warning.base}>{legacyReadOnlyPanelLine}</text>
        ) : null}
        {blockers.map((blocker) => (
          <text fg={context.theme.text.feedback.warning.base}>Blocked: {blocker.message}</text>
        ))}
        {failure ? (
          <text fg={context.theme.text.feedback.error.base}>
            Failed: {failure.code} — {failure.message}
            {failure.nodeID ? ` (${failure.nodeID}${failure.stepID ? ` / ${failure.stepID}` : ""})` : ""}
          </text>
        ) : null}
        {value.pendingPermissions.length > 0 ? (
          <text fg={context.theme.text.feedback.warning.base}>
            Waiting for {value.pendingPermissions.length} native permission request(s)
          </text>
        ) : null}
        <text> </text>
        {"reason" in diagram ? (
          <box flexDirection="column">
            {renderGraphList(value)}
            <text fg={context.theme.text.faint}>Compact view: {diagram.reason}.</text>
          </box>
        ) : (
          <box flexDirection="column">
            {diagram.lines.map((line) => (
              <text>
                {line.map((span) => (
                  <span style={spanStyle(span.tone)}>{span.text}</span>
                ))}
              </text>
            ))}
          </box>
        )}
        {value.nodes.filter((node) => node.childSteps?.length).map((node) => {
          const steps = node.childSteps!
          const active = steps.filter((step) => step.status === "running").map((step) => step.nodeID)
          return <text fg={context.theme.text.muted}>
            {node.label} · {steps.filter((step) => step.status === "completed").length}/{steps.length} child steps completed
            {active.length > 0 ? ` · active: ${active.join(", ")}` : ""}
          </text>
        })}
        <text> </text>
        <text fg={context.theme.text.faint}>
          enter active session · s all sessions · p pause/resume · u retry · c cancel · r refresh
        </text>
      </box>
    )
  }

  const currentError = error()
  const currentGraph = graph()

  return (
    <box flexDirection="column">
      {currentError ? <text fg={context.theme.text.feedback.error.base}>{currentError}</text> : null}
      {currentGraph ? (
        renderGraph(currentGraph)
      ) : loading() ? (
        <text fg={context.theme.text.muted}>Loading workflow graph…</text>
      ) : (
        <text fg={context.theme.text.muted}>No workflow run selected.</text>
      )}
    </box>
  )
}

function WorkflowPanel(props: { panel: PanelInput }) {
  const context = usePlugin()
  const location = () => context.location ?? context.data.location.default()
  const rpc = () => context.client.rpc(FlowgraphRpc)

  const session = () => {
    try {
      return context.data.session.get(props.panel.sessionID)
    } catch {
      return undefined
    }
  }
  const runID = () => {
    const metadata = session()?.metadata as Record<string, unknown> | undefined
    return typeof metadata?.runID === "string" ? metadata.runID : undefined
  }
  const directory = () => session()?.location.directory ?? location().directory

  const source = (): GraphSource | undefined => {
    const id = runID()
    return id ? { rpc: rpc(), directory: directory(), runID: id } : undefined
  }

  return (
    <box flexDirection="column" padding={1}>
      {source() ? (
        <WorkflowGraph
          id="panel"
          source={source}
          harness
          active={() => context.ui.panel.current()?.name === PANEL}
          width={() => Math.max(20, props.panel.width - 2)}
          maxLines={() => Math.max(8, context.renderer.height - 10)}
        />
      ) : (
        <text fg={context.theme.text.muted}>This session is not a workflow run. Run /flowgraph to choose one.</text>
      )}
    </box>
  )
}

function WorkflowPage(props: {
  data?: Record<string, unknown>
  openRun: (sessionID: string) => void
  onBack: () => void
}) {
  const context = usePlugin()
  const location = () => context.location ?? context.data.location.default()
  const rpc = () => context.client.rpc(FlowgraphRpc)
  const [page, updatePage] = context.storage.memory("flowgraph.page", {
    initial: {
      runs: [] as LocatedRun[],
      selected: null as LocatedRun | null,
      error: null as string | null,
      loading: true,
      unavailable: 0,
      harness: { status: "loading" } as HarnessCapabilityState,
    },
  })
  const runs = () => page.runs
  const selected = () => page.selected ?? undefined
  const error = () => page.error
  const loading = () => page.loading
  const unavailable = () => page.unavailable
  const harness = () => page.harness

  const initialRunID = () => (typeof props.data?.runID === "string" ? props.data.runID : undefined)
  const initialDirectory = () =>
    typeof props.data?.directory === "string" ? props.data.directory : undefined
  let appliedInitial: string | undefined

  const refreshRuns = async () => {
    try {
      const result = await listLocatedRuns({
        client: context.client,
        rpc: rpc(),
        currentDirectory: location().directory,
      })
      updatePage((draft) => {
        draft.runs = result.runs
        draft.unavailable = result.unavailable.length
        draft.error = null
      })
      const wantedID = initialRunID()
      const wantedDirectory = initialDirectory()
      const wanted =
        wantedID && wantedID !== appliedInitial
          ? result.runs.find(
              (item) =>
                item.run.runID === wantedID && (!wantedDirectory || item.directory === wantedDirectory),
            )
          : undefined
      if (wanted) appliedInitial = wantedID
      const previous = selected()
      const match =
        wanted ??
        (previous
          ? result.runs.find(
              (item) => item.run.runID === previous.run.runID && item.directory === previous.directory,
            )
          : undefined) ??
        (wantedID
          ? result.runs.find(
              (item) => item.run.runID === wantedID && (!wantedDirectory || item.directory === wantedDirectory),
            )
          : undefined)
      updatePage((draft) => {
        draft.selected = match ?? result.runs[0] ?? null
      })
    } catch (cause) {
      updatePage((draft) => {
        draft.error = errorDetail(cause, "Unable to list workflow runs")
      })
    } finally {
      updatePage((draft) => {
        draft.loading = false
      })
    }
  }

  const refreshHarness = async () => {
    try {
      const capabilities = await rpc().harnessCapabilities(undefined, {
        location: { directory: location().directory },
      })
      updatePage((draft) => void (draft.harness = { status: "ready", capabilities }))
    } catch {
      updatePage((draft) => void (draft.harness = { status: "error" }))
    }
  }

  const move = (delta: number) => {
    const list = runs()
    if (list.length === 0) return
    const current = selected()
    const index = current
      ? list.findIndex((item) => item.run.runID === current.run.runID && item.directory === current.directory)
      : -1
    const next = index === -1 ? 0 : (index + delta + list.length) % list.length
    updatePage((draft) => {
      draft.selected = list[next] ?? null
    })
  }

  const openSelected = () => {
    const current = selected()
    if (current?.run.harness || current?.run.readOnly) {
      context.ui.toast.show({
        message: current.run.harness ? foreignSessionToast(current.run.harness.id) : legacyReadOnlyToast,
        variant: "warning",
      })
      return
    }
    if (!current?.run.runSessionID) {
      context.ui.toast.show({ message: "This workflow run has no session yet", variant: "warning" })
      return
    }
    props.openRun(current.run.runSessionID)
  }

  const isPage = () => {
    const route = context.ui.router.current()
    return route.type === "plugin" && route.name === PAGE
  }

  // A host dialog or overlay owns escape until it closes.
  const canLeave = () => context.keymap.mode.current() === "base"

  context.keymap.layer(() => ({
    mode: "global",
    priority: 21,
    enabled: isPage,
    commands: [
      { id: "flowgraph.page.next", title: "Next workflow run", bind: "down", run: () => move(1) },
      { id: "flowgraph.page.previous", title: "Previous workflow run", bind: "up", run: () => move(-1) },
      { id: "flowgraph.page.open", title: "Open workflow run tab", bind: "o", run: openSelected },
      { id: "flowgraph.page.back", title: "Leave workflow page", bind: "escape", enabled: canLeave, run: props.onBack },
      { id: "flowgraph.page.leave", title: "Leave workflow page", bind: "q", enabled: canLeave, run: props.onBack },
    ],
  }))

  let unsubscribe: (() => void) | undefined
  let timer: ReturnType<typeof setInterval> | undefined
  let refreshTimer: ReturnType<typeof setTimeout> | undefined

  const scheduleRefresh = () => {
    if (refreshTimer !== undefined) return
    refreshTimer = setTimeout(() => {
      refreshTimer = undefined
      void refreshRuns()
    }, 1_000)
  }

  onMount(() => {
    void refreshRuns()
    void refreshHarness()
    unsubscribe = rpc().events.on("runUpdated", scheduleRefresh)
    timer = setInterval(() => void refreshRuns(), 15_000)
  })
  onCleanup(() => {
    unsubscribe?.()
    if (timer !== undefined) clearInterval(timer)
    if (refreshTimer !== undefined) clearTimeout(refreshTimer)
  })

  const source = (): GraphSource | undefined => {
    const current = selected()
    return current ? { rpc: rpc(), directory: current.directory, runID: current.run.runID } : undefined
  }

  const currentError = error()

  return (
    <box flexDirection="column" padding={1}>
      <text fg={context.theme.text.base}>
        Workflow runs · {runs().length}
        {unavailable() > 0 ? ` · ${unavailable()} location(s) unavailable` : ""}
      </text>
      {harnessLines(harness()).map((line) => (
        <text fg={context.theme.text.muted}>{line}</text>
      ))}
      {harnessWarnings(harness()).map((line) => (
        <text fg={context.theme.text.feedback.warning.base}>{line}</text>
      ))}
      {currentError ? <text fg={context.theme.text.feedback.error.base}>{currentError}</text> : null}
      {!loading() && runs().length === 0 && !currentError ? (
        <text fg={context.theme.text.muted}>No workflow runs visible for this server.</text>
      ) : null}
      {runs().map((item) => {
        const current = selected()
        const active = current?.run.runID === item.run.runID && current.directory === item.directory
        return (
          <text fg={active ? context.theme.text.feedback.success.base : context.theme.text.muted}>
            {statusMarker(item.run.status)} {item.run.workflowID} · {item.run.status}{runSuffix(item.run)} · {directoryLabel(item.directory)}
            {` · ${objectiveLabel(item.run.objective)}`}
          </text>
        )
      })}
      <text> </text>
      <text fg={context.theme.text.faint}>up/down select · o open run tab · r refresh · enter active session · p pause/resume · c cancel · esc/q leave</text>
      <text> </text>
      <WorkflowGraph
        id="page"
        source={source}
        active={isPage}
        onRefresh={() => void refreshRuns()}
        width={() => Math.max(20, context.renderer.width - 2)}
        maxLines={() => Math.max(8, context.renderer.height - 14 - runs().length)}
      />
    </box>
  )
}

export default Plugin.define({
  id: "flowgraph.tui",
  setup(context) {
    const location = () => context.location ?? context.data.location.default()
    const rpc = () => context.client.rpc(FlowgraphRpc)

    const toast = (message: string, variant: "info" | "success" | "warning" | "error" = "info") =>
      context.ui.toast.show({ message, variant })

    const currentSessionID = () => {
      const route = context.ui.router.current()
      return route.type === "session" ? route.sessionID : undefined
    }

    const sessionRunID = (sessionID: string | undefined): string | undefined => {
      if (!sessionID) return undefined
      try {
        const metadata = context.data.session.get(sessionID)?.metadata as Record<string, unknown> | undefined
        return typeof metadata?.runID === "string" ? metadata.runID : undefined
      } catch {
        return undefined
      }
    }

    const startDirectory = () => {
      const sessionID = currentSessionID()
      if (sessionID) {
        try {
          const directory = context.data.session.get(sessionID)?.location.directory
          if (directory) return directory
        } catch {
          // Fall back to the TUI location.
        }
      }
      return location().directory
    }

    let returnRoute: Route | undefined

    const openPage = (data?: Record<string, unknown>) => {
      const route = context.ui.router.current()
      if (route.type !== "plugin" || route.name !== PAGE) returnRoute = route
      context.ui.router.navigate({ type: "plugin", name: PAGE, ...(data ? { data } : {}) })
    }

    const closePage = () => {
      const route = returnRoute
      returnRoute = undefined
      context.ui.router.navigate(leavePageDestination(route))
    }

    const openPanelInSession = (sessionID: string) => {
      context.ui.tabs.open(sessionID)
      context.ui.tabs.focus(sessionID)
      context.ui.router.navigate({ type: "session", sessionID })
      let attempts = 0
      const attempt = () => {
        const route = context.ui.router.current()
        let known = false
        try {
          known = context.data.session.get(sessionID) !== undefined
        } catch {
          known = false
        }
        const ready = route.type === "session" && route.sessionID === sessionID && known
        if (ready && context.ui.panel.open(PANEL)) return
        if (++attempts < 10) {
          setTimeout(attempt, 50)
          return
        }
        openPage()
      }
      queueMicrotask(attempt)
    }

    const openGraph = () => {
      const sessionID = currentSessionID()
      if (sessionID && sessionRunID(sessionID) && context.ui.panel.open(PANEL)) return
      openPage()
    }

    const pickWorkflow = async (): Promise<string | undefined> => {
      try {
        const directory = startDirectory()
        const result = await rpc().listWorkflows(undefined, { location: { directory } })
        if (result.workflows.length === 0) {
          toast(`No workflows found in ${result.directory}`, "warning")
          return undefined
        }
        return await context.ui.dialog.select<string>({
          title: "Start workflow",
          placeholder: "Search workflows",
          options: result.workflows.map((workflow: WorkflowSummaryView) => ({
            title: workflow.id,
            value: workflow.id,
            description: workflow.description ?? (workflow.valid ? undefined : workflow.errors[0]?.message),
            disabled: !workflow.valid,
          })),
        })
      } catch (cause) {
        toast(errorDetail(cause, "Unable to list workflows"), "error")
        return undefined
      }
    }

    const start = async (workflowID: string, objective: string) => {
      const directory = startDirectory()
      try {
        const run = await rpc().startRun(
          { workflowID, objective, requestID: requestID() },
          { location: { directory } },
        )
        toast(`Started ${workflowID} (${run.runID})`, "success")
        const runSessionID = await waitForRunSession(rpc(), directory, run.runID)
        if (runSessionID) openPanelInSession(runSessionID)
        else openPage({ runID: run.runID, directory })
      } catch (cause) {
        toast(errorDetail(cause, "Unable to start workflow"), "error")
      }
    }

    const runCommand = async (input?: string) => {
      const command = parseWorkflowCommand(input)

      if (command.type === "graph") {
        openGraph()
        return
      }
      if (command.type === "runs") {
        openPage()
        return
      }

      const workflowID = command.type === "run" && command.workflowID ? command.workflowID : await pickWorkflow()
      if (!workflowID) return

      const objective =
        command.type === "run" && command.objective
          ? command.objective
          : await context.ui.dialog.prompt({
              title: `Objective for ${workflowID}`,
              placeholder: "What should the workflow do?",
            })
      if (!objective) return

      await start(workflowID, objective)
    }

    context.keymap.layer(() => ({
      mode: "global",
      priority: 10,
      commands: [
        {
          id: "flowgraph.graph",
          title: "Workflow",
          description: "Open the graph, list workflows, or start a run",
          group: "Flowgraph",
          palette: true,
          slash: { name: "flowgraph", arguments: true },
          run: (input) => void runCommand(input),
        },
      ],
      bindings: ["flowgraph.graph"],
    }))
    const unregisterPage = context.ui.router.register({
      name: PAGE,
      render: (input) => <WorkflowPage data={input.data} openRun={openPanelInSession} onBack={closePage} />,
    })
    context.ui.slot({
      append: "session.panel",
      render: (panel) => (panel.name === PANEL ? <WorkflowPanel panel={panel} /> : null),
    })
    return () => unregisterPage()
  },
})
