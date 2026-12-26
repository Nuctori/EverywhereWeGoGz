import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { preview } from 'vite';

const previewServer = process.env.MAP_E2E_URL ? null : await preview({
  base: '/EverywhereWeGoGz/', preview: { host: '127.0.0.1', port: 0 },
});
const url = process.env.MAP_E2E_URL || previewServer.resolvedUrls.local[0];
const tile = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
const [lat, center] = [23.13, 113.27];
const point = (name, lng, role) => ({ name, lat, lng, role });
const line = (id, destinationCity, lng, count) => ({
  id, name: id, coordinateSystem: 'gcj02', originCity: '广州市', destinationCity, priceFen: 5000,
  departTimes: Array.from({ length: count }, (_, i) => `${String(i + 6).padStart(2, '0')}:00`),
  // Place the boarding-only hub far from all destinations at province zoom.
  stops: [point(`${id}上车`, center, 'board'), { ...point(`${id}下车`, lng, 'alight'), lat: lat + 0.75 }],
});
const routes = [line('高频', '惠州市', center - 1, 12), line('低频', '佛山市', center + 1, 1),
  line('近邻', '惠州市', center - 0.68, 6)];
const fixture = (entries) => ({ generatedAt: '2026-12-01', source: { providers: ['test'] }, routes: entries });
const service = { generatedAt: '2026-12-01', coordinateSystem: 'gcj02',
  source: { provider: 'test', api: '', pulledAt: '', note: '' },
  origins: [{ cityId: 1, name: '广州市', lat, lng: center, stations: [] }],
  routes: [{ id: 'city-link', originCityId: 1, destination: { cityId: 2, name: '惠州市', lat, lng: center, stationCount: 1, provinceCode: '44' },
    stations: [{ id: 1, ...point('目录佐证', center, 'alight'), county: '' }] }],
};
let browser;
try {
  browser = await chromium.launch();
  for (const viewport of [{ width: 1360, height: 900 }, { width: 390, height: 820 }]) {
    const page = await browser.newPage({ viewport, serviceWorkers: 'block' });
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.addInitScript(() => sessionStorage.setItem('ewg:user-city', '广州'));
    await page.route(/https:\/\/webrd0\d\.is\.autonavi\.com\//, (route) => route.fulfill({ contentType: 'image/gif', body: tile }));
    await page.route('**/data/bus-routes.json*', (route) => route.fulfill({ json: service }));
    await page.route(/\/data\/bus-lines(?:-[a-z]+)?\.json(?:\?|$)/, (route) => route.fulfill({ json: fixture(
      new URL(route.request().url()).pathname.endsWith('/bus-lines.json') ? routes
        : [{ ...routes[0], id: route.request().url(), departTimes: [] }],
    ) }));
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    if (viewport.width < 640) await page.getByRole('button', { name: /目的地地图|线路地图|打开地图|看地图/ }).first().click();
    if (viewport.width > 640) await page.getByRole('button', { name: /^放大(地图)?$/ }).click();
    const map = page.getByLabel('旅行目的地地图');
    const tour = page.getByRole('button', { name: /^(旅行团 ·|显示旅行团)/ });
    const bus = page.getByRole('button', { name: /^(点亮巴士线路|站点巴士)/ });
    const heat = map.locator('canvas.bus-departure-heatmap');
    const legend = page.getByText('颜色越暖，到这里的参考班次越多');
    const overviewOpacity = () => map.locator('[data-bus-overview-pane]').evaluate((pane) => Number(getComputedStyle(pane).opacity));
    await bus.click();
    await map.locator('path.bus-line-detail').first().waitFor({ state: 'attached' });
    await page.getByText('正在补充其他巴士线路…', { exact: true }).waitFor({ state: 'hidden' });
    const readZoom = () => map.getAttribute('data-map-zoom').then(Number);
    async function zoomTo(target) {
      for (let before = await readZoom(); before !== target; before = await readZoom()) {
        const next = before + Math.sign(target - before);
        await map.locator(next > before ? '.leaflet-control-zoom-in' : '.leaflet-control-zoom-out').click();
        await page.locator(`[aria-label="旅行目的地地图"][data-map-zoom="${next}"]`).waitFor();
      }
    }
    await zoomTo(7);
    assert.equal(await heat.count(), 0, 'the mixed map must not render heat at province zoom');
    await tour.click();
    await heat.waitFor({ timeout: 6000 });
    await legend.waitFor();
    assert.equal(await heat.evaluate((canvas) => getComputedStyle(canvas).pointerEvents), 'none');
    const readPixels = () => heat.evaluate((canvas) => {
      const rect = canvas.getBoundingClientRect();
      const context = canvas.getContext('2d');
      const sample = (name, endpoint = 'arrival') => {
        const path = canvas.closest('.leaflet-container').querySelector(`path.bus-line-detail[data-bus-line="${name}"]`);
        const marker = path.getPointAtLength(endpoint === 'arrival' ? path.getTotalLength() : 0);
        const { x, y } = new DOMPoint(marker.x, marker.y).matrixTransform(path.getScreenCTM());
        return [(x - rect.x) * canvas.width / rect.width, (y - rect.y) * canvas.height / rect.height];
      };
      const pixel = ([x, y]) => [...context.getImageData(Math.round(x), Math.round(y), 1, 1).data];
      const high = sample('高频');
      const low = sample('低频');
      const neighbor = sample('近邻');
      const feather = [0, 4, 8, 12, 17, 20].map((offset) => pixel([low[0] + offset, low[1]])[3]);
      return [pixel(high), pixel(low), pixel(high.map((pos, i) => (pos + neighbor[i]) / 2)),
        canvas.width, rect.width, pixel(sample('高频', 'boarding')), feather];
    });
    assert.equal(await overviewOpacity(), 0.09, 'overview routes must remain visible but subdued behind the heat');
    const [high, low, between, pixels, cssWidth, board, feather] = await readPixels();
    assert(low[3] >= 24, `one departure should be visible over the basemap: ${low}`);
    assert(feather.at(-1) === 0 && feather.every((alpha, i) => !i || alpha <= feather[i - 1])
      && new Set(feather).size >= 4, `isolated hotspot should feather smoothly: ${feather}`);
    assert.equal(board[3], 0, 'the boarding-only hub must not be colored');
    assert(high[0] > low[0] && high[3] > low[3] && low[3] > 0, `frequency should warm the pixels: ${high} vs ${low}`);
    assert(high[3] <= 92 && between[3] > low[3], 'nearby hotspots should merge without obscuring the map');
    assert(await heat.evaluate((canvas) => {
      const { data } = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height);
      for (let index = 3; index < data.length; index += 4) if (data[index] > 92) return false;
      return true;
    }), 'combined hotspots must never exceed the opacity cap');
    assert(high[3] < 90, 'moderate counts must leave headroom for densely served regions');
    assert(pixels <= Math.ceil(cssWidth / 2), 'heat should rasterize below screen resolution');
    // Leaflet keyboard pans without relying on covered portions of the map.
    await map.focus();
    await page.keyboard.press('ArrowLeft');
    await page.waitForFunction(() => !document.querySelector('.leaflet-pan-anim'));
    const [pannedHigh, pannedLow] = await readPixels();
    assert(pannedHigh[3] > pannedLow[3] && Math.abs(pannedHigh[3] - high[3]) <= 4, 'heat tracks its arrival after panning');
    await tour.click();
    await heat.waitFor({ state: 'detached' });
    assert.equal(await overviewOpacity(), 0.22, 'mixed overview restores the normal route opacity');
    await tour.click();
    await heat.waitFor();
    await zoomTo(8);
    await heat.waitFor({ state: 'detached' });
    await zoomTo(13);
    assert.equal(await heat.count(), 0, 'street zoom must no longer show heat');
    await zoomTo(7);
    await heat.waitFor();
    if (viewport.width > 640) {
      const panel = page.locator('[data-bus-panel]');
      const filter = panel.getByRole('searchbox', { name: '筛选目的地', exact: true });
      await filter.fill('佛山');
      await filter.press('Enter');
      await map.locator('path[data-bus-line="高频"]').waitFor({ state: 'detached' });
      await heat.waitFor();
      const maxAfterFilter = await heat.evaluate((canvas) => {
        const { data } = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height);
        let max = 0;
        for (let index = 3; index < data.length; index += 4) max = Math.max(max, data[index]);
        return max;
      });
      assert(Math.abs(maxAfterFilter - low[3]) <= 4 && maxAfterFilter < high[3],
        'filter must erase the stronger hotspot without rescaling the remaining one');
      await panel.getByRole('button', { name: /看线路/ }).first().click();
      await map.locator('path.bus-line-casing').first().waitFor({ state: 'attached' });
      await heat.waitFor({ state: 'detached' });
    } else {
      await page.getByRole('button', { name: '查路线', exact: true }).click();
      await heat.waitFor({ state: 'detached' });
    }
    assert.deepEqual(errors, []);
    console.log(`bus departure heatmap ${viewport.width}px: high=${high} low=${low} merged=${between}`);
    await page.close();
  }
} finally {
  await browser?.close();
  await new Promise((resolve) => previewServer ? previewServer.httpServer.close(resolve) : resolve());
}
