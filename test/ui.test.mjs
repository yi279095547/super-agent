/**
 * Router management tests: shared Host operations, authenticated Fetch routes
 * and the browser plugin's pure helpers and registrations.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createCoordinator, CoordinatorError } from '../lib/coordinator.js'
import {
  createRouterFromSession,
  createRouterFromWorkspace,
  deleteRouterById,
  listRouters,
  normalizeRouterPatch,
  readSessionInfo,
  updateRouterById,
} from '../lib/management.js'
import { registerRoutes } from '../lib/routes.js'
import { createRouterActivator } from '../lib/activate.js'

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

function makeCoordinator(env) {
  const tables = new Map()
  return createCoordinator({
    ctx: env.ctx,
    domain: {
      table: name => {
        if (!tables.has(name)) tables.set(name, memoryTable())
        return tables.get(name)
      },
    },
    logger: { info() {}, warn() {}, error() {} },
    createWorker: async () => { throw new Error('not used') },
    resumeWorker: async () => undefined,
    resumeRouter: async () => undefined,
  })
}

/** Host-like fake with service lookup, sessions and workspace registry. */
function makeHost() {
  const liveAgents = new Map()
  const createdSessions = []
  const stored = new Map()
  const workspaceAttachments = []
  const workspaces = []
  const ctx = {
    agents: {
      get: id => liveAgents.get(id),
      list: () => [...liveAgents.values()],
    },
    get(name) {
      if (name === 'agents') return this.agents
      if (name === 'sessionController') return this.sessionController
      if (name === 'sessionQuery') return this.sessionQuery
      if (name === 'workspaceRegistry') return this.workspaceRegistry
      return undefined
    },
    sessionController: {
      async create(request) {
        const id = request.sessionId ?? `session-new-${createdSessions.length + 1}`
        const agent = {
          id,
          session: { id, header: { cwd: request.cwd, agentPreset: request.agentPreset }, snapshotEvents: () => [], append() {} },
          followups: [],
          followup(message) { this.followups.push(message) },
          async whenIdle() {},
          steer() {},
        }
        liveAgents.set(id, agent)
        createdSessions.push({ ...request, returnedSessionId: id })
        stored.set(id, { header: { cwd: request.cwd, agentPreset: request.agentPreset }, events: [] })
        return { sessionId: id, agentPreset: request.agentPreset }
      },
    },
    sessionQuery: {
      async readSession(id) {
        const saved = stored.get(id)
        if (saved === undefined) throw new Error('not found')
        return { session: saved.header, events: saved.events }
      },
      async listSessions() {
        return [...stored.entries()].map(([id, saved]) => ({ header: { id, ...saved.header }, live: liveAgents.has(id), persisted: true }))
      },
      async readTitleSnapshots(ids) {
        return ids.map(id => {
          const saved = stored.get(id)
          const title = saved?.title
          return title === undefined
            ? { sessionId: id, status: 'fulfilled', value: { session: saved.header } }
            : { sessionId: id, status: 'fulfilled', value: { session: saved.header, title: { title } } }
        })
      },
    },
    workspaceRegistry: {
      list: () => workspaces,
      get: id => workspaces.find(w => w.id === id),
      resolveByPath: path => workspaces.find(w => w.path === path),
    },
  }
  return { ctx, liveAgents, createdSessions, stored, workspaces, workspaceAttachments, env: { ctx } }
}

test('readSessionInfo reads cold sessions without resuming them', async () => {
  const host = makeHost()
  host.stored.set('s1', {
    header: { cwd: '/tmp/a', agentPreset: 'standard' },
    events: [{ type: 'turn/start' }],
  })
  host.stored.set('s2', {
    header: { cwd: '/tmp/a', agentPreset: 'standard' },
    events: [{ type: 'agent-preset/selected', data: { agentPreset: 'super-agent-router' } }],
  })
  const info = await readSessionInfo(host.ctx, 's1')
  assert.equal(info.cwd, '/tmp/a')
  assert.equal(info.preset, 'standard')
  assert.equal(info.blank, false)
  assert.equal(info.live, false)
  const adopted = await readSessionInfo(host.ctx, 's2')
  assert.equal(adopted.preset, 'super-agent-router')
  assert.equal(adopted.blank, true)
})

