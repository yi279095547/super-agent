/**
 * Worker sessions must leave the sidebar when their task settles: they get a
 * readable title up front and are archived (hidden) at a terminal task state.
 * Restoring the task unarchives the same Worker session.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createCoordinator } from '../lib/coordinator.js'
import { workerSessionTitle } from '../lib/worker-sessions.js'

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

function makeSession(id) {
  const events = []
  return {
    id,
    header: { cwd: '/tmp/super-agent-visibility' },
    events,
    append(type, data) { events.push({ type, data }) },
    snapshotEvents: () => events,
  }
}

function makeEnv() {
  const agents = new Map()
  const archived = []
  const unarchived = []
  const archivedIds = new Set()
  const registry = {
    get archivedSessionIds() { return [...archivedIds] },
    async archiveSession(id) {
      archived.push(id)
      archivedIds.add(id)
    },
    async unarchiveSession(id) {
      unarchived.push(id)
      archivedIds.delete(id)
    },
  }
  const routerSession = makeSession('router-1')
  const routerAgent = { id: 'router-1', session: routerSession, options: {} }
  agents.set(routerAgent.id, routerAgent)
  let workerCount = 0
  const ctx = {
    agents: {
      get: id => agents.get(id),
      list: () => [...agents.values()],
    },
    workspaceRegistry: registry,
  }
  const coordinator = createCoordinator({
    ctx,
    domain: { table: () => memoryTable() },
    logger: { info() {}, warn() {}, error() {} },
    createWorker: async ({ task }) => {
      workerCount += 1
      const id = `worker-${workerCount}`
      const agent = {
        id,
        session: makeSession(id),
        status: 'idle',
        followup() {}, steer() {}, cancel() {}, whenIdle: async () => {},
      }
      agents.set(id, agent)
      return { agent, dispose: async () => {} }
    },
    resumeWorker: async task => ({ agent: agents.get(task.workerSessionId), dispose: async () => {} }),
    resumeRouter: async () => undefined,
  })
  return { coordinator, routerAgent, agents, archived, unarchived, archivedIds, registry }
}

test('a dispatched Worker gets a readable title instead of staying unnamed', async () => {
  const env = makeEnv()
  const root = await mkdtemp(join(tmpdir(), 'super-agent-visibility-'))
  try {
    const router = await env.coordinator.registerRouterRecord({ routerId: 'work', name: 'Work', sessionId: 'router-1', workspaceRoot: root })
    const { task } = await env.coordinator.createTask(router, { title: 'Build the report', brief: 'Do it.' })
    await env.coordinator.startWorker(task, env.routerAgent)
    const worker = env.agents.get('worker-1')
    const title = worker.session.events.find(event => event.type === 'session/title')
    assert.equal(title.data.title, 'Worker: Build the report')
    assert.equal(title.data.source.kind, 'user')
    // The session is not hidden while the task is still active.
    assert.equal(env.archived.length, 0)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a finished Worker session is archived and a restored one is unarchived', async () => {
  const env = makeEnv()
  const root = await mkdtemp(join(tmpdir(), 'super-agent-visibility-'))
  try {
    const router = await env.coordinator.registerRouterRecord({ routerId: 'work', name: 'Work', sessionId: 'router-1', workspaceRoot: root })
    const { task } = await env.coordinator.createTask(router, { title: 'Build the report', brief: 'Do it.' })
    await env.coordinator.startWorker(task, env.routerAgent)
    const started = env.coordinator.tables.tasks.get(task.taskId)
    assert.equal(started.workerSessionId, 'worker-1')

    await env.coordinator.settleWorkerTurn('worker-1', { kind: 'completed' }, 'done text')
    assert.equal(env.coordinator.tables.tasks.get(task.taskId).status, 'done')
    assert.deepEqual(env.archived, ['worker-1'])
    assert.equal(env.archivedIds.has('worker-1'), true)
    // The task record itself stays done (not archived) and its result is kept.
    assert.equal(env.coordinator.tables.tasks.get(task.taskId).status, 'done')
    assert.equal(env.coordinator.tables.tasks.get(task.taskId).result.summary, 'done text')

    const restored = await env.coordinator.restoreTask(router, task.taskId, { routerAgent: env.routerAgent })
    assert.equal(restored.status, 'running')
    assert.deepEqual(env.unarchived, ['worker-1'])
    assert.equal(env.archivedIds.has('worker-1'), false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('cancelling a task archives the Worker session too, without double-archiving', async () => {
  const env = makeEnv()
  const root = await mkdtemp(join(tmpdir(), 'super-agent-visibility-'))
  try {
    const router = await env.coordinator.registerRouterRecord({ routerId: 'work', name: 'Work', sessionId: 'router-1', workspaceRoot: root })
    const { task } = await env.coordinator.createTask(router, { title: 'Cancel me', brief: 'x' })
    await env.coordinator.startWorker(task, env.routerAgent)
    await env.coordinator.cancelTask(router, task.taskId)
    assert.deepEqual(env.archived, ['worker-1'])
    // Archiving the task again must not write a duplicate archive entry.
    await env.coordinator.archiveTask(router, task.taskId)
    assert.deepEqual(env.archived, ['worker-1'])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('startup reconciles terminal tasks by hiding their Workers and keeping active ones visible', async () => {
  const env = makeEnv()
  const root = await mkdtemp(join(tmpdir(), 'super-agent-visibility-'))
  try {
    const router = await env.coordinator.registerRouterRecord({ routerId: 'work', name: 'Work', sessionId: 'router-1', workspaceRoot: root })
    const { task } = await env.coordinator.createTask(router, { title: 'Old task', brief: 'x' })
    await env.coordinator.startWorker(task, env.routerAgent)
    const started = env.coordinator.tables.tasks.get(task.taskId)
    // Simulate a task settled before automatic archiving existed.
    env.coordinator.tables.tasks.put(task.taskId, { ...started, status: 'done' })
    await env.coordinator.reconcileOnStartup()
    assert.deepEqual(env.archived, ['worker-1'])
    assert.equal(env.coordinator.tables.tasks.get(task.taskId).error, undefined)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('worker session titles are readable, bounded and prefixed', () => {
  assert.equal(workerSessionTitle({ title: 'Fix tests' }), 'Worker: Fix tests')
  assert.equal(workerSessionTitle({ taskId: 'task_1' }), 'Worker: task_1')
  assert.ok(Buffer.byteLength(workerSessionTitle({ title: '中'.repeat(200) }), 'utf8') <= 80)
})
