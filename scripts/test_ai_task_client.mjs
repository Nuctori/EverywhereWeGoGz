import assert from 'node:assert/strict'
import { getEventListeners } from 'node:events'
import { setImmediate as flush } from 'node:timers/promises'
import { test } from 'node:test'
import { cancelAiTask, createTaskToken, fetchAiTask } from '../src/lib/ai-task-client.ts'

const body = '{ "messages": [{"role":"user","content":"测试"}], "stream": true }'
const token = createTaskToken()
const hang = () => new Promise(() => {}) // deliberately ignores AbortSignal
const offline = () => { throw new TypeError('Failed to fetch') }

function setup(t, ...steps) {
  const calls = []
  const controller = new AbortController()
  const doc = Object.assign(new EventTarget(), { hidden: false })
  const win = new EventTarget()
  globalThis.document = doc
  globalThis.window = win
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    calls.push(init)
    assert.equal(url, 'https://ai.114124.xyz/v1/tasks')
    assert.equal(init.credentials, 'omit')
    assert.equal(init.redirect, 'error')
    assert.equal(init.cache, 'no-store')
    const post = init.method === 'POST'
    assert.deepEqual(init.headers, { 'X-Task-Token': token, ...(post ? { 'Content-Type': 'application/json' } : {}) })
    assert.equal(init.body, post ? body : undefined)
    const step = steps.shift()
    assert.notEqual(step, undefined, 'unexpected request')
    if (typeof step === 'function') return step()
    return typeof step === 'number' ? new Response(null, { status: step }) : step
  })
  t.after(() => {
    delete globalThis.document
    delete globalThis.window
    for (const [target, event] of [[doc, 'visibilitychange'], [win, 'pageshow'], [win, 'online'], [controller.signal, 'abort']]) {
      assert.equal(getEventListeners(target, event).length, 0, `leaked ${event} handler`)
    }
    assert.equal(steps.length, 0, 'missing request')
  })
  return {
    controller, calls, methods: () => calls.map(call => call.method),
    start: (...args) => fetchAiTask(token, body, controller.signal, ...args),
    tick: async ms => { t.mock.timers.tick(ms); await flush() },
    hide: value => { doc.hidden = value; doc.dispatchEvent(new Event('visibilitychange')) },
    wake: event => win.dispatchEvent(new Event(event)),
  }
}

test('256-bit lowercase hex capability; reject malformed tokens before I/O', async t => {
  const { calls, controller } = setup(t)
  assert.match(token, /^[0-9a-f]{64}$/)
  assert.notEqual(createTaskToken(), token)
  await assert.rejects(fetchAiTask('invalid', body, controller.signal), TypeError)
  await assert.rejects(cancelAiTask('invalid'), TypeError)
  assert.equal(calls.length, 0)
})

test('resume returns original unread JSON; no POST', async t => {
  const done = Response.json({ choices: [] })
  const s = setup(t, done)
  assert.equal(await s.start(), done)
  assert.equal(done.bodyUsed, false)
  assert.deepEqual(s.methods(), ['GET'])
})

test('hidden first submission, no hidden polls; visible/online/pageshow wake immediately, SSE intact', async t => {
  const done = new Response('data: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } })
  const s = setup(t, 404, 202, 202, 202, done)
  s.hide(true)
  const result = s.start()
  await flush()
  s.wake('online')
  await s.tick(60_000)
  assert.deepEqual(s.methods(), ['GET', 'POST'])
  s.hide(false)
  await flush()
  assert.equal(s.calls.length, 3)
  s.wake('online')
  await flush()
  assert.equal(s.calls.length, 4)
  s.wake('pageshow')
  assert.equal(await result, done)
  assert.equal(await done.text(), 'data: [DONE]\n\n')
})

test('network loss, lost POST acknowledgement, same-token replay only on 404, hung GET recovers', async t => {
  const s = setup(t, offline, 404, offline, 404, 202, hang, 503, 200)
  const result = s.start()
  await flush()
  for (let i = 0; i < 6; i++) await s.tick(16_000)
  assert.equal((await result).status, 200)
  assert.equal(s.calls[5].signal.aborted, true)
  assert.deepEqual(s.methods(), ['GET', 'GET', 'POST', 'GET', 'POST', 'GET', 'GET', 'GET'])
})

for (const steps of [[202, 404], [202, 500], [404, 403], [404, 202, 410], [404, 202, 409]]) {
  test(`terminal ${steps.join('/')} never recreates the task`, async t => {
    const s = setup(t, ...steps)
    const result = s.start()
    await flush()
    await s.tick(5000)
    assert.equal((await result).status, steps.at(-1))
  })
}

for (const steps of [[405], [501], [404, 404], [404, 405], [404, 501]]) {
  test(`explicit unsupported ${steps.join('/')}`, async t => {
    const s = setup(t, ...steps)
    await assert.rejects(s.start(), { name: 'AiTaskUnsupportedError', code: 'AI_TASK_UNSUPPORTED' })
  })
}

for (const steps of [[], [hang], [202], [404, hang]]) {
  test(`abort detaches without DELETE (${steps.join('/') || 'before fetch'})`, async t => {
    const s = setup(t, ...steps)
    s.hide(true)
    if (!steps.length) s.controller.abort()
    const rejected = assert.rejects(s.start(), { name: 'AbortError' })
    await flush()
    s.controller.abort()
    await rejected
    assert.equal(s.methods().includes('DELETE'), false)
    if (steps.at(-1) === hang) assert.equal(s.calls.at(-1).signal.aborted, true)
  })
}

test('explicit DELETE only, bounded even if fetch ignores abort', async t => {
  const s = setup(t, 204, 404, 403, hang)
  await cancelAiTask(token)
  await cancelAiTask(token)
  await assert.rejects(cancelAiTask(token), /403/)
  const rejected = assert.rejects(cancelAiTask(token), { name: 'TimeoutError' })
  await s.tick(20_000)
  await rejected
  assert.deepEqual(s.methods(), Array(4).fill('DELETE'))
})

test('previously accepted missing token is read-only', async t => {
  const s = setup(t, 404)
  assert.equal((await s.start(assert.fail, true)).status, 404)
  assert.deepEqual(s.methods(), ['GET'])
})

for (const steps of [[200], [404, 202, 202, 200]]) {
  test(`notify exactly once on first acceptance ${steps.join('/')}`, async t => {
    const s = setup(t, ...steps)
    let count = 0
    const result = s.start(() => count++)
    await flush()
    assert.equal(count, 1)
    await s.tick(2000)
    await s.tick(2000)
    await result
    assert.equal(count, 1)
  })
}

test('absolute deadline applies even while hidden', async t => {
  const s = setup(t, 202)
  const rejected = assert.rejects(s.start(), { name: 'TimeoutError' })
  await flush()
  s.hide(true)
  await s.tick(600_001)
  await rejected
})
