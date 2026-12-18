/**
 * Worker permission routing: a Worker approval is held until the owning
 * Router presents it through super_permission and the user answers. Nothing
 * is approved automatically, and the user's decision reaches the Worker as a
 * one-shot outcome.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createCoordinator } from '../lib/coordinator.js'
import { registerTools } from '../lib/tools.js'

function memoryTable() {
  const map = new Map()
  return {
    get: key => map.get(key),
    put: async (key, value) => { map.set(key, value) },
    delete: async key => map.delete(key),
    entries: () => map.entries(),
    keys: () => map.keys(),
  }
}

async function setup() {
  const root = await mkdtemp(join(tmpdir(), 'super-agent-approval-'))
  const registered = new Map()
  const routerAgent = { id: 'router-1', session: { id: 'router-1' }, options: {} }
  const workerEvents = [{
    type: 'tool/call',
    data: { turn: 1, step: 1, callId: 'call-worker', name: 'write', arguments: '{"path":"/outside/file"}' },
  }]
  const requests = []
  let resolveUser
  const approval = {
    request: async (request) => {
      requests.push(request)
      return await new Promise(resolve => { resolveUser = resolve })
    },
  }
  const ctx = {
    tools: { register: (definition, options) => { registered.set(definition.name, { definition, options }) } },
    agents: { get: id => (id === 'router-1' ? routerAgent : undefined), list: () => [routerAgent] },
    get: name => (name === 'approval' ? approval : undefined),
  }
  const coordinator = createCoordinator({
    ctx,
    domain: { table: name => { const t = memoryTable(); t._name = name; return t } },
    logger: { info() {}, warn() {}, error() {} },
    createWorker: async () => {
      const agent = {
        id: 'worker-1', session: { id: 'worker-1' }, status: 'idle',
        followup() {}, steer() {}, cancel() {},
      }
      return { agent, dispose: async () => {} }
    },
    resumeWorker: async () => undefined,
    resumeRouter: async () => undefined,
  })
  const router = await coordinator.registerRouterRecord({ routerId: 'work', name: 'Work', sessionId: 'router-1', workspaceRoot: root })
  registerTools(ctx, coordinator)
  return { root, router, coordinator, registered, routerAgent, workerEvents, requests, resolve: value => resolveUser(value) }
}

test('a Worker permission request reaches the Router as a one-shot user approval', async () => {
  const env = await setup()
  try {
    const { task } = await env.coordinator.createTask(env.router, { title: 'Fix outside plugin', brief: 'Edit it.' })
    await env.coordinator.startWorker(task, env.routerAgent)
    const started = env.coordinator.tables.tasks.get(task.taskId)

    const workerAgent = {
      id: started.workerSessionId,
      session: { id: started.workerSessionId, snapshotEvents: () => env.workerEvents },
    }
    const workerOutcome = env.coordinator.routeWorkerApproval({
      agent: workerAgent,
      toolName: 'write',
      callId: 'call-worker',
      reason: 'escalate sandbox to danger-full-access',
    })
    assert.ok(workerOutcome instanceof Promise)

    const view = env.coordinator.tables.tasks.get(task.taskId)
    // The task view tells the Router which permission is pending and how to present it.
    const list = await env.registered.get('super_list').definition.execute({}, { agent: env.routerAgent })
    assert.equal(list.length, 1)
    assert.equal(list[0].pendingApproval.approvalId, env.coordinator.pendingApprovalForTask(view.taskId).approvalId)
    assert.equal(list[0].pendingApproval.toolName, 'write')
    assert.match(list[0].pendingApproval.operation, /outside\/file/)

    const presenting = env.registered.get('super_permission').definition.execute({
      taskId: task.taskId,
    }, { agent: env.routerAgent, callId: 'call-router-permission', signal: new AbortController().signal })
    // No automatic approval: the Router waits until the user answers.
    while (env.requests.length === 0) await new Promise(resolve => setTimeout(resolve, 5))
    assert.equal(env.requests.length, 1)
    const request = env.requests[0]
    assert.equal(request.agent, env.routerAgent)
    assert.equal(request.toolName, 'super_permission')
    assert.equal(request.callId, 'call-router-permission')
    assert.match(request.reason, /write/)
    assert.match(request.reason, /outside\/file/)
    assert.equal(request.signal.aborted, false)

    // While the card is open the Worker is still blocked (nothing granted).
    assert.equal(env.coordinator.tables.tasks.get(task.taskId).status, 'running')
    assert.equal(env.coordinator.listPendingApprovals('work').length, 1)

    env.resolve('allowed-once')
    const [result, worker] = await Promise.all([presenting, workerOutcome])
    assert.equal(result.decision, 'allowed-once')
    assert.equal(worker, 'allowed-once')

    // The grant is one-shot and disappears after use: a second presentation
    // finds no pending approval and fails closed as a model-visible error.
    assert.equal(env.coordinator.listPendingApprovals('work').length, 0)
    const again = await env.registered.get('super_permission').definition.execute({ taskId: task.taskId }, {
      agent: env.routerAgent, callId: 'call-again', signal: new AbortController().signal,
    })
    assert.equal(again.code, 'APPROVAL_NOT_FOUND')
  } finally {
    await rm(env.root, { recursive: true, force: true })
  }
})

test('a Router-side rejection is sent back to the Worker as rejected', async () => {
  const env = await setup()
  try {
    const { task } = await env.coordinator.createTask(env.router, { title: 'Reject me', brief: 'Edit.' })
    await env.coordinator.startWorker(task, env.routerAgent)
    const started = env.coordinator.tables.tasks.get(task.taskId)
    const workerOutcome = env.coordinator.routeWorkerApproval({
      agent: { session: { id: started.workerSessionId, snapshotEvents: () => env.workerEvents } },
      toolName: 'write',
      callId: 'call-worker',
      reason: 'escalate sandbox',
    })
    const presenting = env.registered.get('super_permission').definition.execute({
      taskId: task.taskId,
    }, { agent: env.routerAgent, callId: 'call-router-permission', signal: new AbortController().signal })
    while (env.requests.length === 0) await new Promise(resolve => setTimeout(resolve, 5))
    env.resolve('rejected')
    const [result, worker] = await Promise.all([presenting, workerOutcome])
    assert.equal(result.decision, 'rejected')
    assert.equal(worker, 'rejected')
  } finally {
    await rm(env.root, { recursive: true, force: true })
  }
})

test('cancelled or unavailable Router presentation grants nothing and leaves the Worker waiting', async () => {
  const env = await setup()
  try {
    const { task } = await env.coordinator.createTask(env.router, { title: 'Wait for retry', brief: 'Edit.' })
    await env.coordinator.startWorker(task, env.routerAgent)
    const started = env.coordinator.tables.tasks.get(task.taskId)
    const workerOutcome = env.coordinator.routeWorkerApproval({
      agent: { session: { id: started.workerSessionId, snapshotEvents: () => env.workerEvents } },
      toolName: 'write',
      callId: 'call-worker',
      reason: 'escalate sandbox',
    })

    const first = env.registered.get('super_permission').definition.execute({
      taskId: task.taskId,
    }, { agent: env.routerAgent, callId: 'call-first', signal: new AbortController().signal })
    while (env.requests.length === 0) await new Promise(resolve => setTimeout(resolve, 5))
    env.resolve('cancelled')
    const firstResult = await first
    assert.equal(firstResult.decision, 'cancelled')
    assert.equal(firstResult.stillPending, true)
    // The Worker still has no grant and the request is still pending.
    assert.equal(await Promise.race([workerOutcome.then(() => 'settled'), Promise.resolve('pending')]), 'pending')
    assert.equal(env.coordinator.listPendingApprovals('work').length, 1)

    // The Router can present it again, and only a real allow resolves it.
    const second = env.registered.get('super_permission').definition.execute({
      taskId: task.taskId,
    }, { agent: env.routerAgent, callId: 'call-second', signal: new AbortController().signal })
    while (env.requests.length < 2) await new Promise(resolve => setTimeout(resolve, 5))
    env.resolve('allowed-once')
    assert.equal((await second).decision, 'allowed-once')
    assert.equal(await workerOutcome, 'allowed-once')
    assert.equal(env.coordinator.listPendingApprovals('work').length, 0)
  } finally {
    await rm(env.root, { recursive: true, force: true })
  }
})
