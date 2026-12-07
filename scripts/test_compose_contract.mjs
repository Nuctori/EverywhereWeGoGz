// 组合子契约测试：钉死「组合本身」的行为，以及改造前后的业务等价性。
//
// 这里不测某条业务规则对不对（那是 audit 的职责），只测三件事：
// 1) 组合子满足它声称的代数性质（结合律、单位元、稳定排序、缓存命中）；
// 2) tour-filter 的规则表与旧的 if 链判定完全一致（explainRejection ⇔ isLikelyNonTour）；
// 3) 在真实 tours-list.json 上成立，而不是只在小样本里成立。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { allOf, anyOf, memoize, not, pipe, sortBy } from '../src/lib/compose.ts';
import { explainRejection, isLikelyNonTour } from '../src/lib/tour-filter.ts';

/* ------------------------------------------------------------------ */
// 1. pipe：从左到右，且满足结合律
/* ------------------------------------------------------------------ */
{
  const inc = (x) => x + 1;
  const double = (x) => x * 2;
  assert.equal(pipe(inc)(3), 4);
  assert.equal(pipe(inc, double)(3), 8, 'pipe must compose left-to-right');
  assert.equal(pipe(inc, double, inc)(3), 9);

  for (const value of [-3, 0, 7]) {
    assert.equal(
      pipe(pipe(inc, double), inc)(value),
      pipe(inc, pipe(double, inc))(value),
      'pipe must be associative',
    );
  }
}

/* ------------------------------------------------------------------ */
// 2. 谓词代数：单位元 + 析取/合取/取反
/* ------------------------------------------------------------------ */
{
  const isEven = (n) => n % 2 === 0;
  const isPositive = (n) => n > 0;

  assert.equal(anyOf()(1), false, 'empty disjunction is false');
  assert.equal(allOf()(1), true, 'empty conjunction is true');
  assert.equal(anyOf(isEven, isPositive)(-3), false);
  assert.equal(anyOf(isEven, isPositive)(-2), true);
  assert.equal(allOf(isEven, isPositive)(-2), false);
  assert.equal(allOf(isEven, isPositive)(4), true);
  assert.equal(not(isEven)(3), true);
  assert.equal(not(isEven)(4), false);
}

/* ------------------------------------------------------------------ */
// 3. sortBy：默认降序、asc 升序、多键字典序、稳定、Infinity 不吞排序
/* ------------------------------------------------------------------ */
{
  const rows = [{ n: 3, id: 'a' }, { n: 1, id: 'b' }, { n: 3, id: 'c' }];

  assert.deepEqual(
    sortBy([{ value: (row) => row.n }])(rows).map((row) => row.id),
    ['a', 'c', 'b'],
    'default direction is desc and ties stay stable',
  );
  assert.deepEqual(
    sortBy([{ value: (row) => row.n, direction: 'asc' }])(rows).map((row) => row.id),
    ['b', 'a', 'c'],
    'asc direction',
  );

  // 多键：先按 group 降序，同组再按 score 降序
  const multi = [
    { group: 1, score: 5, id: 'a' },
    { group: 2, score: 1, id: 'b' },
    { group: 1, score: 9, id: 'c' },
  ];
  assert.deepEqual(
    sortBy([{ value: (row) => row.group }, { value: (row) => row.score }])(multi).map((row) => row.id),
    ['b', 'c', 'a'],
  );

  // 未知价格（Infinity）必须排在已知价格之后，且两个 Infinity 之间保持稳定
  const priced = [
    { price: Number.POSITIVE_INFINITY, id: 'unknown-a' },
    { price: 5, id: 'cheap' },
    { price: Number.POSITIVE_INFINITY, id: 'unknown-b' },
    { price: 9, id: 'dear' },
  ];
  assert.deepEqual(
    sortBy([{ value: (row) => row.price, direction: 'asc' }])(priced).map((row) => row.id),
    ['cheap', 'dear', 'unknown-a', 'unknown-b'],
  );

  // 不修改输入
  assert.deepEqual(rows.map((row) => row.id), ['a', 'b', 'c']);
}

/* ------------------------------------------------------------------ */
// 4. memoize：内容键命中、不同键分离、到达上限整体清空
/* ------------------------------------------------------------------ */
{
  let computes = 0;
  const resolve = memoize(
    (key) => key.id,
    (key) => {
      computes += 1;
      return key.id.toUpperCase();
    },
  );

  assert.equal(resolve({ id: 'x' }), 'X');
  assert.equal(resolve({ id: 'x' }), 'X', 'same content key must hit the cache');
  assert.equal(computes, 1);
  assert.equal(resolve({ id: 'y' }), 'Y');
  assert.equal(computes, 2);

  let cappedComputes = 0;
  const capped = memoize(
    (n) => String(n),
    (n) => {
      cappedComputes += 1;
      return n * 10;
    },
    { max: 2 },
  );
  assert.equal(capped(1), 10);
  assert.equal(capped(2), 20);
  assert.equal(capped(3), 30); // 到达上限：整体清空后写入
  assert.equal(cappedComputes, 3);
  assert.equal(capped(3), 30);
  assert.equal(cappedComputes, 3, 'recent entry must stay cached');
  assert.equal(capped(1), 10, 'value must still be correct after eviction');
}

