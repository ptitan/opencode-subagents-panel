// Stopping a sub-agent with everything it started, like OpenCode's native
// "Interrupt subagent" (composer, ctrl+d), which interrupts the session if it
// runs and cancels the running background jobs of its subtree. The subtree is
// read again through the client when the stop is confirmed, independently of
// what the panel has loaded. No OpenCode or Solid imports: the client is
// passed in, so the logic is tested with a fake one.

/** The fields of a background job (JobInfo) used here. */
export interface JobLike {
  readonly id: string
  readonly kind: string
  /** Owning session: the one that started the job. */
  readonly sessionID: string
  readonly status: string
  /** For a `subagent` job: the sub-agent's own session. */
  readonly childSessionID?: string
}

/** The OpenCode calls needed, adapted from the client in tui.tsx. */
export interface StopClient {
  /** IDs of a session's direct children (every page). */
  children(parentID: string): Promise<readonly string[]>
  /** Sessions running right now (session.active). */
  active(): Promise<ReadonlySet<string>>
  /** Running background jobs (experimental.job.list with status "running"). */
  jobs(query: { readonly sessionID: string; readonly descendants?: boolean; readonly kind?: "subagent" }): Promise<readonly JobLike[]>
  /** session.interrupt without `resume`: true if an execution was stopped. */
  interrupt(sessionID: string): Promise<boolean>
  /** experimental.job.cancel. */
  cancel(jobID: string): Promise<void>
  /** Waits before checking again. */
  pause(ms: number): Promise<void>
}

/** At most this many sessions are read in a subtree. */
export const SUBTREE_MAX = 500
/** Concurrent list requests while reading a subtree. */
const READ_BATCH = 8
/** Checks after the stop, and the wait before each. */
export const VERIFY_ROUNDS = 3
export const VERIFY_DELAY = 700

export interface Subtree {
  readonly root: string
  /** Level by level: `[root]`, its children, their children… */
  readonly levels: readonly (readonly string[])[]
  readonly ids: ReadonlySet<string>
  /** More than SUBTREE_MAX sessions: the rest is not handled. */
  readonly truncated: boolean
}

/** Reads the subtree of `root` level by level, each session once (cycles are cut). */
export async function readSubtree(client: Pick<StopClient, "children">, root: string, max = SUBTREE_MAX): Promise<Subtree> {
  const ids = new Set([root])
  const levels: string[][] = [[root]]
  let truncated = false
  let level = [root]
  while (level.length > 0) {
    const next: string[] = []
    for (let i = 0; i < level.length; i += READ_BATCH) {
      const lists = await Promise.all(level.slice(i, i + READ_BATCH).map((id) => client.children(id)))
      for (const list of lists)
        for (const child of list) {
          if (ids.has(child)) continue // already seen: a duplicate or a cycle
          if (ids.size >= max) {
            truncated = true
            continue
          }
          ids.add(child)
          next.push(child)
        }
    }
    if (next.length > 0) levels.push(next)
    level = next
  }
  return { root, levels, ids, truncated }
}

/** The session a job works for: the sub-agent for a `subagent` job, else its owner. */
export function jobTarget(job: JobLike): string {
  return job.kind === "subagent" && job.childSessionID ? job.childSessionID : job.sessionID
}

/**
 * Running jobs of the subtree, each once: a job working for a subtree
 * session (the root's own `subagent` job included, though its parent owns
 * it) or started by one. Jobs of the parent, of siblings, or of any other
 * session are left out.
 */
export function subtreeJobs(jobs: readonly JobLike[], ids: ReadonlySet<string>): JobLike[] {
  const seen = new Set<string>()
  return jobs.filter((j) => j.status === "running" && (ids.has(jobTarget(j)) || ids.has(j.sessionID)) && !seen.has(j.id) && seen.add(j.id))
}

export interface StopStep {
  readonly sessions: readonly string[]
  readonly jobs: readonly string[]
}

export interface StopPlan {
  /** Deepest level first, the root last. */
  readonly steps: readonly StopStep[]
  /**
   * False for stop-all: the root is the open session, never interrupted,
   * and jobs working for it (its own shells, for instance) are left alone.
   */
  readonly includeRoot: boolean
  /** The root runs or has a running `subagent` job. */
  readonly root: boolean
  /** Nested sub-agents to stop (running, or with a running `subagent` job). */
  readonly nested: number
  /** Other background tasks to cancel: shell, Code Mode, image, video. */
  readonly tasks: number
  readonly truncated: boolean
}

