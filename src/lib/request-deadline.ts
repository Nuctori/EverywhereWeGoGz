/** Bound the complete asynchronous operation without requiring AbortSignal.any/timeout. */
export async function withRequestDeadline<T>(parent: AbortSignal, milliseconds: number, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const cancel = () => controller.abort(parent.reason);
  if (parent.aborted) cancel();
  else parent.addEventListener('abort', cancel, { once: true });
  const timer = setTimeout(() => controller.abort(new DOMException('Request exceeded its deadline', 'TimeoutError')), milliseconds);
  try {
    return await run(controller.signal);
  } finally {
    clearTimeout(timer);
    parent.removeEventListener('abort', cancel);
  }
}
