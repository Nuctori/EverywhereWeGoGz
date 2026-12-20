import type { BusNetworkCorridor } from './bus-network';

export type Direction = 'outbound' | 'inbound';

/** One focused hub per view. Each branch has its own label row; a shared
 * stroke is a bundle of direct services, never a chain of intermediate stops. */
export function buildBusNetworkDiagramLayout(input: readonly BusNetworkCorridor[]) {
  const outbound = new Map<string, BusNetworkCorridor[]>();
  const inbound = new Map<string, BusNetworkCorridor[]>();
  const other = [] as BusNetworkCorridor['lines'];
  let localCount = 0;
  for (const corridor of input) {
    const { originCity, destinationCity } = corridor;
    if (originCity === 'unknown' || destinationCity === 'unknown' || originCity === destinationCity) {
      if (originCity !== 'unknown' && originCity === destinationCity) localCount += corridor.lineCount;
      other.push(...corridor.lines);
      continue;
    }
    if (!outbound.has(originCity)) outbound.set(originCity, []);
    if (!inbound.has(destinationCity)) inbound.set(destinationCity, []);
    outbound.get(originCity)!.push(corridor);
    inbound.get(destinationCity)!.push(corridor);
  }
  function index(groups: Map<string, BusNetworkCorridor[]>) {
    return [...groups].map(([city, branches]) => {
      branches.sort((a, b) => b.tripCount - a.tripCount || b.lineCount - a.lineCount || a.key.localeCompare(b.key, 'zh'));
      const count = branches.reduce((n, branch) => n + branch.lineCount, 0);
      return { city, branches, count };
    }).sort((a, b) => b.count - a.count || a.city.localeCompare(b.city, 'zh'));
  }
  return { outbound: index(outbound), inbound: index(inbound), other, localCount };
}
