/**
 * Shared Router management operations used by the `/router` command, the
 * authenticated Web routes and tests. Keeping them in one module means the
 * command, the session context menu and the Settings page apply the same
 * ownership, directory and preset rules.
 * @module dsh-super-agent/management
 */

import { isAbsolute, join } from 'node:path'
import { CoordinatorError } from './coordinator.js'
import { createRouterActivator } from './activate.js'
import { losslessJson } from './json.js'
import { validateRouterId } from './types.js'

const ROUTER_PRESET = 'super-agent-router'
const NOTIFY_MODES = ['all', 'attention-only', 'silent']

/** Read an optional Host service by name, allowing both service proxies and  */
/** tests that only implement `ctx.get`. */
function service(ctx, name) {
  if (typeof ctx.get === 'function') {
    const value = ctx.get(name)
    if (value !== undefined) return value
  }
  return ctx[name]
}

/** Whether a session has never started a turn (the preset registry's rule). */
function isBlankSession(ctx, agent) {
  const boundary = ctx.agents?.turnBoundaryOf?.(agent.session)
  if (boundary !== undefined) {
    return boundary.openTurnStartSeq === null && boundary.lastTurn === 0
  }
  return !(agent.session.snapshotEvents?.() ?? []).some(event => event.type === 'turn/start')
}

/** Fold the recorded preset changes over the creation-time header value. */
function presetFromEvents(header, events) {
  let preset = header?.agentPreset
  for (const event of events) {
    if (event.type === 'agent-preset/selected' && typeof event.data?.agentPreset === 'string') {
      preset = event.data.agentPreset
    }
  }
  return preset
}

/**
 * Describe the session a Router action applies to without making a cold
 * session live. The live Agent wins when present; otherwise the persisted
 * header/events answer cwd, recorded preset and blankness.
 */
export async function readSessionInfo(ctx, sessionId, agent) {
  const presets = service(ctx, 'agentPresets')
  const live = agent ?? service(ctx, 'agents')?.get?.(sessionId)
  if (live !== undefined) {
    return {
      agent: live,
      live: true,
      cwd: live.session?.header?.cwd,
      preset: presets?.presetForSession?.(live.session) ?? live.session?.header?.agentPreset,
      origin: live.session?.header?.origin,
      blank: isBlankSession(ctx, live),
    }
  }
  const query = service(ctx, 'sessionQuery')
  if (typeof query?.readSession === 'function') {
    let snapshot
    try {
      snapshot = await query.readSession(sessionId)
    } catch (error) {
      throw new CoordinatorError(`session "${sessionId}" is not available: ${error instanceof Error ? error.message : String(error)}`, 'SESSION_NOT_FOUND')
    }
    return {
      agent: undefined,
      live: false,
      cwd: snapshot.session?.cwd,
      preset: presetFromEvents(snapshot.session, snapshot.events),
      origin: snapshot.session?.origin,
      blank: !snapshot.events.some(event => event.type === 'turn/start'),
    }
  }
  const session = service(ctx, 'sessions')?.get?.(sessionId)
  if (session !== undefined) {
    const events = session.snapshotEvents?.() ?? []
    return {
      agent: undefined,
      live: false,
      cwd: session.header?.cwd,
      preset: presetFromEvents(session.header, events),
      origin: session.header?.origin,
      blank: !events.some(event => event.type === 'turn/start'),
    }
  }
  return undefined
}

/** Normalize a Router session title to the title service's byte limit. */
function routerSessionTitle(routerId, name) {
  const text = typeof name === 'string' && name.trim() !== '' ? name.trim() : routerId
  const full = `Router: ${text}`
  // Keep the title within the common 80-byte limit without splitting UTF-8.
  let bytes = 0
  let out = ''
  for (const character of full) {
    const size = Buffer.byteLength(character, 'utf8')
    if (bytes + size > 80) break
    bytes += size
    out += character
  }
  return out
}

/**
 * Give a Router session its own sidebar title. A user/automatic title that
 * already exists is preserved; this only fills a missing title for a newly
 * created (or blank adopted) Router session.
 */
