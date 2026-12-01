import type { BusLine } from '@/types/bus';
import { isBusMapPoint } from './bus-map-layer';
import { busPointForProvider, wgs84PointForProvider } from './bus-route-geometry';
import type { MapTileProvider } from './map-tile-pool';

export const BUS_HEATMAP_MIN_ZOOM = 13;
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
export function buildBusHeatPoints(lines: readonly BusLine[], provider: MapTileProvider): BusHeatPoint[] {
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
      if ((stop.precision && stop.precision !== 'node') || !isBusMapPoint(stop)) continue;
      const point = convert(stop, provider);
      // Metre-scale cell: merge identical positions across coordinate systems
      // without moving the hotspot or merging distinct nearby stops.
      const key = `${Math.round(point[0] * 1e5)}:${Math.round(point[1] * 1e5)}`;
      if (seenStops.has(key)) continue;
      seenStops.add(key);
      const sample = samples.get(key);
      if (sample) sample.departures += departures;
      else samples.set(key, { point, departures });
    }
  }
  return [...samples.values()];
}
