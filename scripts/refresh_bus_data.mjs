import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createWriteStream, mkdirSync, mkdtempSync, readFileSync, writeFileSync, copyFileSync, rmSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { isDeepStrictEqual } from 'node:util';

const root = resolve(import.meta.dirname, '..');
const read = file => JSON.parse(readFileSync(file, 'utf8'));
const today = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format();
const stationRaw = 'src/data/raw_didi_bus_station_sug.json';
const stationMap = 'public/data/bus-routes.json';
const rawFiles = { qbs: 'raw_qbs_bus_lines.json', didi: 'raw_didi_routes_full.json', cx: 'raw_cx_lines.json' };
const note = text => {
  console.log(text);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `- ${text}\n`);
};

export function projectDay(route, days, day) {
  const dates = Object.keys(days).sort();
  const date = dates.find(d => d >= day) ?? dates.at(-1);
  assert(date && days[date].length, 'missing dated departures');
  const rows = days[date].slice(0, 24);
  const fares = rows.map(row => row[1]).filter(fare => fare > 0);
  return { ...route, date, departTimes: [...new Set(rows.map(row => row[0]))], priceFen: fares.length ? Math.min(...fares) : null };
}

export function checkCoverage(previous, candidate) {
  assert(candidate.length > 0 && candidate.length >= previous.length * 0.85, 'coverage dropped by more than 15%');
  assert.equal(new Set(candidate.map(x => x.id)).size, candidate.length, 'duplicate IDs');
}

// Only fields consumed by the public builders can leave staging. Never commit
// provider envelopes, user context, headers or arbitrary nested properties.
export function publicExport(source, data) {
  const fields = keys => item => Object.fromEntries(keys.split(' ').flatMap(key => {
    const value = item[key];
    if (value === undefined) return [];
    assert(value === null || ['string', 'boolean', 'number'].includes(typeof value));
    return [[key, value]];
  }));
  const list = values => values.map(value => { assert.equal(typeof value, 'string'); return value; });
  if (source === 'didi') {
    const stop = fields('id name type lat lng county_id city_id');
    return { ...fields('pulled_at service_date_offset_days pairs_scanned')(data),
      shifts: data.shifts.map(fields('route_id shift_id time_msg fee_msg duration_text start_name end_name')),
      routes: Object.fromEntries(Object.entries(data.routes).map(([id, stops]) => {
        assert(/^\d+$/.test(id));
        return [id, stops.map(stop)];
      })) };
  }
  if (source === 'qbs') {
    const stop = fields('name code adcode arrive_time lat lng status precision');
    return { ...fields('pulled_at corp')(data), routes: data.routes.map(group => ({
      ...fields('corp date')(group), lines: group.lines.map(line => ({
        ...fields('line_id name price_fen carrier')(line), depart_times: list(line.depart_times),
        board_stations: line.board_stations.map(stop), alight_stations: line.alight_stations.map(stop),
      })),
    })) };
  }
  assert.equal(source, 'cx');
  const stop = fields('nodeId name lat lng cityName districtName classTime');
  return { ...fields('pulledAt date platform partial')(data), routes: data.routes.map(line => ({
    ...fields('lineId lineName dataSourceCode priceYuan shiftCount')(line), departTimes: list(line.departTimes),
    board: line.board.map(stop), alight: line.alight.map(stop),
    trips: line.trips.map(fields('fromNodeId toNodeId classTime priceYuan')),
  })) };
}

