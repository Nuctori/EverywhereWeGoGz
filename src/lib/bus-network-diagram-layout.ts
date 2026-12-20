import type { BusNetworkCorridor } from './bus-network';

type DiagramPoint = { x: number; y: number; side: 'origin' | 'destination' | 'unknown' };
export type BusNetworkDiagramLayout = { positions: Map<string, DiagramPoint>; corridors: BusNetworkCorridor[]; height: number };

export function buildBusNetworkDiagramLayout(input: readonly BusNetworkCorridor[], width = 680): BusNetworkDiagramLayout {
  const corridors = [...input].sort((a, b) => b.tripCount - a.tripCount || b.lineCount - a.lineCount || a.key.localeCompare(b.key));
  const originNames = new Set(corridors.map((c) => c.originCity).filter((name) => name !== 'unknown'));
  const destinationNames = new Set(corridors.map((c) => c.destinationCity).filter((name) => name !== 'unknown'));
  const names = [...new Set(corridors.flatMap((c) => c.cityNodes))];
  const positions = new Map<string, DiagramPoint>();
  const groups: Record<DiagramPoint['side'], string[]> = { origin: [], destination: [], unknown: [] };
  for (const name of names) {
    const side = name === 'unknown' ? 'unknown' : originNames.has(name) && !destinationNames.has(name) ? 'origin' : destinationNames.has(name) && !originNames.has(name) ? 'destination' : originNames.has(name) ? 'origin' : 'destination';
    groups[side].push(name);
  }
  const rowGap = 62;
  const place = (side: DiagramPoint['side'], x: number) => groups[side].sort((a, b) => a.localeCompare(b)).forEach((name, index) => positions.set(name, { x, y: 44 + index * rowGap, side }));
  place('origin', 96); place('unknown', width / 2); place('destination', width - 96);
  const maxRows = Math.max(groups.origin.length, groups.destination.length, groups.unknown.length, 1);
  return { positions, corridors, height: Math.max(270, 88 + maxRows * rowGap) };
}
