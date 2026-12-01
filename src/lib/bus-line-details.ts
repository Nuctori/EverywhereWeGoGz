import { z } from 'zod';
import type { BusLine } from '@/types/bus';

// Stable IDs are assigned by the source builders, not inferred from the route name or carrier.
export function busLineIdentity(line: Pick<BusLine, 'id' | 'carrier' | 'supplierLabel'>) {
  const prefix = line.id.split('-')[0];
  const channel = new Map([
    ['qbs', '乔巴士'], ['didi', '滴滴站点巴士'], ['cx', '创想巴士'],
    ['cyw', '车盈网'], ['zhd', '智惠大巴'],
  ]).get(prefix) ?? '未提供';
  const supplier = line.supplierLabel?.trim() ?? '';
  const carrier = line.carrier?.trim() ?? '';
  return { channel, supplier, carrier: carrier === channel || carrier === supplier ? '' : carrier };
}

export function formatBusFare(fen: number | null) {
  return fen !== null && Number.isSafeInteger(fen) && fen > 0 ? `¥${(fen / 100).toFixed(2)}` : '';
}

export function busDetailFeed(id: string) {
  if (id.startsWith('cyw-')) return 'cyw';
  if (id.startsWith('zhd-')) return 'zhd';
  return null;
}

const stopSchema = z.object({
  name: z.string().min(1), role: z.enum(['board', 'alight']),
  lat: z.number().gte(-90).lte(90), lng: z.number().gte(-180).lte(180),
  arriveTime: z.string().optional(), precision: z.enum(['node', 'county', 'city']).optional(),
});
const stopListSchema = z.array(stopSchema).min(2).refine((stops) =>
  stops.some((stop) => stop.role === 'board') && stops.some((stop) => stop.role === 'alight'));
const linesSchema = z.object({ lines: z.array(z.object({ id: z.string(), stops: z.unknown() })) });

export function getBusDetailStops(payload: unknown, id: string) {
  const result = linesSchema.safeParse(payload);
  if (!result.success) return null;
  const matched = result.data.lines.find((line) => line.id === id);
  return stopListSchema.safeParse(matched?.stops).data ?? null;
}

export const busClock = /^([01]\d|2[0-3]):[0-5]\d$/;
const day = z.iso.date();
const clock = z.string().regex(busClock);
const fen = z.number().int().nonnegative();
const scheduleEntry = z.union([z.tuple([clock, fen, fen]), z.tuple([clock, fen, fen, fen])]);
const daysSchema = z.record(day, z.array(scheduleEntry).min(1));
const scheduleSchema = z.object({ generatedAt: day, schedule: z.record(z.string(), z.unknown()) });

export function getBusDetailSchedule(payload: unknown, id: string) {
  const result = scheduleSchema.safeParse(payload);
  if (!result.success || !Object.hasOwn(result.data.schedule, id)) return null;
  const parsed = daysSchema.safeParse(result.data.schedule[id]);
  if (!parsed.success || !Object.keys(parsed.data).length) return null;
  return { generatedAt: result.data.generatedAt, days: parsed.data };
}
