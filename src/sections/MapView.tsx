import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';
import './MapToolbar.css';
import { ArrowUpRight, Bus, Map, MapPinned, RefreshCw, X } from 'lucide-react';
import { useMapTours, type MapTourLocation } from '@/hooks/use-map-tours';
import { useBusRoutes } from '@/hooks/use-bus-routes';
import { useBusLines } from '@/hooks/use-bus-lines';
import { useUserCity } from '@/hooks/use-user-city';
import { useTourDetail } from '@/hooks/use-tour-detail';
import { TourDetailModal } from './TourDetailModal';
import { BusJourneyPanel } from './BusJourneyPanel';
import { BusLineDetails } from './BusLineDetails';
import { BusLineResults } from './BusLineResults';
import { BusNearbyFallback, type BusNearbyPreview } from './BusNearbyFallback';
import { BusNetworkDiagram } from './BusNetworkDiagram';
import { busLineIdentity, formatBusFare } from '@/lib/bus-line-details';
import { buildBusPlaces, type BusPlace } from '@/lib/bus-journey-places';
import type { BusJourney } from '@/lib/bus-journey';
import { gcj02ToWgs84, MAP_TILE_PROVIDERS, wgs84ToGcj02, type MapTileProvider } from '@/lib/map-tile-pool';
import { busPointForProvider, wgs84PointForProvider } from '@/lib/bus-route-geometry';
import { busLineOpacity, busLineWeight, busMapLevel, busThroughPaneOpacity, hasVisibleBusStop, matchesBusCities, isBusMapPoint, limitBusMapRoutes, limitBusMapStops, type BusScreenSegment } from '@/lib/bus-map-layer';
import { buildBusHeatPoints } from '@/lib/bus-heatmap';
import { mountBusHeatmap } from '@/lib/bus-heatmap-layer';
import type { BusLine, BusLineStop, BusOriginCity, BusRoute } from '@/types/bus';
import type { TourSummary } from '@/types/tour';

const normalizeBusDestination = (value: string) => value.normalize('NFKC').toLowerCase().replace(/\s+/gu, '');
const matchesBusArrival = (query: string, ...labels: (string | undefined)[]) =>
  !query || labels.some((label) => label && normalizeBusDestination(label).includes(query));

const DEFAULT_CENTER: L.LatLngExpression = [23.5, 113.5];
const DEFAULT_ZOOM = 5;
const EMPTY_ORIGIN_SELECTION: string[] = [];
const MAP_MAX_ZOOM = 19;
const FULL_DETAIL_ZOOM = 11;
interface MapViewProps {
  expanded: boolean;
  onExpandedChange: (expanded: boolean) => void;
  embedded?: boolean;
}

function pointForProvider(place: MapTourLocation, provider: MapTileProvider): L.LatLngExpression {
  if (provider.coordinateSystem === 'gcj02' && isWithinChinaCoverage(place)) {
    return wgs84ToGcj02(place.latitude, place.longitude);
  }
  return [place.latitude, place.longitude];
}

function buildBusLineGeometry(line: BusLine, provider: MapTileProvider) {
  const convert = line.coordinateSystem === 'wgs84' ? wgs84PointForProvider : busPointForProvider;
  const points = line.stops.map((stop) => isBusMapPoint(stop) ? convert(stop, provider) : null);
  const pairs = line.segments?.length ? line.segments : points.slice(1).map((_, index) => [index, index + 1]);
  const segments = pairs.flatMap(([from, to]) => {
    const start = points[from];
    const end = points[to];
    if (!start || !end || (start[0] === end[0] && start[1] === end[1])) return [];
    return [{ from, to, path: [start, end] }];
  });
  const bounds = L.latLngBounds(points.filter(point => point !== null));
  return { points, segments, bounds, paths: segments.map(({ path }) => path) };
}

function isWithinChinaCoverage(place: MapTourLocation) {
  return place.longitude >= 73 && place.longitude <= 135 && place.latitude >= 18 && place.latitude <= 54;
}

function placePrecisionLabel(place: Pick<MapTourLocation, 'level' | 'locality' | 'coordinateSource' | 'confidence' | 'precision'>) {
  const levelLabel = place.level === 'town' ? '镇/街道' : place.level === 'poi' ? '景区/地点' : place.level === 'city' ? '城市范围' : place.level === 'region' ? '区域范围' : place.level === 'country' ? '国家范围' : '';
  const sourceLabel = place.coordinateSource === 'osm'
    ? 'OSM POI'
    : place.coordinateSource === 'fallback'
    ? ''
    : place.coordinateSource === 'inferred' && place.confidence === 'low'
      ? '推断位置'
      : '';
  const precisionLabel = place.precision === 'approximate' ? '模糊定位' : '';
  return [place.locality, levelLabel, precisionLabel, sourceLabel].filter(Boolean).join(' · ');
}

function placeAddressLabel(place: Pick<MapTourLocation, 'address'>) {
  const address = place.address;
  if (!address) return '';
  return address.formatted || [
    address.province,
    address.city,
    address.district,
    address.locality,
    address.street,
    address.houseNumber,
  ].filter(Boolean).join(' · ');
}

type MarkerCandidate = {
  place: MapTourLocation;
  point: L.LatLngExpression;
  pixel: L.Point;
};

function fanOutMarkerPixels(candidates: MarkerCandidate[]) {
  const center = candidates.reduce(
    (sum, candidate) => new L.Point(sum.x + candidate.pixel.x, sum.y + candidate.pixel.y),
    new L.Point(0, 0),
  );
  center.x /= candidates.length;
  center.y /= candidates.length;
  const radius = candidates.length === 2 ? 18 : Math.min(72, Math.max(20, candidates.length * 8));
  const startAngle = candidates.length === 2 ? 0 : -Math.PI / 2;

  return [...candidates]
    .sort((left, right) => left.place.placeId.localeCompare(right.place.placeId))
    .map((candidate, index) => {
      const angle = startAngle + (index * Math.PI * 2) / candidates.length;
      return {
        ...candidate,
        pixel: new L.Point(center.x + Math.cos(angle) * radius, center.y + Math.sin(angle) * radius),
      };
    });
}

function markerCollisionRadius(zoom: number) {
  // Keep the overview readable without collapsing an entire destination area
  // into one marker. Clusters remain selectable and full detail still unfolds
  // at FULL_DETAIL_ZOOM.
  if (zoom < 6) return 24;
  if (zoom < 8) return 22;
  return 14;
}

function maxIndependentMarkers(zoom: number) {
  if (zoom >= FULL_DETAIL_ZOOM) return Number.POSITIVE_INFINITY;
  return zoom >= 8 ? 12 : 8;
}

function MapTourCard({ tour, onClick }: { tour: TourSummary; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="group w-full rounded-2xl border border-stone-200 bg-white p-3 text-left shadow-sm transition hover:border-orange-300 hover:shadow-md"
      aria-label={`查看线路：${tour.title}`}
    >
      <div className="flex items-start gap-3">
        <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-orange-50 text-orange-600">
          <MapPinned className="h-4 w-4" />
        </div>
        <div className="min-w-0 flex-1">
          <p className="line-clamp-2 text-sm font-semibold leading-5 text-stone-900 group-hover:text-orange-700">{tour.title}</p>
          <p className="mt-1 truncate text-xs text-stone-500">{tour.source} · {tour.duration}天 · {tour.departureDate || '班期待确认'}</p>
        </div>
        <ArrowUpRight className="mt-0.5 h-4 w-4 shrink-0 text-stone-400 transition group-hover:text-orange-600" />
      </div>
      <div className="mt-3 flex items-end justify-between border-t border-stone-100 pt-2.5">
        <span className="text-xs text-stone-400">参考价格</span>
        <span className="text-base font-semibold text-stone-950">¥{tour.price.toLocaleString()}</span>
      </div>
    </button>
  );
}

function PlaceToursPanel({
  place,
  tours,
  loading,
  error,
  onTourClick,
  onClose,
  onRetry,
  onLoadMore,
  hasMore,
  expanded,
}: {
  place: MapTourLocation | null;
  tours: TourSummary[];
  loading: boolean;
  error: string | null;
  onTourClick: (tour: TourSummary) => void;
  onClose: () => void;
  onRetry: () => void;
  onLoadMore: () => void;
  hasMore: boolean;
  expanded: boolean;
}) {
  if (!place) return null;

  return (
    <aside
      className={expanded
        ? 'absolute inset-x-3 bottom-3 z-[1001] max-h-[45%] overflow-y-auto rounded-2xl border border-stone-200/90 bg-white/95 p-3 shadow-xl backdrop-blur sm:inset-x-auto sm:right-4 sm:top-4 sm:bottom-4 sm:w-[min(360px,38%)] sm:max-h-none'
        : 'absolute inset-x-3 bottom-3 z-[1001] max-h-[72%] overflow-y-auto rounded-2xl border border-stone-200/90 bg-white/95 p-3 shadow-xl backdrop-blur sm:bottom-4 sm:left-auto sm:right-4 sm:w-[min(280px,calc(100%_-_1.5rem))] sm:max-h-[calc(100%-2rem)]'}
      aria-label={`${place.name}旅行团`}
    >
      <div className="flex items-start justify-between gap-3 px-1 pb-2">
        <div className="min-w-0">
          <p className="text-[11px] font-medium uppercase tracking-[0.16em] text-orange-600">地点线路</p>
          <h3 className="mt-0.5 truncate text-base font-semibold text-stone-950">{place.label || place.name}</h3>
          <p className="mt-0.5 text-xs text-stone-500">{placePrecisionLabel(place)} · {place.tourCount} 条线路 · 点击卡片查看详情</p>
          {placeAddressLabel(place) && <p className="mt-1 line-clamp-2 text-[11px] leading-4 text-stone-400">{placeAddressLabel(place)}</p>}
          {place.coordinateSource === 'osm' && <p className="mt-1 text-[10px] text-stone-400">地点数据：OpenStreetMap contributors</p>}
        </div>
        <button type="button" onClick={onClose} aria-label="关闭地点线路" className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-stone-500 hover:bg-stone-100 hover:text-stone-900">
          <X className="h-4 w-4" />
        </button>
      </div>

      {loading && tours.length === 0 ? (
        <p className="px-1 py-5 text-sm text-stone-500">正在加载地点线路...</p>
      ) : error && tours.length === 0 ? (
        <div className="px-1 py-4 text-sm text-stone-500">
          <p>线路数据暂时不可用。</p>
          <button type="button" onClick={onRetry} className="mt-2 inline-flex items-center gap-1 text-orange-700 hover:text-orange-800"><RefreshCw className="h-3.5 w-3.5" /> 重试</button>
        </div>
      ) : tours.length === 0 ? (
        <p className="px-1 py-5 text-sm text-stone-500">这个地点暂时没有可展示的旅行团。</p>
      ) : (
        <div className="space-y-2">
          {error && <div className="rounded-xl bg-orange-50 px-3 py-2 text-xs text-orange-800">已显示前 {tours.length} 条线路，剩余线路加载失败。<button type="button" onClick={onRetry} className="ml-1 font-medium underline underline-offset-2">重试</button></div>}
          {tours.map((tour) => <MapTourCard key={tour.id} tour={tour} onClick={() => onTourClick(tour)} />)}
          {hasMore && <button type="button" onClick={onLoadMore} disabled={loading} className="flex w-full items-center justify-center rounded-xl border border-stone-200 px-3 py-2 text-xs font-medium text-stone-600 transition hover:border-orange-300 hover:text-orange-700 disabled:cursor-wait disabled:opacity-60">{loading ? '正在加载更多线路...' : `加载更多线路（剩余 ${Math.max(0, place.tourCount - tours.length)} 条）`}</button>}
        </div>
      )}
    </aside>
  );
}

function PlaceClusterPanel({
  places,
  expanded,
  onSelect,
  onClose,
}: {
  places: MapTourLocation[];
  expanded: boolean;
  onSelect: (place: MapTourLocation) => void;
  onClose: () => void;
}) {
  if (places.length === 0) return null;
  const sortedPlaces = [...places].sort((left, right) => right.tourCount - left.tourCount || (left.label || left.name).localeCompare(right.label || right.name));

  return (
    <aside
      className={expanded
        ? 'absolute inset-x-3 bottom-3 z-[1001] max-h-[55%] overflow-y-auto rounded-2xl border border-stone-200/90 bg-white/95 p-3 shadow-xl backdrop-blur sm:inset-x-auto sm:right-4 sm:top-4 sm:bottom-4 sm:w-[min(360px,38%)] sm:max-h-none'
        : 'absolute inset-x-3 bottom-3 z-[1001] max-h-[72%] overflow-y-auto rounded-2xl border border-stone-200/90 bg-white/95 p-3 shadow-xl backdrop-blur sm:bottom-4 sm:left-auto sm:right-4 sm:w-[min(280px,calc(100%_-_1.5rem))] sm:max-h-[calc(100%-2rem)]'}
      aria-label="相近地点"
    >
      <div className="flex items-start justify-between gap-3 px-1 pb-2">
        <div className="min-w-0">
          <p className="text-[11px] font-medium uppercase tracking-[0.16em] text-orange-600">相近地点</p>
          <h3 className="mt-0.5 text-base font-semibold text-stone-950">选择具体地点</h3>
          <p className="mt-0.5 text-xs text-stone-500">地图点位较密，先从这里选择目的地</p>
        </div>
        <button type="button" onClick={onClose} aria-label="关闭相近地点" className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-stone-500 hover:bg-stone-100 hover:text-stone-900">
          <X className="h-4 w-4" />
        </button>
      </div>
      <div className="space-y-1.5">
        {sortedPlaces.map((place) => (
          <button
            key={place.placeId}
            type="button"
            onClick={() => onSelect(place)}
            className="flex w-full items-center justify-between gap-3 rounded-xl border border-stone-200 bg-white px-3 py-2 text-left transition-colors hover:border-orange-300 hover:bg-orange-50/60"
          >
            <span className="min-w-0">
              <span className="block truncate text-sm font-medium text-stone-800">{place.label || place.name}</span>
              <span className="mt-0.5 block truncate text-[11px] text-stone-400">{placePrecisionLabel(place)}</span>
            </span>
            <span className="shrink-0 text-xs text-stone-400">{place.tourCount} 条线路</span>
          </button>
        ))}
      </div>
    </aside>
  );
}

