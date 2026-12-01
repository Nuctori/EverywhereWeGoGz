import type { BusLine } from '@/types/bus';
import { isBusMapPoint } from './bus-map-layer';
import { busPointForProvider, wgs84PointForProvider } from './bus-route-geometry';
import { gcj02ToWgs84, type MapTileProvider } from './map-tile-pool';

// Roughly 13 km across Guangdong: suppress duplicate stops on the same
// service without merging well-separated destinations into one sample.
const ARRIVAL_CELL_DEGREES = 0.125;
export type BusHeatPoint = { point: [number, number]; departures: number };

function countReferenceDepartures(times: readonly string[]) {
  const minutes = new Set<number>();
  for (const value of times) {
    const clock = /^([01]?\d|2[0-3]):([0-5]\d)(?::[0-5]\d)?$/.exec(value.trim());
    if (clock) minutes.add(Number(clock[1]) * 60 + Number(clock[2]));
  }
  return minutes.size;
}

/** Reference line times, not station-specific timetables or real-time availability. */
export function buildBusHeatPoints(
  lines: readonly BusLine[], provider: MapTileProvider,
  matchesArrival?: (line: BusLine, stop: BusLine['stops'][number]) => boolean,
): BusHeatPoint[] {
  const samples = new Map<string, BusHeatPoint>();
  const seenLines = new Set<string>();
  for (const line of lines) {
    // Segment geometry doesn't associate departure times with branches. The
    // CYW catalog also pools times by line ID and drops the branch marker
    // when it picks one stop sequence. Neither can establish station service.
    if (line.segments !== undefined || line.id.startsWith('cyw-') || seenLines.has(line.id)) continue;
    seenLines.add(line.id);
    const departures = countReferenceDepartures(line.departTimes);
    if (!departures) continue;
    const convert = line.coordinateSystem === 'wgs84' ? wgs84PointForProvider : busPointForProvider;
    const seenStops = new Set<string>();
    for (const stop of line.stops) {
      if (stop.role !== 'alight' || (stop.precision && stop.precision !== 'node') || !isBusMapPoint(stop)) continue;
      if (matchesArrival && !matchesArrival(line, stop)) continue;
      // Key in a common coordinate system so changing the basemap cannot
      // change service density. Paint at a verified stop, not a cell center.
      const [lat, lng] = line.coordinateSystem === 'wgs84' ? [stop.lat, stop.lng] : gcj02ToWgs84(stop.lat, stop.lng);
      const key = `${Math.round(lat / ARRIVAL_CELL_DEGREES)}:${Math.round(lng / ARRIVAL_CELL_DEGREES)}`;
      if (seenStops.has(key)) continue;
      seenStops.add(key);
      const sample = samples.get(key);
      if (sample) sample.departures += departures;
      else samples.set(key, { point: convert(stop, provider), departures });
    }
  }
  return [...samples.values()];
}
