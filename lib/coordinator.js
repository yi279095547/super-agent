/**
 * Host-side Super-agent coordinator.
 *
 * Responsibilities:
 *  - register Routers, allocate `<workspaceRoot>/<routerId>/`, persist them;
 *  - dispatch Worker sessions (independent DSH agents, not subagent children)
 *    with cwd constrained to the owning Router directory;
 *  - track task state durably and notify the owning Router on completion;
 *  - provide the `super_*` / `router_*` capabilities consumed by the Router
 *    preset tools.
 * @module dsh-super-agent/coordinator
 */

import { randomUUID } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { boundContextSummary, createUserMessage } from '@deepseek-ai/dsh-llm'
import { resolveWorkerDir, ensureRouterDir, isInsideDir } from './dirs.js'
import { schemas } from './store.js'
import { deliverToWorker, normalizeSendMode } from './turn.js'
import { inheritWorkerPermissions } from './permissions.js'
import { agentModelSelection, inheritWorkerModel } from './models.js'
import {
  archiveWorkerSession,
  labelWorkerSession,
  unarchiveWorkerSession,
} from './worker-sessions.js'
import {
  canTransition,
  describeTurnEnd,
  isTerminalStatus,
  lastAssistantText,
  lastTurnEndReason,
  truncate,
  validateRouterId,
} from './types.js'

const DEFAULT_NOTIFY_DEBOUNCE_MS = 1500
const DEFAULT_APPROVAL_TIMEOUT_MS = 60 * 60 * 1000
const NOTICE_PREFIX = 'super-agent'
const SUMMARY_LIMIT = 4000
const MAX_RESULT_TEXT = 20000
const ROUTER_PRESET = 'super-agent-router'
const WORKER_PRESET = 'super-agent-worker'

/** Thrown for caller-correctable preconditions; tools convert it to a model-visible error. */
export class CoordinatorError extends Error {
  constructor(message, code = 'SUPER_AGENT_ERROR') {
    super(message)
    this.name = 'CoordinatorError'
    this.code = code
  }
}

/**
 * Create the coordinator bound to one Cordis context and its storage tables.
 * @param {object} deps
 * @param {import('@deepseek-ai/cordis').Context} deps.ctx
 * @param {object} deps.domain opened storage domain
 * @param {object} deps.logger
 * @param {() => Promise<import('@deepseek-ai/dsh-agent').AgentHandle>} deps.createWorker
 */
