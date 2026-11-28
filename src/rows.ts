// Pure panel logic: turns child sessions into display rows. No OpenCode or
// Solid imports, so `bun test` can run it on fixtures.

import { cleanLabel } from "./settings"

/** Subset of SessionInfo (@opencode/client) used by the panel. */
export interface ChildSession {
  readonly id: string
  readonly parentID?: string
  readonly agent?: string
  readonly model?: { readonly id: string; readonly providerID: string; readonly variant?: string }
  readonly cost: number
  readonly tokens: {
    readonly input: number
    readonly output: number
    readonly reasoning: number
    readonly cache: { readonly read: number; readonly write: number }
  }
  readonly outcome?: "succeeded" | "failed" | "interrupted"
  readonly time: { readonly created: number; readonly busy?: number; readonly idle?: number }
  /** Session title: the sub-agent's task. */
  readonly title?: string
}

/**
 * `blocked`: waiting for the user (a pending permission request or form).
 * `waiting`: no execution outcome known yet.
 */
export type Status = "blocked" | "running" | "done" | "error" | "interrupted" | "waiting"

/**
 * Open permission requests and forms per session, tracked from events. The
 * store can lose one: a list request sent before the event and answered
 * after it overwrites the list with the older, empty answer.
 */
export type PendingMap = Readonly<Record<string, readonly string[]>>

export type PendingEvent =
  | { readonly type: "ask"; readonly sessionID: string; readonly id: string }
  | { readonly type: "settle"; readonly sessionID: string; readonly id: string }
  /** The execution ended: nothing can still wait for an answer. */
  | { readonly type: "clear"; readonly sessionID: string }
  /** Reconnection: answers may have been missed; the store is resynced. */
  | { readonly type: "reset" }

export function applyPending(map: PendingMap, event: PendingEvent): PendingMap {
  if (event.type === "reset") return Object.keys(map).length ? {} : map
  const current = map[event.sessionID] ?? []
  let next: readonly string[]
  if (event.type === "ask") next = current.includes(event.id) ? current : [...current, event.id]
  else if (event.type === "settle") next = current.filter((x) => x !== event.id)
  else next = []
  if (next === current || (next.length === 0 && current.length === 0)) return map
  const { [event.sessionID]: _, ...rest } = map
  return next.length ? { ...rest, [event.sessionID]: next } : rest
}

/** Live state of a child session, read from the TUI store and events. */
export interface LiveState {
  /** A permission request or form is waiting for the user's answer. */
  readonly blocked?: boolean
  /** Time of the latest session.execution.started event seen by the TUI. */
  readonly busy?: number
  /** Time of the latest execution end event (succeeded, failed, interrupted). */
  readonly idle?: number
}

export interface Row {
  readonly id: string
  /** Parent session: places nested sub-agents under their parent. */
  readonly parentID?: string
  readonly agent: string
  readonly model: string
  /** Model label without the `maxModel` limit, for the expanded block. */
  readonly modelFull?: string
  readonly status: Status
  /** Tokens read by the model: input + cache reads and writes. */
  readonly input: number
  /** Tokens produced by the model: output + reasoning. */
  readonly output: number
  readonly cost: number
  /** Creation time (newest first). */
  readonly created: number
  /** Task title (child session title), shown under active rows. */
  readonly title?: string
  /** Start of the latest run, if known reliably. */
  readonly started?: number
  /** End of the latest run, for a finished sub-agent whose start is known. */
  readonly ended?: number
  /**
   * Running background jobs (shell, Code Mode…) started by this sub-agent
   * or below it. Its turn may be over while they run: Stop stays offered.
   */
  readonly background?: number
}

export interface Total {
  readonly count: number
  readonly running: number
  readonly input: number
  readonly output: number
  readonly cost: number
}

export interface ModelOptions {
  /** Prefix the provider, as in `acme/nova#high`. */
  readonly showProvider?: boolean
  /** Maximum model label length. */
  readonly maxModel?: number
}

/** Limits text to `n` columns, adding an ellipsis if it is shortened. */
export function truncate(text: string, n: number): string {
  if (n <= 0) return ""
  if (text.length <= n) return text
  return n === 1 ? "…" : text.slice(0, n - 1) + "…"
}

/**
 * Fits an `id#variant` label into `n` columns. Shorten the ID first to keep
 * the variant; if the variant leaves fewer than 3 columns for the ID,
 * truncate the entire label instead.
 */
