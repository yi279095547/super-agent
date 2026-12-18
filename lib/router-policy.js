/**
 * Enforce the Router/Worker division at the tool boundary.
 *
 * A Router coordinates Workers; it must never execute the user's work itself.
 * The plugin therefore does two things for every Router session:
 *
 * 1. hides every non-coordination tool from that Agent's tool view with a
 *    scoped `tools.restrict({ allow })`, so a new step's schema never advertises
 *    execution tools to the Router model;
 * 2. registers a global `tools.guard()` that denies any direct execution on a
 *    Router session anyway. Guards are monotonic and order-independent, so a
 *    call that was admitted before a late binding (or through PTC/nested
 *    dispatch) still cannot touch the workspace.
 *
 * Both checks read the Router binding live from the coordinator, so sessions
 * bound after `agent/created` (for example via `/router new` on an already live
 * session) are protected too.
 *
 * A Router whose record sets `allowDirectExecution: true` opts out of both
 * checks: the restriction is lifted on the next apply() and the guard admits
 * every tool, so the Router behaves like an ordinary session. The default
 * (missing/false) keeps the strict coordinator-only policy.
 * @module dsh-super-agent/router-policy
 */

/** Tools a Router may still call: coordination, clarification and progress only. */
export const ROUTER_ALLOWED_TOOLS = Object.freeze([
  'super_dispatch',
  'super_status',
  'super_list',
  'super_send',
  'super_cancel',
  'super_archive',
  'super_restore',
  'super_permission',
  'router_info',
  'router_update',
  'ask_user_question',
  'todo_write',
])

const ALLOWED = new Set(ROUTER_ALLOWED_TOOLS)

const DENIAL_REASON = 'Router 会话不能直接执行工具调用。请使用 super_dispatch 创建 Worker 任务完成这项工作。'

function denialReason(toolName) {
  return `${DENIAL_REASON}（被拒绝的工具：${toolName}）`
}

/**
 * Create the Router tool policy bound to one coordinator.
 * @param {object} deps
 * @param {object} deps.ctx Cordis context (tools, logger may be absent in tests).
 * @param {object} deps.coordinator
 * @param {object} [deps.logger]
 */
export function createRouterToolPolicy({ ctx, coordinator, logger }) {
  /** sessionId -> disposer that lifts the tool-view restriction */
  const restrictions = new Map()
  /** sessionId -> agent currently holding a restriction */
  const agents = new Map()

  function routerOf(sessionId) {
    return coordinator.routerBySession(sessionId)
  }

  /** Names currently visible to the agent, or undefined when unreadable. */
  function visibleNames(agent) {
    try {
      const definitions = ctx.tools?.definitions
      if (typeof definitions !== 'function') return undefined
      return definitions(agent).map(tool => tool?.name).filter(name => typeof name === 'string')
    } catch {
      return undefined
    }
  }

  /**
   * Apply the allow-list restriction to a live Router Agent. Idempotent.
   * @param {object} agent
   * @returns {boolean} whether a restriction is now held for this agent
   */
  function apply(agent) {
    const sessionId = agent?.session?.id
    if (typeof sessionId !== 'string' || sessionId === '') return false
    const router = routerOf(sessionId)
    if (router === undefined) {
      // The session may have been unbound: drop a stale restriction if any.
      forget(agent)
      return false
    }
    if (router.allowDirectExecution === true) {
      // Direct execution was enabled: lift any restriction applied earlier so
      // the next step's schema exposes the ordinary tool set again.
      forget(agent)
      return false
    }
    if (restrictions.has(sessionId)) return true
    const restrict = agent.ctx?.tools?.restrict
    if (typeof restrict !== 'function') {
      logger?.warn?.(`super-agent: Router session ${sessionId} has no scoped tools.restrict; relying on the tool guard`)
      return false
    }
    const visible = visibleNames(agent)
    const allowed = (visible ?? ROUTER_ALLOWED_TOOLS).filter(name => ALLOWED.has(name))
    try {
      const lift = restrict.call(agent.ctx.tools, { allow: allowed })
      if (typeof lift !== 'function') return false
      restrictions.set(sessionId, lift)
      agents.set(sessionId, agent)
      return true
    } catch (error) {
      logger?.warn?.(`super-agent: could not restrict Router session ${sessionId} tools: ${String(error)}`)
      return false
    }
  }

  /** Lift the restriction for one session when it stops being a Router or is disposed. */
  function forget(agentOrSessionId) {
    const sessionId = typeof agentOrSessionId === 'string'
      ? agentOrSessionId
      : agentOrSessionId?.session?.id
    if (typeof sessionId !== 'string' || sessionId === '') return
    const lift = restrictions.get(sessionId)
    restrictions.delete(sessionId)
    agents.delete(sessionId)
    if (lift === undefined) return
    try {
      lift()
    } catch (error) {
      logger?.warn?.(`super-agent: could not lift Router tool restriction for ${sessionId}: ${String(error)}`)
    }
  }

  /** Lift every restriction owned by this plugin instance (plugin unload). */
  function dispose() {
    for (const sessionId of [...restrictions.keys()]) forget(sessionId)
  }

  /** Global monotonic guard: Router sessions may only call the coordination allow-list unless direct execution is enabled. */
  function guard(execution) {
    const agent = execution?.agent
    const sessionId = agent?.session?.id
    if (typeof sessionId !== 'string' || sessionId === '') return undefined
    const router = routerOf(sessionId)
    if (router === undefined) return undefined
    if (router.allowDirectExecution === true) return undefined
    if (ALLOWED.has(execution.name)) return undefined
    return denialReason(execution.name)
  }

  return { apply, forget, dispose, guard }
}