/* ------------------------------------------------------------------ */
// 5. tour-filter：每条规则一个具名用例，且 explainRejection 与判定一致
/* ------------------------------------------------------------------ */
{
  const tour = (overrides = {}) => ({
    title: '桂林山水双飞4日游',
    bookingUrl: 'https://example.com/tour/1',
    source: '测试社',
    price: 999,
    ...overrides,
  });
  const cases = [
    ['base tour is displayable', tour(), false],
    ['empty title', tour({ title: '' }), true],
    ['ad copy', tour({ title: '亲子游扫码可进活动群' }), true],
    ['ticket url', tour({ bookingUrl: 'https://example.com/tickets/1' }), true],
    ['hotel url', tour({ bookingUrl: 'https://example.com/hotel/1' }), true],
    ['cheap kanghui cct page', tour({ source: '康辉', bookingUrl: 'https://cctpage.com/p/1', price: 120 }), true],
    ['kanghui cct page above price floor', tour({ source: '康辉', bookingUrl: 'https://cctpage.com/p/1', price: 500 }), false],
    ['ticket product', tour({ title: '广州塔门票' }), true],
    ['transport only', tour({ title: '广州到珠海直通车单程' }), true],
    ['free travel transport', tour({ title: '云南自由行拼车' }), true],
    ['merchandise', tour({ title: '阳澄湖大闸蟹礼盒' }), true],
    ['merchandise with strong tour signal', tour({ title: '温泉酒店礼盒2天游' }), false],
    ['merchandise brand', tour({ title: 'NUSPA 双肩包' }), true],
    ['cheap guangzhilv', tour({ source: '广之旅', price: 99, title: '乡村休闲游' }), true],
    ['guangzhilv with strong tour signal', tour({ source: '广之旅', price: 99 }), false],
  ];

  for (const [label, input, expected] of cases) {
    assert.equal(isLikelyNonTour(input), expected, label);
    assert.equal(
      explainRejection(input).length > 0,
      expected,
      `${label}: explainRejection must agree with isLikelyNonTour`,
    );
  }

  assert.deepEqual(explainRejection(tour({ title: '' })), ['empty-title']);
  assert.deepEqual(explainRejection(tour()), []);
}

/* ------------------------------------------------------------------ */
// 6. 派生视图共享：标题只读取一次（回归守卫）
//
// 规则如果各自 compact(tour.title)，一次判定会读取 title 近 10 次；5853 条真实
// 目录上实测 228ms vs 110ms（共享视图）。用 getter 计数把「派生只算一次」钉成
// 契约，防止再次退化成「组合 = 重复计算」。
/* ------------------------------------------------------------------ */
{
  const titleReads = { count: 0 };
  const candidate = {
    get title() {
      titleReads.count += 1;
      return '桂林山水双飞4日游';
    },
    bookingUrl: 'https://example.com/tour/1',
  };

  assert.equal(isLikelyNonTour(candidate), false);
  assert.equal(titleReads.count, 1, 'derived title must be read once per verdict');

  // explainRejection 不短路、会评估全部规则，但同样只读一次派生视图。
  titleReads.count = 0;
  assert.deepEqual(explainRejection(candidate), []);
  assert.equal(titleReads.count, 1, 'explainRejection must share the same derived view');
}

/* ------------------------------------------------------------------ */
// 7. sortBy：与改造前手写字典序比较器等价（固定种子随机行）
/* ------------------------------------------------------------------ */
{
  const makeRows = (seed) => {
    let state = seed;
    const next = () => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return state / 2 ** 32;
    };
    return Array.from({ length: 200 }, (_, index) => ({
      id: index,
      hardConflictCount: Math.floor(next() * 3),
      demandSatisfied: Math.floor(next() * 4),
      destinationHits: Math.floor(next() * 2),
      budgetFitTier: Math.floor(next() * 5) - 2,
      price: next() < 0.15 ? Number.POSITIVE_INFINITY : Math.round(next() * 3000),
    }));
  };

  const keys = [
    { value: (row) => row.hardConflictCount, direction: 'asc' },
    { value: (row) => row.demandSatisfied },
    { value: (row) => row.destinationHits },
    { value: (row) => row.budgetFitTier },
    { value: (row) => row.price, direction: 'asc' },
  ];

  // 参考实现：与重构前 enforceLowPricePreference 的比较器逐行一致。
  const reference = (rows) =>
    rows
      .map((row, index) => ({ row, index }))
      .sort((left, right) => {
        for (const key of keys) {
          const gap =
            key.direction === 'asc'
              ? key.value(left.row) - key.value(right.row)
              : key.value(right.row) - key.value(left.row);
          if (Number.isNaN(gap)) continue;
          if (gap) return gap;
        }
        return left.index - right.index;
      })
      .map(({ row }) => row.id);

  for (const seed of [1, 7, 42, 2026]) {
    const rows = makeRows(seed);
    assert.deepEqual(
      sortBy(keys)(rows).map((row) => row.id),
      reference(rows),
      `sortBy must match the legacy comparator (seed ${seed})`,
    );
  }
}

/* ------------------------------------------------------------------ */
// 8. 真实数据：解释与判定必须逐条一致（不是抽样）
/* ------------------------------------------------------------------ */
{
  const dataPath = fileURLToPath(new URL('../public/data/tours-list.json', import.meta.url));
  const tours = JSON.parse(readFileSync(dataPath, 'utf8'));
  assert.ok(Array.isArray(tours) && tours.length > 100, 'tours-list.json must contain the real catalog');

  let rejected = 0;
  for (const entry of tours) {
    const explained = explainRejection(entry).length > 0;
    assert.equal(
      explained,
      isLikelyNonTour(entry),
      `rule/verdict mismatch on tour ${entry?.id ?? entry?.title ?? '(unknown)'}`,
    );
    if (explained) rejected += 1;
  }

  assert.ok(rejected > 0, 'sanity: the catalog must contain some non-tour rows');
  assert.ok(rejected < tours.length, 'sanity: the catalog must contain displayable tours');
  console.log(`PASS compose contract; real catalog: ${tours.length} rows, ${rejected} rejected`);
}
