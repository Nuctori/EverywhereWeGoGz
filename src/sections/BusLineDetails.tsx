import { useEffect, useState } from 'react';
import { X } from 'lucide-react';
import { busClock, busDetailFeed, busLineIdentity, formatBusFare, getBusDetailSchedule, getBusDetailStops } from '@/lib/bus-line-details';
import { getDataUrl } from '@/lib/utils';
import { busToday } from '@/lib/bus-timetable';
import { withRequestDeadline } from '@/lib/request-deadline';
import type { BusLine } from '@/types/bus';

type DetailState = {
  stops: ReturnType<typeof getBusDetailStops>;
  schedule: ReturnType<typeof getBusDetailSchedule>;
};

async function readDetail(file: string, signal: AbortSignal): Promise<unknown> {
  const response = await fetch(getDataUrl(file), { signal });
  if (!response.ok) {
    void response.body?.cancel();
    throw new Error(`Bus detail unavailable (${response.status})`);
  }
  return response.json();
}

export function BusLineDetails({ line, onClose }: { line: BusLine; onClose: () => void }) {
  const feed = busDetailFeed(line.id);
  const [expanded, setExpanded] = useState(false);
  const [detail, setDetail] = useState<DetailState | null>(null);
  const [date, setDate] = useState('');

  useEffect(() => {
    if (!expanded || !feed) return;
    const controller = new AbortController();
    void withRequestDeadline(controller.signal, 10_000, (signal) => Promise.allSettled([
      readDetail(`${feed}/lines.json`, signal), readDetail(`${feed}/schedule.json`, signal),
    ])).then(([lines, schedule]) => {
      if (controller.signal.aborted) return;
      setDetail({
        stops: lines.status === 'fulfilled' ? getBusDetailStops(lines.value, line.id) : null,
        schedule: schedule.status === 'fulfilled' ? getBusDetailSchedule(schedule.value, line.id) : null,
      });
    });
    return () => controller.abort();
  }, [expanded, feed, line.id]);

  const { channel, supplier, carrier } = busLineIdentity(line);
  const fare = formatBusFare(line.priceFen);
  const stops = detail?.stops ?? line.stops;
  const board = stops.filter((stop) => stop.role === 'board');
  const alight = stops.filter((stop) => stop.role === 'alight');
  const today = busToday();
  const schedule = detail?.schedule;
  const days = schedule ? Object.keys(schedule.days).sort() : [];
  const selectedDate = date || days.find((day) => day >= today) || days.at(-1) || '';
  const knownDate = /^\d{4}-\d{2}-\d{2}$/.test(line.date ?? '') ? line.date : '';
  const times = line.departTimes.map(time => time.replace(/^(\d\d:\d\d):00$/, '$1')).filter(time => busClock.test(time));

  return (
    <section aria-label="线路详情" className="absolute bottom-3 left-3 z-[1002] flex max-h-[48%] w-[352px] max-w-[calc(100%-1.5rem)] flex-col overflow-hidden rounded-2xl border border-sky-200 bg-white shadow-lg">
      <header className="flex shrink-0 items-start justify-between gap-2 border-b border-sky-100 px-3 py-2">
        <div className="min-w-0">
          <p className="text-[10px] font-semibold tracking-wider text-sky-700">线路详情</p>
          <h4 className="break-words text-sm font-semibold leading-snug text-stone-900">{line.name}</h4>
        </div>
        <button type="button" onClick={onClose} aria-label="关闭线路详情" className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-stone-500 hover:bg-stone-100 hover:text-stone-900">
          <X className="h-3.5 w-3.5" />
        </button>
      </header>
      <div className="min-h-0 space-y-2 overflow-y-auto overscroll-contain px-3 py-2 text-xs text-stone-700" onWheel={(event) => event.stopPropagation()}>
        <p><strong className="text-sky-800">渠道：{channel}</strong>{supplier && ` · 供应商：${supplier}`}{carrier && ` · 承运方：${carrier}`}</p>
        {(line.originCity || line.destinationCity) && <p>{[line.originCity && `出发：${line.originCity}`, line.destinationCity && `到达：${line.destinationCity}`].filter(Boolean).join(' · ')}</p>}
        <p className="text-stone-600">{feed && !detail?.stops ? '地图所列：' : ''}上车 {board.length} 站 · 下车 {alight.length} 站{line.durationText && ` · 参考时长 ${line.durationText}`}</p>
        {(!expanded || !schedule) && <div>
          <p className="font-medium">发车参考{times.length > 0 && ` · ${times.length} 个时刻`}{fare && ` · 参考票价 ${fare} 起`}</p>
          <p className="my-1 text-xs text-amber-800">参考记录日期：{knownDate || '未知'}{knownDate && knownDate < today && '（历史）'} · 非实时，请向运营方确认</p>
          <p className="mt-1 break-words tabular-nums">{times.length ? times.join(' / ') : '未提供时刻'}</p>
        </div>}
        <button type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)} className="rounded-md bg-sky-50 px-2 py-1.5 font-medium text-sky-800 hover:bg-sky-100">
          {expanded ? '收起站点和班次' : '查看站点和班次'}
        </button>
        {expanded && <>
          {feed && !detail && <p role="status">正在加载站点和班次快照…</p>}
          {detail && (!detail.stops || !schedule) && <p role="status">{!detail.stops && '完整站点暂不可用，仅列出地图所列站点。'}{!schedule && '按日班次暂不可用，仅显示发车参考。'}</p>}
          {schedule && <div className="space-y-1.5 rounded-lg bg-sky-50 p-2">
            <label className="flex flex-wrap items-center gap-2 font-medium">班次日期
              <select value={selectedDate} onChange={(event) => setDate(event.target.value)} className="rounded border border-sky-200 bg-white px-1 py-0.5">
                {days.map((day) => <option key={day} value={day}>{day}{day < today ? '（历史）' : ''}</option>)}
              </select>
            </label>
            <p className="text-[11px]">{schedule.generatedAt} 数据快照 · 票价与班次仅供参考</p>
            <ul className="grid grid-cols-2 gap-x-3 gap-y-1 tabular-nums">
              {schedule.days[selectedDate]?.map(([time, price], index) => <li key={`${time}-${index}`} className="flex flex-wrap items-baseline justify-between gap-x-1 border-t border-sky-100 py-1"><strong>{time}</strong><span>{formatBusFare(price) || '票价未提供'}</span></li>)}
            </ul>
          </div>}
          <p className="text-[11px] text-stone-600">所列站点及站点时刻为线路参考，不保证每班都停靠。</p>
          {([{ title: '上车站', items: board }, { title: '下车站', items: alight }]).map(({ title, items }) => (
            <div key={title}>
              <h5 className="font-semibold text-stone-900">{title} · {items.length}</h5>
              <ul className={`ml-2 mt-2 border-l-2 pl-4 ${items === board ? 'border-teal-200 text-teal-900' : 'border-orange-200 text-orange-950'}`}>
                {items.map((stop, index) => <li key={`${stop.name}-${index}`} className="relative flex items-baseline justify-between gap-2 py-2 text-sm">
                  <span aria-hidden="true" className={`absolute -left-[22px] top-[13px] size-2.5 rounded-full border-2 bg-white ${items === board ? 'border-teal-600' : 'border-orange-500'}`} />
                  <span className="min-w-0 break-words">{stop.name}{(stop.precision === 'city' || stop.precision === 'county') && '（约略位置）'}</span>
                  {busClock.test(stop.arriveTime ?? '') && <span className="shrink-0 tabular-nums text-stone-500">{stop.arriveTime}</span>}
                </li>)}
              </ul>
            </div>
          ))}
          <p className="text-[11px] text-stone-600">非实时售票信息，实际班次、停靠和票价请以渠道为准。</p>
        </>}
      </div>
    </section>
  );
}
