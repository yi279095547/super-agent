/**
 * Coordinator behavior tests with an in-memory domain and fake agent registry.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createCoordinator, CoordinatorError } from '../lib/coordinator.js'

function memoryTable() {
  const map = new Map()
  return {
    get: key => map.get(key),
    put: async (key, value) => { map.set(key, value) },
    delete: async key => map.delete(key),
    entries: () => map.entries(),
    keys: () => map.keys(),
    size: () => map.size,
  }
}

function makeEnv() {
  const notices = []
  const agents = new Map()
  const created = []
  const routerAgent = {
    id: 'router-1',
    session: { id: 'router-1' },
    options: { provider: 'p', model: 'm' },
  }
  agents.set(routerAgent.id, routerAgent)
  const ctx = {
    agents: {
      get: id => agents.get(id),
      list: () => [...agents.values()],
    },
  }
  const domain = { table: () => memoryTable() }
  const coordinator = createCoordinator({
    ctx,
    domain,
    logger: { info() {}, warn() {}, error() {} },
    createWorker: async ({ task }) => {
      const agent = {
        id: `worker-${created.length + 1}`,
        session: { id: `worker-${created.length + 1}` },
        status: 'idle',
        followup: message => { created.push({ message, task, mode: 'next-turn' }) },
        steer: message => { created.push({ message, task, mode: 'next-step' }) },
        cancel() {},
      }
      agents.set(agent.id, agent)
      return { agent, dispose: async () => {} }
    },
    resumeWorker: async (task) => {
      const agent = agents.get(task.workerSessionId)
      return { agent, dispose: async () => {} }
    },
  })
  return { coordinator, notices, created, agents, routerAgent }
}

test('router registration assigns a per-id directory and rejects duplicates', async () => {
  const env = makeEnv()
  const root = await mkdtemp(join(tmpdir(), 'super-agent-route-'))
  try {
    const record = await env.coordinator.registerRouterRecord({ routerId: 'work', name: 'Work', sessionId: 'router-1', workspaceRoot: root })
    assert.equal(record.routerDir, join(root, 'work'))
    assert.equal(record.workspaceRoot, root)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
  assert.equal(env.coordinator.routerBySession('router-1').routerId, 'work')
  await assert.rejects(
    env.coordinator.registerRouterRecord({ routerId: 'work', name: 'Again', sessionId: 'router-2', workspaceRoot: '/tmp/super-agent-root' }),
    /already exists/,
  )
})

test('tasks are owned per router and worker cwd stays in router dir', async () => {
  const env = makeEnv()
  const work = await env.coordinator.registerRouterRecord({ routerId: 'work', name: 'Work', sessionId: 'router-1', workspaceRoot: '/tmp/super-agent-root' })
  const { task } = await env.coordinator.createTask(work, { title: 'Fix tests', brief: 'Run tests and fix.' })
  assert.equal(task.routerId, 'work')
  assert.equal(task.workerCwd, work.routerDir)
  assert.equal(task.status, 'queued')
  await assert.rejects(
    env.coordinator.createTask(work, { title: 'Escape', brief: 'x', subdir: '../other' }),
    /inside/,
  )
})

test('dispatch starts a worker and completion settles the task', async () => {
  const env = makeEnv()
  const work = await env.coordinator.registerRouterRecord({ routerId: 'work', name: 'Work', sessionId: 'router-1', workspaceRoot: '/tmp/super-agent-root' })
  const { task } = await env.coordinator.createTask(work, { title: 'Do thing', brief: 'Do it.' })
  await env.coordinator.startWorker(task, env.routerAgent)
  const started = env.coordinator.tables.tasks.get(task.taskId)
  assert.equal(started.status, 'running')
  assert.ok(started.workerSessionId)
  assert.equal(env.created.length, 1)

  await env.coordinator.settleWorkerTurn(started.workerSessionId, { kind: 'completed' }, 'done summary')
  const settled = env.coordinator.tables.tasks.get(task.taskId)
  assert.equal(settled.status, 'done')
  assert.equal(settled.result.summary, 'done summary')
})

test('unknown task for another router is rejected', async () => {
  const env = makeEnv()
  const work = await env.coordinator.registerRouterRecord({ routerId: 'work', name: 'Work', sessionId: 'router-1', workspaceRoot: '/tmp/super-agent-root' })
  assert.throws(() => env.coordinator.requireTask(work, 'task_missing'), CoordinatorError)
})


test('registration derives workspace root from the calling session, not global config', async () => {
  const env = makeEnv()
  await assert.rejects(
    env.coordinator.registerRouterRecord({ routerId: 'work', name: 'Work', sessionId: 'router-1' }),
    /workspaceRoot/,
  )
  const root = await mkdtemp(join(tmpdir(), 'super-agent-route-'))
  try {
    const record = await env.coordinator.registerRouterRecord({ routerId: 'daily', name: 'Daily', sessionId: 'router-1', workspaceRoot: root })
    assert.equal(record.workspaceRoot, root)
    assert.equal(record.routerDir, join(root, 'daily'))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('super_send steers at the next step by default and can queue a next turn', async () => {
  const env = makeEnv()
  const work = await env.coordinator.registerRouterRecord({ routerId: 'work', name: 'Work', sessionId: 'router-1', workspaceRoot: '/tmp/super-agent-root' })
  const { task } = await env.coordinator.createTask(work, { title: 'Do thing', brief: 'Do it.' })
  await env.coordinator.startWorker(task, env.routerAgent)
  await env.coordinator.sendToWorker(work, task.taskId, 'add a test')
  assert.equal(env.created.at(-1).mode, 'next-step')
  await env.coordinator.sendToWorker(work, task.taskId, 'then summarize', 'next-turn')
  assert.equal(env.created.at(-1).mode, 'next-turn')
  await assert.rejects(
    env.coordinator.sendToWorker(work, task.taskId, 'bad', 'whenever'),
    /mode must be/,
  )
})

test('archiving keeps the record and restore resumes the same Worker session', async () => {
  const env = makeEnv()
  const work = await env.coordinator.registerRouterRecord({ routerId: 'work', name: 'Work', sessionId: 'router-1', workspaceRoot: '/tmp/super-agent-root' })
  const { task } = await env.coordinator.createTask(work, { title: 'Do thing', brief: 'Do it.' })
  await env.coordinator.startWorker(task, env.routerAgent)
  const started = env.coordinator.tables.tasks.get(task.taskId)
  const sessionId = started.workerSessionId

  await env.coordinator.settleWorkerTurn(sessionId, { kind: 'completed' }, 'first pass')
  const archived = await env.coordinator.archiveTask(work, started.taskId)
  assert.equal(archived.status, 'archived')
  assert.equal(archived.archivedFrom, 'done')
  assert.equal(env.coordinator.tables.tasks.get(started.taskId).workerSessionId, sessionId)

  // Archived tasks are hidden by default but still listable and readable.
  assert.equal(env.coordinator.listTasks(work, { includeFinished: true }).length, 0)
  assert.equal(env.coordinator.listTasks(work, { includeFinished: true, includeArchived: true }).length, 1)
  assert.equal(env.coordinator.requireTask(work, started.taskId).title, 'Do thing')
  await assert.rejects(
    env.coordinator.sendToWorker(work, started.taskId, 'ignored'),
    /archived/,
  )

  const restored = await env.coordinator.restoreTask(work, started.taskId, { message: 'continue please', routerAgent: env.routerAgent })
  assert.equal(restored.status, 'running')
  assert.equal(restored.workerSessionId, sessionId)
  assert.equal(restored.archivedFrom, undefined)
  assert.equal(env.created.at(-1).message.content[0].text, 'continue please')
  assert.equal(env.created.length, 2)
})

test('resolveTask accepts ids, prefixes, title fragments and running/latest aliases', async () => {
  const env = makeEnv()
  const work = await env.coordinator.registerRouterRecord({ routerId: 'work', name: 'Work', sessionId: 'router-1', workspaceRoot: '/tmp/super-agent-root' })
  const first = (await env.coordinator.createTask(work, { title: 'Write launch report', brief: 'x' })).task
  const second = (await env.coordinator.createTask(work, { title: 'Review launch checklist', brief: 'y' })).task
  // Make creation order explicit for the "latest" alias.
  env.coordinator.tables.tasks.put(first.taskId, { ...first, createdAt: 1000 })
  env.coordinator.tables.tasks.put(second.taskId, { ...second, createdAt: 2000 })

  assert.equal(env.coordinator.resolveTask(work, first.taskId).taskId, first.taskId)
  assert.equal(env.coordinator.resolveTask(work, 'Write launch').taskId, first.taskId)
  assert.equal(env.coordinator.resolveTask(work, 'report').taskId, first.taskId)
  assert.equal(env.coordinator.resolveTask(work, 'latest').taskId, second.taskId)
  assert.equal(env.coordinator.resolveTask(work, '最近').taskId, second.taskId)

  // Both are queued (active), so the vague reference is ambiguous and names
  // the candidates for the Router to ask about.
  assert.throws(
    () => env.coordinator.resolveTask(work, 'launch'),
    error => error instanceof CoordinatorError && error.code === 'TASK_AMBIGUOUS' && /launch report/.test(error.message),
  )
  assert.throws(
    () => env.coordinator.resolveTask(work, 'running'),
    error => error instanceof CoordinatorError && error.code === 'TASK_AMBIGUOUS' && /Write launch report/.test(error.message),
  )
  assert.throws(
    () => env.coordinator.resolveTask(work, 'nonexistent'),
    error => error instanceof CoordinatorError && error.code === 'TASK_NOT_FOUND' && /Active tasks/.test(error.message),
  )

  // One active task: "running" resolves without ambiguity.
  await env.coordinator.startWorker(first, env.routerAgent)
  env.coordinator.tables.tasks.delete(second.taskId)
  assert.equal(env.coordinator.resolveTask(work, 'running').taskId, first.taskId)

  // Another Router's tasks are never visible through the resolver.
  const other = await env.coordinator.registerRouterRecord({ routerId: 'daily', name: 'Daily', sessionId: 'router-2', workspaceRoot: '/tmp/super-agent-root' })
  assert.throws(() => env.coordinator.resolveTask(other, first.taskId), CoordinatorError)
})

test('lifecycle operations accept title references and list filters narrow results', async () => {
  const env = makeEnv()
  const work = await env.coordinator.registerRouterRecord({ routerId: 'work', name: 'Work', sessionId: 'router-1', workspaceRoot: '/tmp/super-agent-root' })
  const report = (await env.coordinator.createTask(work, { title: 'Write launch report', brief: 'x' })).task
  const review = (await env.coordinator.createTask(work, { title: 'Review launch checklist', brief: 'y' })).task
  await env.coordinator.startWorker(report, env.routerAgent)
  await env.coordinator.startWorker(review, env.routerAgent)

  assert.equal(env.coordinator.listTasks(work, { query: 'report' }).length, 1)
  assert.equal(env.coordinator.listTasks(work, { status: 'running' }).length, 2)
  assert.equal(env.coordinator.listTasks(work, { status: 'queued' }).length, 0)

  // "report" is an unambiguous fragment used to steer the right Worker.
  await env.coordinator.sendToWorker(work, 'report', 'mention the numbers')
  const target = env.coordinator.tables.tasks.get(report.taskId)
  assert.equal(env.created.at(-1).task.taskId, target.taskId)

  const cancelled = await env.coordinator.cancelTask(work, 'checklist')
  assert.equal(cancelled.taskId, review.taskId)
  assert.equal(cancelled.status, 'cancelled')

  const archived = await env.coordinator.archiveTask(work, 'report')
  assert.equal(archived.taskId, report.taskId)
  assert.equal(archived.status, 'archived')
  const restored = await env.coordinator.restoreTask(work, 'report', { routerAgent: env.routerAgent })
  assert.equal(restored.taskId, report.taskId)
  assert.equal(restored.status, 'running')
})

test('worker permission requests are routed to the owning Router and settled one-shot', async () => {
  const env = makeEnv()
  const work = await env.coordinator.registerRouterRecord({ routerId: 'work', name: 'Work', sessionId: 'router-1', workspaceRoot: '/tmp/super-agent-root' })
  const { task } = await env.coordinator.createTask(work, { title: 'Do thing', brief: 'Do it.' })
  await env.coordinator.startWorker(task, env.routerAgent)
  const started = env.coordinator.tables.tasks.get(task.taskId)

  const pending = env.coordinator.routeWorkerApproval({
    agent: { session: { id: started.workerSessionId } },
    toolName: 'write',
    callId: 'call-1',
    reason: 'outside the workspace',
    signal: new AbortController().signal,
  })
  assert.ok(pending instanceof Promise)

  const listed = env.coordinator.listPendingApprovals('work')
  assert.equal(listed.length, 1)
  assert.equal(listed[0].toolName, 'write')
  assert.equal(listed[0].taskId, task.taskId)
  assert.deepEqual(env.coordinator.pendingApprovalForTask(task.taskId), listed[0])

  // A Router cannot decide another Router's permission request.
  assert.throws(() => env.coordinator.decideWorkerApproval('other', listed[0].approvalId, 'allow'), CoordinatorError)

  // Duplicate delivery for the same Worker call must reuse one pending request.
  const duplicate = env.coordinator.routeWorkerApproval({
    agent: { session: { id: started.workerSessionId } },
    toolName: 'write',
    callId: 'call-1',
    reason: 'outside the workspace',
  })
  assert.equal(await Promise.race([duplicate.then(() => 'settled'), Promise.resolve('pending')]), 'pending')
  assert.equal(env.coordinator.listPendingApprovals('work').length, 1)

  assert.deepEqual(env.coordinator.decideWorkerApproval('work', listed[0].approvalId, 'allow'), {
    approvalId: listed[0].approvalId,
    decision: 'allowed-once',
  })
  assert.equal(await pending, 'allowed-once')
  assert.equal(await duplicate, 'allowed-once')
  assert.equal(env.coordinator.listPendingApprovals('work').length, 0)

  // A late decision can no longer grant anything.
  assert.throws(
    () => env.coordinator.decideWorkerApproval('work', listed[0].approvalId, 'allow'),
    error => error instanceof CoordinatorError && error.code === 'APPROVAL_NOT_FOUND',
  )
})

test('pending worker permissions are withdrawn when a task is cancelled', async () => {
  const env = makeEnv()
  const work = await env.coordinator.registerRouterRecord({ routerId: 'work', name: 'Work', sessionId: 'router-1', workspaceRoot: '/tmp/super-agent-root' })
  const { task } = await env.coordinator.createTask(work, { title: 'Do thing', brief: 'Do it.' })
  await env.coordinator.startWorker(task, env.routerAgent)
  const started = env.coordinator.tables.tasks.get(task.taskId)

  const pending = env.coordinator.routeWorkerApproval({
    agent: { session: { id: started.workerSessionId } },
    toolName: 'bash',
    callId: 'call-2',
    reason: 'escalation',
  })
  assert.equal(env.coordinator.listPendingApprovals('work').length, 1)
  await env.coordinator.cancelTask(work, task.taskId)
  assert.equal(await pending, 'cancelled')
  assert.equal(env.coordinator.listPendingApprovals('work').length, 0)
})
