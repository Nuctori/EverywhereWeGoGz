import assert from 'node:assert/strict';
import { aggregateBusNetwork, inferTripStatus } from '../src/lib/bus-network';
import type { BusLine } from '../src/types/bus';

const line = (id: string, overrides: Partial<BusLine> = {}): BusLine => ({
  id, name: id, coordinateSystem: 'wgs84', originCity: '广州', destinationCity: '深圳',
  departTimes: ['08:00', '18:00'], priceFen: null, date: '2026-12-20', durationText: '2小时30分钟', stops: [], ...overrides,
});
const corridors = aggregateBusNetwork([line('b'), line('a'), line('other', { destinationCity: '珠海', departTimes: [] })]);
assert.deepEqual(corridors.map((corridor) => corridor.key), ['广州→深圳', '广州→珠海']);
assert.equal(corridors[0].lineCount, 2);
assert.equal(corridors[0].tripCount, 4);
assert.equal(corridors[0].representativeLine.id, 'a');
assert.deepEqual(corridors[0].cityNodes, ['广州', '深圳']);
const before = inferTripStatus(line('scheduled'), new Date('2026-12-20T07:00:00'));
assert.equal(before.status, 'planned');
const transit = inferTripStatus(line('transit'), new Date('2026-12-20T09:15:00'));
assert.equal(transit.status, 'in_transit');
assert.equal(transit.progress, 0.5);
assert.equal(transit.realtime, false);
assert.equal(inferTripStatus(line('missing-date', { date: undefined }), new Date('2026-12-20T09:00:00')).status, 'unknown');
assert.equal(inferTripStatus(line('missing-duration', { durationText: undefined }), new Date('2026-12-20T09:00:00')).status, 'unknown');
console.log('bus network tests passed');
