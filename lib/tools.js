/**
 * Model-facing tools of the Super-agent coordinator.
 *
 * Tools resolve the calling Router from the invoking agent's session id, so
 * one Router can never read or mutate another Router's tasks. They are
 * registered only for the `super-agent-router` preset (via the tool's `when`
 * condition on the router session index) and the plugin exposes a small
 * `/router` user command for creating and inspecting routers.
 *
 * Task parameters accept a human reference (exact id, unique id prefix, unique
 * title fragment, or "latest"/"running") so the Router can satisfy natural
 * language requests such as "stop the report worker" without asking the user
 * for opaque task ids.
 * @module dsh-super-agent/tools
 */

import { defineTool } from '@deepseek-ai/dsh-tools'
import { CoordinatorError } from './coordinator.js'
import { losslessJson } from './json.js'
import { truncate } from './types.js'

function textRender(_args, value) {
  return [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value ?? null, null, 2) }]
}

/**
 * Project a task record into the model-facing view. Optional fields are only
 * added when defined: the tool pipeline requires lossless JSON, so an
 * `undefined` property would fail output validation.
 */
export function taskView(task, pendingApproval) {
  const view = {
    taskId: task.taskId,
    title: task.title,
    status: task.status,
  }
  const optional = ['archivedFrom', 'workerSessionId', 'workerCwd', 'result', 'error', 'updatedAt', 'pendingApproval']
  for (const key of optional) {
    if (task[key] !== undefined) view[key] = task[key]
  }
  if (pendingApproval !== undefined) view.pendingApproval = pendingApproval
  // Nested optional fields (for example result.workerSessionId) must be
  // stripped as well; a JSON round-trip is the cheapest lossless projection.
  return losslessJson(view)
}

async function callTool(operation) {
  try {
    return await operation()
  } catch (error) {
    if (error instanceof CoordinatorError) return { error: error.message, code: error.code }
    return { error: error instanceof Error ? error.message : String(error), code: 'INTERNAL_ERROR' }
  }
}

/** Task view plus its currently pending Worker approval, when one exists. */
function viewTask(coordinator, task) {
  return taskView(task, coordinator.pendingApprovalForTask?.(task.taskId))
}

/**
 * Register the super_* tools on the Host tools service.
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {ReturnType<import('./coordinator.js').createCoordinator>} coordinator
 */
