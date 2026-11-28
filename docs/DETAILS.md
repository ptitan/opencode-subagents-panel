# subagents-panel: how it works

Implementation details for the panel described in the [README](../README.md).
Observations refer to OpenCode 2.4.2.

## Placement

Two claims on `sidebar.content`: `prepend` (top) and `append` (bottom),
neither replacing built-in content. Only the claim matching the **Position**
setting renders, so a change applies at once.

## Panel

- **Collapsed block (one line):** an arrow (`▸`, `▾` when expanded), the
  status symbol, the role name in capitals, then the model. Nothing else.
- **Status symbol:** `•` (U+2022, the small dot of OpenCode's MCP sidebar
  section) orange when running, red on error, muted otherwise
  (theme tokens `feedback.warning`, `feedback.error`, `text.muted`). A
  sub-agent with a pending permission request or form shows a bold `?` in
  the theme's interactive accent (`text.action.primary`, selected state;
  `feedback.info` equals the running color in some themes) and comes first.
- **Role:** no agent name is built in. The role shows, in capitals, the
  label from the `labels` setting if there is one, else the agent's name as
  the harness gives it (`AgentInfo.name`), else the agent ID. A label or
  name with a character that is not one terminal column wide (control or
  format character, combining mark, emoji, East Asian wide or fullwidth
  character) is skipped, so that line widths stay exact. Running or
  waiting: the role is bold, the rest regular text; finished: the whole
  line is muted.
- **Model:** the child session's actual model, its variant dimmer. The
  provider and the `default` variant are hidden by default. The label is
  limited to 15 columns by default (`maxModel` option), shortened with an
  ellipsis that keeps the variant when it fits.
- **Expanded block:** under the line, framed by a rule in the status color
  on a slightly raised surface (`background.raised.high`): the full task
  title (child session title, wrapped, six lines at most), then **Status**,
  **Time** (if known), **Tokens** (In and Out), **Tasks** (running
  background jobs started by the sub-agent or below it, if any), **Cost**
  (if positive), and **Model** in full if the line shortens it; then the
  **Open** and **Stop** buttons. Stop is offered while the sub-agent runs or
  waits, and also when its turn is over but background work it started
  (shell, Code Mode…) still runs, as in the selection dialog. Background
  jobs come from the TUI's job store for the open session.
- **Time:** the duration of the latest run: elapsed time while running or
  waiting (`42s`, `12m`, `1h05`, `23h`, `3d`), run time once finished. It
  comes from the session's `time.busy` (set when an execution starts) and
  `time.idle` (set when it ends), refreshed by `session.execution.*`
  events; missing or inconsistent times show no Time line. A one-second
  timer runs only while an expanded, active block shows a known start, and
  stops otherwise and when the panel unmounts.
- **Tokens:** In is input plus cache reads and writes; Out is output plus
  reasoning (orange and green while active), in compact notation (k, M).
  When narrow, the expanded block shows `Tokens  10M | 377k` (In | Out, as
  in the title), then one line each (`In  10M`, `Out 377k`): both counts
  stay whole down to 9 columns of content.
- **Clicks:** a click anywhere on a block's line expands or collapses it
  (it does not open the session); several blocks can be open; all start
  collapsed and none opens by itself. The expanded state survives updates,
  sorting, session switches, and plugin reloads (in memory,
  `storage.memory`; nothing on disk). **Open** opens the sub-agent's
  session (`ui.router.navigate`); OpenCode's *Go to parent session* key
  (`up` by default, when the prompt is not focused) returns. Dragging
  selects text without toggling. Lines and buttons react to hovering (raised
  background, bold button label).
- **Stop:** stops the sub-agent **and everything it started**, like
  OpenCode's native *Interrupt subagent* (composer, `ctrl+d`), which
  interrupts the session and cancels the running background jobs of its
  subtree. When Stop is chosen, the plugin reads the sub-agent's subtree
  again through the client (all levels, independently of what the panel has
  loaded, each session once so that a cycle cannot loop, 500 sessions at
  most), the running sessions (`session.active`), and the running jobs
  (`experimental.job.list`): those owned by the subtree, plus the
  sub-agent's own `subagent` job, which its parent owns. The confirmation
  names the sub-agent (`EXPERT - nova#medium`, the task) and says what will
  be stopped: this sub-agent, the number of nested sub-agents, and the
  number of background tasks (shell, Code Mode, image, video). Cancelling
  does nothing; if nothing runs any more, an info toast says so and
  nothing is interrupted.
