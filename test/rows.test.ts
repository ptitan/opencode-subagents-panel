// Panel logic tests. Run from dev/: `bun test ../test`.
// Fixtures only: the last test builds an in-memory database shaped like
// OpenCode's, with made-up sessions. Nothing is read from the machine.

import { Database } from "bun:sqlite"
import { describe, expect, test } from "bun:test"
import { agentLabel, parseLabels, roleName, applyPending, wrap, children, DEFAULT_WIDTH, descendants, orderRows, fitModel, layout, modelLabel, pickerOptions, runTimes, shortCost, shortDuration, shortNumber, toRow, total, type ChildSession, type Row } from "../src/rows"

const zero = { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }
const fixture = (p: Partial<ChildSession> & { id: string }): ChildSession => ({ cost: 0, tokens: zero, time: { created: 0 }, ...p })

describe("fixtures", () => {
  test("compact model label", () => {
    expect(modelLabel({ id: "nova", providerID: "acme", variant: "medium" })).toBe("nova#medium")
    expect(modelLabel({ id: "meteor", providerID: "acme", variant: "default" })).toBe("meteor")
    expect(modelLabel({ id: "claude-meteor-4-20250514", providerID: "acme" })).toBe("meteor-4")
    expect(modelLabel({ id: "orbi4-max-preview", providerID: "example-plan", variant: "xhigh" }, { maxModel: 14 })).toBe("orbi4-m…#xhigh")
    expect(modelLabel({ id: "lyr-5.3", providerID: "example-host" }, { showProvider: true, maxModel: 22 })).toBe("example-host/lyr-5.3")
    expect(modelLabel({ id: "lyr-5.3", providerID: "example-host" }, { showProvider: true })).toBe("example-host/l…")
    expect(modelLabel(undefined)).toBe("?")
  })

  test("a single model limit: 15 by default, set by maxModel", () => {
    const m = { id: "ace-6.1-max-extra", providerID: "globex", variant: "high" }
    expect(modelLabel(m)).toBe("ace-6.1-m…#high")
    expect(modelLabel(m, { maxModel: 22 })).toBe("ace-6.1-max-extra#high")
    // The label is what the expanded block and the dialog show.
    // The header shows the limited label; the expanded block gives it in full.
    const r = toRow(fixture({ id: "a", model: m }), false)
    expect([r.model, r.modelFull]).toEqual(["ace-6.1-m…#high", "ace-6.1-max-extra#high"])
    expect(layout([r], 42, { expanded: () => true }).rows[0]!.details!.lines[0]!.map((x) => x.text).join("")).toBe("Model   ace-6.1-max-extra#high")
  })

  test("long model or variant fits the maximum width", () => {
    const long = modelLabel({ id: "claude-nova-super-extra-long-model-name", providerID: "acme", variant: "very-long-variant" }, { showProvider: true, maxModel: 16 })
    expect(long.length).toBeLessThanOrEqual(16)
    expect(long).toContain("…")
    const v = modelLabel({ id: "nova", providerID: "acme", variant: "a-very-very-long-variant-name" }, { maxModel: 12 })
    expect(v.length).toBeLessThanOrEqual(12)
    expect(fitModel("ace-6.1-max#high", 40)).toBe("ace-6.1-max#high")
    expect(fitModel("ace-6.1-max#high", 12)).toBe("ace-6.…#high")
  })

  test("status priority: running, then event outcome, then stored outcome", () => {
    const s = fixture({ id: "a", outcome: "succeeded", time: { created: 0, idle: 1 } })
    expect(toRow(s, true).status).toBe("running")
    expect(toRow(s, false, "failed").status).toBe("error")
    expect(toRow(s, false).status).toBe("done")
    expect(toRow(fixture({ id: "b" }), false).status).toBe("waiting")
    expect(toRow(fixture({ id: "c", outcome: "interrupted" }), false).status).toBe("interrupted")
  })

  test("a pending permission or form marks the sub-agent as blocked", () => {
    const s = fixture({ id: "a", outcome: "succeeded", time: { created: 0, idle: 1 } })
    expect(toRow(s, true, undefined, undefined, { blocked: true }).status).toBe("blocked")
    expect(toRow(s, false, "failed", undefined, { blocked: true }).status).toBe("blocked")
    expect(toRow(s, true, undefined, undefined, { blocked: false }).status).toBe("running")
  })

  test("pending requests tracked from events survive a stale, empty store list", () => {
    let m = applyPending({}, { type: "ask", sessionID: "a", id: "per_1" })
    m = applyPending(m, { type: "ask", sessionID: "a", id: "per_1" }) // duplicate event
    m = applyPending(m, { type: "ask", sessionID: "a", id: "frm_1" })
    expect(m).toEqual({ a: ["per_1", "frm_1"] })
    // The store list was reset to [] by a late sync answer: the row stays blocked.
    const s = fixture({ id: "a" })
    const blocked = ([] as unknown[]).length > 0 || (m.a?.length ?? 0) > 0
    expect(toRow(s, true, undefined, undefined, { blocked }).status).toBe("blocked")
    m = applyPending(m, { type: "settle", sessionID: "a", id: "per_1" })
    expect(m).toEqual({ a: ["frm_1"] })
    m = applyPending(m, { type: "settle", sessionID: "a", id: "frm_1" })
    expect(m).toEqual({})
    const same = applyPending(m, { type: "settle", sessionID: "b", id: "x" })
    expect(same).toBe(m) // no change, no new object (no reactive update)
    m = applyPending({ a: ["p"], b: ["q"] }, { type: "clear", sessionID: "a" })
    expect(m).toEqual({ b: ["q"] })
    expect(applyPending(m, { type: "reset" })).toEqual({})
  })

  test("direct children are sorted and deduplicated before totaling", () => {
    const list = [
      fixture({ id: "p" }),
      fixture({ id: "b", parentID: "p", time: { created: 2 }, cost: 0.5, tokens: { ...zero, output: 10 } }),
      fixture({ id: "a", parentID: "p", time: { created: 1 }, cost: 0.25, tokens: { ...zero, input: 3, cache: { read: 7, write: 0 } } }),
      fixture({ id: "a", parentID: "p", time: { created: 1 } }),
      fixture({ id: "x", parentID: "a", time: { created: 3 } }), // exclude grandchildren
    ]
    const f = children("p", list)
    expect(f.map((s) => s.id)).toEqual(["a", "b"])
    const t = total(f.map((s) => toRow(s, s.id === "b")))
    expect(t).toEqual({ count: 2, running: 1, input: 10, output: 10, cost: 0.75 })
  })

  test("descendants: nested sub-agents in tree order, each once, bounded depth", () => {
    const list = [
      fixture({ id: "b", parentID: "p", time: { created: 2 } }),
      fixture({ id: "a", parentID: "p", time: { created: 1 } }),
      fixture({ id: "a2", parentID: "a", time: { created: 4 } }),
      fixture({ id: "a1", parentID: "a", time: { created: 3 } }),
      fixture({ id: "a1x", parentID: "a1", time: { created: 5 } }),
      fixture({ id: "a1xy", parentID: "a1x", time: { created: 6 } }), // level 4
      fixture({ id: "a1", parentID: "a", time: { created: 3 } }), // duplicate
      fixture({ id: "o", parentID: "other", time: { created: 0 } }),
      fixture({ id: "p", parentID: "a1x", time: { created: 0 } }), // cycle back to the root
    ]
    expect(descendants("p", list).map((s) => s.id)).toEqual(["a", "a1", "a1x", "a2", "b"])
    expect(descendants("p", list, 1).map((s) => s.id)).toEqual(["a", "b"])
    expect(descendants("p", list, 4).map((s) => s.id)).toEqual(["a", "a1", "a1x", "a1xy", "a2", "b"])
    const rows = descendants("p", list).map((s) => toRow({ ...s, cost: 0.1, tokens: { ...zero, output: 1 } }, false))
    expect(total(rows)).toEqual({ count: 5, running: 0, input: 0, output: 5, cost: 0.5 })
  })

  test("compact number and cost formats", () => {
    expect(shortNumber(950)).toBe("950")
    expect(shortNumber(2099)).toBe("2.1k")
    expect(shortNumber(41673)).toBe("42k")
    expect(shortNumber(1_234_567)).toBe("1.2M")
    expect(shortNumber(10_400_000)).toBe("10M")
    expect(shortCost(0.04)).toBe("$0.04")
    expect(shortCost(0.004)).toBe("$0.004")
  })
})

