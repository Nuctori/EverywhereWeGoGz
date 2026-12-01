import type { BusLine, BusLineStop } from '@/types/bus';
import { isBusMapPoint } from './bus-map-layer';
import type { BusGeoPoint } from './bus-route-geometry';
import { gcj02ToWgs84 } from './map-tile-pool';

export type BusJourneyEndpoint = BusGeoPoint & { name: string; kind?: 'city' | 'area' | 'place' | 'stop' };
export type BusJourneyStop = BusGeoPoint & { name: string; index: number };
export type BusJourneyLeg = { line: BusLine; board: BusJourneyStop; alight: BusJourneyStop };
export type BusJourney = {
  id: string;
  legs: [BusJourneyLeg] | [BusJourneyLeg, BusJourneyLeg];
  originMeters: number;
  destinationMeters: number;
  transferMeters: number;
};

// This is an independently arranged connection, not a walkability or timetable test.
const MAX_CONNECTION_METERS = 10_000;
const MAX_LOCAL_METERS = 25_000;
const MAX_CITY_METERS = 45_000;
const CONNECTION_CELL_DEGREES = 0.1;
const RAD = Math.PI / 180;

export function busDistanceMeters(a: BusGeoPoint, b: BusGeoPoint) {
  const h = Math.sin((a.lat - b.lat) * RAD / 2) ** 2
    + Math.cos(a.lat * RAD) * Math.cos(b.lat * RAD) * Math.sin((a.lng - b.lng) * RAD / 2) ** 2;
  return 12_742_000 * Math.asin(Math.sqrt(Math.min(1, h)));
}

export function busStopWgs84(stop: BusLineStop, line: BusLine): BusGeoPoint | null {
  // Do not use the source's known city/county proxies as bus stop geometry.
  if (!isBusMapPoint(stop) || (stop.precision && stop.precision !== 'node')) return null;
  if (line.coordinateSystem === 'wgs84') return { lat: stop.lat, lng: stop.lng };
  const [lat, lng] = gcj02ToWgs84(stop.lat, stop.lng);
  return { lat, lng };
}

type Candidate = { leg: BusJourneyLeg; access: number; length: number; progress: number };

function keepNonDominated(byStop: Map<number, Candidate[]>, index: number, next: Candidate) {
  // For a shared connection point, a shorter leg can pass the detour guard
  // even if its stop is farther from the person's origin or destination.
  const prior = byStop.get(index) ?? [];
  const dominates = (a: Candidate, b: Candidate) => a.access <= b.access && a.length <= b.length && a.progress >= b.progress;
  if (prior.some((p) => dominates(p, next))) return;
  byStop.set(index, [...prior.filter((p) => !dominates(next, p)), next]);
}

function* servicePairs(line: BusLine): Generator<readonly [number, number]> {
  // An explicit (even empty) set overrides the inferred directional service.
  if (line.segments !== undefined) {
    yield* line.segments;
    return;
  }
  const pickup: number[] = [];
  for (const [index, stop] of line.stops.entries()) {
    if (stop.role === 'board') pickup.push(index);
    else for (const from of pickup) yield [from, index];
  }
}

// Approximate South China coverage envelope, not an administrative boundary or service guarantee.
export function isNearbyBusDestination(point: BusGeoPoint) {
  return point.lat >= 19 && point.lat <= 27 && point.lng >= 104.5 && point.lng <= 119.5;
}

