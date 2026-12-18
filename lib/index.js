/**
 * dsh-super-agent Host entry.
 *
 * Registers the `super_*` coordinator tools and the `/router` user command,
 * opens the persistent storage domain, binds each new Router session to its
 * per-id directory, creates Worker agents with that directory as their
 * session cwd, and reports Worker turn outcomes back to the owning Router.
 *
 * The bundle also declares the `super-agent-router` and `super-agent-worker`
 * agent presets. This plugin itself never installs a model loop; it works with
 * the ordinary DSH agents and sessions.
 * @module dsh-super-agent
 */

import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import z from '@deepseek-ai/schemastery'
import { brandString } from '@deepseek-ai/dsh-brand'
import { installModelSelection } from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain'
import { domainSpec } from './store.js'
import { createCoordinator, CoordinatorError } from './coordinator.js'
import {
  createRouterFromSession,
  labelRouterSession,
  listRouters,
  normalizeRouterPatch,
  readSessionInfo,
} from './management.js'
import { registerRoutes } from './routes.js'
import { createRouterActivator } from './activate.js'
import { registerRouterTools, registerTools } from './tools.js'
import { createRouterToolPolicy } from './router-policy.js'
import { lastAssistantText } from './types.js'

const DOMAIN = domainSpec(defineDomain, domainTable)

export const name = 'super-agent'
export const inject = ['tools', 'agents', 'storageDomain', 'commands', 'systemPrompt', 'workspaceRegistry']

export const Config = z.object({
  /** Fallback notify debounce in milliseconds when a Router has none. */
  notifyDebounceMs: z.number().min(0).default(1500),
})


const ROUTER_GUIDANCE = `You coordinate Worker tasks for this Router. The user talks to you in ordinary language; you do not need them to use slash commands or internal task ids. Translate their intent into the super_* tools yourself:
- Every request that needs work done (coding, research, writing, CR, file changes, shell commands, browsing, data lookup) MUST become a Worker task via super_dispatch with a clear title and a complete brief. Never do the work yourself: your execution tools (bash, file read/write, search, web, subagents) are disabled on Router sessions and calls to them are rejected.
- "看看进度/有哪些任务/谁在跑" -> super_list (use query or status to narrow down).
- "告诉那个 worker… / 补充要求…" -> super_send with the task reference and the instruction.
- "停掉/取消…" -> super_cancel.
- "归档…" -> super_archive; "恢复/继续…" -> super_restore.
- When a Worker needs a permission that its sandbox does not allow, you receive a super-agent permission notice (and the task view shows pendingApproval). Call super_permission with that taskId or approvalId to put the exact request in front of the user and wait for their decision. Never approve or reject on the user's behalf, and never retry the operation to bypass the sandbox.
After super_dispatch, reply to the user briefly and END your turn; do NOT poll, sleep, or call any blocking wait tool for the Worker. The plugin will wake this Router with a completion notice when the Worker settles, and you should summarize the result then.
Task tools accept a task reference: exact task id, unique id prefix, unique title fragment, or "latest"/"running". Use the title the user mentioned as the reference when it is specific enough. If several tasks match and the choice matters, ask the user briefly which one they mean, listing the matching titles; if only one active task matches, act on it. Never invent a task id or a Worker result. After an action, report the outcome in plain language, naming the task by title. When a Worker finishes, its notice includes the task id, title and summary; summarize the result faithfully for the user.`

/**
 * Guidance for a Router that is explicitly allowed to execute tools itself.
 * The strict text above stays the default contract; this only replaces the
 * "never do the work yourself" bullet when the user opted in.
 */
