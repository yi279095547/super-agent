/**
 * Plugin reload must not destroy running Workers or fail their tasks:
 * agents are created under the Host root, coordinator disposal only drops its
 * bookkeeping, and activation recovers a turn that ended while the plugin was
 * unloading. A genuinely missing Worker is still marked failed, now with an
 * accurate message.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createCoordinator } from '../lib/coordinator.js'
import { lastTurnEndReason } from '../lib/types.js'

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

function makeSession(id, events = []) {
  return {
    id,
    header: { cwd: '/tmp/super-agent-reload' },
    events,
    append(type, data) { events.push({ type, data }) },
    snapshotEvents: () => events,
  }
}

/** Shared Host agent registry that survives coordinator instances. */
function makeHost() {
  const agents = new Map()
  const routerSession = makeSession('router-1')
  const routerAgent = { id: 'router-1', session: routerSession, options: {} }
  agents.set(routerAgent.id, routerAgent)
  const registry = {
    archivedSessionIds: [],
    async archiveSession() {},
    async unarchiveSession() {},
  }
  const ctx = {
    agents: { get: id => agents.get(id), list: () => [...agents.values()] },
    workspaceRegistry: registry,
  }
  let workers = 0
  const deps = {
    ctx,
    domain: { table: () => memoryTable() },
    logger: { info() {}, warn() {}, error() {} },
    createWorker: async () => {
      workers += 1
      const id = `worker-${workers}`
      const agent = { id, session: makeSession(id), status: 'running', followup() {}, steer() {}, cancel() {}, whenIdle: async () => {} }
      agents.set(id, agent)
      return { agent, dispose: async () => { agents.delete(id) } }
    },
    resumeWorker: async task => {
      let agent = agents.get(task.workerSessionId)
      if (agent === undefined) {
        agent = { id: task.workerSessionId, session: makeSession(task.workerSessionId), status: 'idle', followup() {}, steer() {}, cancel() {}, whenIdle: async () => {} }
        agents.set(agent.id, agent)
      }
      return { agent, dispose: async () => {} }
    },
    resumeRouter: async () => undefined,
  }
  return { agents, routerAgent, ctx, deps }
}

async function dispatch(host, root) {
  const coordinator = createCoordinator(host.deps)
  const router = await coordinator.registerRouterRecord({ routerId: 'work', name: 'Work', sessionId: 'router-1', workspaceRoot: root })
  const { task } = await coordinator.createTask(router, { title: 'Long task', brief: 'x' })
  await coordinator.startWorker(task, host.routerAgent)
  return { coordinator, task }
}

test('plugin disposal drops bookkeeping without disposing Workers', async () => {
  const host = makeHost()
  const root = await mkdtemp(join(tmpdir(), 'super-agent-reload-'))
  try {
    const { coordinator, task } = await dispatch(host, root)
    const workerId = coordinator.tables.tasks.get(task.taskId).workerSessionId
    assert.ok(host.agents.has(workerId))
    await coordinator.dispose()
    // The Worker agent survives a plugin unload and its turn keeps running.
    assert.equal(host.agents.has(workerId), true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a new plugin instance keeps a live Worker task running', async () => {
  const host = makeHost()
  const root = await mkdtemp(join(tmpdir(), 'super-agent-reload-'))
  try {
    const first = await dispatch(host, root)
    const workerId = first.coordinator.tables.tasks.get(first.task.taskId).workerSessionId
    const table = first.coordinator.tables.tasks
    await first.coordinator.dispose()
    // Simulate a second plugin instance reading the same persisted task table.
    const second = createCoordinator({ ...host.deps, domain: { table: () => table } })
    await second.reconcileOnStartup()
    const task = second.tables.tasks.get(first.task.taskId)
    assert.equal(task.status, 'running')
    assert.equal(task.error, undefined)
    assert.equal(host.agents.has(workerId), true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('activation recovers a Worker turn that ended while the plugin was unloaded', async () => {
  const host = makeHost()
  const root = await mkdtemp(join(tmpdir(), 'super-agent-reload-'))
  try {
    const first = await dispatch(host, root)
    const workerId = first.coordinator.tables.tasks.get(first.task.taskId).workerSessionId
    const worker = host.agents.get(workerId)
    // The turn finished during the reload window; there was no listener.
    worker.status = 'idle'
    worker.session.append('assistant/message', { message: { content: [{ type: 'text', text: 'finished while reloading' }] } })
    worker.session.append('turn/end', { reason: { kind: 'completed' } })
    const table = first.coordinator.tables.tasks
    await first.coordinator.dispose()
    const second = createCoordinator({ ...host.deps, domain: { table: () => table } })
    await second.reconcileOnStartup()
    const task = second.tables.tasks.get(first.task.taskId)
    assert.equal(task.status, 'done')
    assert.equal(task.result.summary, 'finished while reloading')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a genuinely missing Worker is failed with the corrected, non-misleading message', async () => {
  const host = makeHost()
  const root = await mkdtemp(join(tmpdir(), 'super-agent-reload-'))
  try {
    const first = await dispatch(host, root)
    const workerId = first.coordinator.tables.tasks.get(first.task.taskId).workerSessionId
    host.agents.delete(workerId)
    const table = first.coordinator.tables.tasks
    await first.coordinator.dispose()
    const second = createCoordinator({ ...host.deps, domain: { table: () => table } })
    await second.reconcileOnStartup()
    const task = second.tables.tasks.get(first.task.taskId)
    assert.equal(task.status, 'failed')
    assert.match(task.error, /Worker session is not live/)
    assert.match(task.error, /plugin reloaded/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('lastTurnEndReason finds the latest turn end', () => {
  assert.equal(lastTurnEndReason([]), undefined)
  const events = [
    { type: 'turn/end', data: { reason: { kind: 'completed' } } },
    { type: 'cursor' },
    { type: 'turn/end', data: { reason: { kind: 'error', error: { message: 'x' } } } },
  ]
  assert.deepEqual(lastTurnEndReason(events), { kind: 'error', error: { message: 'x' } })
})
