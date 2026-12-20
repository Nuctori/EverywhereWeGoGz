import { useMemo, useState } from 'react';
import { ArrowLeft, ArrowRight, ChevronRight, MapPinned, Network, X } from 'lucide-react';
import type { BusLine } from '@/types/bus';
import { aggregateBusNetwork } from '@/lib/bus-network';
import { buildBusNetworkDiagramLayout, type Direction } from '@/lib/bus-network-diagram-layout';

type Props = {
  lines: BusLine[];
  originCity?: string;
  incomplete: boolean;
  onSelectLine: (line: BusLine) => void;
  onClose: () => void;
};

function Timetable({ lines, title, onSelectLine }: Pick<Props, 'lines' | 'onSelectLine'> & { title: string }) {
  const [query, setQuery] = useState('');
  const [limit, setLimit] = useState(30);
  const matches = useMemo(() => {
    const text = query.trim().toLowerCase();
    return !text ? lines : lines.filter(line => [line.name, line.carrier, line.supplierLabel, line.originCity, line.destinationCity]
      .some(value => value?.toLowerCase().includes(text)) || line.stops.some(stop => stop.name.toLowerCase().includes(text)));
  }, [lines, query]);
  return <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain bg-slate-50 px-3 pb-4 sm:px-5">
    <div className="sticky top-0 z-10 bg-slate-50 py-3">
      <h3 className="text-base font-bold text-slate-900">{title}</h3>
      <div className="mt-2 flex items-center gap-2">
        <input type="search" aria-label="搜索线路或站点" placeholder="查线路、车站或运营方" value={query}
          onChange={event => { setQuery(event.target.value); setLimit(30); }}
          className="min-w-0 flex-1 rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm" />
        <span className="text-xs text-slate-500">{matches.length} 条</span>
      </div>
    </div>
    {matches.length === 0 && <p className="py-8 text-center text-sm text-slate-500">没有匹配的线路</p>}
    {matches.slice(0, limit).map(line => <article key={line.id} className="mb-2 rounded-xl border border-slate-200 bg-white p-3">
      <h4 className="break-words text-sm font-semibold text-slate-900">{line.name}</h4>
      <p className="mt-1 text-xs text-slate-500">{[line.supplierLabel || line.carrier, line.date, line.durationText].filter(Boolean).join(' · ')}</p>
      <div className="my-3 flex flex-wrap gap-1.5 text-xs tabular-nums text-teal-900">
        {line.departTimes.length ? line.departTimes.map((time, i) => <span key={i} className="rounded-md bg-teal-50 px-2 py-1">{time.replace(/^(\d{2}:\d{2}):00$/, '$1')}</span>) : '未提供发车时刻'}
      </div>
      <button type="button" onClick={() => onSelectLine(line)} className="inline-flex items-center gap-1 text-xs font-semibold text-sky-800 hover:underline"><MapPinned size={14} />在地图查看站点</button>
    </article>)}
    {matches.length > limit && <button type="button" className="w-full rounded-lg bg-white py-3 text-sm text-teal-800" onClick={() => setLimit(limit + 30)}>加载更多（剩余 {matches.length - limit} 条）</button>}
  </div>;
}

