import type { BusLine } from '@/types/bus';

const shanghai = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' });
export const busToday = () => shanghai.format(new Date());

export function recordLabel(date?: string, today = busToday()) {
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return '日期未知';
  return `${date < today ? '历史记录' : '参考日期'} ${date}`;
}

export function filterTimetable(lines: BusLine[], query: string, from: string, to: string, period: string) {
  const clean = (value?: string) => value?.normalize('NFKC').trim().toLowerCase() ?? '';
  const [text, start, end] = [query, from, to].map(clean);
  return lines.filter(line => {
    if (period && !line.departTimes.some(time => {
      const hour = Number(time.split(':')[0]);
      return hour >= Number(period) && hour < (period === '0' ? 12 : period === '12' ? 18 : 24);
    })) return false;
    if (text && ![line.name, line.carrier, line.supplierLabel, line.originCity, line.destinationCity]
      .some(value => clean(value).includes(text)) && !line.stops.some(stop => clean(stop.name).includes(text))) return false;
    if (!start && !end) return true;
    const board = (i: number) => line.stops[i]?.role === 'board' && clean(line.stops[i].name).includes(start);
    const alight = (i: number) => line.stops[i]?.role === 'alight' && clean(line.stops[i].name).includes(end);
    if (line.segments?.length) return line.segments.some(([a, b]) => board(a) && alight(b));
    const first = line.stops.findIndex((_, i) => board(i));
    return first >= 0 && line.stops.some((_, i) => i > first && alight(i));
  });
}
