import assert from 'node:assert/strict';
import { services, parseEta } from '../src/lib/bay-eta.ts';

const now = Date.parse('2026-12-27T16:00:00+08:00');
const timestamp = new Date(now).toISOString();
const row = { route: 'B3', stop: '003208', seq: 1, dir: 'I', data_timestamp: timestamp, eta: new Date(now + 60000).toISOString() };
const service = services.find(s => s.line === 'B3')!;
const input = { generated_timestamp: timestamp, data: [row, { ...row, dir: 'O' }, { ...row, seq: 2 }, { ...row, stop: 'x' }, { ...row, eta: null }, { ...row, eta: timestamp }] };
assert.equal(parseEta(service, input, now).arrivals.length, 1);
assert.throws(() => parseEta(service, input, now + 240000));
const train = { valid: 'Y', time: '2026-12-27 16:02:00', dest: 'ADM', plat: '1' };
const mtr = { curr_time: '2026-12-27 16:00:00', data: { 'EAL-LOW': { UP: [train], DOWN: [train, { ...train, valid: 'N' }] } } };
assert.deepEqual(parseEta(services.find(s => s.stop === 'LOW')!, mtr, now).arrivals.map(x => x.at), [now + 120000]);
