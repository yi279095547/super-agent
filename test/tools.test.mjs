/**
 * Model-facing tool output tests: super_* task views must be lossless JSON even
 * when the stored task record has optional fields that are undefined.
 */
import test from 'node:test'
import assert from 'node:assert/strict'

/** Assert every reachable object property is defined, so the value is lossless JSON. */
function assertLossless(value, path = '$') {
  if (value === null || typeof value !== 'object') return
  for (const [key, entry] of Object.entries(value)) {
    assert.notEqual(entry, undefined, `${path}.${key} must not be undefined`)
    if (Array.isArray(entry)) {
      entry.forEach((item, index) => assertLossless(item, `${path}.${key}[${index}]`))
    } else if (entry !== null && typeof entry === 'object') {
      assertLossless(entry, `${path}.${key}`)
    }
  }
}

test('taskView only includes defined fields and survives a JSON round-trip', async () => {
  const { taskView } = await import('../lib/tools.js')
  const sparse = {
    taskId: 'task_1',
    title: 'Fix tests',
    status: 'queued',
    archivedFrom: undefined,
    workerSessionId: undefined,
    workerCwd: '/w/task_1',
    result: undefined,
    error: undefined,
    updatedAt: 1,
  }
  const view = taskView(sparse)
  assert.deepEqual(Object.keys(view).sort(), ['status', 'taskId', 'title', 'updatedAt', 'workerCwd'])
  assert.equal('archivedFrom' in view, false)
  assert.equal('result' in view, false)
  assert.equal('error' in view, false)
  assert.equal(JSON.stringify(view), JSON.stringify(JSON.parse(JSON.stringify(view))))

  const finished = {
    taskId: 'task_2',
    title: 'Done',
    status: 'done',
    result: { summary: 'ok', workerSessionId: undefined, artifacts: undefined },
    error: undefined,
    updatedAt: 2,
  }
  const done = taskView(finished)
  assert.deepEqual(done.result, { summary: 'ok' })
  assert.equal('error' in done, false)
  // Every value reachable from the view is a lossless JSON value: no undefined.
  const stack = [done]
  while (stack.length > 0) {
    const value = stack.pop()
    if (value === null || typeof value !== 'object') continue
    for (const entry of Object.values(value)) {
      assert.notEqual(entry, undefined)
      if (entry !== null && typeof entry === 'object') stack.push(entry)
    }
  }
})