export function registerTools(ctx, coordinator) {
  const routerOnly = { when: ({ agent }) => coordinator.routerBySession(agent.session.id) !== undefined }
  /** routerId -> a super_permission presentation is currently awaiting the user */
  const presenting = new Map()

  ctx.tools.register(defineTool({
    name: 'super_dispatch',
    description: 'Dispatch a Worker task for this Router and return a task id. The task runs in the background in the Router work directory; the Router is notified when it settles. After dispatching, tell the user briefly and end the turn; do not block or poll waiting for the Worker.',
    parameters: {
      title: { type: 'string', required: true, description: 'Short task title.' },
      brief: { type: 'string', required: true, description: 'Complete instructions for the Worker, including acceptance criteria and required output format.' },
      subdir: { type: 'string', description: 'Optional subdirectory under the Router directory; defaults to the Router root.' },
      agentPreset: { type: 'string', description: 'Worker agent preset id; defaults to super-agent-worker.' },
      notify: { type: 'boolean', description: 'Notify this Router when the task completes; default true.' },
      dedupeKey: { type: 'string', description: 'Optional key; an active task with the same key is returned instead of creating a duplicate.' },
    },
    output: { schema: { type: 'json' }, render: textRender },
    async execute(args, exec) {
      return callTool(async () => {
        const router = coordinator.requireRouter(exec.agent.session.id)
        const { task } = await coordinator.createTask(router, args)
        await coordinator.startWorker(task, exec.agent, {
          provider: router.defaults?.provider,
          model: router.defaults?.model,
          reasoningEffort: router.defaults?.reasoningEffort,
        })
        return viewTask(coordinator, coordinator.tables.tasks.get(task.taskId) ?? task)
      })
    },
  }, routerOnly))

  ctx.tools.register(defineTool({
    name: 'super_status',
    description: 'Read one task of this Router, including status, last summary and waiting error. The task can be addressed by task id, title fragment, "latest" or "running".',
    parameters: {
      taskId: { type: 'string', required: true, description: 'Task reference: task id, unique id prefix, unique title fragment, or "latest"/"running".' },
    },
    output: { schema: { type: 'json' }, render: textRender },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      return callTool(async () => {
        const router = coordinator.requireRouter(exec.agent.session.id)
        const task = coordinator.resolveTask(router, args.taskId, { includeArchived: true })
        return viewTask(coordinator, task)
      })
    },
  }, routerOnly))

  ctx.tools.register(defineTool({
    name: 'super_list',
    description: 'List tasks of this Router. By default only active tasks (queued/running/waiting_input) are returned; pass includeFinished when you need recent finished tasks. Use query to find tasks by title or id fragment.',
    parameters: {
      includeFinished: { type: 'boolean', description: 'Include done/failed/cancelled tasks.' },
      includeArchived: { type: 'boolean', description: 'Include archived tasks (excluded by default).' },
      status: { type: 'string', description: 'Optional exact status filter (queued/running/waiting_input/done/failed/cancelled/archived).' },
      query: { type: 'string', description: 'Optional case-insensitive title or task id fragment.' },
      limit: { type: 'integer', description: 'Maximum tasks to return (default 20).' },
    },
    output: { schema: { type: 'json' }, render: textRender },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      return callTool(async () => {
        const router = coordinator.requireRouter(exec.agent.session.id)
        return coordinator.listTasks(router, {
          includeFinished: args.includeFinished,
          includeArchived: args.includeArchived,
          status: args.status,
          query: args.query,
          limit: args.limit,
        }).map(task => viewTask(coordinator, task))
      })
    },
  }, routerOnly))

  ctx.tools.register(defineTool({
    name: 'super_send',
    description: 'Append an instruction to a running Worker task. The task can be addressed by task id, title fragment, "latest" or "running". By default the instruction steers at the next step boundary (interrupts nothing, consumed as soon as the current step/tool batch finishes); pass mode "next-turn" to queue it until the current turn ends.',
    parameters: {
      taskId: { type: 'string', required: true, description: 'Task reference: task id, unique id prefix, unique title fragment, or "latest"/"running".' },
      message: { type: 'string', required: true, description: 'Instruction to deliver to the Worker.' },
      mode: { type: 'string', enum: ['next-step', 'next-turn'], description: 'When the Worker sees the instruction: next-step (default, steering at the next step boundary) or next-turn (queued after the current turn).' },
    },
    output: { schema: { type: 'json' }, render: textRender },
    async execute(args, exec) {
      return callTool(async () => {
        const router = coordinator.requireRouter(exec.agent.session.id)
        const task = await coordinator.sendToWorker(router, args.taskId, args.message, args.mode)
        return viewTask(coordinator, task)
      })
    },
  }, routerOnly))

  ctx.tools.register(defineTool({
    name: 'super_archive',
    description: 'Archive a task of this Router without deleting it. The task can be addressed by task id, title fragment, "latest" or "running". The record and Worker session are kept; a running Worker is stopped. Restore later with super_restore.',
    parameters: {
      taskId: { type: 'string', required: true, description: 'Task reference: task id, unique id prefix, unique title fragment, or "latest"/"running".' },
    },
    output: { schema: { type: 'json' }, render: textRender },
    async execute(args, exec) {
      return callTool(async () => {
        const router = coordinator.requireRouter(exec.agent.session.id)
        return viewTask(coordinator, await coordinator.archiveTask(router, args.taskId))
      })
    },
  }, routerOnly))

  ctx.tools.register(defineTool({
    name: 'super_restore',
    description: 'Restore an archived (or finished) task of this Router back to an active Worker. The task can be addressed by task id, title fragment or "latest". The existing Worker session is resumed with its history; optionally include an instruction for the resumed Worker.',
    parameters: {
      taskId: { type: 'string', required: true, description: 'Task reference: task id, unique id prefix, unique title fragment, or "latest"/"running".' },
      message: { type: 'string', description: 'Optional instruction delivered to the resumed Worker.' },
    },
    output: { schema: { type: 'json' }, render: textRender },
    async execute(args, exec) {
      return callTool(async () => {
        const router = coordinator.requireRouter(exec.agent.session.id)
        return viewTask(coordinator, await coordinator.restoreTask(router, args.taskId, { message: args.message, routerAgent: exec.agent }))
      })
    },
  }, routerOnly))

  ctx.tools.register(defineTool({
    name: 'super_cancel',
    description: 'Cancel a task of this Router and stop its Worker. The task can be addressed by task id, title fragment, "latest" or "running".',
    parameters: {
      taskId: { type: 'string', required: true, description: 'Task reference: task id, unique id prefix, unique title fragment, or "latest"/"running".' },
    },
    output: { schema: { type: 'json' }, render: textRender },
    async execute(args, exec) {
      return callTool(async () => {
        const router = coordinator.requireRouter(exec.agent.session.id)
        return viewTask(coordinator, await coordinator.cancelTask(router, args.taskId))
      })
    },
  }, routerOnly))

  ctx.tools.register(defineTool({
    name: 'super_permission',
    description: 'Present a pending Worker permission request to the user exactly as the Worker asked for it, and wait for the user to approve or reject that single operation. Call this when a Worker is blocked on a permission request (shown in a permission notice or task.pendingApproval). Approval is one-shot and applies only to that operation; never approve or reject on the user\'s behalf.',
    parameters: {
      taskId: { type: 'string', description: 'Task reference whose Worker is waiting for permission. Omit when passing approvalId.' },
      approvalId: { type: 'string', description: 'Exact pending approval id (from the permission notice or task.pendingApproval).' },
      timeoutMs: { type: 'integer', description: 'Maximum wait in milliseconds (default 300000, maximum 600000).' },
    },
    output: { schema: { type: 'json' }, render: textRender },
    async execute(args, exec) {
      return callTool(async () => {
        const router = coordinator.requireRouter(exec.agent.session.id)
        const pending = coordinator.resolvePendingApproval(router, args)
        // Present one Router-side approval at a time. Concurrent
        // super_permission calls queue behind each other (a single user chat
        // should not receive overlapping approval cards), then re-check that
        // their Worker request is still pending before showing anything.
        const approval = ctx.get?.('approval') ?? ctx.approval
        if (approval === undefined || typeof approval.request !== 'function') {
          return { error: 'This Host has no approval service; the Worker permission request cannot be presented.', code: 'APPROVAL_UNAVAILABLE' }
        }
        const previous = presenting.get(router.routerId)
        let release
        const slot = new Promise(resolve => { release = resolve })
        presenting.set(router.routerId, slot)
        try {
          if (previous !== undefined) {
            await previous
            // The Worker request may have timed out or been cancelled while
            // this call waited for the earlier presentation.
            coordinator.resolvePendingApproval(router, { approvalId: pending.approvalId })
          }
          // Present the real request through the Router agent so the ordinary
          // Web / IM approval answerers show an approval card. The approval
          // service requires an open turn; this tool body already runs inside
          // the Router's turn, and the call itself has a logged tool/call event
          // carrying the same callId, which IM approval presentation needs.
          coordinator.markApprovalPresented(pending.approvalId)
          const timeout = Math.min(Math.max(args.timeoutMs ?? 300000, 1000), 600000)
        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(new Error('permission wait timed out')), timeout)
        if (typeof timer.unref === 'function') timer.unref()
        const onAbort = () => controller.abort(exec.signal.reason)
        exec.signal?.addEventListener('abort', onAbort, { once: true })
        try {
          const outcome = await approval.request({
            agent: exec.agent,
            toolName: 'super_permission',
            callId: exec.callId,
            reason: `Worker task "${router.name || pending.taskId}" requests permission: ${pending.toolName}`
              + (pending.operation === '' ? '' : ` with arguments ${pending.operation}`)
              + (pending.reason === '' ? '' : ` - ${pending.reason}`),
            displayReason: {
              en: `Worker task requests permission: ${pending.toolName}`
                + (pending.operation === '' ? '' : ` (${truncate(pending.operation, 300)})`),
              zh: `Worker 任务请求权限：${pending.toolName}`
                + (pending.operation === '' ? '' : `（${truncate(pending.operation, 300)}）`),
            },
            signal: controller.signal,
          })
          if (outcome === 'allowed-once' || outcome === 'rejected') {
            coordinator.completeWorkerApproval(router.routerId, pending.approvalId, outcome)
            return {
              approvalId: pending.approvalId,
              taskId: pending.taskId,
              decision: outcome,
              message: outcome === 'allowed-once'
                ? 'The user approved this single operation. The Worker will continue.'
                : 'The user rejected this operation. The Worker will receive the rejection.',
            }
          }
          // No user decision grants nothing. If the Worker request is still
          // pending it stays pending so the Router can present it again later
          // (the Worker keeps waiting until it is approved/rejected, is
          // cancelled, or its one-hour window expires). If the Worker request
          // itself already ended, report that instead.
          const stillPending = coordinator.listPendingApprovals(router.routerId, pending.taskId)
            .some(entry => entry.approvalId === pending.approvalId)
          return {
            approvalId: pending.approvalId,
            taskId: pending.taskId,
            decision: outcome,
            stillPending,
            message: stillPending
              ? 'No decision was received (cancelled, timed out or no approval channel was available); the Worker is still waiting and received no grant. You may call super_permission again to present the request later.'
              : 'The Worker permission request is no longer pending (its turn ended or it was cancelled); nothing was granted.',
          }
        } finally {
          clearTimeout(timer)
          exec.signal?.removeEventListener('abort', onAbort)
        }
        } finally {
          release()
          if (presenting.get(router.routerId) === slot) presenting.delete(router.routerId)
        }
      })
    },
  }, routerOnly))

}

