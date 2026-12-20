import assert from 'node:assert/strict';
import { aggregateBusNetwork } from '../src/lib/bus-network';
import { buildBusNetworkDiagramLayout } from '../src/lib/bus-network-diagram-layout';
import type { BusLine } from '../src/types/bus';

const line = (id: string, originCity: string | undefined, destinationCity: string | undefined, departTimes: string[]): BusLine => ({ id, name: id, coordinateSystem: 'wgs84', originCity, destinationCity, departTimes, priceFen: null, stops: [] });
const corridors = aggregateBusNetwork([
  line('quiet', '广州', '珠海', ['09:00']),
  line('busy-a', '广州', '深圳', ['07:00', '12:00', '18:00']),
  line('busy-b', '广州', '深圳', ['08:00', '14:00']),
  line('unknown', undefined, '深圳', []),
]);
const layout = buildBusNetworkDiagramLayout(corridors);
assert.equal(layout.corridors[0].key, '广州→深圳');
assert(layout.positions.get('广州')!.x < layout.positions.get('深圳')!.x);
assert.equal(layout.positions.get('unknown')!.side, 'unknown');
assert.equal(layout.positions.get('unknown')!.x, 340);
assert(layout.height >= 270);
console.log('bus network diagram layout tests passed');
