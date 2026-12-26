import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { projectDay, checkCoverage, publicExport, stage } from './refresh_bus_data.mjs';

test('project only real dates, times and fares; do not redate expired services', () => {
  const days = { '2026-11-24': [['06:30', 100]], '2026-12-28': [['18:30', 220], ['19:00', 0]] };
  for (const day of ['2026-12-27', '2026-12-28', '2027-01-01']) {
    assert.deepEqual(projectDay({ id: 'x' }, days, day), { id: 'x', date: '2026-12-28', departTimes: ['18:30', '19:00'], priceFen: 220 });
  }
  assert.throws(() => projectDay({}, {}, '2026-12-27'));
});

test('reject truncated catalogs, duplicate IDs and private metadata', () => {
  const routes = [{ id: 1 }, { id: 2 }];
  assert.throws(() => checkCoverage(routes, routes.slice(0, 1)));
  assert.throws(() => checkCoverage(routes, [routes[0], routes[0]]));
  for (const file of ['qbs_bus_lines', 'didi_routes_full', 'cx_lines']) {
    const data = JSON.parse(readFileSync(new URL(`../src/data/raw_${file}.json`, import.meta.url)));
    data.session = 'do-not-publish';
    const clean = publicExport(file.split('_')[0], data);
    assert.equal(Object.keys(clean.routes).length, Object.keys(data.routes).length);
    assert(!JSON.stringify(clean).includes('do-not-publish'));
  }
});

test('a successful HTTP envelope with an empty directory cannot overwrite either file', async t => {
  const files = ['src/data/raw_didi_bus_station_sug.json', 'public/data/bus-routes.json'];
  const snapshots = () => files.map(path => readFileSync(new URL(`../${path}`, import.meta.url)));
  const before = snapshots();
  t.mock.method(globalThis, 'fetch', async () => Response.json({ errno: 0, data: { start: { name: '广州市', cityid: 3 }, city_list_v2: [] } }));
  await assert.rejects(stage('stations', undefined, false), /incomplete station directory/);
  assert.deepEqual(snapshots(), before);
});
