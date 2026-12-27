import { lazy, Suspense, useMemo, useState } from 'react';
import { ArrowLeft, ArrowRight, ChevronDown, ChevronRight, MapPinned, Search } from 'lucide-react';
import type { BusLine } from '@/types/bus';
import { aggregateBusNetwork } from '@/lib/bus-network';
import { filterTimetable, recordLabel } from '@/lib/bus-timetable';
import { formatBusFare } from '@/lib/bus-line-details';
import { buildBusNetworkDiagramLayout, type Direction } from '@/lib/bus-network-diagram-layout';

type Props = {
  lines: BusLine[];
  originCity?: string;
  incomplete: boolean;
  loading: boolean;
  onRetry: () => void;
  onSelectLine: (line: BusLine) => void;
  onClose: () => void;
};

const clock = (time: string) => time.replace(/^(\d\d:\d\d):00$/, '$1');
const pageSize = 12;
const PublicBusGuide = lazy(() => import('./PublicBusGuide'));

function Schedule({ line, onSelectLine }: { line: BusLine; onSelectLine: Props['onSelectLine'] }) {
  const [expanded, setExpanded] = useState(false);
  const times = line.departTimes;
  return <article className="rounded-2xl border border-slate-200 bg-white px-4 py-3">
    <h4 className="break-words text-[15px] font-semibold leading-snug">{line.name}</h4>
    <p className="mt-1 text-xs leading-5 text-slate-600">{[line.supplierLabel || line.carrier, recordLabel(line.date), line.durationText, formatBusFare(line.priceFen) && `参考 ${formatBusFare(line.priceFen)} 起`].filter(Boolean).join(' · ')}</p>
    <div className="mt-2 flex flex-wrap items-center justify-between gap-x-2 text-sm tabular-nums">
      {times.length ? <button type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}
        className="flex min-h-10 items-center gap-2 rounded-lg text-teal-800 hover:bg-teal-50">
        <strong className="text-base">{clock(times[0])}{times.length > 1 && ` – ${clock(times[times.length - 1])}`}</strong>
        <span className="text-xs">{expanded ? '收起' : `${times.length} 个时刻`}</span><ChevronDown size={14} className={expanded ? 'rotate-180' : ''} />
      </button> : <span className="text-xs text-slate-500">未提供发车时刻</span>}
      <button type="button" aria-label={`在地图查看站点：${line.name}`} onClick={() => onSelectLine(line)} className="inline-flex min-h-10 items-center gap-1 text-xs font-semibold text-slate-600 hover:text-teal-800"><MapPinned size={15} />看站点</button>
    </div>
    {expanded && <div className="mt-1 grid grid-cols-[repeat(auto-fill,minmax(58px,1fr))] gap-1.5 border-t border-dashed border-slate-200 pt-3 text-center text-sm tabular-nums text-teal-900">
      {times.map((time, i) => <span key={i} className="rounded-md bg-teal-50 py-1">{clock(time)}</span>)}
    </div>}
  </article>;
}

