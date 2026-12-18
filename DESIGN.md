# Design: dsh-super-agent

## Model

- A **Router** is a normal DSH session, bound to a Router record in the plugin's
  `super_agent` storage domain. Its **workspace root follows the workspace of
  the session that creates it** (a Router created from a `/data/im` session has
  workspace root `/data/im`), and its own directory is
  `<workspaceRoot>/<routerId>/`. Binding an existing session reuses that
  session in place, preserving its history and preset; Router behavior comes
  from the plugin's session-indexed `super_*` tools and guidance. Only the
  standalone "create Router" flow starts a new session, using the
  `super-agent-router` preset for the coordinator persona.
- A **Worker** is an ordinary DSH agent session created by the plugin
  (`ctx.agents.create`) with `meta.cwd` equal to the Router directory (or an
  allowed subdirectory) and the `super-agent-worker` preset. It is not a
  subagent child, so it is durable, visible as a session, and controllable
  independently of the Router's current turn.
- Multiple Routers can coexist (`work`, `daily`, `family`, ...), each with its
  own directory and its own session. Entry channels stay decoupled: any
  channel that can bind a session (dsh-im `/session`, Web chat, API) can drive
  a Router. For dsh-im, when "deliverModelAnswers" is on, a Router's final
  answer to a completion notice is synced back to the chat bound to that
  Router session; no channel-specific code is required in this plugin.

## Lifecycle

1. `/router new <id>` uses the current session's cwd as the Router workspace
   root (e.g. `/data/im` → root `/data/im`, Router directory
   `/data/im/<id>/`) and registers the current session as the Router in
   place. Binding never creates a replacement session and preserves the
   session's history and preset; Router behavior comes from the plugin's
   session-indexed tools and guidance.
2. `super_dispatch` creates a durable task record and starts a Worker session,
   titles it `Worker: <task title>` (a pinned user rename so it is not shown as
   an unnamed row), then sends the task brief as a user message with
   `source.kind = 'plugin:super-agent'`, `form: 'notice'`.
3. Router sessions receive a Router-only system prompt section that teaches
   the model to turn natural-language requests into `super_*` calls and to
   address tasks by human references (id, unique id prefix, unique title
   fragment, `latest`, `running`). When a reference is ambiguous, the resolver
   reports the matching tasks so the Router can ask the user instead of
   guessing. The Router's own `instructions` field is appended verbatim to that prompt section at each assemble, so per-Router settings really govern behavior. The plugin listens to `session/event`; on `turn/end` of a Worker session it
   reads the last assistant text, maps the turn-end reason to a task status,
   persists the summary, archives the Worker session (after the turn settles)
   so it leaves the sidebar, and queues a debounced notice to the owning Router
   through `agent.followup` (an internal notice, not a user message). If the
   Router is offline the plugin resumes its session on demand to deliver the
   notice; undelivered notices stay pending and are retried when the Router is
   next live.
4. `super_status`, `super_list`, `super_send`, `super_cancel`,
   `super_archive`, `super_restore` operate on task records scoped by the
   calling Router (session → routerId). `super_send` appends an instruction to
   a running Worker: `mode: "next-step"` (default) calls `agent.steer` so the
   message is consumed at the next step boundary (after the current step/tool
   batch, without waiting for the turn to end); `mode: "next-turn"` calls
   `agent.followup` to queue it for after the current turn. Tasks are archived,
   never deleted: `super_archive` stops a live Worker but keeps the task record
   and Worker session; `super_restore` resumes that same Worker session (with
   its history) and, if needed, unarchives it in the workspace registry.
   Deleting a Router is separate: it removes the Router record, its session
   index and ownership bindings and cancels pending notices, while preserving
   all task records, Worker sessions and the Router directory.
5. Worker sessions leave the Workspace sidebar once their task is done, failed
   or cancelled: the plugin archives the session through `workspaceRegistry`
   (the same archive set the sidebar and archive-admission gate read) after the
   worker turn has settled. The task record itself is unchanged. Restoring the
   task unarchives the same session before resuming it. On activation, existing
   Worker sessions are titled and terminal tasks' sessions are archived as a
   repair for sessions created before this behavior.
