// 网关故障/限流时的重试策略审计（行为断言，不再对源码做正则）。
//
// 背景：线上实测点一次「AI 帮我挑」，三个"小请求"（prompt 仅 344/853/630 token）
// 却各花 27s/32s/60s。原因不是模型慢，是重试策略把故障当成了限流：
//   1. 502 也走了"限流"的 4000ms 长退避，网关抖一下，一次点击就白等 8 秒；
//   2. 5xx 是网关自身故障，重试同一个网关是确定性复现，内层还重试满 3 次
//      才轮到外层换 provider。
//
// 策略已收敛为纯函数 createProviderRetryPlan，这里直接对决策表断言：
// 输入（第几次 / 错误元数据 / 状态），输出（停，还是等多久、状态怎么变）。
// 比原来的源码正则更结实：改实现不会误报，改策略一定被抓住。
import { strict as assert } from 'node:assert';

import { __aiRecommendationTestHooks as hooks } from '../src/lib/ai-recommendation.ts';

assert.equal(
  typeof hooks.createProviderRetryPlan,
  'function',
  'createProviderRetryPlan must be exposed for audit (the retry policy is data, not hidden control flow)',
);

const config = {
  model: 'glm-4.7-flash',
  baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
  apiKey: '',
  label: 'test',
};

function planOf({ streaming = true, maxTokens = 4096, signal } = {}) {
  return hooks.createProviderRetryPlan({ config, streaming, maxTokens, signal });
}

function httpError(status, { retryAfterMs = null, message } = {}) {
  const error = new Error(message ?? `AI API failed [${config.model}]: ${status} ${status === 429 ? 'Too Many Requests' : 'Bad Gateway'}`);
  error.status = status;
  error.retryAfterMs = retryAfterMs;
  return error;
}

function tagged(message, meta) {
  return Object.assign(new Error(message), meta);
}

const decide = (plan, attempt, error, state = plan.initial) => plan.decide(attempt, error, state);

/* ------------------------------------------------------------------ */
// 1. 429：只有真的限流才配长退避；网关给的 Retry-After 优先，等不起就换端点
/* ------------------------------------------------------------------ */
{
  const plan = planOf();

  const quiet = decide(plan, 0, httpError(429));
  assert.equal(quiet.kind, 'again');
  assert.equal(quiet.delayMs, 4000, '429 without Retry-After must use the long (4s) rate backoff');

  const told = decide(plan, 0, httpError(429, { retryAfterMs: 2000 }));
  assert.equal(told.kind, 'again');
  assert.equal(told.delayMs, 2000, 'Retry-After must win over the default backoff');

  const tooLong = decide(plan, 0, httpError(429, { retryAfterMs: 9000 }));
  assert.equal(tooLong.kind, 'stop', 'a Retry-After beyond patience must stop and let the outer loop switch endpoints');
}

/* ------------------------------------------------------------------ */
// 2. 5xx：只重试一次（第二次就交给外层换 provider），且不许走 4s 长退避
/* ------------------------------------------------------------------ */
{
  const plan = planOf();

  const first = decide(plan, 0, httpError(502));
  assert.equal(first.kind, 'again');
  assert.equal(first.delayMs, 450, 'a 5xx must not be treated as rate limiting');

  const second = decide(plan, 1, httpError(502));
  assert.equal(second.kind, 'stop', 'a 5xx must stop retrying the same provider after one attempt');

  for (const status of [500, 502, 503, 504]) {
    assert.equal(decide(plan, 0, httpError(status)).kind, 'again', `${status} must retry once`);
    assert.equal(decide(plan, 1, httpError(status)).kind, 'stop', `${status} must not retry twice`);
  }
}

/* ------------------------------------------------------------------ */
// 3. 其它 4xx / 超时 / 解析错：不重试
/* ------------------------------------------------------------------ */
{
  const plan = planOf();
  assert.equal(decide(plan, 0, httpError(401)).kind, 'stop', '401 is not transient');
  assert.equal(decide(plan, 0, httpError(400)).kind, 'stop', '400 is not transient');
  assert.equal(
    decide(plan, 0, new Error(`AI API timeout [${config.model}] after 60000ms`)).kind,
    'stop',
    'timeout is not fixed by retrying the same provider',
  );
  assert.equal(
    decide(plan, 0, tagged('AI provider parse error: items_missing', { retryable: false })).kind,
    'stop',
    'a response that arrived but failed to parse must not be retried',
  );
}

/* ------------------------------------------------------------------ */
// 4. tokens_seen：升压 max_tokens，最多两次；非流式不升压
/* ------------------------------------------------------------------ */
{
  const tokensSeen = () => tagged(`AI API failed [${config.model}]: tokens_seen`, { retryable: false });
  // tokens_seen 来自"响应已到但正文吃满预算"，必须排在 retryable:false 之前判定。
  const plan = planOf({ maxTokens: 4096 });

  const first = decide(plan, 0, tokensSeen());
  assert.equal(first.kind, 'again', 'tokens_seen must retry with a larger budget');
  assert.ok(first.state.maxTokens > 4096, 'the retry must carry a bigger max_tokens');
  assert.equal(first.state.escalations, 1);

  const second = decide(plan, 1, tokensSeen(), first.state);
  assert.equal(second.kind, 'again');
  assert.equal(second.state.escalations, 2);

  const third = decide(plan, 2, tokensSeen(), second.state);
  assert.equal(third.kind, 'stop', 'at most two escalations');

  const offline = planOf({ streaming: false });
  assert.equal(decide(offline, 0, tokensSeen()).kind, 'stop', 'non-streaming providers do not escalate');
}

/* ------------------------------------------------------------------ */
// 5. 网络瞬断：快重试（450ms），不占用长退避
/* ------------------------------------------------------------------ */
{
  const plan = planOf();
  const network = decide(plan, 0, new TypeError('Failed to fetch'));
  assert.equal(network.kind, 'again');
  assert.equal(network.delayMs, 450, 'a network blip must retry fast');
}

/* ------------------------------------------------------------------ */
// 6. 退避常量本身要分档合理
/* ------------------------------------------------------------------ */
{
  const source = (await import('node:fs')).readFileSync('src/lib/ai-recommendation.ts', 'utf8');
  const fast = source.match(/const AI_PROVIDER_RETRY_DELAY_MS = (\d+);/);
  const slow = source.match(/const AI_PROVIDER_RATE_RETRY_DELAY_MS = (\d+);/);
  assert.ok(fast && slow, 'both retry delays must stay named constants');
  const fastMs = Number(fast[1]);
  const slowMs = Number(slow[1]);
  assert.ok(fastMs > 0 && fastMs <= 1000, `the generic retry delay must stay short: ${fastMs}ms`);
  assert.ok(slowMs >= fastMs, `the rate-limit backoff must not be shorter than the generic retry: ${slowMs} vs ${fastMs}`);
}

/* ------------------------------------------------------------------ */
// 7. 分类头必须在超时/失败时不阻断主链路（保留原审计项）
/* ------------------------------------------------------------------ */
{
  const source = (await import('node:fs')).readFileSync('src/lib/ai-recommendation.ts', 'utf8');
  const fn = source.slice(source.indexOf('async function classifyExperienceDemandSpec'));
  const body = fn.slice(0, fn.indexOf('\nfunction extractCandidateCoverageTerms'));
  assert.ok(
    /catch \{[\s\S]{0,300}return \{ spec: null, queries: \[\], understanding: '' \};/.test(body),
    'the classifier must degrade to a null spec (and no queries) instead of throwing through the main path',
  );
}

console.info('AI provider retry policy audit passed');