/**
 * Orders the stop from the deepest level up to the root. A cancelled
 * sub-agent's result goes to its parent's inbox and wakes that parent if it
 * is idle (OpenCode 2.4.2); stopping children before their parent means a
 * parent woken this way is stopped at the next step, and the root last.
 */
export function planStop(tree: Subtree, jobs: readonly JobLike[], active: ReadonlySet<string>, includeRoot = true): StopPlan {
  const depth = new Map<string, number>()
  tree.levels.forEach((level, d) => level.forEach((id) => depth.set(id, d)))
  const mine = targetJobs(jobs, tree, includeRoot)
  const levelOf = (j: JobLike) => depth.get(jobTarget(j)) ?? (depth.get(j.sessionID) ?? 0) + 1
  const deepest = Math.max(tree.levels.length - 1, ...mine.map(levelOf))
  const steps: StopStep[] = []
  for (let d = deepest; d >= 0; d--) {
    const sessions = (tree.levels[d] ?? []).filter((id) => active.has(id) && (includeRoot || id !== tree.root))
    const ids = mine.filter((j) => levelOf(j) === d).map((j) => j.id)
    if (sessions.length > 0 || ids.length > 0) steps.push({ sessions, jobs: ids })
  }
  const stopped = new Set<string>([...tree.ids].filter((id) => active.has(id) && (includeRoot || id !== tree.root)))
  for (const j of mine) if (j.kind === "subagent") stopped.add(jobTarget(j))
  return {
    steps,
    includeRoot,
    root: stopped.has(tree.root),
    nested: [...stopped].filter((id) => id !== tree.root).length,
    tasks: mine.filter((j) => j.kind !== "subagent").length,
    truncated: tree.truncated,
  }
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`

/** Subtree jobs, without those working for the root when it is excluded. */
function targetJobs(jobs: readonly JobLike[], tree: Subtree, includeRoot: boolean): JobLike[] {
  return subtreeJobs(jobs, tree.ids).filter((j) => includeRoot || jobTarget(j) !== tree.root)
}

/** Stop-all confirmation; empty if nothing runs. */
export function describeStopAll(plan: StopPlan): string {
  const parts: string[] = []
  if (plan.nested > 0) parts.push(`Stops ${plural(plan.nested, "sub-agent")}`)
  if (plan.tasks > 0) parts.push(`${parts.length ? "cancels" : "Cancels"} ${plural(plan.tasks, "background task")}`)
  let text = parts.length ? `${parts.join(", and ")}. This session itself keeps running.` : ""
  if (text && plan.truncated) text += ` Only the first ${SUBTREE_MAX} sessions of its tree are handled.`
  return text
}

/** What the confirmation announces; empty if nothing runs. */
export function describeStop(plan: StopPlan): string {
  const parts: string[] = []
  if (plan.root) parts.push("this sub-agent")
  if (plan.nested > 0) parts.push(plural(plan.nested, plan.root ? "nested sub-agent" : "nested sub-agent still running"))
  let text = parts.length ? `Stops ${parts.join(" and ")}` : ""
  if (plan.tasks > 0) text += `${text ? ", and cancels " : "Cancels "}${plural(plan.tasks, "background task")}`
  if (text) text += "."
  if (plan.truncated) text += ` Only the first ${SUBTREE_MAX} sessions of its tree are handled.`
  return text
}

export interface StopResult {
  /** Calls that failed, as `interrupt <session>` or `cancel <job>`. */
  readonly failures: readonly string[]
  /** Sessions found running during the checks (woken again, or new) and interrupted. */
  readonly rewoken: number
  /** Sessions and jobs still running after the last check. */
  readonly remaining: number
  /** A reading of the subtree stopped at SUBTREE_MAX sessions. */
  readonly truncated: boolean
}

type Prepared = { readonly tree: Subtree; readonly plan: StopPlan }

/**
 * Runs the plan, then checks VERIFY_ROUNDS times, reading the subtree again
 * each time (`reread`: prepareStop or prepareStopAll for the same root), so
 * that a sub-agent created or woken meanwhile is stopped too, within the
 * subtree only. A last reading counts what still runs.
 */
export async function executeStop(client: StopClient, first: Prepared, reread: () => Promise<Prepared>): Promise<StopResult> {
  const failures: string[] = []
  const run = async (sessions: readonly string[], jobs: readonly string[]) => {
    const calls = [
      ...sessions.map((id) => ({ label: `interrupt ${id}`, call: () => client.interrupt(id) })),
      ...jobs.map((id) => ({ label: `cancel ${id}`, call: () => client.cancel(id) })),
    ]
    const results = await Promise.allSettled(calls.map((c) => c.call()))
    results.forEach((r, i) => r.status === "rejected" && failures.push(calls[i]!.label))
  }
  const runPlan = async (plan: StopPlan) => {
    for (const step of plan.steps) await run(step.sessions, step.jobs)
  }
  await runPlan(first.plan)
  let truncated = first.tree.truncated
  let rewoken = 0
  let remaining = 0
  for (let round = 0; round <= VERIFY_ROUNDS; round++) {
    await client.pause(VERIFY_DELAY)
    const { tree, plan } = await reread()
    truncated ||= tree.truncated
    const sessions = plan.steps.reduce((n, x) => n + x.sessions.length, 0)
    const jobs = plan.steps.reduce((n, x) => n + x.jobs.length, 0)
    if (sessions + jobs === 0) break
    if (round === VERIFY_ROUNDS) {
      remaining = sessions + jobs
      break
    }
    rewoken += sessions
    await runPlan(plan)
  }
  return { failures: [...new Set(failures)], rewoken, remaining, truncated }
}

/** The toast after a stop, if something went wrong; `requests` = calls of the first pass. */
export function stopReport(result: StopResult, requests: number): { title: string; message: string } | undefined {
  const parts: string[] = []
  if (result.failures.length > 0)
    parts.push(`${result.failures.length} stop request${result.failures.length === 1 ? "" : "s"} failed (of ${requests} at first): ${result.failures.slice(0, 3).join(", ")}${result.failures.length > 3 ? ", …" : ""}.`)
  if (result.remaining > 0) parts.push(`Still running after the checks: ${result.remaining} (sessions or background tasks).`)
  if (result.truncated) parts.push(`More than ${SUBTREE_MAX} sessions in the tree: the rest was not read nor stopped.`)
  return parts.length ? { title: "Only partly stopped", message: parts.join(" ") } : undefined
}

/**
 * Running background jobs per row: jobs owned by the row's session or by a
 * session under it (its own `subagent` job, owned by its parent, is not
 * counted). Parents come from the rows and from the `subagent` jobs.
 */
export function backgroundWork(rows: readonly { readonly id: string; readonly parentID?: string }[], jobs: readonly JobLike[]): Map<string, number> {
  const parent = new Map<string, string>()
  for (const r of rows) if (r.parentID) parent.set(r.id, r.parentID)
  for (const j of jobs) if (j.kind === "subagent" && j.childSessionID && !parent.has(j.childSessionID)) parent.set(j.childSessionID, j.sessionID)
  const ids = new Set(rows.map((r) => r.id))
  const counts = new Map<string, number>()
  const seenJobs = new Set<string>()
  for (const j of jobs) {
    if (j.status !== "running" || seenJobs.has(j.id)) continue
    seenJobs.add(j.id)
    const seen = new Set<string>()
    for (let cur: string | undefined = j.sessionID; cur && !seen.has(cur); cur = parent.get(cur)) {
      seen.add(cur)
      if (ids.has(cur)) counts.set(cur, (counts.get(cur) ?? 0) + 1)
    }
  }
  return counts
}

/**
 * Reads what runs in the subtree of `root` now: its sessions, the running
 * jobs they own, and the root's own `subagent` job (owned by `parentID`).
 */
export async function prepareStop(client: StopClient, root: string, parentID?: string): Promise<{ tree: Subtree; plan: StopPlan }> {
  const tree = await readSubtree(client, root)
  const [active, owned, own] = await Promise.all([
    client.active(),
    client.jobs({ sessionID: root, descendants: true }),
    parentID ? client.jobs({ sessionID: parentID, kind: "subagent" }) : Promise.resolve([]),
  ])
  const jobs = [...owned, ...own.filter((j) => jobTarget(j) === root)]
  return { tree, plan: planStop(tree, jobs, active) }
}

/**
 * Stop-all: every sub-agent below the open session `root`, with their
 * subtrees and background jobs, never `root` itself nor its own work.
 */
export async function prepareStopAll(client: StopClient, root: string): Promise<{ tree: Subtree; plan: StopPlan }> {
  const tree = await readSubtree(client, root)
  const [active, owned] = await Promise.all([client.active(), client.jobs({ sessionID: root, descendants: true })])
  return { tree, plan: planStop(tree, owned, active, false) }
}
