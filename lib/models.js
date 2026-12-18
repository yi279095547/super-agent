/**
 * Worker model inheritance.
 *
 * A Worker is an independent DSH session, not a subagent, so its model does
 * not follow its Router automatically. When a Worker runs its first step, DSH
 * records the request model in the session projection; from then on changing
 * the Worker's AgentOptions no longer changes the model. That used to leave a
 * Worker pinned to the model that existed when the Router first created it:
 * if that model was rate-limited and the Router switched models and retried,
 * the Worker kept failing on the old model.
 *
 * This module copies the Router's current model selection onto the Worker as a
 * durable `model/selection` event (`agent.model.select`). By default a Worker
 * picks up the Router's current model when it is newly dispatched or retried
 * (when it is not in the middle of a turn); a running Worker keeps its model.
 * Setting `syncWorkerModelWhileRunning` on the Router opts into mirroring every
 * Router model switch onto all live Workers, including running ones.
 * @module dsh-super-agent/models
 */

/** Normalize a model selection to its complete, lossless shape. */
export function normalizedModelSelection(value) {
  if (value === null || typeof value !== 'object') return undefined
  const { provider, model, reasoningEffort } = value
  if (typeof provider !== 'string' || provider === '') return undefined
  if (typeof model !== 'string' || model === '') return undefined
  if (reasoningEffort === undefined || reasoningEffort === null || reasoningEffort === '') {
    return { provider, model }
  }
  if (typeof reasoningEffort !== 'string') return undefined
  return { provider, model, reasoningEffort }
}

/** Compare complete selections, including an explicit effort. */
export function sameModelSelection(left, right) {
  if (left === undefined || right === undefined) return left === right
  return left.provider === right.provider
    && left.model === right.model
    && (left.reasoningEffort ?? undefined) === (right.reasoningEffort ?? undefined)
}

/**
 * Current model selection of a live Agent: its durable recorded selection
 * (pending or last used) when available, otherwise its AgentOptions fallback.
 */
export function agentModelSelection(agent) {
  if (agent === undefined || agent === null) return undefined
  try {
    const current = normalizedModelSelection(agent.model?.current?.())
    if (current !== undefined) return current
  } catch {
    // A partial fake/agent without a readable projection falls back to options.
  }
  return normalizedModelSelection(agent.options)
}

/**
 * Make a Worker's next step use the given selection, or the Router's current
 * selection when no explicit target is supplied. Returns true when the Worker
 * was changed.
 * @param {object} workerAgent live Worker agent
 * @param {object} routerAgent live Router agent (optional with an explicit selection)
 * @param {object} [selection] explicit selection (for example from a Router `model/selection` event)
 * @param {{ allowRunning?: boolean }} [options] whether a Worker mid-turn may switch
 * @returns {boolean} whether the Worker's model changed
 */
export function inheritWorkerModel(workerAgent, routerAgent, selection, options = {}) {
  if (options.allowRunning !== true && workerAgent?.status === 'running') return false
  const target = normalizedModelSelection(selection) ?? agentModelSelection(routerAgent)
  if (target === undefined) return false
  const model = workerAgent?.model
  if (model === undefined || typeof model.select !== 'function') return false
  const current = agentModelSelection(workerAgent)
  if (sameModelSelection(current, target)) return false
  model.select(target)
  return true
}
