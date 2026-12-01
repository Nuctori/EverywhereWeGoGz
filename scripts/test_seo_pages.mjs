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

function build(t, tours, base = 'EverywhereWeGoGz') {
  const root = mkdtempSync(join(tmpdir(), 'ewg-seo-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'data'));
  writeFileSync(join(root, 'index.html'), fixture);
  writeFileSync(join(root, 'data/tours-list.json'), JSON.stringify(tours));
  writeFileSync(join(root, 'data/tours-meta.json'), JSON.stringify({ latestUpdatedAt: '2026-11-30T14:32:59' }));
  const run = spawnSync(process.execPath, ['scripts/generate_seo_pages.mjs', root, date], { env: { ...process.env, APP_BASE: base }, encoding: 'utf8' });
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
    assert.match(html, /data-seo-event="seo_tour_detail_click"/);
    assert.match(html, /data-seo-event="seo_supplier_outbound_click"/);
    assert.match(html, /价格|参考价/);
    assert.ok(sitemap.includes(`<loc>${origin}${route}</loc>`));
  }
  assert.equal((sitemap.match(/<loc>/g) || []).length, 6);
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
    ] } },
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
