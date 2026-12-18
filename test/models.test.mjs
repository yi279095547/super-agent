/**
 * Worker model inheritance: a Worker is an independent DSH session, so it does
 * not follow its Router's model automatically. When the Router switches models
 * (for example after the first model is rate-limited) the live Worker must pick
 * up the new model before the next retry, otherwise retries keep failing on the
 * model pinned when the Worker was created.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createCoordinator } from '../lib/coordinator.js'
import { inheritWorkerModel, normalizedModelSelection, sameModelSelection } from '../lib/models.js'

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

function makeAgent(id, selection) {
  const session = {
    id,
    events: [],
    append(type, data) { this.events.push({ type, data }) },
  }
  const agent = {
    id,
    session,
    status: 'idle',
    selection: normalizedModelSelection(selection),
    options: { provider: selection?.provider, model: selection?.model, reasoningEffort: selection?.reasoningEffort },
    model: {
      current: () => agent.selection,
      select: next => {
        agent.selection = normalizedModelSelection(next)
        session.append('model/selection', next)
      },
    },
    followup() {}, steer() {}, cancel() {},
  }
  return agent
}

function makeEnv(routerSelection) {
  const routerAgent = makeAgent('router-1', routerSelection)
  const workers = []
  const agents = new Map([['router-1', routerAgent]])
  const ctx = { agents: { get: id => agents.get(id), list: () => [...agents.values()] } }
  const coordinator = createCoordinator({
    ctx,
    domain: { table: () => memoryTable() },
    logger: { info() {}, warn() {}, error() {} },
    createWorker: async () => {
      // A Worker is created with whatever the Router's model was at the time.
      const agent = makeAgent(`worker-${workers.length + 1}`, routerAgent.selection)
      workers.push(agent)
      agents.set(agent.id, agent)
      return { agent, dispose: async () => {} }
    },
    resumeWorker: async task => ({ agent: agents.get(task.workerSessionId), dispose: async () => {} }),
    resumeRouter: async () => undefined,
  })
  return { coordinator, routerAgent, agents, workers }
}

test('a new Worker starts with the Router current model', async () => {
  const env = makeEnv({ provider: 'p', model: 'm-old' })
  const root = await mkdtemp(join(tmpdir(), 'super-agent-model-'))
  try {
    const router = await env.coordinator.registerRouterRecord({ routerId: 'work', name: 'Work', sessionId: 'router-1', workspaceRoot: root })
    const { task } = await env.coordinator.createTask(router, { title: 'Build', brief: 'Do it.' })
    await env.coordinator.startWorker(task, env.routerAgent)
    assert.equal(env.workers[0].selection.model, 'm-old')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('by default a Router model switch does not switch live Workers', async () => {
  const env = makeEnv({ provider: 'p', model: 'm-old' })
  const root = await mkdtemp(join(tmpdir(), 'super-agent-model-'))
  try {
    const router = await env.coordinator.registerRouterRecord({ routerId: 'work', name: 'Work', sessionId: 'router-1', workspaceRoot: root })
    const { task } = await env.coordinator.createTask(router, { title: 'Build', brief: 'Do it.' })
    await env.coordinator.startWorker(task, env.routerAgent)
    const worker = env.workers[0]
    assert.equal(worker.selection.model, 'm-old')

    env.routerAgent.model.select({ provider: 'p', model: 'm-new' })
    env.coordinator.syncWorkerModels('work')
    assert.equal(worker.selection.model, 'm-old')
    assert.equal(worker.session.events.filter(event => event.type === 'model/selection').length, 0)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a Router with the live-switch option mirrors model switches onto live Workers', async () => {
  const env = makeEnv({ provider: 'p', model: 'm-old' })
  const root = await mkdtemp(join(tmpdir(), 'super-agent-model-'))
  try {
    const router = await env.coordinator.registerRouterRecord({
      routerId: 'work', name: 'Work', sessionId: 'router-1', workspaceRoot: root,
      syncWorkerModelWhileRunning: true,
    })
    assert.equal(router.syncWorkerModelWhileRunning, true)
    const { task } = await env.coordinator.createTask(router, { title: 'Build', brief: 'Do it.' })
    await env.coordinator.startWorker(task, env.routerAgent)
    const worker = env.workers[0]
    assert.equal(worker.selection.model, 'm-old')

    // Simulate the Router switching to a fallback model (for example after the
    // first model was rate-limited).
    env.routerAgent.model.select({ provider: 'p', model: 'm-new' })
    env.coordinator.syncWorkerModels('work')
    assert.equal(worker.selection.model, 'm-new')
    const switchEvents = worker.session.events.filter(event => event.type === 'model/selection')
    assert.equal(switchEvents.length, 1)
    assert.equal(switchEvents[0].data.model, 'm-new')

    // Re-syncing the same model is a no-op (no duplicate durable event).
    env.coordinator.syncWorkerModels('work')
    assert.equal(worker.session.events.filter(event => event.type === 'model/selection').length, 1)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a running Worker keeps its model by default, even on a new instruction', async () => {
  const env = makeEnv({ provider: 'p', model: 'm-old' })
  const root = await mkdtemp(join(tmpdir(), 'super-agent-model-'))
  try {
    const router = await env.coordinator.registerRouterRecord({ routerId: 'work', name: 'Work', sessionId: 'router-1', workspaceRoot: root })
    const { task } = await env.coordinator.createTask(router, { title: 'Build', brief: 'Do it.' })
    await env.coordinator.startWorker(task, env.routerAgent)
    const worker = env.workers[0]
    worker.status = 'running'
    env.routerAgent.model.select({ provider: 'p', model: 'm-new' })
    await env.coordinator.sendToWorker(router, task.taskId, 'keep going')
    assert.equal(worker.selection.model, 'm-old')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a Router with the live-switch option also switches a running Worker on a new instruction', async () => {
  const env = makeEnv({ provider: 'p', model: 'm-old' })
  const root = await mkdtemp(join(tmpdir(), 'super-agent-model-'))
  try {
    const router = await env.coordinator.registerRouterRecord({
      routerId: 'work', name: 'Work', sessionId: 'router-1', workspaceRoot: root,
      syncWorkerModelWhileRunning: true,
    })
    const { task } = await env.coordinator.createTask(router, { title: 'Build', brief: 'Do it.' })
    await env.coordinator.startWorker(task, env.routerAgent)
    const worker = env.workers[0]
    worker.status = 'running'
    env.routerAgent.model.select({ provider: 'p', model: 'm-new' })
    await env.coordinator.sendToWorker(router, task.taskId, 'switch now')
    assert.equal(worker.selection.model, 'm-new')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('sending a new instruction to an idle Worker syncs its model first', async () => {
  const env = makeEnv({ provider: 'p', model: 'm-old' })
  const root = await mkdtemp(join(tmpdir(), 'super-agent-model-'))
  try {
    const router = await env.coordinator.registerRouterRecord({ routerId: 'work', name: 'Work', sessionId: 'router-1', workspaceRoot: root })
    const { task } = await env.coordinator.createTask(router, { title: 'Build', brief: 'Do it.' })
    await env.coordinator.startWorker(task, env.routerAgent)
    const worker = env.workers[0]
    env.routerAgent.model.select({ provider: 'p', model: 'm-new' })
    await env.coordinator.sendToWorker(router, task.taskId, 'retry with the new model')
    assert.equal(worker.selection.model, 'm-new')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('restoring a finished task resumes its Worker on the Router current model', async () => {
  const env = makeEnv({ provider: 'p', model: 'm-old' })
  const root = await mkdtemp(join(tmpdir(), 'super-agent-model-'))
  try {
    const router = await env.coordinator.registerRouterRecord({ routerId: 'work', name: 'Work', sessionId: 'router-1', workspaceRoot: root })
    const { task } = await env.coordinator.createTask(router, { title: 'Build', brief: 'Do it.' })
    await env.coordinator.startWorker(task, env.routerAgent)
    const worker = env.workers[0]
    await env.coordinator.settleWorkerTurn(worker.id, { kind: 'error', error: { message: 'rate limited' } }, '')
    assert.equal(env.coordinator.tables.tasks.get(task.taskId).status, 'failed')

    env.routerAgent.model.select({ provider: 'p', model: 'm-new' })
    const restored = await env.coordinator.restoreTask(router, task.taskId, { routerAgent: env.routerAgent })
    assert.equal(restored.status, 'running')
    assert.equal(worker.selection.model, 'm-new')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a Worker with an explicit reasoning effort follows the Router effort as well', async () => {
  const env = makeEnv({ provider: 'p', model: 'm', reasoningEffort: 'high' })
  const root = await mkdtemp(join(tmpdir(), 'super-agent-model-'))
  try {
    const router = await env.coordinator.registerRouterRecord({
      routerId: 'work', name: 'Work', sessionId: 'router-1', workspaceRoot: root,
      syncWorkerModelWhileRunning: true,
    })
    const { task } = await env.coordinator.createTask(router, { title: 'Build', brief: 'Do it.' })
    await env.coordinator.startWorker(task, env.routerAgent)
    const worker = env.workers[0]
    assert.equal(worker.selection.reasoningEffort, 'high')
    env.routerAgent.model.select({ provider: 'p', model: 'm', reasoningEffort: 'low' })
    env.coordinator.syncWorkerModels('work')
    assert.equal(worker.selection.reasoningEffort, 'low')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('model selection helpers normalize and compare complete selections', () => {
  assert.equal(normalizedModelSelection(null), undefined)
  assert.equal(normalizedModelSelection({ provider: 'p' }), undefined)
  assert.deepEqual(normalizedModelSelection({ provider: 'p', model: 'm' }), { provider: 'p', model: 'm' })
  assert.deepEqual(
    normalizedModelSelection({ provider: 'p', model: 'm', reasoningEffort: 'high' }),
    { provider: 'p', model: 'm', reasoningEffort: 'high' },
  )
  assert.equal(sameModelSelection({ provider: 'p', model: 'm' }, { provider: 'p', model: 'm' }), true)
  assert.equal(sameModelSelection({ provider: 'p', model: 'm' }, { provider: 'p', model: 'm', reasoningEffort: 'high' }), false)
  assert.equal(sameModelSelection(undefined, undefined), true)

  // Writing through the model API appends one durable event; an identical
  // target is skipped.
  const agent = makeAgent('w', { provider: 'p', model: 'm' })
  const router = makeAgent('r', { provider: 'p', model: 'm2' })
  assert.equal(inheritWorkerModel(agent, router), true)
  assert.equal(agent.selection.model, 'm2')
  assert.equal(agent.session.events.length, 1)
  assert.equal(inheritWorkerModel(agent, router), false)
  assert.equal(agent.session.events.length, 1)
  // An explicit selection wins over the Router's current one.
  assert.equal(inheritWorkerModel(agent, router, { provider: 'p', model: 'm3' }), true)
  assert.equal(agent.selection.model, 'm3')
  // A mid-turn Worker is skipped unless live switching is explicitly allowed.
  agent.status = 'running'
  assert.equal(inheritWorkerModel(agent, router, { provider: 'p', model: 'm4' }), false)
  assert.equal(agent.selection.model, 'm3')
  assert.equal(inheritWorkerModel(agent, router, { provider: 'p', model: 'm4' }, { allowRunning: true }), true)
  assert.equal(agent.selection.model, 'm4')
})
