import type { BusLine } from '../types/bus';

export type TripStatus = 'planned' | 'boarding' | 'in_transit' | 'arrived' | 'unknown';

export type TripStatusResult = {
  status: TripStatus;
  progress: number | null;
  /** Always false: this is schedule-based estimation, not realtime telemetry. */
  realtime: false;
  departure?: string;
  reason?: string;
};

export type BusNetworkCorridor = {
  key: string;
  originCity: string;
  destinationCity: string;
  lineCount: number;
  tripCount: number;
  representativeLine: BusLine;
  cityNodes: string[];
  lines: BusLine[];
};

const city = (value: string | undefined, fallback: string) => (value?.trim() || fallback);

/** Group lines by origin/destination city. Pure and deterministic. */
export function aggregateBusNetwork(lines: readonly BusLine[]): BusNetworkCorridor[] {
  const groups = new Map<string, BusLine[]>();
  for (const line of lines) {
    const originCity = city(line.originCity, 'unknown');
    const destinationCity = city(line.destinationCity, 'unknown');
    const key = `${originCity}→${destinationCity}`;
    const bucket = groups.get(key);
    if (bucket) bucket.push(line); else groups.set(key, [line]);
  }
  return [...groups.entries()].map(([key, bucket]) => {
    const sorted = [...bucket].sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
    const originCity = city(bucket[0].originCity, 'unknown');
    const destinationCity = city(bucket[0].destinationCity, 'unknown');
    return {
      key, originCity, destinationCity,
      lineCount: bucket.length,
      tripCount: bucket.reduce((sum, line) => sum + (line.departTimes?.length ?? 0), 0),
      representativeLine: sorted[0],
      cityNodes: [originCity, destinationCity],
      lines: sorted,
    };
  }).sort((a, b) => a.key.localeCompare(b.key));
}

function parseDurationMinutes(text?: string): number | null {
  if (!text) return null;
  const h = text.match(/(\d+(?:\.\d+)?)\s*(?:小时|h)/i);
  const m = text.match(/(\d+)\s*(?:分钟|min)/i);
  const value = (h ? Number(h[1]) * 60 : 0) + (m ? Number(m[1]) : 0);
  return value > 0 ? value : null;
}

/** Infer status from published departure schedule; never claims realtime. */
export function inferTripStatus(line: BusLine, now: Date = new Date(), departure?: string): TripStatusResult {
  const dep = departure ?? line.departTimes?.[0];
  if (!dep || !/^\d{1,2}:\d{2}$/.test(dep)) return { status: 'unknown', progress: null, realtime: false, reason: 'missing or invalid departure time' };
  const [hour, minute] = dep.split(':').map(Number);
  if (hour > 23 || minute > 59) return { status: 'unknown', progress: null, realtime: false, reason: 'invalid departure time' };
  const dateMatch = line.date?.match(/^(\d{4}-\d{2}-\d{2})(?:$|T)/);
  if (!dateMatch) return { status: 'unknown', progress: null, realtime: false, departure: dep, reason: 'operation date is not explicit' };
  const datePart = dateMatch[1];
  const duration = parseDurationMinutes(line.durationText);
  if (!duration) return { status: 'unknown', progress: null, realtime: false, departure: dep, reason: 'trusted duration is unavailable' };
  const departureAt = new Date(`${datePart}T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00`);
  if (Number.isNaN(departureAt.getTime())) return { status: 'unknown', progress: null, realtime: false, reason: 'invalid schedule date' };
  const deltaMin = (now.getTime() - departureAt.getTime()) / 60000;
  if (deltaMin < -30) return { status: 'planned', progress: 0, realtime: false, departure: dep };
  if (deltaMin < 0) return { status: 'boarding', progress: 0, realtime: false, departure: dep };
  if (deltaMin >= duration) return { status: 'arrived', progress: 1, realtime: false, departure: dep };
  return { status: 'in_transit', progress: Math.max(0, Math.min(1, deltaMin / duration)), realtime: false, departure: dep };
}
