import { busLineDataSchema } from '@/lib/runtime-schemas';

self.onmessage = ({ data }: MessageEvent<{ file: string; bytes: ArrayBuffer }>) => {
  const { file, bytes } = data;
  try {
    const catalog = busLineDataSchema.parse(JSON.parse(new TextDecoder().decode(bytes)));
    self.postMessage({ file, catalog });
  } catch {
    self.postMessage({ file, error: '线路明细格式错误' });
  }
};
