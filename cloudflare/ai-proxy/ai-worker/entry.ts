import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';
import proxy, { ALLOWED_ORIGINS, runFreeTask } from './worker.ts';

type Chat = Record<string, unknown>;
type Env = Record<string, string> & {
  AI_TASKS: Workflow<Chat>;
  TASK_CREATE: RateLimit;
  TASK_READ: RateLimit;
};
type Replay = { data: string; type: string; upstream: string; status: number };
const INPUT_LIMIT = 256 * 1024;
const OUTPUT_LIMIT = 720 * 1024; // base64 + metadata must fit a Workflow step result
class TooLarge extends Error {}

async function bounded(message: Request | Response, limit: number) {
  if (Number(message.headers.get('Content-Length')) > limit) throw new TooLarge();
  const reader = message.body?.getReader();
  if (!reader) throw new Error('empty');
  const bytes = new Uint8Array(limit);
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return bytes.subarray(0, size);
    if (size + value.length > limit) {
      void reader.cancel().catch(() => {});
      throw new TooLarge();
    }
    bytes.set(value, size);
    size += value.length;
  }
}

function only(obj: unknown, keys: string[]): boolean {
  return !!obj && typeof obj === 'object' && !Array.isArray(obj) && Object.keys(obj).every(k => keys.includes(k));
}

async function parseChat(request: Request): Promise<Chat> {
  const raw = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(await bounded(request, INPUT_LIMIT));
  const body = JSON.parse(raw);
  if (!only(body, ['messages', 'model', 'stream', 'stream_options', 'max_tokens', 'temperature', 'response_format', 'thinking']) ||
      body.stream !== true || !Array.isArray(body.messages) || !body.messages.length || body.messages.length > 128 ||
      !body.messages.every((m: Chat) => only(m, ['role', 'content']) && ['system', 'user', 'assistant'].includes(String(m.role)) && typeof m.role === 'string' && typeof m.content === 'string') ||
      ('model' in body && typeof body.model !== 'string') ||
      ('max_tokens' in body && (!Number.isInteger(body.max_tokens) || body.max_tokens < 1 || body.max_tokens > 16384)) ||
      ('temperature' in body && (!Number.isFinite(body.temperature) || body.temperature < 0 || body.temperature > 2)) ||
      ('stream_options' in body && (!only(body.stream_options, ['include_usage']) || typeof body.stream_options.include_usage !== 'boolean')) ||
      ('thinking' in body && (!only(body.thinking, ['type']) || body.thinking.type !== 'disabled')) ||
      ('response_format' in body && (!only(body.response_format, ['type']) || body.response_format.type !== 'json_object'))) {
    throw new Error('invalid chat');
  }
  // Do not persist the client model or any unforwarded parameters.
  delete body.model;
  delete body.stream_options;
  return body;
}

export class AiTasks extends WorkflowEntrypoint<Env, Chat> {
  async run(event: WorkflowEvent<Chat>, step: WorkflowStep) {
    return step.do('infer', { retries: { limit: 0, delay: '1 second' }, timeout: '3 minutes' }, async () => {
      try {
        const res = await runFreeTask(this.env, event.payload);
        if (!res.ok) return null;
        const bytes = await bounded(res, OUTPUT_LIMIT);
        let binary = '';
        for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
        return { data: btoa(binary), type: res.headers.get('content-type')!,
          upstream: res.headers.get('x-ewg-upstream')!, status: res.status };
      } catch { return null; } // never persist an exception containing provider/request data
    });
  }
}

async function tasks(request: Request, env: Env) {
  const { method, headers } = request;
  const origin = headers.get('Origin') || '';
  if (!ALLOWED_ORIGINS.has(origin)) return new Response(null, { status: 403 });
  const cors = {
    'Access-Control-Allow-Origin': origin, 'Vary': 'Origin', 'Cache-Control': 'private, no-store',
    'Access-Control-Allow-Methods': 'POST, GET, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-Task-Token',
    'Access-Control-Expose-Headers': 'X-EWG-Upstream, Retry-After',
    'X-Content-Type-Options': 'nosniff',
  };
  const reply = (status: number, state: string) => Response.json({ status: state }, {
    status, headers: { ...cors, ...(status === 429 ? { 'Retry-After': '60' } : {}) },
  });
  if (new URL(request.url).search || ['authorization', 'proxy-authorization', 'cookie', 'x-api-key', 'api-key'].some(k => headers.has(k))) return reply(400, 'invalid');
  const methods = ['POST', 'GET', 'DELETE'];
  if (method === 'OPTIONS') {
    const requested = headers.get('Access-Control-Request-Method');
    const fields = headers.get('Access-Control-Request-Headers')?.toLowerCase().split(',');
    if ((requested && !methods.includes(requested)) || fields?.some(k => !['content-type', 'x-task-token'].includes(k.trim()))) return reply(403, 'forbidden');
    return new Response(null, { status: 204, headers: cors });
  }
  if (!methods.includes(method)) return reply(405, 'invalid');
  const token = headers.get('X-Task-Token') || '';
  if (!/^[0-9a-f]{64}$/.test(token)) return reply(400, 'invalid');
  try {
    const limiter = method === 'POST' ? env.TASK_CREATE : env.TASK_READ;
    if (!(await limiter.limit({ key: headers.get('CF-Connecting-IP') || 'unknown' })).success) return reply(429, 'limited');
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
    const id = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
    if (method === 'POST') {
      if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(headers.get('Content-Type') || '') || headers.has('Content-Encoding')) return reply(415, 'invalid');
      let params: Chat;
      try { params = await parseChat(request); }
      catch (e) { return reply(e instanceof TooLarge ? 413 : 400, 'invalid'); }
      try {
        await env.AI_TASKS.create({ id, params, retention: { successRetention: '1 day', errorRetention: '1 day' } });
      } catch {
        // An existing instance (including a finished one) owns this token. An
        // ambiguous create failure is only acknowledged if the instance exists.
        try { await env.AI_TASKS.get(id); } catch { return reply(503, 'unavailable'); }
      }
      return reply(202, 'pending');
    }
    const instance = await env.AI_TASKS.get(id);
    const state = await instance.status();
    if (state.status === 'unknown') return reply(404, 'missing');
    if (method === 'DELETE') {
      if (!['complete', 'errored', 'terminated'].includes(state.status)) await instance.terminate();
      return new Response(null, { status: 204, headers: cors });
    }
    if (state.status === 'terminated') return reply(410, 'cancelled');
    if (state.status === 'errored') return reply(502, 'failed');
    if (state.status !== 'complete') return reply(202, 'pending');
    const result = state.output as Replay | null;
    if (!result?.data) return reply(502, 'failed');
    return new Response(Uint8Array.from(atob(result.data), c => c.charCodeAt(0)), {
      status: result.status, headers: { ...cors, 'Content-Type': result.type, 'X-EWG-Upstream': result.upstream },
    });
  } catch (e) {
    if (e instanceof Error && /instance.not_found|instance does not exist|instance not found/i.test(e.message)) return reply(404, 'missing');
    return reply(503, 'unavailable');
  }
}

export default {
  fetch(request: Request, env: Env) {
    const path = new URL(request.url).pathname;
    if (path === '/v1/tasks') return tasks(request, env);
    // Never route a malformed task submission to the synchronous (possibly paid) pool.
    if (path.startsWith('/v1/tasks/') || request.headers.has('X-Task-Token')) return new Response(null, { status: 404 });
    return proxy.fetch(request, env);
  },
};
