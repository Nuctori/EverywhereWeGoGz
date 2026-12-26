// Real catalog, deterministic SVG churn checks plus diagnostic timings (not hardware gates).
import assert from 'node:assert/strict';
import { chromium } from 'playwright';

const url = process.env.MAP_E2E_URL || 'http://127.0.0.1:3000/';
const samples = Number(process.env.BUS_PERF_SAMPLES || 1);
const browser = await chromium.launch();
const reports = [];
try {
  for (let sample = 0; sample < samples; sample++) {
    const page = await browser.newPage({ viewport: { width: 1360, height: 900 }, serviceWorkers: 'block' });
    try {
      const cdp = await page.context().newCDPSession(page);
      page.setDefaultTimeout(60000);
      await page.route(/https:\/\/webrd0\d\.is\.autonavi\.com\//, (route) => route.fulfill({
        contentType: 'image/gif', body: Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64'),
      }));
      if (process.env.BUS_PERF_DELAY_EXTRA_MS) {
        const delay = Number(process.env.BUS_PERF_DELAY_EXTRA_MS);
        await page.route('**/data/bus-lines-cx.json?*', async (route) => {
          await new Promise((resolve) => setTimeout(resolve, delay));
          await route.continue();
        });
      }
      await page.addInitScript(() => {
        sessionStorage.setItem('ewg:user-city', '广州');
        window.busPerf = { tasks: [] };
        new PerformanceObserver((list) => window.busPerf.tasks.push(...list.getEntries().map(({ startTime, duration }) => ({ startTime, duration })))).observe({ type: 'longtask' });
        document.addEventListener('click', (event) => {
          if (event.target.closest('button')?.textContent.includes('点亮巴士线路')) window.busPerf.start = performance.now();
        }, true);
      });
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
      await page.getByRole('button', { name: /放大/ }).first().click();
      const dialog = page.getByRole('dialog');
      const map = dialog.locator('[aria-label="旅行目的地地图"]');
      const lines = map.locator('.bus-line-detail');
      await map.locator('.leaflet-tile-pane img.leaflet-tile-loaded').first().waitFor({ state: 'attached' });
      await cdp.send('Emulation.setCPUThrottlingRate', { rate: Number(process.env.BUS_PERF_CPU || 1) });
      await dialog.getByRole('button', { name: '点亮巴士线路' }).click();
      await lines.first().waitFor({ timeout: 30000, state: 'attached' });
      const initial = await map.evaluate(async (element) => {
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        const { start, tasks } = window.busPerf;
        return { firstPaintReadyMs: Math.round(performance.now() - start), blockingMs: tasks
          .filter((task) => task.startTime + task.duration > start)
          .reduce((sum, task) => sum + Math.max(0, task.startTime + task.duration - Math.max(start, task.startTime + 50)), 0),
          firstCount: element.querySelectorAll('.bus-line-detail').length };
      });
      assert(initial.firstCount > 0 && Number.isFinite(initial.firstPaintReadyMs), 'the real Guangzhou catalog must be drawn and measured');
      const supplementStatus = dialog.getByText('正在补充其他巴士线路…', { exact: true });
      if (process.env.BUS_PERF_EXPECT_PROGRESSIVE === '1') {
        assert(await supplementStatus.isVisible(), 'the primary lines must appear before the delayed supplementary catalog');
        const departure = dialog.getByRole('group', { name: '出发地筛选' });
        const cityLabels = () => departure.locator('input').evaluateAll((inputs) => inputs.map((input) => input.getAttribute('aria-label')));
        const initialCities = new Set(await cityLabels());
        await dialog.getByRole('button', { name: '全选', exact: true }).click();
        await supplementStatus.waitFor({ state: 'hidden' });
        const allCities = await cityLabels();
        const addedCities = allCities.filter((label) => !initialCities.has(label));
        assert(addedCities.length > 0, 'the real supplementary catalog must add new departure cities');
        assert.equal(await departure.locator('input:checked').count(), allCities.length, 'select all must include cities that finish loading later');
        // Unfiltered overview is viewport-budgeted; search by a real arrival
        // below to force the entire matching network, including the new city.
        const addedCity = addedCities.find((label) => label === '出发地 云浮市');
        assert(addedCity, 'the delayed CX catalog must include Yunfu as an origin');
        await departure.getByRole('checkbox', { name: addedCity, exact: true }).uncheck();
        assert.equal(await departure.locator('input:checked').count(), allCities.length - 1, 'an explicit subset must not follow select-all intent');
        await departure.getByRole('checkbox', { name: addedCity, exact: true }).check();
        const search = dialog.getByRole('searchbox', { name: '筛选目的地', exact: true });
        await search.fill('广州');
        await search.press('Enter');
        await map.locator('[data-bus-origin="云浮市"]').first().waitFor({ state: 'attached' });
        assert(await lines.locator('xpath=self::*[@data-bus-origin="云浮市"]').count() > 0, 'select all must expose routes from the newly loaded city');
        await search.fill('');
        await dialog.getByRole('button', { name: '我的城市', exact: true }).click();
      }
      await supplementStatus.waitFor({ state: 'hidden' });
      const count = await map.evaluate((element) => {
        window.busPerf.paths = [...element.querySelectorAll('.bus-line-detail')];
        return window.busPerf.paths.length;
      });
      assert(count > 60, 'the full Guangzhou filter must bypass the overview budget');
      const retained = (element) => {
        const original = new Set(window.busPerf.paths);
        return [...element.querySelectorAll('.bus-line-detail')].filter((path) => original.has(path)).length;
      };
      await map.focus();
      const pane = map.locator('.leaflet-map-pane');
      const transform = await pane.evaluate((node) => node.style.transform);
      await map.press('ArrowRight');
      await page.waitForFunction((previous) => {
        const mapPane = document.querySelector('[role="dialog"] .leaflet-map-pane');
        return mapPane && mapPane.style.transform !== previous && !mapPane.closest('.leaflet-pan-anim');
      }, transform);
      const afterPan = await map.evaluate(retained);
      const zoom = Number(await map.getAttribute('data-map-zoom'));
      await map.locator('.leaflet-control-zoom-in').click();
      await page.waitForFunction((previous) => Number(document.querySelector('[role="dialog"] [data-map-zoom]')?.dataset.mapZoom) > previous, zoom);
      const afterZoom = await map.evaluate(retained);
      const search = dialog.getByRole('searchbox', { name: '筛选目的地', exact: true });
      await search.fill('江门');
      await search.press('Enter');
      const filtered = await lines.count();
      const afterFilter = await map.evaluate(retained);
      assert(filtered > 0 && filtered < count, `expected narrower result, got ${filtered} from ${count}`);
      await search.fill('');
      const resultList = dialog.locator('[data-bus-panel] section').filter({ hasText: /具体线路 · \d+ 条/ });
      const routeIds = () => resultList.locator('[data-bus-line-id]').evaluateAll((buttons) => buttons.map((button) => button.dataset.busLineId));
      const firstPage = await routeIds();
      const total = Number((await resultList.getByText(/^具体线路 · \d+ 条$/).textContent()).match(/具体线路 · (\d+) 条/)[1]);
      console.log(JSON.stringify({ ...initial, mapPaths: count, routeRows: firstPage.length, total }));
      if (process.env.BUS_PERF_BASELINE === '1') {
        // Compare timing with the old list, but still check the existing map layer guarantees.
        reports.push({ ...initial, count, afterPan, afterZoom, filtered, afterFilter });
        continue;
      }
      assert(total > 40, 'real Guangzhou directory must cover more than one page');
      assert.equal(firstPage.length, 40, `route panel mounted ${firstPage.length} rows at once`);
      const seen = new Set(firstPage);
      const next = resultList.getByRole('button', { name: '下一页' });
      const previous = resultList.getByRole('button', { name: '上一页' });
      for (let pageIndex = 1; await next.isEnabled(); pageIndex++) {
        assert(pageIndex <= total, 'paging must reach the end');
        await next.click();
        const ids = await routeIds();
        assert(ids.length > 0 && ids.length <= 40, 'the window must stay bounded on later pages');
        for (const id of ids) {
          assert(!seen.has(id), `route ${id} appeared on multiple pages`);
          seen.add(id);
        }
      }
      assert.equal(seen.size, total, 'all matching routes must remain reachable');
      assert.equal(await lines.count(), count, 'paging the panel must not change the map layer');
      await previous.click();
      assert(await next.isEnabled(), 'previous page should restore the next action');
      await search.fill('江门');
      await search.fill('');
      assert.deepEqual(await routeIds(), firstPage, 'changing and clearing the filter must return to the first page');
      const forward = resultList.getByRole('button', { name: '下一页' });
      await forward.focus();
      await forward.press('Enter');
      assert(await forward.evaluate((button) => button === document.activeElement), 'paging must retain keyboard focus');
      const laterRoute = resultList.locator('[data-bus-line-id]').first();
      assert(!firstPage.includes(await laterRoute.getAttribute('data-bus-line-id')), 'the next page must expose a new route');
      await laterRoute.click();
      await dialog.getByRole('region', { name: '线路详情', exact: true }).waitFor({ state: 'visible' });
      reports.push({ ...initial, count, afterPan, afterZoom, filtered, afterFilter, firstPageRows: firstPage.length, reachableRoutes: seen.size });
    } finally {
      await page.close();
    }
  }
  console.log(JSON.stringify(reports));
  for (const { count, afterPan, afterZoom, filtered, afterFilter } of reports) {
    assert.equal(afterPan, count, 'overview pan must reuse all matching SVG lines');
    assert.equal(afterZoom, count, 'zoom within an overview pane must reuse all matching SVG lines');
    assert.equal(afterFilter, filtered, 'filtering must retain SVG lines that still match');
  }
} finally {
  await browser.close();
}
