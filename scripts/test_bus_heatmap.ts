import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildBusHeatPoints } from '../src/lib/bus-heatmap';
import { wgs84PointForProvider } from '../src/lib/bus-route-geometry';
import { MAP_TILE_PROVIDERS } from '../src/lib/map-tile-pool';
import type { BusLine, BusLineStop } from '../src/types/bus';

const board: BusLineStop = { name: '上车站', lat: 23.15, lng: 113.25, role: 'board' };
const alight: BusLineStop = { name: '下车站', lat: 23.2, lng: 113.3, role: 'alight' };
const line: BusLine = { id: 'a', name: 'A', coordinateSystem: 'wgs84', priceFen: null,
  departTimes: ['08:00', '08:00:00', '09:00', '', '未知', '25:00', '12:99'],
  stops: [board, { ...board, name: '同坐标别名' }, alight] };
const gcj = MAP_TILE_PROVIDERS.find((provider) => provider.coordinateSystem === 'gcj02')!;
const wgs = MAP_TILE_PROVIDERS.find((provider) => provider.coordinateSystem === 'wgs84')!;

function weightAt(points: ReturnType<typeof buildBusHeatPoints>, lat: number, lng: number) {
  return points.find(({ point }) => Math.abs(point[0] - lat) < 1e-5 && Math.abs(point[1] - lng) < 1e-5)?.departures;
}

test('counts a line once per arrival area, excludes boarding-only points, and keeps separate destinations', () => {
  const other = { ...alight, lat: 24.2 };
  const multi = { ...line, stops: [...line.stops, { ...alight, lng: 113.31 }, other] };
  const points = buildBusHeatPoints([multi, multi, { ...line, id: 'b', departTimes: ['7:45', '08:00'] }], wgs);
  assert.equal(points.length, 2);
  assert.equal(weightAt(points, board.lat, board.lng), undefined);
  assert.equal(weightAt(points, alight.lat, alight.lng), 4);
  assert.equal(weightAt(points, other.lat, other.lng), 2);
});

test('a stop-level filter does not color unrelated arrival areas of a matching line', () => {
  const other = { ...alight, name: '另一个终点', lat: 24.2 };
  const points = buildBusHeatPoints([{ ...line, stops: [...line.stops, other] }], wgs,
    (_line: BusLine, stop: BusLineStop) => stop.name === other.name);
  assert.deepEqual(points, [{ point: [other.lat, other.lng], departures: 2 }]);
});

test('aligns mixed source coordinates to both kinds of basemap', () => {
  const gcjLine: BusLine = { ...line, id: 'gcj', coordinateSystem: 'gcj02', stops: line.stops.map((stop) => {
    const [lat, lng] = wgs84PointForProvider(stop, gcj);
    return { ...stop, lat, lng };
  }) };
  const wgsPoints = buildBusHeatPoints([line, gcjLine], wgs);
  const gcjPoints = buildBusHeatPoints([line, gcjLine], gcj);
  assert.equal(wgsPoints.length, 1);
  assert.equal(gcjPoints.length, 1);
  assert.equal(weightAt(wgsPoints, alight.lat, alight.lng), 4);
  assert.equal(weightAt(gcjPoints, ...wgs84PointForProvider(alight, gcj)), 4);
});

test('does not fabricate density from station-less departures or unmapped segmented schedules', () => {
  const points = buildBusHeatPoints([
    { ...line, departTimes: [] },
    { ...line, id: 'segmented', segments: [[0, 2], [1, 2]] },
    // CYW's map projection merges departures by line ID and may truncate
    // parallel boarding stops without a flag, so stop service is unknown.
    { ...line, id: 'cyw-9ac4db18fe', carrier: '车盈网' },
    { ...line, id: 'bad', stops: [{ ...board, precision: 'county' }, { ...alight, precision: 'city' },
      { ...board, lng: 0 }, { ...board, lng: 190 }, { ...board, lat: Number.NaN }] },
  ], wgs);
  assert.deepEqual(points, []);
});
