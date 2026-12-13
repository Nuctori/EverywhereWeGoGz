import type { BusLine, BusRouteData } from '@/types/bus';
import { busDistanceMeters, busStopWgs84, type BusJourneyEndpoint } from './bus-journey';
import { isBusMapPoint } from './bus-map-layer';
import { gcj02ToWgs84 } from './map-tile-pool';
import { withRequestDeadline } from './request-deadline';

export type BusPlace = BusJourneyEndpoint & { id: string; context: string; kind: NonNullable<BusJourneyEndpoint['kind']>; external?: boolean };
type CatalogPlace = { name: string; city?: string; province?: string; locality?: string; latitude: number; longitude: number; level?: string; confidence?: string };
type PlaceResolution = { type: 'found'; place: BusPlace } | { type: 'choices'; places: BusPlace[] } | { type: 'missing' };

const normalize = (text: string) => text.normalize('NFKC').toLowerCase().replace(/[\p{P}\p{Z}\s]+/gu, '');
const withoutCitySuffix = (text: string) => text.replace(/(?:特别行政区|自治州|地区|市)$/u, '');
const contextKey = (text: string) => normalize(text).replace(/(?:特别行政区|自治州|地区|省|市)/gu, '');
const cityKey = (text: string) => withoutCitySuffix(normalize(text));
const displayContext = (...parts: (string | undefined)[]) => [...new Set(parts.filter(Boolean))].join(' · ');

export function buildBusPlaces(lines: readonly BusLine[], catalog: BusRouteData | null, places: readonly CatalogPlace[]): BusPlace[] {
  const entries: BusPlace[] = [];
  const locations = new Map<string, BusPlace[]>();
  function add(name: string, context: string, lat: number, lng: number, kind: BusPlace['kind']) {
    if (!name.trim() || !isBusMapPoint({ lat, lng })) return;
    const key = JSON.stringify([kind, kind === 'city' ? cityKey(name) : normalize(name)]);
    const group = locations.get(key) ?? [];
    const contextParts = (value: string) => value.split(' · ').map(contextKey).filter(Boolean);
    const incoming = contextParts(context);
    if (group.some((p) => {
      const existing = contextParts(p.context);
      const compatible = incoming.every((part) => existing.includes(part)) || existing.every((part) => incoming.includes(part));
      return compatible && busDistanceMeters(p, { lat, lng }) <= (kind === 'city' ? 5_000 : 120);
    })) return;
    const place = { id: `${key}:${group.length}`, name, context, lat, lng, kind };
    group.push(place);
    locations.set(key, group);
    entries.push(place);
  }
  // Use catalog city coordinates, not an average of whichever bus stops are loaded.
  for (const place of places) {
    if (place.confidence === 'low' || !['city', 'district', 'town', 'poi'].includes(place.level ?? '')) continue;
    const kind = place.level === 'city' ? 'city' : place.level === 'poi' ? 'place' : 'area';
    add(place.name, displayContext(place.province, kind !== 'city' ? place.city : undefined, place.locality), place.latitude, place.longitude, kind);
  }
  for (const origin of catalog?.origins ?? []) {
    const [lat, lng] = gcj02ToWgs84(origin.lat, origin.lng);
    add(origin.name, '', lat, lng, 'city');
    for (const station of origin.stations) {
      const [sLat, sLng] = gcj02ToWgs84(station.lat, station.lng);
      add(station.name, displayContext(origin.name, station.county), sLat, sLng, 'stop');
    }
  }
  for (const route of catalog?.routes ?? []) {
    const city = route.destination;
    const [lat, lng] = gcj02ToWgs84(city.lat, city.lng);
    add(city.name, '', lat, lng, 'city');
    for (const station of route.stations) {
      const [sLat, sLng] = gcj02ToWgs84(station.lat, station.lng);
      add(station.name, displayContext(city.name, station.county), sLat, sLng, 'stop');
    }
  }
  for (const line of lines) {
    for (const stop of line.stops) {
      const point = busStopWgs84(stop, line);
      if (point) add(stop.name, (stop.role === 'board' ? line.originCity : line.destinationCity) ?? '', point.lat, point.lng, 'stop');
    }
  }
  return entries;
}

