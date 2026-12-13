import { useEffect, useId, useMemo, useRef, useState, type FormEvent } from 'react';
import { ArrowDownUp, Bus, LocateFixed, MapPin, Route, X } from 'lucide-react';
import { planBusJourneys, type BusJourney } from '@/lib/bus-journey';
import { describeBusChoice, findBusPlaces, resolveBusPlace, type BusPlace } from '@/lib/bus-journey-places';
import type { BusLine } from '@/types/bus';

type FieldValue = { text: string; place?: BusPlace };
type End = 'origin' | 'destination';
const fieldLabels = { origin: '出发地', destination: '目的地' };
const emptyField: FieldValue = { text: '' };
const focusClass = 'focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-600';

function PlaceField({ label, value, options, onInput, onPick, active, onActive }: {
  label: string; value: FieldValue; options: BusPlace[]; onInput: (text: string) => void;
  onPick: (place: BusPlace) => void; active: boolean; onActive: (open: boolean) => void;
}) {
  const id = useId();
  const [cursor, setCursor] = useState(-1);
  const show = active && options.length > 0;
  return (
    <div onBlur={(event) => {
      // Keep the clicked control in place until its click or focus handler runs.
      if (!event.currentTarget.closest('form')?.contains(event.relatedTarget)) onActive(false);
    }}>
      <label htmlFor={id} className="mb-1 block text-xs font-semibold text-stone-700">{label}</label>
      <div className="flex items-center gap-2 rounded-xl border border-stone-200 bg-white px-3 focus-within:border-sky-500 focus-within:ring-2 focus-within:ring-sky-100">
        <MapPin aria-hidden="true" className="h-4 w-4 shrink-0 text-sky-700" />
        <input
          role="combobox" id={id} type="text" value={value.text} autoComplete="off" maxLength={80}
          aria-autocomplete="list" aria-expanded={show} aria-controls={show ? `${id}-options` : undefined}
          aria-activedescendant={show && options[cursor] ? `${id}-${cursor}` : undefined}
          placeholder="城市、区县、地标或站点" className="h-11 w-full min-w-0 border-none bg-transparent text-base text-stone-900 outline-none sm:text-sm"
          onFocus={() => { setCursor(-1); onActive(true); }}
          onChange={(event) => { setCursor(-1); onInput(event.target.value); onActive(true); }}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.keyCode === 229) return;
            if (event.key === 'Escape' && active) {
              event.preventDefault(); event.stopPropagation(); onActive(false); setCursor(-1);
            } else if (options.length && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
              event.preventDefault(); onActive(true);
              setCursor((index) => event.key === 'ArrowDown' ? (index + 1) % options.length : (index <= 0 ? options.length - 1 : index - 1));
            } else if (show && event.key === 'Enter' && options[cursor]) {
              event.preventDefault(); onPick(options[cursor]); setCursor(-1);
            }
          }}
        />
        {value.text && <button type="button" aria-label={`清除${label}`} onClick={() => { onInput(''); document.getElementById(id)?.focus(); }} className={`-mr-2 grid h-10 w-10 shrink-0 place-items-center rounded-lg text-stone-500 hover:bg-stone-100 ${focusClass}`}><X className="h-4 w-4" /></button>}
      </div>
      {show && <ul id={`${id}-options`} role="listbox" aria-label={`${label}建议`} className="mt-1 max-h-36 overflow-y-auto rounded-xl border border-sky-100 bg-white p-1 shadow-sm">
        {options.map((place, index) => <li key={place.id} id={`${id}-${index}`} role="option" aria-selected={index === cursor}
          className={`cursor-pointer rounded-lg px-2.5 py-2 text-sm text-stone-800 hover:bg-sky-50 ${index === cursor ? 'bg-sky-100' : ''}`}
          onMouseDown={(event) => event.preventDefault()} onClick={() => { onPick(place); setCursor(-1); }}>
          <span className="font-medium">{place.name}</span>
          <span className="ml-2 text-xs text-stone-500">{describeBusChoice(place, options)}</span>
        </li>)}
      </ul>}
      {value.place && <p className="mt-1 text-xs text-stone-500">{[value.place.context, value.place.kind === 'city' || value.place.kind === 'area' ? '按区域参考位置估算' : '', value.place.external ? '© OpenStreetMap 贡献者' : ''].filter(Boolean).join(' · ')}</p>}
    </div>
  );
}

function formatDistance(meters: number) {
  return meters < 50 ? '不足 50 米' : meters < 1000 ? `约 ${Math.round(meters / 50) * 50} 米` : `约 ${(meters / 1000).toFixed(1)} 公里`;
}

