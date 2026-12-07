// 副作用组合子契约测试：钉死「取消 / 等待 / 重试」的语义。
//
// 只测组合子本身，不测业务策略（供应商状态码怎么判、等多久，是
// createProviderRetryPlan 的职责，由 audit:ai-retry-policy 守）。
import assert from 'node:assert/strict';

import { delay, mergeSignals, retry } from '../src/lib/compose-effects.ts';

const STOP = { kind: 'stop' };

/* ------------------------------------------------------------------ */
// 1. mergeSignals：空 / 单信号直返 / 任一 abort 即 abort / 原因透传
/* ------------------------------------------------------------------ */
{
  assert.equal(mergeSignals(), undefined, 'no signals -> undefined');
  assert.equal(mergeSignals(undefined, null), undefined);

  const only = new AbortController();
  assert.equal(mergeSignals(only.signal), only.signal, 'single signal must be returned as-is');

  const aborted = new AbortController();
  aborted.abort('already-done');
  const merged = mergeSignals(only.signal, aborted.signal);
  assert.equal(merged.aborted, true, 'an already-aborted input must abort the union');
  assert.equal(merged.reason, 'already-done', 'abort reason must be forwarded');

  const left = new AbortController();
  const right = new AbortController();
  const union = mergeSignals(left.signal, right.signal);
  assert.equal(union.aborted, false);
  right.abort('right-wins');
  assert.equal(union.aborted, true, 'aborting either side must abort the union');
  assert.equal(union.reason, 'right-wins');

  // 已 abort 的合成信号不再持有源监听：再 abort 另一侧不应抛错或多触发。
  left.abort('late');
  assert.equal(union.reason, 'right-wins', 'first abort reason wins');
}

/* ------------------------------------------------------------------ */
// 2. delay：按时完成 / 0ms 立即完成 / 被取消时以原因拒绝
/* ------------------------------------------------------------------ */
{
  const started = Date.now();
  await delay(15);
  assert.ok(Date.now() - started >= 8, 'delay must actually wait');

  await delay(0);
  await delay(-5);

  const controller = new AbortController();
  const pending = delay(5_000, controller.signal);
  setTimeout(() => controller.abort('stop-now'), 5);
  await assert.rejects(pending, (error) => error === 'stop-now' || error?.name === 'AbortError');

  const already = new AbortController();
  already.abort('pre-aborted');
  await assert.rejects(delay(50, already.signal), (error) => error === 'pre-aborted');
}

/* ------------------------------------------------------------------ */
// 3. retry：成功/停止/耗尽/状态链/等待可取消
/* ------------------------------------------------------------------ */
{
  // 3.1 前两次失败、第三次成功；状态沿决策链传递
  const seen = [];
  const value = await retry(
    {
      attempts: 4,
      initial: 0,
      decide: (attempt, _error, state) => ({ kind: 'again', delayMs: 1, state: state + 1 }),
    },
    async (attempt, state) => {
      seen.push([attempt, state]);
      if (attempt < 2) throw new Error(`boom-${attempt}`);
      return 'ok';
    },
  );
  assert.equal(value, 'ok');
  assert.deepEqual(seen, [[0, 0], [1, 1], [2, 2]], 'state must advance once per retry');

  // 3.2 决策 stop：立即抛出，不消耗后续次数
  let calls = 0;
  await assert.rejects(
    retry(
      { attempts: 3, initial: 0, decide: () => STOP },
      async () => {
        calls += 1;
        throw new Error('fatal');
      },
    ),
    /fatal/,
  );
  assert.equal(calls, 1, 'stop must not retry');

  // 3.3 次数耗尽：抛最后一次错误，且尝试次数等于 attempts
  let exhaustedCalls = 0;
  await assert.rejects(
    retry(
      { attempts: 3, initial: 0, decide: () => ({ kind: 'again', delayMs: 0, state: 0 }) },
      async () => {
        exhaustedCalls += 1;
        throw new Error(`fail-${exhaustedCalls}`);
      },
    ),
    /fail-3/,
    'exhausted retry must surface the last error',
  );
  assert.equal(exhaustedCalls, 3);

  // 3.4 onRetry 只在真正重试时回调，携带下一次状态
  const retries = [];
  await retry(
    {
      attempts: 3,
      initial: 'a',
      decide: (_attempt, _error, state) => ({ kind: 'again', delayMs: 0, state: `${state}+` }),
      onRetry: (info) => retries.push([info.attempt, info.delayMs, info.nextState]),
    },
    async (attempt) => {
      if (attempt < 2) throw new Error('again');
      return 1;
    },
  );
  assert.deepEqual(retries, [[0, 0, 'a+'], [1, 0, 'a++']]);

  // 3.5 已取消：一次都不执行
  const cancelled = new AbortController();
  cancelled.abort('cancelled');
  let ran = 0;
  await assert.rejects(
    retry(
      { attempts: 3, initial: 0, decide: () => ({ kind: 'again', delayMs: 0, state: 0 }), signal: cancelled.signal },
      async () => {
        ran += 1;
        return 1;
      },
    ),
    (error) => error === 'cancelled',
  );
  assert.equal(ran, 0, 'aborted signal must prevent any attempt');

  // 3.6 等待期间被取消：抛出取消原因，不继续下一次尝试
  const midway = new AbortController();
  let midwayCalls = 0;
  const midwayPromise = retry(
    {
      attempts: 5,
      initial: 0,
      decide: () => ({ kind: 'again', delayMs: 5_000, state: 0 }),
      signal: midway.signal,
    },
    async () => {
      midwayCalls += 1;
      throw new Error('retry-me');
    },
  );
  setTimeout(() => midway.abort('user-cancel'), 10);
  await assert.rejects(midwayPromise, (error) => error === 'user-cancel');
  assert.equal(midwayCalls, 1, 'abort during backoff must stop further attempts');
}

console.log('PASS compose-effects contract');
