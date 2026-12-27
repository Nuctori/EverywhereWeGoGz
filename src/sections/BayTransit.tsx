import { lazy, Suspense, useEffect, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { parseEta, services, serviceUrl, staleMs } from '@/lib/bay-eta';
import airport from '@/data/sz-airport.json';

const Directory = lazy(() => import('./HongKongRoutes'));
const clock = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Hong_Kong', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const select = 'w-full min-w-0 rounded-xl border border-slate-200 bg-white px-3 py-3 text-sm font-medium';
const card = 'rounded-2xl border border-slate-200 bg-white p-4 text-sm leading-6';
const source = 'text-xs font-semibold text-teal-800 underline underline-offset-4';
const cities = airport.data.cities;
const railNames: Record<string, string> = { ADM: '金钟', DIS: '迪士尼', HOK: '香港站', HUH: '红磡', MKK: '旺角东', SHT: '沙田' };

function Board({ service }: { service: typeof services[number] }) {
  const [retry, setRetry] = useState(0);
  const [result, setResult] = useState<ReturnType<typeof parseEta> | null>();
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    let active = true;
    let request: AbortController | undefined;
    let timeout = 0;
    const update = async () => {
      if (document.hidden || request) return;
      request = new AbortController();
      timeout = window.setTimeout(() => request?.abort(), 10000);
      try {
        const response = await fetch(serviceUrl(service), { signal: request.signal, cache: 'no-store', credentials: 'omit' });
        if (!response.ok) throw new Error('HTTP error');
        const data = await response.json();
        if (active) { setNow(Date.now()); setResult(parseEta(service, data, Date.now())); }
      } catch {
        if (active) setResult(null);
      } finally {
        window.clearTimeout(timeout);
        request = undefined;
      }
    };
    const resume = () => { setNow(Date.now()); void update(); };
    void update();
    const refresh = window.setInterval(update, 60000);
    const tick = window.setInterval(() => { if (!document.hidden) setNow(Date.now()); }, 10000);
    document.addEventListener('visibilitychange', resume);
    return () => {
      active = false;
      request?.abort();
      window.clearTimeout(timeout);
      window.clearInterval(tick);
      window.clearInterval(refresh);
      document.removeEventListener('visibilitychange', resume);
    };
  }, [service, retry]);
  const valid = result && now - result.timestamp < staleMs;
  const rows = valid ? result.arrivals.filter(row => row.at > now && row.expires > now) : [];
  return <article className="rounded-2xl bg-teal-950 p-4 text-white">
    <div className="flex items-center justify-between gap-2"><h3 className="text-lg font-semibold">{service.line} · 往{service.destination}</h3>
      <button type="button" aria-label="刷新班次" disabled={result === undefined} className="rounded-full bg-white/10 p-3" onClick={() => { setResult(undefined); setRetry(n => n + 1); }}><RefreshCw size={16} /></button></div>
    <p className="mb-3 text-xs text-teal-100">{service.operator} · {service.origin}出发 · 香港时间</p>
    <div role="status" className="divide-y divide-teal-800">
      {rows.map((row, index) => <div className="flex items-center justify-between gap-2 py-3" key={index}>
        <strong className="text-2xl tabular-nums">{clock.format(row.at)}</strong>
        <span className="flex-1 text-xs text-teal-100">{service.rail ? railNames[row.dest] ?? row.dest : row.dest} · {row.note}</span>
        <span className="text-sm">{Math.ceil((row.at - now) / 60000)} 分钟</span>
      </div>)}
      {!rows.length && <p className="py-3 text-sm">{result === undefined ? '正在查询…' : valid ? '暂未公布后续班次' : '实时数据不可用或已过期，请稍后刷新。'}</p>}
    </div>
    {valid && <p className="text-xs text-teal-200">数据时间 {clock.format(result.timestamp)} · 每分钟自动查询</p>}
  </article>;
}

export function LiveTransit() {
  const [index, setIndex] = useState(0);
  return <>
    <select className={select} aria-label="香港接驳线路" value={index} onChange={e => setIndex(Number(e.target.value))}>
      {services.map((s, i) => <option key={i} value={i}>{s.origin} · {s.line} → {s.destination}</option>)}
    </select>
    <Board key={index} service={services[index]} />
    <p className="text-xs leading-5 text-slate-600">仅查询所选站点和方向，原定班次不代表车辆已到站。数据由香港运输署、九巴、龙运、城巴及港铁经 <a className={source} href="https://data.gov.hk/" target="_blank" rel="noreferrer">资料一线通</a> 提供。</p>
    <Suspense fallback={<p>加载香港线路目录…</p>}><Directory /></Suspense>
  </>;
}

export function AirportTransit() {
  const [city, setCity] = useState('广州');
  const selected = cities.find(c => c.city === city);
  return <>
    <h3 className="font-bold">深圳宝安机场 · 巴士指南</h3>
    <select aria-label="深圳机场目的地" className={select} value={city} onChange={e => setCity(e.target.value)}>
      {cities.map(c => <option key={c.city} value={c.city}>机场 → {c.city}</option>)}<option value="local">深圳市区 ↔ 机场</option>
    </select>
    <a target="_blank" rel="noreferrer" className={source} href={selected?.url ?? 'https://www.szairport.com/szairport/jcdb/zlm_tt.shtml'}>深圳机场官网 · 快照 {airport.date} ↗</a>
    {selected ? selected.buses.map((bus, i) => <article key={i} className={card}>
      <h4 className="text-base font-bold">{bus.destination}</h4>
      <p className="my-2 break-words rounded-xl bg-teal-50 px-3 py-2 font-medium tabular-nums text-teal-900">{bus.hours.replace(/\s*\/\s*/g, '　')}</p>
      <p>{bus.fare} · {bus.duration}</p><p className="text-slate-600">乘车：{bus.boarding}</p><p className="text-slate-600">途经：{bus.via}</p>
    </article>) : airport.data.local.map(bus => <details key={bus.route + bus.name} className={card}>
      <summary className="cursor-pointer"><strong>{bus.name}</strong><p>{bus.route}</p><p className="text-teal-800">{bus.hours}</p></summary>
      {bus.stops.map(([stop, fare], i) => <p className="mt-2 flex justify-between gap-2 border-t pt-1" key={i}><span>{stop}</span><span>¥{fare}</span></p>)}
    </details>)}
    {selected && !selected.buses.length && <p>暂无巴士记录，请查看官网其他交通方式。</p>}
    <p className="text-xs text-slate-500">夜班末班车可能随航班调整，间隔不代表确定的发车时间。</p>
  </>;
}
