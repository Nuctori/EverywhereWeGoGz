import { useState } from 'react';
import { busLineIdentity } from '@/lib/bus-line-details';
import type { BusLine } from '@/types/bus';

const LINES_PER_PAGE = 40;

export function BusLineResults({ lines, query, onSelect }: {
  lines: readonly BusLine[];
  query: string;
  onSelect: (line: BusLine) => void;
}) {
  const [requestedPage, setPage] = useState(1);
  const pageCount = Math.max(1, Math.ceil(lines.length / LINES_PER_PAGE));
  const page = Math.min(requestedPage, pageCount);
  const start = (page - 1) * LINES_PER_PAGE;
  const pageButton = 'rounded-md border border-stone-200 px-2 py-1 font-medium text-sky-700 hover:bg-sky-50 aria-disabled:text-stone-400 aria-disabled:hover:bg-transparent';

  return (
    <section>
      <p className="px-1 text-[11px] font-medium text-stone-500">
        具体线路 · {lines.length} 条
      </p>
      {pageCount > 1 && (
        <nav aria-label="具体线路分页" className="mt-1.5 flex flex-wrap items-center justify-between gap-1 px-1 text-xs text-stone-600">
          <button type="button" aria-disabled={page === 1} onClick={() => page > 1 && setPage(page - 1)} className={pageButton}>上一页</button>
          <span aria-live="polite">第 {page} / {pageCount} 页</span>
          <button type="button" aria-disabled={page === pageCount} onClick={() => page < pageCount && setPage(page + 1)} className={pageButton}>下一页</button>
        </nav>
      )}
      <div className="mt-1.5 space-y-1.5">
        {lines.slice(start, start + LINES_PER_PAGE).map((line) => (
          <button
            key={line.id}
            type="button"
            data-bus-line-id={line.id}
            onClick={() => onSelect(line)}
            className="flex w-full items-center justify-between gap-3 rounded-xl border border-stone-200 bg-white px-3 py-2 text-left transition-colors hover:border-sky-300 hover:bg-sky-50/60"
          >
            <span className="min-w-0">
              <span className="block truncate text-sm font-medium text-stone-800">{line.name}</span>
              <span className="mt-0.5 flex items-center gap-1.5 truncate text-[11px] text-stone-400">
                <span className="shrink-0 font-medium text-sky-700">{busLineIdentity(line).channel}</span>
                {line.supplierLabel ? (
                  <span className="shrink-0 rounded bg-amber-100 px-1 py-0.5 text-[10px] font-medium text-amber-800">
                    {line.supplierLabel}
                  </span>
                ) : null}
                <span className="truncate">
                  {line.stops.filter((stop) => stop.role === 'board').length} 上车 ·{' '}
                  {line.stops.filter((stop) => stop.role === 'alight').length} 下车
                  {line.departTimes.length > 0 ? ` · ${line.departTimes.length} 班` : ''}
                </span>
              </span>
            </span>
            <span className="shrink-0 text-[11px] font-medium text-sky-700">看线路</span>
          </button>
        ))}
        {lines.length === 0 && (
          <p className="px-1 text-[11px] text-stone-400">{query ? `没有经过「${query}」的具体线路` : '没有符合筛选条件的具体线路'}</p>
        )}
      </div>
    </section>
  );
}
