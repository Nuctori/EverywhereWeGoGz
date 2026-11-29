// 第二条 GLM 线路（z.ai 官方端点）与"凭证型失败"冷却契约（2026-11-29）。
// 现场：bigmodel 免费档间歇 429，siliconflow 402（余额耗尽）、openrouter#2 401（key 失效）
// 每一轮请求都要白撞一趟；而 Worker 里早有一把没用过的 ZAI_API_KEY。
// 这里守住三件事：
//   1. 开启 ENABLE_ZAI 后，候选链里出现 api.z.ai（同一 GLM 模型、独立额度）；
//   2. 没开开关时绝不去碰 api.z.ai（密钥不外发，链路由开关决定）；
//   3. 401/402/403 是"不会自己好"的失败，冷却必须远长于 30s，不能每轮都重撞。
import assert from 'node:assert/strict';
import worker from '../cloudflare/ai-proxy/ai-worker/worker.ts';

const realFetch = globalThis.fetch;
const realInfo = console.info;
let calls = [];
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

  // 1. 开关打开：走 api.z.ai，usptream 标记为 zai，模型沿用 GLM-4.7-Flash。
  calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), body: JSON.parse(init.body) });
    return Response.json({ choices: [{ message: { content: 'ok' } }] });
  };
  const served = await worker.fetch(req(), { ENABLE_ZAI: '1', ZAI_API_KEY: 'test-key' });
  assert.equal(served.status, 200);
  assert.equal(served.headers.get('x-ewg-upstream'), 'zai', 'the z.ai candidate must identify itself');
  assert.match(calls[0].url, /^https:\/\/api\.z\.ai\//, 'the z.ai candidate must call the official endpoint');
  assert.equal(calls[0].body.model, 'GLM-4.7-Flash');

  // 2. 开关关闭：一个上游都不该被调用（密钥不得外发）。
  calls = [];
  const off = await worker.fetch(req(), { ZAI_API_KEY: 'test-key' });
  assert.equal(off.status, 502);
  assert.equal(calls.length, 0, 'without ENABLE_ZAI the key must never leave the worker');

  // 3. 凭证型失败（401）要长冷却：第二次请求不再打上游，直接 503 + 长 Retry-After。
  calls = [];
  globalThis.fetch = async () => {
    calls.push('call');
    return new Response(JSON.stringify({ error: { message: 'invalid api key' } }), {
      status: 401,
      headers: { 'Content-Type': 'application/json' },
    });
  };
  const firstFail = await worker.fetch(req(), { ENABLE_ZAI: '1', ZAI_API_KEY: 'test-key' });
  assert.equal(firstFail.status, 502);
  assert.equal(calls.length, 1);
  const cooled = await worker.fetch(req(), { ENABLE_ZAI: '1', ZAI_API_KEY: 'test-key' });
  assert.equal(calls.length, 1, 'a 401 credential failure must not be re-probed on the next request');
  assert.equal(cooled.status, 503, 'a fully cooling chain must answer 503');
  assert.ok(
    Number(cooled.headers.get('retry-after')) >= 600,
    `credential failures must cool far longer than the 30s default, got ${cooled.headers.get('retry-after')}`,
  );

  console.log('PASS z.ai candidate behind ENABLE_ZAI, key stays put, credential failures cool long');
} finally {
  console.info = realInfo;
  globalThis.fetch = realFetch;
}