export async function labelRouterSession(ctx, sessionId, agent, routerId, name, logger) {
  const titleService = service(ctx, 'sessionTitle')
  let live = agent ?? service(ctx, 'agents')?.get?.(sessionId)
  if (live === undefined && typeof titleService?.rename === 'function') {
    // Title rename requires the live Session object; resolve through its owner.
    const controller = service(ctx, 'sessionController')
    try {
      const resolved = await controller?.resolveAgent?.(sessionId)
      if (resolved !== undefined && resolved !== null && !Array.isArray(resolved) && 'agent' in resolved) {
        live = resolved.agent
      }
    } catch (error) {
      logger?.warn?.(`super-agent: could not resolve Router session ${sessionId} for title: ${String(error)}`)
    }
  }
  if (live === undefined) return
  const title = routerSessionTitle(routerId, name)
  try {
    if (typeof titleService?.get === 'function' && titleService.get(live.session) !== undefined) return
    if (typeof titleService?.rename === 'function') {
      titleService.rename(live.session, title)
      return
    }
    const session = live.session
    if (typeof session?.append !== 'function') return
    const events = session.snapshotEvents?.() ?? []
    if (events.some(event => event.type === 'session/title')) return
    session.append('session/title', { title, messageSeqs: [], source: { kind: 'user' } })
  } catch (error) {
    logger?.warn?.(`super-agent: could not label Router session ${sessionId}: ${String(error)}`)
  }
}

/** Attach a freshly created session to the Workspace owning its directory. */
async function attachToWorkspace(ctx, cwd, sessionId, logger) {
  const registry = service(ctx, 'workspaceRegistry')
  if (registry === undefined) return
  try {
    const workspace = typeof registry.resolveByPath === 'function'
      ? await registry.resolveByPath(cwd)
      : registry.list?.().find(item => item.path === cwd)
    if (workspace === undefined || workspace.sessionIds?.includes(sessionId) === true) return
    await workspace.attachSession(sessionId)
  } catch (error) {
    logger?.warn?.(`super-agent: could not attach session ${sessionId} to its workspace: ${String(error)}`)
  }
}

/** Build and validate the update patch accepted by the UI and command. */
export function normalizeRouterPatch(input) {
  const source = input !== null && typeof input === 'object' ? input : {}
  const patch = {}
  if (source.name !== undefined) {
    if (typeof source.name !== 'string' || source.name.trim() === '') {
      throw new CoordinatorError('Router name must not be empty.', 'INVALID_NAME')
    }
    patch.name = source.name.trim().slice(0, 120)
  }
  if (source.scope !== undefined) {
    if (typeof source.scope !== 'string') throw new CoordinatorError('scope must be a string.', 'INVALID_ARGUMENT')
    patch.scope = source.scope
  }
  if (source.instructions !== undefined) {
    if (typeof source.instructions !== 'string') throw new CoordinatorError('instructions must be a string.', 'INVALID_ARGUMENT')
    patch.instructions = source.instructions
  }
  if (source.notifyMode !== undefined) {
    if (!NOTIFY_MODES.includes(source.notifyMode)) {
      throw new CoordinatorError(`notifyMode must be one of ${NOTIFY_MODES.join(', ')}.`, 'INVALID_NOTIFY_MODE')
    }
    patch.notifyPolicy = { mode: source.notifyMode }
  }
  if (source.allowDirectExecution !== undefined) {
    if (typeof source.allowDirectExecution !== 'boolean') {
      throw new CoordinatorError('allowDirectExecution must be a boolean.', 'INVALID_ARGUMENT')
    }
    patch.allowDirectExecution = source.allowDirectExecution
  }
  if (source.syncWorkerModelWhileRunning !== undefined) {
    if (typeof source.syncWorkerModelWhileRunning !== 'boolean') {
      throw new CoordinatorError('syncWorkerModelWhileRunning must be a boolean.', 'INVALID_ARGUMENT')
    }
    patch.syncWorkerModelWhileRunning = source.syncWorkerModelWhileRunning
  }
  if (source.notifyDebounceMs !== undefined) {
    const value = Number(source.notifyDebounceMs)
    if (!Number.isInteger(value) || value < 0 || value > 600000) {
      throw new CoordinatorError('notifyDebounceMs must be an integer between 0 and 600000.', 'INVALID_NOTIFY_DEBOUNCE')
    }
    patch.defaults = { notifyDebounceMs: value }
  }
  return patch
}

/**
 * Register a Router whose work directory lives under the given session's cwd.
 * Binding always reuses the chosen session in place: its conversation history
 * and agent preset stay intact, and no replacement session is created. Router
 * behavior comes from the host-level super_* tools and Router guidance keyed
 * by the session-to-Router index, so it works for any main session preset.
 * @returns {Promise<{action: 'existing'|'adopted', record?: object, sessionId?: string, createdNewSession: boolean, routerDir: string}>}
 */
