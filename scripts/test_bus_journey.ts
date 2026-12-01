import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { BusLine, BusLineStop } from '../src/types/bus.ts';
import { wgs84ToGcj02 } from '../src/lib/map-tile-pool.ts';

const plannerUrl = new URL('../src/lib/bus-journey.ts', import.meta.url).href;
const placesUrl = new URL('../src/lib/bus-journey-places.ts', import.meta.url).href;
async function load(url: string) {
  const module = await import(url).catch((error: { code?: string }) => {
    if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error;
    return {};
  });
  return module;
}
const stop = (name: string, lng: number, role: BusLineStop['role'], precision: BusLineStop['precision'] = 'node'): BusLineStop => (
  { name, lat: 23, lng, role, precision }
);
const line = (id: string, stops: BusLineStop[], segments?: BusLine['segments']): BusLine => (
  { id, name: id, coordinateSystem: 'wgs84', stops, segments, departTimes: [], priceFen: null }
);
const from = { name: '起点', lat: 23, lng: 113 };
const to = { name: '终点', lat: 23, lng: 114 };
const first = line('first', [stop('起点站', 113.001, 'board'), stop('中转下车站', 113.5, 'alight')]);
const second = line('second', [stop('中转上车站', 113.525, 'board'), stop('终点站', 113.999, 'alight')]);
const direct = line('direct', [stop('较远上车站', 113.045, 'board'), stop('较远下车站', 113.955, 'alight')]);

await test('direction, explicit pairs and exact-coordinate endpoints', async () => {
  const { planBusJourneys } = await load(plannerUrl);
  assert.equal(typeof planBusJourneys, 'function', 'the bus journey planner must be available');
  assert.equal(planBusJourneys([direct], from, to)[0].legs[0].line.id, 'direct');
  assert.deepEqual(planBusJourneys([direct], to, from), []);
  const split = [stop('起点站', 113, 'board'), stop('中转上车', 113.5, 'board'), stop('中转下车', 113.5, 'alight'), stop('终点站', 114, 'alight')];
  assert.deepEqual(planBusJourneys([line('split', split, [[0, 2], [1, 3]])], from, to), []);
  assert.deepEqual(planBusJourneys([line('empty-pairs', direct.stops, [])], from, to), []);
  assert.deepEqual(planBusJourneys([line('wrong-order', [...direct.stops].reverse())], from, to), []);
  assert.deepEqual(planBusJourneys([line('approximate', [stop('市中心代点', 113, 'board', 'city'), split[3]])], from, to), []);
});

await test('overlapping search radii cannot turn a backward trip into a match', async () => {
  const { planBusJourneys } = await load(plannerUrl);
  const near = { ...to, lng: 113.1 };
  const reverse = line('reverse', [stop('东', 113.1, 'board'), stop('西', 113, 'alight')], [[0, 1]]);
  assert.deepEqual(planBusJourneys([reverse], from, near), []);
  assert.equal(planBusJourneys([reverse], near, from).length, 1);
  const westward = line('westward', [stop('东', 113.1, 'board'), stop('中', 113.05, 'alight')]);
  const finishWest = line('finish-west', [stop('中', 113.05, 'board'), stop('西', 113, 'alight')]);
  assert.deepEqual(planBusJourneys([westward, finishWest], from, near), []);
});

await test('an independently arranged transfer outranks a less close direct route', async () => {
  const { planBusJourneys } = await load(plannerUrl);
  assert.equal(typeof planBusJourneys, 'function', 'the bus journey planner must be available');
  const results = planBusJourneys([direct, first, second], from, to);
  assert.deepEqual(results[0].legs.map((leg: { line: BusLine }) => leg.line.id), ['first', 'second']);
  assert.ok(results[0].transferMeters > 2000 && results[0].transferMeters < 3000);
  assert.equal(results[1].legs.length, 1);
  const equallyCloseDirect = line('equally-close', [first.stops[0], second.stops[1]]);
  assert.equal(planBusJourneys([first, second, equallyCloseDirect], from, to)[0].legs.length, 1);
  const distantConnection = line('too-far', [stop('另一处上车', 113.7, 'board'), second.stops[1]]);
  assert.deepEqual(planBusJourneys([first, distantConnection], from, to), []);
  assert.deepEqual(planBusJourneys([direct], { ...from, lng: 110 }, to), []);
  const gcjSecond: BusLine = { ...second, coordinateSystem: 'gcj02', stops: second.stops.map((s) => {
    const [lat, lng] = wgs84ToGcj02(s.lat, s.lng);
    return { ...s, lat, lng };
  }) };
  const mixed = planBusJourneys([first, gcjSecond], from, to)[0];
  assert.ok(Math.abs(mixed.transferMeters - results[0].transferMeters) < 1);
});

