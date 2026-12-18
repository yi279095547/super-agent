/**
 * Worker permission inheritance.
 *
 * A Worker is not a DSH subagent, so it does not inherit its Router's
 * permission knobs automatically. When a Worker starts or resumes, the plugin
 * copies the Router's effective sandbox mode and approval policy onto the
 * Worker's session:
 *
 *  - Router in full access (`danger-full-access`): the Worker gets the same
 *    strict permissions, so it runs without asking.
 *  - Any narrower Router: the Worker gets the same sandbox mode but keeps
 *    asking (`approval/policy: ask`), so its escalations still reach the user
 *    through the existing Router permission bridge.
 *
 * The copied values are ordinary durable session events, so later turns and
 * resumed Workers keep them. Switching the Router's permission later mirrors
 * the new values onto its live Workers as well.
 * @module dsh-super-agent/permissions
 */

const SANDBOX_MODES = new Set(['read-only', 'workspace-write', 'danger-full-access'])
const APPROVAL_POLICIES = new Set(['ask', 'never'])

/** Normalize a sandbox mode; undefined for unknown values. */
export function normalizedSandboxMode(mode) {
  return SANDBOX_MODES.has(mode) ? mode : undefined
}

/**
 * Permission knobs a Worker inherits from its Router: full access stays full
 * access with prompts disabled; every narrower mode keeps the same sandbox
 * boundary but leaves approval requests enabled. Unknown modes yield
 * undefined rather than granting anything.
 * @param {string|undefined} sandboxMode Router effective sandbox mode
 * @returns {{sandboxMode: string, approvalPolicy: 'ask'|'never'}|undefined}
 */
export function workerPermissionPolicy(sandboxMode) {
  const mode = normalizedSandboxMode(sandboxMode)
  if (mode === undefined) return undefined
  return {
    sandboxMode: mode,
    approvalPolicy: mode === 'danger-full-access' ? 'never' : 'ask',
  }
}

/** Effective sandbox mode of one live session, or undefined when unavailable. */
export function effectiveSandboxMode(ctx, session) {
  const policy = ctx?.get?.('sandboxPolicy') ?? ctx?.sandboxPolicy
  if (policy === undefined || session === undefined) return undefined
  try {
    return normalizedSandboxMode(policy.resolve({ session })?.mode)
  } catch {
    return undefined
  }
}

/** Effective approval policy of one live session, or undefined without the service. */
export function effectiveApprovalPolicy(ctx, session) {
  const approval = ctx?.get?.('approval') ?? ctx?.approval
  if (approval === undefined || session === undefined) return undefined
  try {
    const policy = approval.overrideOf?.(session) ?? approval.config?.policy ?? 'ask'
    return APPROVAL_POLICIES.has(policy) ? policy : undefined
  } catch {
    return undefined
  }
}

/**
 * Make a Worker's durable session policy follow its Router's permission.
 * No-op when either side lacks the permission services (for example in a
 * reduced host composition). Returns true when the Worker session changed.
 * @param {object} ctx Cordis context exposing permission services
 * @param {object} workerAgent live Worker agent
 * @param {object} routerAgent live Router agent
 * @returns {boolean} whether the Worker session changed
 */
export function inheritWorkerPermissions(ctx, workerAgent, routerAgent) {
  const worker = workerAgent?.session
  const router = routerAgent?.session
  if (worker === undefined || router === undefined) return false
  const target = workerPermissionPolicy(effectiveSandboxMode(ctx, router))
  if (target === undefined) return false

  const currentMode = effectiveSandboxMode(ctx, worker)
  const currentApproval = effectiveApprovalPolicy(ctx, worker)
  let changed = false
  if (currentMode !== target.sandboxMode) {
    worker.append('sandbox/mode', { mode: target.sandboxMode, source: 'delegation' })
    changed = true
  }
  if (currentApproval !== target.approvalPolicy) {
    worker.append('approval/policy', { policy: target.approvalPolicy, source: 'delegation' })
    changed = true
  }
  return changed
}
