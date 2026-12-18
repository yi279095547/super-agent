/**
 * Smoke test of the Host entry wiring: apply() with a fake Cordis context and
 * in-memory storage tables, then exercise the registered `/router` command and
 * tool conditions.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply, Config } from '../lib/index.js'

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

function makeCtx() {
  const tools = []
  const commands = []
  const listeners = []
  const cleanups = []
  const domain = {
    table: () => memoryTable(),
    close: async () => {},
  }
  const log = () => ({ info() {}, warn() {}, error() {} })
  const sections = []
  const ctx = {
    logger: log,
    systemPrompt: { section: section => { sections.push(section); return () => {} } },
    storageDomain: { open: async () => domain },
    effect: (execute, _label) => {
      const result = execute()
      if (typeof result === 'function') cleanups.push(result)
    },
    on: (event, handler) => { listeners.push({ event, handler }); return () => {} },
    get: () => undefined,
    agents: { list: () => [], get: () => undefined },
    tools: { register: (definition, options) => { tools.push({ definition, options }) } },
    commands: { register: definition => { commands.push(definition); return () => {} } },
  }
  return { ctx, tools, commands, listeners, cleanups, sections }
}

test('apply registers tools and the /router command without throwing', async () => {
  const root = await mkdtemp(join(tmpdir(), 'super-agent-wiring-'))
  const { ctx, tools, commands, sections } = makeCtx()
  try {
    const config = Config({ notifyDebounceMs: 0 })
    await apply(ctx, config)
    const names = tools.map(t => t.definition.name).sort()
    assert.deepEqual(names, [
      'router_info', 'router_update',
      'super_archive', 'super_cancel', 'super_dispatch', 'super_list', 'super_permission',
      'super_restore', 'super_send', 'super_status',
    ])
    assert.equal(commands.length, 1)
    assert.equal(commands[0].name, 'router')
    assert.equal(sections.length, 1)
    assert.equal(sections[0].name, 'super-agent:router-guidance')
    // Guidance is injected only for Router sessions; ordinary agents see an
    // empty section and nothing is interpolated.
    assert.equal(sections[0].interpolate, false)
    const guidance = sections[0].text({
      agent: { session: { id: 'session-ordinary', header: { cwd: root }, snapshotEvents: () => [] } },
    })
    assert.equal(guidance, '')

    // Empty workspace root, no router yet: list reports none.
    const agent = {
      session: { id: 'session-1', header: { cwd: root }, snapshotEvents: () => [], append() {} },
    }
    const result = await commands[0].handler({ agent, rawInput: 'list', signal: new AbortController().signal })
    assert.equal(result.kind, 'success')
    assert.match(result.text, /No routers/)
    // Binding works in place without a Session controller: it never creates
    // a replacement session.
    const created = await commands[0].handler({ agent, rawInput: 'new work', signal: new AbortController().signal })
    assert.equal(created.kind, 'success')
    assert.match(created.text, /is ready at/)
    assert.equal((await stat(join(root, 'work', 'tmp'))).isDirectory(), true)

    // A second session in the same workspace binds in place under a fresh id.
    const routerAgent = {
      session: { id: 'session-router', header: { cwd: root }, snapshotEvents: () => [], append() {} },
    }
    ctx.agents.list = () => []
    const adopted = await commands[0].handler({ agent: routerAgent, rawInput: 'new other', signal: new AbortController().signal })
    assert.equal(adopted.kind, 'success')
    assert.match(adopted.text, /is ready at/)

    // A session can own only one Router.
    const duplicate = await commands[0].handler({ agent: routerAgent, rawInput: 'new third', signal: new AbortController().signal })
    assert.equal(duplicate.kind, 'error')
    assert.match(duplicate.text, /already bound/)

    // /router update allowDirectExecution toggles the setting and the guidance
    // switches between the strict and the direct-execution text immediately.
    const strictGuidance = sections[0].text({ agent: routerAgent })
    assert.match(strictGuidance, /MUST become a Worker task/)
    assert.match(strictGuidance, /Never do the work yourself/)
    let updated = await commands[0].handler({ agent: routerAgent, rawInput: 'update allowDirectExecution true', signal: new AbortController().signal })
    assert.equal(updated.kind, 'success')
    assert.match(updated.text, /updated/)
    const directInfo = await commands[0].handler({ agent: routerAgent, rawInput: 'info', signal: new AbortController().signal })
    assert.equal(JSON.parse(directInfo.text).allowDirectExecution, true)
    const directGuidance = sections[0].text({ agent: routerAgent })
    assert.notEqual(directGuidance, strictGuidance)
    assert.match(directGuidance, /allowed to execute tools directly/)
    assert.equal(/Never do the work yourself/.test(directGuidance), false)
    updated = await commands[0].handler({ agent: routerAgent, rawInput: 'update allowDirectExecution false', signal: new AbortController().signal })
    assert.equal(updated.kind, 'success')
    const strictInfo = await commands[0].handler({ agent: routerAgent, rawInput: 'info', signal: new AbortController().signal })
    assert.equal(JSON.parse(strictInfo.text).allowDirectExecution, false)
    assert.equal(sections[0].text({ agent: routerAgent }), strictGuidance)
    updated = await commands[0].handler({ agent: routerAgent, rawInput: 'update allowDirectExecution maybe', signal: new AbortController().signal })
    assert.equal(updated.kind, 'error')
    assert.match(updated.text, /true or false/)

    // The "补充指令" (instructions) field is injected into the Router's system
    // prompt guidance so the settings value actually governs behavior. It is
    // re-evaluated at each assemble, so the update takes effect immediately.
    const instr = await commands[0].handler({
      agent: routerAgent, rawInput: 'update instructions Always reply in bullet points.', signal: new AbortController().signal,
    })
    assert.equal(instr.kind, 'success')
    const withInstr = sections[0].text({ agent: routerAgent })
    assert.match(withInstr, /Router-specific instructions/)
    assert.match(withInstr, /Always reply in bullet points/)
    // Clearing the field removes the injected section.
    await commands[0].handler({
      agent: routerAgent, rawInput: 'update instructions  ', signal: new AbortController().signal,
    })
    const cleared = sections[0].text({ agent: routerAgent })
    assert.equal(/Router-specific instructions/.test(cleared), false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('Host entry installs a Worker approval bridge that delegates other sessions', async () => {
  const { mkdtemp, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const root = await mkdtemp(join(tmpdir(), 'super-agent-wiring-'))
  const { ctx, listeners } = makeCtx()
  try {
    await apply(ctx, Config({ notifyDebounceMs: 0 }))
    const bridges = listeners.filter(entry => entry.event === 'approval/request')
    assert.equal(bridges.length, 1)
    const delegated = await bridges[0].handler(
      { agent: { session: { id: 'ordinary-session' } }, toolName: 'bash' },
      async () => 'unavailable',
    )
    assert.equal(delegated, 'unavailable')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
