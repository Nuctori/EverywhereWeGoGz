import assert from 'node:assert/strict';
import { filterTimetable, recordLabel } from '../src/lib/bus-timetable.ts';
import type { BusLine } from '../src/types/bus';

const line: BusLine = { id: 'demo', name: '城际', priceFen: null, coordinateSystem: 'gcj02',
  departTimes: ['12:00', '18:00:00'], stops: ['甲', '乙', '丙', '丁'].map((name, i) => ({
    name, role: i % 2 ? 'alight' : 'board', lat: 23, lng: 113,
  })), segments: [[0, 1], [2, 3]] };
assert.equal(filterTimetable([line], '', '甲', '丁', '').length, 0);
assert.equal(filterTimetable([line], '', '甲', '乙', '0').length, 0);
for (const period of ['12', '18']) assert.equal(filterTimetable([line], '城际', '丙', '丁', period).length, 1);
assert.equal(filterTimetable([{ ...line, segments: [] }], '', '丙', '乙', '').length, 0);
assert.equal(recordLabel('2026-11-26', '2026-12-27'), '历史记录 2026-11-26');
assert.equal(recordLabel(undefined), '日期未知');
assert.equal(recordLabel('2026-12-27', '2026-12-27'), '参考日期 2026-12-27');
