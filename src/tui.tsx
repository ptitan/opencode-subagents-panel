// Sub-agent panel for the OpenCode TUI sidebar (V2).
//
// Lists the open session's sub-agents, nested ones under their parent, as
// expandable blocks: one line (role and model), and on demand the task,
// status, run time, tokens, cost, and Open / Stop buttons. Totals are in the
// title. A selection dialog (+N more, palette, /subpanel-list) lists them all.
//
// Data sources (all reactive, no polling):
// - context.data.session.family / get: the TUI store, updated by server
//   events such as session.created and session.usage.updated;
// - context.data.session.status: "running" during execution;
// - session.execution.* events: execution outcomes and times (the store
//   updates neither `outcome` nor `time.idle` when an execution ends);
// - context.data.session.permission / form: pending requests. The store
//   appends them on permission.asked and form.created events for any
//   session and removes them when they are answered; the host session view
//   syncs them for the open session's family. The panel only syncs those of
//   active children that the store has never loaded, once per child, and
//   also tracks the same events itself: a list answer sent before an event
//   and received after it can empty the store's list while the request is
//   still open.
// The displayed model is SessionInfo.model, stored in the child session
// (session_v2.model column), and used for its assistant messages.

import { Plugin } from "@opencode/plugin/tui"
import type { SessionInfo } from "@opencode/client"
import { BOOLEAN_KEYS, cleanLabel, LIMITS, parseNumber, resolve, sanitize, source, type Overrides, type Position, type Settings } from "./settings"
import { backgroundWork, describeStop, describeStopAll, executeStop, prepareStop, prepareStopAll, stopReport, type StopClient } from "./stop"
import { createEffect, createMemo, createSignal, For, onCleanup, Show, untrack } from "solid-js"
import { agentLabel, applyPending, type AgentNamer, DEFAULT_WIDTH, DEPTH_MAX, descendants, isActive, layout, pickerOptions, toRow, type ChildSession, type Layout, type LiveState, type ModelOptions, type PendingEvent, type PendingMap, type Role, type Row } from "./rows"

type Context = Plugin.Context

// Beyond this limit, older children are displayed from the initial snapshot
// without syncing to the store (syncing costs one request per child).
const SYNC_MAX = 50
// Nested sub-agents of sessions opened from history: at most this many list
// requests per opened session (one per child whose own children are
// fetched), newest and active children first. Nested sub-agents created
// while the TUI runs reach the store through server events.
const NESTED_LIST_MAX = 12
/** Click target of the `+N more` line (not a session ID). */
const MORE = "+more"
/** Prefixes of the button click targets. */
const STOP = "stop:"
const OPEN = "open:"