- **Order and checks:** sessions are interrupted (`session.interrupt`,
  without `resume`, which would go on with pending steering input) and jobs
  cancelled (`experimental.job.cancel`) from the deepest level up, the
  sub-agent itself last. A cancelled sub-agent's result goes to its parent's
  inbox and wakes that parent if it is idle (OpenCode 2.4.2): stopping
  children first means a parent woken this way is stopped at the next step.
  Then, three times about 0.7 s apart, the plugin reads the subtree again
  (sessions, running sessions, jobs) and stops whatever runs in it: a
  session woken again, or a sub-agent created after the first reading,
  with its jobs. A fourth reading counts what still runs. The parent,
  siblings, and any other session's jobs or shells are never touched (with
  stop-all, nor the open session). A toast reports calls that failed (the
  rest still runs), anything still running after the checks, and a reading
  cut at 500 sessions.
- **What the parent sees** (observed with OpenCode 2.4.2): it receives
  `<background-result … state="cancelled">Subagent cancelled</background-result>`
  and carries on. Writing in a stopped sub-agent's session makes it answer,
  and its answer reaches the parent as a `state="completed"` result.
- **Title:** bold "Sub-agents", the count, and on the right the In | Out
  totals and a positive cost if they fit. When narrow, a muted compact
  title drops the cost, the label, and the count before it would cut a
  total.
- **Width:** every line fits the width (42 columns by default, or the
  sidebar's actual width if it is narrower). When narrow, the model
  shortens first (keeping its variant if possible), then goes; the role is
  never abbreviated, and is cut only if it alone is wider than the room.
- **Order and limits:** up to six sub-agents (blocks, nested ones
  included): every sub-agent waiting for you comes before running ones,
  then the rest in tree order, each nested block with its parents;
  `+N more` counts hidden sub-agents.
- **Nested sub-agents:** sub-agents started by a sub-agent are listed under
  their parent, indented by two columns per level (three levels at most).
  A branch is ranked by its most urgent member, so a nested sub-agent
  waiting for you brings its branch to the top. The count and totals
  include every sub-agent once (a child's cost and tokens do not include
  its own sub-agents). For a session opened from history, nested levels are
  fetched with at most 12 list requests (`NESTED_LIST_MAX`), newest and
  running children first; nested sub-agents created while the TUI runs
  arrive through the store.
- **Full list:** clicking `+N more`, or the `/subpanel-list` command
  (palette: **Sub-agents: list**), opens a selection dialog
  (`ui.dialog.select`) with every sub-agent (`EXPERT - nova#medium`), its
  task, status, duration, and In | Out counts. Choosing one opens its
  session; `ctrl+d` (**Stop**, the key of OpenCode's native *Interrupt
  subagent*) stops the selected one as above; `alt+d` (**Stop all**) runs
  stop-all (`ctrl+shift+d` reads as `ctrl+d` in many terminals).

The panel is hidden if the session has no children. It updates live from
the reactive TUI store and `session.execution.*` events, without polling.
Pending permissions and forms come from the store, which OpenCode fills from
`permission.asked` and `form.created` events and syncs for the open
session's family; the panel requests them only for a running child the store
has never loaded, once per child. It also tracks `permission.asked`,
`permission.replied`, and `form.*` events itself, because a list answer sent
before such an event and received after it can empty the store's list
while the request is still open.

## Commands in detail

All three are in the command palette and as slash commands:

- `/subpanel-list` (**Sub-agents: list**): the selection dialog above.
- `/subpanel-stop-all` (**Sub-agents: stop all**): stops every running or
  waiting sub-agent of the open session, with their whole subtrees and
  background jobs, with the same reading, order, and checks as Stop. The
  open session itself is never interrupted, nor its own shells or jobs, nor
  any other session. It always asks first, with the numbers (sub-agents and
  background tasks), whatever **Confirm before stop** says; with nothing to
  stop, a toast says so. The open session receives the usual
  `state="cancelled"` notices and may react to them. If the open session is
  itself a sub-agent (opened from the panel), stop-all stops *its*
  sub-agents only: not that session, nor its parent or siblings.
- `/subpanel-settings` (**Sub-agents: settings**): the settings menu, described
  in the [README](../README.md#settings).

## Limitations in detail

- Sub-agents of a session opened from history beyond the loading bounds
  (three levels, 12 list requests) are neither loaded nor counted, in the
  panel and in the dialog alike.
- Global MCP forms (session `global`) belong to a location, not to a
  session: they cannot be attributed to a sub-agent and do not mark it as
  waiting.
- A sub-agent resumed later shows the duration of its latest run only.
- The verification after a stop lasts about two seconds: something that
  wakes a stopped sub-agent later (a message sent to it, for instance) is
  not stopped.
- Completeness of a stop is not guaranteed beyond 500 sessions in the
  subtree (reported by a toast), nor if the server's page order changes
  while `session.list` is read page by page (a session may then be missed
  by one reading; the next check reads again).
- Cancelling a background shell is covered by tests only: no real
  background shell was stopped during testing.
- Agent names come from the harness for the TUI's location; a sub-agent
  working in another directory may show its agent ID instead.