// Names as the `labels` option of the README example would give them.
const configured = parseLabels({ developer: "Executor", peerreviewer: "Verifier", expert: "Expert" })
const cfg = (agent: string) => configured[agent]

const row = (p: Partial<Row> & { id: string }): Row => ({
  agent: "general", model: "nova#high", status: "done", input: 900_000, output: 43_000, cost: 0, created: 0, ...p,
})

describe("layout", () => {
  const width = (x: ReturnType<typeof layout>["rows"][number]) => x.text.length

  test("collapsed header: arrow, status symbol, ROLE - model (variant dimmer)", () => {
    const a = layout([
      row({ id: "r", status: "running", agent: "expert", model: "nova#medium", title: "Hidden while collapsed", started: 0, created: 2 }),
      row({ id: "d", status: "done", agent: "peerreviewer", model: "ace-6.1-m…#high", created: 1 }),
      row({ id: "u", status: "error", agent: "qa-bot", model: "meteor", created: 0 }),
    ])
    expect(a.rows.map((x) => x.text)).toEqual(["▸ • EXPERT - nova#medium", "▸ • PEERREVIEWER - ace-6.1-m…#high", "▸ • QA-BOT - meteor"])
    for (const x of a.rows) expect(width(x)).toBeLessThanOrEqual(42)
    expect(a.rows[0]!.segments.map((x) => [x.text, x.role])).toEqual([["EXPERT", "title"], [" - ", "muted"], ["nova", "normal"], ["#medium", "muted"]])
    expect(a.rows[1]!.segments.every((x) => x.role === "muted")).toBe(true) // finished: dimmed
    expect(a.rows.map((x) => x.dot)).toEqual(["running", "muted", "error"])
    expect(a.rows.every((x) => !x.expanded && x.arrow === "▸" && x.details === undefined)).toBe(true)
    expect(a.rows.map((x) => x.active)).toEqual([true, false, false])
    // No built-in names: the agent ID in capitals by default.
    expect([roleName("developer"), roleName("general"), roleName("toString")]).toEqual(["DEVELOPER", "GENERAL", "TOSTRING"])
    expect(agentLabel({ agent: "planner", model: "comet#low" })).toBe("PLANNER - comet#low")
    // A namer (labels option, then AgentInfo.name) overrides it, in capitals.
    const namer = (a: string) => ({ planner: "Planner", expert: "  " } as Record<string, string>)[a]
    expect(agentLabel({ agent: "planner", model: "comet#low" }, namer)).toBe("PLANNER - comet#low")
    expect(roleName("expert", namer)).toBe("EXPERT") // a blank name falls back to the ID
    expect(layout([row({ id: "x", agent: "planner", model: "comet#low" })], 42, { namer }).rows[0]!.text).toBe("▸ • PLANNER - comet#low")
    expect(pickerOptions([row({ id: "x", agent: "planner" })], 0, namer)[0]!.title).toBe("PLANNER - nova#high")
  })

  test("blocked: ? symbol in its color, listed first", () => {
    const a = layout([row({ id: "r", status: "running", created: 3 }), row({ id: "b", status: "blocked", created: 1 })])
    expect(a.rows.map((x) => [x.id, x.symbol, x.dot])).toEqual([["b", "?", "blocked"], ["r", "•", "running"]])
  })

  test("expanded block: task title, Status, Time, Tokens, Cost, buttons; Model only if truncated", () => {
    const now = 1_000_000
    const l = [
      row({ id: "r", status: "running", agent: "expert", model: "nova#medium", modelFull: "nova#medium", input: 943_000, output: 31_000, cost: 0.04, started: now - 240_000, title: "Fix the three rendering tests that fail in the layout module" }),
      row({ id: "d", status: "done", agent: "planner", parentID: "r", created: 1, model: "ace-6.1-m…#high", modelFull: "ace-6.1-max-extra#high" }),
    ]
    const a = layout(l, 42, { now, expanded: () => true })
    const r = a.rows[0]!
    expect(r.arrow).toBe("▾")
    const text = (x: NonNullable<typeof r.details>) => x.lines.map((y) => y.map((s) => s.text).join(""))
    expect([r.details!.inset, r.details!.width]).toEqual([2, 37])
    expect(text(r.details!)).toEqual([
      "Fix the three rendering tests that",
      "fail in the layout module",
      "",
      "Status  running",
      "Time    4m",
      "Tokens  943k in · 31k out",
      "Cost    $0.04",
    ])
    for (const x of text(r.details!)) expect(x.length).toBeLessThanOrEqual(r.details!.width)
    expect(r.details!.lines[3]!.map((s) => s.role)).toEqual(["muted", "running"])
    expect(r.details!.lines[5]!.map((s) => s.role)).toEqual(["muted", "read", "muted", "produced", "muted"])
    expect([r.details!.open, r.details!.stop]).toEqual([" Open ", " Stop "])
    // Finished and nested, no title, cost, or time: no Stop; the truncated model in full.
    const d = a.rows[1]!
    expect(d.details!.inset).toBe(4)
    expect(d.details!.stop).toBeUndefined()
    expect(text(d.details!)).toEqual(["Model   ace-6.1-max-extra#high", "Status  done", "Tokens  900k in · 43k out"])
  })

  test("labels option: valid entries only", () => {
    expect(parseLabels({ developer: "Executor", " expert ": " Expert  lead ", bad: 3, empty: " ", "": "x", arr: ["a"] })).toEqual({ developer: "Executor", expert: "Expert lead" })
    for (const v of [undefined, null, "x", 3, ["a"], true]) expect(parseLabels(v)).toEqual({})
  })

  test("expanded blocks: chosen by ID, whatever the order; the row limit counts sub-agents", () => {
    const l = Array.from({ length: 9 }, (_, i) => row({ id: `s${i}`, created: i, status: i === 0 ? "running" : "done" }))
    const open = new Set(["s7", "s0", "s2"])
    const a = layout(l, 42, { expanded: (id) => open.has(id) })
    expect(a.rows.map((x) => x.id)).toEqual(["s0", "s8", "s7", "s6", "s5", "s4"])
    expect(a.rows.filter((x) => x.expanded).map((x) => x.id)).toEqual(["s0", "s7"]) // s2 is hidden, still expanded
    expect(a.remainder).toBe("+3 more")
    // A newer sub-agent shifts the order; the expanded ones stay expanded.
    const b = layout([...l, row({ id: "s9", created: 9, status: "running" })], 42, { expanded: (id) => open.has(id) })
    expect(b.rows.filter((x) => x.expanded).map((x) => x.id)).toEqual(["s0", "s7"])
    expect(layout(l).rows.every((x) => !x.expanded)).toBe(true) // all collapsed by default
  })

  test("long task titles are wrapped to at most six lines", () => {
    expect(wrap("a bb ccc dddd", 6)).toEqual(["a bb", "ccc", "dddd"])
    expect(wrap("abcdefghij", 4)).toEqual(["abcd", "efgh", "ij"])
    const many = wrap(Array.from({ length: 40 }, () => "word").join(" "), 10)
    expect(many.length).toBe(6)
    expect(many[5]!.endsWith("…")).toBe(true)
    for (const x of many) expect(x.length).toBeLessThanOrEqual(10)
    expect(wrap("", 10)).toEqual([])
  })

  test("nested headers are indented; the model shortens, the role never", () => {
    const l = [
      row({ id: "a", created: 1, agent: "expert", status: "running" }),
      row({ id: "a1", parentID: "a", created: 2, agent: "developer", model: "meteor#medium" }),
      row({ id: "a1x", parentID: "a1", created: 3, agent: "peerreviewer", model: "ace-6.1-max-extra#high" }),
    ]
    const a = layout(l, 32, { namer: cfg })
    expect(a.rows.map((x) => x.text)).toEqual(["▸ • EXPERT - nova#high", "  ▸ • EXECUTOR - meteor#medium", "    ▸ • VERIFIER - ace-6.1…#high"])
    for (const w of [8, 12, 16, 24, 30, 42]) for (const x of layout(l, w, { namer: cfg }).rows) expect(width(x)).toBeLessThanOrEqual(w)
    for (const w of [20, 24, 30, 42]) for (const x of layout(l, w, { namer: cfg }).rows) expect(x.text).toMatch(/(EXPERT|EXECUTOR|VERIFIER)/)
    expect(pickerOptions(l, 0, cfg).map((x) => x.title)).toEqual(["EXPERT - nova#high", "↳ EXECUTOR - meteor#medium", "  ↳ VERIFIER - ace-6.1-max-extra#high"])
  })

  test("narrow widths: the model shortens (variant kept), then goes; the role is cut last", () => {
    const l = [row({ id: "r", status: "running", agent: "peerreviewer", model: "ace-6.1-m…#high" })]
    const t = (w: number) => layout(l, w, { namer: cfg }).rows[0]!.text
    expect(t(42)).toBe("▸ • VERIFIER - ace-6.1-m…#high")
    expect(t(28)).toBe("▸ • VERIFIER - ace-6.1…#high")
    expect(t(23)).toBe("▸ • VERIFIER - ac…#high")
    expect(t(20)).toBe("▸ • VERIFIER - ace-…") // too narrow for the variant
    expect(t(12)).toBe("▸ • VERIFIER")
    expect(t(10)).toBe("▸ • VERIF…")
    for (let w = 4; w <= 42; w++) expect(t(w).length).toBeLessThanOrEqual(w)
    const e = layout(l, 12, { expanded: () => true }).rows[0]!.details!
    expect([e.open, e.stop]).toEqual(["Open", "Stop"]) // compact buttons when narrow
    for (const x of e.lines) expect(x.map((s) => s.text).join("").length).toBeLessThanOrEqual(e.width)
  })

  test("expanded block at narrow widths: In and Out stay whole (compact, then one line each)", () => {
    const tok = (w: number, depth = 0) => {
      const l = [row({ id: "p", created: 9 }), row({ id: "r", parentID: depth ? "p" : undefined, status: "running", input: 10_000_000, output: 377_000 })]
      const d = layout(l, w, { expanded: (id) => id === "r" }).rows.find((x) => x.id === "r")!.details!
      const lines = d.lines.map((x) => x.map((s) => s.text).join("")).filter((x) => /^(Tokens|In |Out)/.test(x))
      for (const x of d.lines) expect(x.map((s) => s.text).join("").length).toBeLessThanOrEqual(d.width)
      return lines
    }
    expect(tok(42)).toEqual(["Tokens  10M in · 377k out"])
    expect(tok(24)).toEqual(["Tokens  10M | 377k"])
    expect(tok(16)).toEqual(["In  10M", "Out 377k"])
    // Every width from 14 columns (9 of content), nested or not: both counts whole.
    for (let w = 14; w <= 42; w++)
      for (const depth of [0, 1]) {
        if (w - 2 * depth < 14) continue
        const all = tok(w, depth).join(" ")
        expect(all).toContain("10M")
        expect(all).toContain("377k")
      }
  })

  test("Stop stays offered when the turn is over but background work runs", () => {
    const l = [row({ id: "d", status: "done", background: 2 }), row({ id: "e", status: "done", created: 1 })]
    const a = layout(l, 42, { expanded: () => true })
    const d = a.rows.find((x) => x.id === "d")!.details!
    expect(d.stop).toBe(" Stop ")
    expect(d.lines.map((x) => x.map((s) => s.text).join(""))).toContain("Tasks   2 in background")
    expect(a.rows.find((x) => x.id === "e")!.details!.stop).toBeUndefined()
    // Hide finished keeps it: something still runs.
    expect(layout(l, 42, { hideFinished: true }).rows.map((x) => x.id)).toEqual(["d"])
  })

  test("title: count on the left, totals and cost at the right edge, compact when narrow", () => {
    const l = [row({ id: "a", input: 1_200, output: 4_300, cost: 0.04 }), row({ id: "b", input: 0, output: 0 })]
    const a = layout(l)
    expect(a.title).toBe("Sub-agents · 2         1.2k | 4.3k · $0.04")
    expect(a.titleSegments.map((x) => x.role)).toEqual(["title", "muted", "muted"])
    expect(layout(l, 30).title).toBe("Sub-agents · 2     1.2k | 4.3k")
    expect(layout(l, 24).title).toBe("Agents · 2 · 1.2k | 4.3k")
    expect(layout(l, 12).title).toBe("1.2k | 4.3k")
    for (let w = 9; w <= 42; w++) expect(layout(l, w).title).toMatch(/1\.2k ?\| ?4\.3k/)
    expect(layout([row({ id: "z", input: 0, output: 0 })]).title).toBe("Sub-agents · 1                       0 | 0")
  })

  test("no children means no rows to display", () => {
    const a = layout([])
    expect(a.rows).toEqual([])
    expect(a.remainder).toBeUndefined()
  })

  test("default width is 42", () => {
    expect(DEFAULT_WIDTH).toBe(42)
  })

  test("empty layout has no rows or remainder", () => {
    const a = layout([])
    expect(a.rows).toEqual([])
    expect(a.remainder).toBeUndefined()
  })

  test("running first, then newest; six rows at most, with +N more", () => {
    const l = Array.from({ length: 9 }, (_, i) => row({ id: `s${i}`, created: i, status: i === 0 ? "running" : "done" }))
    const a = layout(l)
    expect(a.rows.map((x) => x.id)).toEqual(["s0", "s8", "s7", "s6", "s5", "s4"])
    expect(a.remainder).toBe("+3 more")
    expect(layout(l.slice(0, 7)).remainder).toBe("+1 more")
    expect(layout(l.slice(0, 6)).remainder).toBeUndefined()
  })

  test("selection dialog lists every sub-agent in panel order", () => {
    const l = Array.from({ length: 9 }, (_, i) => row({ id: `s${i}`, created: i, agent: "developer", status: i === 2 ? "blocked" : i === 0 ? "running" : "done", title: i === 2 ? "Fix  the\nbug" : undefined }))
    const o = pickerOptions(l, Date.now(), cfg)
    expect(o.length).toBe(9)
    expect(o.map((x) => x.value).slice(0, 3)).toEqual(["s2", "s0", "s8"])
    expect(o[0]).toEqual({ title: "? EXECUTOR - nova#high", value: "s2", description: "Fix the bug", footer: "waiting for you · 900k | 43k" })
    expect(o[1]!.description).toBeUndefined()
    expect(o[2]!.footer).toBe("done · 900k | 43k")
  })

  test("durations: compact format", () => {
    expect([0, 42_000, 59_999, 60_000, 754_000, 3_900_000, 35_999_000, 36_000_000, 90_000_000].map(shortDuration)).toEqual(["0s", "42s", "59s", "1m", "12m", "1h05", "9h59", "10h", "1d"])
    expect(shortDuration(-5)).toBe("0s")
  })

  test("run times: latest start and end, unknown when inconsistent", () => {
    const s = (time: ChildSession["time"]) => fixture({ id: "a", time })
    expect(runTimes(s({ created: 1, busy: 10, idle: 70 }), false)).toEqual({ started: 10, ended: 70 })
    expect(runTimes(s({ created: 1, busy: 10 }), false)).toEqual({}) // finished without an end time
    expect(runTimes(s({ created: 1 }), true)).toEqual({}) // start unknown (before time_busy existed)
    expect(runTimes(s({ created: 1, busy: 100, idle: 70 }), true)).toEqual({ started: 100 })
    expect(runTimes(s({ created: 1, busy: 10, idle: 70 }), true)).toEqual({}) // stale store: start not seen yet
    // Events are fresher than the store: a new run, then its end.
    expect(runTimes(s({ created: 1, busy: 10, idle: 70 }), true, { busy: 200 })).toEqual({ started: 200 })
    expect(runTimes(s({ created: 1, busy: 200, idle: 70 }), false, { idle: 260 })).toEqual({ started: 200, ended: 260 })
    const r = toRow(s({ created: 1, busy: 1000, idle: 61_000 }), false, "succeeded")
    expect([r.started, r.ended]).toEqual([1000, 61_000])
  })

  test("the dialog footer shows the duration when known", () => {
    const o = pickerOptions([row({ id: "d", status: "done", started: 0, ended: 754_000 }), row({ id: "u", status: "done", created: -1 })], 0)
    expect(o.map((x) => x.footer)).toEqual(["done · 12m · 900k | 43k", "done · 900k | 43k"])
  })

  test("tree order: a nested sub-agent waiting for the user lifts its branch", () => {
    const l = [
      row({ id: "a", created: 1 }),
      row({ id: "b", created: 2, status: "running" }),
      row({ id: "a1", parentID: "a", created: 3 }),
      row({ id: "a2", parentID: "a", created: 4, status: "blocked" }),
      row({ id: "x", parentID: "missing", created: 0 }),
    ]
    expect(orderRows(l).map((x) => `${x.row.id}:${x.depth}`)).toEqual(["a:1", "a2:2", "a1:2", "b:1", "x:1"])
    // Flat rows keep the panel order.
    const flat = Array.from({ length: 5 }, (_, i) => row({ id: `s${i}`, created: i, status: i === 1 ? "running" : "done" }))
    expect(orderRows(flat).map((x) => x.row.id)).toEqual(["s1", "s4", "s3", "s2", "s0"])
    // A parent cycle does not hide rows.
    expect(orderRows([row({ id: "c", parentID: "d" }), row({ id: "d", parentID: "c" })]).length).toBe(2)
  })

  test("every sub-agent waiting for the user is shown before finished rows", () => {
    const l = [
      row({ id: "a", created: 10 }),
      row({ id: "a1", parentID: "a", created: 11, status: "blocked" }),
      ...[12, 13, 14, 15].map((c) => row({ id: `a${c}`, parentID: "a", created: c })),
      row({ id: "b", created: 1 }),
      row({ id: "b1", parentID: "b", created: 2, status: "blocked" }),
      row({ id: "r", created: 3, status: "running" }),
    ]
    const a = layout(l)
    const ids = a.rows.map((x) => x.id)
    expect(ids.length).toBe(6)
    for (const id of ["a1", "b1", "a", "b", "r"]) expect(ids).toContain(id) // blocked rows with their parents, then running
    expect(a.remainder).toBe("+3 more")
    // The hierarchy stays readable: each nested row follows its parent.
    for (const x of a.rows) if (x.depth > 1) expect(ids.indexOf(l.find((r) => r.id === x.id)!.parentID!)).toBeLessThan(ids.indexOf(x.id))
    expect(a.rows.find((x) => x.id === "b1")!.indent).toBe("  ")
    // Flat rows keep the previous selection.
    const flat = Array.from({ length: 9 }, (_, i) => row({ id: `s${i}`, created: i, status: i === 0 ? "running" : "done" }))
    expect(layout(flat).rows.map((x) => x.id)).toEqual(["s0", "s8", "s7", "s6", "s5", "s4"])
  })
})

