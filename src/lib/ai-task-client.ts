const TASK_URL = 'https://ai.114124.xyz/v1/tasks'
const REQUEST_MS = 15_000
const TOTAL_MS = 10 * 60_000
const POLL_MS = 1_500

export function createTaskToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32))
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')
}

function checkToken(token: string) {
  if (!/^[a-f0-9]{64}$/.test(token)) throw new TypeError('Invalid AI task token')
}

function timeout() {
  return new DOMException('AI task timed out', 'TimeoutError')
}

// Race the timer explicitly: a stuck fetch (including a browser waking from
// suspension) need not settle promptly when its signal is aborted.
async function request(method: 'GET' | 'POST' | 'DELETE', token: string, deadline: number,
  signal: AbortSignal, body?: string): Promise<Response> {
  signal.throwIfAborted()
  const remaining = deadline - Date.now()
  if (remaining <= 0) throw timeout()
  const controller = new AbortController()
  const detach = () => controller.abort(signal.reason)
  signal.addEventListener('abort', detach, { once: true })
  const timer = setTimeout(() => controller.abort(timeout()), Math.min(remaining, REQUEST_MS))
  try {
    const interrupted = new Promise<never>((_, reject) => {
      controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true })
    })
    return await Promise.race([interrupted, fetch(TASK_URL, {
      method, credentials: 'omit', redirect: 'error', cache: 'no-store', referrerPolicy: 'no-referrer',
      headers: { 'X-Task-Token': token, ...(method === 'POST' ? { 'Content-Type': 'application/json' } : {}) },
      body, signal: controller.signal,
    })])
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', detach)
  }
}

function hidden() {
  return document.hidden || document.visibilityState === 'hidden'
}

function waitForPoll(delay: number, deadline: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted()
  return new Promise(resolve => {
    let timer: ReturnType<typeof setTimeout>
    function finish() {
      clearTimeout(timer)
      signal.removeEventListener('abort', finish)
      document.removeEventListener('visibilitychange', wake)
      window.removeEventListener('online', wake)
      window.removeEventListener('pageshow', wake)
      resolve()
    }
    function wake() {
      clearTimeout(timer)
      if (!hidden() || Date.now() >= deadline) finish()
      else timer = setTimeout(finish, deadline - Date.now())
    }
    signal.addEventListener('abort', finish, { once: true })
    document.addEventListener('visibilitychange', wake)
    window.addEventListener('online', wake)
    window.addEventListener('pageshow', wake)
    timer = setTimeout(wake, Math.min(delay, deadline - Date.now()))
  })
}

export async function fetchAiTask(
  token: string, body: string, signal: AbortSignal, onAccepted?: () => void, accepted = false,
): Promise<Response> {
  checkToken(token)
  const deadline = Date.now() + TOTAL_MS
  let failures = 0
  let method: 'GET' | 'POST' = 'GET'
  // Always run the initial lookup + missing-task submission, even if hidden.
  for (;;) {
    signal.throwIfAborted()
    if (Date.now() >= deadline) throw timeout()
    let response: Response | undefined
    try {
      response = await request(method, token, deadline, signal, method === 'POST' ? body : undefined)
    } catch (error) {
      signal.throwIfAborted()
      if (!(error instanceof TypeError || (error instanceof Error &&
        ['NetworkError', 'TimeoutError', 'AbortError'].includes(error.name)))) throw error
    }
    signal.throwIfAborted()
    if (Date.now() >= deadline) throw timeout()
    if (response) {
      const { status } = response
      if (status === 405 || status === 501 || (method === 'POST' && status === 404)) {
        throw Object.assign(new Error('AI task endpoint unsupported'), {
          name: 'AiTaskUnsupportedError', code: 'AI_TASK_UNSUPPORTED', status,
        })
      }
      if (method === 'GET' && status === 404 && !accepted) {
        method = 'POST'
        continue
      }
      if (status === 202 || status === 200) {
        accepted = true
        onAccepted?.()
        onAccepted = undefined
        signal.throwIfAborted()
      }
      if (status === 202) {
        failures = 0
      } else if (method !== 'GET' || ![408, 502, 503, 504].includes(status) || failures >= 3) {
        return response // Do not parse, clone or consume the completed SSE/JSON.
      }
    }
    // Lost POST acknowledgement? Check first; only a fresh 404 allows replay.
    method = 'GET'
    if (response?.status !== 202) failures++
    const delay = Math.min(10_000, POLL_MS * 2 ** Math.min(failures, 3))
    do {
      await waitForPoll(delay, deadline, signal)
      signal.throwIfAborted()
      if (Date.now() >= deadline) throw timeout()
    } while (hidden())
  }
}

export async function cancelAiTask(token: string): Promise<void> {
  checkToken(token)
  const response = await request('DELETE', token, Date.now() + REQUEST_MS, new AbortController().signal)
  if (!response.ok && response.status !== 404 && response.status !== 410) {
    throw new Error(`AI task cancellation failed (${response.status})`)
  }
}
