// 本地代理服务契约（2026-11-29）：Worker 全部远端候选 429 时的最后一跳。
// 守住四件事：
//   1. 没有共享令牌一律 401（隧道是公网地址，不能裸奔）；
//   2. 正常请求返回内容并标注命中的本地上游（local:<label>）；
//   3. 上游全失败时明确 502 并带失败摘要；
//   4. /health 能直接看出这台机器装了哪几把 key。
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHandler } from '../cloudflare/ai-proxy/local-proxy/server.mjs';

const env = {
  LOCAL_PROXY_TOKEN: 'shared-token',
  LOCAL_PROXY_TEST_UPSTREAM: 'https://stub.test/v1/chat/completions',
};
let mode = 'ok';
const fetchImpl = async (_url, init) => {
  assert.equal(init.method, 'POST');
  assert.equal(init.headers.Authorization, 'Bearer stub-key', 'the local server must send its own key');
  if (mode === 'fail') return new Response('{}', { status: 502 });
  return Response.json({ choices: [{ message: { content: '本地出口可用' } }] });
};

const server = http.createServer(createHandler({ env, fetchImpl }));
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const { port } = server.address();
const base = `http://127.0.0.1:${port}`;

const post = (headers = {}) => fetch(`${base}/v1/chat/completions`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', ...headers },
  body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }], stream: false }),
});

try {
  const unauthorized = await post();
  assert.equal(unauthorized.status, 401, 'a tunnel without the shared token must be rejected');

  const served = await post({ Authorization: 'Bearer shared-token' });
  assert.equal(served.status, 200);
  assert.equal(served.headers.get('x-ewg-upstream'), 'local:test');
  assert.equal((await served.json()).choices[0].message.content, '本地出口可用');

  mode = 'fail';
  const failed = await post({ Authorization: 'Bearer shared-token' });
  assert.equal(failed.status, 502);
  assert.match((await failed.json()).error.message, /all local upstreams failed: test: 502/);

  const health = await fetch(`${base}/health`);
  assert.equal(health.status, 200);
  assert.deepEqual((await health.json()).candidates, ['test']);

  console.log('PASS local proxy: token gate / upstream attribution / failure summary / health');
} finally {
  await new Promise((resolve) => server.close(resolve));
}