export function fitModel(label: string, n: number): string {
  if (label.length <= n) return label
  const k = label.lastIndexOf("#")
  if (k > 0) {
    const space = n - (label.length - k)
    if (space >= 3) return truncate(label.slice(0, k), space) + label.slice(k)
  }
  return truncate(label, n)
}

/**
 * Compact model label, such as `nova#medium`. Drops date suffixes (such as
 * `-20250514`), the `claude-` prefix, and the `default` variant. Omits the
 * provider unless `showProvider` is set. The length limit is `maxModel`
 * (`MODEL_MAX`, 15, by default, with a minimum of 6).
 */
export function modelLabel(model: ChildSession["model"], options: ModelOptions = {}): string {
  if (!model) return "?"
  const max = Math.max(6, options.maxModel ?? MODEL_MAX)
  const id = model.id.replace(/-\d{8}$/, "").replace(/^claude-/, "")
  const variant = model.variant && model.variant !== "default" ? `#${model.variant}` : ""
  const prefix = options.showProvider ? `${model.providerID}/` : ""
  return fitModel(prefix + id + variant, max)
}

/**
 * Child session status. `running` comes from reactive data.session.status;
 * `latestOutcome` comes from the last execution event and is fresher than
 * `outcome`, which the store does not update when an execution ends.
 */
export function status(session: ChildSession, running: boolean, latestOutcome?: ChildSession["outcome"], live: LiveState = {}): Status {
  // A pending permission or form outranks everything: the user must act.
  if (live.blocked) return "blocked"
  if (running) return "running"
  const outcome = latestOutcome ?? session.outcome
  if (outcome === "succeeded") return "done"
  if (outcome === "failed") return "error"
  if (outcome === "interrupted") return "interrupted"
  // Without a known outcome, a session that has already gone idle is done.
  return session.time.idle ? "done" : "waiting"
}

const latest = (...times: (number | undefined)[]) => {
  const known = times.filter((t): t is number => typeof t === "number" && t > 0)
  return known.length ? Math.max(...known) : undefined
}

/**
 * Bounds of the latest run. OpenCode sets `time.busy` when an execution
 * starts and `time.idle` when it ends; events seen by the TUI are fresher
 * than the store, which does not update `time.idle`. An active sub-agent
 * has started if busy is later than idle; a finished one has a duration
 * if idle is not earlier than busy. Anything else is unknown.
 */
export function runTimes(session: ChildSession, active: boolean, live: LiveState = {}): { started?: number; ended?: number } {
  const busy = latest(session.time.busy, live.busy)
  const idle = latest(session.time.idle, live.idle)
  if (busy === undefined) return {}
  if (active) return idle === undefined || busy > idle ? { started: busy } : {}
  return idle !== undefined && idle >= busy ? { started: busy, ended: idle } : {}
}

export function toRow(
  session: ChildSession,
  running: boolean,
  latestOutcome?: ChildSession["outcome"],
  options?: ModelOptions,
  live: LiveState = {},
): Row {
  const t = session.tokens
  const state = status(session, running, latestOutcome, live)
  return {
    id: session.id,
    ...(session.parentID ? { parentID: session.parentID } : {}),
    agent: session.agent ?? "?",
    model: modelLabel(session.model, options),
    modelFull: modelLabel(session.model, { ...options, maxModel: Number.POSITIVE_INFINITY }),
    status: state,
    input: t.input + t.cache.read + t.cache.write,
    output: t.output + t.reasoning,
    cost: session.cost,
    created: session.time.created,
    title: session.title?.trim() || undefined,
    ...runTimes(session, isActive(state), live),
  }
}

/** Direct children of `parentID`, sorted by creation time. */
export function children(parentID: string, sessions: readonly ChildSession[]): ChildSession[] {
  const seen = new Set<string>()
  return sessions
    .filter((s) => s.parentID === parentID && !seen.has(s.id) && seen.add(s.id))
    .sort((a, b) => a.time.created - b.time.created)
}

/** Deepest sub-agent level shown below the open session (children are level 1). */
export const DEPTH_MAX = 3

/**
 * Descendants of `rootID` down to `maxDepth` levels, each once, in tree
 * order: every session is followed by its own descendants, siblings by
 * creation time. Sessions outside the tree, duplicates, and cycles are
 * ignored.
 */