export async function createRouterFromSession({
  coordinator,
  ctx,
  logger,
  sessionId,
  routerId,
  name,
  scope,
  instructions,
  notifyMode,
  notifyDebounceMs,
  allowDirectExecution,
  syncWorkerModelWhileRunning,
  agent,
  activator,
}) {
  const invalid = validateRouterId(routerId)
  if (invalid) throw new CoordinatorError(invalid, 'INVALID_ROUTER_ID')
  const existing = coordinator.tables.routers.get(routerId)
  if (existing !== undefined) {
    if (existing.sessionId === sessionId) {
      return { action: 'existing', record: existing, sessionId, createdNewSession: false, routerDir: existing.routerDir }
    }
    throw new CoordinatorError(`Router "${routerId}" already exists.`, 'ROUTER_EXISTS')
  }
  if (coordinator.routerBySession(sessionId) !== undefined) {
    throw new CoordinatorError('This session is already bound to a Router.', 'SESSION_ALREADY_ROUTER')
  }
  const info = await readSessionInfo(ctx, sessionId, agent)
  if (info === undefined) {
    throw new CoordinatorError(`session "${sessionId}" is not available.`, 'SESSION_NOT_FOUND')
  }
  if (info.origin === 'subagent') {
    throw new CoordinatorError('A subagent session cannot become a Router; pick a normal session.', 'SUBAGENT_SESSION')
  }
  const workspaceRoot = info.cwd
  if (typeof workspaceRoot !== 'string' || workspaceRoot.length === 0) {
    throw new CoordinatorError('This session has no working directory; cannot derive a workspace root.', 'INVALID_WORKSPACE_ROOT')
  }
  const routerDir = join(workspaceRoot, routerId)
  const displayName = typeof name === 'string' && name.trim() !== '' ? name.trim() : routerId
  // Adopt the chosen main session directly. Binding a session with existing
  // conversation history must never mint a second session.
  const boundSessionId = sessionId
  const action = 'adopted'
  const record = await coordinator.registerRouterRecord({
    routerId,
    name: displayName,
    sessionId: boundSessionId,
    workspaceRoot,
    scope: scope ?? '',
    instructions,
    // Preserve the adopted session's own preset on later resumes. Router
    // behavior is supplied by the plugin's tools and guidance, not by swapping
    // the preset of an existing conversation.
    agentPreset: info.preset ?? service(ctx, 'agentPresets')?.defaultId ?? 'standard',
    ...(syncWorkerModelWhileRunning === undefined ? {} : { syncWorkerModelWhileRunning }),
  })
  const patchInput = {
    ...(notifyMode === undefined ? {} : { notifyMode }),
    ...(notifyDebounceMs === undefined ? {} : { notifyDebounceMs }),
    ...(allowDirectExecution === undefined ? {} : { allowDirectExecution }),
    ...(syncWorkerModelWhileRunning === undefined ? {} : { syncWorkerModelWhileRunning }),
  }
  const patch = normalizeRouterPatch(patchInput)
  const finalRecord = Object.keys(patch).length === 0 ? record : await coordinator.updateRouter(record, patch)
  // A blank adopted Router session is hidden by the sidebar, so it still needs
  // a title and one empty completed turn. A session with history is already
  // visible and must stay untouched.
  if (info.blank) {
    await labelRouterSession(ctx, boundSessionId, service(ctx, 'agents')?.get?.(boundSessionId), routerId, finalRecord.name, logger)
    await activator?.activate({ sessionId: boundSessionId, agent: service(ctx, 'agents')?.get?.(boundSessionId) })
  }
  return {
    action,
    record: finalRecord,
    sessionId: boundSessionId,
    createdNewSession: false,
    routerDir: finalRecord.routerDir,
  }
}