export function BusNetworkDiagram({ lines, originCity, incomplete, onSelectLine, onClose }: Props) {
  const layout = useMemo(() => buildBusNetworkDiagramLayout(aggregateBusNetwork(lines)), [lines]);
  const [direction, setDirection] = useState<Direction>('outbound');
  const [city, setCity] = useState(originCity);
  const [selection, setSelection] = useState<string | null>(null);
  const [other, setOther] = useState(!layout.outbound.length);
  const hubs = layout[direction];
  const hub = hubs.find(item => item.city === city) ?? hubs[0];
  const active = hub?.branches.find(item => item.key === selection) ?? hub?.branches[0];
  const outbound = direction === 'outbound';
  const Arrow = outbound ? ArrowRight : ArrowLeft;
  const showDetails = other || selection !== null;

  return <section aria-label="城际线网图" className="absolute inset-0 z-[1003] flex flex-col overflow-hidden bg-white text-slate-900">
    <header className="flex shrink-0 items-center gap-2 bg-slate-900 px-3 py-2 text-white sm:px-5">
      <Network size={19} className="text-teal-300" />
      <h2 className="mr-auto text-sm font-semibold">城际线网</h2>
      {layout.other.length > 0 && <button type="button" aria-pressed={other} onClick={() => { setOther(!other); setSelection(null); }}
        className="rounded-lg bg-white/10 px-2 py-2 text-xs hover:bg-white/20">{other ? '返回线网' : `其他线路 ${layout.other.length}`}</button>}
      <button type="button" onClick={onClose} aria-label="关闭城际线网" className="rounded-full p-2 hover:bg-white/15"><X size={18} /></button>
    </header>
    {other ? <>
      <p className="px-4 py-2 text-xs text-slate-600">{layout.other.length - layout.localCount} 条缺少城市信息，{layout.localCount} 条为同城线路，未绘入城际图。</p>
      <Timetable title="其他线路" lines={layout.other} onSelectLine={onSelectLine} />
    </> : hub && active ? <div className="flex min-h-0 flex-1">
      <div className={`${showDetails ? 'hidden md:flex' : 'flex'} w-full flex-col border-r border-slate-200 md:w-[44%]`}>
        <div className="flex items-center gap-2 border-b border-slate-100 p-3">
          <select aria-label="中心城市" className="min-w-0 flex-1 rounded-lg border border-slate-200 bg-white p-2 text-sm font-semibold" value={hub.city}
            onChange={event => { setCity(event.target.value); setSelection(null); }}>
            {hubs.map(item => <option key={item.city} value={item.city}>{item.city} · {item.branches.length} 城</option>)}
          </select>
          <div className="flex rounded-lg bg-slate-100 p-1">
            {(['outbound', 'inbound'] as const).map(mode => <button type="button" key={mode} aria-pressed={direction === mode}
              onClick={() => { setCity(hub.city); setDirection(mode); setSelection(null); }}
              className="rounded-md px-3 py-1.5 text-xs font-semibold text-slate-600 disabled:opacity-40 aria-pressed:bg-white aria-pressed:text-teal-800 aria-pressed:shadow-sm">{mode === 'outbound' ? '出发' : '到达'}</button>)}
          </div>
        </div>
        <div key={`${hub.city}-${direction}`} className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-3 pb-3 sm:px-5">
          <div className="relative flex items-center gap-3 py-3">
            <span className="ml-1 size-5 rounded-full border-[5px] border-teal-700 bg-white" />
            <strong className="text-lg">{hub.city}</strong><span className="text-xs text-slate-500">{hub.count} 条线路 · {outbound ? '直达' : '来自'} {hub.branches.length} 城</span>
          </div>
          {hub.branches.map((branch, index) => {
            const selected = branch.key === active.key;
            const last = index === hub.branches.length - 1;
            return <button type="button" key={branch.key} onClick={() => setSelection(branch.key)} aria-pressed={selected}
              className="group flex w-full items-center text-left">
              <svg width="66" height="54" className="shrink-0 overflow-visible" aria-hidden="true">
                <path d={`M14 ${index ? 0 : -18} V${last ? 15 : 54}`} stroke="#0f766e" strokeWidth="5" />
                <path d="M14 14 Q14 27 27 27 H54" stroke={selected ? '#ea580c' : '#0f766e'} strokeWidth="4" fill="none" />
                <circle cx="54" cy="27" r="6" fill="white" stroke={selected ? '#ea580c' : '#0f766e'} strokeWidth="3" />
              </svg>
              <span className={`flex min-w-0 flex-1 items-center gap-1 rounded-xl px-2 py-3 group-hover:bg-slate-100 ${selected ? 'bg-orange-50 text-orange-900' : ''}`}>
                <Arrow size={14} className="shrink-0" /><strong className="mr-auto text-sm">{outbound ? branch.destinationCity : branch.originCity}</strong>
                <span className="shrink-0 text-xs tabular-nums text-slate-600">{branch.lineCount} 条 · {branch.tripCount} 时刻</span><ChevronRight size={14} />
              </span>
            </button>;
          })}
        </div>
      </div>
      <div className={`${showDetails ? 'flex' : 'hidden md:flex'} min-w-0 flex-1 flex-col`}>
        <button type="button" onClick={() => setSelection(null)} className="flex items-center gap-1 px-3 py-2 text-xs text-teal-800 md:hidden"><ArrowLeft size={15} />返回{hub.city}线网</button>
        <Timetable key={active.key} title={`${active.originCity} → ${active.destinationCity}`} lines={active.lines} onSelectLine={onSelectLine} />
      </div>
    </div> : <p className="m-auto text-sm">暂无可绘制的城际线路</p>}
    <p className="shrink-0 border-t border-slate-200 px-3 py-2 text-[11px] text-slate-500">{incomplete && '部分数据源未加载。'}直达关系示意，非行车轨迹。时刻按线路累计，非实时班次。</p>
  </section>;
}