6. The Web Router card shows the task count as an expandable list of recent
   tasks with status and Worker liveness, backed by compact task rows in
   `routerView`; the list polls the Router endpoint while open.
7. Plugin reloads preserve Workers: their agents are created under the Host
   root context, so unloading the plugin fiber does not dispose them, and
   coordinator disposal only clears its own bookkeeping. Activation keeps live
   Worker tasks running and, for a task marked running whose live Worker has
   already ended its turn, settles it from the session's last `turn/end`; only
   a genuinely missing Worker session is marked failed, with a message naming
   both a Host restart and a plugin reload.
8. On Host restart, tasks whose Worker is not live are marked failed with a
   restart reason, and their pending notices are queued; pending notices for
   terminal tasks are re-queued when the Router is next live.
9. Workers inherit their Router's model selection at dispatch and retry: new
   Workers use the Router's effective selection, and `super_send` /
   `super_restore` re-sync it before delivering. By default a Worker that is
   running keeps its model across a Router model switch, so a rate-limited
   Worker's retry picks up the Router's new model without mid-turn switching.
   Each Router has an opt-in `syncWorkerModelWhileRunning` (default `false`);
   when `true`, a Router `model/selection` event and activation also mirror the
   selection onto every live Worker, including running ones.
10. Workers inherit their Router's permission: when a Worker starts or resumes,
    and whenever the Router's sandbox mode or approval policy changes, the plugin
    copies the Router's effective sandbox mode and matching approval policy
    (`danger-full-access` → `never`; narrower modes → `ask`) onto the Worker
    session as durable `source: delegation` events. A full-access Router therefore
    yields full-access Workers that do not ask; narrower Routers keep Worker
    escalations user-approved.
11. Worker permission requests are bridged to the owning Router. The plugin
   prepends a global `approval/request` waterfall listener; when the requesting
   agent is a Worker of an active task, it holds the request and sends the
   Router an immediate permission notice. Calling `super_permission` from the
   Router opens a Router-side `ctx.approval.request` with a logged
   `tool/call` (the same `callId` correlation IM approval presentation needs),
   showing the exact Worker tool, arguments and reason. The user's answer is
   copied back to the held Worker request as a one-shot outcome. The inline
   table of in-flight requests is coordinator state, never persisted; pending
   requests are withdrawn when the task ends, is cancelled/archived, the Router
   is removed, or the plugin unloads.

## Directory rule

- Router workspace root = the creating Router session's cwd. Router directory
  is `<workspaceRoot>/<routerId>/`; `tmp/` and `.superagent/` are created on
  registration. There is no plugin-global workspace root.
- Worker `subdir` must resolve inside the Router directory (checked with a
  path-containment rule).
- DSH's sandbox `workspace-write` root is the session cwd. A Router session
  keeps the cwd of the session it is bound to (the workspace root), so a Router
  that is allowed direct execution operates with that cwd. Worker sessions are
  created with cwd = Router directory (or an allowed subdirectory), so a
  Worker's writable workspace matches its work directory. Session cwd is
  immutable; the plugin never moves or recreates a session to change it.

## Data

- Storage domain `super_agent` v1: tables `routers`, `tasks`, `bindings`,
  `router_index` (currently unused placeholder), `session_index`.
- `tasks` records carry `routerId`, status (`queued`, `running`,
  `waiting_input`, `done`, `failed`, `cancelled`, `archived`), worker session
  id, worker cwd, result summary, error, dedupe key, `notifiedAt`,
  `archivedFrom`, version and timestamps.
- `routers` records are keyed by `routerId` and include `routerDir`,
  `workspaceRoot`, owning `sessionId`, optional scope/instructions/defaults and
  `notifyPolicy`.

## Non-goals in v1

- No remote Worker backends.
- No inbound message routing inside this plugin: bind sessions through the
  channel's own mechanism.
- No per-Router hard temp-dir isolation at the sandbox level (DSH sandbox
  permits the shared temp areas); a `tmp/` directory is provisioned per Router
  by convention.
- No task deletion: archiving is the terminal/retired state, and archived
  tasks stay restorable.
