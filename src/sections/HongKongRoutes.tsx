import { useState } from 'react';
import catalog from '@/data/hk-routes.json';

export default function HongKongRoutes() {
  const [query, setQuery] = useState('');
  const [limit, setLimit] = useState(15);
  const key = query.trim().toUpperCase();
  const results = catalog.data.filter(([line, name, company]) => line.toUpperCase().includes(key) || name.includes(key) || company.includes(key))
    .sort(([a], [b]) => Number(b === key) - Number(a === key));
  return <section className="rounded-2xl border bg-white p-4">
    <h3 className="font-bold">香港巴士线路目录</h3>
    <p className="mt-1 text-xs leading-5 text-slate-500"><a href="https://data.gov.hk/tc-data/dataset/hk-td-tis_11-pt-headway-en" target="_blank" rel="noreferrer" className="underline">香港运输署 GTFS</a> · {catalog.date} · 非实时</p>
    <input type="search" aria-label="查香港巴士线路" placeholder="线路编号或繁体站名，如 B5" value={query} onChange={e => { setQuery(e.target.value); setLimit(15); }} className="my-3 w-full rounded-lg border px-3 py-2" />
    <p aria-live="polite" className="text-xs text-slate-500">{results.length} 条记录，含区间及特别班次</p>
    {results.slice(0, limit).map(([line, name, agency, id]) => <div key={id} className="mt-2 flex items-start gap-3 border-t pt-2 text-sm"><strong className="min-w-12 text-teal-800">{line}</strong><span>{name}<small className="block text-slate-500">{agency}</small></span></div>)}
    {limit < results.length && <button type="button" className="mt-3 min-h-10 w-full rounded-lg bg-teal-50 text-sm text-teal-800" onClick={() => setLimit(limit + 15)}>更多线路</button>}
  </section>;
}