export function BusJourneyPanel({ lines, ready, loadError, retry, places, loadingCatalog, catalogIncomplete, retryCatalog, initialDestination, selected, onPreview, onClose }: {
  lines: readonly BusLine[]; ready: boolean; loadError: boolean; retry: () => void; places: BusPlace[];
  loadingCatalog: boolean; catalogIncomplete: boolean; retryCatalog: () => void;
  initialDestination?: BusPlace;
  selected: BusJourney | null; onPreview: (journey: BusJourney | null, destination?: BusPlace) => void; onClose: () => void;
}) {
  const [values, setValues] = useState<Record<End, FieldValue>>(() => ({
    origin: emptyField,
    destination: initialDestination ? { text: initialDestination.name, place: initialDestination } : emptyField,
  }));
  const [active, setActive] = useState<End | null>(null);
  const [choices, setChoices] = useState<{ field: End; places: BusPlace[] } | null>(null);
  const [result, setResult] = useState<{ routes: BusJourney[]; origin: BusPlace; destination: BusPlace } | null>(null);
  const [status, setStatus] = useState('');
  const [busy, setBusy] = useState(false);
  const requestRef = useRef<AbortController | null>(null);
  const feedback = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (status && !busy && window.matchMedia('(max-width: 639px)').matches) {
      feedback.current?.scrollIntoView({ block: 'start' });
    }
  }, [status, busy, result, choices]);
  const suggestions = useMemo(() => active && !values[active].place
    ? (values[active].text.trim() ? findBusPlaces(places, values[active].text) : places.filter((p) => p.kind === 'city').slice(0, 6)) : [], [active, places, values]);
  useEffect(() => () => requestRef.current?.abort(), []);

  function resetResult() {
    requestRef.current?.abort();
    setBusy(false); setStatus(''); setChoices(null); setResult(null);
    if (selected) onPreview(null);
  }
  function pick(field: End, place: BusPlace) {
    resetResult();
    setValues((current) => ({ ...current, [field]: { text: place.name, place } }));
    setActive(null);
  }
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy || !ready || loadingCatalog) return;
    if (document.activeElement instanceof HTMLInputElement) document.activeElement.blur();
    setActive(null);
    setChoices(null);
    setResult(null);
    if (selected) onPreview(null);
    if (!values.origin.text.trim() || !values.destination.text.trim()) {
      setStatus('请输入或选择出发地和目的地。');
      return;
    }
    setBusy(true);
    setStatus('正在查找最接近的巴士线路…');
    const controller = new AbortController();
    requestRef.current = controller;
    try {
      const resolved = {} as Record<End, BusPlace>;
      for (const field of ['origin', 'destination'] as const) {
        const value = values[field];
        const next = value.place ? { type: 'found' as const, place: value.place }
          : await resolveBusPlace(places, value.text, controller.signal, fetch, !catalogIncomplete);
        if (controller.signal.aborted) return;
        if (next.type === 'choices') {
          setChoices({ field, places: next.places });
          setStatus(`请选择你指的${fieldLabels[field]}，再查询路线。`);
          return;
        }
        if (next.type === 'missing') {
          setStatus(catalogIncomplete ? `已加载的地点中找不到这个${fieldLabels[field]}。请重试加载地点，或选择其他站点。`
            : `找不到这个${fieldLabels[field]}。可以加上城市名，或换成附近地标。`);
          return;
        }
        resolved[field] = next.place;
        setValues((current) => ({ ...current, [field]: { text: next.place.name, place: next.place } }));
      }
      if (resolved.origin.id === resolved.destination.id) {
        setStatus('出发地和目的地相同，请换一个地点。');
        return;
      }
      const routes = planBusJourneys(lines, resolved.origin, resolved.destination);
      setResult({ routes, ...resolved });
      setStatus(routes.length ? `找到 ${routes.length} 个方案，按两端接近程度排序。` : '没有找到符合条件的巴士线路。试试附近城市或站点。');
    } catch {
      if (!controller.signal.aborted) setStatus('地点服务暂时不可用，请重试，或选择本地站点。');
    } finally {
      if (!controller.signal.aborted) { setBusy(false); requestRef.current = null; }
    }
  }

  return <section aria-label="巴士路线查询" className="flex h-full min-h-0 min-w-0 flex-col bg-[#f7fbfd]">
    <div className="flex shrink-0 items-center justify-between gap-2 border-b border-sky-100 px-4 py-2 sm:py-3">
      <h2 className="flex items-center gap-2 text-base font-semibold text-stone-950"><Route aria-hidden="true" className="h-5 w-5 text-sky-700" /> 巴士路线查询</h2>
      <button type="button" autoFocus aria-label="返回巴士线路浏览" onClick={onClose} className={`grid h-10 w-10 shrink-0 place-items-center rounded-xl text-stone-600 hover:bg-sky-100 ${focusClass}`}><X className="h-5 w-5" /></button>
    </div>
    <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 pb-5 pt-3">
      <form onSubmit={(event) => void submit(event)} className="space-y-2.5" aria-describedby="bus-journey-lookup-note">
        {(['origin', 'destination'] as const).map((field) => <div key={field}>
          {field === 'destination' && <div className="mb-1 flex justify-end">
            <button type="button" aria-label="交换出发地和目的地" onClick={() => {
              resetResult(); setActive(null); setValues(({ origin, destination }) => ({ origin: destination, destination: origin }));
            }} className={`inline-flex min-h-9 items-center gap-1.5 rounded-lg px-2 text-xs font-medium text-sky-800 hover:bg-sky-100 ${focusClass}`}><ArrowDownUp className="h-3.5 w-3.5" /> 交换起终点</button>
          </div>}
          <PlaceField label={fieldLabels[field]} value={values[field]} active={active === field} options={active === field ? suggestions : []}
            onActive={(open) => setActive((current) => open ? field : current === field ? null : current)}
            onInput={(text) => { resetResult(); setValues((current) => ({ ...current, [field]: { text } })); }} onPick={(place) => pick(field, place)} />
        </div>)}
        <button type="submit" disabled={!ready || busy || loadingCatalog} aria-label="查询巴士路线" className={`flex min-h-11 w-full items-center justify-center gap-2 rounded-xl bg-sky-700 px-3 text-sm font-semibold text-white hover:bg-sky-800 disabled:cursor-not-allowed disabled:bg-stone-400 ${focusClass}`}>
          <Bus className="h-4 w-4" /> {busy ? '查询中…' : loadingCatalog || (!ready && !loadError) ? '正在加载地点与线路…' : '查询路线'}
        </button>
        <p id="bus-journey-lookup-note" className="text-xs leading-relaxed text-stone-500">可选建议，也可直接输入。提交时，本地未收录的地名会通过 Photon 地名服务查找。</p>
      </form>
      {catalogIncomplete && !loadingCatalog && <p className="mt-3 text-sm text-stone-700">部分本地地点未加载，仅查询已收录地点。<button type="button" className="ml-2 py-2 font-semibold text-sky-800 underline" onClick={retryCatalog}>重试加载地点</button></p>}
      {loadError && !ready && <p className="mt-3 text-sm text-stone-700">巴士线路暂时无法加载。<button type="button" className="ml-2 py-2 font-semibold text-sky-800 underline" onClick={retry}>重试加载</button></p>}
      <p ref={feedback} role="status" className={status ? 'my-3 scroll-mt-3 text-sm leading-relaxed text-stone-700' : 'sr-only'}>{status}</p>
      {choices && <ul className="-mt-1 space-y-1" aria-label={`${fieldLabels[choices.field]}匹配结果`}>
        {choices.places.map((p) => <li key={p.id}><button type="button" onClick={() => pick(choices.field, p)} className={`w-full rounded-lg border border-sky-100 bg-white px-3 py-2.5 text-left text-sm text-sky-900 hover:bg-sky-50 ${focusClass}`}>
          {p.name}<span className="ml-2 text-xs text-stone-500">{describeBusChoice(p, choices.places)}</span>
        </button></li>)}
      </ul>}
      {result && result.routes.length > 0 && <div className="space-y-2.5">
        <p className="text-xs leading-relaxed text-stone-600">{result.origin.name} → {result.destination.name} · 距离为直线估算，出行前请核对线路及班次。</p>
        {result.routes.map((journey) => <article key={journey.id} data-bus-journey-result className="rounded-xl border border-sky-100 bg-white p-3 shadow-sm">
          <header className="mb-2 flex flex-wrap items-center justify-between gap-2">
            <h3 className="rounded-full bg-sky-100 px-2.5 py-0.5 text-xs font-semibold text-sky-900">{journey.legs.length === 1 ? '直达' : '换乘一次'}</h3>
            <button type="button" aria-pressed={selected?.id === journey.id} onClick={() => onPreview(selected?.id === journey.id ? null : journey, result.destination)} className={`inline-flex min-h-9 items-center gap-1 rounded-lg px-2 text-xs font-semibold text-sky-800 hover:bg-sky-50 ${focusClass}`}>
              <LocateFixed className="h-4 w-4" />{selected?.id === journey.id ? '取消地图显示' : '在地图查看'}
            </button>
          </header>
          <p className="mb-2 text-xs font-medium text-stone-600">离出发地 {formatDistance(journey.originMeters)} · 离目的地 {formatDistance(journey.destinationMeters)}</p>
          {journey.legs.map((leg, index) => <div key={leg.line.id}>
            {index > 0 && <p className="my-2 rounded-lg bg-amber-50 px-2 py-1.5 text-xs leading-relaxed text-amber-900">两换乘站相距 {formatDistance(journey.transferMeters)}。前往方式自行安排，班次衔接未核验。</p>}
            <p className="break-words text-sm font-semibold text-stone-900">{leg.line.name}</p>
            {leg.line.carrier && <p className="mt-0.5 text-xs text-stone-500">{leg.line.carrier}</p>}
            <p className="mt-0.5 break-words text-xs leading-relaxed text-stone-700"><strong>上车</strong> {leg.board.name}<br /><strong>下车</strong> {leg.alight.name}</p>
          </div>)}
        </article>)}
      </div>}
    </div>
  </section>;
}
