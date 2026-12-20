import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { aggregateBusNetwork } from '../src/lib/bus-network';
import { buildBusNetworkDiagramLayout } from '../src/lib/bus-network-diagram-layout';
import type { BusLine } from '../src/types/bus';

const line = (id: string, originCity?: string, destinationCity?: string, departTimes: string[] = []): BusLine => ({ id, name: id, coordinateSystem: 'wgs84', originCity, destinationCity, departTimes, priceFen: null, stops: [] });
const layoutFor = (lines: BusLine[]) => buildBusNetworkDiagramLayout(aggregateBusNetwork(lines));
const layout = layoutFor([
  line('quiet', '广州', '珠海', ['09:00']),
  line('busy-a', '广州', '深圳', ['07:00', '12:00', '18:00']),
  line('busy-b', '广州', '深圳', ['08:00', '14:00']),
  line('return', '深圳', '广州'), line('unknown', undefined, '深圳'),
  line('local', '深圳', '深圳'), line('blank', '', ' '),
]);
assert.equal(layout.outbound[0].branches[0].key, '广州→深圳');
assert.equal(layout.outbound[0].branches[0].tripCount, 5);
assert.equal(layout.inbound.find(item => item.city === '广州')!.branches[0].key, '深圳→广州');
assert.equal(layout.localCount, 1);
assert.equal(layout.other.length, 3);
const data: BusLine[] = ['', '-cx', '-cyw', '-zhd'].flatMap(suffix => JSON.parse(readFileSync(`public/data/bus-lines${suffix}.json`, 'utf8')).routes);
const actual = layoutFor(data);
for (const groups of [actual.outbound, actual.inbound]) {
  const branches = groups.flatMap(group => group.branches);
  assert.equal(new Set(branches.map(branch => branch.key)).size, branches.length);
  assert.deepEqual([...actual.other, ...branches.flatMap(branch => branch.lines)].map(item => item.id).sort(), data.map(item => item.id).sort());
  assert(branches.every(branch => !branch.cityNodes.includes('unknown') && branch.originCity !== branch.destinationCity));
}
console.log({ lines: data.length, corridors: actual.outbound.flatMap(group => group.branches).length, other: actual.other.length });
