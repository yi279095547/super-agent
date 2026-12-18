/**
 * Router tool boundary tests: Router sessions may coordinate Workers and may
 * never execute workspace tools themselves.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createRouterToolPolicy, ROUTER_ALLOWED_TOOLS } from '../lib/router-policy.js'

function makePolicy() {
  const routers = new Map()
  const coordinator = {
    routerBySession: sessionId => routers.get(sessionId),
  }
  const lifts = []
  const restrictCalls = []
  const tools = {
    definitions: agent => [
      { name: 'bash' },
      { name: 'read' },
      { name: 'write' },
      { name: 'super_dispatch' },
      { name: 'super_list' },
      { name: 'ask_user_question' },
    ],
    restrict: options => {
      restrictCalls.push(options)
      const lift = () => { lifts.push(options) }
      return lift
    },
  }
  const ctx = { tools }
  const policy = createRouterToolPolicy({ ctx, coordinator, logger: { warn() {} } })
  return { policy, coordinator, routers, tools, restrictCalls, lifts, ctx }
}

function makeAgent(sessionId, tools) {
  return {
    session: { id: sessionId },
    ctx: { tools },
  }
}

test('guard denies execution tools on Router sessions and allows coordination tools', () => {
  const { policy, routers } = makePolicy()
  routers.set('router-1', { routerId: 'r-1' })
  const agent = makeAgent('router-1', {})

  assert.match(policy.guard({ name: 'bash', agent }), /super_dispatch/)
  assert.match(policy.guard({ name: 'read', agent }), /被拒绝的工具：read/)
  assert.equal(policy.guard({ name: 'super_dispatch', agent }), undefined)
  assert.equal(policy.guard({ name: 'super_list', agent }), undefined)
  assert.equal(policy.guard({ name: 'ask_user_question', agent }), undefined)
  // Non-Router sessions and agentless calls are untouched.
  assert.equal(policy.guard({ name: 'bash', agent: makeAgent('worker-1', {}) }), undefined)
  assert.equal(policy.guard({ name: 'bash' }), undefined)
})

test('guard reads the live binding, so a late binding is enforced immediately', () => {
  const { policy, routers } = makePolicy()
  const agent = makeAgent('session-late', {})
  // Not a Router yet: the plugin would not have restricted this Agent.
  assert.equal(policy.guard({ name: 'bash', agent }), undefined)
  routers.set('session-late', { routerId: 'r-late' })
  assert.match(policy.guard({ name: 'bash', agent }), /super_dispatch/)
  // Unbinding lifts enforcement for that session as well.
  routers.delete('session-late')
  assert.equal(policy.guard({ name: 'bash', agent }), undefined)
})

test('apply restricts a Router Agent tool view to the coordination allow-list', () => {
  const { policy, routers, restrictCalls, lifts, tools } = makePolicy()
  routers.set('router-1', { routerId: 'r-1' })
  const agent = makeAgent('router-1', tools)

  assert.equal(policy.apply(agent), true)
  assert.equal(restrictCalls.length, 1)
  for (const name of restrictCalls[0].allow) {
    assert.equal(ROUTER_ALLOWED_TOOLS.includes(name), true, `${name} must be an allowed tool`)
  }
  assert.equal(restrictCalls[0].allow.includes('bash'), false)
  assert.equal(restrictCalls[0].allow.includes('super_dispatch'), true)
  assert.equal(restrictCalls[0].allow.includes('ask_user_question'), true)

  // Idempotent: a second apply does not stack another restriction.
  assert.equal(policy.apply(agent), true)
  assert.equal(restrictCalls.length, 1)

  // forget() lifts exactly once.
  policy.forget(agent)
  assert.equal(lifts.length, 1)
  policy.forget(agent)
  assert.equal(lifts.length, 1)
})

test('apply does nothing for non-Router sessions and dispose lifts all held restrictions', () => {
  const { policy, routers, restrictCalls, lifts, tools } = makePolicy()
  const worker = makeAgent('worker-1', tools)
  assert.equal(policy.apply(worker), false)
  assert.equal(restrictCalls.length, 0)

  routers.set('router-a', { routerId: 'a' })
  routers.set('router-b', { routerId: 'b' })
  policy.apply(makeAgent('router-a', tools))
  policy.apply(makeAgent('router-b', tools))
  assert.equal(restrictCalls.length, 2)
  policy.dispose()
  assert.equal(lifts.length, 2)
})

test('allowDirectExecution === true lifts the restriction and lets the guard through', () => {
  const { policy, routers, restrictCalls, lifts, tools } = makePolicy()
  routers.set('router-1', { routerId: 'r-1' })
  const agent = makeAgent('router-1', tools)

  // Default: strict coordinator-only policy.
  assert.equal(policy.apply(agent), true)
  assert.equal(restrictCalls.length, 1)
  assert.match(policy.guard({ name: 'bash', agent }), /super_dispatch/)

  // Switching the setting on takes effect on the next apply: the existing
  // restriction is lifted and apply() reports no restriction held.
  routers.get('router-1').allowDirectExecution = true
  assert.equal(policy.apply(agent), false)
  assert.equal(lifts.length, 1)
  assert.equal(policy.guard({ name: 'bash', agent }), undefined)
  assert.equal(policy.guard({ name: 'read', agent }), undefined)
  // Still idempotent and no new restriction is applied.
  assert.equal(policy.apply(agent), false)
  assert.equal(restrictCalls.length, 1)
  assert.equal(lifts.length, 1)

  // Switching back to false restores the strict policy.
  routers.get('router-1').allowDirectExecution = false
  assert.equal(policy.apply(agent), true)
  assert.equal(restrictCalls.length, 2)
  assert.match(policy.guard({ name: 'bash', agent }), /super_dispatch/)
  assert.equal(policy.guard({ name: 'super_dispatch', agent }), undefined)
})

test('missing allowDirectExecution keeps the strict default, and other sessions are untouched', () => {
  const { policy, routers, restrictCalls, tools } = makePolicy()
  routers.set('router-1', { routerId: 'r-1', allowDirectExecution: false })
  routers.set('router-2', { routerId: 'r-2' })
  const worker = makeAgent('worker-1', tools)
  const strict = makeAgent('router-1', tools)
  const defaulted = makeAgent('router-2', tools)

  assert.equal(policy.apply(strict), true)
  assert.equal(policy.apply(defaulted), true)
  assert.equal(restrictCalls.length, 2)
  assert.match(policy.guard({ name: 'bash', agent: strict }), /super_dispatch/)
  assert.match(policy.guard({ name: 'bash', agent: defaulted }), /super_dispatch/)

  // A non-Router with the same agent shape is neither restricted nor denied.
  routers.delete('worker-1')
  assert.equal(policy.apply(worker), false)
  assert.equal(policy.guard({ name: 'bash', agent: worker }), undefined)
})