export function descendants(rootID: string, sessions: readonly ChildSession[], maxDepth = DEPTH_MAX): ChildSession[] {
  const byParent = new Map<string, ChildSession[]>()
  const seen = new Set<string>()
  for (const s of sessions) {
    if (!s.parentID || seen.has(s.id)) continue
    seen.add(s.id)
    const list = byParent.get(s.parentID) ?? []
    list.push(s)
    byParent.set(s.parentID, list)
  }
  const result: ChildSession[] = []
  const visited = new Set<string>([rootID])
  const walk = (id: string, depth: number) => {
    if (depth > maxDepth) return
    const list = [...(byParent.get(id) ?? [])].sort((a, b) => a.time.created - b.time.created)
    for (const s of list) {
      if (visited.has(s.id)) continue
      visited.add(s.id)
      result.push(s)
      walk(s.id, depth + 1)
    }
  }
  walk(rootID, 1)
  return result
}

export function total(rows: readonly Row[]): Total {
  return rows.reduce<Total>(
    (acc, l) => ({
      count: acc.count + 1,
      running: acc.running + (isActive(l.status) ? 1 : 0),
      input: acc.input + l.input,
      output: acc.output + l.output,
      cost: acc.cost + l.cost,
    }),
    { count: 0, running: 0, input: 0, output: 0, cost: 0 },
  )
}

