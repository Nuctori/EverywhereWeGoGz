import { useMemo, useState } from 'react';
import { X } from 'lucide-react';
import type { BusLine } from '@/types/bus';
import { aggregateBusNetwork, type BusNetworkCorridor } from '@/lib/bus-network';

export type BusNetworkDiagramProps = {
  lines?: BusLine[];
  originCity?: string;
  onSelectLine?: (line: BusLine) => void;
  onClose?: () => void;
};

/** Lightweight, non-geographic network overview. Times are schedule snapshots, not live vehicle positions. */
export function BusNetworkDiagram({ lines = [], originCity, onSelectLine, onClose }: BusNetworkDiagramProps) {
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const corridors = useMemo<BusNetworkCorridor[]>(() => aggregateBusNetwork(originCity ? lines.filter((line) => line.originCity === originCity) : lines).slice(0, 80), [lines, originCity]);
  const cities = useMemo(() => [...new Set(corridors.flatMap((c) => c.cityNodes))], [corridors]);
  const positions = useMemo(() => new Map(cities.map((city, index) => [city, {
    x: 72 + (index % 4) * 152,
    y: 48 + Math.floor(index / 4) * 86,
  }])), [cities]);
  const diagramHeight = Math.max(300, Math.ceil(cities.length / 4) * 86 + 56);
  const selected = corridors.find((corridor) => corridor.key === selectedId) ?? null;

  return (
    <section className="absolute inset-3 z-[1003] flex flex-col overflow-hidden rounded-2xl border border-indigo-200 bg-white/95 shadow-xl backdrop-blur" aria-label="城际线网图">
      <header className="flex items-start justify-between gap-3 border-b border-indigo-100 px-3 py-2.5">
        <div><p className="text-[10px] font-semibold uppercase tracking-[0.16em] text-indigo-600">城际线网</p><h3 className="text-sm font-semibold text-stone-900">城市节点与巴士走廊</h3></div>
        {onClose && <button type="button" onClick={onClose} aria-label="关闭城际线网" className="rounded-full p-1.5 text-stone-500 hover:bg-stone-100"><X className="h-4 w-4" /></button>}
      </header>
      <div className="min-h-0 flex-1 overflow-auto p-2">
        <svg viewBox={`0 0 680 ${diagramHeight}`} className="min-h-[220px] w-full" role="img" aria-label="城际巴士线路走廊示意图">
          {corridors.map((corridor) => {
            const from = positions.get(corridor.originCity)!;
            const to = positions.get(corridor.destinationCity)!;
            return <g key={corridor.key} onClick={() => setSelectedId(corridor.key)} className="cursor-pointer">
              <line x1={from.x} y1={from.y} x2={to.x} y2={to.y} stroke={selectedId === corridor.key ? '#4f46e5' : '#a5b4fc'} strokeWidth={selectedId === corridor.key ? 5 : 3} strokeLinecap="round" />
              <text x={(from.x + to.x) / 2} y={(from.y + to.y) / 2 - 6} textAnchor="middle" className="fill-indigo-700 text-[10px]">{corridor.lines.length} 条</text>
            </g>;
          })}
          {cities.map((city) => { const point = positions.get(city)!; return <g key={city}><circle cx={point.x} cy={point.y} r="13" fill="#eef2ff" stroke="#6366f1" strokeWidth="2" /><text x={point.x} y={point.y + 28} textAnchor="middle" className="fill-stone-700 text-[11px]">{city}</text></g>; })}
        </svg>
        {corridors.length === 0 && <p className="p-6 text-center text-xs text-stone-500">暂无可聚合的城际线路</p>}
      </div>
      <p className="border-t border-amber-100 bg-amber-50 px-3 py-2 text-[11px] text-amber-800">按计划时刻推测，不是实时定位。点击走廊查看线路摘要与班次入口。</p>
        {selected && <div className="max-h-40 overflow-y-auto border-t border-indigo-100 px-3 py-2"><p className="text-xs font-semibold text-stone-800">{selected.originCity} → {selected.destinationCity} · {selected.lineCount} 条线路 · {selected.tripCount} 个计划班次</p><div className="mt-1 space-y-1">{selected.lines.slice(0, 8).map((line) => <button key={line.id} type="button" onClick={() => onSelectLine?.(line)} className="block w-full rounded-lg bg-indigo-50 px-2 py-1.5 text-left text-[11px] text-indigo-900 hover:bg-indigo-100"><span className="font-medium">{line.name}</span><span className="ml-2 text-indigo-700">{line.departTimes.length ? `班次：${line.departTimes.slice(0, 4).join(' / ')}` : '班次未提供'} · 查看时刻表</span></button>)}</div></div>}
    </section>
  );
}