export default Plugin.define({
  id: "local.subagents-panel",
  setup(context) {
    const width = typeof context.options.width === "number" ? context.options.width : DEFAULT_WIDTH
    // Settings: the menu (/subpanel-settings, saved by storage.store, never
    // in cli.json) over the cli.json options over the defaults. Invalid
    // values are ignored. Reactive when read in a computation.
    const cli = sanitize(context.options)
    const [menuStore, setMenu] = context.storage.store<{ values: Record<string, unknown> }>("settings", { initial: { values: {} } })
    const menu = (): Overrides => sanitize(menuStore.values)
    const settings = (): Settings => resolve(menu(), cli)
    const modelOptions = (): ModelOptions => ({ showProvider: settings().showProvider, maxModel: settings().maxModel })
    // Agent names: the labels (menu, then cli.json), then the name the
    // harness gives (AgentInfo.name, reactive), then the agent ID.
    const agents = () => context.data.location.agent.list(context.location) ?? []
    void context.data.location.agent.sync(context.location).catch(() => {})
    const namer: AgentNamer = (agent) => {
      const labels = settings().labels
      return Object.hasOwn(labels, agent) ? labels[agent] : agents().find((a) => a.id === agent)?.name
    }

    // Latest execution outcome per session, taken from events. Replace the
    // signal maps on each update: OpenCode guarantees `solid-js`, not
    // `solid-js/store`.
    const [outcomes, setOutcomesMap] = createSignal<Record<string, ChildSession["outcome"]>>({})
    const setOutcome = (id: string, outcome: ChildSession["outcome"]) => setOutcomesMap((m) => ({ ...m, [id]: outcome }))
    // Snapshot of a session's children when opened from history. The TUI
    // store may not know about children created before it started.
    const [snapshots, setSnapshotsMap] = createSignal<Record<string, SessionInfo[]>>({})
    const setSnapshot = (id: string, sessions: SessionInfo[]) => setSnapshotsMap((m) => ({ ...m, [id]: sessions }))
    // Start and end times of the latest run, from execution events.
    const [times, setTimesMap] = createSignal<Record<string, Pick<LiveState, "busy" | "idle">>>({})
    const setTime = (id: string, key: "busy" | "idle", at: number) => setTimesMap((m) => ({ ...m, [id]: { ...m[id], [key]: at } }))
    // Open permission requests and forms seen in events. The store alone can
    // drop one (a stale, empty list answer arriving after the event), so a
    // sub-agent is blocked if either source lists a request.
    const [pending, setPendingMap] = createSignal<PendingMap>({})
    const track = (event: PendingEvent) => setPendingMap((m) => applyPending(m, event))
    const requested = new Set<string>()
    const pendingSynced = new Set<string>()

    /** Loads the pending permissions and forms of an active child once. */
    function syncPending(sessionID: string) {
      if (pendingSynced.has(sessionID)) return
      pendingSynced.add(sessionID)
      const data = context.data.session
      if (data.permission.list(sessionID) === undefined) void data.permission.sync(sessionID).catch(() => {})
      if (data.form.list(sessionID) === undefined) void data.form.sync(sessionID).catch(() => {})
    }

    const unsubscribers = [
      context.data.on("permission.asked", (e) => track({ type: "ask", sessionID: e.data.sessionID, id: e.data.id })),
      context.data.on("permission.replied", (e) => track({ type: "settle", sessionID: e.data.sessionID, id: e.data.requestID })),
      context.data.on("form.created", (e) => track({ type: "ask", sessionID: e.data.form.sessionID, id: e.data.form.id })),
      context.data.on("form.replied", (e) => track({ type: "settle", sessionID: e.data.sessionID, id: e.data.id })),
      context.data.on("form.cancelled", (e) => track({ type: "settle", sessionID: e.data.sessionID, id: e.data.id })),
      context.data.on("server.connected", () => track({ type: "reset" })),
      context.data.on("session.execution.started", (e) => {
        setOutcome(e.data.sessionID, undefined)
        setTime(e.data.sessionID, "busy", e.created)
      }),
      context.data.on("session.execution.succeeded", (e) => {
        setOutcome(e.data.sessionID, "succeeded")
        setTime(e.data.sessionID, "idle", e.created)
        track({ type: "clear", sessionID: e.data.sessionID })
      }),
      context.data.on("session.execution.failed", (e) => {
        setOutcome(e.data.sessionID, "failed")
        setTime(e.data.sessionID, "idle", e.created)
        track({ type: "clear", sessionID: e.data.sessionID })
      }),
      context.data.on("session.execution.interrupted", (e) => {
        setOutcome(e.data.sessionID, "interrupted")
        setTime(e.data.sessionID, "idle", e.created)
        track({ type: "clear", sessionID: e.data.sessionID })
      }),
    ]

    /**
     * Lists a session's children once. Syncing a child to the store adds it
     * to the family, so its status, tokens, and cost update like those of a
     * newly created child: the first `syncMax` children and running ones.
     */
    async function listChildren(parentID: string, syncMax: number): Promise<SessionInfo[]> {
      if (requested.has(parentID)) return snapshots()[parentID] ?? []
      requested.add(parentID)
      try {
        const page = await context.client.session.list({ parentID, order: "desc", limit: 200 })
        setSnapshot(parentID, page.data)
        const data = context.data.session
        const sync = page.data.filter((s, i) => i < syncMax || data.status(s.id) === "running")
        await Promise.allSettled(sync.map((s) => data.sync(s.id)))
        return page.data
      } catch {
        requested.delete(parentID) // retry the next time the session opens
        return []
      }
    }

    /**
     * Loads a session's children, then their own sub-agents down to
     * DEPTH_MAX levels, level by level, within NESTED_LIST_MAX requests.
     */
    async function loadChildren(parentID: string) {
      let level = await listChildren(parentID, SYNC_MAX)
      let budget = NESTED_LIST_MAX
      for (let depth = 2; depth <= DEPTH_MAX && level.length > 0 && budget > 0; depth++) {
        const status = context.data.session.status
        const parents = [...level]
          .sort((a, b) => Number(status(b.id) === "running") - Number(status(a.id) === "running") || b.time.created - a.time.created)
          .slice(0, budget)
        budget -= parents.filter((s) => !requested.has(s.id)).length
        const lists = await Promise.all(parents.map((s) => listChildren(s.id, 0)))
        level = lists.flat()
      }
    }

    /**
     * Rows of a session's sub-agents, nested ones included (DEPTH_MAX levels),
     * each once; reactive when read in a computation.
     */
    function rowsOf(parent: string): Row[] {
      if (!parent) return []
      const data = context.data.session
      // Prefer the reactive TUI store (the whole family of the root session),
      // then use the snapshots for the rest.
      const live = data.family(parent).flatMap((id) => {
        const s = data.get(id)
        return s ? [s] : []
      })
      const known = new Set(live.map((s) => s.id))
      const older = Object.values(snapshots())
        .flat()
        .filter((s) => !known.has(s.id))
      const children = descendants(parent, [...live, ...older])
      // Running background jobs from the TUI's job store (owned by `parent`
      // or below), counted per sub-agent.
      const work = backgroundWork(children, context.data.job.list(parent) ?? [])
      return children.map((s) => {
        const blocked =
          (data.permission.list(s.id)?.length ?? 0) > 0 || (data.form.list(s.id)?.length ?? 0) > 0 || (pending()[s.id]?.length ?? 0) > 0
        const row = toRow(s, data.status(s.id) === "running", outcomes()[s.id], modelOptions(), { blocked, ...times()[s.id] })
        const background = work.get(s.id) ?? 0
        return background > 0 ? { ...row, background } : row
      })
    }

    /** Opens a sub-agent's session; the host's "Go to parent session" key returns. */
    const open = (sessionID: string) => context.ui.router.navigate({ type: "session", sessionID })

    const requests = (plan: { steps: readonly { sessions: readonly string[]; jobs: readonly string[] }[] }) =>
      plan.steps.reduce((n, x) => n + x.sessions.length + x.jobs.length, 0)

    // OpenCode calls for stopping a subtree (see stop.ts).
    const stopClient: StopClient = {
      async children(parentID) {
        const ids: string[] = []
        let cursor: string | undefined
        do {
          const page = await context.client.session.list({ parentID, limit: 200, ...(cursor ? { cursor } : {}) })
          ids.push(...page.data.map((s) => s.id))
          cursor = page.cursor.next ?? undefined
        } while (cursor)
        return ids
      },
      active: async () => new Set(Object.keys(await context.client.session.active())),
      jobs: (query) => context.client.experimental.job.list({ ...query, status: "running" }),
      interrupt: async (sessionID) => (await context.client.session.interrupt({ sessionID })).interrupted,
      cancel: (id) => context.client.experimental.job.cancel({ id }),
      pause: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    }

    /**
     * Stops a sub-agent and everything it started, after confirmation, like
     * OpenCode's native "Interrupt subagent": its session and those of all
     * its descendants (read again now, cycles cut), and the running
     * background jobs of that subtree. `session.interrupt` is called without
     * `resume`, which would go on with pending steering input. Nothing
     * outside the subtree is touched; if nothing runs any more, nothing is
     * interrupted.
     */
    async function stopAgent(row: Row) {
      const label = agentLabel(row, namer)
      const finished = () => context.ui.toast.show({ message: `${label} has already finished.`, variant: "info" })
      const error = (e: unknown) => context.ui.toast.show({ title: "Could not stop the sub-agent", message: e instanceof Error ? e.message : String(e), variant: "error" })
      let prepared: Awaited<ReturnType<typeof prepareStop>>
      try {
        prepared = await prepareStop(stopClient, row.id, row.parentID)
      } catch (e) {
        return error(e)
      }
      const summary = describeStop(prepared.plan)
      if (!summary || prepared.plan.steps.length === 0) return finished()
      const ok = !untrack(settings).confirmStop || await context.ui.dialog.confirm({
        title: "Stop this sub-agent?",
        message: [label, row.title, "", summary].filter((x) => x !== undefined).join("\n"),
        label: { confirm: "Stop", cancel: "Cancel" },
      })
      if (ok !== true) return
      try {
        // Read again: what ran at the confirmation may have ended or grown.
        const reread = () => prepareStop(stopClient, row.id, row.parentID)
        const first = await reread()
        if (first.plan.steps.length === 0) return finished()
        const result = await executeStop(stopClient, first, reread)
        const report = stopReport(result, requests(first.plan))
        if (report) context.ui.toast.show({ ...report, variant: "error" })
      } catch (e) {
        error(e)
      }
    }

    /**
     * Stops every running or waiting sub-agent of the open session `parent`,
     * with their subtrees and background jobs, never `parent` itself nor its
     * own work. Always asks first, with the numbers.
     */
    async function stopAll(parent: string) {
      const error = (e: unknown) => context.ui.toast.show({ title: "Could not stop the sub-agents", message: e instanceof Error ? e.message : String(e), variant: "error" })
      try {
        const { plan } = await prepareStopAll(stopClient, parent)
        const summary = describeStopAll(plan)
        if (!summary) return context.ui.toast.show({ message: "No running sub-agent to stop.", variant: "info" })
        const ok = await context.ui.dialog.confirm({ title: "Stop all sub-agents?", message: summary, label: { confirm: "Stop all", cancel: "Cancel" } })
        if (ok !== true) return
        const reread = () => prepareStopAll(stopClient, parent)
        const again = await reread()
        if (again.plan.steps.length === 0) return context.ui.toast.show({ message: "No running sub-agent to stop.", variant: "info" })
        const result = await executeStop(stopClient, again, reread)
        const report = stopReport(result, requests(again.plan))
        if (report) context.ui.toast.show({ ...report, variant: "error" })
      } catch (e) {
        error(e)
      }
    }

    const SETTING_TITLES: Record<Exclude<keyof Settings, "labels">, string> = {
      showProvider: "Show provider",
      maxModel: "Max model length",
      maxRows: "Max rows",
      startExpanded: "Start expanded",
      showCost: "Show cost",
      confirmStop: "Confirm before stop",
      hideFinished: "Hide finished",
      position: "Position",
    }
    const onOff = (b: boolean) => (b ? "On" : "Off")
    const POSITION_TITLES: Record<Position, string> = { top: "Top", bottom: "Bottom" }
    const show = (v: unknown) => (typeof v === "boolean" ? onOff(v) : v === "top" || v === "bottom" ? POSITION_TITLES[v] : String(v))
    const save = (mutation: (values: Record<string, unknown>) => void) => setMenu((d) => mutation(d.values)).catch((e) => context.ui.toast.show({ title: "Could not save the setting", message: String(e), variant: "error" }))

    /** One role label: typed text, or empty to go back to the base name. */
    async function editLabel() {
      await context.data.location.agent.sync(context.location).catch(() => {})
      const m = untrack(menu)
      const ids = [...new Set([...untrack(agents).map((a) => a.id), ...Object.keys(untrack(settings).labels)])].sort()
      const id = await context.ui.dialog.select<string>({
        title: "Role labels",
        placeholder: "Search agents",
        options: ids.map((a) => ({ title: a, value: a, footer: `${untrack(() => namer(a)) ?? a}`.toUpperCase() + (m.labels?.[a] ? " · menu" : "") })),
      })
      if (!id) return
      const base = untrack(() => resolve({}, cli).labels[id] ?? agents().find((a) => a.id === id)?.name ?? id)
      const text = await context.ui.dialog.prompt({ title: `Role label for ${id}`, description: `Shown in capitals. Empty: back to ${base.toUpperCase()}.`, value: m.labels?.[id] ?? "" })
      if (text === undefined) return
      const label = cleanLabel(text) ?? ""
      if (!label && text.trim()) {
        context.ui.toast.show({ message: `Role label for ${id}: use characters one column wide (no emoji, wide or control characters).`, variant: "error" })
        return
      }
      await save((v) => {
        const labels = { ...(v.labels && typeof v.labels === "object" ? (v.labels as Record<string, unknown>) : {}) }
        if (label) labels[id] = label
        else delete labels[id]
        v.labels = labels
      })
    }

    /** The settings menu; each choice comes back to it until it is closed. */
    async function openSettings() {
      for (;;) {
        const s = untrack(settings)
        const m = untrack(menu)
        const keys = Object.keys(SETTING_TITLES) as (keyof typeof SETTING_TITLES)[]
        const choice = await context.ui.dialog.select<string>({
          title: "Sub-agents panel settings",
          options: [
            { title: "Role labels", value: "labels", footer: `${Object.keys(m.labels ?? {}).length} set here` },
            ...keys.map((k) => ({ title: SETTING_TITLES[k], value: k, footer: `${show(s[k])} · ${source(k, m, cli)}` })),
            { title: "Reset to defaults", value: "reset", description: "Clears every value set here" },
          ],
        })
        if (!choice) return
        if (choice === "reset") {
          await save((v) => {
            for (const k of Object.keys(v)) delete v[k]
          })
          context.ui.toast.show({ message: "Settings reset: cli.json options and defaults apply.", variant: "info" })
          continue
        }
        if (choice === "labels") {
          await editLabel()
          continue
        }
        const key = choice as keyof typeof SETTING_TITLES
        const base = resolve({}, cli)[key]
        if ((BOOLEAN_KEYS as readonly string[]).includes(key)) {
          const value = await context.ui.dialog.select<string>({
            title: SETTING_TITLES[key],
            current: m[key] === undefined ? "default" : m[key] ? "on" : "off",
            options: [
              { title: "On", value: "on" },
              { title: "Off", value: "off" },
              { title: `Default (${show(base)})`, value: "default", description: "From cli.json or built in" },
            ],
          })
          if (value) await save((v) => (value === "default" ? delete v[key] : (v[key] = value === "on")))
          continue
        }
        if (key === "position") {
          const value = await context.ui.dialog.select<string>({
            title: SETTING_TITLES[key],
            current: m.position ?? "default",
            options: [
              { title: POSITION_TITLES.top, value: "top", description: "Before the sidebar's built-in content" },
              { title: POSITION_TITLES.bottom, value: "bottom", description: "After the sidebar's built-in content" },
              { title: `Default (${show(base)})`, value: "default", description: "From cli.json or built in" },
            ],
          })
          if (value) await save((v) => (value === "default" ? delete v.position : (v.position = value)))
          continue
        }
        const range = LIMITS[key as keyof typeof LIMITS]
        const text = await context.ui.dialog.prompt({
          title: SETTING_TITLES[key],
          description: `A whole number from ${range[0]} to ${range[1]}. Empty: back to ${show(base)}.`,
          value: m[key] === undefined ? "" : String(m[key]),
        })
        if (text === undefined) continue
        if (!text.trim()) {
          await save((v) => delete v[key])
          continue
        }
        const n = parseNumber(text, range)
        if (n === undefined) context.ui.toast.show({ message: `${SETTING_TITLES[key]}: "${text.trim()}" is not a whole number from ${range[0]} to ${range[1]}.`, variant: "error" })
        else await save((v) => (v[key] = n))
      }
    }

    /** Lists every sub-agent of `parent` in a selection dialog; choosing one opens it. */
    async function openPicker(parent: string) {
      await loadChildren(parent)
      const items = untrack(() => pickerOptions(rowsOf(parent), Date.now(), namer))
      if (items.length === 0) {
        context.ui.toast.show({ message: "This session has no sub-agents.", variant: "info" })
        return
      }
      const choice = context.ui.dialog.select({
        title: `Sub-agents (${items.length})`,
        placeholder: "Search sub-agents",
        options: items,
        // Same key as the host's "Interrupt subagent" (composer); it only
        // acts on a running or waiting sub-agent.
        actions: [
          {
            bind: "ctrl+d",
            title: "Stop",
            onTrigger: (id: string) => {
              const row = untrack(() => rowsOf(parent)).find((r) => r.id === id)
              if (row) void stopAgent(row)
            },
          },
          // alt+d echoes ctrl+d; ctrl+shift+d reads as ctrl+d in many terminals.
          { bind: "alt+d", title: "Stop all", selection: "none", onTrigger: () => void stopAll(parent) },
        ],
      })
      // Room for the task next to the agent, model, status, and counts.
      context.ui.dialog.set({ size: "large" })
      const id = await choice
      if (id) open(id)
    }

    const currentSession = () => {
      const route = context.ui.router.current()
      return route.type === "session" ? route.sessionID : undefined
    }

    // Palette entries and slash commands for the open session. The host
    // declares its palette commands in the global mode, so that they stay
    // reachable while the palette itself is open.
    const forSession = (run: (sessionID: string) => void) => () => {
      const sessionID = currentSession()
      if (sessionID) run(sessionID)
    }
    context.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "subpanel.list",
          title: "Sub-agents: list",
          description: "List the session's sub-agents; open or stop one",
          group: "Session",
          bind: false,
          palette: true,
          slash: { name: "subpanel-list" },
          enabled: () => currentSession() !== undefined,
          run: forSession((id) => void openPicker(id)),
        },
        {
          id: "subpanel.stop-all",
          title: "Sub-agents: stop all",
          description: "Stop every running sub-agent of this session and all they started",
          group: "Session",
          bind: false,
          palette: true,
          slash: { name: "subpanel-stop-all" },
          enabled: () => currentSession() !== undefined,
          run: forSession((id) => void stopAll(id)),
        },
        {
          id: "subpanel.settings",
          title: "Sub-agents: settings",
          description: "Settings of the sub-agents panel",
          group: "Session",
          bind: false,
          palette: true,
          slash: { name: "subpanel-settings" },
          run: () => void openSettings(),
        },
      ],
    }))

    // Expanded blocks: in-memory state shared by every Panel instance, so it
    // survives updates, sorting, session switches, and plugin hot reloads,
    // and is gone when the TUI exits (nothing is written to disk).
    // A block without a stored choice follows "Start expanded"; a click
    // stores the choice, so a block collapsed by hand stays collapsed.
    const [expandedStore, setExpanded] = context.storage.memory<{ ids: Record<string, boolean> }>("expanded", { initial: { ids: {} } })
    const isExpanded = (id: string) => expandedStore.ids[id] ?? settings().startExpanded
    const toggle = (id: string) => {
      const next = !untrack(() => isExpanded(id))
      setExpanded((d) => {
        d.ids[id] = next
      })
    }

    // Two claims on the sidebar content, at the top and at the bottom, without
    // replacing built-in content; only the one matching the Position setting
    // renders, so a change applies at once.
    const panelAt = (position: Position) => (props: { sessionID: string }) => (
      <Show when={settings().position === position}>
        <Panel context={context} sessionID={props.sessionID} width={width} settings={settings} rowsOf={rowsOf} open={open} stop={stopAgent} isExpanded={isExpanded} toggle={toggle} namer={namer} openPicker={openPicker} loadChildren={loadChildren} syncPending={syncPending} />
      </Show>
    )
    const removeSlots = [
      context.ui.slot({ prepend: "sidebar.content", render: panelAt("top") }),
      context.ui.slot({ append: "sidebar.content", render: panelAt("bottom") }),
    ]

    return () => {
      for (const unsubscribe of unsubscribers) unsubscribe()
      for (const remove of removeSlots) remove?.()
    }
  },
})

