type Service = {
  operator: '九巴' | '龙运' | '城巴' | '港铁';
  origin: string;
  line: string;
  destination: string;
  stop?: string;
  direction: 'I' | 'O' | 'DOWN';
  rail?: string;
};

export const services: Service[] = [
  { origin: '深圳湾口岸', operator: '城巴', line: 'B3', destination: '屯门码头', stop: '003208', direction: 'I' },
  { origin: '福田口岸 · 落马洲', operator: '九巴', line: 'B1', destination: '天慈', direction: 'I' },
  { origin: '福田口岸 · 落马洲', operator: '港铁', line: '东铁线', destination: '金钟', rail: 'EAL', stop: 'LMC', direction: 'DOWN' },
  { origin: '罗湖', operator: '港铁', line: '东铁线', destination: '金钟', rail: 'EAL', stop: 'LOW', direction: 'DOWN' },
  { origin: '莲塘口岸 · 香园围', operator: '九巴', line: 'B9', destination: '屯门站', direction: 'I' },
  { origin: '莲塘口岸 · 香园围', operator: '城巴', line: 'B7', destination: '上水', stop: '003714', direction: 'I' },
  { origin: '莲塘口岸 · 香园围', operator: '城巴', line: 'B8', destination: '大围站', stop: '003714', direction: 'I' },
  { origin: '大桥香港口岸', operator: '城巴', line: 'B5', destination: '欣澳站', stop: '003540', direction: 'O' },
  { origin: '欣澳站', operator: '港铁', line: '迪士尼线', destination: '迪士尼', rail: 'DRL', stop: 'SUN', direction: 'DOWN' },
  { origin: '香港机场', operator: '城巴', line: 'A21', destination: '红磡站', stop: '001837', direction: 'I' },
  { origin: '香港机场', operator: '龙运', line: 'A43', destination: '粉岭', direction: 'I' },
  { origin: '香港机场', operator: '港铁', line: '机场快线', destination: '香港站', rail: 'AEL', stop: 'AIR', direction: 'DOWN' },
];

export function serviceUrl(s: Service) {
  if (s.rail) return `https://rt.data.gov.hk/v1/transport/mtr/getSchedule.php?line=${s.rail}&sta=${s.stop}`;
  if (s.operator === '城巴') return `https://rt.data.gov.hk/v2/transport/citybus/eta/CTB/${s.stop}/${s.line}`;
  return `https://data.etabus.gov.hk/v1/transport/kmb/route-eta/${s.line}/1`;
}

type Row = Record<string, unknown>;
const record = (value: unknown): Row => value && typeof value === 'object' ? value as Row : {};
const time = (value: unknown, rail: boolean) => {
  if (typeof value !== 'string') return NaN;
  return Date.parse(rail ? `${value.replace(' ', 'T')}+08:00` : value);
};
export const staleMs = 3 * 60_000;

export function parseEta(service: Service, payload: unknown, now: number) {
  const body = record(payload);
  const rail = Boolean(service.rail);
  const timestamp = time(rail ? body.curr_time : body.generated_timestamp, rail);
  const fresh = (t: number) => t <= now + 60_000 && now - t < staleMs;
  if (!fresh(timestamp)) throw new Error('时间戳过期或缺失');
  const rows = rail ? record(record(body.data)[`${service.rail}-${service.stop}`])[service.direction] : body.data;
  if (!Array.isArray(rows)) throw new Error('暂无有效数据');
  const arrivals = rows.flatMap(value => {
    const r = record(value);
    if (rail) {
      if (r.valid !== 'Y') return [];
    } else {
      if (r.route !== service.line || r.dir !== service.direction || Number(r.seq) !== 1) return [];
      if (service.stop ? r.stop !== service.stop : Number(r.service_type) !== 1) return [];
      if (!fresh(time(r.data_timestamp, false))) return [];
    }
    const at = time(rail ? r.time : r.eta, rail);
    if (!(at > now)) return [];
    const note = rail ? (r.plat ? `${r.plat} 号站台` : '') : String(r.rmk_sc || r.rmk_tc || '预计');
    const dest = rail ? String(r.dest ?? '') : String(r.dest_sc || r.dest_tc || service.destination);
    return [{ at, note, dest, expires: (rail ? timestamp : time(r.data_timestamp, false)) + staleMs }];
  }).sort((a, b) => a.at - b.at).slice(0, 3);
  return { timestamp, arrivals };
}
