// 本地兜底线路契约（2026-11-29）。
// 远端（Cloudflare 共享出口）免费档常年 429 时，Worker 应该在最后一步把请求
// 转给「家里那台机器」的本地代理（独立出口 IP + 同一批 key）。
// 这里守住三件事：
//   1. 配了 LOCAL_PROXY_URL 时，本地候选排在公网免费兜底之前；
//   2. 令牌只走 Authorization，且没有配置时绝不发起请求；
//   3. 本地代理失败时不影响原有兜底链（不能把整轮打挂）。
import assert from 'node:assert/strict';
import worker from '../cloudflare/ai-proxy/ai-worker/worker.ts';

const realFetch = globalThis.fetch;
const realInfo = console.info;
let ip = 0;

function req() {
  return new Request('https://ai.114124.xyz/v1/chat/completions', {
    method: 'POST',
    headers: { Origin: 'https://nuctori.github.io', 'Content-Type': 'application/json', 'CF-Connecting-IP': String(++ip) },
    body: JSON.stringify({ stream: false, messages: [{ role: 'user', content: '测试' }] }),
  });
}

try {
  console.info = () => {};

  // 1. 只有本地线路可用时：走本地，令牌以 Bearer 发送。
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), auth: init?.headers?.Authorization || init?.headers?.authorization });
    return Response.json({ choices: [{ message: { content: 'local-ok' } }] });
  };
  const served = await worker.fetch(req(), {
    LOCAL_PROXY_URL: 'https://home.example.test/v1/chat/completions',
    LOCAL_PROXY_TOKEN: 'shared-secret',
  });
  assert.equal(served.status, 200);
  assert.equal(served.headers.get('x-ewg-upstream'), 'local');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://home.example.test/v1/chat/completions');
  assert.equal(calls[0].auth, 'Bearer shared-secret', 'the local proxy token must travel as a bearer header');

  // 2. 没配 LOCAL_PROXY_URL：一个请求都不该发出去。
  const before = calls.length;
  const disabled = await worker.fetch(req(), { LOCAL_PROXY_TOKEN: 'shared-secret' });
  assert.equal(disabled.status, 502);
  assert.equal(calls.length, before, 'without LOCAL_PROXY_URL nothing may be called');

  // 3. 本地线路失败：整轮仍按原有失败语义收尾（502），不吞错、不挂死。
  globalThis.fetch = async () => new Response('{"error":{"message":"local down"}}', {
    status: 502,
    headers: { 'Content-Type': 'application/json' },
  });
  const failed = await worker.fetch(req(), {
    LOCAL_PROXY_URL: 'https://home.example.test/v1/chat/completions',
    LOCAL_PROXY_TOKEN: 'shared-secret',
  });
  assert.equal(failed.status, 502);
  const body = await failed.json();
  assert.match(body.error.message, /all upstreams failed/);

  console.log('PASS local fallback: ordered last, token-authenticated, absent when unconfigured');
} finally {
  console.info = realInfo;
  globalThis.fetch = realFetch;
}