test('super_* tools accept a Router with allowDirectExecution and expose it via router_update', async () => {
  const { mkdtemp, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { createCoordinator } = await import('../lib/coordinator.js')
  const { routerView } = await import('../lib/management.js')
  const { registerTools, registerRouterTools } = await import('../lib/tools.js')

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

  const tables = new Map()
  const routerAgent = { id: 'router-1', session: { id: 'router-1' } }
  const ctx = {
    tools: { register: () => {} },
    agents: { get: id => (id === 'router-1' ? routerAgent : undefined), list: () => [routerAgent] },
  }
  const coordinator = createCoordinator({
    ctx,
    domain: { table: name => { if (!tables.has(name)) tables.set(name, memoryTable()); return tables.get(name) } },
    logger: { info() {}, warn() {}, error() {} },
    createWorker: async () => { throw new Error('not used') },
    resumeWorker: async () => undefined,
    resumeRouter: async () => undefined,
  })
  const root = await mkdtemp(join(tmpdir(), 'super-agent-tools-'))
  try {
    const router = await coordinator.registerRouterRecord({
      routerId: 'work', name: 'Work', sessionId: 'router-1', workspaceRoot: root,
    })
    assert.equal(router.allowDirectExecution, undefined)
    const registered = new Map()
    ctx.tools.register = (definition, options) => { registered.set(definition.name, { definition, options }) }
    registerTools(ctx, coordinator)
    registerRouterTools(ctx, coordinator)

    const update = registered.get('router_update')
    const result = await update.definition.execute({ allowDirectExecution: true }, { agent: routerAgent })
    assert.equal(result.allowDirectExecution, true)
    assert.equal(coordinator.tables.routers.get('work').allowDirectExecution, true)
    const back = await update.definition.execute({ allowDirectExecution: false }, { agent: routerAgent })
    assert.equal(back.allowDirectExecution, false)

    const info = await registered.get('router_info').definition.execute({}, { agent: routerAgent })
    assert.equal(info.allowDirectExecution, false)
    // Router records have optional zod fields that materialize as undefined;
    // router tool output must still be lossless JSON.
    assertLossless(info)
    assertLossless(result)
    await registered.get('router_update').definition.execute({ allowDirectExecution: true }, { agent: routerAgent })
    const updated = await registered.get('router_update').definition.execute(
      { syncWorkerModelWhileRunning: true }, { agent: routerAgent },
    )
    assert.equal(updated.syncWorkerModelWhileRunning, true)
    const infoDirect = await registered.get('router_info').definition.execute({}, { agent: routerAgent })
    assert.equal(infoDirect.allowDirectExecution, true)
    assertLossless(infoDirect)
    assertLossless(result)
    assert.equal(routerView(coordinator, ctx, coordinator.tables.routers.get('work')).allowDirectExecution, true)
    assertLossless(routerView(coordinator, ctx, coordinator.tables.routers.get('work')))

    // A queued task with undefined optional fields renders lossless JSON.
    const { task } = await coordinator.createTask(coordinator.tables.routers.get('work'), { title: 'T', brief: 'B' })
    const list = await registered.get('super_list').definition.execute({ includeFinished: true }, { agent: routerAgent })
    assert.equal(Array.isArray(list), true)
    assert.equal(list.length, 1)
    assert.deepEqual(JSON.parse(JSON.stringify(list)), list)
    for (const entry of list) {
      for (const key of Object.keys(entry)) assert.notEqual(entry[key], undefined)
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('every super_* tool returns lossless JSON for a live task lifecycle', async () => {
  const { mkdtemp, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { createCoordinator } = await import('../lib/coordinator.js')
  const { registerTools } = await import('../lib/tools.js')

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

  const tables = new Map()
  const routerAgent = { id: 'router-1', session: { id: 'router-1' }, options: {} }
  const agents = new Map([['router-1', routerAgent]])
  const ctx = {
    tools: { register: () => {} },
    agents: { get: id => agents.get(id), list: () => [...agents.values()] },
  }
  let workerCount = 0
  const coordinator = createCoordinator({
    ctx,
    domain: { table: name => { if (!tables.has(name)) tables.set(name, memoryTable()); return tables.get(name) } },
    logger: { info() {}, warn() {}, error() {} },
    createWorker: async () => {
      workerCount += 1
      const id = `worker-${workerCount}`
      const agent = {
        id, session: { id }, status: 'idle',
        followup() {}, steer() {}, cancel() {},
      }
      agents.set(id, agent)
      return { agent, dispose: async () => {} }
    },
    resumeWorker: async () => undefined,
    resumeRouter: async () => undefined,
  })
  const root = await mkdtemp(join(tmpdir(), 'super-agent-tools-'))
  try {
    await coordinator.registerRouterRecord({ routerId: 'work', name: 'Work', sessionId: 'router-1', workspaceRoot: root })
    const registered = new Map()
    ctx.tools.register = (definition, options) => { registered.set(definition.name, { definition, options }) }
    registerTools(ctx, coordinator)
    const execute = async (name, args) => {
      const value = await registered.get(name).definition.execute(args, {
        agent: routerAgent, signal: new AbortController().signal,
      })
      assertLossless(value, name)
      assert.deepEqual(JSON.parse(JSON.stringify(value)), value, `${name} must survive a JSON round-trip`)
      return value
    }

    const dispatched = await execute('super_dispatch', { title: 'T', brief: 'B' })
    assert.equal(dispatched.status, 'running')
    await execute('super_list', { includeFinished: true })
    await execute('super_status', { taskId: dispatched.taskId })
    await execute('super_send', { taskId: dispatched.taskId, message: 'carry on' })
    await execute('super_cancel', { taskId: dispatched.taskId })
    await execute('super_archive', { taskId: dispatched.taskId })
    await execute('super_restore', { taskId: dispatched.taskId })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