test('createRouterFromWorkspace uses workspace path, creates one session and Router dir', async () => {
  const host = makeHost()
  const root = await mkdtemp(join(tmpdir(), 'super-agent-ui-'))
  host.workspaces.push({ id: 'ws1', path: root, title: 'ws', sessionIds: [], attachSession: async id => { host.workspaceAttachments.push(id) } })
  try {
    const coordinator = makeCoordinator(host.env)
    const activator = createRouterActivator({ ctx: host.ctx, logger: {} })
    const result = await createRouterFromWorkspace({
      coordinator,
      ctx: host.ctx,
      logger: { info() {}, warn() {} },
      workspaceId: 'ws1',
      routerId: 'work',
      name: 'Work',
      scope: 'daily tasks',
      activator,
    })
    assert.equal(result.action, 'created')
    assert.equal(result.createdNewSession, true)
    assert.equal(result.record.workspaceRoot, root)
    assert.equal(result.record.routerDir, join(root, 'work'))
    assert.equal(result.record.name, 'Work')
    assert.equal(result.record.scope, 'daily tasks')
    assert.equal(host.ctx.agents.get(result.sessionId).session.header.agentPreset, 'super-agent-router')
    assert.equal(host.workspaceAttachments[0], result.sessionId)
    assert.equal((await stat(join(root, 'work', 'tmp'))).isDirectory(), true)
    // Duplicate Router id is rejected before creating another session.
    await assert.rejects(
      createRouterFromWorkspace({
        coordinator, ctx: host.ctx, logger: {}, workspaceId: 'ws1', routerId: 'work',
      }),
      error => error instanceof CoordinatorError && error.code === 'ROUTER_EXISTS',
    )
    assert.equal(host.createdSessions.length, 1)

    assert.equal(coordinator.tables.routers.get('work').allowDirectExecution, undefined)
    const patched = await updateRouterById(coordinator, 'work', {
      notifyMode: 'silent', name: 'Work 2', allowDirectExecution: true,
    })
    assert.equal(patched.name, 'Work 2')
    assert.equal(patched.notifyPolicy.mode, 'silent')
    assert.equal(patched.allowDirectExecution, true)
    assert.equal((await updateRouterById(coordinator, 'work', { allowDirectExecution: false })).allowDirectExecution, false)
    assert.equal(listRouters(coordinator, host.ctx)[0].routerId, 'work')
    assert.equal(listRouters(coordinator, host.ctx)[0].live, true)

    // A newly created Router session is labeled and woken once so it is not a
    // hidden blank session. Its records survive Router deletion; the worker
    // directory and Router directory are preserved.
    const createdAgent = host.ctx.agents.get(result.sessionId)
    assert.match(result.sessionId, /^session-new-/)
    assert.equal(createdAgent.followups.length, 1)
    const labeled = host.ctx.agents.get(result.sessionId)
    assert.equal(labeled.session.header.agentPreset, 'super-agent-router')
    const deleted = await deleteRouterById(coordinator, 'work')
    assert.equal(deleted.deleted, true)
    assert.equal(deleted.sessionId, result.sessionId)
    assert.equal(coordinator.tables.routers.get('work'), undefined)
    assert.equal(coordinator.routerBySession(result.sessionId), undefined)
    assert.equal((await stat(join(root, 'work', 'tmp'))).isDirectory(), true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('createRouterFromSession binds existing sessions in place without creating a new one', async () => {
  const host = makeHost()
  const root = await mkdtemp(join(tmpdir(), 'super-agent-ui-session-'))
  try {
    const coordinator = makeCoordinator(host.env)
    // Session already running the Router preset: adopted without a new session.
    host.ctx.sessionController.create = async (request) => {
      host.createdSessions.push({ ...request, returnedSessionId: request.sessionId ?? 'session-new-1' })
      return { sessionId: request.sessionId ?? 'session-new-1', agentPreset: request.agentPreset }
    }
    host.stored.set('router-session', {
      header: { cwd: root, agentPreset: 'super-agent-router' },
      events: [],
    })
    const adopted = await createRouterFromSession({
      coordinator, ctx: host.ctx, logger: {}, sessionId: 'router-session', routerId: 'work',
    })
    assert.equal(adopted.action, 'adopted')
    assert.equal(adopted.createdNewSession, false)
    assert.equal(adopted.record.sessionId, 'router-session')

    // Session with history: bound in place, with its preset preserved and
    // without creating a replacement session.
    const createCalls = host.createdSessions.length
    host.liveAgents.set('used', {
      id: 'used',
      session: { id: 'used', header: { cwd: root, agentPreset: 'standard' }, snapshotEvents: () => [{ type: 'turn/start' }] },
    })
    const created = await createRouterFromSession({
      coordinator, ctx: host.ctx, logger: {}, sessionId: 'used', routerId: 'daily',
    })
    assert.equal(created.action, 'adopted')
    assert.equal(created.createdNewSession, false)
    assert.equal(created.record.sessionId, 'used')
    assert.equal(created.record.agentPreset, 'standard')
    assert.equal(created.record.workspaceRoot, root)
    assert.equal(host.createdSessions.length, createCalls)
    assert.equal(created.record.routerDir, join(root, 'daily'))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('normalizeRouterPatch validates notify policy and debounce', () => {
  assert.deepEqual(normalizeRouterPatch({ name: '  A  ', notifyMode: 'attention-only' }), {
    name: 'A', notifyPolicy: { mode: 'attention-only' },
  })
  assert.deepEqual(normalizeRouterPatch({ allowDirectExecution: true }), { allowDirectExecution: true })
  assert.deepEqual(normalizeRouterPatch({ allowDirectExecution: false }), { allowDirectExecution: false })
  assert.deepEqual(normalizeRouterPatch({ syncWorkerModelWhileRunning: true }), { syncWorkerModelWhileRunning: true })
  assert.deepEqual(normalizeRouterPatch({ syncWorkerModelWhileRunning: false }), { syncWorkerModelWhileRunning: false })
  assert.throws(() => normalizeRouterPatch({ syncWorkerModelWhileRunning: 'yes' }), /syncWorkerModelWhileRunning/)
  assert.deepEqual(normalizeRouterPatch({}), {})
  assert.throws(() => normalizeRouterPatch({ allowDirectExecution: 'yes' }), /allowDirectExecution/)
  assert.throws(() => normalizeRouterPatch({ notifyMode: 'sometimes' }), /notifyMode/)
  assert.throws(() => normalizeRouterPatch({ notifyDebounceMs: -1 }), /notifyDebounceMs/)
  assert.throws(() => normalizeRouterPatch({ name: '   ' }), /name/)
})

test('registerRoutes registers authenticated fetch routes and serves router JSON', async () => {
  const host = makeHost()
  const root = await mkdtemp(join(tmpdir(), 'super-agent-ui-routes-'))
  host.workspaces.push({ id: 'ws1', path: root, title: 'ws', sessionIds: [], attachSession: async () => {} })
  try {
    const coordinator = makeCoordinator(host.env)
    const routes = new Map()
    host.ctx.inject = (names, callback) => {
      assert.deepEqual(names, ['connection'])
      callback({
        connection: {
          fetch: {
            register(route) { routes.set(route.path, route); return async () => {} },
          },
        },
        effect: execute => execute(),
      })
    }
    registerRoutes(host.ctx, { coordinator, logger: { warn() {} } })
    assert.deepEqual([...routes.keys()].sort(), [
      '/api/super-agent/router',
      '/api/super-agent/routers',
      '/api/super-agent/session',
      '/api/super-agent/sessions',
      '/api/super-agent/settings',
    ])
    const routers = routes.get('/api/super-agent/routers')
    let response = await routers.fetch(new Request('http://x/api/super-agent/routers', { method: 'GET' }))
    assert.equal(response.status, 200)
    assert.deepEqual((await response.json()).routers, [])

    const create = routes.get('/api/super-agent/router')
    response = await create.fetch(new Request('http://x/api/super-agent/router', {
      method: 'POST',
      body: JSON.stringify({ routerId: 'work', workspaceId: 'ws1', name: 'Work' }),
    }))
    assert.equal(response.status, 200)
    const body = await response.json()
    assert.equal(body.createdNewSession, true)
    assert.equal(body.router.routerId, 'work')

    response = await create.fetch(new Request('http://x/api/super-agent/router', {
      method: 'POST', body: JSON.stringify({ routerId: 'Bad_ID', workspaceId: 'ws1' }),
    }))
    assert.equal(response.status, 400)
    assert.equal((await response.json()).error.code, 'INVALID_ROUTER_ID')

    response = await create.fetch(new Request('http://x/api/super-agent/router', {
      method: 'PATCH', body: JSON.stringify({ routerId: 'work', notifyMode: 'silent', allowDirectExecution: true }),
    }))
    assert.equal(response.status, 200)
    const patchedBody = await response.json()
    assert.equal(patchedBody.router.notifyPolicy.mode, 'silent')
    assert.equal(patchedBody.router.allowDirectExecution, true)
    assert.equal(patchedBody.router.syncWorkerModelWhileRunning, false)
    response = await create.fetch(new Request('http://x/api/super-agent/router', {
      method: 'PATCH', body: JSON.stringify({ routerId: 'work', allowDirectExecution: false, syncWorkerModelWhileRunning: true }),
    }))
    assert.equal(response.status, 200)
    const patchedSync = await response.json()
    assert.equal(patchedSync.router.allowDirectExecution, false)
    assert.equal(patchedSync.router.syncWorkerModelWhileRunning, true)
    response = await create.fetch(new Request('http://x/api/super-agent/router', {
      method: 'PATCH', body: JSON.stringify({ routerId: 'work', syncWorkerModelWhileRunning: 'yes' }),
    }))
    assert.equal(response.status, 400)
    response = await create.fetch(new Request('http://x/api/super-agent/router', {
      method: 'PATCH', body: JSON.stringify({ routerId: 'work', allowDirectExecution: 'yes' }),
    }))
    assert.equal(response.status, 400)

    response = await create.fetch(new Request('http://x/api/super-agent/router', {
      method: 'PATCH', body: JSON.stringify({ routerId: 'missing', name: 'X' }),
    }))
    assert.equal(response.status, 404)

    response = await create.fetch(new Request('http://x/api/super-agent/router', {
      method: 'DELETE', body: JSON.stringify({ routerId: 'work' }),
    }))
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), {
      deleted: true, routerId: 'work', sessionId: body.router.sessionId,
    })
    response = await create.fetch(new Request('http://x/api/super-agent/router', {
      method: 'DELETE', body: JSON.stringify({ routerId: 'work' }),
    }))
    assert.equal(response.status, 404)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('sessions route lists bindable sessions with titles and marks bound Routers', async () => {
  const host = makeHost()
  const root = await mkdtemp(join(tmpdir(), 'super-agent-ui-sessions-'))
  try {
    host.stored.set('s1', {
      header: { cwd: root, agentPreset: 'super-agent-router' },
      events: [{ type: 'turn/start', data: { turn: 1 } }],
      title: '普通对话',
    })
    host.stored.set('s2', { header: { cwd: root, agentPreset: 'super-agent-router', origin: 'subagent' }, events: [] })
    // Main sessions owned by a Workspace are bindable; sessions outside every
    // Workspace (internal review jobs), subagent children, archived sessions and
    // blank sessions hidden by the sidebar are not.
    host.stored.set('s3', { header: { cwd: root, agentPreset: 'standard' }, events: [], title: '内部任务' })
    host.stored.set('blank', { header: { cwd: root, agentPreset: 'standard' }, events: [], title: '空白会话' })
    host.stored.set('archived', { header: { cwd: root, agentPreset: 'standard' }, events: [], title: '已归档' })
    host.liveAgents.set('s1', {
      id: 's1',
      session: {
        id: 's1',
        header: { cwd: root, agentPreset: 'super-agent-router' },
        snapshotEvents: () => [{ type: 'turn/start', data: { turn: 1 } }],
      },
    })
    host.ctx.workspaceRegistry.archivedSessionIds = ['archived']
    host.workspaces.push({
      id: 'ws1', path: root, title: 'ws', sessionIds: ['s1', 's2', 's3', 'blank', 'archived'], attachSession: async () => {},
    })
    const coordinator = makeCoordinator(host.env)
    const routes = new Map()
    host.ctx.inject = (names, callback) => {
      callback({
        connection: { fetch: { register(route) { routes.set(route.path, route); return async () => {} } } },
        effect: execute => execute(),
      })
    }
    registerRoutes(host.ctx, { coordinator, logger: { warn() {} } })
    let response = await routes.get('/api/super-agent/sessions').fetch(
      new Request('http://x/api/super-agent/sessions', { method: 'GET' }),
    )
    assert.equal(response.status, 200)
    let body = await response.json()
    assert.deepEqual(body.sessions.map(session => session.sessionId), ['s1'])
    assert.equal(body.sessions[0].title, '普通对话')
    assert.equal(body.sessions[0].live, true)
    assert.equal(body.sessions[0].routerId, undefined)

    // Bind s1 as a Router; the list must then mark it.
    const create = routes.get('/api/super-agent/router')
    const created = await create.fetch(new Request('http://x/api/super-agent/router', {
      method: 'POST', body: JSON.stringify({ sessionId: 's1', routerId: 's1-router' }),
    }))
    assert.equal(created.status, 200)
    assert.equal((await created.json()).createdNewSession, false)
    response = await routes.get('/api/super-agent/sessions').fetch(
      new Request('http://x/api/super-agent/sessions', { method: 'GET' }),
    )
    body = await response.json()
    assert.equal(body.sessions[0].routerId, 's1-router')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('settings route reads and validates the sidebar entry mode', async () => {
  const host = makeHost()
  const coordinator = makeCoordinator(host.env)
  const routes = new Map()
  host.ctx.inject = (names, callback) => {
    callback({
      connection: { fetch: { register(route) { routes.set(route.path, route); return async () => {} } } },
      effect: execute => execute(),
    })
  }
  registerRoutes(host.ctx, { coordinator, logger: { warn() {} } })
  const settings = routes.get('/api/super-agent/settings')
  let response = await settings.fetch(new Request('http://x/api/super-agent/settings', { method: 'GET' }))
  assert.equal(response.status, 200)
  assert.deepEqual((await response.json()).settings, { sidebarEntry: 'auto' })
  response = await settings.fetch(new Request('http://x/api/super-agent/settings', {
    method: 'PATCH', body: JSON.stringify({ sidebarEntry: 'hidden' }),
  }))
  assert.equal(response.status, 400)
  response = await settings.fetch(new Request('http://x/api/super-agent/settings', {
    method: 'PATCH', body: JSON.stringify({ sidebarEntry: 'hide' }),
  }))
  assert.equal(response.status, 200)
  assert.deepEqual((await response.json()).settings, { sidebarEntry: 'hide' })
})

test('client plugin registers a session menu entry and a settings section', async () => {
  const source = await readFile(new URL('../client.js', import.meta.url), 'utf8')
  let registration
  const previousWindow = globalThis.window
  globalThis.window = { __ModuleLoader__: { load(entry) { registration = entry } } }
  try {
    new Function(source)()
  } finally {
    globalThis.window = previousWindow
  }
  assert.equal(registration.id, 'dsh-super-agent')
  const fakeReact = {
    createElement: (...args) => ({ args }),
    Fragment: 'fragment',
    useState: value => [value, () => {}],
    useEffect: () => {},
    useRef: value => ({ current: value }),
  }
  const plugin = registration.factory(name => {
    assert.equal(name, 'react')
    return fakeReact
  })
  assert.deepEqual(plugin.inject, ['slots', 'locale'])
  assert.equal(plugin._internal.NS, 'superAgentUi')
  assert.equal(plugin._internal.routerIdError('work'), null)
  assert.equal(plugin._internal.routerIdError('Work'), 'routerIdInvalid')
  assert.equal(plugin._internal.routerIdError(''), 'required')
  const firstId = plugin._internal.emptyDraft().routerId
  const secondId = plugin._internal.emptyDraft().routerId
  assert.notEqual(firstId, secondId)
  assert.match(firstId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
  assert.deepEqual(plugin._internal.payloadFromDraft({
    routerId: ' work ', name: ' Named ', scope: 's', instructions: 'i', notifyMode: 'silent',
    allowDirectExecution: true, syncWorkerModelWhileRunning: true,
  }, true), {
    routerId: 'work', name: 'Named', scope: 's', instructions: 'i', notifyMode: 'silent',
    allowDirectExecution: true, syncWorkerModelWhileRunning: true,
  })
  // The direct-execution flag defaults to false and round-trips from the record.
  assert.equal(plugin._internal.emptyDraft().allowDirectExecution, false)
  // Live model switching is off by default and round-trips from the record.
  assert.equal(plugin._internal.emptyDraft().syncWorkerModelWhileRunning, false)
  assert.equal(plugin._internal.draftFromRouter({}).syncWorkerModelWhileRunning, false)
  assert.equal(plugin._internal.draftFromRouter({ syncWorkerModelWhileRunning: true }).syncWorkerModelWhileRunning, true)
  assert.equal(plugin._internal.payloadFromDraft({ name: 'x' }, false).syncWorkerModelWhileRunning, false)
  assert.equal(plugin._internal.draftFromRouter({ notifyPolicy: { mode: 'silent' } }).notifyMode, 'silent')
  assert.equal(plugin._internal.draftFromRouter({}).allowDirectExecution, false)
  assert.equal(plugin._internal.draftFromRouter({ allowDirectExecution: true }).allowDirectExecution, true)
  assert.equal(plugin._internal.payloadFromDraft({ name: 'x' }, false).allowDirectExecution, false)
  assert.equal(plugin._internal.messageOf({ error: { message: 'bad' } }), 'bad')
  assert.equal(plugin._internal.messageOf({ message: 'also bad' }), 'also bad')
  assert.equal(plugin._internal.messageOf('plain'), 'plain')
  assert.equal(plugin._internal.sidebarEntryVisible({ sidebarEntry: 'auto' }, []), false)
  assert.equal(plugin._internal.sidebarEntryVisible({ sidebarEntry: 'auto' }, [{ routerId: 'a' }]), true)
  assert.equal(plugin._internal.sidebarEntryVisible({ sidebarEntry: 'show' }, []), true)
  assert.equal(plugin._internal.sidebarEntryVisible({ sidebarEntry: 'hide' }, [{ routerId: 'a' }]), false)

  // Apply with fake slot/menu services: one section plus its icon, one
  // overlay dialog, and one session context-menu contribution.
  const sections = []
  const overlays = []
  const menus = []
  const locales = []
  const ctx = {
    effect: execute => execute(),
    locale: {
      register: (ns, dictionaries) => { locales.push({ ns, dictionaries }); return () => {} },
      bind: () => key => key,
    },
    slots: {
      inject(key, callback) {
        if (key === 'settings.section') {
          callback()
          sections.push(key)
        } else if (key === 'settings.section.icon') {
          callback()
        } else if (key === 'shell.overlay') {
          callback()
          overlays.push(key)
        }
        return () => {}
      },
      register(definition) {
        if (definition.name === 'settings.section') sections.push(definition)
        if (definition.name === 'settings.section.icon') sections.push(definition)
        if (definition.name === 'shell.overlay') overlays.push(definition)
        return () => {}
      },
    },
    inject(names, callback) {
      if (names.length === 1 && names[0] === 'layout') {
        callback({ layout: { selectPanel() {} } })
        return
      }
      assert.deepEqual(names, ['contextMenus'])
      callback({
        effect: execute => execute(),
        contextMenus: {
          register(contribution) { menus.push(contribution); return () => {} },
        },
      })
    },
  }
  plugin.apply(ctx)
  assert.equal(locales.length, 1)
  assert.equal(locales[0].ns, 'superAgentUi')
  assert.ok(locales[0].dictionaries.zh && locales[0].dictionaries.en)
  assert.ok(sections.some(section => section && section.name === 'settings.section' && section.id === 'super-agent-routers'))
  assert.ok(sections.some(section => section && section.name === 'settings.section.icon' && section.id === 'super-agent-routers'))
  assert.ok(overlays.some(entry => entry && entry.name === 'shell.overlay' && entry.id === 'super-agent-router-dialog'))
  assert.equal(menus.length, 1)
  assert.equal(menus[0].target, 'session')
  const actions = menus[0].resolve({ sessionId: 's1', displayTitle: 'T' })
  assert.equal(actions.length, 1)
  assert.equal(actions[0].id, 'super-agent-router')
  assert.equal(actions[0].label, 'menuLabel')
  assert.equal(typeof actions[0].run, 'function')
  assert.equal(locales[0].dictionaries.zh.menuLabel, '设置 Router')
  assert.match(locales[0].dictionaries.zh.allowDirectExecution, /允许 Router 直接执行任务/)
  assert.match(locales[0].dictionaries.en.allowDirectExecution, /Allow Router to execute tasks directly/)
  assert.equal(typeof locales[0].dictionaries.zh.allowDirectExecutionHint, 'string')
  assert.equal(typeof locales[0].dictionaries.en.allowDirectExecutionHint, 'string')
})

function makeFakeReact() {
  return {
    Fragment: 'fragment',
    createElement(type, props, ...children) {
      return { type, props: props || {}, children: children.flat(Infinity).filter(child => child !== null && child !== undefined && child !== false) }
    },
    useState(initial) {
      return [typeof initial === 'function' ? initial() : initial, () => {}]
    },
    useEffect() {},
    useRef(value) { return { current: value } },
  }
}

/** Walk a rendered element tree, invoking function components, to find crashes. */
function walk(node, seen = new Set()) {
  if (node === null || node === undefined || node === false) return
  if (Array.isArray(node)) { for (const child of node) walk(child, seen); return }
  if (typeof node !== 'object') return
  if (typeof node.type === 'function') {
    const component = node.type
    const key = component
    // Avoid infinite recursion; components here render finite trees.
    const rendered = component(Object.assign({}, node.props, { children: node.children }))
    walk(rendered, seen)
    return
  }
  if (node.type === 'fragment') { walk(node.children, seen); return }
  walk(node.children, seen)
}

test('settings section and session dialog render with their injected props', async () => {
  const source = await readFile(new URL('../client.js', import.meta.url), 'utf8')
  let registration
  const previousWindow = globalThis.window
  globalThis.window = { __ModuleLoader__: { load(entry) { registration = entry } } }
  try { new Function(source)() } finally { globalThis.window = previousWindow }

  const fakeReact = makeFakeReact()
  const plugin = registration.factory(() => fakeReact)
  const captured = { sections: [], overlays: [] }
  const ctx = {
    effect: execute => execute(),
    locale: {
      register: () => () => {},
      bind: () => key => key,
    },
    slots: {
      inject(key, callback) {
        callback()
        return () => {}
      },
      register(definition, component) {
        if (definition.name === 'settings.section') captured.sections.push({ definition, component })
        if (definition.name === 'shell.overlay') captured.overlays.push({ definition, component })
        return () => {}
      },
    },
  }
  plugin.apply(ctx)
  assert.equal(captured.sections.length, 1)
  assert.equal(captured.overlays.length, 1)

  const face = captured.sections[0].definition.inject()
  const sectionProps = Object.assign({}, face, {
    t: key => key,
    useRouters: () => ({ status: 'ready', error: null, refreshing: false, workspaces: [], routers: [] }),
  })
  walk(fakeReact.createElement(captured.sections[0].component, sectionProps))

  const modalFace = captured.overlays[0].definition.inject()
  walk(fakeReact.createElement(captured.overlays[0].component, Object.assign({}, modalFace, {
    t: key => key, useDialog: () => ({ sessionId: null }),
  })))
  walk(fakeReact.createElement(captured.overlays[0].component, Object.assign({}, modalFace, {
    t: key => key, useDialog: () => ({ sessionId: 'session-1' }),
  })))
})

test('client syncs the main sidebar entry with the sidebarEntry setting and Router count', async () => {
  const source = await readFile(new URL('../client.js', import.meta.url), 'utf8')
  let registration
  const previousWindow = globalThis.window
  const previousFetch = globalThis.fetch
  globalThis.window = { __ModuleLoader__: { load(entry) { registration = entry } } }
  try { new Function(source)() } finally { globalThis.window = previousWindow }
  const fakeReact = makeFakeReact()
  const plugin = registration.factory(() => fakeReact)

  const registrations = []
  let routers = []
  let settings = { sidebarEntry: 'auto' }
  globalThis.fetch = async (url) => {
    const path = String(url)
    if (path.includes('/api/super-agent/routers')) {
      return new Response(JSON.stringify({ routers, workspaces: [], settings }), { status: 200 })
    }
    if (path.includes('/api/super-agent/sessions')) {
      return new Response(JSON.stringify({ sessions: [] }), { status: 200 })
    }
    return new Response('{}', { status: 200 })
  }
  const disposed = []
  const selectedPanels = []
  const ctx = {
    effect: execute => execute(),
    get: () => undefined,
    layout: { selectPanel(panel) { selectedPanels.push(panel) } },
    inject(names, callback) {
      if (names.length === 1 && names[0] === 'layout') callback({ layout: ctx.layout })
    },
    locale: { register: () => () => {}, bind: () => key => key },
    slots: {
      inject(key, callback) {
        callback()
        if (key === 'main' || key === 'sidebar.panellist') {
          return () => { disposed.push(key) }
        }
        return () => {}
      },
      register(definition, component) {
        registrations.push({ name: definition.name, definition, component })
        return () => {}
      },
    },
  }
  try {
    plugin.apply(ctx)
    const mainRegs = () => registrations.filter(r => r.name === 'main' && r.definition.key === 'super-agent-routers')
    const panelRegs = () => registrations.filter(r => r.name === 'sidebar.panellist' && r.definition.id === 'super-agent-routers')
    assert.equal(mainRegs().length, 0)
    assert.equal(panelRegs().length, 0)

    // The face is reachable through the settings section injector.
    const section = registrations.find(r => r.name === 'settings.section')
    const face = section.definition.inject()
    routers = [{ routerId: 'work' }]
    await face.refresh()
    assert.equal(mainRegs().length, 1)
    assert.equal(panelRegs().length, 1)

    // The sidebar page has a back action and separates existing Routers,
    // creation and binding into tabs instead of one long scrolling form.
    const page = mainRegs()[0].component
    const pageProps = Object.assign({}, face, {
      t: key => key,
      useRouters: () => ({ status: 'ready', error: null, refreshing: false, workspaces: [], routers, sessions: [] }),
    })
    const tree = page(pageProps)
    const nodes = []
    const collect = node => {
      if (node === null || node === undefined || node === false) return
      if (Array.isArray(node)) { node.forEach(collect); return }
      if (typeof node !== 'object') return
      nodes.push(node)
      collect(node.children)
    }
    collect(tree)
    const textOf = node => {
      if (node === null || node === undefined || node === false) return ''
      if (typeof node === 'string') return node
      if (Array.isArray(node)) return node.map(textOf).join('')
      if (typeof node !== 'object') return ''
      return textOf(node.children)
    }
    const buttons = nodes.filter(node => node.type === 'button')
    const labels = buttons.map(textOf)
    assert.ok(labels.includes('backToSession'))
    assert.ok(labels.includes('tabRouters'))
    assert.ok(labels.includes('tabCreate'))
    assert.ok(labels.includes('tabBind'))
    const tabs = buttons.filter(button => button.props.role === 'tab')
    assert.equal(tabs.length, 3)
    assert.equal(tabs[0].props['aria-selected'], 'true')
    assert.equal(tabs.filter(tab => tab.props['aria-selected'] === 'true').length, 1)
    const back = buttons.find(button => textOf(button) === 'backToSession')
    back.props.onClick()
    assert.deepEqual(selectedPanels, [null])

    // 'hide' removes both; the auto rule stops showing once Routers disappear.
    settings = { sidebarEntry: 'hide' }
    await face.refresh()
    assert.equal(mainRegs().length, 1)
    assert.deepEqual(disposed.sort(), ['main', 'sidebar.panellist'])
    settings = { sidebarEntry: 'show' }
    await face.refresh()
    assert.equal(mainRegs().length, 2)
    assert.equal(panelRegs().length, 2)
  } finally {
    globalThis.fetch = previousFetch
  }
})


test('Router view includes compact task rows the Router card can expand', async () => {
  const host = makeHost()
  const root = await mkdtemp(join(tmpdir(), 'super-agent-ui-tasks-'))
  try {
    const coordinator = makeCoordinator(host.env)
    const router = await coordinator.registerRouterRecord({ routerId: 'work', name: 'Work', sessionId: 'router-1', workspaceRoot: root })
    host.liveAgents.set('worker-1', {
      id: 'worker-1',
      session: { id: 'worker-1', header: { cwd: join(root, 'work') }, snapshotEvents: () => [] },
      status: 'running',
    })
    const first = (await coordinator.createTask(router, { title: 'Build report', brief: 'x' })).task
    coordinator.tables.tasks.put(first.taskId, {
      ...first, status: 'running', workerSessionId: 'worker-1',
      result: { summary: 'partial' }, updatedAt: 100,
    })
    const second = (await coordinator.createTask(router, { title: 'Old task', brief: 'y' })).task
    coordinator.tables.tasks.put(second.taskId, {
      ...second, status: 'done', workerSessionId: 'worker-2', updatedAt: 200,
      result: { summary: 'finished' },
    })
    const view = listRouters(coordinator, host.ctx)[0]
    assert.equal(view.activeTaskCount, 1)
    assert.equal(view.taskCount, 2)
    assert.equal(view.tasks.length, 2)
    // Newest task first; status, worker session and liveness are present.
    assert.equal(view.tasks[0].title, 'Old task')
    assert.equal(view.tasks[0].status, 'done')
    assert.equal(view.tasks[0].workerSessionId, 'worker-2')
    assert.equal(view.tasks[0].workerLive, false)
    assert.equal(view.tasks[0].summary, 'finished')
    assert.equal(view.tasks[1].title, 'Build report')
    assert.equal(view.tasks[1].status, 'running')
    assert.equal(view.tasks[1].workerLive, true)
    // Lossless JSON.
    assert.deepEqual(JSON.parse(JSON.stringify(view)), view)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('client exposes task status labels and RouterCard renders the expandable task list', async () => {
  const source = await readFile(new URL('../client.js', import.meta.url), 'utf8')
  let registration
  const previousWindow = globalThis.window
  globalThis.window = { __ModuleLoader__: { load(entry) { registration = entry } } }
  try { new Function(source)() } finally { globalThis.window = previousWindow }
  const plugin = registration.factory(() => makeFakeReact())
  assert.equal(plugin._internal.taskStatusKey('running'), 'statusRunning')
  assert.equal(plugin._internal.taskStatusKey('waiting_input'), 'statusWaitingInput')
  assert.equal(plugin._internal.taskStatusKey('unknown'), 'statusQueued')
  assert.equal(plugin._internal.taskStatusLabel(key => key, 'done'), 'statusDone')

  // RouterCard's fifth useState call is the task-list expansion flag.
  let calls = 0
  const expandedReact = {
    Fragment: 'fragment',
    createElement(type, props, ...children) {
      return { type, props: props || {}, children: children.flat(Infinity).filter(child => child != null && child !== false) }
    },
    useState(initial) {
      calls += 1
      return [calls === 5 ? true : (typeof initial === 'function' ? initial() : initial), () => {}]
    },
    useEffect() {},
    useRef(value) { return { current: value } },
  }
  const expandedPlugin = registration.factory(() => expandedReact)
  const router = {
    routerId: 'work', name: 'Work', live: true, activeTaskCount: 1, taskCount: 2,
    tasks: [
      { taskId: 't1', title: 'Build report', status: 'running', workerSessionId: 'worker-1', workerLive: true },
      { taskId: 't2', title: 'Old task', status: 'failed', error: 'boom', workerSessionId: 'worker-2', workerLive: false },
    ],
  }
  calls = 0
  const tree = expandedPlugin._internal.RouterCard({ t: key => key, router: router })
  const nodes = []
  const collect = node => {
    if (node == null || node === false) return
    if (Array.isArray(node)) { node.forEach(collect); return }
    if (typeof node !== 'object') return
    nodes.push(node)
    collect(node.children)
  }
  collect(tree)
  const textOf = node => {
    if (node == null || node === false) return ''
    if (typeof node === 'string') return node
    if (Array.isArray(node)) return node.map(textOf).join('')
    if (typeof node !== 'object') return ''
    return textOf(node.children)
  }
  const allText = nodes.map(textOf).join(' ')
  assert.match(allText, /Build report/)
  assert.match(allText, /statusRunning/)
  assert.match(allText, /statusFailed/)
  assert.match(allText, /Old task/)
  assert.match(allText, /taskWorkerLive/)
  assert.match(allText, /taskWorkerOffline/)
  const toggle = nodes.find(node => node.type === 'button' && node.props.className === 'dsh-sa-task-toggle')
  assert.equal(toggle.props['aria-expanded'], true)
})