const ROUTER_GUIDANCE_DIRECT = `You coordinate Worker tasks for this Router, and this Router is allowed to execute tools directly when that is the better choice. The user talks to you in ordinary language; you do not need them to use slash commands or internal task ids. Translate their intent into the super_* tools yourself when the work should run as a Worker task, and otherwise use your normal execution tools (bash, file read/write, search, web, subagents) directly for small or immediate steps. Prefer a Worker for long-running, parallel or delegated work; you may do quick checks and direct edits yourself.
- super_dispatch creates a Worker task with a clear title and a complete brief.
- "看看进度/有哪些任务/谁在跑" -> super_list (use query or status to narrow down).
- "告诉那个 worker… / 补充要求…" -> super_send with the task reference and the instruction.
- "停掉/取消…" -> super_cancel.
- "归档…" -> super_archive; "恢复/继续…" -> super_restore.
- When a Worker needs a permission that its sandbox does not allow, you receive a super-agent permission notice (and the task view shows pendingApproval). Call super_permission with that taskId or approvalId to put the exact request in front of the user and wait for their decision. Never approve or reject on the user's behalf, and never retry the operation to bypass the sandbox.
After super_dispatch, reply to the user briefly and END your turn; do NOT poll, sleep, or call any blocking wait tool for the Worker. The plugin will wake this Router with a completion notice when the Worker settles, and you should summarize the result then.
Task tools accept a task reference: exact task id, unique id prefix, unique title fragment, or "latest"/"running". Use the title the user mentioned as the reference when it is specific enough. If several tasks match and the choice matters, ask the user briefly which one they mean, listing the matching titles; if only one active task matches, act on it. Never invent a task id or a Worker result. After an action, report the outcome in plain language, naming the task by title. When a Worker finishes, its notice includes the task id, title and summary; summarize the result faithfully for the user.`

