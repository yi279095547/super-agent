/**
 * Shared vocabularies for dsh-super-agent: task/routing statuses and small
 * pure helpers used by both the Host coordinator and tests.
 * @module dsh-super-agent/types
 */

/** Stable task lifecycle states. Only forward transitions are allowed. */
export const TASK_STATUSES = [
  'queued',
  'running',
  'waiting_input',
  'done',
  'failed',
  'cancelled',
  'archived',
]

/** Statuses after which no further automatic work happens for a task. */
export const TERMINAL_STATUSES = new Set(['done', 'failed', 'cancelled', 'archived'])

/** Whether a task has reached a terminal state. */
export function isTerminalStatus(status) {
  return TERMINAL_STATUSES.has(status)
}

/**
 * Whether a transition from one status to another is permitted.
 * Forward-only: queued -> running -> (waiting_input|done|failed|cancelled),
 * running -> waiting_input -> running, and waiting_input -> (done|failed|cancelled).
 * @param {TaskStatus} from
 * @param {TaskStatus} to
 * @returns {boolean}
 */
export function canTransition(from, to) {
  if (from === to) return true
  switch (from) {
    case 'queued':
      return to === 'running' || to === 'failed' || to === 'cancelled' || to === 'archived'
    case 'running':
      return to === 'waiting_input' || to === 'done' || to === 'failed' || to === 'cancelled' || to === 'archived'
    case 'waiting_input':
      return to === 'running' || to === 'done' || to === 'failed' || to === 'cancelled' || to === 'archived'
    case 'done':
    case 'failed':
    case 'cancelled':
      return to === 'archived'
    case 'archived':
      return to === 'queued' || to === 'running'
    default:
      return false
  }
}

/**
 * Validate a router directory name (the router id used as a directory name).
 * Lowercase ASCII letters, digits and hyphens; must start with a letter or digit
 * and must not be a reserved filesystem name.
 * @param {string} id
 * @returns {string | null} error message when invalid, otherwise null.
 */
const RESERVED_ROUTER_IDS = new Set(['con', 'prn', 'aux', 'nul', 'tmp', '.superagent'])

export function validateRouterId(id) {
  if (typeof id !== 'string' || id.length === 0) return 'routerId is required'
  if (id.length > 64) return 'routerId must be at most 64 characters'
  if (!/^[a-z0-9][a-z0-9-]*$/.test(id)) {
    return 'routerId must use lowercase letters, digits and hyphens, and start with a letter or digit'
  }
  if (RESERVED_ROUTER_IDS.has(id)) return `routerId "${id}" is reserved`
  return null
}

/**
 * Extract plain text from an assistant message's content blocks.
 * @param {unknown} content
 * @returns {string}
 */
export function assistantText(content) {
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
  }
  return parts.join('\n').trim()
}

/**
 * Truncate a summary to a bounded length, marking omission.
 * @param {string} text
 * @param {number} max
 * @returns {string}
 */
export function truncate(text, max) {
  if (typeof text !== 'string') return ''
  return text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1))}…`
}

/**
 * Extract the last non-empty assistant text from a session event list.
 * Only `assistant/message` events carry final model text.
 * @param {readonly any[]} events
 * @returns {string}
 */
export function lastAssistantText(events) {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i]
    if (!event || event.type !== 'assistant/message') continue
    const text = assistantText(event.data?.message?.content)
    if (text.length > 0) return text
  }
  return ''
}

/**
 * Summarize a TurnEndReason for display; returns { kind, detail? }.
 * @param {unknown} reason
 * @returns {{ kind: string, detail?: string }}
 */
export function describeTurnEnd(reason) {
  const kind = typeof reason === 'string' ? reason : reason?.kind
  if (typeof kind !== 'string' || kind.length === 0) return { kind: 'unknown' }
  if (kind === 'error') {
    const message = reason?.error?.message ?? reason?.error?.code
    return message ? { kind, detail: String(message) } : { kind }
  }
  if (kind === 'aborted') {
    const cause = reason?.reason
    const causeKind = typeof cause === 'string' ? cause : cause?.kind
    return causeKind ? { kind, detail: String(causeKind) } : { kind }
  }
  return { kind }
}

/**
 * Last `turn/end` reason in a session event list, or undefined when the
 * session has not ended any turn. Used to recover a settlement that happened
 * while the plugin was being reloaded.
 * @param {readonly any[]} events
 * @returns {unknown}
 */
export function lastTurnEndReason(events) {
  if (!Array.isArray(events)) return undefined
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i]
    if (event?.type === 'turn/end') return event.data?.reason
  }
  return undefined
}
