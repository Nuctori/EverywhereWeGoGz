import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

const site = 'https://nuctori.github.io/EverywhereWeGoGz/';
const base = new URL(site).pathname;
const online = process.argv[2] === '--online';
const dist = resolve('dist');
const read = async (path) => {
  if (!online) return readFile(resolve(dist, path.endsWith('/') || !path ? `${path}index.html` : path), 'utf8');
  const response = await fetch(new URL(path, site), { redirect: 'error', signal: AbortSignal.timeout(15000) });
  assert.equal(response.status, 200, response.url);
  if (!path || path.endsWith('/')) assert.match(response.headers.get('content-type') ?? '', /text\/html/);
  return response.text();
};
const sitemap = await read('sitemap.xml');
const urls = [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map(match => match[1]);
assert.equal(urls[0], site);
assert.equal(new Set(urls).size, urls.length);
const home = await read('');
const linked = [...home.matchAll(/href="(\/EverywhereWeGoGz\/destinations\/[a-z]+\/)"/g)].map(match => new URL(match[1], site).href);
assert.deepEqual(linked, urls.slice(1));
if (process.argv.includes('--require-pilot')) assert.equal(urls.length, 6);
for (const canonical of urls) {
  assert.ok(canonical.startsWith(site));
  const path = canonical.slice(site.length);
  assert.match(path, /^(?:destinations\/[a-z]+\/)?$/);
  const html = path ? await read(path) : home;
  assert.equal((html.match(/<h1\b/g) ?? []).length, 1, canonical);
  assert.equal((html.match(/rel="canonical"/g) ?? []).length, 1, canonical);
  assert.ok(html.includes(`rel="canonical" href="${canonical}"`), canonical);
  assert.ok(!html.includes('noindex,follow'), canonical);
  if (path) {
    assert.ok(html.includes(`href="${base}"`), canonical);
    const count = (html.match(/class="seo-card"/g) ?? []).length;
    assert.ok(count >= 3, canonical);
    assert.equal((html.match(/data-seo-event="seo_supplier_outbound_click"/g) ?? []).length, count);
    assert.equal((html.match(/data-seo-event="seo_tour_detail_click"/g) ?? []).length, count);
    console.log(`${canonical} — ${count} tours`);
  }
}
if (online) {
  const response = await fetch(new URL('destinations/seo-verification-not-a-page/', site), { redirect: 'error', signal: AbortSignal.timeout(15000) });
  assert.equal(response.status, 404);
  const expectedCommit = process.env.SEO_EXPECTED_COMMIT;
  if (expectedCommit) assert.ok(home.includes(`v=${expectedCommit}`), 'Production HTML does not match the expected commit');
}
console.log(`Verified ${urls.length} canonical pages ${online ? 'on GitHub Pages' : 'in dist'}.`);
