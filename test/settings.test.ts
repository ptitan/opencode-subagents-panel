// Settings (src/settings.ts) and the layout options they drive.

import { describe, expect, test } from "bun:test"
import { cleanLabel, DEFAULTS, parseLabels, parseNumber, resolve, sanitize, source } from "../src/settings"
import { agentLabel, layout, roleName, type Row } from "../src/rows"

const row = (p: Partial<Row> & { id: string }): Row => ({ agent: "general", model: "nova#high", status: "done", input: 900, output: 43, cost: 0, created: 0, ...p })

describe("settings", () => {
  test("defaults", () => {
    expect(DEFAULTS).toEqual({ labels: {}, showProvider: false, maxModel: 15, maxRows: 6, startExpanded: false, showCost: true, confirmStop: true, hideFinished: false, position: "top" })
  })

  test("menu over cli.json over defaults; labels merge per agent", () => {
    const cli = sanitize({ width: 42, maxRows: 8, showCost: false, labels: { expert: "Expert", planner: "Planner" } })
    const menu = sanitize({ maxRows: 3, labels: { expert: "Senior" } })
    const s = resolve(menu, cli)
    expect([s.maxRows, s.showCost, s.confirmStop]).toEqual([3, false, true])
    expect(s.labels).toEqual({ expert: "Senior", planner: "Planner" })
    expect([source("maxRows", menu, cli), source("showCost", menu, cli), source("hideFinished", menu, cli)]).toEqual(["menu", "cli.json", "default"])
    // Clearing the menu value falls back to cli.json, then to the default.
    expect(resolve({}, cli).maxRows).toBe(8)
    expect(resolve({}, {}).maxRows).toBe(6)
  })

  test("invalid values are ignored", () => {
    const bad = sanitize({ maxRows: 0, maxModel: 6.5, showCost: "yes", hideFinished: 1, labels: ["x"], startExpanded: true })
    expect(bad).toEqual({ labels: {}, startExpanded: true })
    for (const v of [null, "x", 3, [1]]) expect(sanitize(v)).toEqual({})
    expect([parseNumber(" 12 ", [1, 50]), parseNumber("0", [1, 50]), parseNumber("51", [1, 50]), parseNumber("3.5", [1, 50]), parseNumber("abc", [1, 50]), parseNumber("", [1, 50])]).toEqual([12, undefined, undefined, undefined, undefined, undefined])
  })

  test("hide finished: active rows and their parents only; totals and +N more unchanged", () => {
    const l = [
      row({ id: "a", created: 3 }),
      row({ id: "a1", parentID: "a", created: 4, status: "blocked" }),
      row({ id: "b", created: 2 }),
      row({ id: "c", created: 1, status: "running" }),
    ]
    const all = layout(l)
    const h = layout(l, 42, { hideFinished: true })
    expect(h.rows.map((x) => x.id)).toEqual(["a", "a1", "c"])
    expect(h.title).toBe(all.title)
    expect(h.remainder).toBe("+1 more")
    // Everything finished: no block, the title and +N more stay.
    const done = layout([row({ id: "x" }), row({ id: "y" })], 42, { hideFinished: true })
    expect([done.rows.length, done.remainder, done.title.startsWith("Sub-agents · 2")]).toEqual([0, "+2 more", true])
  })

  test("show cost off: no cost in the title nor in the expanded block; max rows", () => {
    const l = [row({ id: "a", cost: 0.04 }), row({ id: "b", created: 1 })]
    expect(layout(l).title).toContain("$0.04")
    const off = layout(l, 42, { showCost: false, expanded: () => true })
    expect(off.title).not.toContain("$")
    expect(off.rows[0]!.details!.lines.some((x) => x.some((s) => s.text.startsWith("Cost")))).toBe(false)
    expect(layout(l, 42, { maxRows: 1 }).remainder).toBe("+1 more")
  })

  test("position: top by default, bottom from cli.json or the menu; other values ignored", () => {
    expect(resolve({}, {}).position).toBe("top")
    const cli = sanitize({ position: "bottom" })
    expect(resolve({}, cli).position).toBe("bottom")
    expect(resolve(sanitize({ position: "top" }), cli).position).toBe("top")
    expect(source("position", {}, cli)).toBe("cli.json")
    for (const v of ["left", "Bottom", 1, true, null]) expect(sanitize({ position: v })).toEqual({})
  })

  test("labels: entries that would break the line widths are ignored", () => {
    expect(cleanLabel("  Exc  ")).toBe("Exc")
    expect(cleanLabel("Vérif.")).toBe("Vérif.")
    for (const bad of ["", "   ", "🤖", "Bot🤖", "専門家", "Ｅｘｐ", "e\u0301", "a\u0007b", "x\u200by"]) expect(cleanLabel(bad)).toBeUndefined()
    const labels = parseLabels({ developer: "DEV", expert: "🤖", lead: "長", planner: "a\u0000", peerreviewer: 12, researchers: " RSC " })
    expect(labels).toEqual({ developer: "DEV", researchers: "RSC" })
    expect(sanitize({ labels: { expert: "XPT", bad: "😀" } })).toEqual({ labels: { expert: "XPT" } })
  })

  test("a role name not one column per character falls back to the agent ID; widths stay exact", () => {
    const namer = (a: string) => ({ expert: "🤖 Expert", lead: "Lead", planner: "\u3000", general: "ǰob" } as Record<string, string>)[a]
    expect([roleName("expert", namer), roleName("lead", namer), roleName("planner", namer)]).toEqual(["EXPERT", "LEAD", "PLANNER"])
    // "ǰ" gains a combining mark in capitals: the ID is shown instead.
    expect(roleName("general", namer)).toBe("GENERAL")
    expect(agentLabel({ agent: "expert", model: "nova" }, namer)).toBe("EXPERT - nova")
    const rows = [row({ id: "a", agent: "expert" }), row({ id: "b", agent: "lead", created: 1 })]
    for (const w of [42, 20, 10]) for (const x of layout(rows, w, { namer }).rows) expect(x.text.length).toBeLessThanOrEqual(w)
  })

  test("default role: the agent's name in capitals, no built-in table", () => {
    expect([roleName("developer"), roleName("researchers"), roleName("peerreviewer")]).toEqual(["DEVELOPER", "RESEARCHERS", "PEERREVIEWER"])
    const labels = resolve({}, sanitize({ labels: { developer: "DEV" } })).labels
    expect(roleName("developer", (a) => labels[a])).toBe("DEV")
  })

  test("wide emoji labels are refused; the line stays within the width", () => {
    for (const bad of ["Review ✅", "⌛", "Done ✔️"]) expect(cleanLabel(bad)).toBeUndefined()
    for (const ok of ["Vérif.", "Équipe", "Ça va", "Naïve-Œuvre"]) expect(cleanLabel(ok)).toBe(ok)
    const labels = parseLabels({ review: "Review ✅", expert: "Expert" })
    expect(labels).toEqual({ expert: "Expert" })
    const l = layout([row({ id: "a", agent: "review", model: "nova#high" }), row({ id: "b", agent: "expert", created: 1 })], 42, { namer: (a) => ({ review: "Review ✅", expert: "Expert" } as Record<string, string>)[a] })
    for (const x of l.rows) expect(Bun.stringWidth(x.text)).toBeLessThanOrEqual(42)
  })
})