await test('nearby mode respects the first boarding city and prioritizes direct routes by last mile', async () => {
  const { planBusJourneys, isNearbyBusDestination } = await load(plannerUrl);
  const outbound = { ...first, originCity: '广州市' };
  const onward = { ...second, originCity: '中山市' };
  const oneBus = { ...direct, originCity: '广州市' };
  const wrongCity = { ...direct, id: 'wrong-city', originCity: '佛山市' };
  const options = { nearbyFromCity: '广州市' };
  const mislabelled = { ...oneBus, id: 'wrong-pickup', stops: [stop('异市上车站', 113.55, 'board'), direct.stops[1]] };
  assert.deepEqual(planBusJourneys([mislabelled], {...from, kind: 'city'}, to, options), []);
  const results = planBusJourneys([outbound, onward, oneBus, wrongCity], from, to, options);
  assert.deepEqual(results.map((journey: {legs: {line: BusLine}[]}) => journey.legs.map(({line}) => line.id)), [['direct'], ['first', 'second']]);
  assert.deepEqual(planBusJourneys([outbound, onward], from, {...to, lng:114.3}, options), []);
  const farther = {...oneBus, id:'farther', stops:[first.stops[0], stop('远下车点', 113.92, 'alight')]};
  assert.equal(planBusJourneys([farther, oneBus], from, to, options)[0].legs[0].line.id, 'direct');
  assert.ok(isNearbyBusDestination({lat:21.5094051,lng:111.4606822}));
  assert.equal(isNearbyBusDestination({lat:39.9,lng:116.4}), false);
});

await test('a nearer but ineligible boarding stop cannot hide a valid transfer', async () => {
  const { planBusJourneys } = await load(plannerUrl);
  const branch = line('branch', [stop('近站', 113, 'board'), stop('另一站', 113.19, 'board'), stop('换乘', 113.45, 'alight')]);
  const onward = line('onward', [stop('换乘', 113.45, 'board'), stop('终点', 113.22, 'alight')]);
  assert.equal(planBusJourneys([branch, onward], from, { ...to, lng: 113.22 })[0]?.legs[0].board.name, '另一站');
});

await test('place suggestions prefer exact match and never auto-accept an ambiguous name', async () => {
  const { findBusPlaces, buildBusPlaces, resolveBusPlace, describeBusChoice } = await load(placesUrl);
  assert.equal(typeof findBusPlaces, 'function', 'the bus place resolver must be available');
  const a = { id: 'a', name: '中心公园', context: '城区', kind: 'place', lat: 23, lng: 113 };
  const b = { ...a, id: 'b', context: '新区', lng: 114 };
  const c = { ...a, id: 'c', name: '中心公园东门', lng: 115 };
  const duplicate = { ...a, id: 'nearby-different-stop', lng: 113.003 };
  assert.notEqual(describeBusChoice(a, [a, duplicate]), describeBusChoice(duplicate, [a, duplicate]));
  const noNetwork = () => { throw new Error('must not use geocoder for local candidates'); };
  const nearbyConflict = { ...a, id: 'other-city', lng: 113.0013, context: '另一城市' };
  assert.equal((await resolveBusPlace([a, nearbyConflict], a.name, new AbortController().signal, noNetwork)).type, 'choices');
  assert.deepEqual(findBusPlaces([b, a, c], '中心公园').slice(0, 2).map((p: { id: string }) => p.id).sort(), ['a', 'b']);
  assert.equal((await resolveBusPlace([a, b, c], '中 心 公 园', new AbortController().signal, noNetwork)).type, 'choices');
  assert.equal((await resolveBusPlace([a, b, c], '新区中心公园', new AbortController().signal, noNetwork)).place.id, 'b');
  assert.equal((await resolveBusPlace([a, c], '中心公园', new AbortController().signal, noNetwork)).place.id, 'a');
  const rawPlaces = buildBusPlaces([], null, [
    { name: '同名公园', city: '甲市', latitude: 23, longitude: 113, level: 'poi' },
    { name: '同名公园', city: '乙市', latitude: 23, longitude: 113.001, level: 'poi' },
  ]);
  assert.equal((await resolveBusPlace(rawPlaces, '同名公园', new AbortController().signal, noNetwork)).type, 'choices');
  const catalog = buildBusPlaces([first], null, []);
  assert.ok(findBusPlaces(catalog, '中转下车').some((p: { name: string }) => p.name === '中转下车站'));
});

await test('unlisted place lookup checks geocoder response, bounds and matching evidence', async () => {
  const { resolveBusPlace } = await load(placesUrl);
  assert.equal(typeof resolveBusPlace, 'function', 'the bus place resolver must be available');
  let requests = 0;
  const signal = new AbortController().signal;
  const net = async (url: URL, init: RequestInit) => {
    requests++;
    assert.equal(url.searchParams.get('q'), '天河公园');
    assert.equal(init.credentials, 'omit');
    return Response.json({ features: [
      { properties: { name: '无关景点' }, geometry: { coordinates: [113, 23] } },
      { properties: { name: '天河公园', city: '广州市' }, geometry: { coordinates: [113.36, 23.13] } },
      { properties: { name: '天河公园' }, geometry: { coordinates: [113, 95] } },
    ] });
  };
  const resolved = await resolveBusPlace([], '天河公园', signal, net);
  assert.equal(resolved.type, 'choices', 'even a sole external result requires confirmation');
  assert.equal(resolved.places[0].context, '广州市');
  assert.equal(resolved.places[0].lng, 113.36);
  assert.equal(requests, 1);
  assert.equal((await resolveBusPlace([], '天河公园', signal, net, false)).type, 'missing');
  assert.equal(requests, 1, 'a failed local catalog must not disclose unresolved queries');
  await assert.rejects(() => resolveBusPlace([], '天河公园', signal, async () => new Response('', { status: 503 })));
  assert.equal((await resolveBusPlace([], '天河公园', signal, async () => Response.json({ features: [] }))).type, 'missing');
});
