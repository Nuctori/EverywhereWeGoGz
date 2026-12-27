import { useState } from 'react';
import { ExternalLink, Search } from 'lucide-react';
import { bridge, notices, schedules, stations, ticket } from '@/data/public-bus.json';
import { AirportTransit, LiveTransit } from './BayTransit';

const external = { target: '_blank', rel: 'noopener noreferrer' };
const link = 'inline-flex items-center gap-1 text-sm font-semibold text-teal-800 hover:underline';
const card = 'rounded-2xl border border-slate-200 bg-white p-4';
const areas = [...new Set(stations.data.map(row => row.area))];
const tabs = ['实时接驳', '深圳机场', '时刻表', '上下车点', '票价与通告'] as const;

export default function PublicBusGuide() {
  const [tab, setTab] = useState<typeof tabs[number]>('时刻表');
  const [query, setQuery] = useState('');
  const [area, setArea] = useState('');
  const [pickup, setPickup] = useState(true);
  const [limit, setLimit] = useState(20);
  const search = query.trim().normalize('NFKC').toLowerCase();
  const results = stations.data.filter(row => row.pickup === pickup && (!area || row.area === area)
    && `${row.area} ${row.name}`.normalize('NFKC').toLowerCase().includes(search));
  return <div className="flex min-h-0 flex-1 flex-col bg-slate-50">
    <div className="grid shrink-0 grid-cols-5 border-b border-slate-200 bg-white p-1">
      {tabs.map(name => <button key={name} type="button" aria-pressed={name === tab} onClick={() => setTab(name)}
        className="min-h-11 rounded-xl text-xs font-semibold text-slate-600 aria-pressed:bg-teal-50 aria-pressed:text-teal-900 sm:text-sm">{name}</button>)}
    </div>
    <div key={tab} className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
      <div className="mx-auto max-w-4xl space-y-3 px-3 py-4 sm:px-6">
        {tab === '实时接驳' && <LiveTransit />}
        {tab === '深圳机场' && <AirportTransit />}
        {tab === '时刻表' && <>
          <div className="flex items-center justify-between"><h3 className="font-bold">环岛中港通 · 跨境巴士</h3>
            <a {...external} className={link} href={schedules.url}>官网目录<ExternalLink size={14} /></a></div>
          <p className="text-xs leading-5 text-slate-600">选择地区查看运营商原图。月份是官网标注的版本，不代表当天有车。</p>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
            {schedules.data.map(row => <a key={row.id} {...external} href={`https://www.tilchinalink.com/schedule_detail.php?id=${row.id}&lang=sc`}
              className="flex flex-col justify-between gap-2 rounded-xl border border-slate-200 bg-white p-3 hover:border-teal-500">
              <strong className="text-sm leading-5">{row.name}</strong><span className="flex items-center justify-between text-xs tabular-nums text-teal-800">{row.month} 版<ExternalLink size={14} /></span>
            </a>)}
          </div>
          <a {...external} href="https://www.baiyunairport.com/" className={link}>广州白云机场官网 · 查询地面交通<ExternalLink size={14} /></a>
        </>}
        {tab === '上下车点' && <>
          <div className="sticky top-0 z-10 space-y-2 bg-slate-50 pb-2">
            <div className="flex items-center gap-2">
              <select aria-label="跨境站点地区" value={area} onChange={e => { setArea(e.target.value); setLimit(20); }} className="min-w-0 flex-1 rounded-lg border bg-white p-2 text-sm">
                <option value="">全部地区</option>{areas.map(a => <option key={a}>{a}</option>)}
              </select>
              {[true, false].map(role => <button type="button" key={String(role)} aria-pressed={role === pickup} onClick={() => { setPickup(role); setLimit(20); }} className="min-h-10 rounded-lg border bg-white px-3 text-sm aria-pressed:bg-teal-800 aria-pressed:text-white">{role ? '上车' : '下车'}</button>)}
            </div>
            <label className="flex items-center gap-2 rounded-xl border bg-white px-3"><Search size={16} />
              <input type="search" aria-label="搜索跨境站点" placeholder="输入地区或站名" value={query} onChange={e => { setQuery(e.target.value); setLimit(20); }} className="min-w-0 flex-1 py-2" />
            </label>
            <div className="flex items-center justify-between text-xs text-slate-600"><span aria-live="polite">环岛中港通 · {results.length} 条记录</span><a {...external} className={link} href={stations.url}>官方地址指引<ExternalLink size={14} /></a></div>
          </div>
          <p className="text-xs text-slate-600">站点目录不代表任意两站间有直达车。</p>
          {!results.length && <p className="py-4 text-center text-sm">没有匹配站点，请换地区或切换上下车方向。</p>}
          <ul className="divide-y divide-slate-100 rounded-xl bg-white px-3">{results.slice(0, limit).map((row, i) => <li key={i} className="flex items-center justify-between gap-2 py-3 text-sm"><span>{row.name}</span><span className="max-w-[40%] text-right text-xs text-teal-800">{row.area}</span></li>)}</ul>
          {results.length > limit && <button type="button" className="min-h-11 w-full rounded-xl bg-white text-sm text-teal-800" onClick={() => setLimit(limit + 20)}>再看 20 条</button>}
        </>}
        {tab === '票价与通告' && <>
          <article className={card}>
            <h3 className="font-bold">港珠澳大桥 · 口岸穿梭巴士</h3>
            <div className="my-3 grid grid-cols-3 divide-x rounded-xl bg-teal-50 py-3 text-center text-xs text-teal-900">{['繁忙', '非繁忙', '深宵'].map((name, i) => <div key={name}>{name}<strong className="mt-1 block text-sm">{bridge.data.minutes[i]} 分钟</strong></div>)}</div>
            {bridge.data.fares.map(row => <p className="my-1 text-sm" key={row.name}>{row.name} · 日间 HK${row.day} / 夜间 HK${row.night}</p>)}
            <p className="mb-2 text-xs leading-5 text-slate-600">全天服务，以上为参考间隔及正价。夜间为 00:00–05:59。</p>
            <a {...external} className={link} href={bridge.url}>大桥官网 · 票价及优惠条件<ExternalLink size={14} /></a>
          </article>
          <article className={card}><h3 className="font-bold">广州 → 香港市区 · 单程</h3>
            <p className="my-2 text-sm">广东中旅参考价 <strong className="text-lg text-teal-800">¥{ticket.data.cny} 起</strong></p>
            <a {...external} className={link} href={ticket.url}>查看可选日期和乘车点<ExternalLink size={14} /></a>
          </article>
          <article className={card}><h3 className="mb-2 font-bold">环岛中港通 · 运营公告</h3>
            {notices.data.map(row => <a key={row.id} {...external} className="flex items-center justify-between gap-3 border-t py-3 text-sm" href={`https://www.tilchinalink.com/news.php?id=${row.id}&lang=sc`}><span><time className="block text-xs text-slate-500">{row.date}</time>{row.name}</span><ExternalLink className="shrink-0" size={14} /></a>)}
          </article>
        </>}
      </div>
    </div>
  </div>;
}
