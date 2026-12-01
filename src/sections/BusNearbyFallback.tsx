import { useEffect, useMemo, useRef, useState } from 'react';
import { isNearbyBusDestination, planBusJourneys, type BusJourney } from '@/lib/bus-journey';
import { describeBusChoice, resolveBusPlace, type BusPlace } from '@/lib/bus-journey-places';
import { busLineIdentity } from '@/lib/bus-line-details';
import type { BusLine } from '@/types/bus';

export type BusNearbyPreview = { destination: BusPlace; journey?: BusJourney };
const distance = (meters: number) => meters < 1000 ? `${Math.round(meters)} 米` : `${(meters / 1000).toFixed(1)} 公里`;
const cityKey = (name: string) => name.trim().replace(/市$/u, '');

export function BusNearbyFallback({ query, places, lines, origins, incomplete, onPreview }: {
  query: string; places: readonly BusPlace[]; lines: readonly BusLine[]; origins: readonly string[];
  incomplete: boolean; onPreview: (preview: BusNearbyPreview) => void;
}) {
  const [choices, setChoices] = useState<BusPlace[]>([]);
  const [destination, setDestination] = useState<BusPlace | null>(null);
  const [status, setStatus] = useState('');
  const [busy, setBusy] = useState(false);
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);

  const search = async () => {
    const controller = new AbortController();
    request.current?.abort();
    request.current = controller;
    setChoices([]);
    setBusy(true);
    setStatus('正在定位目的地…');
    try {
      const resolved = await resolveBusPlace(places, query, controller.signal);
      if (controller.signal.aborted) return;
      if (resolved.type === 'found') {
        choose(resolved.place);
      } else if (resolved.type === 'choices') {
        setChoices(resolved.places);
        setStatus('请选择具体地点。');
      } else {
        setStatus('未找到可确认的坐标。请补充城市、区县或完整地名后再试。');
      }
    } catch {
      if (!controller.signal.aborted) setStatus('地名定位服务暂不可用，请稍后重试。');
    } finally {
      if (!controller.signal.aborted) setBusy(false);
    }
  };
  function choose(place: BusPlace) {
    setDestination(place);
    setStatus('');
    onPreview({ destination: place });
  }

  const plans = useMemo(() => {
    if (!destination || !isNearbyBusDestination(destination) || !origins.length) return [];
    const byId = new Map<string, BusJourney>();
    const rank = (a: BusJourney, b: BusJourney) => a.legs.length - b.legs.length || a.destinationMeters - b.destinationMeters || a.transferMeters - b.transferMeters;
    for (const city of origins) {
      const origin = places.find((place) => place.kind === 'city' && cityKey(place.name) === cityKey(city));
      if (!origin) continue;
      for (const journey of planBusJourneys(lines, origin, destination, { nearbyFromCity: city })) {
        const old = byId.get(journey.id);
        if (!old || rank(journey, old) < 0) byId.set(journey.id, journey);
      }
    }
    return [...byId.values()].sort(rank).slice(0, 4);
  }, [destination, lines, origins, places]);

  return <section aria-label="定位与附近巴士站" className="space-y-2 rounded-xl border border-sky-200 bg-sky-50 p-2.5 text-xs text-stone-700">
    <p className="font-semibold text-sky-900">找不到经过线路？试试附近下车站</p>
    {!destination && !choices.length && <button type="button" disabled={busy || query.trim().length < 2} onClick={() => void search()} className="rounded-lg bg-sky-700 px-2.5 py-2 font-semibold text-white disabled:opacity-60">定位目的地并查近站</button>}
    {status && <p role="status">{status}</p>}
    {choices.length > 0 && <ul className="space-y-1" aria-label="目的地定位候选">{choices.map((place) => <li key={place.id}>
      <button type="button" aria-pressed={destination?.id === place.id} onClick={() => choose(place)} className="w-full rounded-lg border border-sky-100 bg-white p-2 text-left hover:border-sky-500 aria-pressed:border-sky-600"><strong>{place.name}</strong> · {describeBusChoice(place, choices)}</button>
    </li>)}</ul>}
    {destination && <>
      <p><strong>{destination.name}</strong> · {destination.lat.toFixed(5)}, {destination.lng.toFixed(5)}{destination.kind === 'city' || destination.kind === 'area' ? ' · 区域参考位置' : ''}{destination.external ? ' · © OpenStreetMap 贡献者' : ''}</p>
      <button type="button" className="font-semibold text-sky-800 underline" onClick={() => onPreview({ destination })}>在地图定位目的地</button>
      {!isNearbyBusDestination(destination) ? <p>已定位；仅对广东及周边尝试查找巴士近站。</p>
        : !origins.length ? <p>请在上方勾选具体出发城市，再查附近下车站。</p>
        : !plans.length ? <p>当前已加载线路中，没有找到距目的地 25 公里内的可达下车站。</p>
        : <p>优先直达，再考虑一次换乘。末段与换乘均为直线示意，需自行安排；实际道路及班次请另行核对。</p>}
      {incomplete && <p>部分线路未加载，以下只基于现有数据。</p>}
      {plans.map((journey) => <article key={journey.id} className="space-y-1 rounded-lg border border-sky-100 bg-white p-2" data-bus-nearby-result>
        <p><strong>{journey.legs.length === 1 ? '一趟巴士' : '换乘一次'}</strong> · 末段直线 {distance(journey.destinationMeters)}</p>
        {journey.legs.map(({ line, board, alight }, index) => <div key={line.id}>
          {index > 0 && <p className="my-1 text-amber-800">换乘两站直线 {distance(journey.transferMeters)}，自行衔接</p>}
          <p className="font-medium">{line.name} · {busLineIdentity(line).channel}</p>
          <p>{line.originCity && <strong>{line.originCity} · </strong>}{board.name} 上车 → {alight.name} 下车</p>
        </div>)}
        <button type="button" className="py-1 font-semibold text-sky-800 underline" onClick={() => onPreview({ destination, journey })}>在地图看线路与末段</button>
      </article>)}
    </>}
  </section>;
}