async function stations(dir) {
  const raw = {};
  const previous = read(join(root, stationMap));
  for (const { cityId, name } of previous.origins) {
    const url = new URL('https://api.udache.com/intercity/ticket/api/v1/core/pStationSug');
    url.search = new URLSearchParams({ nginx_cors: '1', page_type: '39', support_county: '1', start_city_id: String(cityId),
      flat: '23.0833', flng: '113.3172', lang: 'zh-CN', client_type: '201', access_key_id: '9' });
    const response = await fetch(url, { headers: { cityid: String(cityId), Referer: 'https://page.udache.com/' }, signal: AbortSignal.timeout(20000), redirect: 'error' });
    assert(response.ok, `station HTTP ${response.status}`);
    const { errno, data } = await response.json();
    assert(errno === 0 && data?.start?.name === name && Number(data.start.cityid) === cityId && data.city_list_v2?.length, 'incomplete station directory');
    // Do not publish request context, recommendations or other incidental response fields.
    const station = ({ station_id, name, lat, lng }) => ({ station_id, name, lat, lng });
    raw[name] = { city_list_v2: data.city_list_v2.map(group => ({ cities: group.cities.map(city => ({
      cityid: Number(city.cityid), name: city.name, lat: city.lat, lng: city.lng,
      counties: (city.counties ?? []).map(c => ({ name: c.name, county_id: c.county_id, stations: (c.stations ?? []).map(station) })),
      stations: (city.stations ?? []).map(station),
    })) })) };
  }
  writeFileSync(join(dir, stationRaw), JSON.stringify(raw, null, 2) + '\n');
  run(dir, 'build_bus_routes.mjs');
  run(dir, 'test_bus_routes_contract.mjs');
  const next = read(join(dir, stationMap));
  checkCoverage(previous.routes, next.routes);
  for (const origin of previous.origins) {
    const count = data => data.routes.filter(r => r.originCityId === origin.cityId).reduce((n, r) => n + r.stations.length, 0);
    assert(count(next) >= count(previous) * 0.85, 'station count dropped by more than 15%');
  }
  if (isDeepStrictEqual(previous.routes, next.routes) && isDeepStrictEqual(previous.origins, next.origins)) return [];
  return [stationRaw, stationMap];
}

function run(dir, script, env = {}) {
  execFileSync(process.execPath, [join(dir, 'scripts', script)], { cwd: dir, stdio: 'inherit', env: { ...process.env, ...env } });
}

async function download(url, target) {
  assert(new URL(url).protocol === 'https:');
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(90000) });
  assert(response.ok && response.body, 'snapshot unavailable');
  await pipeline(response.body, async function* (chunks) {
    let bytes = 0;
    for await (const chunk of chunks) {
      bytes += chunk.length;
      assert(bytes <= 96 * 1024 * 1024, 'snapshot too large');
      yield chunk;
    }
  }, createWriteStream(target));
}