function Timetable({ lines, title, onSelectLine }: Pick<Props, 'lines' | 'onSelectLine'> & { title: string }) {
  const [query, setQuery] = useState('');
  const [page, setPage] = useState(0);
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [period, setPeriod] = useState('');
  const [byFare, setByFare] = useState(false);
  const matches = useMemo(() => {
    const results = filterTimetable(lines, query, from, to, period);
    const fare = (line: BusLine) => formatBusFare(line.priceFen) ? line.priceFen! : Infinity;
    return byFare ? results.sort((a, b) => fare(a) - fare(b)) : results;
  }, [lines, query, from, to, period, byFare]);
  const pages = Math.ceil(matches.length / pageSize);
  const current = Math.max(0, Math.min(page, pages - 1));
  return <div className="flex min-h-0 flex-1 flex-col bg-slate-50 px-3 sm:px-5">
    <div className="shrink-0 py-3">
      <div className="flex items-center justify-between gap-2"><h3 className="text-lg font-bold">{title}</h3><span aria-live="polite" className="text-xs text-slate-600">{matches.length} 条线路</span></div>
      <label className="mt-2 flex items-center gap-2 rounded-xl border border-slate-200 bg-white px-3 focus-within:border-teal-600">
        <Search size={16} className="text-slate-400" />
        <input type="search" aria-label="搜索线路或站点" placeholder="查线路、车站或运营方" value={query}
          onChange={event => { setQuery(event.target.value); setPage(0); }} className="min-w-0 flex-1 py-2 outline-none sm:text-sm" />
      </label>
    </div>
    <div className="mb-2 flex flex-wrap items-center gap-2 text-xs text-teal-900">
      <details className="group contents">
        <summary className="cursor-pointer rounded-lg bg-teal-50 p-2 font-semibold">{from || to ? '已筛站点' : '上下车站'}</summary>
        <div className="order-last flex w-full items-center gap-1">
          <input type="search" aria-label="上车站" placeholder="上车站" className="min-w-0 flex-1 rounded-lg border bg-white p-2 text-base" value={from} onChange={e => { setFrom(e.target.value); setPage(0); }} />
          <button type="button" aria-label="交换上下车站" className="px-2 text-lg" onClick={() => { setFrom(to); setTo(from); setPage(0); }}>⇄</button>
          <input type="search" aria-label="下车站" placeholder="下车站" className="min-w-0 flex-1 rounded-lg border bg-white p-2 text-base" value={to} onChange={e => { setTo(e.target.value); setPage(0); }} />
        </div>
      </details>
      <select aria-label="发车时段" value={period} onChange={e => { setPeriod(e.target.value); setPage(0); }} className="rounded-lg border bg-white py-2">
        <option value="">全天</option><option value="0">12 点前</option><option value="12">12–18 点</option><option value="18">18 点起</option>
      </select>
      <button type="button" aria-pressed={byFare} className="rounded-lg border bg-white p-2 aria-pressed:bg-teal-800 aria-pressed:text-white" onClick={() => { setByFare(!byFare); setPage(0); }}>低价优先</button>
    </div>
    <div key={JSON.stringify([current, query, from, to, period, byFare])} className="min-h-0 flex-1 space-y-2 overflow-y-auto overscroll-contain pb-2">
      {period && <p className="text-xs text-slate-500">仅列该时段有发车记录的线路，卡片展示全天时刻。</p>}
      {!matches.length && <p className="py-8 text-center text-sm text-slate-500">没有匹配的线路</p>}
      {matches.slice(current * pageSize, (current + 1) * pageSize).map(line => <Schedule key={line.id} line={line} onSelectLine={onSelectLine} />)}
    </div>
    {pages > 1 && <nav aria-label="时刻表分页" className="flex shrink-0 items-center justify-between border-t border-slate-200 text-sm font-medium text-teal-800">
      <button type="button" className="min-h-11 px-2 disabled:text-slate-400" disabled={!current} onClick={() => setPage(current - 1)}>上一页</button>
      <span className="text-xs tabular-nums text-slate-600">{current + 1} / {pages}</span>
      <button type="button" className="min-h-11 px-2 disabled:text-slate-400" disabled={current + 1 >= pages} onClick={() => setPage(current + 1)}>下一页</button>
    </nav>}
  </div>;
}

