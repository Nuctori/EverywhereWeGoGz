// Run after the Wrangler dry-run documented in cloudflare/ai-proxy/README.md.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { delimiter, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const require = createRequire(import.meta.url);
const { Miniflare, Response, convertV4MiniflareOptions } = require(require.resolve('miniflare', { paths: process.env.PATH.split(delimiter).map(dir => resolve(dir, '..', '..')) }));
const token = () => randomBytes(32).toString('hex');
const [a, b, c, d] = Array.from({ length: 4 }, token);
const sse = 'data: {"choices":[{"delta":{"content":"中文🙂"}}]}\r\n\r\ndata: [DONE]\r\n\r\n';
const json = ' {"choices":[{"message":{"content":"中文"}}]}\n';
const calls = [];
const gate = Promise.withResolvers();
const stop = Promise.withResolvers();
const mf = new Miniflare(convertV4MiniflareOptions({
  name: 'ewg-ai-proxy', modules: true, scriptPath: resolve('cloudflare/ai-proxy/.wrangler/task-test/entry.js'),
  compatibilityDate: '2026-09-01', compatibilityFlags: ['enable_request_signal'],
  workflows: { AI_TASKS: { name: 'ewg-ai-tasks', className: 'AiTasks' } },
  ratelimits: { TASK_CREATE: { namespace_id: '11412401', simple: { limit: 20, period: 60 } },
    TASK_READ: { namespace_id: '11412402', simple: { limit: 180, period: 60 } } },
  bindings: { BIGMODEL_API_KEY: 'server', BIGMODEL_MODEL: 'paid', LOCAL_PROXY_URL: 'https://private.invalid', LOCAL_PROXY_FIRST: '1', SILICONFLOW_API_KEY: 'unused' },
  async outboundService(req) {
    const payload = await req.json();
    const key = payload.messages[0].content;
    calls.push({ key, url: req.url, model: payload.model, auth: req.headers.get('Authorization'), task: req.headers.has('X-Task-Token') });
    if (key === 'slow-start') await delay(8500);
    if (key === 'hold') await gate.promise;
    if (key === 'cancel') await stop.promise;
    if (key === 'fail') return new Response('private detail', { status: 400 });
    if (key === 'json') return new Response(json, { headers: { 'content-type': 'application/json; charset=utf-8' } });
    return new Response(sse, { headers: { 'content-type': 'text/event-stream; charset=UTF-8' } });
  },
}));
try {
  const url = new URL('/v1/tasks', await mf.ready);
  const chat = content => ({ messages: [{ role: 'user', content }], stream: true, model: 'client-paid', stream_options: { include_usage: true }, thinking: { type: 'disabled' }, response_format: { type: 'json_object' } });
  const send = (id, method = 'GET', body, headers = {}, path = url) => fetch(path, { method, headers: {
    Origin: 'https://nuctori.github.io', 'Content-Type': 'application/json', 'X-Task-Token': id, ...headers,
  }, body: JSON.stringify(body) });
  async function poll(id) {
    for (let n = 0; n < 60; ++n) {
      const res = await send(id);
      if (res.status !== 202) return res;
      assert.deepEqual(await res.json(), { status: 'pending' });
      await delay(100);
    }
    throw new Error('task did not settle');
  }
  const preflight = await send('', 'OPTIONS', undefined, { 'Access-Control-Request-Headers': 'Content-Type,X-Task-Token' });
  assert.equal(preflight.status, 204);
  assert.doesNotMatch(preflight.headers.get('Access-Control-Allow-Headers'), /authorization/i);
  assert.equal((await send(a, 'OPTIONS', undefined, { 'Access-Control-Request-Headers': 'Authorization' })).status, 403);
  const blocked = await send(a, 'GET', undefined, { Origin: 'https://bad.invalid' });
  assert.equal(blocked.status, 403);
  assert.equal(blocked.headers.get('Access-Control-Allow-Origin'), null);
  assert.equal((await send('A'.repeat(64))).status, 400);
  assert.equal((await send(a, 'GET', undefined, { Authorization: 'Bearer private' })).status, 400);
  assert.equal((await send(a, 'POST', { ...chat('test'), apiKey: 'private' })).status, 400);
  assert.equal((await send(a, 'POST', chat('x'.repeat(262144)))).status, 413);
  assert.equal((await send(a)).status, 404);
  assert.equal((await send(a, 'DELETE')).status, 404);
  console.log('PASS gates, size, unknown');
  // Close the submitting socket before the upstream has sent even a header.
  const submitted = await send(a, 'POST', chat('hold'), { Connection: 'close' });
  assert.equal(submitted.status, 202);
  assert.deepEqual(await submitted.json(), { status: 'pending' });
  for (let n = 0; !calls.length && n < 50; n++) await delay(100);
  assert.equal(calls[0]?.key, 'hold');
  assert.equal((await send(a)).status, 202);
  assert.equal((await send(a, 'POST', chat('duplicate'))).status, 202);
  assert.equal((await send(b)).status, 404);
  const concurrent = await Promise.all([send(b, 'POST', chat('json')), send(b, 'POST', chat('json'))]);
  assert.deepEqual(concurrent.map(r => r.status), [202, 202]);
  const other = await poll(b);
  assert.equal(other.status, 200);
  assert.equal(other.headers.get('Content-Type'), 'application/json; charset=utf-8');
  assert.deepEqual(Buffer.from(await other.arrayBuffer()), Buffer.from(json));
  gate.resolve();
  const replay = await poll(a);
  assert.equal(replay.status, 200);
  assert.equal(replay.headers.get('Content-Type'), 'text/event-stream; charset=UTF-8');
  assert.equal(replay.headers.get('X-EWG-Upstream'), 'bigmodel');
  assert.deepEqual(Buffer.from(await replay.arrayBuffer()), Buffer.from(sse));
  assert.equal((await send(a, 'POST', chat('duplicate'))).status, 202);
  assert.equal(await (await send(a)).text(), sse);
  assert.deepEqual(calls.map(x => x.key), ['hold', 'json']);
  console.log('PASS disconnect, duplicate pending/complete, isolation, SSE + JSON byte replay');
  const slow = token();
  assert.equal((await send(slow, 'POST', chat('slow-start'))).status, 202);
  await delay(8800);
  assert.equal((await poll(slow)).status, 200, 'background inference should tolerate a slow first byte');
  assert.equal((await send(c, 'POST', chat('cancel'))).status, 202);
  for (let n = 0; !calls.some(x => x.key === 'cancel') && n < 50; n++) await delay(100);
  assert.equal((await send(c, 'DELETE')).status, 204);
  stop.resolve();
  assert.equal((await poll(c)).status, 410);
  assert.equal((await send(d, 'POST', chat('fail'))).status, 202);
  const failed = await poll(d);
  assert.equal(failed.status, 502);
  assert.deepEqual(await failed.json(), { status: 'failed' });
  assert.equal(calls.filter(x => x.key === 'fail').length, 1);
  assert.ok(calls.every(x => x.model === 'GLM-4.7-Flash' && x.auth === 'Bearer server' && !x.task && new URL(x.url).hostname === 'open.bigmodel.cn'));
  console.log('PASS terminate, sanitized failure, free models only');
  for (let n = 0; n < 20; ++n) {
    const limited = await send(a, 'POST', chat('duplicate'));
    if (limited.status === 429) break;
    assert.equal(limited.status, 202);
    assert.ok(n < 19, 'missing rate limit');
  }
  assert.equal((await send(a, 'POST', chat('typo'), {}, new URL('/v1/tasks/', url))).status, 404);
  const sync = await fetch(new URL('/v1/chat/completions', url), { method: 'POST', headers: {
    Origin: 'https://nuctori.github.io', 'Content-Type': 'application/json',
  }, body: JSON.stringify(chat('sync')) });
  assert.equal(sync.status, 200);
  assert.equal(await sync.text(), sse);
  assert.equal(calls.at(-1).url, 'https://private.invalid/');
  console.log('PASS rate limit and independent synchronous rollback path');
} finally {
  gate.resolve(); stop.resolve(); await mf.dispose();
}
