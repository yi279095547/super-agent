/**
 * Unit tests for dsh-super-agent pure helpers and filesystem constraints.
 * Run with `node --test test/*.test.mjs` (zod from the DSH installation is
 * resolved through a symlink or NODE_PATH in the test environment).
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  assistantText,
  canTransition,
  describeTurnEnd,
  lastAssistantText,
  truncate,
  validateRouterId,
} from '../lib/types.js'
import { ensureRouterDir, isInsideDir, resolveWorkerDir } from '../lib/dirs.js'

test('validateRouterId accepts and rejects expected ids', () => {
  assert.equal(validateRouterId('work'), null)
  assert.equal(validateRouterId('family-study-2'), null)
  assert.match(validateRouterId(''), /required/)
  assert.match(validateRouterId('Work'), /lowercase/)
  assert.match(validateRouterId('a/b'), /lowercase/)
  assert.match(validateRouterId('tmp'), /reserved/)
})

test('canTransition only moves forward', () => {
  assert.equal(canTransition('queued', 'running'), true)
  assert.equal(canTransition('running', 'done'), true)
  assert.equal(canTransition('running', 'cancel'), false)
  assert.equal(canTransition('done', 'running'), false)
  assert.equal(canTransition('running', 'running'), true)
  assert.equal(canTransition('waiting_input', 'done'), true)
})

test('lastAssistantText picks the final assistant text', () => {
  const events = [
    { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'first' }] } } },
    { type: 'turn/end', data: { reason: { kind: 'completed' } } },
    { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'last' }] } } },
  ]
  assert.equal(lastAssistantText(events), 'last')
  assert.equal(lastAssistantText([{ type: 'turn/end' }]), '')
  assert.equal(assistantText([{ type: 'reasoning', text: 'x' }, { type: 'text', text: 'y' }]), 'y')
})

test('describeTurnEnd reports structured failure details', () => {
  assert.deepEqual(describeTurnEnd({ kind: 'completed' }), { kind: 'completed' })
  assert.deepEqual(describeTurnEnd({ kind: 'error', error: { message: 'boom', code: 'E' } }), { kind: 'error', detail: 'boom' })
  assert.deepEqual(describeTurnEnd({ kind: 'aborted', reason: { kind: 'user' } }), { kind: 'aborted', detail: 'user' })
  assert.deepEqual(describeTurnEnd(undefined), { kind: 'unknown' })
})

test('truncate bounds text and marks omission', () => {
  assert.equal(truncate('abcdef', 10), 'abcdef')
  assert.equal(truncate('abcdef', 4), 'abc…')
})

test('worker directories stay inside the router directory', () => {
  const root = '/tmp/super-agent-test/work'
  assert.equal(resolveWorkerDir(root, undefined), root)
  assert.equal(resolveWorkerDir(root, 'tasks/t1'), '/tmp/super-agent-test/work/tasks/t1')
  assert.throws(() => resolveWorkerDir(root, '../escape'), /inside/)
  assert.throws(() => resolveWorkerDir(root, '/etc'), /relative/)
  assert.equal(isInsideDir(root, '/tmp/super-agent-test/work/a'), true)
  assert.equal(isInsideDir(root, '/tmp/super-agent-test/work-other'), false)
  assert.equal(isInsideDir(root, '/tmp/super-agent-test'), false)
})

test('ensureRouterDir creates tmp and metadata snapshot', async () => {
  const root = await mkdtemp(join(tmpdir(), 'super-agent-'))
  try {
    const routerDir = join(root, 'work')
    await ensureRouterDir(routerDir, { routerId: 'work', name: 'Work', scope: 'job' })
    assert.equal((await stat(join(routerDir, 'tmp'))).isDirectory(), true)
    assert.equal((await stat(join(routerDir, '.superagent', 'router.json'))).isFile(), true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
