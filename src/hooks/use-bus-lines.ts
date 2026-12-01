import { useCallback, useEffect, useRef, useState } from 'react';
import { getDataUrl } from '@/lib/utils';
import { withRequestDeadline } from '@/lib/request-deadline';
import { busLineDataSchema } from '@/lib/runtime-schemas';
import type { BusLineData } from '@/types/bus';

type BusLinesState = {
  data: BusLineData | null;
  loading: boolean;
  error: string | null;
  incomplete: boolean;
};

const initialState: BusLinesState = {
  data: null,
  loading: false,
  error: null,
  incomplete: false,
};

/**
 * 线路明细（乔巴士）与站点数据分开加载：站点那份是滴滴的城市级站点，
 * 这份是具体某条线路的有序站点，只有打开图层时才请求。
 */
export function useBusLines(enabled: boolean) {
  const [state, setState] = useState<BusLinesState>(initialState);
  const requestRef = useRef<AbortController | null>(null);
  const dataRef = useRef<BusLineData | null>(null);
  const loadingRef = useRef(false);

  const load = useCallback(async (force = false) => {
    if (!force && (dataRef.current || loadingRef.current)) return;

    requestRef.current?.abort();
    const controller = new AbortController();
    requestRef.current = controller;
    loadingRef.current = true;
    setState((current) => ({ ...current, loading: true, error: null }));

    try {
      // A source is only published after decoding and validating its complete body.
      async function readSource(file: string, signal: AbortSignal): Promise<BusLineData> {
        const response = await fetch(getDataUrl(file), { signal });
        if (!response.ok) {
          void response.body?.cancel();
          throw new Error(`加载线路明细失败（${response.status}）`);
        }
        return busLineDataSchema.parse(await response.json());
      }
      const [primary, ...extras] = await withRequestDeadline(controller.signal, 12_000, (signal) => {
        const primary = readSource('bus-lines.json', signal).then((data) => {
          // Browse the primary routes as soon as they are validated. Keep the
          // catalog pending for trip planning, and keep existing results on retry.
          if (!controller.signal.aborted && !dataRef.current) {
            dataRef.current = data;
            setState((current) => ({ ...current, data }));
          }
          return data;
        });
        return Promise.allSettled([primary, ...['bus-lines-cx.json', 'bus-lines-cyw.json', 'bus-lines-zhd.json']
          .map((file) => readSource(file, signal))]);
      });
      if (controller.signal.aborted) return;
      if (primary.status === 'rejected') throw primary.reason;
      const available = [primary.value, ...extras.flatMap((entry) => entry.status === 'fulfilled' ? [entry.value] : [])];
      const data = {
        ...primary.value,
        source: { providers: available.flatMap((entry) => entry.source.providers) },
        routes: available.flatMap((entry) => entry.routes),
      };
      const incomplete = available.length !== 1 + extras.length;
      if (controller.signal.aborted) return;
      dataRef.current = data;
      loadingRef.current = false;
      setState({ data, loading: false, error: null, incomplete });
    } catch (error) {
      if (controller.signal.aborted) return;
      loadingRef.current = false;
      setState((current) => ({
        ...current,
        loading: false,
        error: error instanceof Error ? error.message : '加载线路明细失败',
      }));
    }
  }, []);

  useEffect(() => {
    if (!enabled) return;
    void load();
  }, [enabled, load]);

  useEffect(() => () => requestRef.current?.abort(), []);

  const retry = useCallback(() => void load(true), [load]);

  return { ...state, retry };
}