/**
 * Register Router-management tools (router_info / router_update). Router
 * creation happens through the `/router` user command or router_create in the
 * host API, because a Router session must exist before it can call tools.
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {ReturnType<import('./coordinator.js').createCoordinator>} coordinator
 */
export function registerRouterTools(ctx, coordinator, { onRouterUpdated } = {}) {
  const routerOnly = { when: ({ agent }) => coordinator.routerBySession(agent.session.id) !== undefined }
  ctx.tools.register(defineTool({
    name: 'router_info',
    description: 'Read this Router configuration: id, display name, scope, instructions, defaults and directory.',
    parameters: {},
    output: { schema: { type: 'json' }, render: textRender },
    isConcurrencySafe: () => true,
    async execute(_args, exec) {
      return callTool(async () => {
        const router = coordinator.requireRouter(exec.agent.session.id)
        return losslessJson({
          ...router,
          allowDirectExecution: router.allowDirectExecution === true,
          syncWorkerModelWhileRunning: router.syncWorkerModelWhileRunning === true,
        })
      })
    },
  }, routerOnly))

  ctx.tools.register(defineTool({
    name: 'router_update',
    description: 'Update this Router display name, scope, instructions, default worker directory policy, notification mode, whether the Router may execute tools directly (allowDirectExecution), or whether running Workers follow Router model switches (syncWorkerModelWhileRunning, default false). The router directory itself never changes.',
    parameters: {
      name: { type: 'string', description: 'Display name.' },
      scope: { type: 'string', description: 'Domain description, e.g. work / daily / family study.' },
      instructions: { type: 'string', description: 'Extra rules for this Router.' },
      notifyMode: { type: 'string', enum: ['all', 'attention-only', 'silent'], description: 'When the Router is notified about task changes.' },
      notifyDebounceMs: { type: 'integer', description: 'Debounce window for completion notices.' },
      allowDirectExecution: { type: 'boolean', description: 'Allow this Router to execute tools directly (default false: the Router may only coordinate and dispatch Workers).' },
      syncWorkerModelWhileRunning: { type: 'boolean', description: 'Mirror Router model switches onto running Workers (default false: Workers sync only when newly dispatched or retried, never mid-turn).' },
    },
    output: { schema: { type: 'json' }, render: textRender },
    async execute(args, exec) {
      return callTool(async () => {
        const router = coordinator.requireRouter(exec.agent.session.id)
        const patch = {
          ...(args.name === undefined ? {} : { name: args.name }),
          ...(args.scope === undefined ? {} : { scope: args.scope }),
          ...(args.instructions === undefined ? {} : { instructions: args.instructions }),
          ...(args.notifyMode === undefined ? {} : { notifyPolicy: { mode: args.notifyMode } }),
          ...(args.notifyDebounceMs === undefined ? {} : { defaults: { notifyDebounceMs: args.notifyDebounceMs } }),
          ...(args.allowDirectExecution === undefined ? {} : { allowDirectExecution: args.allowDirectExecution }),
          ...(args.syncWorkerModelWhileRunning === undefined ? {} : { syncWorkerModelWhileRunning: args.syncWorkerModelWhileRunning }),
        }
        const updated = await coordinator.updateRouter(router, patch)
        // Let the Host re-apply the Router tool policy so a changed
        // allowDirectExecution takes effect on the next step.
        onRouterUpdated?.(updated, exec.agent)
        return losslessJson(updated)
      })
    },
  }, routerOnly))
}
