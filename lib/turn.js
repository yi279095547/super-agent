/**
 * Turn-boundary policy for `super_send`.
 *
 * DSH distinguishes two delivery boundaries for model input:
 *  - `steer` — the running driver consumes the message at its next step
 *    boundary (immediately after the current tool batch / model step);
 *  - `followup` — queued as its own next turn, after the current turn ends.
 *
 * `super_send` defaults to `next-step` (steer) so instructions reach a running
 * Worker as soon as possible; callers may request `next-turn` when the
 * instruction must wait until the current turn (including its final answer)
 * completes.
 * @module dsh-super-agent/turn
 */

/** Delivery boundaries accepted by `super_send`. */
export const SEND_MODES = ['next-step', 'next-turn']

/**
 * Normalize a requested delivery mode. Omitted means `next-step`.
 * @param {string | undefined} mode
 * @returns {'next-step' | 'next-turn'}
 */
export function normalizeSendMode(mode) {
  if (mode === undefined || mode === '' || mode === 'next-step') return 'next-step'
  if (mode === 'next-turn') return 'next-turn'
  throw new Error('mode must be "next-step" or "next-turn"')
}

/**
 * Deliver a message to a Worker at the boundary selected by mode.
 * @param {{ steer(message: any): void, followup(message: any): void }} agent
 * @param {unknown} message
 * @param {'next-step' | 'next-turn'} mode
 */
export function deliverToWorker(agent, message, mode) {
  if (mode === 'next-turn') agent.followup(message)
  else agent.steer(message)
}
