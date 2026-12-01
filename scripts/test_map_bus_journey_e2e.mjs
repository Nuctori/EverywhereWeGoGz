import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { preview } from 'vite';

const previewServer = process.env.MAP_E2E_URL ? null : await preview({
  base: '/EverywhereWeGoGz/', preview: { host: '127.0.0.1', port: 0 },
});
const url = process.env.MAP_E2E_URL || previewServer.resolvedUrls.local[0];
const point = (name, lng, role) => ({ name, lat: 23.13, lng, role, precision: 'node' });
const routes = [
  ['first', '一号巴士', [point('西侧客运站', 113.251, 'board'), point('中转换乘下车站', 113.4, 'alight')]],
  ['second', '二号巴士', [point('中转换乘上车站', 113.425, 'board'), point('东侧客运站', 113.549, 'alight')]],
  ['direct', '直达巴士', [point('西侧另一上车站', 113.297, 'board'), point('东侧另一客运站', 113.503, 'alight')]],
].map(([id, name, stops]) => ({ id, name, stops, coordinateSystem: 'wgs84', originCity: '广州市', destinationCity: '惠州市', departTimes: [], priceFen: null }));
const data = { generatedAt: '2026-11-30', source: { providers: ['fixture'] }, routes };
let browser;
try {
  browser = await chromium.launch({ headless: true });
  for (const viewport of [{ width: 1360, height: 900 }, { width: 390, height: 720 }]) {
    const page = await browser.newPage({ viewport, serviceWorkers: 'block' });
    await page.addInitScript(({ legacy }) => {
      sessionStorage.setItem('ewg:user-city', '广州');
      if (legacy) Object.defineProperty(AbortSignal, 'any', { value: undefined, configurable: true });
    }, { legacy: viewport.width < 640 });
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.stack || error.message));
    let releasePlaces;
    const placesLoaded = new Promise((resolve) => { releasePlaces = resolve; });
    await page.route('**/data/geo-places.json*', async (route) => {
      await placesLoaded;
      await route.fulfill({ json: [] });
    });
    const linesLoaded = page.waitForResponse((response) => response.url().includes('/data/bus-lines.json'));
    let failExtra = true;
    let releaseStalled;
    const stalled = new Promise((resolve) => { releaseStalled = resolve; });
    await page.route(/\/data\/bus-lines(?:-[a-z]+)?\.json(?:\?|$)/, (route) => {
      if (route.request().url().includes('/bus-lines.json')) return route.fulfill({ json: data });
      if (failExtra && viewport.width > 640) return stalled;
      if (failExtra) return route.fulfill({ status: 503 });
      const id = new URL(route.request().url()).pathname.split('/').at(-1);
      return route.fulfill({ json: { ...data, routes: [{ ...routes[0], id, name: id,
        stops: [point(`${id}起点`, 117, 'board'), point(`${id}终点`, 118, 'alight')],
      }] } });
    });
    let requests = 0;
    await page.route('https://photon.komoot.io/api/**', (route) => {
      requests++;
      const q = new URL(route.request().url()).searchParams.get('q');
      if (q === '服务失败示例') return route.fulfill({ status: 503 });
      if (q === '无法识别示例') return route.fulfill({ json: { features: [] } });
      assert.equal(q, '测试西侧街区');
      return route.fulfill({ json: { features: [{ properties: { name: q, type: 'district', city: '广州市' }, geometry: { coordinates: [113.25, 23.13] } }] } });
    });
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    if (viewport.width < 640) {
      await page.getByRole('button', { name: /目的地地图|线路地图|打开地图|看地图/ }).first().click({ timeout: 15000 });
    }
    await page.getByRole('button', { name: '点亮巴士线路' }).click();
    const open = page.getByRole('button', { name: '查路线', exact: true });
    await open.waitFor({ state: 'visible', timeout: 5000 });
    await open.click();
    const panel = page.getByRole('region', { name: '巴士路线查询' });
    const origin = panel.getByRole('combobox', { name: '出发地' });
    const destination = panel.getByRole('combobox', { name: '目的地' });
    const submit = panel.getByRole('button', { name: '查询巴士路线' });
    await linesLoaded;
    await panel.getByText('正在加载地点与线路…').waitFor({ timeout: 5000 });
    assert.equal(await submit.isDisabled(), true, 'do not disclose a query while the local catalog is still loading');
    releasePlaces();
    await panel.getByText(/部分本地地点未加载/).waitFor({ timeout: 18000 });
    releaseStalled();
    await origin.fill('测试西侧街区');
    await destination.fill('东侧客运站');
    await submit.click();
    await panel.getByText(/已加载的地点中找不到这个出发地/).waitFor();
    assert.equal(requests, 0, 'unavailable supplementary lines must not disclose the query');
    failExtra = false;
    await panel.getByRole('button', { name: '重试加载地点' }).click();
    await page.waitForFunction(() => !document.querySelector('button[aria-label="查询巴士路线"]')?.disabled);
    await panel.getByText(/部分本地地点未加载/).waitFor({ state: 'hidden' });
    await origin.fill('西侧客运');
    await panel.getByRole('option', { name: /西侧客运站/ }).waitFor();
    await origin.press('ArrowDown');
    await origin.press('Enter');
    assert.equal(await origin.inputValue(), '西侧客运站');
    await destination.fill('东侧客运站');
    await submit.click();
    const results = panel.locator('[data-bus-journey-result]');
    await results.first().waitFor({ timeout: 8000 }).catch(async (error) => { console.log(await panel.innerText()); throw error; });
    assert.match(await results.first().innerText(), /换乘一次[\s\S]*一号巴士[\s\S]*自行安排[\s\S]*二号巴士/);
    assert.match(await results.nth(1).innerText(), /直达/);
    assert.equal(await page.locator('path.bus-line-detail, path.bus-route-line').count(), 0, 'planning results must not sit on top of unrelated browse lines');
    assert.equal(requests, 0);
    await results.first().getByRole('button', { name: '在地图查看' }).click();
    await page.locator('.bus-journey-leg').first().waitFor({ state: 'attached' });
    assert.equal(await page.locator('.bus-journey-leg').count(), 2);
    assert.equal(await page.locator('.bus-journey-connection').count(), 1);
    assert.equal(await page.locator('path.bus-line-detail, path.bus-route-line').count(), 0, 'selected itinerary must be the only bus lines on the map');
    await panel.getByRole('button', { name: '交换出发地和目的地' }).click();
    await submit.click();
    await panel.getByText(/没有找到符合条件的巴士线路/).waitFor();
    await panel.getByRole('button', { name: '交换出发地和目的地' }).click();
    await origin.fill('服务失败示例');
    assert.equal(requests, 0, 'typing must not call geocoder');
    await submit.click();
    await panel.getByText(/地点服务暂时不可用/).waitFor();
    await origin.fill('无法识别示例');
    await submit.click();
    await panel.getByText(/找不到这个出发地/).waitFor();
    await origin.fill('测试西侧街区');
    await submit.click();
    await panel.getByRole('button', { name: /测试西侧街区.*广州市/ }).click();
    await submit.click();
    await results.first().waitFor();
    assert.equal(requests, 3);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    assert.deepEqual(errors, []);
    await page.close();
    console.log(`Bus journey browser flow passed at ${viewport.width}px`);
  }
} finally {
  try { await browser?.close(); }
  finally { if (previewServer) await new Promise((resolve) => previewServer.httpServer.close(resolve)); }
}