// Rows shaped like the session_v2 table of the OpenCode database, in an
// in-memory SQLite database filled with made-up sessions: nothing is read
// from the machine.
function fakeDatabase(): Database {
  const db = new Database(":memory:")
  db.run(`create table session_v2 (
    id text primary key, parent_id text, agent text, model text, cost real,
    tokens_input integer, tokens_output integer, tokens_reasoning integer,
    tokens_cache_read integer, tokens_cache_write integer, idle_outcome text,
    time_created integer, time_busy integer, time_idle integer)`)
  const insert = db.prepare(`insert into session_v2 values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
  const model = (id: string, providerID: string, variant?: string) => JSON.stringify({ id, providerID, ...(variant ? { variant } : {}) })
  const sessions: [string, string | null, string | null, string | null, number, number, number, number, number, number, string | null, number, number | null, number | null][] = [
    ["ses_root", null, "build", model("nova", "acme", "high"), 0.5, 12000, 900, 0, 40000, 2000, "succeeded", 1000, 1000, 9000],
    ["ses_a", "ses_root", "general", model("claude-meteor-4-20250514", "acme"), 0.12, 4000, 300, 120, 9000, 500, "succeeded", 2000, 2000, 5000],
    ["ses_b", "ses_root", "explore", model("ace-6.1-max-extra", "globex", "high"), 0.031, 2500, 210, 800, 0, 0, "failed", 3000, 3000, 4000],
    ["ses_c", "ses_root", "review", model("orbi4-max-preview", "example-plan", "xhigh"), 0, 800, 40, 0, 0, 0, "interrupted", 4000, 4000, 4500],
    ["ses_d", "ses_root", "general", model("comet", "acme", "default"), 0.004, 300, 12, 0, 1200, 0, null, 5000, 5000, null],
    ["ses_e", "ses_root", "a-very-long-agent-name", model("lyr-5.3", "example-host"), 0.002, 150, 8, 0, 0, 0, "succeeded", 6000, 6000, 6500],
    ["ses_f", "ses_root", "explore", model("meteor", "acme", "medium"), 0.02, 900, 60, 30, 3000, 0, "succeeded", 7000, 7000, 8000],
    ["ses_a1", "ses_a", "explore", model("comet", "acme", "low"), 0.001, 100, 5, 0, 0, 0, "succeeded", 2500, 2500, 3000],
    ["ses_other", null, "build", model("nova", "acme"), 0, 0, 0, 0, 0, 0, null, 500, null, null],
  ]
  for (const row of sessions) insert.run(...row)
  return db
}

describe("database-shaped data (in-memory, made up)", () => {
  // Reconstructs the SessionInfo shape from session_v2.
  function readSessions(): ChildSession[] {
    const db = fakeDatabase()
    try {
      const rows = db
        .query(
          `select id, parent_id, agent, model, cost, tokens_input, tokens_output, tokens_reasoning,
                  tokens_cache_read, tokens_cache_write, idle_outcome, time_created, time_busy, time_idle
           from session_v2 where parent_id = (
             select parent_id from session_v2 where parent_id is not null
             group by parent_id order by count(*) desc limit 1)`,
        )
        .all() as any[]
      return rows.map((r) => ({
        id: r.id,
        parentID: r.parent_id ?? undefined,
        agent: r.agent ?? undefined,
        model: r.model ? JSON.parse(r.model) : undefined,
        cost: r.cost,
        tokens: {
          input: r.tokens_input,
          output: r.tokens_output,
          reasoning: r.tokens_reasoning,
          cache: { read: r.tokens_cache_read, write: r.tokens_cache_write },
        },
        outcome: r.idle_outcome || undefined,
        time: { created: r.time_created, busy: r.time_busy ?? undefined, idle: r.time_idle ?? undefined },
      }))
    } finally {
      db.close()
    }
  }

  test("the session with the most children yields one row per child and matching totals", () => {
    const sessions = readSessions()
    expect(sessions.length).toBe(6)
    const parent = sessions[0]!.parentID!
    expect(parent).toBe("ses_root")
    const rows = children(parent, sessions).map((s) => toRow(s, false))
    expect(rows.length).toBe(sessions.length)
    for (const l of rows) {
      expect(l.agent).not.toBe("")
      expect(l.model).not.toBe("?") // every child has a stored model
      expect(l.model.length).toBeLessThanOrEqual(15)
    }
    for (const width of [DEFAULT_WIDTH, 30, 20, 12]) for (const x of layout(rows, width).rows) expect(x.text.length).toBeLessThanOrEqual(width)
    const t = total(rows)
    expect(t.cost).toBeCloseTo(sessions.reduce((a, s) => a + s.cost, 0))
    const a = layout(rows)
    expect(a.rows.length).toBe(6)
    expect(a.remainder).toBeUndefined()
    expect(a.title.startsWith("Sub-agents · 6")).toBe(true)
  })
})
