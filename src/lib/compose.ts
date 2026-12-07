/**
 * 组合子层：把「串联 / 判别 / 排序 / 记忆」这些正交操作从业务分支里剥出来。
 *
 * 这里只放纯函数与极小状态（记忆缓存）；副作用组合子（超时、取消、重试、竞速）
 * 不在这里，避免把一个纯代数层变成 async 工具箱。
 *
 * 使用原则：
 * - 组合子只负责「怎么串」，领域规则仍写在业务模块里、保持中文命名；
 * - 不追求 point-free：每一步都是有名字的函数，组合层只做连接；
 * - 一个组合子只做一件事，行为由下方的契约测试钉死。
 */

export type Predicate<T> = (value: T) => boolean;

/* ------------------------------------------------------------------ *
 * pipe：从左到右串联一元函数
 * ------------------------------------------------------------------ */

export function pipe<A, B>(first: (value: A) => B): (value: A) => B;
export function pipe<A, B, C>(first: (value: A) => B, second: (value: B) => C): (value: A) => C;
export function pipe<A, B, C, D>(
  first: (value: A) => B,
  second: (value: B) => C,
  third: (value: C) => D,
): (value: A) => D;
export function pipe<A, B, C, D, E>(
  first: (value: A) => B,
  second: (value: B) => C,
  third: (value: C) => D,
  fourth: (value: D) => E,
): (value: A) => E;
export function pipe<A, B, C, D, E, F>(
  first: (value: A) => B,
  second: (value: B) => C,
  third: (value: C) => D,
  fourth: (value: D) => E,
  fifth: (value: E) => F,
): (value: A) => F;
export function pipe(...steps: Array<(value: never) => unknown>): (value: never) => unknown {
  return (value: never) => steps.reduce<unknown>((current, step) => step(current as never), value);
}

/* ------------------------------------------------------------------ *
 * anyOf / allOf / not：谓词代数
 * ------------------------------------------------------------------ */

/** 析取。空列表恒为 false（逻辑或的单位元），便于「零条规则 = 不过滤」。 */
export function anyOf<T>(...predicates: ReadonlyArray<Predicate<T>>): Predicate<T> {
  return (value) => predicates.some((predicate) => predicate(value));
}

/** 合取。空列表恒为 true（逻辑与的单位元）。 */
export function allOf<T>(...predicates: ReadonlyArray<Predicate<T>>): Predicate<T> {
  return (value) => predicates.every((predicate) => predicate(value));
}

export function not<T>(predicate: Predicate<T>): Predicate<T> {
  return (value) => !predicate(value);
}

/* ------------------------------------------------------------------ *
 * sortBy：用「键表」替代手写比较器
 * ------------------------------------------------------------------ */

export interface SortKey<T> {
  /** 取值函数：返回有限数字；NaN 视为「该键无区分度」，交由后续键与稳定序决定。 */
  value: (item: T) => number;
  /** 默认 desc：分数/命中数这类键天然是「越大越靠前」；价格、冲突数用 asc。 */
  direction?: 'asc' | 'desc';
}

function compareByKeys<T>(keys: readonly SortKey<T>[], left: T, right: T): number {
  for (const key of keys) {
    const leftValue = key.value(left);
    const rightValue = key.value(right);
    const gap = key.direction === 'asc' ? leftValue - rightValue : rightValue - leftValue;
    // Infinity - Infinity = NaN：两边同价（或同为未知价）时该键不构成区分。
    if (Number.isNaN(gap)) continue;
    if (gap !== 0) return gap;
  }
  return 0;
}

/**
 * 多键字典序排序，天然稳定（同键按传入顺序）。
 *
 * 与手写 `for (const key of keys) { const gap = right[key] - left[key]; ... }`
 * 等价，但把「有哪些键、各自的升降序」变成可见的数据，而不是埋在比较器控制流里。
 */
export function sortBy<T>(keys: readonly SortKey<T>[]): (items: readonly T[]) => T[] {
  return (items) =>
    items
      .map((item, index) => ({ item, index }))
      .sort((left, right) => compareByKeys(keys, left.item, right.item) || left.index - right.index)
      .map(({ item }) => item);
}

/* ------------------------------------------------------------------ *
 * memoize：内容键缓存（替代散落各处的 WeakMap/Map 手写缓存）
 * ------------------------------------------------------------------ */

export interface MemoizeOptions {
  /** 条目上限；到达上限后整体清空（与仓库既有的手写缓存策略一致，不做 LRU 精度）。 */
  max?: number;
}

/**
 * 按 `keyOf` 派生的内容键缓存 `compute` 的结果。
 *
 * 用内容键而不是对象引用，是因为候选数组每轮重渲染都会重建对象；
 * 引用键在 React 里几乎永远不命中。
 */
export function memoize<T, R>(
  keyOf: (input: T) => string,
  compute: (input: T) => R,
  options: MemoizeOptions = {},
): (input: T) => R {
  const cache = new Map<string, R>();
  const max = options.max ?? Number.POSITIVE_INFINITY;
  return (input) => {
    const key = keyOf(input);
    if (cache.has(key)) return cache.get(key) as R;
    const value = compute(input);
    if (cache.size >= max) cache.clear();
    cache.set(key, value);
    return value;
  };
}