export function BusNetworkDiagram({ lines, originCity, incomplete, loading, onRetry, onSelectLine, onClose }: Props) {
  const layout = useMemo(() => buildBusNetworkDiagramLayout(aggregateBusNetwork(lines)), [lines]);
  const [direction, setDirection] = useState<Direction>('outbound');
  const [city, setCity] = useState(originCity);
  const [selection, setSelection] = useState<string | null>(null);
  const [other, setOther] = useState(false);
  const [guide, setGuide] = useState(false);
  const hubs = layout[direction];
  const hub = hubs.find(item => item.city === city) ?? hubs[0];
  const active = hub?.branches.find(item => item.key === selection) ?? hub?.branches[0];
  const outbound = direction === 'outbound';
  const Arrow = outbound ? ArrowRight : ArrowLeft;
  const showOther = other || !hub;

  return <section aria-label="城际线网图" className="absolute inset-0 z-[1003] flex flex-col overflow-hidden bg-white text-slate-900">
    <header className="flex shrink-0 items-center justify-between gap-2 bg-teal-950 px-3 py-2 text-sm text-white sm:px-5">
      <button type="button" onClick={onClose} aria-label="关闭城际线网" className="flex min-h-10 items-center gap-1 text-teal-100 hover:text-white"><ArrowLeft size={16} />地图</button>
      <div className="flex rounded-xl bg-white/10 p-1 text-xs font-semibold">
        {([false, true] as const).map(mode => <button type="button" key={String(mode)} disabled={mode ? !layout.other.length : !hub} aria-pressed={!guide && showOther === mode} onClick={() => { setGuide(false); setOther(mode); }}
          className="min-h-9 rounded-lg px-2 disabled:opacity-40 aria-pressed:bg-white aria-pressed:text-teal-950">{mode ? <>其他线路<span className="hidden sm:inline"> {layout.other.length}</span></> : '城际线网'}</button>)}
        <button type="button" aria-pressed={guide} onClick={() => setGuide(true)} className="min-h-9 rounded-lg px-2 aria-pressed:bg-white aria-pressed:text-teal-950">跨境巴士</button>
      </div>
    </header>
    {guide ? <Suspense fallback={<p role="status" className="m-auto">正在加载官方资料…</p>}><PublicBusGuide /></Suspense> : showOther ? <>
      <p className="px-4 py-2 text-xs text-slate-600">{layout.other.length - layout.localCount} 条缺少城市信息，{layout.localCount} 条为同城线路。</p>
      <Timetable title="其他线路" lines={layout.other} onSelectLine={onSelectLine} />
    </> : hub && active && <div className="flex min-h-0 flex-1">
      <div className={`${selection ? 'hidden md:flex' : 'flex'} w-full flex-col border-r border-slate-200 md:w-[38%]`}>
        <div className="flex items-center gap-2 p-3">
          <select aria-label="中心城市" className="min-w-0 flex-1 rounded-xl border border-slate-200 bg-white p-2 font-semibold" value={hub.city}
            onChange={event => { setCity(event.target.value); setSelection(null); }}>
            {hubs.map(item => <option key={item.city} value={item.city}>{item.city}</option>)}
          </select>
          <div className="flex rounded-xl bg-slate-100 p-1">
            {(['outbound', 'inbound'] as const).map(mode => <button type="button" key={mode} aria-pressed={direction === mode}
              onClick={() => { setCity(hub.city); setDirection(mode); setSelection(null); }}
              className="rounded-lg px-3 py-2 text-sm font-semibold text-slate-600 aria-pressed:bg-white aria-pressed:text-teal-800 aria-pressed:shadow-sm">{mode === 'outbound' ? '出发' : '到达'}</button>)}
          </div>
        </div>
        <div className="flex items-center justify-between border-b border-slate-100 px-4 pb-3 text-xs text-slate-500"><span>{outbound ? '直达' : '来自'} {hub.branches.length} 城 · {hub.count} 条线路</span><span>线路 / 发车时刻</span></div>
        <div key={`${hub.city}-${direction}`} className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-2">
          {hub.branches.map(branch => {
            const selected = branch.key === active.key;
            return <button type="button" key={branch.key} onClick={() => { setCity(hub.city); setSelection(branch.key); }} aria-pressed={selected}
              className="flex min-h-14 w-full items-center gap-2 rounded-xl px-3 text-left hover:bg-slate-50 md:aria-pressed:bg-teal-50 md:aria-pressed:text-teal-900">
              <Arrow size={16} className="shrink-0 text-teal-700" /><strong className="mr-auto text-[15px]">{outbound ? branch.destinationCity : branch.originCity}</strong>
              <span className="w-[42%] text-right text-xs tabular-nums text-slate-600">{branch.lineCount} 条 · {branch.tripCount} 时刻
                <span aria-hidden="true" className="mt-1.5 block h-1 overflow-hidden rounded-full bg-slate-100"><span className="block h-full rounded-full bg-teal-600" style={{ width: `${100 * branch.tripCount / Math.max(1, hub.branches[0].tripCount)}%` }} /></span>
              </span><ChevronRight size={14} className="text-slate-400" />
            </button>;
          })}
        </div>
      </div>
      <div className={`${selection ? 'flex' : 'hidden md:flex'} min-w-0 flex-1 flex-col`}>
        <button type="button" onClick={() => setSelection(null)} className="flex min-h-10 items-center gap-1 px-3 text-sm text-teal-800 md:hidden"><ArrowLeft size={15} />返回{hub.city}线网</button>
        <Timetable key={active.key} title={`${active.originCity} → ${active.destinationCity}`} lines={active.lines} onSelectLine={onSelectLine} />
      </div>
    </div>}
    <p role="status" className="shrink-0 border-t border-slate-200 px-3 py-2 text-xs text-slate-500">{guide ? '公开资料仅供参考，实际班次及余票以运营商为准。' : <>{loading ? '正在补充线路…' : incomplete && <button type="button" className="mr-2 text-teal-800 underline" onClick={onRetry}>部分线路未加载，重试</button>}时刻来自线路快照，非实时班次。</>}</p>
  </section>;
}
