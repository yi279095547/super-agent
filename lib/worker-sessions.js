/**
 * Worker session presentation and cleanup.
 *
 * Worker sessions are ordinary top-level DSH sessions (not subagents), so the
 * Workspace sidebar lists them. They must not appear as unnamed rows: they get
 * an explicit "Worker: <task title>" title, and once their task reaches a
 * terminal state the session is archived (hidden from the sidebar). Restoring
 * a task unarchives its Worker session again before resuming it.
 * @module dsh-super-agent/worker-sessions
 */

const MAX_TITLE_BYTES = 80

/** Read an optional Host service via either ctx.get or a direct property. */
function service(ctx, name) {
  try {
    const value = typeof ctx?.get === 'function' ? ctx.get(name) : undefined
    if (value !== undefined) return value
  } catch {
    // A partial test context may have no service registry.
  }
  return ctx?.[name]
}

function truncateTitle(title) {
  let bytes = 0
  let out = ''
  for (const character of title) {
    const size = Buffer.byteLength(character, 'utf8')
    if (bytes + size > MAX_TITLE_BYTES) break
    bytes += size
    out += character
  }
  return out.trim()
}

/** Stable display title for a Worker session. */
export function workerSessionTitle(task) {
  const title = typeof task?.title === 'string' && task.title.trim() !== ''
    ? task.title.trim()
    : task?.taskId ?? 'task'
  return truncateTitle(`Worker: ${title}`) || 'Worker'
}

/**
 * Give a live Worker session its task title when it has no explicit title yet.
 * The title is pinned as a user rename so automatic title generation does not
 * replace it later. Returns true when a title was written.
 */
export function labelWorkerSession(ctx, session, task, logger) {
  if (session === undefined || typeof session.append !== 'function') return false
  const titleService = service(ctx, 'sessionTitle')
  try {
    if (titleService?.get?.(session) !== undefined) return false
    const title = workerSessionTitle(task)
    if (typeof titleService?.rename === 'function') {
      titleService.rename(session, title)
      return true
    }
    const events = session.snapshotEvents?.() ?? []
    if (events.some(event => event.type === 'session/title')) return false
    session.append('session/title', { title, messageSeqs: [], source: { kind: 'user' } })
    return true
  } catch (error) {
    logger?.warn?.(`super-agent: could not label worker session ${session.id}: ${String(error)}`)
    return false
  }
}

/** Whether one Worker session is currently hidden by the Workspace archive set. */
export function isWorkerSessionArchived(ctx, sessionId) {
  const registry = service(ctx, 'workspaceRegistry')
  return registry?.archivedSessionIds?.includes?.(sessionId) === true
}

/**
 * Archive one Worker session so it leaves the sidebar. `stopActivity` is used
 * for tasks that are already terminal or being archived; the session is never
 * archived while its task can still run.
 * @param {object} ctx Host context
 * @param {string} sessionId Worker session id
 * @param {object} logger logger
 * @param {{stopActivity?: boolean}} options archive options
 * @returns {Promise<boolean>} whether the session is archived after the call
 */
export async function archiveWorkerSession(ctx, sessionId, logger, options = {}) {
  if (typeof sessionId !== 'string' || sessionId === '') return false
  const registry = service(ctx, 'workspaceRegistry')
  if (registry === undefined || typeof registry.archiveSession !== 'function') return false
  try {
    if (isWorkerSessionArchived(ctx, sessionId)) return true
    await registry.archiveSession(sessionId, options.stopActivity === true ? { stopActivity: true } : {})
    return true
  } catch (error) {
    logger?.warn?.(`super-agent: could not archive worker session ${sessionId}: ${String(error)}`)
    return false
  }
}

/** Remove one Worker session from the archive set (used before restoring a task). */
export async function unarchiveWorkerSession(ctx, sessionId, logger) {
  if (typeof sessionId !== 'string' || sessionId === '') return false
  const registry = service(ctx, 'workspaceRegistry')
  if (registry === undefined || typeof registry.unarchiveSession !== 'function') return false
  try {
    await registry.unarchiveSession(sessionId)
    return true
  } catch (error) {
    logger?.warn?.(`super-agent: could not unarchive worker session ${sessionId}: ${String(error)}`)
    return false
  }
}
