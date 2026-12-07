/**
 * 副作用组合子层：取消、超时、重试。
 *
 * 与 compose.ts 分工：那一层是纯代数（串联/判别/排序/记忆），这一层只描述
 * 「异步如何与取消信号共存、失败后如何重来」。领域策略不进来——哪些状态码
 * 该重试、等多久、要不要升压，仍然由业务模块以纯函数传给 retry。
 *
 * 使用原则：
 * - 组合子只负责控制流；策略是数据，不是隐藏在组合子里的默认值；
 * - 每次只发布「当前调用点真的用上了」的组合子，不做预测性抽象；
 * - 行为由契约测试钉死（scripts/test_compose_effects_contract.mjs）。
 */

/* ------------------------------------------------------------------ *
 * mergeSignals：把多个 AbortSignal 并联成一个
 * ------------------------------------------------------------------ */

/**
 * 把多个 AbortSignal 并联成一个：任一方 abort，合成的 signal 立即 abort，
 * 并把原因透传下去。用于"竞速控制器 / 超时计时器"与"用户取消"同时生效的场景——
 * 早先的写法是直接覆盖 signal，用户点取消后底层 fetch 收不到信号，
 * 请求会白跑到超时，手机上因此叠加出多个 35s 的在途请求。
 *
 * 只有一个信号时直接返回它，不额外造对象（无监听泄漏、无额外开销）。
 */
export function mergeSignals(
  ...signals: Array<AbortSignal | undefined | null>
): AbortSignal | undefined {
  const active = signals.filter((signal): signal is AbortSignal => Boolean(signal));
  if (active.length === 0) return undefined;
  if (active.length === 1) return active[0];
  if (active.some((signal) => signal.aborted)) {
    return AbortSignal.abort(active.find((signal) => signal.aborted)?.reason);
  }
  // AbortSignal.any 在目标环境缺失时退回手写实现（Safari 17.4 之前没有）。
  if (typeof AbortSignal.any === 'function') return AbortSignal.any(active);

  const controller = new AbortController();
  const abort = (event: Event) => {
    const source = event.target as AbortSignal | null;
    controller.abort(source?.reason);
  };
  for (const signal of active) {
    signal.addEventListener('abort', abort, { once: true });
  }
  // 合成 signal 被 abort 后撤掉监听，避免长时间存活的用户信号累积监听器。
  controller.signal.addEventListener('abort', () => {
    for (const signal of active) signal.removeEventListener('abort', abort);
  }, { once: true });
  return controller.signal;
}

/* ------------------------------------------------------------------ *
 * delay：可被取消的等待
 * ------------------------------------------------------------------ */

function abortReasonOf(signal: AbortSignal | undefined): unknown {
  return signal?.reason ?? new DOMException('Aborted', 'AbortError');
}

/** 等待 ms 毫秒；信号先 abort 时以 abort 原因拒绝，不留悬空计时器。 */
export function delay(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortReasonOf(signal));
      return;
    }
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    const onAbort = () => {
      cleanup();
      reject(abortReasonOf(signal));
    };
    function cleanup() {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/* ------------------------------------------------------------------ *
 * retry：策略驱动的重试
 * ------------------------------------------------------------------ */

export type RetryDecision<S> =
  | { kind: 'stop' }
  | { kind: 'again'; delayMs: number; state: S };

export interface RetryPlan<S> {
  /** 总尝试次数（含首次）。 */
  attempts: number;
  /** 首次尝试携带的状态；每次 'again' 返回新状态，交给下一次尝试。 */
  initial: S;
  /**
   * 纯决策：给定「第几次、什么错误、当前状态」，返回「停」或「等多久再试」。
   * 把退避、升压、状态码判断都收敛到这里，循环本身不再持有 shouldRetry 之类的布尔。
   */
  decide: (attempt: number, error: unknown, state: S) => RetryDecision<S>;
  signal?: AbortSignal;
  /** 调试/观测用：每次真正进入等待前回调一次。 */
  onRetry?: (info: {
    attempt: number;
    delayMs: number;
    error: unknown;
    state: S;
    nextState: S;
  }) => void;
}

/**
 * 按 plan 执行 task，直到成功、决策返回 stop、或尝试次数耗尽。
 *
 * 语义与手写 while 循环逐条对齐，但把状态从四个可变变量收敛成一条状态链：
 * - 每次尝试前检查信号，已取消则立刻以取消原因拒绝（不再发出请求）；
 * - 决策返回 stop 或已是最后一次尝试 → 抛出最后一次的错误（不吞错）；
 * - 等待可被信号打断，不会在取消后继续烧计时器；
 * - 次数耗尽时抛出最后一次错误，由调用方决定如何上报。
 */
export async function retry<S, A>(
  plan: RetryPlan<S>,
  task: (attempt: number, state: S) => Promise<A>,
): Promise<A> {
  let state = plan.initial;
  let lastError: unknown;

  for (let attempt = 0; attempt < plan.attempts; attempt += 1) {
    if (plan.signal?.aborted) throw abortReasonOf(plan.signal);
    try {
      return await task(attempt, state);
    } catch (error) {
      lastError = error;
      if (plan.signal?.aborted) throw abortReasonOf(plan.signal);
      const decision = plan.decide(attempt, error, state);
      if (decision.kind === 'stop' || attempt === plan.attempts - 1) break;
      plan.onRetry?.({
        attempt,
        delayMs: decision.delayMs,
        error,
        state,
        nextState: decision.state,
      });
      state = decision.state;
      await delay(decision.delayMs, plan.signal);
    }
  }

  throw lastError ?? new Error('retry: no attempt was made');
}