type BusStopSelection = {
  name: string;
  lat: number;
  lng: number;
  coordinateSystem: BusLine['coordinateSystem'];
  precision?: BusLineStop['precision'];
  adcode?: string;
  catalog?: { county: string; role: BusLineStop['role'] };
};

function BusRoutePanel({
  origins,
  routes,
  detailLines,
  prioritizeLines,
  query, onQueryChange, stationMatches, nearbyFallback,
  originCities,
  selectedOrigins,
  destinationCities, selectedDestinations, onToggleDestination, onClearDestinations,
  myCity,
  onToggleOrigin,
  onSelectAllOrigins,
  onUseMyCity,
  selectedRoute,
  onSelect,
  onSelectLine,
  onSelectStop,
  onClose,
  expanded,
}: {
  origins: BusOriginCity[];
  routes: BusRoute[];
  detailLines: BusLine[];
  prioritizeLines: boolean;
  query: string;
  onQueryChange: (query: string) => void;
  stationMatches: BusStopSelection[];
  nearbyFallback?: React.ReactNode;
  /** 全部可选出发地（城市名，已去重排序） */
  originCities: string[];
  /** 当前勾选的出发地；空集表示不筛选 */
  selectedOrigins: string[];
  destinationCities: string[];
  selectedDestinations: string[];
  onToggleDestination: (city: string) => void;
  onClearDestinations: () => void;
  /** IP 定位到的城市（已匹配成数据里的 XX市）；null 表示没定位到 */
  myCity: string | null;
  onToggleOrigin: (city: string) => void;
  onSelectAllOrigins: () => void;
  onUseMyCity: () => void;
  selectedRoute: BusRoute | null;
  onSelect: (route: BusRoute | null) => void;
  onSelectLine: (line: BusLine) => void;
  onSelectStop: (stop: BusStopSelection) => void;
  onClose: () => void;
  expanded: boolean;
}) {
  const trimmedQuery = normalizeBusDestination(query);
  const [draftQuery, setDraftQuery] = useState(query);
  const composingQuery = useRef(false);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
  const [tall, setTall] = useState(false);
  const dragStart = useRef<number | null>(null);
  const [cityFilter, setCityFilter] = useState('');
  const showCity = (city: string) => city.includes(cityFilter.trim());
  const resultsRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (resultsRef.current) resultsRef.current.scrollTop = 0;
  }, [trimmedQuery, selectedRoute, selectedOrigins, selectedDestinations]);
  const selectRoute = (route: BusRoute) => {
    setCollapsed(false);
    onSelect(route);
  };
  const hasDraft = normalizeBusDestination(draftQuery) !== trimmedQuery;
  // 注意：文件顶部从 lucide-react 引入了 Map 图标，这里不能用 `new Map()`
  // （会解析成图标组件）。城市索引按 cityId 存成普通对象即可。
  const originById = useMemo(() => {
    const index: Record<number, BusOriginCity> = {};
    origins.forEach((origin) => {
      index[origin.cityId] = origin;
    });
    return index;
  }, [origins]);
  const selectedOrigin = selectedRoute ? originById[selectedRoute.originCityId] : undefined;
  const grouped = useMemo(
    () => origins.map((origin) => ({
      origin,
      routes: routes.filter((route) => route.originCityId === origin.cityId),
    })).filter(({ routes }) => routes.length > 0),
    [origins, routes],
  );
  const crossBorderCount = useMemo(
    () => routes.filter((route) => route.destination.provinceCode !== '44').length,
    [routes],
  );
  const crossBorderNames = useMemo(
    () => [...new Set(routes
      .filter((route) => route.destination.provinceCode !== '44')
      .map((route) => route.destination.name))],
    [routes],
  );
  const selectedCrossBorder = selectedRoute ? selectedRoute.destination.provinceCode !== '44' : false;

  const renderLineList = () => (
    <BusLineResults
      key={JSON.stringify([trimmedQuery, selectedOrigins, selectedDestinations])}
      lines={detailLines}
      query={trimmedQuery}
      onSelect={onSelectLine}
    />
  );

  return (
    <aside
      className={expanded
        ? `absolute inset-x-2 bottom-2 z-[1001] flex ${collapsed ? 'h-16' : tall ? 'h-[86%]' : 'h-[56%]'} flex-col overflow-hidden rounded-2xl border border-stone-200/90 bg-white shadow-xl sm:inset-x-auto sm:right-4 sm:top-4 sm:bottom-4 sm:h-auto sm:w-[min(360px,38%)]`
        : 'absolute inset-x-3 bottom-3 z-[1001] flex max-h-[72%] flex-col overflow-hidden rounded-2xl border border-stone-200/90 bg-white/95 shadow-xl backdrop-blur sm:bottom-4 sm:left-auto sm:right-4 sm:w-[min(280px,calc(100%_-_1.5rem))] sm:max-h-[calc(100%-2rem)]'}
      data-bus-panel
      aria-label={selectedRoute ? `站点巴士线路：${selectedRoute.destination.name}` : '站点巴士线路列表'}
    >
      {expanded && <button type="button" aria-label={collapsed ? '展开面板' : tall ? '恢复半屏' : '放大面板'}
        className="flex h-4 shrink-0 touch-none items-center justify-center sm:hidden"
        onPointerDown={e => { dragStart.current = e.clientY; e.currentTarget.setPointerCapture(e.pointerId); }}
        onPointerCancel={() => { dragStart.current = null; }}
        onPointerUp={e => {
          if (dragStart.current === null) return;
          const delta = e.clientY - dragStart.current;
          dragStart.current = null;
          if (Math.abs(delta) < 18) { setTall(!collapsed && !tall); setCollapsed(false); return; }
          if (delta > 0 && !tall) { setCollapsed(true); setFiltersOpen(false); }
          else { setTall(delta < 0 && !collapsed); setCollapsed(false); }
        }}
        onClick={e => { if (!e.detail) { setTall(!collapsed && !tall); setCollapsed(false); } }}>
        <span className="h-1 w-12 rounded-full bg-slate-300" />
      </button>}
      <div className="flex shrink-0 items-center justify-between gap-2 px-3 py-1 sm:items-start sm:pb-2 sm:pt-3">
        <div className="min-w-0">
          <p className="hidden text-[11px] font-medium uppercase tracking-[0.16em] text-sky-600 sm:block">站点巴士</p>
          <h3 className="mt-0.5 truncate text-base font-semibold text-stone-950">
            {selectedRoute
              ? `${selectedOrigin?.name ?? '出发城市'} → ${selectedRoute.destination.name}`
              : prioritizeLines ? `${detailLines.length} 条出发线路` : `${routes.length} 条可达线路`}
          </h3>
          <p className="mt-0.5 hidden text-xs text-stone-500 sm:block">
            {selectedRoute
              ? `${selectedRoute.destination.stationCount} 个到达站 · ${selectedOrigin?.stations.length ?? 0} 个出发站`
              : `广东省内 ${routes.length - crossBorderCount} 条 · 跨境/跨省 ${crossBorderCount} 条`}
          </p>
          {selectedCrossBorder && (
            <span className="mt-1 inline-flex items-center rounded-full bg-stone-100 px-2 py-0.5 text-[10px] font-medium text-stone-600">
              跨境/跨省线路 · 非广东省内
            </span>
          )}
        </div>
        {expanded && <div className="ml-auto flex shrink-0 gap-2 text-xs font-semibold text-sky-800 sm:hidden">
          {!collapsed && !selectedRoute && <button type="button" aria-expanded={filtersOpen} className="min-h-10 px-1" onClick={() => setFiltersOpen(!filtersOpen)}>
            {filtersOpen ? '完成' : selectedOrigins.length === 1 && !selectedDestinations.length ? `${selectedOrigins[0]}出发 ▾` : '城市筛选 ▾'}
          </button>}
          <button type="button" aria-expanded={!collapsed} className="min-h-10 px-1" onClick={() => { setTall(false); setCollapsed(!collapsed); setFiltersOpen(false); }}>{collapsed ? '展开线路' : '收起'}</button>
        </div>}
        {selectedRoute && (
          <button
            type="button"
            onClick={onClose}
            aria-label="返回线路列表"
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-stone-500 hover:bg-stone-100 hover:text-stone-900"
          >
            <X className="h-4 w-4" />
          </button>
        )}
      </div>

      <form className={`${collapsed || selectedRoute ? 'hidden sm:block' : ''} shrink-0 px-3 pb-2`} role="search" onSubmit={(event) => {
        event.preventDefault();
        if (!composingQuery.current && hasDraft) {
          setFiltersOpen(false);
          event.currentTarget.querySelector('input')?.blur();
          onQueryChange(draftQuery.trim());
        }
      }}>
        <div className="flex gap-2">
          <label className="min-w-0 flex-1">
            <span className="sr-only">筛选目的地</span>
            <input
              type="search"
              value={draftQuery}
              onChange={(event) => {
                const text = event.currentTarget.value;
                setDraftQuery(text);
                if (!composingQuery.current && !normalizeBusDestination(text) && query) onQueryChange('');
              }}
              onCompositionStart={() => { composingQuery.current = true; }}
              onCompositionEnd={(event) => {
                composingQuery.current = false;
                if (!normalizeBusDestination(event.currentTarget.value) && query) onQueryChange('');
              }}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && (composingQuery.current || event.nativeEvent.isComposing || event.keyCode === 229)) {
                  event.preventDefault();
                }
              }}
              placeholder="筛选目的地 / 下车站，如 江门"
              className="w-full rounded-full border border-stone-200 bg-white px-3 py-1.5 text-base text-stone-800 placeholder:text-stone-400 focus:border-sky-300 focus:outline-none sm:text-xs"
            />
          </label>
          <button type="submit" disabled={!hasDraft} className="shrink-0 rounded-full bg-sky-700 px-3 text-xs font-semibold text-white disabled:opacity-50">筛选</button>
        </div>
        {hasDraft && <p className="mt-1 text-[11px] text-stone-500">按回车或点筛选{trimmedQuery ? `；当前结果：${query}` : ''}</p>}
      </form>

      <div className={`${filtersOpen && !selectedRoute ? 'min-h-0 flex-1 overflow-y-auto overscroll-contain' : 'hidden'} sm:contents`}>
      <div className="shrink-0 px-3 pb-2"><input type="search" aria-label="搜索筛选城市" placeholder="查找出发或到达城市" value={cityFilter} onChange={e => setCityFilter(e.target.value)} className="w-full rounded-lg bg-slate-100 px-3 py-2 text-base sm:text-xs" /></div>
      {originCities.length > 1 && (
        <div className="shrink-0 px-3 pb-2">
          <div className="flex items-center justify-between gap-2">
            <p className="text-[11px] text-stone-500">
              出发地 · {selectedOrigins.length === 0 ? '全部' : `已选 ${selectedOrigins.length}/${originCities.length}`}
            </p>
            <div className="flex shrink-0 items-center gap-2">
              {myCity && (
                <button
                  type="button"
                  onClick={onUseMyCity}
                  className="text-[10px] text-sky-700 underline-offset-2 hover:underline"
                >
                  我的城市
                </button>
              )}
              <button
                type="button"
                onClick={onSelectAllOrigins}
                className="text-[10px] text-sky-700 underline-offset-2 hover:underline"
              >
                全选
              </button>
            </div>
          </div>
          <div role="group" aria-label="出发地筛选" className="mt-1 flex flex-wrap gap-1 sm:max-h-28 sm:overflow-y-auto max-sm:[&>label]:min-h-9">
            {originCities.filter(showCity).map((city) => {
              const checked = selectedOrigins.length === 0 || selectedOrigins.includes(city);
              return (
                <label
                  key={city}
                  className={[
                    'inline-flex cursor-pointer items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] transition-colors',
                    checked
                      ? 'border-sky-300 bg-sky-50 text-sky-800'
                      : 'border-stone-200 bg-white text-stone-500 hover:border-sky-200',
                  ].join(' ')}
                >
                  <input
                    type="checkbox"
                    className="h-3 w-3 accent-sky-600"
                    checked={selectedOrigins.includes(city)}
                    onChange={() => onToggleOrigin(city)}
                    aria-label={`出发地 ${city}`}
                  />
                  {city}
                </label>
              );
            })}
          </div>
        </div>
      )}

      {destinationCities.length > 0 && (
        <details className="shrink-0 px-3 pb-2">
          <summary className="cursor-pointer text-xs font-medium text-sky-800">
            目的地 · {selectedDestinations.length === 0 ? '不限' : `已选 ${selectedDestinations.length} 个`}
          </summary>
          {selectedDestinations.length > 0 && (
            <button type="button" onClick={onClearDestinations} className="mt-1 text-[11px] text-sky-700 underline">
              清除目的地筛选
            </button>
          )}
          <div role="group" aria-label="目的地筛选" className="mt-1 flex flex-wrap gap-1 sm:max-h-24 sm:overflow-y-auto max-sm:[&>label]:min-h-9">
            {destinationCities.filter(showCity).map((city) => (
              <label key={city} className="inline-flex cursor-pointer items-center gap-1 rounded-full border border-stone-200 px-2 py-0.5 text-[11px] text-stone-700 has-checked:border-sky-300 has-checked:bg-sky-50">
                <input type="checkbox" className="h-3 w-3 accent-sky-600" aria-label={`目的地 ${city}`}
                  checked={selectedDestinations.includes(city)} onChange={() => onToggleDestination(city)} />
                {city}
              </label>
            ))}
          </div>
        </details>
      )}

      </div>
      <div ref={resultsRef} data-bus-results className={`${collapsed || (filtersOpen && !selectedRoute) ? 'hidden sm:block' : ''} min-h-0 flex-1 overflow-y-auto overscroll-contain px-3 pb-3`}>
        {trimmedQuery && !selectedRoute ? (
          <div className="space-y-3">
            {/* Keep query-keyed fallback state separate from the sibling query-keyed line list. */}
            {nearbyFallback && <div key="nearby-fallback-slot">{nearbyFallback}</div>}
            {stationMatches.length > 0 && (
              <section aria-label="滴滴站点目录" className="space-y-1.5">
                <p className="px-1 text-[11px] text-stone-500">滴滴下车站目录 · {stationMatches.length} 个</p>
                {detailLines.length === 0 && <p className="px-1 text-[11px] text-stone-500">仅找到下车站，暂无匹配的具体线路。</p>}
                {stationMatches.map((stop) => (
                  <button key={`${stop.name}:${stop.lat}:${stop.lng}`} type="button" onClick={() => onSelectStop(stop)}
                    className="block w-full rounded-xl border border-stone-200 bg-white px-3 py-2 text-left text-xs hover:border-sky-300">
                    <span className="font-medium text-stone-800">{stop.name}</span>
                    <span className="ml-2 text-stone-500">{stop.catalog?.county} · {stop.catalog?.role === 'board' ? '上车点' : '下车点'}</span>
                  </button>
                ))}
              </section>
            )}
            <section>
              <p className="px-1 text-[11px] font-medium text-stone-500">
                城市对 · {routes.length} 条
              </p>
              <div className="mt-1.5 space-y-1.5">
                {routes.slice(0, 20).map((route) => (
                  <button
                    key={route.id}
                    type="button"
                    onClick={() => selectRoute(route)}
                    className="flex w-full items-center justify-between gap-3 rounded-xl border border-stone-200 bg-white px-3 py-2 text-left transition-colors hover:border-sky-300 hover:bg-sky-50/60"
                  >
                    <span className="min-w-0">
                      <span className="block truncate text-sm font-medium text-stone-800">
                        {originById[route.originCityId]?.name ?? '出发城市'} → {route.destination.name}
                      </span>
                      <span className="mt-0.5 block truncate text-[11px] text-stone-400">
                        {route.destination.stationCount} 个到达站
                      </span>
                    </span>
                    <span className="shrink-0 text-[11px] font-medium text-sky-700">看站点</span>
                  </button>
                ))}
                {routes.length === 0 && (
                  <p className="px-1 text-[11px] text-stone-400">没有匹配的城市对</p>
                )}
              </div>
            </section>
            {renderLineList()}
          </div>
        ) : selectedRoute ? (
          <ol className="space-y-1.5">
            {selectedRoute.stations.slice(0, 80).map((station, index) => (
              <li key={station.id} className="flex items-start gap-2 rounded-xl border border-stone-200 bg-white px-2.5 py-1.5">
                <span className="mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-sky-50 text-[10px] font-semibold text-sky-700">
                  {index + 1}
                </span>
                <span className="min-w-0">
                  <span className="block truncate text-xs font-medium text-stone-800">{station.name}</span>
                  {station.county && <span className="mt-0.5 block truncate text-[10px] text-stone-400">{station.county}</span>}
                </span>
              </li>
            ))}
            {selectedRoute.stations.length > 80 && (
              <li className="px-1 text-[11px] text-stone-400">仅展示前 80 个到达站，共 {selectedRoute.stations.length} 个。</li>
            )}
          </ol>
        ) : (
          <div className="space-y-3">
            {prioritizeLines && (
              <>
                {renderLineList()}
              </>
            )}
            {grouped.map(({ origin, routes: originRoutes }) => (
              <section key={origin.cityId}>
                <p className="px-1 text-[11px] font-medium text-stone-500">
                  {origin.name}出发 · {originRoutes.length} 条 · {origin.stations.length} 个上车点
                </p>
                <div className="mt-1.5 space-y-1.5">
                  {originRoutes.map((route) => (
                    <button
                      key={route.id}
                      type="button"
                      onClick={() => selectRoute(route)}
                      className="flex w-full items-center justify-between gap-3 rounded-xl border border-stone-200 bg-white px-3 py-2 text-left transition-colors hover:border-sky-300 hover:bg-sky-50/60"
                    >
                      <span className="min-w-0">
                        <span className="block truncate text-sm font-medium text-stone-800">
                          {route.destination.name}
                          {route.destination.provinceCode !== '44' && (
                            <span className="ml-1.5 rounded-full bg-stone-100 px-1.5 py-0.5 align-middle text-[10px] font-normal text-stone-500">跨境/跨省</span>
                          )}
                        </span>
                        <span className="mt-0.5 block truncate text-[11px] text-stone-400">{route.destination.stationCount} 个上下车点</span>
                      </span>
                      <span className="shrink-0 text-[11px] font-medium text-sky-700">看站点</span>
                    </button>
                  ))}
                </div>
              </section>
            ))}
            {!prioritizeLines && renderLineList()}
          </div>
        )}
      </div>

      <p className="hidden shrink-0 border-t border-stone-100 px-3 py-2 text-[10px] leading-4 text-stone-400 sm:block">
        缩小时看线路分布，放大后看附近站点。连线为示意，非车辆轨迹。
        {crossBorderNames.length > 0 ? `跨省/跨境到达地：${crossBorderNames.join('、')}。` : ''}
        地图上：<span className="text-[#1dcc8c]">绿点=上车点</span>、<span className="text-[#ff754b]">橙点=下车点</span>；
        出发地按 IP 城市默认勾选，可自行增减。
      </p>
    </aside>
  );
}