/** Create a Router bound to a new session under an existing workspace root. */
export async function createRouterFromWorkspace({
  coordinator,
  ctx,
  logger,
  workspaceId,
  cwd,
  routerId,
  name,
  scope,
  instructions,
  notifyMode,
  notifyDebounceMs,
  allowDirectExecution,
  syncWorkerModelWhileRunning,
  activator,
}) {
  const invalid = validateRouterId(routerId)
  if (invalid) throw new CoordinatorError(invalid, 'INVALID_ROUTER_ID')
  if (coordinator.tables.routers.get(routerId) !== undefined) {
    throw new CoordinatorError(`Router "${routerId}" already exists.`, 'ROUTER_EXISTS')
  }
  const registry = service(ctx, 'workspaceRegistry')
  let workspace
  if (typeof workspaceId === 'string' && workspaceId !== '') {
    workspace = registry?.get?.(workspaceId)
    if (workspace === undefined) throw new CoordinatorError(`workspace "${workspaceId}" not found.`, 'WORKSPACE_NOT_FOUND')
  }
  const workspaceRoot = workspace?.path ?? cwd
  if (typeof workspaceRoot !== 'string' || workspaceRoot.length === 0) {
    throw new CoordinatorError('A workspace or directory is required to create a Router.', 'INVALID_WORKSPACE_ROOT')
  }
  if (!isAbsolute(workspaceRoot)) {
    throw new CoordinatorError('The workspace directory must be an absolute path.', 'INVALID_WORKSPACE_ROOT')
  }
  const controller = service(ctx, 'sessionController')
  if (typeof controller?.create !== 'function') {
    throw new CoordinatorError(
      'Creating a Router session needs the Session controller; this deployment does not provide it.',
      'SESSION_CONTROLLER_UNAVAILABLE',
    )
  }
  const created = await controller.create({ cwd: workspaceRoot, agentPreset: ROUTER_PRESET })
  if (workspace !== undefined) {
    try {
      if (workspace.sessionIds?.includes(created.sessionId) !== true) await workspace.attachSession(created.sessionId)
    } catch (error) {
      logger?.warn?.(`super-agent: could not attach Router session ${created.sessionId} to workspace: ${String(error)}`)
    }
  } else {
    await attachToWorkspace(ctx, workspaceRoot, created.sessionId, logger)
  }
  const record = await coordinator.registerRouterRecord({
    routerId,
    name: typeof name === 'string' && name.trim() !== '' ? name.trim() : routerId,
    sessionId: created.sessionId,
    workspaceRoot,
    scope: scope ?? '',
    instructions,
    agentPreset: ROUTER_PRESET,
    ...(syncWorkerModelWhileRunning === undefined ? {} : { syncWorkerModelWhileRunning }),
  })
  const patchInput = {
    ...(notifyMode === undefined ? {} : { notifyMode }),
    ...(notifyDebounceMs === undefined ? {} : { notifyDebounceMs }),
    ...(allowDirectExecution === undefined ? {} : { allowDirectExecution }),
    ...(syncWorkerModelWhileRunning === undefined ? {} : { syncWorkerModelWhileRunning }),
  }
  const patch = normalizeRouterPatch(patchInput)
  const finalRecord = Object.keys(patch).length === 0 ? record : await coordinator.updateRouter(record, patch)
  // Newly created sessions are always blank; make them visible and titled.
  await labelRouterSession(ctx, created.sessionId, service(ctx, 'agents')?.get?.(created.sessionId), routerId, finalRecord.name, logger)
  await activator?.activate({ sessionId: created.sessionId, agent: service(ctx, 'agents')?.get?.(created.sessionId) })
  return {
    action: 'created',
    record: finalRecord,
    sessionId: created.sessionId,
    createdNewSession: true,
    routerDir: finalRecord.routerDir,
  }
}

/** Update a Router by id after validating the patch fields. */
export async function updateRouterById(coordinator, routerId, input) {
  const router = coordinator.tables.routers.get(routerId)
  if (router === undefined) throw new CoordinatorError(`Router "${routerId}" does not exist.`, 'ROUTER_NOT_FOUND')
  const patch = normalizeRouterPatch(input)
  if (Object.keys(patch).length === 0) return router
  return coordinator.updateRouter(router, patch)
}

/**
 * Delete a Router's management record. Tasks, Worker sessions and the Router
 * directory are intentionally preserved; only the ownership binding, pending
 * notifications and Router record are removed.
 */
export async function deleteRouterById(coordinator, routerId) {
  if (typeof routerId !== 'string' || routerId === '') {
    throw new CoordinatorError('routerId is required.', 'INVALID_ARGUMENT')
  }
  const router = coordinator.tables.routers.get(routerId)
  if (router === undefined) throw new CoordinatorError(`Router "${routerId}" does not exist.`, 'ROUTER_NOT_FOUND')
  const result = await coordinator.removeRouter(routerId)
  return { deleted: true, routerId: result.routerId, sessionId: router.sessionId }
}

