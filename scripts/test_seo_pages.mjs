import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { test } from 'node:test';

const origin = 'https://nuctori.github.io/EverywhereWeGoGz/';
const cities = [['huizhou', '惠州'], ['foshan', '佛山'], ['shaoguan', '韶关'], ['zhuhai', '珠海'], ['jiangmen', '江门']];
const date = '2026-12-01';
const read = (root, path) => readFileSync(join(root, path), 'utf8');
const fixture = '<html lang="zh-CN"><head><title>首页</title></head><body><div id="root"></div><script type="module" src="/existing.js"></script></body></html>';

function build(t, tours, base = 'EverywhereWeGoGz', { meta = { latestUpdatedAt: '2026-11-30T14:32:59' }, entries = {}, expectFailure = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'ewg-seo-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'data'));
  writeFileSync(join(root, 'index.html'), fixture);
  writeFileSync(join(root, 'data/tours-list.json'), JSON.stringify(tours));
  writeFileSync(join(root, 'data/tours-meta.json'), JSON.stringify(meta));
  const cache = join(root, 'availability.json');
  writeFileSync(cache, JSON.stringify({ entries }));
  const run = spawnSync(process.execPath, ['scripts/generate_seo_pages.mjs', root, date, cache], { env: { ...process.env, APP_BASE: base }, encoding: 'utf8' });
  if (expectFailure) {
    assert.notEqual(run.status, 0);
    return run.stderr;
  }
  assert.equal(run.status, 0, run.stderr);
  return root;
}

test('eligible catalog renders home and five canonical discoverable comparison pages', t => {
  const root = build(t, cities.flatMap(([slug, city]) => Array.from({ length: 3 }, (_, i) => ({
    id: `tour_${slug}_${i}`, sourceId: `vendor:${slug}:${i}`, source: `供应商 ${i % 2}`,
    title: `广州出发${city}线路 ${i}`, destination: city, duration: 2, price: 99 + i,
    priceUnit: '人', bookingUrl: `https://example.com/${slug}/${i}`, departureDate: '2026-12-10',
    dataQuality: { fieldSources: { price: 'source', departureDates: 'source' } },
  }))));
  const home = read(root, 'index.html');
  const sitemap = read(root, 'sitemap.xml');
  assert.match(home, /<h1>[^<]*广州[^<]*<\/h1>/);
  assert.ok(home.includes('src="/existing.js"'));
  assert.ok(home.includes(`rel="canonical" href="${origin}"`));
  for (const [slug, city] of cities) {
    const route = `destinations/${slug}/`;
    const html = read(root, `${route}index.html`);
    assert.ok(home.includes(`href="/EverywhereWeGoGz/${route}"`));
    assert.ok(html.includes(`rel="canonical" href="${origin}${route}"`));
    assert.match(html, new RegExp(`<h1>[^<]*${city}[^<]*</h1>`));
    assert.ok(!html.includes('noindex'));
    assert.match(html, /href="\/EverywhereWeGoGz\/#tour\?.*?" data-seo-event="seo_tour_detail_click"/);
    assert.match(html, /data-seo-event="seo_supplier_outbound_click"/);
    assert.match(html, /价格|参考价/);
    assert.ok(sitemap.includes(`<loc>${origin}${route}</loc>`));
  }
  assert.equal((sitemap.match(/<loc>/g) || []).length, 6);
});

test('weak network: HTML alone exposes a safe first route and a working static comparison link per city', t => {
  const tours = cities.flatMap(([slug, city]) => Array.from({ length: 4 }, (_, i) => ({
    id: `${slug}-${i}`, source: `来源 ${i % 2}`, destination: city, duration: 2,
    title: i ? `${city} &lt;script&gt; $& ${i}` : '过期项目', bookingUrl: `https://example.com/${slug}/${i}`,
    price: 100 + i, priceUnit: '人', departureDate: i ? '2026-12-10' : '2026-11-01',
    dataQuality: { fieldSources: { price: slug === 'foshan' ? 'unknown' : 'source', departureDates: 'source' } },
  })));
  for (const base of ['', 'EverywhereWeGoGz']) {
    const root = build(t, tours, base);
    const preview = read(root, 'index.html').match(/<div id="root">([\s\S]*?)<\/main>/)?.[1];
    assert.ok(preview);
    assert.doesNotMatch(preview, /<script|<img|<link|过期项目|\.json|#tour\?/);
    assert.equal((preview.match(/<article/g) ?? []).length, cities.length);
    assert.match(preview, /来源 1 · 2 天 · 参考价 ¥101 \/ 人 · 班期 2026-12-10/);
    assert.match(preview, /价格待核实/);
    for (const [slug, city] of cities) {
      const route = `destinations/${slug}/`;
      const prefix = base ? `/${base}/` : '/';
      assert.ok(preview.includes(`href="${prefix}${route}#seo-tours">${city} · ${city} &lt;script&gt; $&amp; 1`));
      assert.ok(read(root, `${route}index.html`).includes('id="seo-tours"'));
    }
  }
});

test('thin or misleading data does not enter sitemap or impersonate a quote or live departure', t => {
  const route = { id: 'tour_42', sourceId: 'vendor:42', source: '来源', destination: '珠海', title: '珠海 &lt;script&gt; & 测试', duration: 2, price: 88, priceUnit: '人', bookingUrl: 'https://example.com/42?a=1&b=2', geo: { destination: { city: '珠海', province: '广东' }, departure: { city: '广州' } }, dataQuality: { fieldSources: { price: 'unknown', departureDates: 'source' } } };
  const root = build(t, [
    { ...route, title: '过期项目', departureDate: '2026-11-30' },
    { ...route, title: '不安全链接', bookingUrl: 'javascript:alert(1)' },
    { ...route, title: '外地出发', geo: { ...route.geo, departure: { city: '佛山' } } },
    { ...route, title: '错误地区', geo: { ...route.geo, destination: { city: '莫斯科', province: '莫斯科' } } },
    { ...route, departureDates: ['2026-11-30', '2026-12-99', '2026-12-10'], boarding: { points: [
      { name: '甲站 09:10乙站', time: '08:30' }, { name: '丙站', time: '10:15', quota: '4人起接' },
    ], raw: '集合地点：10:15丙站（4人起接）' } },
  ]);
  const page = read(root, 'destinations/zhuhai/index.html');
  assert.match(page, /noindex,follow/);
  assert.doesNotMatch(page, /过期项目|不安全链接|外地出发|错误地区|2026-11-30<\/time>[^\n]*班期|2026-12-99|¥88|<script>/);
  assert.match(page, /&lt;script&gt;/);
  assert.match(page, /2026-12-10/);
  assert.match(page, /价格待核实/);
  assert.doesNotMatch(page, /甲站/);
  assert.match(page, /丙站 10:15（4人起接）/);
  assert.match(page, /a=1&amp;b=2/);
  assert.doesNotMatch(read(root, 'sitemap.xml'), /destinations\//);
  assert.doesNotMatch(read(root, 'index.html'), /destinations\/zhuhai\//);
});

test('explicit origins, conflicting geography, lodging-only offers and cached dead links are excluded', t => {
  const originTour = { source: '来源', destination: '佛山', duration: 2, dataQuality: { fieldSources: { departureDates: 'source' } } };
  const cases = [
    { title: '【佛山始发】深圳、南沙2天' },
    { title: '【深圳北站出发】佛山2天' },
    { title: '魅力韶关2天', geo: { destination: { city: '韶关', province: '广东', level: 'city' } } },
    { title: '广东佛山顺德罗浮宫索菲特酒店住宿套餐' },
    { title: '佛山已下架跟团游' },
    { title: '广州往返佛山体验2天', departureDate: '2026-12-23', dataQuality: { isDepartureDateReliable: false, fieldSources: { departureDates: 'source' } } },
    { title: '佛山酒店近万达', meta: { sourceAttributes: { productType: 'FREE_TOUR' } } },
    { title: '时间戳已过期', departureDate: '2026-11-30T23:59:59+08:00' },
    { title: '缓存时间损坏' },
    { title: '佛山短途体验', geo: { departure: { city: '广州', source: 'inferred', confidence: 'low' } }, boarding: { raw: '酒店的入住时间为15:00点后', points: [{name: '点后', time: '15:00'}] } },
  ];
  const entries = { 'https://example.com/4': { category: 'unavailable', checked_at: '2026-11-30T12:00:00Z' }, 'https://example.com/8': { category: 'unavailable', checked_at: 'invalid' } };
  const root = build(t, cases.map((x, i) => ({ ...originTour, ...x, id: `tour_${i}`, bookingUrl: `https://example.com/${i}` })), 'EverywhereWeGoGz', { entries });
  const html = read(root, 'destinations/foshan/index.html');
  assert.doesNotMatch(html, /佛山始发|深圳北站出发|魅力韶关|住宿套餐|已下架跟团游|2026-12-23|佛山酒店近万达|时间戳已过期|缓存时间损坏|点后/);
  assert.match(html, /佛山短途体验[\s\S]*?广州上车待核实/);
  assert.match(html, /广州往返佛山体验/);
});

test('malformed dates and links and contradictory durations cannot qualify an indexable page', t => {
  const common = { destination: '珠海', duration: 3, dataQuality: { fieldSources: { departureDates: 'source' } } };
  const root = build(t, [
    { ...common, id: 'bad-day', source: '来源甲', title: '非法班期', departureDate: '2026-02-30', bookingUrl: 'https://example.com/day' },
    { ...common, id: 'bad-link', source: '康辉', title: '非法链接', bookingUrl: 'javascript:alert(1)' },
    { ...common, id: 'bad-duration', source: '来源乙', title: '澳门、珠海2天', bookingUrl: 'https://example.com/duration' },
  ]);
  const page = read(root, 'destinations/zhuhai/index.html');
  assert.doesNotMatch(page, /非法班期|非法链接|澳门、珠海2天/);
  assert.match(page, /noindex,follow/);
  assert.doesNotMatch(read(root, 'sitemap.xml'), /destinations\/zhuhai/);
});

test('metadata of the wrong type fails closed with an actionable error', t => {
  assert.match(build(t, [], 'EverywhereWeGoGz', { meta: { latestUpdatedAt: 123 }, expectFailure: true }), /Invalid tours-meta\.json: latestUpdatedAt/);
});

test('local root build uses root asset and app paths but publishes no alternate sitemap', t => {
  const root = build(t, [], '');
  const html = read(root, 'destinations/zhuhai/index.html');
  assert.match(html, /href="\/seo\/pages.css"/);
  assert.match(html, /href="\/"/);
  assert.throws(() => read(root, 'sitemap.xml'), { code: 'ENOENT' });
});

test('static page analytics records allowed clicks without intercepting navigation or sending tour URLs', () => {
  const dataLayer = [], events = [], listeners = {};
  const document = { body: { dataset: { seoDestination: 'zhuhai' } }, addEventListener: (type, callback) => { listeners[type] = callback; } };
  const window = { dataLayer, dispatchEvent: event => events.push(event) };
  class CustomEvent { constructor(type, { detail }) { this.type = type; this.detail = detail; } }
  runInNewContext(read('.', 'public/seo/events.js'), { window, document, CustomEvent });
  const click = (name, button = 0, type = 'click') => listeners[type]({ type, button, target: { closest: () => ({ dataset: { seoEvent: name }, href: 'https://private.invalid' }) } });
  click('seo_tour_detail_click');
  click('seo_supplier_outbound_click', 1, 'auxclick');
  click('seo_supplier_outbound_click', 2, 'auxclick');
  click('unrecognized');
  assert.deepEqual(JSON.parse(JSON.stringify(dataLayer)), [
    { event: 'seo_tour_detail_click', destination: 'zhuhai' },
    { event: 'seo_supplier_outbound_click', destination: 'zhuhai' },
  ]);
  assert.deepEqual(events.map(e => e.type), ['tour-analytics', 'tour-analytics']);
});
