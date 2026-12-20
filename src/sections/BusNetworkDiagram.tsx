import { useMemo, useState } from 'react';
import { X } from 'lucide-react';
import type { BusLine } from '@/types/bus';
import { aggregateBusNetwork, type BusNetworkCorridor } from '@/lib/bus-network';
import { buildBusNetworkDiagramLayout } from '@/lib/bus-network-diagram-layout';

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
  const layout = useMemo(() => buildBusNetworkDiagramLayout(corridors), [corridors]);
  const selected = layout.corridors.find((corridor) => corridor.key === selectedId) ?? null;

  return (
    <section className="absolute inset-3 z-[1003] flex flex-col overflow-hidden rounded-2xl border border-indigo-200 bg-white/95 shadow-xl backdrop-blur" aria-label="城际线网图">
      <header className="flex items-start justify-between gap-3 border-b border-indigo-100 px-3 py-2.5">
        <div><p className="text-[10px] font-semibold uppercase tracking-[0.16em] text-indigo-600">城际线网</p><h3 className="text-sm font-semibold text-stone-900">城市节点与巴士走廊</h3></div>
        {onClose && <button type="button" onClick={onClose} aria-label="关闭城际线网" className="rounded-full p-1.5 text-stone-500 hover:bg-stone-100"><X className="h-4 w-4" /></button>}
      </header>
      <div className="min-h-0 flex-1 overflow-auto p-2">
        <svg viewBox={`0 0 680 ${layout.height}`} className="min-h-[220px] w-full" role="img" aria-label="城际巴士线路走廊示意图">
          <line x1="96" y1="24" x2="96" y2={layout.height - 24} stroke="#e0e7ff" strokeWidth="1" />
          <line x1="584" y1="24" x2="584" y2={layout.height - 24} stroke="#e0e7ff" strokeWidth="1" />
          {layout.corridors.map((corridor, index) => {
            const from = layout.positions.get(corridor.originCity)!;
            const to = layout.positions.get(corridor.destinationCity)!;
            const active = selectedId === corridor.key;
            const muted = corridor.originCity === 'unknown' || corridor.destinationCity === 'unknown';
            const curve = `M ${from.x} ${from.y} C 250 ${from.y}, 430 ${to.y}, ${to.x} ${to.y}`;
            const labelX = (from.x + to.x) / 2;
            const labelY = (from.y + to.y) / 2 - 8;
            return <g key={corridor.key} onClick={() => setSelectedId(corridor.key)} className="cursor-pointer" role="button" aria-label={`${corridor.originCity}到${corridor.destinationCity}，${corridor.lineCount}条线路`}>
              <path d={curve} fill="none" stroke={active ? '#4338ca' : muted ? '#cbd5e1' : index < 3 ? '#818cf8' : '#c7d2fe'} strokeWidth={active ? 5 : index < 3 ? 3.5 : 2.5} strokeLinecap="round" opacity={muted ? 0.65 : 1} />
              <rect x={labelX - 42} y={labelY - 11} width="84" height="22" rx="11" fill="white" stroke={active ? '#a5b4fc' : '#e0e7ff'} />
              <text x={labelX} y={labelY + 4} textAnchor="middle" className="fill-indigo-700 text-[11px]">{corridor.lineCount} 条 · {corridor.tripCount} 班</text>
            </g>;
          })}
          {[...layout.positions.entries()].map(([city, point]) => {
            const unknown = city === 'unknown';
            const primary = originCity && city === originCity;
            return <g key={city}><circle cx={point.x} cy={point.y} r={primary ? 16 : 13} fill={primary ? '#4f46e5' : unknown ? '#f1f5f9' : '#eef2ff'} stroke={primary ? '#312e81' : unknown ? '#cbd5e1' : '#6366f1'} strokeWidth={primary ? 3 : 2} /><text x={point.x} y={point.y + 28} textAnchor="middle" className={`${primary ? 'fill-indigo-900 font-semibold' : unknown ? 'fill-slate-400' : 'fill-stone-700'} text-[11px]`}>{unknown ? '未标注城市' : city}</text></g>;
          })}
        </svg>
        {layout.corridors.length === 0 && <p className="p-6 text-center text-xs text-stone-500">暂无可聚合的城际线路</p>}
      </div>
      <p className="border-t border-amber-100 bg-amber-50 px-3 py-2 text-[11px] text-amber-800">按计划时刻推测，不是实时定位。点击走廊查看线路摘要与班次入口。</p>
      {selected && <div className="max-h-40 overflow-y-auto border-t border-indigo-100 px-3 py-2"><p className="text-xs font-semibold text-stone-800">{selected.originCity} → {selected.destinationCity} · {selected.lineCount} 条线路 · {selected.tripCount} 个计划班次</p><div className="mt-1 space-y-1">{selected.lines.slice(0, 8).map((line) => <button key={line.id} type="button" onClick={() => onSelectLine?.(line)} className="block w-full rounded-lg bg-indigo-50 px-2 py-1.5 text-left text-[11px] text-indigo-900 hover:bg-indigo-100"><span className="font-medium">{line.name}</span><span className="ml-2 text-indigo-700">{line.departTimes.length ? `班次：${line.departTimes.slice(0, 4).join(' / ')}` : '班次未提供'} · 查看时刻表</span></button>)}</div></div>}
    </section>
  );
}