export function MapView({ expanded, onExpandedChange, embedded = false }: MapViewProps) {
  const {
    places,
    placesLoading,
    placesError,
    toursById,
    approximateTourCount,
    placeToursLoading,
    placeToursLoaded,
    placeToursComplete,
    placeToursError,
    fetchTours,
    fetchToursForPlace,
  } = useMapTours();
  const { selectedSummaryTour, resolvedTour, detailStatus, detailError, detailLoading, selectTour, clearSelectedTour } = useTourDetail();
  const [providerIndex, setProviderIndex] = useState(0);
  const [selectedPlace, setSelectedPlace] = useState<MapTourLocation | null>(null);
  const [clusterPlaces, setClusterPlaces] = useState<MapTourLocation[]>([]);
  const [tourLayerEnabled, setTourLayerEnabled] = useState(true);
  const [mapZoom, setMapZoom] = useState(DEFAULT_ZOOM);
  const [visibleHeat, setVisibleHeat] = useState<{ points: ReturnType<typeof buildBusHeatPoints>; expanded: boolean } | null>(null);
  const [selectedBusLine, setSelectedBusLine] = useState<BusLine | null>(null);
  const [networkDiagramOpen, setNetworkDiagramOpen] = useState(false);
  // 点一个站点时，用户真正想知道的是"我在这儿能坐哪些车、几点走"，所以要按站点聚合线路。
  const [selectedStop, setSelectedStop] = useState<BusStopSelection | null>(null);
  const [busLayerEnabled, setBusLayerEnabled] = useState(false);
  const [selectedBusRoute, setSelectedBusRoute] = useState<BusRoute | null>(null);
  const { data: busData, loading: busLoading, error: busError, retry: retryBusRoutes } = useBusRoutes(busLayerEnabled);
  const { data: busLineData, loading: busLinesLoading, error: busLinesError, incomplete: busLinesIncomplete, retry: retryBusLines } = useBusLines(busLayerEnabled || networkDiagramOpen);
  const [journeyOpen, setJourneyOpen] = useState(false);
  const [journeyPreview, setJourneyPreview] = useState<BusJourney | null>(null);
  const [mapDestination, setMapDestination] = useState<BusPlace>();
  const [showMapDestination, setShowMapDestination] = useState(false);
  const busHerePopup = useRef<L.Popup | null>(null);
  const journeyTrigger = useRef<HTMLButtonElement>(null);
  const busPlaces = useMemo(() => journeyOpen && !busLinesLoading
    ? buildBusPlaces(busLineData?.routes ?? [], busData, places) : [], [journeyOpen, busLineData, busLinesLoading, busData, places]);

  function closeJourney() {
    setJourneyOpen(false);
    setJourneyPreview(null);
    requestAnimationFrame(() => journeyTrigger.current?.focus());
  }

  // ---- 出发地筛选：默认勾选 IP 定位到的城市，拿不到就退回"全部" ----
  // Keep "all" as an intent, not a snapshot: supplemental catalogs can add cities later.
  const userCity = useUserCity();
  const [originOverride, setOriginOverride] = useState<string[] | 'all' | null>(null);
  const originCities = useMemo(() => {
    const set = new Set<string>();
    for (const line of busLineData?.routes ?? []) {
      if (line.originCity) set.add(line.originCity);
    }
    return [...set].sort((left, right) => left.localeCompare(right, 'zh-Hans-CN'));
  }, [busLineData]);
  // IP 城市 -> 数据里的"XX市"；匹配不到就没有默认勾选（等同全部）
  const defaultOrigins = useMemo(() => {
    if (!userCity) return EMPTY_ORIGIN_SELECTION;
    const matched = originCities.find((city) => (
      city.startsWith(userCity) || userCity.startsWith(city.slice(0, -1))
    ));
    return matched ? [matched] : EMPTY_ORIGIN_SELECTION;
  }, [originCities, userCity]);
  const selectedOrigins = originOverride === 'all' ? originCities : originOverride ?? defaultOrigins;
  const [selectedDestinations, setSelectedDestinations] = useState<string[]>([]);
  const destinationCities = useMemo(() => {
    const cities = new Set((busData?.routes ?? []).map((route) => route.destination.name));
    for (const line of busLineData?.routes ?? []) {
      if (line.destinationCity) cities.add(line.destinationCity);
    }
    return [...cities].sort((a, b) => a.localeCompare(b, 'zh-Hans-CN'));
  }, [busData, busLineData]);
  const [busDestinationText, setBusDestinationText] = useState('');
  const busDestinationQuery = normalizeBusDestination(busDestinationText);
  const hasCityFilter = Boolean(busDestinationQuery) || selectedDestinations.length > 0
    || (selectedOrigins.length > 0 && selectedOrigins.length < originCities.length);
  const visibleBusLines = useMemo(() => (busLineData?.routes ?? []).filter((line) => (
    matchesBusCities(line.originCity, line.destinationCity, selectedOrigins, selectedDestinations)
    && (matchesBusArrival(busDestinationQuery, line.destinationCity)
      || (line.segments === undefined
        ? line.stops.some((stop) => stop.role === 'alight' && matchesBusArrival(busDestinationQuery, stop.name))
        : line.segments.some(([from, to]) => line.stops[from]?.role === 'board'
          && line.stops[to]?.role === 'alight' && matchesBusArrival(busDestinationQuery, line.stops[to].name))))
  )), [busLineData, selectedOrigins, selectedDestinations, busDestinationQuery]);
  const nearbyEnabled = busLayerEnabled && expanded && !journeyOpen && Boolean(busData && busLineData)
    && !busLinesLoading && !placesLoading && Boolean(busDestinationQuery) && visibleBusLines.length === 0;
  const nearbyKey = JSON.stringify([busDestinationText, selectedOrigins, selectedDestinations]);
  const [nearbySelection, setNearbySelection] = useState<{ key: string; preview: BusNearbyPreview } | null>(null);
  const nearbyPreview = nearbyEnabled && nearbySelection?.key === nearbyKey ? nearbySelection.preview : null;
  const nearbyPlaces = useMemo(() => nearbyEnabled ? buildBusPlaces([], busData, places) : [], [nearbyEnabled, busData, places]);
  const filteredBusRoutes = useMemo(() => {
    if (!busData) return [];
    const names = new globalThis.Map(busData.origins.map(({ cityId, name }) => [cityId, name]));
    return busData.routes.filter((route) => matchesBusCities(
      names.get(route.originCityId), route.destination.name, selectedOrigins, selectedDestinations,
    ) && (matchesBusArrival(busDestinationQuery, route.destination.name)
      || route.stations.some((stop) => matchesBusArrival(busDestinationQuery, stop.name, stop.county))));
  }, [busData, selectedOrigins, selectedDestinations, busDestinationQuery]);
  const stationMatches = useMemo(() => {
    if (!busDestinationQuery) return [];
    const byId = new globalThis.Map<number, BusStopSelection>();
    for (const route of filteredBusRoutes) for (const stop of route.stations) {
      if (!matchesBusArrival(busDestinationQuery, stop.name, stop.county)) continue;
      byId.set(stop.id, { ...stop, coordinateSystem: 'gcj02', catalog: { county: stop.county, role: 'alight' } });
    }
    return [...byId.values()].sort((a, b) => Number(normalizeBusDestination(b.name) === busDestinationQuery)
      - Number(normalizeBusDestination(a.name) === busDestinationQuery));
  }, [filteredBusRoutes, busDestinationQuery]);
  const filteredBusOrigins = useMemo(() => (busData?.origins ?? []).filter((origin) => (
    (selectedDestinations.length > 0 || busDestinationQuery)
      ? filteredBusRoutes.some((route) => route.originCityId === origin.cityId)
      : matchesBusCities(origin.name, undefined, selectedOrigins, [])
  )), [busData, filteredBusRoutes, selectedDestinations, selectedOrigins, busDestinationQuery]);
  const activeBusRoute = selectedBusRoute && filteredBusRoutes.some((route) => route.id === selectedBusRoute.id)
    ? selectedBusRoute : null;
  const preserveBrowseViewport = useRef(false);
  const clearBusBrowseFocus = () => {
    if (selectedBusLine || selectedBusRoute || selectedStop) preserveBrowseViewport.current = true;
    setSelectedBusLine(null);
    setSelectedBusRoute(null);
    setSelectedStop(null);
    setNearbySelection(null);
  };
  const openJourney = useCallback((destination?: BusPlace) => {
    setSelectedPlace(null);
    setClusterPlaces([]);
    setSelectedBusRoute(null);
    setSelectedBusLine(null);
    setSelectedStop(null);
    setNearbySelection(null);
    setJourneyPreview(null);
    setMapDestination(destination);
    setBusLayerEnabled(true);
    setJourneyOpen(true);
    if (!expanded) {
      setProviderIndex(0);
      onExpandedChange(true);
    }
  }, [expanded, onExpandedChange]);

  const toggleDestination = (city: string) => {
    clearBusBrowseFocus();
    setSelectedDestinations((current) => current.includes(city)
      ? current.filter((item) => item !== city) : [...current, city]);
  };

  const focusedBusLine = selectedBusLine && visibleBusLines.some((line) => line.id === selectedBusLine.id)
    ? selectedBusLine : null;

  const toggleOrigin = (city: string) => {
    clearBusBrowseFocus();
    const current = selectedOrigins;
    setOriginOverride(current.includes(city)
      ? current.filter((item) => item !== city)
      : [...current, city]);
  };
  const resetOrigins = () => { clearBusBrowseFocus(); setOriginOverride(null); };
  const selectAllOrigins = () => { clearBusBrowseFocus(); setOriginOverride('all'); };

  const stopAssociations = useMemo(() => {
    if (!selectedStop) return [];
    const provider = MAP_TILE_PROVIDERS[0];
    const toPoint = (stop: BusStopSelection) => stop.coordinateSystem === 'gcj02'
      ? busPointForProvider(stop, provider) : wgs84PointForProvider(stop, provider);
    const selectedPoint = L.latLng(toPoint(selectedStop));
    return (visibleBusLines).flatMap((line) => {
      const roles = new Set(line.stops.filter((stop) => {
        if (stop.name.normalize('NFKC').trim() !== selectedStop.name.normalize('NFKC').trim()) return false;
        if (selectedStop.adcode && stop.adcode && selectedStop.adcode !== stop.adcode) return false;
        const approximate = (selectedStop.precision ?? 'node') !== 'node' || (stop.precision ?? 'node') !== 'node';
        if (approximate && (!selectedStop.adcode || selectedStop.adcode !== stop.adcode)) return false;
        return selectedPoint.distanceTo(toPoint({ ...stop, coordinateSystem: line.coordinateSystem })) <= (approximate ? 1 : 100);
      }).map((stop) => stop.role));
      return roles.size ? [{ line, roles }] : [];
    });
  }, [selectedStop, visibleBusLines]);
  const mapElementRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<L.Map | null>(null);
  const tileLayerRef = useRef<L.TileLayer | null>(null);
  const tileLoadCountRef = useRef(0);
  const tileErrorCountRef = useRef(0);
  const tileError = providerIndex >= MAP_TILE_PROVIDERS.length;
  const heatEnabled = busLayerEnabled && !tourLayerEnabled && busMapLevel(mapZoom, false) === 'overview'
    && !journeyOpen && !focusedBusLine && !activeBusRoute && !selectedStop && !nearbyPreview && !tileError;
  const heatPoints = useMemo(() => heatEnabled
    ? buildBusHeatPoints(visibleBusLines, MAP_TILE_PROVIDERS[providerIndex],
      (line, stop) => matchesBusArrival(busDestinationQuery, line.destinationCity, stop.name)) : [],
  [busDestinationQuery, heatEnabled, providerIndex, visibleBusLines]);
  const showHeatLegend = heatEnabled && visibleHeat?.points === heatPoints && visibleHeat.expanded === expanded;
  const visiblePlaces = useMemo(() => places.filter((place) => place.tourCount > 0), [places]);
  const selectedTours = useMemo(() => {
    if (!selectedPlace) return [];
    return selectedPlace.tourIds.map((id) => toursById.get(id)).filter((tour): tour is TourSummary => Boolean(tour));
  }, [selectedPlace, toursById]);
  const selectedPlaceError = selectedPlace && placeToursError?.placeId === selectedPlace.placeId
    ? placeToursError.message
    : null;
  const selectedPlaceLoading = Boolean(selectedPlace && (
    !selectedPlaceError
    && (placeToursLoading === selectedPlace.placeId || !placeToursLoaded.has(selectedPlace.placeId))
  ));
  const selectedPlaceHasMore = Boolean(selectedPlace && !placeToursComplete.has(selectedPlace.placeId) && selectedTours.length < selectedPlace.tourCount);

  useEffect(() => {
    if (selectedPlace) void fetchToursForPlace(selectedPlace.placeId);
  }, [fetchToursForPlace, selectedPlace]);

  const openTourDetail = (tour: TourSummary) => {
    // The detail dialog is the next step in the same flow; do not leave the place panel competing with it.
    setSelectedPlace(null);
    selectTour(tour);
  };

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      if (networkDiagramOpen) {
        setNetworkDiagramOpen(false);
        return;
      }
      if (busHerePopup.current?.isOpen()) {
        busHerePopup.current.close();
        mapElementRef.current?.focus();
        return;
      }
      if (journeyOpen) closeJourney();
      else if (expanded) onExpandedChange(false);
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [expanded, journeyOpen, networkDiagramOpen, onExpandedChange]);

  useEffect(() => {
    if (!mapElementRef.current) return;
    // The embedded/dialog switch recreates Leaflet. Do not leave an animated zoom
    // callback running against the old map pane after it has been removed.
    const map = L.map(mapElementRef.current, { maxZoom: MAP_MAX_ZOOM, zoomControl: true, zoomAnimation: false, scrollWheelZoom: true, attributionControl: true });
    map.setView(DEFAULT_CENTER, DEFAULT_ZOOM);
    mapRef.current = map;
    // 缩放层级决定站点巴士的地图表现：低倍只给汇总，近了才逐条画线、再近了才画站点。
    const syncZoom = () => {
      const zoom = map.getZoom();
      map.getContainer().setAttribute('data-map-zoom', String(zoom));
      setMapZoom(zoom);
    };
    syncZoom();
    map.on('zoomend', syncZoom);
    const resizeFrame = window.requestAnimationFrame(() => map.invalidateSize());
    return () => {
      map.off('zoomend', syncZoom);
      window.cancelAnimationFrame(resizeFrame);
      map.remove();
      mapRef.current = null;
      tileLayerRef.current = null;
    };
  }, [expanded]);

  useEffect(() => {
    const map = mapRef.current;
    const provider = MAP_TILE_PROVIDERS[providerIndex];
    if (!map || !provider || journeyOpen) return;
    const popup = L.popup({ closeButton: false, maxWidth: 180, className: 'bus-here-popup' });
    busHerePopup.current = popup;
    const showBusHere = (point: L.LatLng) => {
      const { lat, lng } = point.wrap();
      const [latitude, longitude] = provider.coordinateSystem === 'gcj02' ? gcj02ToWgs84(lat, lng) : [lat, lng];
      const coordinateLabel = `${latitude.toFixed(5)}, ${longitude.toFixed(5)}`;
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'rounded-lg bg-sky-700 px-3 py-2 text-sm font-semibold text-white hover:bg-sky-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-700';
      button.textContent = '大巴到这';
      button.onclick = () => {
        popup.close();
        openJourney({ id: `map:${coordinateLabel}`, name: '地图选点', context: coordinateLabel, lat: latitude, lng: longitude, kind: 'place' });
      };
      popup.setLatLng(point).setContent(button).openOn(map);
      button.focus({ preventScroll: true });
    };
    const onContextMenu = (event: L.LeafletMouseEvent) => showBusHere(event.latlng);
    const container = map.getContainer();
    const onKey = (event: KeyboardEvent) => {
      if (event.target !== container || (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10'))) return;
      event.preventDefault();
      showBusHere(map.getCenter());
    };
    map.on('contextmenu', onContextMenu);
    container.addEventListener('keydown', onKey);
    return () => {
      map.off('contextmenu', onContextMenu);
      container.removeEventListener('keydown', onKey);
      popup.remove();
      busHerePopup.current = null;
    };
  }, [expanded, journeyOpen, openJourney, providerIndex]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    tileLayerRef.current?.remove();
    tileLayerRef.current = null;
    if (providerIndex >= MAP_TILE_PROVIDERS.length) {
      return;
    }

    const provider = MAP_TILE_PROVIDERS[providerIndex];
    tileLoadCountRef.current = 0;
    tileErrorCountRef.current = 0;
    // 只有声明了 subdomains 的供应商才覆盖 Leaflet 默认值。显式传 undefined 会把
    // TileLayer 默认的 'abc' 覆盖掉，而 getTileUrl 每次都会调 _getSubdomain——
    // 切到无子域名的 OSM 镜像时就会抛 "Cannot read properties of undefined (reading 'length')"，
    // 整个地图层在 onAdd 阶段炸掉。
    const tileLayer = L.tileLayer(provider.url, {
      attribution: provider.attribution,
      maxZoom: MAP_MAX_ZOOM,
      ...(provider.subdomains ? { subdomains: provider.subdomains } : {}),
    });
    let active = true;
    let switched = false;
    const moveToNextProvider = () => {
      if (!active || switched) return;
      switched = true;
      setProviderIndex((current) => current === providerIndex ? current + 1 : current);
    };
    tileLayer.on('tileload', () => { tileLoadCountRef.current += 1; });
    tileLayer.on('tileerror', () => {
      tileErrorCountRef.current += 1;
      if (tileErrorCountRef.current >= 8) moveToNextProvider();
    });
    tileLayer.addTo(map);
    tileLayerRef.current = tileLayer;
    const fallbackTimer = window.setTimeout(() => {
      if (tileLoadCountRef.current === 0) moveToNextProvider();
    }, 8000);
    return () => {
      active = false;
      window.clearTimeout(fallbackTimer);
    };
  }, [expanded, providerIndex]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    // 旅行团和站点巴士是两个独立图层，可以同时开；只有各自的开关关掉时才不画。
    if (!tourLayerEnabled || journeyOpen) return;
    if (busLayerEnabled) return;
    const provider = MAP_TILE_PROVIDERS[Math.min(providerIndex, MAP_TILE_PROVIDERS.length - 1)];
    const viewportPlaces = provider.coordinateSystem === 'gcj02' ? visiblePlaces.filter(isWithinChinaCoverage) : visiblePlaces;
    const viewportBounds = L.latLngBounds(viewportPlaces.map((place) => pointForProvider(place, provider)));
    // 巴士图层开着时视野由它负责（全国旅行团点位会让画面缩得太远），这里只渲染不抢镜头。
    if (viewportBounds.isValid()) {
      map.setMinZoom(3);
      map.fitBounds(viewportBounds.pad(0.12), { maxZoom: expanded ? 7 : 6 });
      // AMap's public raster endpoint returns blank tiles at z2; keep the preview on a usable zoom.
      if (map.getZoom() < 3) map.setZoom(3);
    }

  }, [busLayerEnabled, expanded, journeyOpen, providerIndex, tourLayerEnabled, visiblePlaces]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || !tourLayerEnabled || journeyOpen) return;
    const markers = L.layerGroup().addTo(map);
    const provider = MAP_TILE_PROVIDERS[Math.min(providerIndex, MAP_TILE_PROVIDERS.length - 1)];
    const projected = visiblePlaces.map(place => ({ place, point: pointForProvider(place, provider) }));
    const renderMarkers = () => {
      markers.clearLayers();
      const zoom = map.getZoom();
      const maximumZoom = map.getMaxZoom();
      const atMaximumZoom = Number.isFinite(maximumZoom) && zoom >= maximumZoom;
      const atFullDetailZoom = atMaximumZoom || zoom >= FULL_DETAIL_ZOOM;
      mapElementRef.current?.setAttribute('data-map-max-zoom', String(maximumZoom));
      const collisionRadius = markerCollisionRadius(zoom);
      const independentMarkerLimit = atFullDetailZoom ? Number.POSITIVE_INFINITY : maxIndependentMarkers(zoom);
      if (atFullDetailZoom) setClusterPlaces((current) => current.length > 0 ? [] : current);
      const groups: Array<{ candidates: MarkerCandidate[]; pixel: L.Point }> = [];
      projected.forEach(({ place, point }) => {
        const pixel = map.latLngToContainerPoint(point);
        const group = groups.find((candidate) => candidate.pixel.distanceTo(pixel) < collisionRadius);
        if (group) {
          group.candidates.push({ place, point, pixel });
          return;
        }
        groups.push({ candidates: [{ place, point, pixel }], pixel });
      });

      groups.forEach((group) => {
        // Overview zooms stay readable; detailed zooms progressively reveal distinct places.
        if (atFullDetailZoom || group.candidates.length <= independentMarkerLimit) {
          const candidates = group.candidates.length === 1 ? group.candidates : fanOutMarkerPixels(group.candidates);
          candidates.forEach((candidate) => {
            const { place } = candidate;
            const locationLabel = place.label || place.name;
            const markerPoint = group.candidates.length === 1
              ? candidate.point
              : map.containerPointToLatLng(candidate.pixel);
            const marker = L.marker(markerPoint, {
              icon: L.divIcon({
                className: 'destination-marker-icon',
                html: '<div style="height:20px;width:20px;border:3px solid white;border-radius:9999px;background:#ea580c;box-shadow:0 2px 8px rgba(28,25,23,.3)"></div>',
                iconSize: [20, 20],
                iconAnchor: [10, 10],
              }),
            });
            marker.options.title = locationLabel;
            marker.options.alt = `旅行团目的地：${locationLabel}`;
            marker.bindTooltip(`${locationLabel} · ${placePrecisionLabel(place)} · ${place.tourCount}条线路`, { direction: 'top', offset: [0, -8] });
            marker.on('click', () => {
              setClusterPlaces([]);
              setSelectedPlace(place);
              map.panTo(candidate.point, { animate: true, duration: 0.25 });
            });
            marker.addTo(markers);
          });
          return;
        }

        const clusterPlaces = group.candidates.map((candidate) => candidate.place);
        const clusterPoint = map.containerPointToLatLng(group.pixel);
        const clusterMarker = L.marker(clusterPoint, {
          icon: L.divIcon({
            className: 'destination-cluster-icon',
            html: `<div style="display:flex;height:30px;width:30px;align-items:center;justify-content:center;border:2px solid white;border-radius:9999px;background:#ea580c;color:white;font-size:11px;font-weight:700;box-shadow:0 3px 10px rgba(28,25,23,.28)">${clusterPlaces.length}</div>`,
            iconSize: [30, 30],
            iconAnchor: [15, 15],
          }),
        });
        clusterMarker.options.title = `${clusterPlaces.length}个相近地点`;
        clusterMarker.options.alt = `选择${clusterPlaces.length}个相近旅行目的地`;
        clusterMarker.bindTooltip(`${clusterPlaces.length}个相近地点 · 点击选择`, { direction: 'top', offset: [0, -18] });
        clusterMarker.on('click', () => {
          setSelectedPlace(null);
          setClusterPlaces(clusterPlaces);
          map.panTo(clusterPoint, { animate: true, duration: 0.25 });
        });
        clusterMarker.addTo(markers);
      });
    };

    // All places are clustered by relative pixel distance, invariant under panning.
    map.on('zoomend', renderMarkers);
    renderMarkers();
    map.invalidateSize();
    return () => {
      map.off('zoomend', renderMarkers);
      markers.remove();
    };
  }, [expanded, journeyOpen, providerIndex, tourLayerEnabled, visiblePlaces]);

  const busMapLayerRef = useRef<{ map: L.Map; layer: L.LayerGroup; stops: L.LayerGroup;
    geometry: WeakMap<BusLine, ReturnType<typeof buildBusLineGeometry>>;
    lines: globalThis.Map<BusLine, { path: L.Polyline; paths: L.LatLngTuple[][]; pane: string; weight: number; opacity: number; focused: boolean }>
  } | null>(null);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || !busLayerEnabled || !busData || journeyOpen) return;
    const layer = L.layerGroup().addTo(map);
    const stops = L.layerGroup().addTo(map);
    busMapLayerRef.current = { map, layer, stops, geometry: new WeakMap(), lines: new globalThis.Map() };
    return () => {
      busMapLayerRef.current = null;
      layer.remove();
      stops.remove();
    };
  }, [busData, busLayerEnabled, expanded, journeyOpen, providerIndex]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || !heatPoints.length) return;
    const view = { points: heatPoints, expanded };
    return mountBusHeatmap(map, heatPoints, (visible) => setVisibleHeat(visible ? view : null));
  }, [expanded, heatPoints]);

  // 站点巴士：城市概览、视野内线路、近处站点、单条线路聚焦。
  useEffect(() => {
    const busLayer = busMapLayerRef.current;
    if (!busLayer) return;
    const { map, layer, stops: stopLayer, lines, geometry: cache } = busLayer;
    const provider = MAP_TILE_PROVIDERS[Math.min(providerIndex, MAP_TILE_PROVIDERS.length - 1)];
    const mapContainer = map.getContainer();
    const panel = mapContainer.parentElement?.querySelector<HTMLElement>('[data-bus-panel]');
    // Composite the background once so overlapping routes cannot accumulate into an opaque band.
    const throughPane = map.getPane('busThrough') ?? map.createPane('busThrough');
    throughPane.dataset.busThroughPane = '';
    throughPane.style.zIndex = '390';
    const overviewPane = map.getPane('busOverview') ?? map.createPane('busOverview');
    overviewPane.dataset.busOverviewPane = '';
    overviewPane.style.zIndex = '395';
    let drawnLevel: ReturnType<typeof busMapLevel> | undefined;
    let pendingLines = 0;
    const render = () => {
      const zoom = map.getZoom();
      throughPane.style.opacity = String(busThroughPaneOpacity(zoom));
      const level = busMapLevel(zoom, Boolean(focusedBusLine));
      overviewPane.style.opacity = String(level === 'overview' && showHeatLegend
        ? 0.09 : busLineOpacity(level === 'overview' ? 'overview' : 'routes', zoom, false));
      // Leaflet already reprojects full paths and focused markers on pan/zoom.
      // Only clipped views and street-level stop selection depend on screen pixels.
      if (drawnLevel === level && (focusedBusLine || (selectedStop && stopAssociations.length)
        || (hasCityFilter && level !== 'stops'))) return;
      drawnLevel = level;
      cancelAnimationFrame(pendingLines);
      stopLayer.clearLayers();
      const size = map.getSize();
      const viewport = L.bounds(L.point(0, 0), size);
      const center = size.divideBy(2);
      // 选中站点时和选中线路一样要收干净：只画真的经过这个站点的线路。
      // 否则点开一个站，满屏其它线路仍以低透明度留着（看着就是"没隐藏干净"）。
      const stationLines = selectedStop ? stopAssociations.map(({ line }) => line) : null;
      const focused = focusedBusLine
        ? [focusedBusLine]
        : stationLines && stationLines.length > 0 ? stationLines : null;
      const viewLevel = focused ? 'focused' : level;
      const clip = viewLevel !== 'focused' && !hasCityFilter;
      const viewportBounds = map.getBounds().pad(0.01);
      const candidates = (focused ?? visibleBusLines).flatMap((line) => {
        let geometry = cache.get(line);
        if (!geometry) {
          geometry = buildBusLineGeometry(line, provider);
          cache.set(line, geometry);
        }
        const { points, segments } = geometry;
        if ((clip || viewLevel === 'stops') && (!geometry.bounds.isValid() || !geometry.bounds.intersects(viewportBounds))) return [];
        const pixels = clip || viewLevel === 'stops' || viewLevel === 'focused'
          ? points.map((point) => point && map.latLngToContainerPoint(point)) : [];
        const paths = clip ? [] as L.LatLngTuple[][] : geometry.paths;
        const visibleSegments: BusScreenSegment[] = [];
        let distance = Infinity;
        if (clip) for (const { from, to, path } of segments) {
          const a = pixels[from];
          const b = pixels[to];
          if (!a || !b) continue;
          const clipped = L.LineUtil.clipSegment(a, b, viewport);
          if (!clipped) continue;
          if (viewLevel === 'stops') visibleSegments.push(clipped);
          distance = Math.min(distance, L.LineUtil.pointToSegmentDistance(center, clipped[0], clipped[1]));
          paths.push(path);
        }
        return paths.length || (viewLevel === 'focused' && points.some(Boolean)) ? [{ line, points, pixels, paths, distance, visibleSegments }] : [];
      });
      const displayed = viewLevel === 'focused' ? candidates : limitBusMapRoutes(candidates, viewLevel, hasCityFilter);
      const showStops = viewLevel === 'focused' || viewLevel === 'stops';
      const stopCandidates = showStops ? displayed.flatMap((candidate) => candidate.line.stops.flatMap((stop, index) => {
        const pixel = candidate.pixels[index];
        if (!pixel || (viewLevel !== 'focused' && !viewport.contains(pixel))) return [];
        return [{ ...candidate, index, x: pixel.x, y: pixel.y, exact: (stop.precision ?? 'node') === 'node' }];
      })) : [];
      const stops = new Set((viewLevel === 'focused' ? stopCandidates : level === 'stops' ? limitBusMapStops(stopCandidates) : [])
        .map(({ line, index }) => `${line.id}:${index}`));

      const panelRect = viewLevel === 'stops' ? panel?.getBoundingClientRect() : undefined;
      const mapRect = panelRect && mapContainer.getBoundingClientRect();
      const occlusion = mapRect && panelRect && panelRect.width > 0 && panelRect.height > 0 ? {
        left: panelRect.left - mapRect.left, right: panelRect.right - mapRect.left,
        top: panelRect.top - mapRect.top, bottom: panelRect.bottom - mapRect.top,
      } : undefined;
      const screen = { left: 0, top: 0, right: size.x, bottom: size.y };
      const styledLines = displayed.map((candidate) => ({
        ...candidate,
        local: viewLevel === 'stops' && hasVisibleBusStop(candidate.pixels, screen, occlusion),
      })).sort((a, b) => Number(a.local) - Number(b.local));
      const useOverviewPane = viewLevel === 'overview' || viewLevel === 'routes';
      const displayedLines = new Set(styledLines.filter(({ paths }) => paths.length).map(({ line }) => line));
      for (const [line, entry] of lines) {
        if (displayedLines.has(line)) continue;
        layer.removeLayer(entry.path);
        lines.delete(line);
      }
      const drawLine = ({ line, points, paths, local }: typeof styledLines[number]) => {
        const isSelectedLine = viewLevel === 'focused';
        const price = line.priceFen ? `¥${Math.round(line.priceFen / 100)}` : '票价未提供';
        if (isSelectedLine && paths.length) {
          // 白色描边打底，保证选中线压在所有点位和线上面都看得清。
          L.polyline(paths, {
            color: '#ffffff',
            weight: 9,
            opacity: 0.9,
            interactive: false,
            className: 'bus-line-casing',
          }).addTo(stopLayer).getElement()?.setAttribute('data-bus-line', line.name);
        }
        const pane = useOverviewPane ? 'busOverview' : viewLevel === 'stops' && !local ? 'busThrough' : 'overlayPane';
        const weight = busLineWeight(viewLevel, line.departTimes.length, local);
        const opacity = useOverviewPane ? 1 : busLineOpacity(viewLevel, zoom, local);
        let entry = lines.get(line);
        if (entry && (entry.pane !== pane || entry.focused || isSelectedLine)) {
          layer.removeLayer(entry.path);
          lines.delete(line);
          entry = undefined;
        }
        if (entry) {
          if (entry.paths !== paths && (entry.paths.length !== paths.length || entry.paths.some((path, i) => path !== paths[i]))) {
            entry.path.setLatLngs(paths);
            entry.paths = paths;
          }
          if (entry.weight !== weight || entry.opacity !== opacity) {
            entry.path.setStyle({ weight, opacity });
            entry.weight = weight;
            entry.opacity = opacity;
          }
        } else if (paths.length) {
          const detailLine = L.polyline(paths, {
            color: isSelectedLine ? '#1d4ed8' : '#0284c7',
            weight, opacity, pane, className: 'bus-line-detail',
          });
          detailLine.bindTooltip(
            `${line.name} · ${line.departTimes.length} 个参考时刻 · ${price}${line.carrier ? ` · ${line.carrier}` : ''}`,
            { sticky: true },
          );
          detailLine.on('click', () => {
            setSelectedPlace(null);
            setClusterPlaces([]);
            setSelectedBusRoute(null);
            setSelectedBusLine(line);
            setSelectedStop(null);
            const bounds = L.latLngBounds(points.filter((point) => point !== null));
            if (bounds.isValid()) map.fitBounds(bounds.pad(0.2), { maxZoom: 12, animate: false });
          });
          detailLine.addTo(layer);
          detailLine.getElement()?.setAttribute('data-bus-line', line.name);
          detailLine.getElement()?.setAttribute('data-bus-origin', line.originCity ?? '');
          detailLine.getElement()?.setAttribute('data-bus-destination', line.destinationCity ?? '');
          lines.set(line, { path: detailLine, paths, pane, weight, opacity, focused: isSelectedLine });
        }
      };
      let cursor = 0;
      const drawLines = () => {
        const deadline = performance.now() + 8;
        while (cursor < styledLines.length) {
          drawLine(styledLines[cursor++]);
          if (useOverviewPane && styledLines.length > 100 && cursor < styledLines.length && performance.now() >= deadline) {
            pendingLines = requestAnimationFrame(drawLines);
            return;
          }
        }
      };
      drawLines();

      for (const { line, points } of styledLines) {
        if (stops.size === 0) break;
        line.stops.forEach((stop, index) => {
          const point = points[index];
          if (!point || !stops.has(`${line.id}:${index}`)) return;
          // 县级定位的站点画成空心：位置是区县中心，不是门口那个点，别让它看起来一样精确。
          const approximate = (stop.precision ?? 'node') !== 'node';
          const stopMarker = L.circleMarker(point, {
            radius: stop.role === 'board' ? 4.6 : 3.6,
            weight: approximate ? 1.8 : 1.5,
            color: '#ffffff',
            fillColor: stop.role === 'board' ? '#1dcc8c' : '#ff754b',
            fillOpacity: approximate ? 0.35 : 1,
            className: 'bus-line-stop',
          });
          stopMarker.bindTooltip(
            `${stop.role === 'board' ? '上车' : '下车'} · ${stop.name}`
            + `${stop.arriveTime ? ` · ${stop.arriveTime}` : ''}`
            + `${approximate ? ' · 区县级定位' : ''}`,
            { direction: 'top', offset: [0, -6] },
          );
          // 点站点的语义是"我在这儿能坐哪些车"：把这个站经过的所有线路汇总出来。
          stopMarker.on('click', () => {

            setSelectedPlace(null);
            setClusterPlaces([]);
            setSelectedBusRoute(null);
            setSelectedBusLine(null);
            setSelectedStop({ ...stop, coordinateSystem: line.coordinateSystem });
          });
          stopMarker.addTo(stopLayer);
          stopMarker.getElement()?.setAttribute('data-line-role', stop.role);
          stopMarker.getElement()?.setAttribute('data-stop-name', stop.name);
          if (approximate) stopMarker.getElement()?.setAttribute('data-stop-precision', stop.precision ?? 'county');
        });
      }

    };
    // Coalesce Leaflet's initial fit, panel observation and moveend into one geometry pass.
    let frame = 0;
    const scheduleRender = () => {
      if (!frame) frame = requestAnimationFrame(() => { frame = 0; render(); });
    };
    map.on('moveend', scheduleRender);
    const panelObserver = panel && typeof ResizeObserver !== 'undefined' ? new ResizeObserver(() => {
      if (drawnLevel === 'stops') scheduleRender();
    }) : null;
    if (panel) panelObserver?.observe(panel);
    // Layer switches must synchronously restore the matching heat/route opacity.
    render();
    return () => {
      cancelAnimationFrame(frame);
      cancelAnimationFrame(pendingLines);
      panelObserver?.disconnect();
      map.off('moveend', scheduleRender);
    };
    // 选中站点也要重画：只保留经过该站的线路。
  }, [busData, busLayerEnabled, expanded, focusedBusLine, hasCityFilter, journeyOpen, providerIndex, showHeatLegend, visibleBusLines, selectedStop, stopAssociations]);

  useEffect(() => {
    const map = mapRef.current;
    const preview = nearbyPreview?.journey ?? journeyPreview;
    if (!map || !busLayerEnabled || (!preview && !nearbyPreview)) return;
    const provider = MAP_TILE_PROVIDERS[Math.min(providerIndex, MAP_TILE_PROVIDERS.length - 1)];
    const layer = L.layerGroup().addTo(map);
    const bounds = L.latLngBounds([]);
    let previousArrival: L.LatLngTuple | undefined;
    preview?.legs.forEach((leg, index) => {
      const board = wgs84PointForProvider(leg.board, provider);
      const alight = wgs84PointForProvider(leg.alight, provider);
      const color = index === 0 ? '#0369a1' : '#6d28d9';
      bounds.extend(board).extend(alight);
      if (previousArrival && preview.transferMeters > 1) {
        L.polyline([previousArrival, board], { className: 'bus-journey-connection', color: '#92400e', dashArray: '5 7', weight: 3 }).addTo(layer);
      }
      L.polyline([board, alight], { className: 'bus-journey-leg', color, weight: 5 }).addTo(layer);
      for (const [point, label] of [[board, `上车 · ${leg.board.name}`], [alight, `下车 · ${leg.alight.name}`]] as const) {
        const tooltip = document.createElement('span');
        tooltip.textContent = label;
        L.circleMarker(point, { radius: 6, color: '#fff', weight: 2, fillColor: color, fillOpacity: 1 }).bindTooltip(tooltip).addTo(layer);
      }
      previousArrival = alight;
    });
    const previewDestination = nearbyPreview?.destination ?? (preview && showMapDestination ? mapDestination : undefined);
    if (previewDestination) {
      const destination = wgs84PointForProvider(previewDestination, provider);
      bounds.extend(destination);
      if (previousArrival && (preview?.destinationMeters ?? 0) > 1) {
        L.polyline([previousArrival, destination], { className: nearbyPreview ? 'bus-journey-last-mile' : 'bus-journey-map-last-mile', color: '#c2410c', dashArray: '5 7', weight: 3 }).addTo(layer);
      }
      const tooltip = document.createElement('span');
      tooltip.textContent = `目的地 · ${previewDestination.name}`;
      L.circleMarker(destination, { className: nearbyPreview ? 'bus-nearby-destination' : 'bus-journey-map-destination', radius: 8, color: '#fff', weight: 2, fillColor: '#c2410c', fillOpacity: 1 }).bindTooltip(tooltip).addTo(layer);
    }
    const frame = requestAnimationFrame(() => {
      map.invalidateSize();
      const phone = window.matchMedia('(max-width: 639px)').matches;
      const panel = map.getContainer().parentElement?.querySelector<HTMLElement>('[data-bus-panel]');
      map.fitBounds(bounds, { paddingTopLeft: [32, phone ? (journeyPreview ? 16 : 62) : 95], paddingBottomRight: [32, 24 + (phone ? panel?.offsetHeight ?? 0 : 0)], maxZoom: 13, animate: false });
    });
    return () => { cancelAnimationFrame(frame); layer.remove(); };
  }, [busLayerEnabled, expanded, journeyPreview, mapDestination, nearbyPreview, providerIndex, showMapDestination]);

  // The arrival catalog is not a timetable. Show its matching stops only when
  // no detailed route is available; do not infer missing bus lines.
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !busLayerEnabled || journeyOpen || selectedStop || visibleBusLines.length > 0 || !stationMatches.length) return;
    const provider = MAP_TILE_PROVIDERS[Math.min(providerIndex, MAP_TILE_PROVIDERS.length - 1)];
    const layer = L.layerGroup().addTo(map);
    for (const stop of stationMatches) {
      if (!isBusMapPoint(stop)) continue;
      const label = document.createElement('span');
      label.textContent = `${stop.name} · 下车站目录`;
      L.circleMarker(busPointForProvider(stop, provider), { radius: 5, color: '#fff', weight: 1.5,
        fillColor: '#ff754b', fillOpacity: 1, className: 'bus-filter-arrival' })
        .bindTooltip(label).on('click', () => { setSelectedBusRoute(null); setSelectedStop(stop); }).addTo(layer);
    }
    return () => { layer.remove(); };
  }, [busLayerEnabled, expanded, journeyOpen, providerIndex, selectedStop, stationMatches, visibleBusLines.length]);

  // 打开巴士图层时把视野对准全部线路。展开弹窗时容器尺寸会变，fitBounds 必须等
  // 布局稳定后再来一次，否则会停在比数据范围大一倍的低缩放上。
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !busLayerEnabled || !busData) return;
    // 选中线路时视野交给下面那个"收到单条线路"的 effect，避免两个 fit 互相打架。
    if (selectedBusRoute || selectedStop || selectedBusLine || journeyPreview) return;
    if (preserveBrowseViewport.current) {
      preserveBrowseViewport.current = false;
      return;
    }

    const provider = MAP_TILE_PROVIDERS[Math.min(providerIndex, MAP_TILE_PROVIDERS.length - 1)];
    const bounds = L.latLngBounds([
      ...busData.origins.filter(isBusMapPoint).map((origin) => busPointForProvider(origin, provider)),
      ...busData.routes.map((route) => route.destination).filter(isBusMapPoint).map((destination) => busPointForProvider(destination, provider)),
    ]);
    if (!bounds.isValid()) return;

    const fit = () => {
      map.invalidateSize();
      map.fitBounds(bounds.pad(0.02), { maxZoom: 7, animate: false });
      mapElementRef.current?.setAttribute('data-bus-zoom', String(map.getZoom()));
    };
    fit();
    // 弹窗是从小到大展开的：只在挂载时 fit 会停在动画中途的尺寸上，
    // 缩放比数据范围大一倍，海岸线缩成一条线，湛江、香港看着就像落在海里。
    // 用 ResizeObserver 跟着容器真实尺寸重新对焦，动画结束那一帧也会触发。
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(() => fit()) : null;
    observer?.observe(map.getContainer());
    return () => {
      observer?.disconnect();
    };
  }, [busData, busLayerEnabled, expanded, journeyPreview, providerIndex, selectedBusLine, selectedBusRoute, selectedStop]);

  // 选中线路后把视野收到这条线：整个省的范围（湛江↔汕头约 6.5 度）在 1126px 宽里
  // 最多只能到 z7，海岸线是粗的；近看才能分清雷州半岛和北部湾，也才看得清上下车点。
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !busLayerEnabled || !busData || !selectedBusRoute) return;
    const provider = MAP_TILE_PROVIDERS[Math.min(providerIndex, MAP_TILE_PROVIDERS.length - 1)];
    const origin = busData.origins.find((entry) => entry.cityId === selectedBusRoute.originCityId);
    const bounds = L.latLngBounds([
      ...(origin ? [busPointForProvider(origin, provider)] : []),
      ...(origin?.stations ?? []).map((station) => busPointForProvider(station, provider)),
      ...selectedBusRoute.stations.map((station) => busPointForProvider(station, provider)),
      busPointForProvider(selectedBusRoute.destination, provider),
    ]);
    if (!bounds.isValid()) return;
    map.invalidateSize();
    // 刚重建的图层还没定位，带动画缩放会让 Leaflet 读 _leaflet_pos 时报错，这里直接跳。
    map.fitBounds(bounds.pad(0.12), { maxZoom: 10, animate: false });
    mapElementRef.current?.setAttribute('data-bus-zoom', String(map.getZoom()));
  }, [busData, busLayerEnabled, expanded, providerIndex, selectedBusRoute]);

  // 从搜索结果里点一条具体线路：选中它、把视野收到这条线，并弹出线路详情。
  const focusBusLine = (line: BusLine) => {
    setSelectedPlace(null);
    setClusterPlaces([]);
    setSelectedBusRoute(null);
    setSelectedBusLine(line);
    setSelectedStop(null);
    const map = mapRef.current;
    if (!map) return;
    const provider = MAP_TILE_PROVIDERS[Math.min(providerIndex, MAP_TILE_PROVIDERS.length - 1)];
    const points = line.stops.filter(isBusMapPoint).map((stop) => (
      line.coordinateSystem === 'wgs84'
        ? wgs84PointForProvider(stop, provider)
        : busPointForProvider(stop, provider)
    )).filter((point) => point != null);
    if (points.length < 2) return;
    const bounds = L.latLngBounds(points);
    if (!bounds.isValid()) return;
    const size = map.getSize();
    const mobile = window.matchMedia('(max-width: 639px)').matches;
    map.fitBounds(bounds.pad(0.1), {
      maxZoom: 12, animate: false,
      paddingTopLeft: [12, Math.min(104, size.y * 0.18)],
      paddingBottomRight: mobile ? [12, size.y * 0.5] : [Math.min(360, size.x * 0.38) + 24, 16],
    });
  };

  useEffect(() => {
    const map = mapRef.current;
    if (!map || !busLayerEnabled || !selectedStop) return;
    const provider = MAP_TILE_PROVIDERS[Math.min(providerIndex, MAP_TILE_PROVIDERS.length - 1)];
    const point = selectedStop.coordinateSystem === 'gcj02' ? busPointForProvider(selectedStop, provider) : wgs84PointForProvider(selectedStop, provider);
    map.setView(point, Math.max(12, map.getZoom()), { animate: false });
    const marker = L.circleMarker(point, {
      radius: 8, color: '#0369a1', weight: 3, fillColor: '#fff', fillOpacity: 1,
      className: 'bus-selected-stop',
    }).addTo(map);
    marker.getElement()?.setAttribute('data-stop-name', selectedStop.name);
    return () => { marker.remove(); };
  }, [busLayerEnabled, expanded, providerIndex, selectedStop]);

  const toggleBusLayer = () => {
    setNetworkDiagramOpen(false);
    if (busLayerEnabled) {
      setSelectedStop(null);
      setSelectedBusLine(null);
      setSelectedBusRoute(null);
      setJourneyOpen(false);
      setJourneyPreview(null);
      setNearbySelection(null);
    } else {
      setSelectedPlace(null);
      setClusterPlaces([]);
    }
    setBusLayerEnabled(!busLayerEnabled);
  };

  const toggleNetworkDiagram = () => {
    if (!expanded) onExpandedChange(true);
    setJourneyOpen(false);
    setJourneyPreview(null);
    setNetworkDiagramOpen((open) => !open);
  };

  const openExpandedMap = () => {
    setProviderIndex(0);
    onExpandedChange(true);
  };

  const mapSurface = (
    <div className={`destination-map relative overflow-hidden rounded-[22px] bg-[#f4f0e8] ${selectedBusLine || selectedStop ? 'max-sm:[&>[data-bus-panel]]:hidden' : ''} ${expanded ? (journeyOpen ? 'h-full' : 'h-full min-h-[280px]') : embedded ? 'h-[250px] sm:h-[280px]' : 'h-[280px] sm:h-[320px]'}`}>
      {/* While picking a destination let the Leaflet popup sit above the toolbar and sheet. */}
      <div ref={mapElementRef} className="h-full w-full has-[.bus-here-popup]:z-[1003]" aria-label="旅行目的地地图" />
      <div className="map-zoom-hint pointer-events-none absolute right-3 top-3 z-[1000] hidden rounded-full border border-white/80 bg-white/90 px-3 py-1.5 text-xs font-medium text-stone-700 shadow-sm backdrop-blur sm:block">
        滚轮缩放 · 放大后显示更细地点
      </div>
      <div className={`absolute left-14 top-2.5 z-[1000] flex max-w-[calc(100%-4rem)] flex-col items-start gap-1.5 ${journeyOpen ? 'max-sm:hidden' : ''}`}>
        {/* 旅行团和站点巴士是同一张地图上的两个可选图层，可以同时打开 */}
        <div className="map-layer-buttons flex items-center gap-1.5 whitespace-nowrap max-sm:[&>button]:min-h-10">
          <button
            type="button"
            onClick={() => setTourLayerEnabled((current) => !current)}
            aria-label={tourLayerEnabled ? `旅行团 · ${visiblePlaces.length} 个点` : '显示旅行团'}
            aria-pressed={tourLayerEnabled}
            className={tourLayerEnabled
              ? 'inline-flex items-center gap-1.5 rounded-full border border-orange-300 bg-orange-500 px-3 py-1.5 text-xs font-medium text-white shadow-sm transition'
              : 'inline-flex items-center gap-1.5 rounded-full border border-white/80 bg-white/90 px-3 py-1.5 text-xs font-medium text-stone-700 shadow-sm backdrop-blur transition hover:border-orange-200 hover:text-orange-700'}
          >
            <MapPinned className="h-3.5 w-3.5" />
            <span className="map-short">旅行团</span><span className="map-long">{tourLayerEnabled ? `旅行团 · ${visiblePlaces.length} 个点` : '显示旅行团'}</span>
          </button>
          <button
            type="button"
            onClick={toggleBusLayer}
            aria-label={busLayerEnabled ? '站点巴士' : '点亮巴士线路'}
            aria-pressed={busLayerEnabled}
            className={busLayerEnabled
              ? 'inline-flex items-center gap-1.5 rounded-full border border-sky-300 bg-sky-600 px-3 py-1.5 text-xs font-medium text-white shadow-sm transition'
              : 'inline-flex items-center gap-1.5 rounded-full border border-white/80 bg-white/90 px-3 py-1.5 text-xs font-medium text-stone-700 shadow-sm backdrop-blur transition hover:border-sky-200 hover:text-sky-700'}
          >
            <Bus className="h-3.5 w-3.5" />
            <span className="map-short">站点巴士</span>
            <span className="map-long">{busLayerEnabled ? `站点巴士${busData ? ` · ${busData.routes.length} 条线路` : ''}` : '点亮巴士线路'}</span>
          </button>
          <button
            type="button"
            onClick={toggleNetworkDiagram}
            aria-pressed={networkDiagramOpen}
            aria-label="打开城际巴士线网图"
            className={networkDiagramOpen
              ? 'inline-flex items-center gap-1.5 rounded-full border border-indigo-300 bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white shadow-sm transition'
              : 'inline-flex items-center gap-1.5 rounded-full border border-white/80 bg-white/90 px-3 py-1.5 text-xs font-medium text-stone-700 shadow-sm backdrop-blur transition hover:border-indigo-200 hover:text-indigo-700'}
          >
            <Map className="h-3.5 w-3.5" /> 城际线网
          </button>
        </div>
        {busLayerEnabled && !journeyOpen && tourLayerEnabled && <button type="button" onClick={() => { setTourLayerEnabled(false); setSelectedPlace(null); setClusterPlaces([]); }} className="rounded-full bg-teal-900 px-3 py-2 text-xs font-semibold text-white shadow-sm">只看巴士</button>}
        {busLayerEnabled && <button type="button" ref={journeyTrigger} aria-expanded={journeyOpen} onClick={() => {
          if (journeyOpen) closeJourney();
          else openJourney();
        }} className="inline-flex min-h-9 items-center gap-1.5 rounded-full border border-sky-200 bg-white px-3 text-xs font-semibold text-sky-800 shadow-sm hover:bg-sky-50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-sky-600">
          <Bus aria-hidden="true" className="h-3.5 w-3.5" /> 查路线
        </button>}
        {busLayerEnabled && (
          <span className="hidden rounded-full bg-white/85 px-2.5 py-1 text-[10px] leading-4 text-stone-500 shadow-sm backdrop-blur sm:block">
            {journeyPreview ? '实线为巴士段 · 虚线为自行衔接 · 非行车轨迹'
              : journeyOpen ? '选择一个方案后在地图查看'
              : focusedBusLine ? '已聚焦单条线路 · 关闭详情返回'
              : mapZoom < 11 ? '附近线路 · 点线看详情，继续放大看站点'
              : hasCityFilter ? '附近有站的线路更醒目 · 线越粗，班次越多'
              : '附近有站的线路更醒目 · 全部线路可在右侧查看'}
          </span>
        )}
        {showHeatLegend && (
          <div className="pointer-events-none flex items-center gap-1.5 rounded-full bg-white/95 px-2.5 py-1 text-[10px] font-medium text-stone-700 shadow-sm">
            <span aria-hidden="true" className="h-1.5 w-8 rounded-full bg-[linear-gradient(90deg,#0ea5e9,#10b981,#facc15,#ea580c,#dc2626)]" />
            颜色越暖，到这里的参考班次越多
          </div>
        )}
        {busLayerEnabled && busLoading && !busData && (
          <span className="rounded-full bg-white/85 px-2.5 py-1 text-[10px] text-stone-500 shadow-sm backdrop-blur">正在加载巴士线路…</span>
        )}
        {busLayerEnabled && !journeyOpen && (busLinesLoading || busLinesError || busLinesIncomplete) && (
          <div className="rounded-full bg-white/90 px-2.5 py-1 text-[10px] text-stone-600 shadow-sm">
            <span role="status">{busLinesLoading ? (busLineData ? '正在补充其他巴士线路…' : '正在加载线路明细…')
              : busLinesError ? '线路明细暂时无法加载' : '部分巴士线路未加载'}</span>
            {!busLinesLoading && <button type="button" onClick={retryBusLines} className="ml-2 font-medium text-sky-700 underline">重试</button>}
          </div>
        )}
        {busLayerEnabled && busError && (
          <button type="button" onClick={retryBusRoutes} className="inline-flex items-center gap-1 rounded-full bg-white/90 px-2.5 py-1 text-[10px] font-medium text-rose-600 shadow-sm backdrop-blur">
            <RefreshCw className="h-3 w-3" /> 线路加载失败，重试
          </button>
        )}
      </div>
      {selectedStop ? (
        <div role="region" aria-label="站点详情" className="absolute bottom-3 left-3 z-[1002] w-[304px] max-h-[48%] overflow-y-auto rounded-2xl border border-emerald-200 bg-white/95 p-3 shadow-lg backdrop-blur">
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0">
              <p className="text-[10px] font-medium uppercase tracking-[0.16em] text-emerald-600">站点详情</p>
              <h4 className="mt-0.5 text-sm font-semibold text-stone-900">{selectedStop.name}</h4>
              <p className="mt-0.5 text-[11px] text-stone-500">
                {selectedStop.catalog && `滴滴站点目录 · ${selectedStop.catalog.role === 'board' ? '上车点' : '下车点'}${selectedStop.catalog.county ? ` · ${selectedStop.catalog.county}` : ''}`}
                {stopAssociations.length > 0 && ` · ${stopAssociations.length} 条线路`}
              </p>
              <p className="mt-0.5 text-[11px] text-stone-500">
                {busLinesLoading
                  ? '正在加载线路明细…'
                  : busLinesError
                    ? '线路明细暂时无法加载'
                    : stopAssociations.length > 0
                      ? `${stopAssociations.length} 条线路 · ${stopAssociations.reduce((sum, item) => sum + item.line.departTimes.length, 0)} 个班次`
                      : '暂无可核验班次'}
                {busLinesError && <button type="button" className="ml-2 text-sky-700 underline" onClick={retryBusLines}>重试</button>}
              </p>
              <p className="mt-0.5 text-[10px] text-stone-500">
                {stopAssociations.length > 0 ? '下方时刻是线路发车参考，不是本站班次。' : '未收录明细不代表没有车。'}
              </p>
            </div>
            <button
              type="button"
              onClick={() => setSelectedStop(null)}
              aria-label="关闭站点详情"
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-stone-500 hover:bg-stone-100 hover:text-stone-900"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
          <div className="mt-2 space-y-1.5">
            {stopAssociations.map(({ line, roles }) => (
              <button
                key={line.id}
                type="button"
                onClick={() => focusBusLine(line)}
                className="w-full rounded-xl border border-stone-200 bg-white px-2.5 py-2 text-left transition-colors hover:border-sky-300 hover:bg-sky-50/60"
              >
                <span className="block truncate text-xs font-medium text-stone-800">{line.name}</span>
                <span className="mt-0.5 block truncate text-[10px] text-stone-500">
                  {[roles.has('board') && '可上车', roles.has('alight') && '可下车'].filter(Boolean).join(' · ')}
                </span>
                <span className="mt-0.5 block text-[10px] text-stone-500">
                  {line.departTimes.length > 0 ? `线路发车参考：${line.departTimes.join(' / ')}` : '发车时刻未提供'}
                </span>
                <span className="mt-0.5 block truncate text-[10px] text-stone-400">
                  {busLineIdentity(line).channel}
                  {line.supplierLabel ? ` · 供应商：${line.supplierLabel}` : ''}
                  {formatBusFare(line.priceFen) ? ` · 参考价 ${formatBusFare(line.priceFen)} 起` : ''}
                </span>
              </button>
            ))}

          </div>
        </div>
      ) : selectedBusLine && (
        <BusLineDetails key={selectedBusLine.id} line={selectedBusLine} onClose={() => setSelectedBusLine(null)} />
      )}
      {networkDiagramOpen && !busLineData && <div className="absolute inset-0 z-[1003] grid place-content-center gap-3 bg-white text-center text-sm">
        {busLinesError ? <button type="button" onClick={retryBusLines}>线路加载失败，点击重试</button> : '正在整理城际线路…'}
        <button type="button" onClick={() => setNetworkDiagramOpen(false)}>返回地图</button>
      </div>}
      {networkDiagramOpen && busLineData && <BusNetworkDiagram
        lines={busLineData.routes}
        originCity={selectedOrigins.length === 1 ? selectedOrigins[0] : undefined}
        incomplete={busLinesIncomplete}
        loading={busLinesLoading}
        onRetry={retryBusLines}
        onSelectLine={(line) => {
          if (!busLayerEnabled) setTourLayerEnabled(false);
          setBusLayerEnabled(true);
          setNetworkDiagramOpen(false);
          if (!visibleBusLines.includes(line)) {
            setOriginOverride(line.originCity ? [line.originCity] : []);
            setSelectedDestinations([]);
            setBusDestinationText('');
          }
          focusBusLine(line);
        }}
        onClose={() => setNetworkDiagramOpen(false)}
      />}
      {tileError && (
        <div className="absolute inset-0 z-[900] flex items-center justify-center bg-[#f4f0e8]/95 p-6 text-center">
          <div className="max-w-xs">
            <MapPinned className="mx-auto h-8 w-8 text-orange-500" />
            <p className="mt-3 text-sm font-semibold text-stone-800">底图暂时无法连接</p>
            <p className="mt-1 text-xs leading-5 text-stone-500">所有免费瓦片源都不可用，请稍后重试。</p>
            <button type="button" onClick={openExpandedMap} className="mt-3 inline-flex items-center gap-1 text-xs font-medium text-orange-700"><RefreshCw className="h-3.5 w-3.5" /> 重新尝试</button>
          </div>
        </div>
      )}
      {placesLoading && (
        <div className="absolute right-3 top-3 z-[1000] rounded-full border border-white/80 bg-white/90 px-3 py-1.5 text-xs text-stone-500 shadow-sm backdrop-blur">正在加载地点</div>
      )}
      {placesError && visiblePlaces.length === 0 && (
        <div className="absolute inset-x-3 bottom-3 z-[1000] flex items-center justify-between gap-3 rounded-2xl border border-stone-200 bg-white/95 px-3 py-2.5 text-xs text-stone-600 shadow-lg backdrop-blur">
          <span>地图线路数据暂时不可用。</span>
          <button type="button" onClick={() => void fetchTours()} className="inline-flex shrink-0 items-center gap-1 font-medium text-orange-700"><RefreshCw className="h-3.5 w-3.5" /> 重试</button>
        </div>
      )}
      <PlaceClusterPanel places={clusterPlaces} expanded={expanded} onSelect={(place) => { setClusterPlaces([]); setSelectedPlace(place); }} onClose={() => setClusterPlaces([])} />
      <PlaceToursPanel
        place={selectedPlace}
        tours={selectedTours}
        loading={selectedPlaceLoading}
        error={selectedPlaceError}
        onTourClick={openTourDetail}
        onClose={() => setSelectedPlace(null)}
        onRetry={() => selectedPlace ? void fetchToursForPlace(selectedPlace.placeId, true) : void fetchTours()}
        onLoadMore={() => selectedPlace && void fetchToursForPlace(selectedPlace.placeId)}
        hasMore={selectedPlaceHasMore}
        expanded={expanded}
      />
      {busLayerEnabled && !journeyOpen && busData && (expanded || selectedBusRoute) && (
        <BusRoutePanel
          origins={filteredBusOrigins}
          routes={filteredBusRoutes}
          detailLines={visibleBusLines}
          query={busDestinationText}
          nearbyFallback={nearbyEnabled && busLineData ? (
            <BusNearbyFallback key={nearbyKey} query={busDestinationText} places={nearbyPlaces} lines={busLineData.routes}
              origins={selectedOrigins} incomplete={busLinesIncomplete}
              onPreview={(preview) => setNearbySelection({ key: nearbyKey, preview })} />
          ) : busDestinationQuery && !visibleBusLines.length && busLinesError ? (
            <p className="text-xs text-stone-700">线路未加载，暂不能查附近车站。 <button type="button" className="text-sky-700 underline" onClick={retryBusLines}>重试</button></p>
          ) : undefined}
          stationMatches={stationMatches}
          onQueryChange={(text) => { clearBusBrowseFocus(); setBusDestinationText(text); }}
          prioritizeLines={mapZoom >= 11}
          originCities={originCities}
          selectedOrigins={selectedOrigins}
          destinationCities={destinationCities}
          selectedDestinations={selectedDestinations}
          onToggleDestination={toggleDestination}
          onClearDestinations={() => { clearBusBrowseFocus(); setSelectedDestinations([]); }}
          myCity={defaultOrigins[0] ?? null}
          onToggleOrigin={toggleOrigin}
          onSelectAllOrigins={selectAllOrigins}
          onUseMyCity={resetOrigins}
          selectedRoute={activeBusRoute}
          onSelect={(route) => {
            setSelectedPlace(null);
            setClusterPlaces([]);
            setSelectedBusLine(null);
            setSelectedStop(null);
            setSelectedBusRoute(route);
          }}
          onSelectLine={focusBusLine}
          onSelectStop={(stop) => {
            setSelectedPlace(null);
            setClusterPlaces([]);
            setSelectedBusRoute(null);
            setSelectedBusLine(null);
            setSelectedStop(stop);
          }}
          onClose={() => setSelectedBusRoute(null)}
          expanded={expanded}
        />
      )}
    </div>
  );

  const expandedDialog = expanded && (
    <div className="fixed inset-0 z-[60] flex items-end justify-center bg-stone-950/35 p-0 backdrop-blur-[2px] sm:items-center sm:p-6" role="dialog" aria-modal="true" aria-labelledby="map-dialog-title">
      <div className="flex h-[100dvh] w-full max-w-6xl flex-col overflow-hidden border border-stone-200 bg-white shadow-2xl max-sm:pb-[env(safe-area-inset-bottom)] max-sm:pt-[env(safe-area-inset-top)] sm:h-[min(90dvh,820px)] sm:rounded-[24px]">
        <div className="flex shrink-0 items-center justify-between border-b border-stone-200/80 px-4 py-1 sm:px-6 sm:py-3.5">
          {networkDiagramOpen ? <h2 id="map-dialog-title" className="font-semibold">大巴线路与时刻表</h2> : <div>
            <p className="hidden text-[11px] font-medium uppercase tracking-[0.2em] text-orange-600 sm:block">目的地地图</p>
            <h2 id="map-dialog-title" className="mt-0.5 font-semibold text-stone-950 sm:text-lg"><span className="sm:hidden">目的地地图</span><span className="hidden sm:inline">点地点，直接看对应旅行团</span></h2>
            {providerIndex < MAP_TILE_PROVIDERS.length && <p className="mt-0.5 hidden text-xs text-stone-400 sm:block">底图：{MAP_TILE_PROVIDERS[providerIndex].label}</p>}
          </div>}
          {!networkDiagramOpen && !journeyOpen && <button type="button" onClick={() => openJourney()} className="ml-auto mr-2 inline-flex min-h-11 items-center gap-1 rounded-full px-3 text-sm font-semibold text-sky-800 sm:hidden"><Bus className="h-4 w-4" />大巴查询</button>}
          <button type="button" onClick={() => { setNetworkDiagramOpen(false); setJourneyOpen(false); setJourneyPreview(null); onExpandedChange(false); }} aria-label="关闭地图" className="flex h-9 w-9 items-center justify-center rounded-full text-stone-500 transition-colors hover:bg-stone-100 hover:text-stone-900"><X className="h-5 w-5" /></button>
        </div>
        <div className={journeyOpen ? `grid min-h-0 flex-1 ${journeyPreview ? 'grid-rows-[minmax(0,1fr)_42%]' : 'grid-rows-[minmax(0,1fr)_18%]'} sm:grid-cols-[minmax(0,1fr)_minmax(290px,35%)] sm:grid-rows-1` : 'relative min-h-0 flex-1'}>
          {journeyOpen && <div className="relative min-h-0 overflow-hidden border-b border-sky-100 sm:order-2 sm:border-b-0 sm:border-l">
            <BusJourneyPanel lines={busLineData?.routes ?? []} ready={Boolean(busLineData)} loadingCatalog={placesLoading || busLoading || busLinesLoading || (!busData && !busError)}
              loadError={Boolean(busLinesError)} retry={retryBusLines} places={busPlaces} catalogIncomplete={Boolean(placesError || busError || busLinesIncomplete || busLinesError)}
              retryCatalog={() => { if (placesError) void fetchTours(); if (busError) retryBusRoutes(); if (busLinesIncomplete || busLinesError) retryBusLines(); }}
              initialDestination={mapDestination} selected={journeyPreview} onPreview={(journey, destination) => {
                setSelectedPlace(null); setClusterPlaces([]); setSelectedBusRoute(null); setSelectedBusLine(null); setSelectedStop(null);
                setShowMapDestination(Boolean(mapDestination && destination === mapDestination));
                setJourneyPreview(journey);
              }} onClose={closeJourney} />
          </div>}
          <div className={`relative min-h-0 min-w-0 overflow-hidden p-2 sm:p-3 ${journeyOpen ? '' : 'h-full'}`}>{mapSurface}</div>
        </div>
      </div>
    </div>
  );

  return (
    <>
      {/* 放大时不能卸载内嵌地图：它的组件状态（选中的地点、相近地点面板、
          已加载的地块、切换中的底图源）全在这里面，一卸载就全丢——用户点了
          「放大」本来是想接着看刚才那个点的团，结果回来是个空地图，还得重新点。
          展开态改用 portal 里的同一个实例，内嵌位置用占位撑住布局。 */}
      {embedded && (
        <section
          className={expanded
            ? 'hidden h-[280px] sm:block'
            : 'hidden rounded-[26px] border border-stone-200/80 bg-white/78 p-3 shadow-[0_20px_50px_rgba(28,25,23,0.07)] backdrop-blur sm:block'}
          aria-labelledby="embedded-destination-map-title"
          aria-hidden={expanded || undefined}
        >
          {expanded ? (
            // 展开时内嵌位置只留占位：头像标题留着会把 aria-labelledby 指向重复 id。
            <div className="mb-2 flex items-center justify-between gap-3 px-1">
              <p className="text-[11px] text-stone-400">地图已放大，关闭后回到这里。</p>
            </div>
          ) : (
            <>
              <div className="mb-2 flex items-center justify-between gap-3 px-1">
                <div className="min-w-0">
                  <p className="text-[11px] font-medium uppercase tracking-[0.18em] text-orange-600">线路目的地</p>
                  <h2 id="embedded-destination-map-title" className="mt-0.5 truncate text-base font-semibold text-stone-950">点地点，直接看对应旅行团</h2>
                </div>
                <button type="button" onClick={openExpandedMap} className="inline-flex h-8 shrink-0 items-center gap-1 rounded-full border border-stone-200 bg-white px-2.5 text-xs font-medium text-stone-700 shadow-sm transition-colors hover:border-orange-200 hover:bg-orange-50 hover:text-stone-950"><Map className="h-3.5 w-3.5 text-orange-600" /> 放大</button>
              </div>
              <p className="mb-2 px-1 text-[11px] text-stone-400">
                {placesLoading ? (
                  '正在加载已定位地点…'
                ) : (
                  <>
                    已定位 {visiblePlaces.length} 个地点
                    {approximateTourCount > 0 && ` · ${approximateTourCount} 条线路使用模糊坐标`}
                  </>
                )}
              </p>
              {mapSurface}
            </>
          )}
        </section>
      )}
      {!expanded && !embedded && (
        <section id="destination-map" className="px-4 py-3 sm:px-6 lg:px-8" aria-labelledby="destination-map-title">
          <div className="mx-auto max-w-7xl">
            <div className="mb-2 flex items-center justify-between gap-3 px-1">
              <div>
                <p className="text-[11px] font-medium uppercase tracking-[0.2em] text-orange-600">线路目的地</p>
                <h2 id="destination-map-title" className="mt-0.5 text-lg font-semibold text-stone-950">每个地点对应它的旅行团</h2>
              </div>
              <button type="button" onClick={openExpandedMap} className="inline-flex h-9 items-center gap-1.5 rounded-full border border-stone-200 bg-white px-3.5 text-sm font-medium text-stone-700 shadow-sm transition-colors hover:border-orange-200 hover:bg-orange-50 hover:text-stone-950"><Map className="h-4 w-4 text-orange-600" /> 放大地图</button>
            </div>
            <p className="mb-2 px-1 text-xs text-stone-400">
              已定位 {visiblePlaces.length} 个目的地
              {approximateTourCount > 0 && `，其中 ${approximateTourCount} 条线路使用模糊坐标`}。
            </p>
            {mapSurface}
          </div>
        </section>
      )}
      {expandedDialog && createPortal(expandedDialog, document.body)}
      <TourDetailModal summaryTour={selectedSummaryTour} resolvedTour={resolvedTour} status={detailStatus} error={detailError} loading={detailLoading} onClose={clearSelectedTour} />
    </>
  );
}
