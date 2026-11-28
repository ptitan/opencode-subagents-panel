// Stop logic (src/stop.ts) with a fake client that records every call.

import { describe, expect, test } from "bun:test"
import { backgroundWork, describeStop, describeStopAll, executeStop, prepareStopAll, stopReport, type JobLike, planStop, prepareStop, readSubtree, type StopClient, subtreeJobs, VERIFY_ROUNDS } from "../src/stop"

// P is the parent (outside the subtree), S a sibling. R is stopped:
// R → A, B; A → A1; A1 → A (a cycle).
const tree: Record<string, string[]> = { P: ["R", "S"], R: ["A", "B"], A: ["A1"], A1: ["A"], B: [], S: [] }
const job = (id: string, sessionID: string, kind = "shell", childSessionID?: string): JobLike => ({ id, kind, sessionID, status: "running", ...(childSessionID ? { childSessionID } : {}) })
const jobs: JobLike[] = [
  job("jR", "P", "subagent", "R"), // R's own job, owned by its parent
  job("jS", "P", "subagent", "S"), // the sibling: out
  job("shP", "P"), // the parent's shell: out
  job("jA", "R", "subagent", "A"),
  job("jA1", "A", "subagent", "A1"),
  job("shA1", "A1"),
  { ...job("old", "A1"), status: "completed" }, // finished: out
]

// `spawn`: when `after` is interrupted, `child` appears under `under`,
// running, with a running shell `sh<child>` (created between readings).
function fake(options: { active?: string[]; rewake?: string[]; fail?: string[]; spawn?: { after: string; under: string; child: string } } = {}) {
  const calls: string[] = []
  let active = new Set(options.active ?? [])
  let rewake = [...(options.rewake ?? [])]
  const client: StopClient = {
    async children(id) {
      calls.push(`list ${id}`)
      return tree[id] ?? []
    },
    async active() {
      return new Set(active)
    },
    async jobs(q) {
      // Like the server: owned by the session, or by its descendants.
      const under = (s: string, seen = new Set<string>()): boolean =>
        s === q.sessionID || (!seen.has(s) && (seen.add(s), Object.entries(tree).some(([p, cs]) => cs.includes(s) && under(p, seen))))
      return jobs.filter((j) => j.status === "running" && (q.kind ? j.kind === q.kind : true) && (q.descendants ? under(j.sessionID) : j.sessionID === q.sessionID))
    },
    async interrupt(id) {
      calls.push(`interrupt ${id}`)
      if (options.fail?.includes(id)) throw new Error("boom")
      const was = active.delete(id)
      const sp = options.spawn
      if (sp && sp.after === id && !tree[sp.under]!.includes(sp.child)) {
        tree[sp.under]!.push(sp.child)
        tree[sp.child] = []
        active.add(sp.child)
        jobs.push(job(`sh${sp.child}`, sp.child))
      }
      // A woken session: R runs again right after its interrupt, once.
      if (rewake.includes(id)) {
        rewake = rewake.filter((x) => x !== id)
        active.add(id)
      }
      return was
    },
    async cancel(id) {
      calls.push(`cancel ${id}`)
      const j = jobs.find((x) => x.id === id)
      if (j) Object.assign(j, { status: "cancelled" })
    },
    async pause() {},
  }
  return { client, calls, reset: () => (active = new Set(options.active ?? [])) }
}

const reopen = () => jobs.forEach((j) => j.id !== "old" && Object.assign(j, { status: "running" }))