/** UI-facing Router row: durable record plus live session and task counts. */
export function routerView(coordinator, ctx, router) {
  const agent = service(ctx, 'agents')?.get?.(router.sessionId)
  let activeTaskCount = 0
  let taskCount = 0
  const tasks = []
  for (const [, task] of coordinator.tables.tasks.entries()) {
    if (task.routerId !== router.routerId) continue
    taskCount += 1
    if (task.status === 'queued' || task.status === 'running' || task.status === 'waiting_input') activeTaskCount += 1
    // Compact per-task row for the Router card's expandable Worker list.
    // Recent tasks (including the latest finished ones) are enough for the UI.
    const row = {
      taskId: task.taskId,
      title: task.title,
      status: task.status,
      workerSessionId: task.workerSessionId,
      updatedAt: task.updatedAt,
      workerLive: task.workerSessionId !== undefined
        && service(ctx, 'agents')?.get?.(task.workerSessionId) !== undefined,
    }
    if (task.error !== undefined) row.error = task.error
    if (task.archivedFrom !== undefined) row.archivedFrom = task.archivedFrom
    if (task.result?.summary !== undefined) row.summary = task.result.summary
    tasks.push(losslessJson(row))
  }
  tasks.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
  return losslessJson({
    ...router,
    allowDirectExecution: router.allowDirectExecution === true,
    syncWorkerModelWhileRunning: router.syncWorkerModelWhileRunning === true,
    live: agent !== undefined,
    agentStatus: agent?.status,
    activeTaskCount,
    taskCount,
    tasks: tasks.slice(0, 20),
  })
}

/** All Routers in durable creation order. */
export function listRouters(coordinator, ctx) {
  const rows = []
  for (const [, router] of coordinator.tables.routers.entries()) {
    rows.push(routerView(coordinator, ctx, router))
  }
  rows.sort((a, b) => a.createdAt - b.createdAt)
  return rows
}

/** Workspace roots from which the Settings page can create a Router. */
export function workspaceOptions(ctx) {
  const registry = service(ctx, 'workspaceRegistry')
  return (registry?.list?.() ?? []).map(workspace => ({
    workspaceId: workspace.id,
    path: workspace.path,
    title: workspace.title,
  }))
}

/**
 * List top-level sessions the Settings page can bind as Routers, newest
 * first. Titles ride along when the Session query can fold them; sessions
 * already bound to a Router are included and marked so the UI can disable
 * them instead of silently offering a duplicate binding.
 */
export async function listBindableSessions(coordinator, ctx, { limit = 100 } = {}) {
  const query = service(ctx, 'sessionQuery')
  if (typeof query?.listSessions !== 'function') return []
  let records = []
  try {
    records = await query.listSessions()
  } catch {
    return []
  }
  // Only main sessions the user can see in the Workspace sidebar: subagent
  // runs, sessions outside every Workspace (for example internal review jobs)
  // and archived sessions are not valid Router targets.
  const registry = service(ctx, 'workspaceRegistry')
  const workspaces = registry?.list?.() ?? []
  const members = new Set()
  for (const workspace of workspaces) {
    for (const sessionId of workspace.sessionIds ?? []) members.add(sessionId)
  }
  const archived = new Set(registry?.archivedSessionIds ?? [])
  const visible = records
    .filter(record => record.header?.origin !== 'subagent'
      && record.header?.parentSession === undefined
      && typeof record.header?.cwd === 'string' && record.header.cwd !== ''
      && members.has(record.header.id)
      && !archived.has(record.header.id))
    .slice(0, limit)
  // The Workspace sidebar hides blank Sessions (unless one is current). Match
  // that rule so the bind picker never offers a row the user cannot see.
  const candidates = (await Promise.all(visible.map(async record => {
    try {
      const info = await readSessionInfo(ctx, record.header.id)
      return info !== undefined && info.blank !== true ? record : undefined
    } catch {
      return undefined
    }
  }))).filter(record => record !== undefined)
  const titles = new Map()
  if (candidates.length > 0 && typeof query.readTitleSnapshots === 'function') {
    try {
      const results = await query.readTitleSnapshots(candidates.map(record => record.header.id))
      for (const result of results) {
        if (result?.status !== 'fulfilled') continue
        const title = result.value?.title?.title
        if (typeof title === 'string' && title !== '') titles.set(result.sessionId, title)
      }
    } catch {
      // Titles are a convenience; the session id and cwd still let the user choose.
    }
  }
  return candidates.map(record => {
    const router = coordinator.routerBySession(record.header.id)
    return {
      sessionId: record.header.id,
      title: titles.get(record.header.id) ?? '',
      cwd: record.header.cwd,
      live: record.live === true,
      preset: record.header.agentPreset,
      routerId: router?.routerId,
      createdAt: record.header.createdAt,
    }
  })
}