export function createCoordinator({
  ctx,
  domain,
  logger,
  createWorker,
  resumeRouter,
  resumeWorker,
  defaultNotifyDebounceMs = DEFAULT_NOTIFY_DEBOUNCE_MS,
  approvalTimeoutMs = DEFAULT_APPROVAL_TIMEOUT_MS,
}) {
  const routers = domain.table('routers')
  const tasks = domain.table('tasks')
  const bindings = domain.table('bindings')
  const sessionIndex = domain.table('session_index')

  /** in-flight worker agents by session id (owned handles are kept here) */
  const workerAgents = new Map()
  /** pending Worker approval requests by bridge id -> { task, request, settle, ... } */
  const approvals = new Map()
  /** pending debounced notifications by routerId -> { timer, taskIds:Set } */
  const notifications = new Map()
  /** serializes mutations per task to keep CAS simple inside one process */
  const taskQueues = new Map()
  /** routers with a notice batch being delivered, to prevent overlapping deliveries */
  const delivering = new Set()

  function routerBySession(sessionId) {
    const entry = sessionIndex.get(sessionId)
    if (entry === undefined) return undefined
    return routers.get(entry.routerId)
  }

  const SIDEBAR_ENTRY_MODES = ['auto', 'show', 'hide']

  /** Read durable Router UI settings, normalizing an absent or stale value. */
  function getSettings() {
    const stored = domain.global?.get?.() ?? {}
    const sidebarEntry = SIDEBAR_ENTRY_MODES.includes(stored.sidebarEntry) ? stored.sidebarEntry : 'auto'
    return { sidebarEntry }
  }

  /** Update durable Router UI settings after validating each provided field. */
  async function updateSettings(input) {
    const source = input !== null && typeof input === 'object' ? input : {}
    const next = { ...getSettings() }
    if (source.sidebarEntry !== undefined) {
      if (!SIDEBAR_ENTRY_MODES.includes(source.sidebarEntry)) {
        throw new CoordinatorError('sidebarEntry must be one of auto, show, hide.', 'INVALID_SETTING')
      }
      next.sidebarEntry = source.sidebarEntry
    }
    await domain.global?.set?.(next)
    return next
  }

  function requireRouter(sessionId) {
    const router = routerBySession(sessionId)
    if (router === undefined) {
      throw new CoordinatorError(
        'This session is not a Super Agent Router. Create one with /router new <id> [name] or run router_create.',
        'NOT_A_ROUTER',
      )
    }
    return router
  }

  function requireTask(routing, taskId) {
    const task = tasks.get(taskId)
    if (task === undefined || task.routerId !== routing.routerId) {
      throw new CoordinatorError(`Unknown task "${taskId}" for this router.`, 'TASK_NOT_FOUND')
    }
    return task
  }

  const ACTIVE_TASK_STATUSES = new Set(['queued', 'running', 'waiting_input'])
  const TASK_REF_LATEST = new Set(['latest', 'last', 'newest', '最新', '最近', '刚刚'])
  const TASK_REF_ACTIVE = new Set(['running', 'active', '在跑', '正在运行', '进行中', '当前的', '那个在跑的'])
  const TASK_REF_AMBIGUOUS_HINT = 'Use an exact task id, a more specific title, or "latest"/"running" when only one active worker matches.'

  function describeTaskRef(task) {
    return `${task.taskId} "${task.title}" (${task.status})`
  }

  function ambiguousTaskRef(reference, matches) {
    const list = matches.slice(0, 6).map(describeTaskRef).join('; ')
    return new CoordinatorError(
      `Reference "${reference}" matches ${matches.length} tasks: ${list}. ${TASK_REF_AMBIGUOUS_HINT}`,
      'TASK_AMBIGUOUS',
    )
  }

  /**
   * Resolve a human task reference for this Router: exact id, unique id prefix,
   * unique title/text fragment, or the aliases "latest"/"running". This lets a
   * Router act on natural-language requests such as "cancel the report worker"
   * without forcing the user to supply an opaque task id.
   * @param {object} routing Router record
   * @param {string} reference user/model supplied task reference
   * @param {object} [options]
   * @param {boolean} [options.includeArchived] include archived tasks in matching
   * @returns {object} the unique matching task record
   */
  function resolveTask(routing, reference, options = {}) {
    const raw = typeof reference === 'string' ? reference.trim() : ''
    if (raw === '') {
      throw new CoordinatorError('A task reference is required: task id, title fragment, "latest" or "running".', 'INVALID_ARGUMENT')
    }
    const owned = []
    for (const [, task] of tasks.entries()) {
      if (task.routerId === routing.routerId) owned.push(task)
    }
    const exact = owned.find(task => task.taskId === raw)
    if (exact !== undefined) return exact

    const pool = options.includeArchived === true
      ? owned
      : owned.filter(task => task.status !== 'archived')
    const lower = raw.toLowerCase()
    if (TASK_REF_LATEST.has(lower)) {
      if (pool.length === 0) {
        throw new CoordinatorError('This Router has no task to reference yet.', 'TASK_NOT_FOUND')
      }
      return [...pool].sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0))[0]
    }
    if (TASK_REF_ACTIVE.has(lower)) {
      const active = pool.filter(task => ACTIVE_TASK_STATUSES.has(task.status))
      if (active.length === 1) return active[0]
      if (active.length === 0) {
        throw new CoordinatorError('This Router has no active Worker task.', 'TASK_NOT_FOUND')
      }
      throw ambiguousTaskRef(raw, active)
    }

    const exactTitle = pool.filter(task => task.title.toLowerCase() === lower)
    if (exactTitle.length === 1) return exactTitle[0]
    if (exactTitle.length > 1) throw ambiguousTaskRef(raw, exactTitle)

    const prefix = pool.filter(task => task.taskId.toLowerCase().startsWith(lower))
    if (prefix.length === 1) return prefix[0]
    if (prefix.length > 1) throw ambiguousTaskRef(raw, prefix)

    const substring = pool.filter(task => task.title.toLowerCase().includes(lower)
      || task.taskId.toLowerCase().includes(lower))
    if (substring.length === 1) return substring[0]
    if (substring.length > 1) {
      // A vague reference such as "那个任务" is unambiguous when only one match
      // is still active; otherwise ask the model/user to pick one.
      const active = substring.filter(task => ACTIVE_TASK_STATUSES.has(task.status))
      if (active.length === 1) return active[0]
      throw ambiguousTaskRef(raw, substring)
    }

    const active = pool.filter(task => ACTIVE_TASK_STATUSES.has(task.status))
    const activeHint = active.length > 0
      ? ` Active tasks: ${active.slice(0, 5).map(describeTaskRef).join('; ')}`
      : ''
    throw new CoordinatorError(`No task for this Router matches "${raw}".${activeHint}`, 'TASK_NOT_FOUND')
  }

  /** Run one task mutation after previous mutations for that task. */
  function withTaskLock(taskId, operation) {
    const previous = taskQueues.get(taskId) ?? Promise.resolve()
    const next = previous.then(operation, operation)
    taskQueues.set(taskId, next.then(() => undefined, () => undefined))
    return next
  }

  async function updateTask(taskId, mutate) {
    return withTaskLock(taskId, async () => {
      const current = tasks.get(taskId)
      if (current === undefined) throw new CoordinatorError('Task disappeared.', 'TASK_NOT_FOUND')
      const next = mutate({ ...current })
      if (next.status !== current.status && !canTransition(current.status, next.status)) {
        logger?.warn?.(`super-agent: rejected task transition ${current.status} -> ${next.status} for ${taskId}`)
        return current
      }
      next.version = current.version + 1
      next.updatedAt = Date.now()
      const parsed = schemas.task.parse(next)
      await tasks.put(taskId, parsed)
      return parsed
    })
  }

  async function registerRouterRecord({ routerId, name, sessionId, workspaceRoot, scope, instructions, agentPreset, allowDirectExecution, syncWorkerModelWhileRunning }) {
    const invalid = validateRouterId(routerId)
    if (invalid) throw new CoordinatorError(invalid, 'INVALID_ROUTER_ID')
    if (routers.get(routerId) !== undefined) {
      throw new CoordinatorError(`Router "${routerId}" already exists.`, 'ROUTER_EXISTS')
    }
    if (routerBySession(sessionId) !== undefined) {
      throw new CoordinatorError('This session is already bound to a Router.', 'SESSION_ALREADY_ROUTER')
    }
    if (typeof workspaceRoot !== 'string' || workspaceRoot.length === 0) {
      throw new CoordinatorError('workspaceRoot (the Router session working directory) is required.', 'INVALID_WORKSPACE_ROOT')
    }
    const routerDir = join(workspaceRoot, routerId)
    const now = Date.now()
    const record = schemas.router.parse({
      routerId,
      name: name || routerId,
      sessionId,
      workspaceRoot,
      routerDir,
      agentPreset,
      scope,
      instructions,
      ...(typeof allowDirectExecution === 'boolean' ? { allowDirectExecution } : {}),
      ...(typeof syncWorkerModelWhileRunning === 'boolean' ? { syncWorkerModelWhileRunning } : {}),
      defaults: { cwd: 'router', notifyDebounceMs: defaultNotifyDebounceMs },
      notifyPolicy: { mode: 'all' },
      createdAt: now,
      updatedAt: now,
    })
    await ensureRouterDir(routerDir, record)
    await routers.put(routerId, record)
    await sessionIndex.put(sessionId, { routerId })
    logger?.info?.(`super-agent: registered router ${routerId} at ${routerDir}`)
    return record
  }

  async function updateRouter(routing, patch) {
    const next = { ...routing }
    for (const key of ['name', 'scope', 'instructions']) {
      if (typeof patch[key] === 'string') next[key] = patch[key]
    }
    if (patch.defaults && typeof patch.defaults === 'object') {
      next.defaults = { ...(routing.defaults ?? {}), ...patch.defaults }
    }
    if (patch.notifyPolicy && typeof patch.notifyPolicy === 'object') {
      next.notifyPolicy = { ...(routing.notifyPolicy ?? {}), ...patch.notifyPolicy }
    }
    if (typeof patch.allowDirectExecution === 'boolean') {
      next.allowDirectExecution = patch.allowDirectExecution
    }
    next.updatedAt = Date.now()
    for (const key of ['allowDirectExecution', 'syncWorkerModelWhileRunning']) {
      if (patch[key] === undefined) continue
      if (typeof patch[key] !== 'boolean') {
        throw new CoordinatorError(`${key} must be true or false.`, 'INVALID_ARGUMENT')
      }
      next[key] = patch[key]
    }
    next.updatedAt = Date.now()
    const parsed = schemas.router.parse(next)
    await routers.put(routing.routerId, parsed)
    return parsed
  }

  /**
   * Make live Workers of one Router follow the Router's current permission
   * knobs. Called when a Worker starts/resumes and whenever the Router's
   * sandbox or approval policy changes, so a full-access Router yields
   * full-access Workers while narrower Routers keep Worker escalations.
   * @param {string} routerId owning Router id
   */
  function syncWorkerPermissions(routerId) {
    const router = routers.get(routerId)
    if (router === undefined) return
    const routerAgent = ctx.agents?.get?.(router.sessionId)
    if (routerAgent === undefined) return
    for (const [, task] of tasks.entries()) {
      if (task.routerId !== routerId || task.workerSessionId === undefined) continue
      if (isTerminalStatus(task.status) || task.status === 'archived') continue
      const worker = workerAgents.get(task.workerSessionId)?.agent ?? ctx.agents?.get?.(task.workerSessionId)
      if (worker === undefined) continue
      try {
        inheritWorkerPermissions(ctx, worker, routerAgent)
      } catch (error) {
        logger?.warn?.(`super-agent: could not sync permissions for worker ${task.workerSessionId}: ${String(error)}`)
      }
    }
  }

  /** Bring every live Worker in line with its Router; used on activation. */
  function syncAllWorkerPermissions() {
    for (const [routerId] of routers.entries()) {
      syncWorkerPermissions(routerId)
      syncWorkerModels(routerId)
    }
  }

  /**
   * Live model mirror for Routers that opted into it
   * (`syncWorkerModelWhileRunning: true`): copy the Router's current model
   * selection onto all live Workers, including running ones. Default Routers
   * skip this; their Workers sync only when newly dispatched or retried.
   * @param {string} routerId owning Router id
   * @param {object} [selection] explicit Router selection, if known
   */
  function syncWorkerModels(routerId, selection) {
    const router = routers.get(routerId)
    if (router === undefined || router.syncWorkerModelWhileRunning !== true) return
    const routerAgent = ctx.agents?.get?.(router.sessionId)
    for (const [, task] of tasks.entries()) {
      if (task.routerId !== routerId || task.workerSessionId === undefined) continue
      if (isTerminalStatus(task.status) || task.status === 'archived') continue
      const worker = workerAgents.get(task.workerSessionId)?.agent ?? ctx.agents?.get?.(task.workerSessionId)
      if (worker === undefined) continue
      try {
        inheritWorkerModel(worker, routerAgent, selection, { allowRunning: true })
      } catch (error) {
        logger?.warn?.(`super-agent: could not sync model for worker ${task.workerSessionId}: ${String(error)}`)
      }
    }
  }

  function taskByWorker(workerSessionId) {
    for (const [, task] of tasks.entries()) {
      if (task.workerSessionId === workerSessionId) return task
    }
    return undefined
  }

  /**
   * Route a Worker's approval request to its owning Router. The Worker's own
   * approval waterfall stays suspended until a Router user decides; nothing is
   * auto-approved. Returns undefined for non-Worker sessions and terminal
   * tasks so the caller can delegate to the ordinary answerers.
   * @param {object} request approval request emitted by a Worker agent
   * @returns {Promise<'allowed-once'|'rejected'|'cancelled'|'unavailable'>|undefined}
   */
  /**
   * Compact description of the exact Worker tool call being approved, taken
   * from its tool/call event. The user sees this in the Router approval card,
   * so a decision is made about the real operation rather than just a tool
   * name. Returns an empty string when the call cannot be recovered.
   */
  function workerOperation(request) {
    const callId = request?.callId
    const events = request?.agent?.session?.snapshotEvents?.()
    if (typeof callId !== 'string' || !Array.isArray(events)) return ''
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index]
      if (event?.type !== 'tool/call' || event.data?.callId !== callId) continue
      const raw = typeof event.data.arguments === 'string'
        ? event.data.arguments
        : JSON.stringify(event.data.arguments ?? {})
      return truncate(raw, 600)
    }
    return ''
  }

  function routeWorkerApproval(request) {
    const workerSessionId = request?.agent?.session?.id
    const task = taskByWorker(workerSessionId)
    if (task === undefined || isTerminalStatus(task.status)) return undefined
    const router = routers.get(task.routerId)
    if (router === undefined) return undefined
    // A second identical request (same worker turn/call) must not create a
    // second pending record or a second notice.
    if (typeof request.callId === 'string' && request.callId !== '') {
      for (const [, existing] of approvals.entries()) {
        if (existing.workerSessionId === workerSessionId && existing.callId === request.callId) {
          return existing.promise
        }
      }
    }
    const controller = new AbortController()
    let resolveOutcome
    const promise = new Promise(resolve => { resolveOutcome = resolve })
    const pending = {
      approvalId: `super-approval-${randomUUID()}`,
      taskId: task.taskId,
      routerId: task.routerId,
      workerSessionId,
      toolName: typeof request.toolName === 'string' && request.toolName !== '' ? request.toolName : 'tool',
      callId: request.callId,
      reason: typeof request.reason === 'string' ? request.reason : '',
      operation: workerOperation(request),
      displayReason: request.displayReason,
      signal: request.signal,
      createdAt: Date.now(),
      promise,
      resolve: resolveOutcome,
      controller,
      presented: false,
      notifiedAt: undefined,
      timer: undefined,
    }
    approvals.set(pending.approvalId, pending)
    const onAbort = () => resolveWorkerApproval(pending.approvalId, 'cancelled')
    if (request.signal !== undefined) {
      if (request.signal.aborted) {
        resolveWorkerApproval(pending.approvalId, 'cancelled')
        return promise
      }
      request.signal.addEventListener('abort', onAbort, { once: true })
      pending.onAbort = onAbort
    }
    const timeoutMs = approvalTimeoutMs > 0 ? approvalTimeoutMs : 0
    if (timeoutMs > 0) {
      pending.timer = setTimeout(() => {
        logger?.info?.(`super-agent: worker approval ${pending.approvalId} timed out`)
        resolveWorkerApproval(pending.approvalId, 'cancelled')
      }, timeoutMs)
      if (typeof pending.timer.unref === 'function') pending.timer.unref()
    }
    logger?.info?.(`super-agent: worker ${workerSessionId} awaits approval for ${pending.toolName} (task ${task.taskId})`)
    scheduleApprovalNotice(task.routerId, pending.approvalId)
    return promise
  }

  /**
   * Record a user decision for a pending Worker approval. Only the owning
   * Router may decide; the first decision wins and authorization is one-shot.
   * @param {string} routerId calling Router id
   * @param {string} approvalId pending approval id
   * @param {'allow'|'reject'} decision
   */
  function decideWorkerApproval(routerId, approvalId, decision) {
    const pending = approvals.get(approvalId)
    if (pending === undefined || pending.routerId !== routerId) {
      throw new CoordinatorError('No pending approval matches this reference for this Router.', 'APPROVAL_NOT_FOUND')
    }
    if (decision !== 'allow' && decision !== 'reject') {
      throw new CoordinatorError('decision must be "allow" or "reject".', 'INVALID_ARGUMENT')
    }
    resolveWorkerApproval(approvalId, decision === 'allow' ? 'allowed-once' : 'rejected')
    return { approvalId, decision: decision === 'allow' ? 'allowed-once' : 'rejected' }
  }

  /**
   * Settle a Worker approval with the outcome of the Router-side approval
   * request (the user's direct answer). Returns whether a pending record was
   * still open; a late answer after timeout/cancellation grants nothing.
   * @param {string} routerId owning Router id
   * @param {string} approvalId pending approval id
   * @param {'allowed-once'|'rejected'|'cancelled'|'unavailable'} outcome
   */
  function completeWorkerApproval(routerId, approvalId, outcome) {
    const valid = outcome === 'allowed-once' || outcome === 'rejected'
      || outcome === 'cancelled' || outcome === 'unavailable'
    if (!valid) {
      throw new CoordinatorError('invalid approval outcome.', 'INVALID_ARGUMENT')
    }
    const pending = approvals.get(approvalId)
    if (pending === undefined || pending.routerId !== routerId) return { resolved: false, outcome }
    resolveWorkerApproval(approvalId, outcome)
    return { resolved: true, outcome }
  }

  function resolveWorkerApproval(approvalId, outcome) {
    const pending = approvals.get(approvalId)
    if (pending === undefined) return false
    approvals.delete(approvalId)
    if (pending.timer !== undefined) clearTimeout(pending.timer)
    if (pending.onAbort !== undefined && pending.signal !== undefined) {
      pending.signal.removeEventListener('abort', pending.onAbort)
    }
    // Withdraw a still-pending Router-side card when the Worker request ended
    // for another reason (timeout, cancel, Router removed, plugin unload).
    try {
      pending.controller.abort(new Error('worker approval settled'))
    } catch {
      // AbortController.abort never throws in supported runtimes.
    }
    pending.resolve(outcome)
    logger?.info?.(`super-agent: worker approval ${approvalId} decided: ${outcome}`)
    return true
  }

  /** Drop every pending approval owned by a task that is ending or archived. */
  function cancelTaskApprovals(taskId) {
    for (const [id, pending] of [...approvals.entries()]) {
      if (pending.taskId === taskId) resolveWorkerApproval(id, 'cancelled')
    }
  }

  /** Pending approval views for one Router, optionally filtered to one task. */
  function listPendingApprovals(routerId, taskId) {
    const rows = []
    for (const [, pending] of approvals.entries()) {
      if (pending.routerId !== routerId) continue
      if (taskId !== undefined && pending.taskId !== taskId) continue
      rows.push(approvalView(pending))
    }
    return rows
  }

  function approvalView(pending) {
    return {
      approvalId: pending.approvalId,
      taskId: pending.taskId,
      toolName: pending.toolName,
      ...(pending.callId === undefined ? {} : { callId: pending.callId }),
      ...(pending.reason === '' ? {} : { reason: pending.reason }),
      ...(pending.operation === '' ? {} : { operation: pending.operation }),
      ...(pending.presented === true ? { presented: true } : {}),
      createdAt: pending.createdAt,
    }
  }

  function pendingApprovalForTask(taskId) {
    for (const [, pending] of approvals.entries()) {
      if (pending.taskId === taskId) return approvalView(pending)
    }
    return undefined
  }

  /**
   * Resolve a pending approval reference supplied by a Router tool. Accepts
   * an approval id or a task reference; a task with several pending approvals
   * requires the approval id.
   */
  function resolvePendingApproval(routing, { approvalId, taskId } = {}) {
    if (typeof approvalId === 'string' && approvalId !== '') {
      const pending = approvals.get(approvalId)
      if (pending === undefined || pending.routerId !== routing.routerId) {
        throw new CoordinatorError('No pending approval matches this reference for this Router.', 'APPROVAL_NOT_FOUND')
      }
      return pending
    }
    if (typeof taskId !== 'string' || taskId.trim() === '') {
      throw new CoordinatorError('Provide the pending approvalId or the taskId that needs authorization.', 'INVALID_ARGUMENT')
    }
    const task = resolveTask(routing, taskId, { includeArchived: true })
    const matches = [...approvals.values()].filter(pending => pending.routerId === routing.routerId
      && pending.taskId === task.taskId)
    if (matches.length === 0) {
      throw new CoordinatorError(`Task "${task.taskId}" has no pending approval.`, 'APPROVAL_NOT_FOUND')
    }
    if (matches.length > 1) {
      throw new CoordinatorError(`Task "${task.taskId}" has several pending approvals; pass one of: ${matches.map(m => m.approvalId).join(', ')}.`, 'APPROVAL_AMBIGUOUS')
    }
    return matches[0]
  }

  /** Mark a pending approval as presented by a Router tool. */
  function markApprovalPresented(approvalId) {
    const pending = approvals.get(approvalId)
    if (pending === undefined) return false
    pending.presented = true
    return true
  }

  /**
   * Remove one Router's management record and its ownership indexes while
   * preserving task history and Worker sessions. Pending debounced notices are
   * cancelled first so no delivery can resume the session after removal.
   * @param {string} routerId Router id.
   * @returns {Promise<{routerId: string, removed: boolean}>}
   */
  async function removeRouter(routerId) {
    const router = routers.get(routerId)
    if (router === undefined) {
      throw new CoordinatorError(`Router "${routerId}" does not exist.`, 'ROUTER_NOT_FOUND')
    }
    // Stop a queued notice batch before the record disappears. deliverNotice
    // re-checks the record, but clearing early also avoids a needless resume.
    const pending = notifications.get(routerId)
    if (pending !== undefined) {
      if (pending.timer !== undefined) clearTimeout(pending.timer)
      notifications.delete(routerId)
    }
    for (const [bindingId, binding] of bindings.entries()) {
      if (binding.routerId === routerId) await bindings.delete(bindingId)
    }
    if (sessionIndex.get(router.sessionId)?.routerId === routerId) {
      await sessionIndex.delete(router.sessionId)
    }
    for (const [approvalId, pending] of [...approvals.entries()]) {
      if (pending.routerId === routerId) resolveWorkerApproval(approvalId, 'cancelled')
    }
    await routers.delete(routerId)
    logger?.info?.(`super-agent: removed router ${routerId} (session ${router.sessionId})`)
    return { routerId, removed: true }
  }

  async function createTask(routing, input) {
    if (typeof input.title !== 'string' || input.title.trim() === '') {
      throw new CoordinatorError('title is required', 'INVALID_ARGUMENT')
    }
    if (typeof input.brief !== 'string' || input.brief.trim() === '') {
      throw new CoordinatorError('brief is required', 'INVALID_ARGUMENT')
    }
    if (typeof input.dedupeKey === 'string' && input.dedupeKey.length > 0) {
      for (const [id, task] of tasks.entries()) {
        if (task.routerId === routing.routerId && task.dedupeKey === input.dedupeKey
          && !isTerminalStatus(task.status)) {
          return { task, reused: true }
        }
      }
    }
    const workerCwd = resolveWorkerDir(routing.routerDir, input.subdir)
    if (!isInsideDir(routing.routerDir, workerCwd)) {
      throw new CoordinatorError('Worker directory must stay inside the router directory.', 'INVALID_CWD')
    }
    const now = Date.now()
    const task = schemas.task.parse({
      taskId: `task_${randomUUID()}`,
      routerId: routing.routerId,
      title: input.title.trim(),
      brief: input.brief,
      status: 'queued',
      workerCwd,
      agentPreset: input.agentPreset ?? routing.defaults?.agentPreset ?? WORKER_PRESET,
      version: 0,
      notify: input.notify ?? true,
      dedupeKey: input.dedupeKey,
      createdAt: now,
      updatedAt: now,
    })
    await tasks.put(task.taskId, task)
    return { task, reused: false }
  }

  async function startWorker(task, routerAgent, options = {}) {
    const running = await updateTask(task.taskId, (current) => {
      if (current.status !== 'queued' && current.status !== 'waiting_input') return current
      return { ...current, status: 'running' }
    })
    if (running.status !== 'running') return running

    // Use an explicit override if supplied; otherwise the Router's effective
    // (durable) selection, which reflects model switches. Fall back to the
    // Host default only when the Router has no selection at all.
    const routerSelection = agentModelSelection(routerAgent)
    const hostDefault = ctx.get?.('agentDefaultModel')?.currentSelection?.()
    const provider = options.provider ?? routerSelection?.provider ?? hostDefault?.provider
    const model = options.model ?? routerSelection?.model ?? hostDefault?.model
    const reasoningEffort = options.reasoningEffort ?? routerSelection?.reasoningEffort
      ?? hostDefault?.reasoningEffort

    let handle
    try {
      await mkdir(task.workerCwd, { recursive: true })
      handle = await createWorker({
        task,
        routerAgent,
        agentOptions: {
          ...(provider === undefined ? {} : { provider }),
          ...(model === undefined ? {} : { model }),
          ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
        },
      })
    } catch (error) {
      logger?.warn?.(`super-agent: failed to create worker for ${task.taskId}: ${String(error)}`)
      const failed = await updateTask(task.taskId, (current) => ({
        ...current,
        status: 'failed',
        error: `worker creation failed: ${error instanceof Error ? error.message : String(error)}`,
      }))
      scheduleNotice(task.routerId, task.taskId)
      return failed
    }

    const sessionId = handle.agent.session.id
    workerAgents.set(sessionId, handle)
    labelWorkerSession(ctx, handle.agent.session, task, logger)
    const workerRouterAgent = routerAgent ?? ctx.agents?.get?.(routers.get(task.routerId)?.sessionId)
    try {
      inheritWorkerPermissions(ctx, handle.agent, workerRouterAgent)
    } catch (error) {
      logger?.warn?.(`super-agent: could not inherit permissions for worker ${sessionId}: ${String(error)}`)
    }
    try {
      inheritWorkerModel(handle.agent, workerRouterAgent, undefined, {
        allowRunning: routers.get(task.routerId)?.syncWorkerModelWhileRunning === true,
      })
    } catch (error) {
      logger?.warn?.(`super-agent: could not inherit model for worker ${sessionId}: ${String(error)}`)
    }
    await updateTask(task.taskId, (current) => ({
      ...current,
      status: current.status === 'running' ? 'running' : current.status,
      workerSessionId: sessionId,
    }))
    const message = createUserMessage({
      content: [{ type: 'text', text: buildWorkerPrompt(task, running) }],
      source: { kind: 'plugin:super-agent', form: 'notice', summary: `Dispatched task ${task.taskId}` },
    })
    try {
      handle.agent.followup(message)
    } catch (error) {
      const failed = await updateTask(task.taskId, (current) => ({
        ...current,
        status: 'failed',
        error: `worker start failed: ${error instanceof Error ? error.message : String(error)}`,
      }))
      await archiveWorkerSession(ctx, sessionId, logger, { stopActivity: true })
      scheduleNotice(task.routerId, task.taskId)
      return failed
    }
    return tasks.get(task.taskId)
  }

  function buildWorkerPrompt(task, running) {
    return [
      `Task ${task.taskId}: ${task.title}`,
      '',
      task.brief,
      '',
      `Work directory: ${task.workerCwd}`,
      'Stay inside this directory. Finish with a concise summary of what you did and the evidence.',
    ].join('\n')
  }

  /**
   * Tell the owning Router that a Worker is waiting for permission. The
   * Router must present the request to the user with super_permission; the
   * plugin never approves on the user's behalf. The notice is not debounced:
   * a blocked Worker needs attention now.
   * @param {string} routerId owning Router id
   * @param {string} approvalId pending approval id
   */
  function scheduleApprovalNotice(routerId, approvalId) {
    const pending = approvals.get(approvalId)
    if (pending === undefined || pending.notifiedAt !== undefined || pending.noticing === true) return
    pending.noticing = true
    void (async () => {
      try {
        const router = routers.get(routerId)
        if (router === undefined) return
        let agent = ctx.agents.get(router.sessionId)
        if (agent === undefined && resumeRouter !== undefined) {
          agent = await resumeRouter(router)
        }
        if (agent === undefined) {
          logger?.info?.(`super-agent: router ${routerId} not live; permission notice kept for later`)
          return
        }
        if (!approvals.has(approvalId)) return
        const task = tasks.get(pending.taskId)
        const title = task?.title ?? pending.taskId
        const reason = pending.reason === '' ? 'permission required' : pending.reason
        const text = [
          `[${NOTICE_PREFIX}] Worker task "${title}" (${pending.taskId}) needs permission: `,
          `tool ${pending.toolName}${pending.callId === undefined ? '' : ` [call ${pending.callId}]`} - ${reason}. `,
          `Call super_permission with taskId "${pending.taskId}" and approvalId "${pending.approvalId}" `,
          'to present this exact request to the user. Do not approve or reject it yourself; ',
          'the user must answer the approval card, and approval applies to this single operation only.',
        ].join('')
        if (!approvals.has(approvalId)) return
        agent.followup(createNoticeMessage(text))
        pending.notifiedAt = Date.now()
        logger?.info?.(`super-agent: routed worker permission request ${approvalId} to router ${routerId}`)
      } catch (error) {
        logger?.warn?.(`super-agent: permission notice delivery failed for ${approvalId}: ${String(error)}`)
      } finally {
        pending.noticing = false
      }
    })()
  }

  /** Re-announce every pending permission request after its Router becomes live. */
  function schedulePendingApprovalNotices(routerId) {
    for (const [approvalId, pending] of approvals.entries()) {
      if (pending.routerId !== routerId || pending.notifiedAt !== undefined) continue
      scheduleApprovalNotice(routerId, approvalId)
    }
  }

  /** Queue a debounced completion notice to the owning Router. */
  function scheduleNotice(routerId, taskId) {
    const router = routers.get(routerId)
    if (router === undefined) return
    const mode = router.notifyPolicy?.mode ?? 'all'
    if (mode === 'silent') return
    const task = tasks.get(taskId)
    if (task !== undefined && task.notify === false) return
    if (task !== undefined && task.status === 'archived') return
    if (mode === 'attention-only' && task !== undefined && task.status === 'done') return
    const pending = notifications.get(routerId) ?? {
      timer: undefined,
      taskIds: new Set(),
      delay: router.defaults?.notifyDebounceMs ?? DEFAULT_NOTIFY_DEBOUNCE_MS,
    }
    pending.taskIds.add(taskId)
    if (pending.timer !== undefined) return
    pending.timer = setTimeout(() => {
      pending.timer = undefined
      const ids = [...pending.taskIds]
      pending.taskIds.clear()
      notifications.delete(routerId)
      void deliverNotice(routerId, ids)
    }, pending.delay)
    if (typeof pending.timer?.unref === 'function') pending.timer.unref()
    notifications.set(routerId, pending)
  }

  async function deliverNotice(routerId, taskIds) {
    if (delivering.has(routerId)) {
      for (const taskId of taskIds) scheduleNotice(routerId, taskId)
      return
    }
    delivering.add(routerId)
    try {
      const router = routers.get(routerId)
      if (router === undefined) return
      let agent = ctx.agents.get(router.sessionId)
      if (agent === undefined && resumeRouter !== undefined) {
        try {
          agent = await resumeRouter(router)
        } catch (error) {
          logger?.warn?.(`super-agent: could not resume router ${routerId} for notice: ${String(error)}`)
        }
      }
      if (agent === undefined) {
        // Router session is not live and could not be resumed; the task stays
        // unnotified and is announced when the Router next becomes live.
        logger?.info?.(`super-agent: router ${routerId} not live; notice kept for later`)
        return
      }
      const lines = []
      let deliveredIds = []
      for (const taskId of taskIds) {
        const task = tasks.get(taskId)
        if (task === undefined) continue
        if (task.notify === false || task.notifiedAt !== undefined) continue
        if (!isTerminalStatus(task.status) || task.status === 'archived') continue
        lines.push(renderTaskLine(task))
        deliveredIds.push(taskId)
      }
      if (lines.length === 0) return
      const text = lines.join('\n\n')
      const message = createNoticeMessage(text)
      agent.followup(message)
      for (const taskId of deliveredIds) {
        await updateTask(taskId, (current) => ({ ...current, notifiedAt: Date.now() }))
      }
    } catch (error) {
      logger?.warn?.(`super-agent: notice delivery failed: ${String(error)}`)
      for (const taskId of taskIds) scheduleNotice(routerId, taskId)
    } finally {
      delivering.delete(routerId)
    }
  }

  function renderTaskLine(task) {
    const parts = [`[${NOTICE_PREFIX}] ${task.taskId} "${task.title}" is ${task.status}.`]
    if (task.status === 'done' && task.result?.summary) {
      parts.push(`Summary: ${task.result.summary}`)
    } else if (task.status === 'failed' && task.error) {
      parts.push(`Error: ${task.error}`)
    }
    if (task.workerSessionId) parts.push(`Worker session: ${task.workerSessionId}`)
    const pending = pendingApprovalForTask(task.taskId)
    if (pending !== undefined) {
      parts.push(`Waiting for user permission: ${pending.toolName} [${pending.approvalId}]; call super_permission to present it.`)
    }
    return parts.join(' ')
  }

  function createNoticeMessage(text) {
    return createUserMessage({
      content: [{ type: 'text', text }],
      source: { kind: 'plugin:super-agent', form: 'notice', summary: boundContextSummary(text) },
    })
  }

  /** Recompute a task's terminal state from a finished worker turn. */
  async function settleWorkerTurn(workerSessionId, reason, finalText) {
    let settled = false
    for (const task of tasks.entries()) {
      const [, record] = task
      if (record.workerSessionId !== workerSessionId) continue
      if (isTerminalStatus(record.status)) continue
      settled = true
      const end = describeTurnEnd(reason)
      const status = end.kind === 'completed' ? 'done'
        : end.kind === 'error' ? 'failed'
        : end.kind === 'aborted' ? 'cancelled'
        : end.kind === 'max-tokens' ? 'waiting_input'
        : end.kind === 'blocked' ? 'waiting_input'
        : 'failed'
      const summary = truncate(finalText ?? '', SUMMARY_LIMIT)
      const error = status === 'failed' ? `${end.kind}${end.detail ? `: ${end.detail}` : ''}` : undefined
      const updated = await updateTask(record.taskId, (current) => ({
        ...current,
        status,
        ...(summary ? { result: { summary, workerSessionId: current.workerSessionId } } : {}),
        ...(error ? { error } : {}),
      }))
      if (isTerminalStatus(updated.status)) {
        cancelTaskApprovals(record.taskId)
        // A finished Worker leaves the sidebar: its session is archived, but
        // the task record and result stay active for the Router and history.
        // The turn has already ended (turn/end settlement), so any remaining
        // work of this terminal task is stopped rather than awaited.
        await archiveWorkerSession(ctx, updated.workerSessionId, logger, { stopActivity: true })
      }
      if (updated.status !== record.status) scheduleNotice(record.routerId, record.taskId)
    }
    return settled
  }

  async function cancelTask(routing, reference) {
    const task = resolveTask(routing, reference)
    if (isTerminalStatus(task.status)) return task
    if (task.workerSessionId) {
      const agent = ctx.agents.get(task.workerSessionId)
      if (agent !== undefined) agent.cancel({ kind: 'user' })
    }
    const updated = await updateTask(task.taskId, (current) => ({ ...current, status: 'cancelled' }))
    cancelTaskApprovals(task.taskId)
    await archiveWorkerSession(ctx, updated.workerSessionId, logger, { stopActivity: true })
    scheduleNotice(routing.routerId, task.taskId)
    return updated
  }

  async function sendToWorker(routing, reference, message, requestedMode) {
    const task = resolveTask(routing, reference, { includeArchived: true })
    if (task.status === 'archived') {
      throw new CoordinatorError('Task is archived. Restore it with super_restore before sending.', 'TASK_ARCHIVED')
    }
    if (isTerminalStatus(task.status)) {
      throw new CoordinatorError(
        `Task is already ${task.status}. Use super_restore with the same task reference to resume the Worker and continue.`,
        'TASK_FINISHED',
      )
    }
    if (!task.workerSessionId) {
      throw new CoordinatorError('Task has no live worker yet.', 'WORKER_UNAVAILABLE')
    }
    const agent = ctx.agents.get(task.workerSessionId)
    if (agent === undefined) {
      throw new CoordinatorError('Worker session is not loaded.', 'WORKER_UNAVAILABLE')
    }
    let mode
    try {
      mode = normalizeSendMode(requestedMode)
    } catch (error) {
      throw new CoordinatorError(error instanceof Error ? error.message : String(error), 'INVALID_ARGUMENT')
    }
    // The Router may have switched models while this Worker was idle or
    // rate-limited; sync before delivering so the retry uses the new model.
    // A mid-turn Worker keeps its model unless the Router opted into live sync
    // (inheritWorkerModel refuses to switch an agent whose status is running).
    try {
      inheritWorkerModel(agent, ctx.agents?.get?.(routing.sessionId), undefined, {
        allowRunning: routing.syncWorkerModelWhileRunning === true,
      })
    } catch (error) {
      logger?.warn?.(`super-agent: could not sync model for worker ${task.workerSessionId}: ${String(error)}`)
    }
    if (task.status === 'waiting_input') {
      await updateTask(task.taskId, (current) => ({ ...current, status: 'running' }))
    }
    deliverToWorker(agent, createNoticeMessage(message), mode)
    return tasks.get(task.taskId) ?? task
  }

  /**
   * Archive a task without deleting it. A live Worker is stopped first, but
   * its session and the task record are preserved so `restoreTask` can bring
   * the same Worker back as an active task.
   */
  async function archiveTask(routing, reference) {
    const task = resolveTask(routing, reference)
    if (task.status === 'archived') return task
    const archived = await updateTask(task.taskId, (current) => ({
      ...current,
      status: 'archived',
      archivedFrom: current.status,
    }))
    cancelTaskApprovals(task.taskId)
    // Stop the live turn only after the durable archive record is in place, so
    // the resulting turn/end cannot settle the task into another status.
    if (task.workerSessionId) {
      const agent = ctx.agents.get(task.workerSessionId)
      if (agent !== undefined && agent.status === 'running') {
        agent.cancel({ kind: 'user' })
      }
      await archiveWorkerSession(ctx, task.workerSessionId, logger, { stopActivity: true })
    }
    return archived
  }

  /**
   * Restore an archived task back to an active Worker. A task with an
   * existing Worker session resumes that same session (keeping its history);
   * one archived before any Worker started gets a fresh Worker from its brief.
   * @param {object} routing owning Router record
   * @param {string} taskId
   * @param {{ routerAgent?: any, message?: string }} options
   */
  async function restoreTask(routing, reference, options = {}) {
    let task = resolveTask(routing, reference, { includeArchived: true })
    if (task.status !== 'archived') {
      if (!isTerminalStatus(task.status)) {
        throw new CoordinatorError(`Task is ${task.status}, not archived or finished.`, 'TASK_NOT_RESTORABLE')
      }
      // A finished task can be brought back the same way: archive it first
      // (record-preserving) and then resume its Worker session.
      task = await archiveTask(routing, task.taskId)
    }
    const note = typeof options.message === 'string' && options.message.trim() !== ''
      ? options.message
      : `Task ${task.taskId} was restored from archive. Continue the task from where it stopped and report the updated result.`
    if (!task.workerSessionId) {
      const requeued = await updateTask(task.taskId, (current) => ({ ...current, status: 'queued', archivedFrom: undefined }))
      return startWorker(requeued, options.routerAgent)
    }
    if (typeof resumeWorker !== 'function') {
      throw new CoordinatorError('Restoring a Worker is unavailable on this host.', 'RESTORE_UNAVAILABLE')
    }
    // The Worker session was archived automatically when its task settled;
    // restoring the task must make that session eligible to run again.
    await unarchiveWorkerSession(ctx, task.workerSessionId, logger)
    let handle = workerAgents.get(task.workerSessionId)
    let agent = handle?.agent ?? ctx.agents.get(task.workerSessionId)
    if (agent === undefined) {
      try {
        handle = await resumeWorker(task)
        agent = handle.agent
        workerAgents.set(task.workerSessionId, handle)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        await updateTask(task.taskId, (current) => ({
          ...current,
          status: 'archived',
          error: `restore failed: ${message}`,
        }))
        throw new CoordinatorError(`Could not resume the Worker session: ${message}`, 'RESTORE_FAILED')
      }
    }
    labelWorkerSession(ctx, agent.session, task, logger)
    try {
      inheritWorkerPermissions(ctx, agent, options.routerAgent ?? ctx.agents?.get?.(routing.sessionId))
    } catch (error) {
      logger?.warn?.(`super-agent: could not inherit permissions for worker ${task.workerSessionId}: ${String(error)}`)
    }
    try {
      inheritWorkerModel(agent, options.routerAgent ?? ctx.agents?.get?.(routing.sessionId), undefined, {
        allowRunning: routing.syncWorkerModelWhileRunning === true,
      })
    } catch (error) {
      logger?.warn?.(`super-agent: could not inherit model for worker ${task.workerSessionId}: ${String(error)}`)
    }
    await updateTask(task.taskId, (current) => ({
      ...current,
      status: 'running',
      archivedFrom: undefined,
      error: undefined,
      // A restored task must be able to notify its Router again on the next
      // completion, even though it was notified before it was archived.
      notifiedAt: undefined,
    }))
    try {
      agent.followup(createNoticeMessage(note))
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      await updateTask(task.taskId, (current) => ({
        ...current,
        status: 'archived',
        error: `restore failed: ${message}`,
      }))
      throw new CoordinatorError(`Could not deliver the restore message: ${message}`, 'RESTORE_FAILED')
    }
    return tasks.get(task.taskId)
  }

  function listTasks(routing, options = {}) {
    const includeAll = options.includeAll === true
    const query = typeof options.query === 'string' ? options.query.trim().toLowerCase() : ''
    const rows = []
    for (const [, task] of tasks.entries()) {
      if (task.routerId !== routing.routerId) continue
      if (task.status === 'archived') {
        if (options.includeArchived !== true) continue
      } else if (!includeAll && isTerminalStatus(task.status) && options.includeFinished !== true) {
        continue
      }
      if (typeof options.status === 'string' && options.status !== '' && task.status !== options.status) continue
      if (query !== '' && !task.title.toLowerCase().includes(query) && !task.taskId.toLowerCase().includes(query)) continue
      rows.push(task)
    }
    rows.sort((a, b) => b.createdAt - a.createdAt)
    const limit = Number.isInteger(options.limit) && options.limit > 0 ? options.limit : 20
    return rows.slice(0, limit)
  }

  /** Queue notices for terminal tasks that have not reached their Router yet. */
  function schedulePendingNotices(routerId) {
    for (const [, task] of tasks.entries()) {
      if (task.routerId !== routerId) continue
      if (task.notify === false || task.notifiedAt !== undefined) continue
      if (!isTerminalStatus(task.status) || task.status === 'archived') continue
      scheduleNotice(routerId, task.taskId)
    }
  }

  /**
   * On plugin activation, recover active tasks:
   *  - a Worker that is still live (it outlives a plugin reload because it is
   *    owned by the Host root) keeps the task running; if its turn already
   *    ended while this plugin was unloaded, settle that missed turn now;
   *  - only a Worker session that is genuinely absent is marked failed, and
   *    the message names both causes instead of claiming a Host restart.
   */
  async function reconcileOnStartup() {
    const live = new Set(ctx.agents.list().map(agent => agent.id))
    const affected = new Set()
    for (const [, task] of tasks.entries()) {
      if (task.status === 'queued' || task.status === 'running' || task.status === 'waiting_input') {
        const workerAgent = task.workerSessionId === undefined ? undefined : ctx.agents.get(task.workerSessionId)
        if (workerAgent === undefined) {
          await updateTask(task.taskId, (current) => ({
            ...current,
            status: 'failed',
            error: 'Worker session is not live (Host restarted or plugin reloaded before the task settled).',
          }))
          affected.add(task.routerId)
          continue
        }
        // A running task whose live Worker is already idle ended its turn
        // while no settlement listener was attached (plugin reload window).
        if (task.status === 'running' && workerAgent.status === 'idle'
          && typeof workerAgent.session?.snapshotEvents === 'function') {
          const events = workerAgent.session.snapshotEvents()
          const reason = lastTurnEndReason(events)
          // Do not settle from a stale turn end that predates this task's last
          // (re)start; only a turn that ended after the task became running
          // can be the settlement missed during the reload window.
          let lastEnd
          for (let i = events.length - 1; i >= 0; i -= 1) {
            if (events[i]?.type === 'turn/end') { lastEnd = events[i]; break }
          }
          const stale = typeof lastEnd?.time === 'number' && typeof task.updatedAt === 'number'
            && lastEnd.time < task.updatedAt
          if (reason !== undefined && !stale) {
            const settled = await settleWorkerTurn(task.workerSessionId, reason, lastAssistantText(events))
            if (settled === true) continue
          }
        }
      }
    }
    for (const routerId of affected) schedulePendingNotices(routerId)
    // Older Worker sessions may lack a title or still be visible after their
    // task finished before automatic archiving existed. Repair both on load.
    for (const [, task] of tasks.entries()) {
      if (task.workerSessionId === undefined) continue
      const live = ctx.agents.get(task.workerSessionId)
      if (live !== undefined) labelWorkerSession(ctx, live.session, task, logger)
      if (isTerminalStatus(task.status)) {
        await archiveWorkerSession(ctx, task.workerSessionId, logger, { stopActivity: true })
      }
    }
    // Models may have changed while the plugin was unloaded. Only Routers that
    // opted into live sync mirror the current selection on activation; the
    // default behavior waits until a Worker is newly dispatched or retried.
    for (const [routerId] of routers.entries()) syncWorkerModels(routerId)
  }

  async function dispose() {
    for (const [approvalId] of [...approvals.entries()]) resolveWorkerApproval(approvalId, 'cancelled')
    for (const pending of notifications.values()) {
      if (pending.timer !== undefined) clearTimeout(pending.timer)
    }
    notifications.clear()
    // Workers (and Router agents resumed for offline notice delivery) belong
    // to the Host root, not to this plugin instance. Dropping only our
    // bookkeeping keeps their turns running across a plugin reload; the next
    // plugin instance rediscovers them through the shared agent registry.
    workerAgents.clear()
  }

  return {
    routerBySession,
    requireRouter,
    getSettings,
    updateSettings,
    requireTask,
    resolveTask,
    registerRouterRecord,
    updateRouter,
    removeRouter,
    createTask,
    startWorker,
    settleWorkerTurn,
    cancelTask,
    sendToWorker,
    listTasks,
    schedulePendingNotices,
    schedulePendingApprovalNotices,
    routeWorkerApproval,
    decideWorkerApproval,
    completeWorkerApproval,
    listPendingApprovals,
    pendingApprovalForTask,
    resolvePendingApproval,
    markApprovalPresented,
    cancelTaskApprovals,
    reconcileOnStartup,
    dispose,
    archiveTask,
    restoreTask,
    syncWorkerPermissions,
    syncAllWorkerPermissions,
    syncWorkerModels,
    tables: { routers, tasks, bindings },
    constants: { ROUTER_PRESET, WORKER_PRESET, NOTICE_KIND: 'plugin:super-agent', SUMMARY_LIMIT, MAX_RESULT_TEXT },
  }
}

export { ROUTER_PRESET, WORKER_PRESET }