async function refresh(dir, source, url) {
  if (source === 'stations') return stations(dir);
  if (Object.hasOwn(rawFiles, source)) {
    const raw = `src/data/${rawFiles[source]}`;
    for (const path of [...Object.values(rawFiles), 'raw_didi_city_list.json']) {
      copyFileSync(join(root, 'src/data', path), join(dir, 'src/data', path));
    }
    await download(url, join(dir, raw));
    const data = read(join(dir, raw));
    assert(!data.partial && !data.abortedBy && !/(?:access_token|refresh_token|authorization|openid|session_key|password|cookie|token)"\s*:/i.test(JSON.stringify(data)), 'partial or private export');
    writeFileSync(join(dir, raw), JSON.stringify(publicExport(source, data)));
    const date = d => source === 'cx' ? d.date : d.pulled_at;
    const oldDate = date(read(join(root, raw)));
    assert(/^\d{4}-\d{2}-\d{2}$/.test(date(data)) && date(data) >= oldDate, 'invalid or older snapshot');
    if (date(data) === oldDate) return [];
    run(dir, 'build_bus_lines.mjs');
    run(dir, 'test_bus_lines_contract.mjs');
    const map = source === 'cx' ? 'public/data/bus-lines-cx.json' : 'public/data/bus-lines.json';
    const subset = base => read(join(base, map)).routes.filter(r => r.id.startsWith(`${source}-`));
    checkCoverage(subset(root), subset(dir));
    assert(subset(dir).some(r => r.date >= today && r.departTimes.length), 'no current service records');
    return [raw, map];
  }
  const map = `public/data/bus-lines-${source}.json`;
  const schedule = `public/data/${source}/schedule.json`;
  const files = [map];
  if (url) {
    const input = join(dir, 'records.jsonl.gz');
    await download(url, input);
    const key = source === 'cyw' ? 'cyw' : 'zhihuiba';
    run(dir, `build_bus_lines_${key}.mjs`, { [`${source.toUpperCase()}_RECORDS`]: input });
    files.push(schedule, `public/data/${source}/lines.json`, `src/data/raw_${key}_full.json`);
    const dates = read(join(dir, schedule)).dates;
    const previous = read(join(root, schedule)).dates;
    if (dates[0] === previous[0] && dates.at(-1) === previous.at(-1)) return refresh(dir, source, undefined);
    assert(dates.at(-1) >= today && dates[0] >= previous[0] && dates.at(-1) >= previous.at(-1), 'expired or regressing schedule window');
  } else {
    mkdirSync(join(dir, 'public/data', source), { recursive: true });
    const archive = `src/data/raw_${source === 'cyw' ? 'cyw' : 'zhihuiba'}_full.json`;
    for (const file of [map, schedule, `public/data/${source}/lines.json`, archive]) copyFileSync(join(root, file), join(dir, file));
  }
  const payload = read(join(dir, map));
  const days = read(join(dir, schedule)).schedule;
  payload.routes = payload.routes.map(route => projectDay(route, days[route.id], today));
  checkCoverage(read(join(root, map)).routes, payload.routes);
  note(`${source}: ${payload.routes.filter(r => r.date >= today).length}/${payload.routes.length} 条有当日或后续记录；快照生成于 ${payload.generatedAt}`);
  writeFileSync(join(dir, map), JSON.stringify(payload));
  run(dir, `test_bus_lines_${source}_contract.mjs`);
  return files;
}

export async function stage(source, url, dryRun) {
  const dir = mkdtempSync(join(tmpdir(), 'bus-refresh-'));
  try {
    for (const sub of ['scripts', 'src/data', 'public/data']) mkdirSync(join(dir, sub), { recursive: true });
    for (const name of ['build_bus_routes','test_bus_routes_contract','build_bus_lines','test_bus_lines_contract',
      'build_bus_lines_cyw','build_bus_lines_zhihuiba','test_bus_lines_cyw_contract','test_bus_lines_zhd_contract','stop-order']) {
      const script = `scripts/${name}.mjs`;
      copyFileSync(join(root, script), join(dir, script));
    }
    const files = await refresh(dir, source, url);
    if (!dryRun) for (const file of files) copyFileSync(join(dir, file), join(root, file));
    note(`${source}: ${files.length ? '校验通过' : '目录无变化'}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  const dryRun = process.argv.includes('--dry-run');
  let verified = 0;
  for (const source of ['stations', 'qbs', 'didi', 'cx', 'cyw', 'zhd']) {
    const periodic = ['cyw', 'zhd'].includes(source);
    const age = periodic ? (Date.parse(today) - Date.parse(read(join(root, `public/data/${source}/schedule.json`)).generatedAt)) / 86400000 : 0;
    const due = !periodic || age >= 14 || process.env.GITHUB_EVENT_NAME === 'workflow_dispatch';
    const url = source === 'stations' || !due ? undefined : process.env[`BUS_${source.toUpperCase()}_EXPORT_URL`];
    if (!due) note(`${source}: 未满 14 天，仅更新按日视图`);
    if (source !== 'stations' && due && !url) note(`${source}: 未配置授权导出，保留原始快照`);
    if (!url && Object.hasOwn(rawFiles, source)) continue;
    try {
      await stage(source, url, dryRun);
      if (url || source === 'stations') verified++;
    } catch (error) {
      if (!url) console.error(error.message);
      console.log(`::warning::${source} 更新失败，保留原快照`);
      note(`${source}: 未通过下载或数据校验，未覆盖`);
      if (url && periodic) await stage(source, undefined, dryRun);
      if (dryRun || (!url && source !== 'stations')) process.exitCode = 1;
    }
  }
  if (!verified) throw new Error('没有外部来源成功更新或确认，拒绝发布');
}
