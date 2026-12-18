/**
 * Worker permission inheritance: a full-access Router yields full-access
 * Workers that do not ask; narrower Routers keep the same sandbox boundary
 * with approval prompts enabled.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createCoordinator } from '../lib/coordinator.js'
import {
  effectiveApprovalPolicy,
  effectiveSandboxMode,
  inheritWorkerPermissions,
  workerPermissionPolicy,
} from '../lib/permissions.js'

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

/** A live session fake whose append records events and folds the two knobs. */
function makeSession(id, mode, policy) {
  const session = {
    id,
    events: [],
    mode,
    policy,
    append(type, data) {
      this.events.push({ type, data })
      if (type === 'sandbox/mode') this.mode = data.mode
      if (type === 'approval/policy') this.policy = data.policy
    },
  }
  return session
}

function makeServices() {
  return {
    get(name) {
      if (name === 'sandboxPolicy') {
        return { resolve: ({ session }) => ({ mode: session.mode }) }
      }
      if (name === 'approval') {
        return { overrideOf: session => session.policy, config: { policy: 'ask' } }
      }
      return undefined
    },
  }
}

function makeEnv(routerMode) {
  const routerAgent = {
    id: 'router-1',
    session: makeSession('router-1', routerMode, routerMode === 'danger-full-access' ? 'never' : 'ask'),
    options: {},
  }
  const workers = []
  const agents = new Map([['router-1', routerAgent]])
  const ctx = Object.assign(makeServices(), {
    agents: { get: id => agents.get(id), list: () => [...agents.values()] },
  })
  const coordinator = createCoordinator({
    ctx,
    domain: { table: () => memoryTable() },
    logger: { info() {}, warn() {}, error() {} },
    createWorker: async ({ task }) => {
      const agent = {
        id: `worker-${workers.length + 1}`,
        session: makeSession(`worker-${workers.length + 1}`, 'workspace-write', 'ask'),
        status: 'idle',
        followup() {}, steer() {}, cancel() {},
      }
      workers.push(agent)
      agents.set(agent.id, agent)
      return { agent, dispose: async () => {} }
    },
    resumeWorker: async task => ({ agent: agents.get(task.workerSessionId), dispose: async () => {} }),
    resumeRouter: async () => undefined,
  })
  return { coordinator, ctx, routerAgent, agents, workers }
}

test('a full-access Router yields a full-access Worker that does not ask', async () => {
  const env = makeEnv('danger-full-access')
  const root = await mkdtemp(join(tmpdir(), 'super-agent-perm-'))
  try {
    const router = await env.coordinator.registerRouterRecord({ routerId: 'work', name: 'Work', sessionId: 'router-1', workspaceRoot: root })
    const { task } = await env.coordinator.createTask(router, { title: 'Build', brief: 'Do it.' })
    await env.coordinator.startWorker(task, env.routerAgent)
    const worker = env.workers[0]
    assert.equal(worker.session.mode, 'danger-full-access')
    assert.equal(worker.session.policy, 'never')
    const permissionEvents = worker.session.events.filter(event => event.type !== 'session/title')
    assert.deepEqual(permissionEvents.map(event => event.type), ['sandbox/mode', 'approval/policy'])
    assert.equal(permissionEvents[0].data.source, 'delegation')

    // Re-applying the same policy adds no duplicate events.
    assert.equal(inheritWorkerPermissions(env.ctx, worker, env.routerAgent), false)
    assert.equal(permissionEvents.length, 2)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a narrow Router keeps the same sandbox boundary but leaves approval on', async () => {
  const env = makeEnv('workspace-write')
  const root = await mkdtemp(join(tmpdir(), 'super-agent-perm-'))
  try {
    const router = await env.coordinator.registerRouterRecord({ routerId: 'work', name: 'Work', sessionId: 'router-1', workspaceRoot: root })
    const { task } = await env.coordinator.createTask(router, { title: 'Build', brief: 'Do it.' })
    await env.coordinator.startWorker(task, env.routerAgent)
    const worker = env.workers[0]
    assert.equal(worker.session.mode, 'workspace-write')
    assert.equal(worker.session.policy, 'ask')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('changing Router permission updates live Workers of that Router', async () => {
  const env = makeEnv('workspace-write')
  const root = await mkdtemp(join(tmpdir(), 'super-agent-perm-'))
  try {
    const router = await env.coordinator.registerRouterRecord({ routerId: 'work', name: 'Work', sessionId: 'router-1', workspaceRoot: root })
    const { task } = await env.coordinator.createTask(router, { title: 'Build', brief: 'Do it.' })
    await env.coordinator.startWorker(task, env.routerAgent)
    const worker = env.workers[0]
    assert.equal(worker.session.mode, 'workspace-write')

    env.routerAgent.session.append('sandbox/mode', { mode: 'danger-full-access' })
    env.routerAgent.session.append('approval/policy', { policy: 'never' })
    env.coordinator.syncWorkerPermissions('work')
    assert.equal(worker.session.mode, 'danger-full-access')
    assert.equal(worker.session.policy, 'never')

    // Switching back to a narrower preset restores prompts.
    env.routerAgent.session.append('sandbox/mode', { mode: 'workspace-write' })
    env.routerAgent.session.append('approval/policy', { policy: 'ask' })
    env.coordinator.syncWorkerPermissions('work')
    assert.equal(worker.session.mode, 'workspace-write')
    assert.equal(worker.session.policy, 'ask')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('permission helpers normalize only known values', () => {
  assert.deepEqual(workerPermissionPolicy('danger-full-access'), { sandboxMode: 'danger-full-access', approvalPolicy: 'never' })
  assert.deepEqual(workerPermissionPolicy('read-only'), { sandboxMode: 'read-only', approvalPolicy: 'ask' })
  assert.equal(workerPermissionPolicy('bogus'), undefined)
  const session = makeSession('s', 'workspace-write', 'ask')
  const ctx = makeServices()
  assert.equal(effectiveSandboxMode(ctx, session), 'workspace-write')
  assert.equal(effectiveApprovalPolicy(ctx, session), 'ask')
  assert.equal(effectiveSandboxMode({}, session), undefined)
})