/** 950 → `950`, 41,673 → `42k`, 1,234,567 → `1.2M`. */
export function shortNumber(n: number): string {
  if (n < 1000) return String(n)
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k`
  return `${(n / 1_000_000).toFixed(n < 10_000_000 ? 1 : 0)}M`
}

/** Elapsed time: `42s`, `12m`, `1h05`, `23h`, `3d` (4 columns at most). */
export function shortDuration(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  if (s < 60) return `${s}s`
  if (s < 3600) return `${Math.floor(s / 60)}m`
  const h = Math.floor(s / 3600)
  if (h < 10) return `${h}h${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}`
  if (h < 24) return `${h}h`
  return `${Math.floor(h / 24)}d`
}

/**
 * Duration of the latest run: elapsed time for an active sub-agent, run
 * time for a finished one, undefined if unknown.
 */
export function duration(row: Row, now: number): number | undefined {
  if (row.started === undefined) return undefined
  if (isActive(row.status)) return Math.max(0, now - row.started)
  return row.ended === undefined ? undefined : row.ended - row.started
}

/** Cost in dollars, with three decimals for positive amounts below $0.01. */
export function shortCost(c: number): string {
  return `$${c.toFixed(c > 0 && c < 0.01 ? 3 : 2)}`
}

/**
 * Color role mapped to a theme token in tui.tsx. `read` and `produced` are
 * In (orange) and Out (green) for an active sub-agent. `normal` is regular
 * text, `muted` is dimmed, `running` is an orange dot, `error` a red dot,
 * `blocked` the symbol of a sub-agent waiting for the user, `title` bold
 * "Sub-agents", and `open` / `stop` the buttons of an expanded block.
 */
export type Role = "normal" | "read" | "produced" | "muted" | "running" | "error" | "blocked" | "title" | "open" | "stop"

export interface Segment {
  readonly text: string
  readonly role: Role
}

/** Expanded part of a block, under its header line. */
export interface Details {
  /** Columns before the block's frame: the row indentation plus 2 (under the symbol). */
  readonly inset: number
  /** Content width inside the frame (left rule, one column of padding on each side). */
  readonly width: number
  /**
   * Full task title, wrapped, then an empty line, then Model (only if the
   * header truncates it), Status, Time (if known), Tokens, and Cost (if
   * positive). Empty lines separate the groups.
   */
  readonly lines: readonly (readonly Segment[])[]
  /** Button labels; `stop` only for a running or waiting sub-agent. */
  readonly open: string
  readonly stop?: string
}

/**
 * One block per sub-agent. Collapsed: one header line,
 * `▸ • EXPERT - nova#medium` (role name, then model). Expanded (`▾`):
 * `details` as well.
 */
export interface DisplayRow {
  readonly id: string
  readonly status: Status
  /** Nesting level: 1 for a direct child. */
  readonly depth: number
  /** Spaces before the arrow for a nested sub-agent (2 per level). */
  readonly indent: string
  readonly expanded: boolean
  /** `▸` collapsed, `▾` expanded. */
  readonly arrow: string
  /**
   * One column: `•` (U+2022, the dot of OpenCode's MCP sidebar section), or
   * `?` for a sub-agent waiting for the user.
   */
  readonly symbol: string
  readonly dot: Role
  /** Header after the symbol and its space: role name, separator, model ID, variant. */
  readonly segments: readonly Segment[]
  /** The whole header line: indent, arrow, symbol, then `segments`. */
  readonly text: string
  /** Running or waiting: the Stop button applies. */
  readonly active: boolean
  readonly details?: Details
}

export interface Layout {
  /** Joined `titleSegments`. */
  readonly title: string
  /**
   * Bold "Sub-agents", the count, then the In | Out totals and a positive
   * cost at the right edge if they fit. Narrower: a muted compact title that
   * drops the cost, the label, and the count before it would cut a total.
   */
  readonly titleSegments: readonly Segment[]
  readonly rows: readonly DisplayRow[]
  /** `+2 more` when some sub-agents are hidden. */
  readonly remainder?: string
}

export const DEFAULT_WIDTH = 42
/** Default maximum model label length (`maxModel` option), in the expanded block and the dialog. */
export const MODEL_MAX = 15
/** Maximum number of sub-agents (blocks) shown in the panel. */
export const MAX_ROWS = 6
const TITLE = "Sub-agents"
/** Expanded block: label column and task title lines. */
const LABEL_WIDTH = 8
const TASK_LINES = 6

/**
 * Display name of an agent: a label from the `labels` option, else the name
 * the harness gives (AgentInfo.name), else the agent ID. No name is built in.
 */
export type AgentNamer = (agent: string) => string | undefined

export { parseLabels } from "./settings"

/**
 * The role shown in capitals: the namer's answer, else the agent ID. A name
 * that is blank or has characters not one column wide (see cleanLabel) is
 * skipped, so that it cannot break the line widths.
 */
export function roleName(agent: string, namer?: AgentNamer): string {
  const name = namer?.(agent)
  // Checked in capitals: a few letters gain a combining mark when capitalized.
  return (name !== undefined ? cleanLabel(name.toUpperCase()) : undefined) ?? agent.toUpperCase()
}

/** `EXPERT - nova#medium`: the label of a sub-agent in the panel, the dialog, and the stop confirmation. */
export function agentLabel(row: Pick<Row, "agent" | "model">, namer?: AgentNamer): string {
  return `${roleName(row.agent, namer)} - ${row.model}`
}

/**
 * Wraps text to `n` columns on spaces, splitting longer words, in at most
 * `max` lines (the last one ends with an ellipsis if text remains).
 */
export function wrap(text: string, n: number, max = TASK_LINES): string[] {
  if (n <= 0 || max <= 0) return []
  const words = text.replace(/\s+/g, " ").trim().split(" ").filter(Boolean)
  const lines: string[] = []
  let line = ""
  for (let word of words) {
    while (word.length > n) {
      if (line) {
        lines.push(line)
        line = ""
      }
      lines.push(word.slice(0, n))
      word = word.slice(n)
    }
    if (!word) continue
    if (!line) line = word
    else if (line.length + 1 + word.length <= n) line += ` ${word}`
    else {
      lines.push(line)
      line = word
    }
  }
  if (line) lines.push(line)
  if (lines.length <= max) return lines
  const shown = lines.slice(0, max)
  const last = shown[max - 1]!
  shown[max - 1] = last.length < n ? `${last}…` : truncate(last, n)
  return shown
}

/** Sub-agents in progress: running or waiting for the user. */
export function isActive(status: Status): boolean {
  return status === "running" || status === "blocked"
}

const rank = (l: Row) => (l.status === "blocked" ? 0 : l.status === "running" ? 1 : 2)

/** Blocked rows first, then running rows, then newest first. */
export function sortRows(rows: readonly Row[]): Row[] {
  return [...rows].sort((a, b) => rank(a) - rank(b) || b.created - a.created)
}

export interface TreeRow {
  readonly row: Row
  /** 1 for a row whose parent is not listed (a direct child), 2 below it, and so on. */
  readonly depth: number
}

/**
 * Rows in tree order: each row is followed by its nested sub-agents.
 * Siblings are ordered like `sortRows`, ranking each one by the most urgent
 * status in its subtree, so that a nested sub-agent waiting for the user
 * lifts its whole branch to the top. Flat rows keep the `sortRows` order.
 */
export function orderRows(rows: readonly Row[]): TreeRow[] {
  const ids = new Set(rows.map((l) => l.id))
  const byParent = new Map<string | undefined, Row[]>()
  for (const l of rows) {
    const key = l.parentID && ids.has(l.parentID) && l.parentID !== l.id ? l.parentID : undefined
    const list = byParent.get(key) ?? []
    list.push(l)
    byParent.set(key, list)
  }
  const best = new Map<string, number>()
  const subtreeRank = (l: Row, path: Set<string>): number => {
    const known = best.get(l.id)
    if (known !== undefined) return known
    path.add(l.id)
    let r = rank(l)
    for (const c of byParent.get(l.id) ?? []) if (!path.has(c.id)) r = Math.min(r, subtreeRank(c, path))
    path.delete(l.id)
    best.set(l.id, r)
    return r
  }
  const result: TreeRow[] = []
  const placed = new Set<string>()
  const walk = (list: readonly Row[], depth: number) => {
    const sorted = [...list].sort((a, b) => subtreeRank(a, new Set()) - subtreeRank(b, new Set()) || b.created - a.created)
    for (const l of sorted) {
      if (placed.has(l.id)) continue
      placed.add(l.id)
      result.push({ row: l, depth })
      walk(byParent.get(l.id) ?? [], depth + 1)
    }
  }
  walk(byParent.get(undefined) ?? [], 1)
  // Rows caught in a parent cycle have no root: list them flat.
  walk(rows.filter((l) => !placed.has(l.id)), 1)
  return result
}

/**
 * Picks at most `max` rows from a tree order and keeps that order. Rows
 * waiting for the user come first, then running rows, then the rest in tree
 * order. A nested row is shown only with its listed ancestors, so the
 * hierarchy stays readable; a row whose branch does not fit is skipped.
 */
export function visibleRows(tree: readonly TreeRow[], max: number): TreeRow[] {
  if (tree.length <= max) return [...tree]
  const byId = new Map(tree.map((x) => [x.row.id, x]))
  const chosen = new Set<string>()
  const branch = (x: TreeRow): string[] => {
    const ids: string[] = []
    const seen = new Set<string>()
    for (let cur: TreeRow | undefined = x; cur && !chosen.has(cur.row.id) && !seen.has(cur.row.id); ) {
      seen.add(cur.row.id)
      ids.push(cur.row.id)
      cur = cur.depth > 1 && cur.row.parentID ? byId.get(cur.row.parentID) : undefined
    }
    return ids
  }
  const passes = [(x: TreeRow) => x.row.status === "blocked", (x: TreeRow) => x.row.status === "running", () => true]
  for (const pass of passes)
    for (const x of tree) {
      if (chosen.size >= max) break
      if (chosen.has(x.row.id) || !pass(x)) continue
      const ids = branch(x)
      if (chosen.size + ids.length <= max) for (const id of ids) chosen.add(id)
    }
  return tree.filter((x) => chosen.has(x.row.id))
}

/** Status words of the expanded block and the selection dialog. */
export const STATUS_LABELS: Readonly<Record<Status, string>> = {
  blocked: "waiting for you",
  running: "running",
  done: "done",
  error: "error",
  interrupted: "interrupted",
  waiting: "no outcome",
}

export interface LayoutOptions {
  /** Maximum number of sub-agents shown (`MAX_ROWS` by default). */
  readonly maxRows?: number
  /** Current time for the durations of active sub-agents (`Date.now()` by default). */
  readonly now?: number
  /** Expanded blocks (all collapsed by default). */
  readonly expanded?: (id: string) => boolean
  /** Agent display names (see `roleName`). */
  readonly namer?: AgentNamer
  /** Cost in the title and the Cost line (true by default). */
  readonly showCost?: boolean
  /**
   * Show only running or waiting sub-agents and their parents. The title's
   * count and totals still cover every sub-agent; `+N more` counts the rest.
   */
  readonly hideFinished?: boolean
}

/** Cuts segments to `n` columns in total, with an ellipsis if shortened. */
function clipSegments(segments: readonly Segment[], n: number): Segment[] {
  const length = segments.reduce((a, x) => a + x.text.length, 0)
  if (length <= n) return [...segments]
  const out: Segment[] = []
  let room = n
  for (const x of segments) {
    if (room <= 0) break
    const text = x.text.length < room ? x.text : truncate(x.text, room)
    out.push({ text, role: x.role })
    room -= text.length
  }
  return out
}

/** Panel title: label and count on the left, totals and cost on the right. */
function titleOf(rows: readonly Row[], width: number, showCost = true): Segment[] {
  const t = total(rows)
  const count = String(t.count)
  const counts = `${shortNumber(t.input)} | ${shortNumber(t.output)}`
  const cost = showCost && t.cost > 0 ? ` · ${shortCost(t.cost)}` : ""
  const left = TITLE.length + 3 + count.length
  for (const right of [counts + cost, counts]) {
    if (left + 1 + right.length <= width)
      return [
        { text: TITLE, role: "title" },
        { text: ` · ${count}`, role: "muted" },
        { text: " ".repeat(width - left - right.length) + right, role: "muted" },
      ]
  }
  const candidates = [`${TITLE} · ${count} · ${counts}`, `Agents · ${count} · ${counts}`, `${count} · ${counts}`, counts, `${shortNumber(t.input)}|${shortNumber(t.output)}`]
  const compact = candidates.find((c) => c.length <= width) ?? candidates[candidates.length - 1]!
  return [{ text: truncate(compact, width), role: "muted" }]
}

/** Splits a model label into its ID and its `#variant` (shown dimmer). */
function modelSegments(label: string, role: Role): Segment[] {
  const k = label.lastIndexOf("#")
  if (k <= 0) return [{ text: label, role }]
  return [
    { text: label.slice(0, k), role },
    { text: label.slice(k), role: "muted" },
  ]
}

/**
 * Token counts in an expanded block, In and Out always whole when the
 * content is 9 columns or more: `Tokens  1.2k in · 4.3k out`, else
 * `Tokens  1.2k | 4.3k` (In | Out, as in the title), else one line each
 * (`In  1.2k`, `Out 4.3k`); below that, cut to the width.
 */
export function tokenLines(input: number, output: number, active: boolean, cw: number): Segment[][] {
  const i: Segment = { text: shortNumber(input), role: active ? "read" : "normal" }
  const o: Segment = { text: shortNumber(output), role: active ? "produced" : "normal" }
  const label = (t: string, w: number): Segment => ({ text: t.padEnd(w), role: "muted" })
  const len = (x: readonly Segment[]) => x.reduce((n, s) => n + s.text.length, 0)
  const full = [label("Tokens", LABEL_WIDTH), i, { text: " in · ", role: "muted" as Role }, o, { text: " out", role: "muted" as Role }]
  if (len(full) <= cw) return [full]
  const compact = [label("Tokens", LABEL_WIDTH), i, { text: " | ", role: "muted" as Role }, o]
  if (len(compact) <= cw) return [compact]
  return [clipSegments([label("In", 4), i], cw), clipSegments([label("Out", 4), o], cw)]
}

/**
 * One block per sub-agent, `max` at most. The header line never exceeds
 * `width`: `▸ • EXPERT - nova#medium`, the role name (never abbreviated)
 * then the model, variant dimmer. Nested rows are indented. When narrow,
 * the model shortens first, keeping its variant if possible; the role is
 * cut only if it alone is wider than the room. An expanded block adds its
 * details within the width. Totals and cost are in the title only.
 */
export function layout(rows: readonly Row[], width = DEFAULT_WIDTH, options: LayoutOptions = {}): Layout {
  const max = options.maxRows ?? MAX_ROWS
  const now = options.now ?? Date.now()
  const isExpanded = options.expanded ?? (() => false)
  let ordered = orderRows(rows)
  if (options.hideFinished) {
    // Keep active rows (or with background work) and their listed
    // ancestors, so the hierarchy reads.
    const byId = new Map(rows.map((l) => [l.id, l]))
    const keep = new Set<string>()
    for (const l of rows) {
      if (!isActive(l.status) && !l.background) continue
      for (let cur: Row | undefined = l; cur && !keep.has(cur.id); cur = cur.parentID ? byId.get(cur.parentID) : undefined) keep.add(cur.id)
    }
    ordered = ordered.filter((x) => keep.has(x.row.id))
  }
  const tree = visibleRows(ordered, max)
  const visible = tree.map((x) => x.row)
  const indents = tree.map((x) => 2 * (Math.min(x.depth, DEPTH_MAX) - 1))
  const W = Math.max(0, width)
  const PREFIX = 4 // arrow, space, symbol, space
  const SEP = " - "
  const displayRows = visible.map((l, i): DisplayRow => {
    const active = isActive(l.status)
    const role: Role = active ? "normal" : "muted"
    const indentWidth = Math.min(indents[i]!, Math.max(0, W - PREFIX - 1))
    const indent = " ".repeat(indentWidth)
    const expanded = isExpanded(l.id)
    const arrow = expanded ? "▾" : "▸"
    const symbol = l.status === "blocked" ? "?" : "•"
    // The role is never abbreviated: the model shortens first (variant kept
    // if possible); only a width too small for the role itself cuts it.
    const name = roleName(l.agent, options.namer)
    const room = W - indentWidth - PREFIX
    const shown = fitModel(l.model, Math.max(0, room - name.length - SEP.length))
    const segments = clipSegments(
      [{ text: name, role: active ? "title" : "muted" }, ...(shown ? [{ text: SEP, role: "muted" as Role }, ...modelSegments(shown, role)] : [])],
      Math.max(0, room),
    )
    const text = `${indent}${arrow} ${symbol} ${segments.map((x) => x.text).join("")}`
    // Something to stop: the turn runs or waits, or background work goes on.
    const stoppable = active || (l.background ?? 0) > 0
    let details: Details | undefined
    if (expanded) {
      const inset = indentWidth + 2
      const cw = Math.max(0, W - inset - 3) // left rule and padding on both sides
      const field = (label: string, value: readonly Segment[]): Segment[] =>
        clipSegments([{ text: label.padEnd(LABEL_WIDTH), role: "muted" }, ...value], cw)
      const d = duration(l, now)
      const full = l.modelFull ?? l.model
      const statusRole: Role = l.status === "blocked" ? "blocked" : l.status === "running" ? "running" : l.status === "error" ? "error" : "normal"
      const task = wrap(l.title ?? "", cw).map((x): Segment[] => [{ text: x, role: "normal" }])
      const fields: Segment[][] = [
        ...(shown !== full ? [field("Model", modelSegments(full, "normal"))] : []),
        field("Status", [{ text: STATUS_LABELS[l.status], role: statusRole }]),
        ...(d === undefined ? [] : [field("Time", [{ text: shortDuration(d), role: "normal" }])]),
        ...tokenLines(l.input, l.output, active, cw),
        ...((l.background ?? 0) > 0 ? [field("Tasks", [{ text: `${l.background} in background`, role: "running" }])] : []),
        ...(options.showCost !== false && l.cost > 0 ? [field("Cost", [{ text: shortCost(l.cost), role: "normal" }])] : []),
      ]
      const roomy = cw >= 14
      details = {
        inset,
        width: cw,
        lines: [...task, ...(task.length ? [[]] : []), ...fields],
        open: roomy ? " Open " : "Open",
        ...(stoppable ? { stop: roomy ? " Stop " : "Stop" } : {}),
      }
    }
    return {
      id: l.id,
      status: l.status,
      depth: tree[i]!.depth,
      indent,
      expanded,
      arrow,
      symbol,
      dot: l.status === "blocked" ? "blocked" : l.status === "running" ? "running" : l.status === "error" ? "error" : "muted",
      segments,
      text,
      active,
      ...(details ? { details } : {}),
    }
  })
  const titleSegments = titleOf(rows, W, options.showCost !== false)
  const title = titleSegments.map((x) => x.text).join("")
  const hidden = rows.length - visible.length
  return { title, titleSegments, rows: displayRows, remainder: hidden > 0 ? `+${hidden} more` : undefined }
}

export interface PickerOption {
  readonly title: string
  readonly value: string
  readonly description?: string
  readonly footer: string
}

/**
 * Every sub-agent for the selection dialog, in panel order: agent and
 * model as the title, the task as the description, and the status with
 * In | Out counts in the footer.
 */
export function pickerOptions(rows: readonly Row[], now = Date.now(), namer?: AgentNamer): PickerOption[] {
  return orderRows(rows).map(({ row: l, depth }) => {
    const d = duration(l, now)
    const nesting = depth > 1 ? `${"  ".repeat(depth - 2)}↳ ` : ""
    return {
      title: `${nesting}${l.status === "blocked" ? "? " : ""}${agentLabel(l, namer)}`,
      value: l.id,
      ...(l.title ? { description: l.title.replace(/\s+/g, " ") } : {}),
      footer: [STATUS_LABELS[l.status], ...(d === undefined ? [] : [shortDuration(d)]), `${shortNumber(l.input)} | ${shortNumber(l.output)}`].join(" · "),
    }
  })
}