// Catalog entries are replaced, not mutated, when another feed arrives.
const searchKeys = new WeakMap<BusPlace, { name: string; context: string; shortName: string; qualified: string }>();
const byName = new Intl.Collator('zh-Hans-CN');
function placeScore(place: BusPlace, needle: string, qualifiedNeedle: string, cityNeedle: string) {
  let keys = searchKeys.get(place);
  if (!keys) {
    const name = normalize(place.name);
    keys = { name, context: contextKey(place.context), shortName: place.kind === 'city' ? withoutCitySuffix(name) : name,
      qualified: contextKey(`${place.context}${place.name}`) };
    searchKeys.set(place, keys);
  }
  const { name, context, shortName, qualified } = keys;
  if (name === needle || (place.kind === 'city' && shortName === cityNeedle)) return 0;
  // Context can be supplied with or without administrative suffixes.
  if (qualified === qualifiedNeedle || (context && qualified.endsWith(qualifiedNeedle) && qualifiedNeedle.endsWith(shortName))) return 0;
  if (needle.length < 2) return Infinity;
  if (name.startsWith(needle)) return 1;
  if (name.includes(needle) || (context && qualified.includes(qualifiedNeedle))) return 2;
  return Infinity;
}

function rankedPlaces(places: readonly BusPlace[], text: string) {
  const needle = normalize(text);
  if (!needle) return [];
  const qualified = contextKey(needle);
  const city = withoutCitySuffix(needle);
  const matches = [];
  for (const place of places) {
    const order = placeScore(place, needle, qualified, city);
    if (Number.isFinite(order)) matches.push({ place, order });
  }
  return matches.sort((a, b) => a.order - b.order || a.place.name.length - b.place.name.length || byName.compare(a.place.name, b.place.name));
}

export function findBusPlaces(places: readonly BusPlace[], text: string): BusPlace[] {
  return rankedPlaces(places, text).slice(0, 6).map(({ place }) => place);
}

export function describeBusChoice(place: BusPlace, neighbors: readonly BusPlace[]) {
  const collision = neighbors.some((other) => other.id !== place.id
    && normalize(other.name) === normalize(place.name) && normalize(other.context) === normalize(place.context));
  return displayContext(place.context, collision ? `坐标 ${place.lat.toFixed(5)}, ${place.lng.toFixed(5)}` : undefined);
}

function pickPlaces(places: readonly BusPlace[], text: string): PlaceResolution {
  const ranked = rankedPlaces(places, text);
  if (!ranked.length) return { type: 'missing' };
  const best = ranked[0];
  const choices = ranked.filter(({ order }) => order === best.order);
  if (best.order === 0 && choices.length === 1) return { type: 'found', place: best.place };
  return { type: 'choices', places: choices.slice(0, 6).map(({ place }) => place) };
}

type PhotonFeature = {
  properties?: { name?: unknown; city?: unknown; district?: unknown; county?: unknown; state?: unknown; country?: unknown; type?: unknown };
  geometry?: { coordinates?: unknown };
};

export async function resolveBusPlace(places: readonly BusPlace[], query: string, signal: AbortSignal, request: typeof fetch = fetch, allowExternal = true): Promise<PlaceResolution> {
  const local = pickPlaces(places, query);
  if (local.type !== 'missing') return local;
  if (!allowExternal || normalize(query).length < 2) return { type: 'missing' };
  const url = new URL('https://photon.komoot.io/api/');
  url.search = new URLSearchParams({ q: query.trim(), limit: '8', lang: 'default' }).toString();
  const data = await withRequestDeadline(signal, 7000, async (scoped) => {
    const response = await request(url, { signal: scoped, credentials: 'omit', referrerPolicy: 'no-referrer' });
    if (!response.ok) throw new Error(`Geocoder returned HTTP ${response.status}`);
    return await response.json() as { features?: PhotonFeature[] } | null;
  });
  if (!Array.isArray(data?.features)) throw new Error('Malformed geocoder response');
  const resolved: BusPlace[] = [];
  for (const [index, feature] of data.features.slice(0, 8).entries()) {
    const coordinates = feature?.geometry?.coordinates;
    const p = feature?.properties;
    if (!Array.isArray(coordinates) || !p || typeof p.name !== 'string' || !p.name.trim()) continue;
    const [lng, lat] = coordinates;
    if (typeof lng !== 'number' || typeof lat !== 'number' || !isBusMapPoint({ lng, lat })) continue;
    const labels = [p.country, p.state, p.county, p.city, p.district].filter((label): label is string => typeof label === 'string' && label !== p.name);
    const context = displayContext(...labels);
    const kind = p.type === 'city' ? 'city' : ['district', 'county', 'locality'].includes(String(p.type)) ? 'area' : 'place';
    resolved.push({ id: `photon:${index}:${lat}:${lng}`, name: p.name, context, kind, lat, lng, external: true });
  }
  const match = pickPlaces(resolved, query);
  // A provider's exact spelling does not establish that a same-named place
  // is the one the user meant. Always expose its location before routing.
  return match.type === 'found' ? { type: 'choices', places: [match.place] } : match;
}