export async function apply(ctx, config) {
  const logger = ctx.logger?.(name) ?? console
  const defaultNotifyDebounceMs = config.notifyDebounceMs
  const activator = createRouterActivator({ ctx, logger })
  // Activation turns must stay message-empty: this pre-step runs outermost and
  // only removes the plugin's own wake marker (or the whole empty turn).
  if (typeof ctx.on === 'function') {
    ctx.on('agent/pre-step', (payload, next) => activator.preStep(payload, next), { prepend: true })
  }

  let domain
  try {
    domain = await ctx.storageDomain.open(DOMAIN)
  } catch (error) {
    logger.error?.(`super-agent: failed to open storage domain: ${String(error)}`)
    throw error
  }
  ctx.effect(() => () => domain.close(), 'super-agent.storage-domain')

  // Long-lived Worker (and offline-delivery Router) agents must belong to the
  // Host root, not to this plugin fiber: reloading the plugin disposes the
  // plugin fiber, which would otherwise tear down every running Worker and
  // make active tasks look like they were lost by a Host restart. The root
  // context also keeps them alive across plugin disable/enable cycles.
  const agentHost = ctx.root ?? ctx
  const coordinator = createCoordinator({
    ctx,
    domain,
    logger,
    defaultNotifyDebounceMs,
    createWorker: async ({ task, agentOptions }) => {
      const sessionId = brandString(`worker-${task.taskId}-${randomUUID()}`)
      const presetId = task.agentPreset ?? 'super-agent-worker'
      const presets = ctx.get('agentPresets')
      const handle = await agentHost.agents.create({
        sessionId,
        agentOptions,
        meta: { cwd: task.workerCwd, agentPreset: presetId },
        setup: async (agentCtx) => {
          installModelSelection(agentCtx)
          if (presets !== undefined) await presets.mount(agentCtx, presetId)
        },
      })
      return handle
    },
    resumeWorker: async (task) => {
      const presets = ctx.get('agentPresets')
      const presetId = task.agentPreset ?? 'super-agent-worker'
      const handle = await agentHost.agents.resume({
        resumeSessionId: brandString(task.workerSessionId),
        setup: async (agentCtx) => {
          installModelSelection(agentCtx)
          if (presets !== undefined) await presets.mount(agentCtx, presetId)
        },
      })
      return handle
    },
    resumeRouter: async (router) => {
      const presets = ctx.get('agentPresets')
      const presetId = router.agentPreset ?? 'super-agent-router'
      const handle = await agentHost.agents.resume({
        resumeSessionId: brandString(router.sessionId),
        setup: async (agentCtx) => {
          installModelSelection(agentCtx)
          if (presets !== undefined) await presets.mount(agentCtx, presetId)
        },
      })
      return handle.agent
    },
  })

  ctx.effect(() => () => coordinator.dispose(), 'super-agent.coordinator')

  // Router tool policy: Router sessions may only coordinate Workers. The
  // scoped restriction hides execution tools from the model, and the
  // monotonic guard rejects any direct call (for example through PTC or a
  // binding that appeared after the Agent was created). Both read the Router
  // binding live, so late bindings and unbindings need no extra hooks.
  const toolPolicy = createRouterToolPolicy({ ctx, coordinator, logger })
  ctx.effect(() => () => toolPolicy.dispose(), 'super-agent.router-tool-policy')
  if (typeof ctx.tools?.guard === 'function') {
    ctx.effect(() => ctx.tools.guard(toolPolicy.guard), 'super-agent.router-tool-guard')
  }
  for (const liveAgent of ctx.agents.list?.() ?? []) toolPolicy.apply(liveAgent)
  coordinator.syncAllWorkerPermissions()

  // Announce terminal tasks that have not reached their Router yet whenever
  // that Router becomes live again (fresh creation or resume). This keeps the
  // "notify the Router" contract even when the Router session was not loaded
  // while its Workers finished.
  ctx.on('agent/created', ({ agent }) => {
    const router = coordinator.routerBySession(agent.session.id)
    if (router === undefined) return
    toolPolicy.apply(agent)
    coordinator.schedulePendingNotices(router.routerId)
    coordinator.syncWorkerPermissions(router.routerId)
    coordinator.syncWorkerModels(router.routerId)
  })
  ctx.on('agent/disposed', ({ agent }) => {
    toolPolicy.forget(agent)
  })
  // Tool resolution runs before `agent/pre-step`, so a binding created for an
  // already-live session (for example `/router new` in an existing chat) is
  // enforced by the guard immediately and reaches the restricted schema on the
  // next step. Applying here as well closes that one-step visibility window as
  // early as the runtime allows.
  ctx.on('agent/pre-step', (payload, next) => {
    if (payload?.agent !== undefined) toolPolicy.apply(payload.agent)
    return next()
  })

  // Coordinator guidance is attached only to Router sessions so ordinary
  // sessions do not pay for it. It teaches the Router to turn natural-language
  // requests into super_* calls and to address tasks by human references.
  ctx.systemPrompt?.section({
    name: 'super-agent:router-guidance',
    order: 700,
    text: ({ agent }) => {
      if (agent === undefined) return ''
      const router = coordinator.routerBySession(agent.session.id)
      if (router === undefined) return ''
      const guidance = router.allowDirectExecution === true ? ROUTER_GUIDANCE_DIRECT : ROUTER_GUIDANCE
      // Per-Router "补充指令" (instructions) are part of the Router record but,
      // unlike the preset persona, have no other path into the model context.
      // Inject them here so the settings field actually governs behavior.
      const instructions = typeof router.instructions === 'string' ? router.instructions.trim() : ''
      if (instructions === '') return guidance
      return `${guidance}\n\n## Router-specific instructions (from this Router's settings)\n${instructions}`
    },
    interpolate: false,
  })

  registerTools(ctx, coordinator)
  registerRouterTools(ctx, coordinator, {
    onRouterUpdated: (router, agent) => {
      const live = agent ?? ctx.agents?.get?.(router.sessionId)
      if (live !== undefined) toolPolicy.apply(live)
    },
  })

  // Route Worker permission requests to the owning Router. DSH dispatches
  // approval requests through the approval/request waterfall; we prepend so
  // this bridge is offered the Worker's request before dsh-im (which cannot
  // answer for an unbound Worker session) and before the fail-closed end.
  // Only requests belonging to a task's Worker session are claimed; every
  // other request delegates with next(). Nothing is auto-approved: the user
  // answers the Router-side approval card created by super_permission.
  if (typeof ctx.on === 'function') {
    ctx.on('approval/request', (request, next) => {
      let routed
      try {
        routed = coordinator.routeWorkerApproval(request)
      } catch (error) {
        logger?.warn?.(`super-agent: routing worker approval failed: ${String(error)}`)
        return next()
      }
      if (routed === undefined) return next()
      return routed
    }, { global: true, prepend: true })
  }
  // A permission request may have arrived while its Router was not live. The
  // notice is re-announced when the Router session becomes live again.
  ctx.on('agent/created', ({ agent }) => {
    const router = coordinator.routerBySession(agent.session.id)
    if (router === undefined) return
    coordinator.schedulePendingApprovalNotices(router.routerId)
  })

  // Keep Workers in step with their Router's permission and model: a switch
  // appends a durable session event on the Router; mirror it onto live Workers
  // of that Router immediately (a new Worker inherits at creation). In
  // particular, if a Worker's model was rate-limited and the Router switched to
  // another model, the retry must use the new model instead of the one pinned
  // in the Worker's session at creation.
  ctx.on('session/event', (session, event) => {
    if (event.type !== 'sandbox/mode' && event.type !== 'approval/policy' && event.type !== 'model/selection') return
    const router = coordinator.routerBySession(session.id)
    if (router === undefined) return
    // The permission projections fold this same event; wait one microtask so
    // sandboxPolicy.resolve()/approval see the new value before copying it.
    queueMicrotask(() => {
      coordinator.syncWorkerPermissions(router.routerId)
      if (event.type === 'model/selection') coordinator.syncWorkerModels(router.routerId, event.data)
    })
  })

  // Track Worker turn completion. Worker sessions are created by this plugin
  // and resolved through the task table.
  ctx.on('session/event', (session, event) => {
    if (event.type !== 'turn/end') return
    const task = findTaskByWorker(coordinator, session.id)
    if (task === undefined) return
    const finalText = lastAssistantText(session.snapshotEvents?.() ?? [])
    void (async () => {
      try {
        await coordinator.settleWorkerTurn(session.id, event.data?.reason, finalText)
      } catch (error) {
        logger.warn?.(`super-agent: settling worker ${session.id} failed: ${String(error)}`)
      }
    })()
  })

  ctx.commands.register({
    name: 'router',
    description: 'Create and manage Super Agent routers for this session.',
    input: { hint: '<new|list|info|update> [args]' },
    async handler({ agent, rawInput, signal }) {
      const text = rawInput.trim()
      const [verb = 'info', ...rest] = text.split(/\s+/)
      try {
        switch (verb) {
          case 'new': {
            const routerId = rest[0] ?? randomUUID()
            const result = await createRouterFromSession({
              coordinator,
              ctx,
              logger,
              sessionId: agent.session.id,
              routerId,
              name: rest.slice(1).join(' '),
              agent,
              activator,
            })
            // Bind the policy before returning to the model so the very next
            // step sees only coordination tools.
            toolPolicy.apply(agent)
            if (result.action === 'existing') {
              return { kind: 'success', text: `This session already is Router "${routerId}" at ${result.routerDir}.` }
            }
            if (result.action === 'manual') {
              return { kind: 'success', text: result.message }
            }
            if (result.action === 'created') {
              return {
                kind: 'success',
                text: `Router "${routerId}" created at ${result.routerDir} with session ${result.sessionId}. `
                  + 'Bind that session to your entry (for example /session <sessionId> in an IM chat) or open it in the Web GUI, then talk to it.',
              }
            }
            return { kind: 'success', text: `Router "${routerId}" is ready at ${result.routerDir}. Send a message to use it.` }
          }
          case 'list': {
            const rows = listRouters(coordinator, ctx)
              .map(router => `${router.routerId}\t${router.name}\t${router.sessionId}\t${router.routerDir}`)
            return { kind: 'success', text: rows.length === 0 ? 'No routers.' : rows.join('\n') }
          }
          case 'info': {
            const router = coordinator.routerBySession(agent.session.id)
            if (router === undefined) return { kind: 'error', text: 'This session is not a Router.' }
            return {
              kind: 'success',
              text: JSON.stringify({
                ...router,
                allowDirectExecution: router.allowDirectExecution === true,
                syncWorkerModelWhileRunning: router.syncWorkerModelWhileRunning === true,
              }, null, 2),
            }
          }
          case 'update': {
            const router = coordinator.routerBySession(agent.session.id)
            if (router === undefined) return { kind: 'error', text: 'This session is not a Router.' }
            const field = rest[0]
            const value = rest.slice(1).join(' ')
            const booleanValue = value === 'true' ? true : value === 'false' ? false : undefined
            if (field === undefined) {
              return { kind: 'error', text: 'Usage: /router update <name|scope|instructions|notifyMode|allowDirectExecution|syncWorkerModelWhileRunning> <value>' }
            }
            if ((field === 'allowDirectExecution' || field === 'syncWorkerModelWhileRunning') && booleanValue === undefined) {
              return { kind: 'error', text: `${field} must be true or false.` }
            }
            const patch = normalizeRouterPatch({
              ...(field === 'name' ? { name: value } : {}),
              ...(field === 'scope' ? { scope: value } : {}),
              ...(field === 'instructions' ? { instructions: value } : {}),
              ...(field === 'notifyMode' ? { notifyMode: value } : {}),
              ...(field === 'allowDirectExecution' ? { allowDirectExecution: booleanValue } : {}),
              ...(field === 'syncWorkerModelWhileRunning' ? { syncWorkerModelWhileRunning: booleanValue } : {}),
            })
            if (Object.keys(patch).length === 0) return { kind: 'error', text: `Unknown field "${field}".` }
            const updated = await coordinator.updateRouter(router, patch)
            // Switching allowDirectExecution takes effect on the next step.
            toolPolicy.apply(agent)
            return { kind: 'success', text: `Router "${updated.routerId}" updated.` }
          }
          default:
            return { kind: 'error', text: `Unknown /router subcommand "${verb}". Use new, list, info or update.` }
        }
      } catch (error) {
        if (error instanceof CoordinatorError) return { kind: 'error', text: error.message }
        return { kind: 'error', text: error instanceof Error ? error.message : String(error) }
      }
    },
  })

  registerRoutes(ctx, {
    coordinator,
    logger,
    activator,
    onRouterUpdated: (router, agent) => {
      const live = agent ?? ctx.agents?.get?.(router.sessionId)
      if (live !== undefined) toolPolicy.apply(live)
    },
  })

  await coordinator.reconcileOnStartup()
  // Existing Router sessions created before this feature may still be blank
  // (hidden in the sidebar). Label and activate only those; non-blank Router
  // sessions are untouched. Activation wakes them once without a model call.
  for (const [, router] of coordinator.tables.routers.entries()) {
    let info
    try {
      info = await readSessionInfo(ctx, router.sessionId)
    } catch (error) {
      logger.warn?.(`super-agent: could not inspect Router session ${router.sessionId}: ${String(error)}`)
      continue
    }
    if (info === undefined || !info.blank) continue
    await labelRouterSession(ctx, router.sessionId, undefined, router.routerId, router.name, logger)
    await activator.activate({ sessionId: router.sessionId })
  }
}

function findTaskByWorker(coordinator, workerSessionId) {
  for (const [, task] of coordinator.tables.tasks.entries()) {
    if (task.workerSessionId === workerSessionId) return task
  }
  return undefined
}
