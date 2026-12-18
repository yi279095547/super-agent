/**
 * Make a newly bound Router session visible in the ordinary Session list.
 *
 * The Workspace sidebar hides blank Sessions, so a fresh Router session would
 * be invisible until its first user turn. This helper wakes a blank Router
 * session with one empty follow-up, then intercepts that pre-step and admits
 * no messages: the Runtime records a completed empty turn (clearing `blank`)
 * without calling the model or leaving a message in history. The Agent loop
 * owns the turn number, so the next real turn stays contiguous.
 * @module dsh-super-agent/activate
 */

import { createUserMessage } from '@deepseek-ai/dsh-llm'

const ACTIVATION_KIND = 'plugin:super-agent-activation'

/**
 * Create one activation tracker for a Host plugin.
 * @param {object} deps
 * @param {import('@deepseek-ai/cordis').Context} deps.ctx
 * @param {object} deps.logger
 */
export function createRouterActivator({ ctx, logger }) {
  /** sessionId -> id of the empty wake message waiting for its pre-step */
  const pending = new Map()

  function service(name) {
    return typeof ctx.get === 'function' ? ctx.get(name) : ctx[name]
  }

  function isBlank(agent) {
    const boundary = ctx.agents?.turnBoundaryOf?.(agent.session)
    if (boundary !== undefined) return boundary.openTurnStartSeq === null && boundary.lastTurn === 0
    return !(agent.session.snapshotEvents?.() ?? []).some(event => event.type === 'turn/start')
  }

  async function liveAgent(sessionId, supplied) {
    const live = supplied ?? service('agents')?.get?.(sessionId)
    if (live !== undefined) return live
    const controller = service('sessionController')
    if (typeof controller?.resolveAgent !== 'function') return undefined
    try {
      const resolved = await controller.resolveAgent(sessionId)
      if (resolved !== undefined && resolved !== null && !Array.isArray(resolved) && 'agent' in resolved) {
        return resolved.agent
      }
    } catch (error) {
      logger?.warn?.(`super-agent: could not resume Router session ${sessionId} for activation: ${String(error)}`)
    }
    return undefined
  }

  /**
   * Ensure a blank Router session owns at least one turn so it leaves the
   * sidebar's hidden-blank set. Already non-blank sessions are left alone.
   * @param {{ sessionId: string, agent?: any }} input
   * @returns {Promise<boolean>} whether an activation turn was requested
   */
  async function activate({ sessionId, agent }) {
    if (typeof sessionId !== 'string' || sessionId === '') return false
    if (pending.has(sessionId)) return true
    try {
      const live = await liveAgent(sessionId, agent)
      if (live === undefined || !isBlank(live)) return false
      const message = createUserMessage({
        content: [],
        source: { kind: ACTIVATION_KIND, form: 'notice', summary: 'Mark Router session as active' },
      })
      pending.set(sessionId, message.id)
      // If the wake is never claimed (for example the Agent is disposed before
      // its next step), allow a later activation attempt to try again.
      const expiry = setTimeout(() => {
        if (pending.get(sessionId) === message.id) pending.delete(sessionId)
      }, 5000)
      if (typeof expiry.unref === 'function') expiry.unref()
      try {
        live.followup(message)
      } catch (error) {
        pending.delete(sessionId)
        throw error
      }
      // The empty turn must exist before the creating request returns so the
      // Web list refresh cannot race the hidden-blank state. It makes no model
      // call, but never block a create request indefinitely on a racing turn.
      if (typeof live.whenIdle === 'function') {
        let guard
        await Promise.race([
          live.whenIdle().catch(() => undefined),
          new Promise(resolve => { guard = setTimeout(resolve, 1500); if (typeof guard.unref === 'function') guard.unref() }),
        ])
        clearTimeout(guard)
      }
      return true
    } catch (error) {
      logger?.warn?.(`super-agent: could not activate Router session ${sessionId}: ${String(error)}`)
      return false
    }
  }

  /**
   * Pre-step interceptor. Call it outermost (`prepend: true`): it awaits the
   * ordinary decision, then discards all messages for an activation turn only.
   * The loop records `turn/start` + `turn/end` completed with no step/model
   * call. A genuine user message racing the wake is preserved.
   */
  async function preStep({ agent, messages }, next) {
    const decision = await next()
    const markers = messages.filter(message => message.source?.kind === ACTIVATION_KIND)
    if (markers.length === 0) return decision
    pending.delete(agent.session.id)
    if (decision.kind === 'reject') return decision
    const genuine = decision.messages.some(message => message.source?.kind !== ACTIVATION_KIND
      && (message.source?.kind === 'user' || message.source?.kind === 'retry'))
    if (genuine) {
      // A real prompt raced the activation wake. Drop only the inert markers,
      // leave that prompt's ordinary context intact, and let it run.
      return { ...decision, messages: decision.messages.filter(message => message.source?.kind !== ACTIVATION_KIND) }
    }
    // The whole step-1 decision belongs to activation (claimed markers plus
    // runtime context). Empty it, so no context or model call is admitted.
    return { ...decision, messages: [] }
  }

  function forget(sessionId) {
    pending.delete(sessionId)
  }

  return { activate, preStep, forget, pending }
}