function Panel(props: {
  context: Context
  sessionID: string
  settings: () => Settings
  width: number
  rowsOf: (parent: string) => Row[]
  open: (sessionID: string) => void
  stop: (row: Row) => Promise<void>
  isExpanded: (id: string) => boolean
  namer: AgentNamer
  toggle: (id: string) => void
  openPicker: (parent: string) => Promise<void>
  loadChildren: (parentID: string) => Promise<void>
  syncPending: (sessionID: string) => void
}) {
  const { context } = props
  const theme = () => context.theme

  createEffect(() => {
    if (props.sessionID) void props.loadChildren(props.sessionID)
  })

  const rows = createMemo<Row[]>(() => props.rowsOf(props.sessionID))

  // Pending requests of running children the store does not know yet.
  createEffect(() => {
    for (const r of rows()) if (r.status === "running") untrack(() => props.syncPending(r.id))
  })

  // Actual sidebar width: the configured width is a maximum. Without it, a
  // narrower sidebar would truncate the title in the middle.
  const [measured, setMeasured] = createSignal(0)
  let box: { readonly width: number } | undefined
  const width = () => (measured() > 0 ? Math.min(props.width, measured()) : props.width)

  // Clock for the Time line of expanded, active sub-agents: a one-second
  // timer runs only while one of them is shown with a known start.
  const [now, setNow] = createSignal(Date.now())
  let timer: ReturnType<typeof setInterval> | undefined
  const stopTimer = () => {
    if (timer !== undefined) clearInterval(timer)
    timer = undefined
  }
  createEffect(() => {
    const ticking = rows().some((r) => isActive(r.status) && r.started !== undefined && props.isExpanded(r.id))
    if (ticking && timer === undefined) {
      setNow(Date.now())
      timer = setInterval(() => setNow(Date.now()), 1000)
    } else if (!ticking) stopTimer()
  })
  onCleanup(stopTimer)

  const view = createMemo<Layout>(() => layout(rows(), width(), {
      now: now(),
      expanded: props.isExpanded,
      namer: props.namer,
      maxRows: props.settings().maxRows,
      showCost: props.settings().showCost,
      hideFinished: props.settings().hideFinished,
    }))
  // Blocks keyed by session ID: a new layout (every second while a Time line
  // ticks) updates the existing elements instead of recreating them, so a
  // click or a hover is not lost between press and release.
  const ids = createMemo(() => view().rows.map((r) => r.id), [], { equals: (a, b) => a.length === b.length && a.every((x, i) => x === b[i]) })
  const byId = createMemo(() => new Map(view().rows.map((r) => [r.id, r])))

  // A click is a left press and release on the same cell: OpenTUI flags
  // every release as a drag, and a real drag selects text instead.
  type Pointer = { readonly button: number; readonly x: number; readonly y: number; stopPropagation(): void }
  let press: { id: string; x: number; y: number } | undefined
  const down = (id: string, e: Pointer) => (press = e.button === 0 ? { id, x: e.x, y: e.y } : undefined)
  const up = (id: string, e: Pointer, action: () => void) => {
    const p = press
    press = undefined
    if (e.button === 0 && p?.id === id && p.x === e.x && p.y === e.y) action()
  }

  // Hovered header or button (one at a time), for the hover colors.
  const [hovered, setHovered] = createSignal<string | undefined>()
  const leave = (id: string) => setHovered((h) => (h === id ? undefined : h))
  /**
   * Filled button colors from the theme's action tokens, hover included.
   * Open is the primary action, drawn like OpenCode's highlighted primary
   * button (focused state); Stop uses the destructive tokens.
   */
  const action = (variant: "primary" | "destructive", id: string) => {
    const t = theme()
    const states = { hovered: hovered() === id, focused: variant === "primary" }
    return { fg: t.text.action[variant].state(states), bg: t.background.action[variant].state(states) }
  }

  const color = (role: Role) => {
    const t = theme()
    if (role === "read" || role === "running") return t.text.feedback.warning.base
    if (role === "produced") return t.text.feedback.success.base
    if (role === "error") return t.text.feedback.error.base
    // Waiting for the user: the theme's interactive accent (OpenCode's
    // selection color). feedback.info can equal feedback.warning, the
    // running color, in some themes.
    if (role === "blocked") return t.text.action.primary.state({ selected: true })
    if (role === "open") return t.text.action.primary.base
    if (role === "stop") return t.text.feedback.error.base
    if (role === "muted") return t.text.muted
    return t.text.base
  }

  return (
    <Show when={rows().length > 0}>
      <box
        ref={(r) => {
          box = r
          setMeasured(r.width)
        }}
        onSizeChange={() => box && setMeasured(box.width)}
        flexDirection="column"
        flexShrink={0}
        marginBottom={1}
      >
        <text wrapMode="none" truncate>
          <For each={view().titleSegments}>
            {(x) =>
              x.role === "title" ? (
                <b style={{ fg: color(x.role) }}>{x.text}</b>
              ) : (
                <span style={{ fg: color(x.role) }}>{x.text}</span>
              )
            }
          </For>
        </text>
        <For each={ids()}>
          {(id) => (
            <Show when={byId().get(id)}>
              {(l) => {
                const row = () => rows().find((r) => r.id === id)
                return (
                  <box flexDirection="column">
                    {/* Header: a click anywhere on it expands or collapses the block. */}
                    <box
                      flexDirection="row"
                      backgroundColor={hovered() === l().id ? theme().background.raised.high : undefined}
                      onMouseOver={() => setHovered(l().id)}
                      onMouseOut={() => leave(l().id)}
                      onMouseDown={(e) => down(l().id, e)}
                      onMouseUp={(e) => up(l().id, e, () => props.toggle(l().id))}
                    >
                      <text wrapMode="none" truncate>
                        <span style={{ fg: color(hovered() === l().id ? "normal" : "muted") }}>{`${l().indent}${l().arrow} `}</span>
                        {l().dot === "blocked" ? (
                          <b style={{ fg: color(l().dot) }}>{`${l().symbol} `}</b>
                        ) : (
                          <span style={{ fg: color(l().dot) }}>{`${l().symbol} `}</span>
                        )}
                        <For each={l().segments}>
                          {(x) => (x.role === "title" ? <b style={{ fg: color(x.role) }}>{x.text}</b> : <span style={{ fg: color(x.role) }}>{x.text}</span>)}
                        </For>
                      </text>
                    </box>
                    <Show when={l().details}>
                      {(d) => (
                        <box
                          flexDirection="column"
                          marginLeft={d().inset}
                          marginBottom={1}
                          border={["left"]}
                          borderStyle="heavy"
                          borderColor={l().dot === "muted" ? theme().border.base : color(l().dot)}
                          backgroundColor={theme().background.raised.high}
                          paddingLeft={1}
                          paddingRight={1}
                        >
                          <For each={d().lines}>
                            {(line) => (
                              <text wrapMode="none" truncate>
                                {line.length === 0 ? " " : ""}
                                <For each={line}>{(x) => <span style={{ fg: color(x.role) }}>{x.text}</span>}</For>
                              </text>
                            )}
                          </For>
                          <box flexDirection="row" gap={2} marginTop={1}>
                            <text
                              fg={action("primary", OPEN + l().id).fg}
                              bg={action("primary", OPEN + l().id).bg}
                              onMouseOver={() => setHovered(OPEN + l().id)}
                              onMouseOut={() => leave(OPEN + l().id)}
                              onMouseDown={(e) => down(OPEN + l().id, e)}
                              onMouseUp={(e) => up(OPEN + l().id, e, () => props.open(l().id))}
                            >
                              {hovered() === OPEN + l().id ? <b>{d().open}</b> : d().open}
                            </text>
                            <Show when={d().stop}>
                              <text
                                fg={action("destructive", STOP + l().id).fg}
                                bg={action("destructive", STOP + l().id).bg}
                                onMouseOver={() => setHovered(STOP + l().id)}
                                onMouseOut={() => leave(STOP + l().id)}
                                onMouseDown={(e) => down(STOP + l().id, e)}
                                onMouseUp={(e) =>
                                  up(STOP + l().id, e, () => {
                                    const r = row()
                                    if (r) void props.stop(r)
                                  })
                                }
                              >
                                {hovered() === STOP + l().id ? <b>{d().stop}</b> : d().stop}
                              </text>
                            </Show>
                          </box>
                        </box>
                      )}
                    </Show>
                  </box>
                )
              }}
            </Show>
          )}
        </For>
        <Show when={view().remainder}>
          <text
            fg={hovered() === MORE ? theme().text.base : theme().text.faint}
            onMouseOver={() => setHovered(MORE)}
            onMouseOut={() => leave(MORE)}
            wrapMode="none"
            truncate
            onMouseDown={(e) => down(MORE, e)}
            onMouseUp={(e) => up(MORE, e, () => void props.openPicker(props.sessionID))}
          >
            {`  ${view().remainder}`}
          </text>
        </Show>
      </box>
    </Show>
  )
}
