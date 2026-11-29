// 网关早退分支的可观测性契约（2026-11-29）：
// 手机端报「AI 经常挂」时，旧 Worker 只在真正打了上游之后才写日志，
// Origin 拒绝 / 每 IP 限速 / 坏 body 这些"请求根本没进上游"的分支一行都没有，
// 实时日志里只能看到一片安静，无从判断是谁拒的。
// 这里同时守住两件事：早退分支必须留 ai_reject，最终归属必须留 ai_result；
// 限速 429 必须带 Retry-After（客户端据此决定等还是直接换线路）。
import assert from 'node:assert/strict';
import worker from '../cloudflare/ai-proxy/ai-worker/worker.ts';

const realFetch = globalThis.fetch;
const realInfo = console.info;
const logs = [];
let mode = 'ok';

function run({ origin = 'https://nuctori.github.io', ip = '203.0.113.1', body = { stream: false, messages: [{ role: 'user', content: '测试' }] }, method = 'POST' } = {}) {
  return worker.fetch(new Request('https://ai.114124.xyz/v1/chat/completions', {
    method,
    headers: { Origin: origin, 'CF-Connecting-IP': ip, 'Content-Type': 'application/json' },
    body: method === 'POST' ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined,
  }), { BIGMODEL_API_KEY: 'test-key' });
}

function events(tag, name) {
  return logs.filter((entry) => entry[0] === tag && entry[1]?.event === name).map((entry) => entry[1]);
}

try {
  console.info = (tag, payload) => { logs.push([tag, payload]); };
  globalThis.fetch = async () => (mode === 'ok'
    ? Response.json({ choices: [{ message: { content: 'ok' } }] })
    : new Response('{}', { status: 502 }));

  // 1. Origin 白名单之外：403 且必须留 ai_reject。
  logs.length = 0;
  const blocked = await run({ origin: 'https://evil.example', ip: '203.0.113.10' });
  assert.equal(blocked.status, 403);
  const originRejects = events('ai_reject', 'origin_blocked');
  assert.equal(originRejects.length, 1, 'a blocked Origin must leave exactly one ai_reject log');
  assert.equal(originRejects[0].origin, 'https://evil.example', 'the log must name the rejected Origin');
  assert.equal(originRejects[0].ip, '203.0.113.10', 'the log must carry the client IP so CGNAT限速 can be told apart from a bad entry point');

  // 2. 坏 body：400 且留 ai_reject。
  logs.length = 0;
  const badBody = await run({ ip: '203.0.113.11', body: '{not json' });
  assert.equal(badBody.status, 400);
  assert.equal(events('ai_reject', 'bad_body').length, 1, 'an unparsable body must leave an ai_reject log');

  // 3. 每 IP 每分钟 20 次：第 21 次必须 429 + Retry-After + ai_reject。
  logs.length = 0;
  const floodIp = '203.0.113.20';
  for (let index = 0; index < 20; index += 1) {
    const ok = await run({ ip: floodIp });
    assert.equal(ok.status, 200, `request ${index + 1} inside the window must pass`);
  }
  const limited = await run({ ip: floodIp });
  assert.equal(limited.status, 429, 'the 21st request in the same minute must be rate limited');
  const retryAfter = Number(limited.headers.get('retry-after'));
  assert.ok(Number.isInteger(retryAfter) && retryAfter >= 1 && retryAfter <= 60,
    `a rate limited response must carry a sane Retry-After, got ${limited.headers.get('retry-after')}`);
  const limitedLogs = events('ai_reject', 'rate_limited');
  assert.equal(limitedLogs.length, 1, 'a rate limited request must leave exactly one ai_reject log');
  assert.equal(limitedLogs[0].hits, 20, 'the log must show how full the window was');
  assert.equal(limitedLogs[0].ip, floodIp, 'the log must show which IP filled the window');

  // 4. 成功：ai_result 必须指明命中的上游，否则看不出"到底是谁在服务这台手机"。
  logs.length = 0;
  const served = await run({ ip: '203.0.113.40' });
  assert.equal(served.status, 200);
  const successResults = logs.filter((entry) => entry[0] === 'ai_result' && entry[1]?.status === 200);
  assert.equal(successResults.length, 1, 'a served request must leave one ai_result log');
  assert.equal(successResults[0][1].upstream, 'bigmodel', 'the success log must name the upstream that answered');
  assert.ok(typeof successResults[0][1].elapsedMs === 'number', 'the success log must carry elapsed time');

  // 5. 上游全失败：502 的 ai_result 必须带 failures 摘要（旧版只把摘要塞进响应体）。
  logs.length = 0;
  mode = 'fail';
  const failed = await run({ ip: '203.0.113.30' });
  assert.equal(failed.status, 502);
  const failureResults = logs.filter((entry) => entry[0] === 'ai_result' && entry[1]?.status === 502);
  assert.equal(failureResults.length, 1, 'an all-upstreams-failed response must leave one ai_result log');
  assert.ok(Array.isArray(failureResults[0][1].failures), 'the failure log must carry the per-upstream failure list');
  assert.equal(failureResults[0][1].ip, '203.0.113.30', 'the failure log must carry the client IP');

  console.log('PASS gate logs: origin / bad body / rate limit / upstream attribution / 502 failures');
} finally {
  console.info = realInfo;
  globalThis.fetch = realFetch;
}