describe("stop", () => {
  test("reads the subtree level by level, each session once despite the cycle", async () => {
    const { client } = fake()
    const t = await readSubtree(client, "R")
    expect(t.levels).toEqual([["R"], ["A", "B"], ["A1"]])
    expect([...t.ids].sort()).toEqual(["A", "A1", "B", "R"])
    expect(t.truncated).toBe(false)
    const small = await readSubtree(client, "R", 2)
    expect(small.truncated).toBe(true)
    expect(small.ids.size).toBe(2)
  })

  test("only the subtree's jobs: never the parent's, a sibling's, or finished ones", () => {
    const ids = new Set(["R", "A", "B", "A1"])
    expect(subtreeJobs(jobs, ids).map((j) => j.id)).toEqual(["jR", "jA", "jA1", "shA1"])
  })

  test("plan: deepest level first, the root last; summary for the confirmation", async () => {
    reopen()
    const { client } = fake({ active: ["R", "A1", "P", "S"] })
    const { tree: t, plan } = await prepareStop(client, "R", "P")
    expect(plan.steps).toEqual([
      { sessions: ["A1"], jobs: ["jA1", "shA1"] },
      { sessions: [], jobs: ["jA"] },
      { sessions: ["R"], jobs: ["jR"] },
    ])
    expect([plan.root, plan.nested, plan.tasks]).toEqual([true, 2, 1])
    expect(describeStop(plan)).toBe("Stops this sub-agent and 2 nested sub-agents, and cancels 1 background task.")
    expect(t.ids.has("P") || t.ids.has("S")).toBe(false)
  })

  test("execution follows the plan, touches nothing outside, and stops a session woken again", async () => {
    reopen()
    const { client, calls } = fake({ active: ["R", "A1", "P", "S"], rewake: ["R"] })
    const { tree: t, plan } = await prepareStop(client, "R", "P")
    calls.length = 0
    const result = await executeStop(client, { tree: t, plan }, () => prepareStop(client, "R", "P"))
    expect(calls.slice(0, 5)).toEqual(["interrupt A1", "cancel jA1", "cancel shA1", "cancel jA", "interrupt R"])
    expect(calls).toContain("cancel jR")
    expect(calls.filter((c) => c === "interrupt R").length).toBe(2) // woken once, stopped again
    expect(result.rewoken).toBe(1)
    expect(calls.some((c) => /\b(P|S|jS|shP)$/.test(c))).toBe(false)
    expect(result.failures).toEqual([])
  })

  test("a failure is reported, the rest still runs; verification rounds are bounded", async () => {
    reopen()
    const { client, calls } = fake({ active: ["R", "A1"], fail: ["A1"] })
    const { tree: t, plan } = await prepareStop(client, "R", "P")
    calls.length = 0
    const result = await executeStop(client, { tree: t, plan }, () => prepareStop(client, "R", "P"))
    expect(result.failures).toEqual(["interrupt A1"])
    expect(calls).toContain("interrupt R")
    expect(calls.filter((c) => c === "interrupt A1").length).toBe(1 + VERIFY_ROUNDS)
    // A1 still runs after the last check: counted and reported.
    expect(result.remaining).toBe(1)
    expect(stopReport(result, 6)!.message).toBe("1 stop request failed (of 6 at first): interrupt A1. Still running after the checks: 1 (sessions or background tasks).")
  })

  test("nothing running: an empty plan and an empty summary", async () => {
    jobs.forEach((j) => Object.assign(j, { status: "completed" }))
    const { client } = fake({ active: ["P"] })
    const { plan } = await prepareStop(client, "R", "P")
    expect(plan.steps).toEqual([])
    expect(describeStop(plan)).toBe("")
    reopen()
    expect(describeStop({ steps: [], includeRoot: true, root: false, nested: 1, tasks: 0, truncated: true })).toBe("Stops 1 nested sub-agent still running. Only the first 500 sessions of its tree are handled.")
  })

  test("stop-all: every sub-agent under the open session, never the session itself nor its own work", async () => {
    reopen()
    const extra = job("shP2", "P") // a shell of the open session P: left alone
    jobs.push(extra)
    const { client, calls } = fake({ active: ["P", "R", "A1", "S"], rewake: ["P"] })
    const { tree: t, plan } = await prepareStopAll(client, "P")
    expect(plan.includeRoot).toBe(false)
    expect(plan.steps.flatMap((s) => s.sessions)).toEqual(["A1", "R", "S"])
    expect(plan.steps.flatMap((s) => s.jobs).sort()).toEqual(["jA", "jA1", "jR", "jS", "shA1"])
    expect(describeStopAll(plan)).toBe("Stops 4 sub-agents, and cancels 1 background task. This session itself keeps running.")
    calls.length = 0
    const result = await executeStop(client, { tree: t, plan }, () => prepareStopAll(client, "P"))
    expect(calls.some((c) => c === "interrupt P" || c === "cancel shP" || c === "cancel shP2")).toBe(false)
    expect([result.rewoken, result.remaining]).toEqual([0, 0]) // P woken again is left alone
    expect(stopReport(result, 8)).toBeUndefined()
    jobs.pop()
    // Nothing running below: nothing to announce.
    jobs.forEach((j) => Object.assign(j, { status: "completed" }))
    expect(describeStopAll((await prepareStopAll(fake({ active: ["P"] }).client, "P")).plan)).toBe("")
    reopen()
  })

  test("a sub-agent created after the reading is found at the check and stopped, with its shell; never outside", async () => {
    reopen()
    const { client, calls } = fake({ active: ["R", "A1", "P", "S"], spawn: { after: "A1", under: "A", child: "N" } })
    const first = await prepareStop(client, "R", "P")
    expect(first.tree.ids.has("N")).toBe(false)
    calls.length = 0
    const result = await executeStop(client, first, () => prepareStop(client, "R", "P"))
    expect(calls).toContain("interrupt N")
    expect(calls).toContain("cancel shN")
    expect(calls.some((c) => /\b(P|S|jS|shP)$/.test(c))).toBe(false)
    expect([result.remaining, result.truncated]).toEqual([0, false])
    // Same for stop-all, which never stops the open session P.
    tree.A = tree.A!.filter((x) => x !== "N")
    delete tree.N
    jobs.splice(jobs.findIndex((j) => j.id === "shN"), 1)
    reopen()
    const all = fake({ active: ["R", "A1", "P"], spawn: { after: "A1", under: "A", child: "N" } })
    const r2 = await executeStop(all.client, await prepareStopAll(all.client, "P"), () => prepareStopAll(all.client, "P"))
    expect(all.calls).toContain("interrupt N")
    expect(all.calls).not.toContain("interrupt P")
    expect(r2.remaining).toBe(0)
    tree.A = tree.A!.filter((x) => x !== "N")
    delete tree.N
    jobs.splice(jobs.findIndex((j) => j.id === "shN"), 1)
    reopen()
  })

  test("an incomplete reading (more than 500 sessions) is reported", async () => {
    reopen()
    const { client } = fake({ active: ["R"] })
    const cut = async () => {
      const t = await readSubtree(client, "R", 2)
      return { tree: t, plan: planStop(t, [], new Set(["R"])) }
    }
    const result = await executeStop(client, await cut(), async () => {
      const t = await readSubtree(client, "R", 2)
      return { tree: t, plan: planStop(t, [], new Set()) }
    })
    expect([result.truncated, result.remaining]).toEqual([true, 0])
    expect(stopReport(result, 1)!.message).toBe("More than 500 sessions in the tree: the rest was not read nor stopped.")
  })

  test("background work per sub-agent: jobs started at or under it, not its own subagent job", () => {
    const rows = [{ id: "R", parentID: "P" }, { id: "A", parentID: "R" }, { id: "B", parentID: "R" }]
    // A1 is not loaded in the panel: its parent comes from the subagent job jA1.
    const w = backgroundWork(rows, jobs)
    expect(Object.fromEntries(w)).toEqual({ R: 3, A: 2 }) // R: jA, jA1, shA1; A: jA1, shA1
    expect(w.has("B")).toBe(false)
  })
})