export function planBusJourneys(lines: readonly BusLine[], origin: BusJourneyEndpoint, destination: BusJourneyEndpoint, options?: { nearbyFromCity: string }): BusJourney[] {
  if (!isBusMapPoint(origin) || !isBusMapPoint(destination) || (options && !isNearbyBusDestination(destination))) return [];
  const fromLimit = origin.kind === 'city' ? MAX_CITY_METERS : MAX_LOCAL_METERS;
  const toLimit = !options && destination.kind === 'city' ? MAX_CITY_METERS : MAX_LOCAL_METERS;
  const results: BusJourney[] = [];
  const outbound: Candidate[] = [];
  const connections = new Map<string, Candidate[]>();
  const cell = (value: number) => Math.floor(value / CONNECTION_CELL_DEGREES);
  const keyAt = (lat: number, lng: number) => `${lat}:${lng}`;
  const directDistance = busDistanceMeters(origin, destination);

  const accessScore = (a: number, b: number) => options ? b : a + b;
  for (const line of lines) {
    const points = line.stops.map((stop, index) => {
      const point = busStopWgs84(stop, line);
      if (!point) return null;
      const access = busDistanceMeters(point, stop.role === 'board' ? origin : destination);
      // Compare the station's access to the intended endpoint versus the other
      // endpoint. Together these margins reject a net backward whole journey.
      const progress = busDistanceMeters(point, stop.role === 'board' ? destination : origin) - access;
      return { stop: { ...point, name: stop.name, index }, access, progress };
    });
    const first = new Map<number, Candidate[]>();
    const second = new Map<number, Candidate[]>();
    let direct: BusJourney | undefined;
    for (const [i, j] of servicePairs(line)) {
      const start = points[i];
      const end = points[j];
      if (!start || !end || line.stops[i].role !== 'board' || line.stops[j].role !== 'alight') continue;
      // A line's catalog origin can be stale or describe a different pickup variant.
      const canBoard = start.access <= fromLimit && (!options || line.originCity === options.nearbyFromCity);
      const canAlight = end.access <= toLimit;
      if (!canBoard && !canAlight) continue;
      const leg = { line, board: start.stop, alight: end.stop };
      const length = busDistanceMeters(leg.board, leg.alight);
      if (length < 100) continue;
      if (canBoard) keepNonDominated(first, j, { leg, access: start.access, length, progress: start.progress });
      if (canAlight) keepNonDominated(second, i, { leg, access: end.access, length, progress: end.progress });
      if (canBoard && canAlight && start.progress + end.progress > 0 && accessScore(start.access, end.access) < (direct ? accessScore(direct.originMeters, direct.destinationMeters) : Infinity)) {
        direct = { id: JSON.stringify([line.id]), legs: [leg], originMeters: start.access, destinationMeters: end.access, transferMeters: 0 };
      }
    }
    if (direct) results.push(direct);
    for (const group of first.values()) outbound.push(...group);
    for (const candidate of [...second.values()].flat()) {
      const { lat, lng } = candidate.leg.board;
      const key = keyAt(cell(lat), cell(lng));
      const group = connections.get(key);
      if (group) group.push(candidate);
      else connections.set(key, [candidate]);
    }
  }

  const rank = (a: BusJourney, b: BusJourney) => (
    // Nearby mode prioritizes direct service, then exact remaining straight-line distance.
    (options ? a.legs.length - b.legs.length || a.destinationMeters - b.destinationMeters : 0)
    // General journey mode uses a 100 m precision bucket for effectively tied access.
    || Math.round((a.originMeters + a.destinationMeters) / 100) - Math.round((b.originMeters + b.destinationMeters) / 100)
    || a.legs.length - b.legs.length
    || a.transferMeters - b.transferMeters
    || a.originMeters + a.destinationMeters - b.originMeters - b.destinationMeters
    || a.id.localeCompare(b.id)
  );
  const transferByLines = new Map<string, BusJourney>();
  for (const first of outbound) {
    const { lat, lng } = first.leg.alight;
    const latRadius = MAX_CONNECTION_METERS / 110_000;
    const lngRadius = latRadius / Math.max(0.01, Math.cos((Math.abs(lat) + latRadius) * RAD));
    for (let x = cell(lat - latRadius); x <= cell(lat + latRadius); x++) {
      for (let y = cell(lng - lngRadius); y <= cell(lng + lngRadius); y++) {
        for (const second of connections.get(keyAt(x, y)) ?? []) {
          if (first.leg.line.id === second.leg.line.id || first.progress + second.progress <= 0) continue;
          const transferMeters = busDistanceMeters(first.leg.alight, second.leg.board);
          if (transferMeters > MAX_CONNECTION_METERS) continue;
          // Exclude obviously circuitous combinations (e.g. out of town and back).
          const distance = first.length + transferMeters + second.length;
          if (distance > directDistance * 1.8 + 15_000) continue;
          const id = JSON.stringify([first.leg.line.id, second.leg.line.id]);
          const journey: BusJourney = {
            id, legs: [first.leg, second.leg], originMeters: first.access,
            destinationMeters: second.access, transferMeters,
          };
          const previous = transferByLines.get(id);
          if (!previous || rank(journey, previous) < 0) transferByLines.set(id, journey);
        }
      }
    }
  }
  const ordered = [...results, ...transferByLines.values()].sort(rank);
  // Retain the best alternative by type when numerous similar routes saturate the list.
  const top = ordered.slice(0, 5);
  if (top.length === 5 && top.every((entry) => entry.legs.length === top[0].legs.length)) {
    const alternative = ordered.find((entry) => entry.legs.length !== top[0].legs.length);
    if (alternative) top[4] = alternative;
  }
  return top;
}
