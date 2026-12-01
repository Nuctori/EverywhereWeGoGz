import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (file) => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
const map = read('src/sections/MapView.tsx');
const kowloon = JSON.parse(read('public/data/bus-lines-cyw.json')).routes.find((line) => line.name === '广州-黄花（九龙）');
assert.equal(kowloon.carrier, '车盈网');
assert.doesNotMatch(map, /startsWith\('qbs-'\)\s*\?\s*'乔巴士'\s*:\s*'滴滴站点巴士'/, '车盈网线路被地图硬编码成滴滴');
const details = read('src/sections/BusLineDetails.tsx');
assert.ok(details.includes('参考记录日期'), '滴滴和创想的采集日期不得显示成发车日期');
const { busLineIdentity, formatBusFare, getBusDetailStops, getBusDetailSchedule } = await import('../src/lib/bus-line-details.ts');
for (const [id, channel] of [['didi-1', '滴滴站点巴士'], ['qbs-1', '乔巴士'], ['cx-1', '创想巴士'], [kowloon.id, '车盈网'], ['zhd-gzl-1', '智惠大巴'], ['future-1', '未提供']]) {
  assert.equal(busLineIdentity({id}).channel, channel);
}
assert.deepEqual(busLineIdentity(kowloon), { channel: '车盈网', supplier: '', carrier: '' });
assert.deepEqual(busLineIdentity({ id:'zhd-gzl-1', carrier:'广之旅·中港直通', supplierLabel:'广之旅·中港直通' }), { channel:'智惠大巴', supplier:'广之旅·中港直通', carrier:'' });
assert.equal(busLineIdentity({id:'qbs-1', carrier:'某客运公司'}).carrier, '某客运公司');
assert.equal(formatBusFare(2190), '¥21.90');
assert.equal(formatBusFare(0), '');
const stops = getBusDetailStops(JSON.parse(read('public/data/cyw/lines.json')), kowloon.id);
assert.equal(stops.length, 18);
assert.equal(getBusDetailStops({lines:[{id:'cyw-other', stops}]}, kowloon.id), null);
const snapshot = getBusDetailSchedule(JSON.parse(read('public/data/cyw/schedule.json')), kowloon.id);
assert.equal(snapshot.generatedAt, '2026-11-27');
assert.equal(snapshot.days['2026-11-27'].find(([time]) => time === '17:45')[1], 2390);
assert.equal(snapshot.days['2026-12-01'].find(([time]) => time === '17:45')[1], 1990);
assert.equal(getBusDetailSchedule({generatedAt:'2026-11-27',schedule:{[kowloon.id]:{'2026-10-01':[['invalid', 1, 99]]}}}, kowloon.id), null);
const zhd = JSON.parse(read('public/data/zhd/schedule.json'));
assert.ok(getBusDetailSchedule(zhd, Object.keys(zhd.schedule)[0]));
console.log('Bus details: five channels, unknown, separate supplier, exact IDs, full stops, dated fares, malformed snapshot and Zhihui rows verified');
