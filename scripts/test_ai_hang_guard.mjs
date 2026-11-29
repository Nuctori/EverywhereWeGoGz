// 手机端「一直转圈」的等待预算契约（2026-11-29）。
// 旧行为：面板不传 timeoutMs → 整轮没有总预算，唯一兜底是 provider 自己的 180s；
// 手机切基站/锁屏冻结时 fetch 可能永不 settle，面板就无限转圈。
// 这里守住四件事：
//   1. 整轮有 110s 总预算（正常 4s 分类头 + 40-80s 生成 + 20s 理由补全仍能完成）；
//   2. 自建代理端点（Worker 自身 25s 上游预算）多一道 40s 首包头守卫；
//   3. 429 的 Retry-After 能被读懂：等得起就按它等，等不到（>8s）就别重试同一家；
//   4. 失败文案带上 X-EWG-Upstream，手机端一眼看出是哪个上游挂的。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import * as ai from '../src/lib/ai-recommendation.ts';

const h = ai.__aiRecommendationTestHooks;
const realFetch = globalThis.fetch;
const messages = [{ role: 'user', content: 'test' }];
const proxy = { baseUrl: 'https://ai.114124.xyz/v1', model: 'GLM-4.7-Flash', apiKey: 'test' };
const direct = { baseUrl: 'https://api.z.ai/api/paas/v4', model: 'glm-direct', apiKey: 'test' };
const sseFrame = (payload) => new TextEncoder().encode(`data: ${payload}\n\n`);
const sseResponse = (content) => new Response(
  new ReadableStream({
    start(controller) {
      controller.enqueue(sseFrame(JSON.stringify({ choices: [{ delta: { content } }] })));
      controller.enqueue(sseFrame('[DONE]'));
      controller.close();
    },
  }),
  { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
);

try {
  // 1. 整轮预算：常量存在且落在"覆盖正常生成、又不会让手机干等三分钟"的区间。
  assert.equal(typeof ai.AI_RECOMMENDATION_TURN_BUDGET_MS, 'number', 'the turn budget must be exported');
  assert.ok(
    ai.AI_RECOMMENDATION_TURN_BUDGET_MS >= 90_000 && ai.AI_RECOMMENDATION_TURN_BUDGET_MS <= 150_000,
    `turn budget must cover a normal 4+80+20s turn without letting the phone hang: ${ai.AI_RECOMMENDATION_TURN_BUDGET_MS}`,
  );

  // 2. 首包头守卫只挂在自建代理上，且不会比 provider 预算更短（不能误杀正常的慢首包）。
  assert.equal(h.getProviderHeaderTimeoutMs(proxy), 40_000, 'the proxy endpoint needs a 40s header guard');
  assert.equal(h.getProviderHeaderTimeoutMs(direct), undefined, 'direct providers keep their own timeout');
  assert.equal(
    h.getProviderHeaderTimeoutMs(proxy, 400),
    undefined,
    'a provider budget shorter than the guard is already a header guard',
  );

  // 3. 守卫行为：响应头迟迟不来时必须自己结束，而不是等 provider 预算跑完。
  {
    globalThis.fetch = (_url, init) => new Promise((resolve, reject) => {
      const abort = () => reject(new DOMException('aborted', 'AbortError'));
      if (init.signal.aborted) abort();
      else init.signal.addEventListener('abort', abort, { once: true });
    });
    const started = performance.now();
    await assert.rejects(
      h.consumeWithFetchTimeout('https://ai.114124.xyz/v1/chat/completions', { method: 'POST' }, 5_000, async (response) => response, {
        headerTimeoutMs: 300,
        label: 'GLM-4.7-Flash',
      }),
      /header timeout \[GLM-4\.7-Flash\] after 300ms/,
      'a stalled first byte must end as a header timeout',
    );
    assert.ok(performance.now() - started < 2_000, 'the header guard must fire on its own timer');
    console.log('PASS header guard ends a stalled request');
  }

  // 4. 用户取消不能被冒充成首包超时。
  {
    globalThis.fetch = (_url, init) => new Promise((resolve, reject) => {
      const abort = () => reject(new DOMException('aborted', 'AbortError'));
      if (init.signal.aborted) abort();
      else init.signal.addEventListener('abort', abort, { once: true });
    });
    const userAbort = new AbortController();
    const pending = h.consumeWithFetchTimeout('https://ai.114124.xyz/v1/chat/completions', { method: 'POST', signal: userAbort.signal }, 5_000, async (response) => response, {
      headerTimeoutMs: 5_000,
    });
    setTimeout(() => userAbort.abort(), 20);
    await assert.rejects(pending, (error) => error?.name === 'AbortError', 'user cancellation must stay an AbortError');
    console.log('PASS user cancellation is not reported as a header timeout');
  }

  // 5. Retry-After 超过可接受等待：不重试同一家，直接把失败交出去。
  {
    let calls = 0;
    globalThis.fetch = async () => {
      calls += 1;
      return new Response(JSON.stringify({ error: { message: 'rate limited, slow down' } }), {
        status: 429,
        headers: { 'Content-Type': 'application/json', 'Retry-After': '60', 'X-EWG-Upstream': 'bigmodel' },
      });
    };
    await assert.rejects(
      h.callAiApi({ configs: [proxy], messages, maxTokens: 512, schema: 'recommendation' }),
      (error) => /429/.test(error.message) && /upstream: bigmodel/.test(error.message),
      'a 429 must name the upstream that answered it',
    );
    assert.equal(calls, 1, 'a Retry-After longer than the patience window must not be retried on the same provider');
    console.log('PASS long Retry-After fails fast with upstream attribution');
  }

  // 6. Retry-After 等得起：按网关给的时间等，然后正常解析重试结果。
  {
    let calls = 0;
    globalThis.fetch = async () => {
      calls += 1;
      if (calls === 1) {
        return new Response(JSON.stringify({ error: { message: 'rate limited' } }), {
          status: 429,
          headers: { 'Content-Type': 'application/json', 'Retry-After': '1' },
        });
      }
      return sseResponse('{"summary":"重试成功","items":["复活"]}');
    };
    const started = performance.now();
    const result = await h.callAiApi({ configs: [proxy], messages, maxTokens: 512, schema: 'recommendation' });
    const elapsed = performance.now() - started;
    assert.equal(calls, 2, 'a short Retry-After must still be retried once');
    assert.ok(elapsed >= 900, `the retry must wait for the gateway-requested window, waited ${Math.round(elapsed)}ms`);
    assert.deepEqual(result.parsed.items, ['复活'], 'the retried response must parse through the shared schema');
    console.log('PASS short Retry-After is honored before retrying');
  }

  // 7. 面板必须把总预算接上，否则常量只是装饰。
  {
    const panel = fs.readFileSync('src/sections/AiRecommendPanel.tsx', 'utf8');
    assert.match(panel, /AI_RECOMMENDATION_TURN_BUDGET_MS/, 'the panel must import the turn budget');
    assert.match(
      panel,
      /requestAiRecommendations\(\{[\s\S]{0,4000}?timeoutMs:\s*AI_RECOMMENDATION_TURN_BUDGET_MS/,
      'the panel must pass the turn budget into requestAiRecommendations',
    );
    console.log('PASS panel wires the turn budget');
  }

  console.log('PASS hang guard: turn budget, proxy header guard, Retry-After, upstream attribution');
} finally {
  globalThis.fetch = realFetch;
}
