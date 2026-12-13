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
    await page.route(/https:\/\/webrd0\d\.is\.autonavi\.com\//, (route) => route.fulfill({
      contentType: 'image/gif', body: Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64'),
    }));
    let releasePlaces;
    const placesLoaded = new Promise((resolve) => { releasePlaces = resolve; });
    await page.route('**/data/geo-places.json*', async (route) => {
      await placesLoaded;
      await route.fulfill({ json: [] });
    });
    const linesLoaded = page.waitForResponse((response) => response.url().includes('/data/bus-lines.json'));
    let failPrimary = viewport.width < 640;
    let failExtra = true;
    let releaseStalled;
    const stalled = new Promise((resolve) => { releaseStalled = resolve; });
    await page.route(/\/data\/bus-lines(?:-[a-z]+)?\.json(?:\?|$)/, (route) => {
      if (route.request().url().includes('/bus-lines.json')) return failPrimary
        ? route.fulfill({ status: 503 }) : route.fulfill({ json: data });
      if (failExtra && viewport.width > 640) return stalled;
      if (failExtra) return route.fulfill({ json: { invalidCatalog: true } });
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
      if (q === '虚拟海湾') return route.fulfill({ json: { features: [
        { properties: { name: '虚拟海湾东门', city: '惠州市' }, geometry: { coordinates: [113.56, 23.13] } },
        { properties: { name: '虚拟海湾西门', city: '惠州市' }, geometry: { coordinates: [113.55, 23.13] } },
      ] } });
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
    if (viewport.width > 640) {
      await page.locator('.bus-line-detail[data-bus-line="一号巴士"]').waitFor({ state: 'attached', timeout: 5000 });
      assert.equal(await page.getByText('正在补充其他巴士线路…', { exact: true }).isVisible(), true,
        'draw the primary catalog without waiting for the deliberately stalled supplemental feeds');
    }
    await open.click();
    const panel = page.getByRole('region', { name: '巴士路线查询' });
    const origin = panel.getByRole('combobox', { name: '出发地' });
    const destination = panel.getByRole('combobox', { name: '目的地' });
    const submit = panel.getByRole('button', { name: '查询巴士路线' });
    await linesLoaded;
    assert.equal(await submit.isDisabled(), true, 'do not disclose a query while the local catalog is still loading');
    const placesResponse = page.waitForResponse((response) => response.url().includes('/data/geo-places.json'));
    releasePlaces();
    await placesResponse;
    if (viewport.width > 640) {
      await page.getByText('正在加载地点', { exact: true }).waitFor({ state: 'hidden' });
      assert.equal(await submit.isDisabled(), true, 'the stalled supplemental feeds alone must keep the planner disabled');
      await origin.fill('测试西侧街区');
      await destination.fill('东侧客运站');
      await submit.locator('..').dispatchEvent('submit');
      assert.equal(await panel.getByText('正在查找最接近的巴士线路…').count(), 0, 'programmatic submit must also respect the catalog gate');
      assert.equal(requests, 0, 'a pending catalog must not disclose the query');
    }
    if (failPrimary) {
      await panel.getByText('巴士线路暂时无法加载。', { exact: false }).waitFor();
      assert.equal(await submit.isDisabled(), true, 'a failed primary catalog cannot enable planning');
      failPrimary = false;
      await panel.getByRole('button', { name: '重试加载', exact: true }).click();
      await submit.waitFor();
      await page.waitForFunction(() => !document.querySelector('button[aria-label="查询巴士路线"]')?.disabled);
    }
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
    await panel.getByRole('button', { name: '返回巴士线路浏览' }).click();
    const browse = page.getByRole('complementary', { name: '站点巴士线路列表' });
    const lookup = browse.getByRole('searchbox', { name: '筛选目的地' });
    const nearby = browse.getByRole('region', { name: '定位与附近巴士站' });
    await lookup.focus();
    for (const character of '虚拟海湾') {
      await page.keyboard.insertText(character);
      assert.equal(await nearby.count(), 0, 'typing a partial query must not show a no-match card');
      assert.equal(await browse.getByText(/没有经过「/).count(), 0);
    }
    await lookup.dispatchEvent('keydown', { key: 'Enter', isComposing: true });
    assert.equal(await nearby.count(), 0, 'Enter used to choose an IME candidate must not submit');
    await lookup.press('Enter');
    await nearby.waitFor();
    assert.equal(await nearby.count(), 1, 'one committed query has at most one fallback card');
    assert.equal(requests, 3);
    await nearby.getByRole('button', { name: '定位目的地并查近站' }).click();
    await nearby.getByRole('button', { name: /虚拟海湾东门/ }).click();
    const nearest = nearby.locator('[data-bus-nearby-result]').first();
    assert.match(await nearest.innerText(), /一趟巴士.*末段直线[\s\S]*广州市.*上车/);
    await nearest.getByRole('button', { name: '在地图看线路与末段' }).click();
    await page.locator('.bus-journey-last-mile').waitFor({ state: 'attached' });
    assert.equal(await page.locator('.bus-journey-last-mile').getAttribute('stroke-dasharray'), '5 7');
    const pin = page.locator('.bus-nearby-destination');
    await pin.click({ button: 'right' });
    const busHere = page.getByRole('button', { name: '大巴到这', exact: true });
    await busHere.waitFor({ timeout: 5000 });
    await page.keyboard.press('Escape');
    await busHere.waitFor({ state: 'detached' });
    assert.equal(await lookup.isVisible(), true, 'Escape closes the popup without closing the map');
    await pin.click({ button: 'right' });
    await busHere.click();
    await busHere.waitFor({ state: 'detached' });
    assert.equal(await destination.inputValue(), '地图选点');
    await origin.fill('西侧客运站');
    await submit.click();
    await results.first().waitFor();
    assert.equal(requests, 4, 'a clicked map destination must not be sent to a geocoder');
    await results.first().getByRole('button', { name: '在地图查看' }).click();
    await page.locator('.bus-journey-map-destination').waitFor({ state: 'attached' });
    await page.locator('.bus-journey-map-last-mile').waitFor({ state: 'attached' });
    await panel.getByRole('button', { name: '返回巴士线路浏览' }).click();
    await lookup.fill('东侧客运站');
    assert.equal(await browse.locator('[data-bus-line-id="second"]').count(), 0, 'editing does not commit new results');
    await browse.getByRole('button', { name: '筛选', exact: true }).click();
    await browse.locator('[data-bus-line-id="second"]').waitFor();
    assert.equal(await nearby.count(), 0);
    await page.locator('.bus-journey-last-mile').waitFor({ state: 'detached' });
    await lookup.fill('虚拟海湾');
    await lookup.press('Enter');
    await nearby.waitFor();
    assert.equal(await nearby.count(), 1, 'repeated searches do not stack cards');
    await lookup.fill('');
    await nearby.waitFor({ state: 'detached' });
    assert.equal(requests, 4);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    assert.deepEqual(errors, []);
    await page.close();
    console.log(`Bus journey browser flow passed at ${viewport.width}px`);
  }
  // Fixtures with a single city never exposed the 46-city filter squeezing results to 12px.
  const phone = await browser.newPage({ viewport: { width: 375, height: 667 }, isMobile: true, hasTouch: true, serviceWorkers: 'block' });
  await phone.addInitScript(() => sessionStorage.setItem('ewg:user-city', '广州'));
  await phone.route('https://**/*', route => route.request().url().startsWith(url) ? route.continue() : route.abort());
  await phone.goto(url, { waitUntil: 'domcontentloaded' });
  const tap = name => phone.getByRole('button', { name, exact: true }).tap({ timeout: 15000 });
  await tap('打开目的地地图');
  await tap('大巴查询');
  const planner = phone.getByRole('region', { name: '巴士路线查询' });
  await planner.locator('button[type=submit]:enabled').waitFor();
  for (const [name, city] of [['出发地', '广州市'], ['目的地', '惠州市']]) {
    await planner.getByRole('combobox', { name }).fill(city);
    await planner.getByRole('option').filter({ hasText: city }).first().tap();
  }
  await tap('查询巴士路线');
  const result = planner.locator('[data-bus-journey-result]').first();
  await result.waitFor({ timeout: 10000 });
  assert.ok(await result.evaluate(e => e.getBoundingClientRect().top < innerHeight / 2));
  await result.getByRole('button', { name: '在地图查看' }).tap();
  await phone.locator('.bus-journey-leg').first().waitFor();
  await tap('返回巴士线路浏览');
  const list = phone.locator('[data-bus-results]');
  await list.waitFor();
  const height = await list.evaluate(e => e.clientHeight);
  assert.ok(height >= 150, `results clipped: ${height}px`);
  await tap('收起');
  await tap('展开线路');
  await phone.locator('[data-bus-panel] button[aria-expanded]').first().tap();
  await phone.getByRole('group', { name: '出发地筛选' }).waitFor();
  await tap('完成');
  await list.getByRole('button', { name: /看站点/ }).first().tap();
  await list.locator('ol li').first().waitFor();
  await tap('返回线路列表');
  await tap('关闭地图');
  console.log(`Touch journey + real city filters passed; results ${height}px`);
  await phone.close();
} finally {
  try { await browser?.close(); }
  finally { if (previewServer) await new Promise((resolve) => previewServer.httpServer.close(resolve)); }
}
