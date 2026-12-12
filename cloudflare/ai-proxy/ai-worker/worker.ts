// EWG AI Proxy —— 前端唯一 LLM 入口。上游 key 全部存 Worker secrets，
// 前端 bundle 里只有本 Worker 的地址，实现"客户端不明文"。
// 防护：Origin 白名单 + 每 IP 滑窗限速 + 上游主机硬白名单；上游按序重试。

import { readUpstreamError, readUsableBody } from './upstream-body.ts';

export const ALLOWED_ORIGINS = new Set([
  'https://nuctori.github.io',
  'http://localhost:5173',
  'http://127.0.0.1:5173',
  'http://localhost:4173',
  'http://127.0.0.1:4173',
]);

// 每 IP 每分钟允许的请求数。免费版 Workers 没有持久存储，这是 isolate 内存近似值。
const RATE_LIMIT_PER_MINUTE = 20;

// Per-isolate metadata only: never share a request, response, or credential.
const DEFAULT_COOLDOWN_MS = 30_000;
// 401/402/403 是凭证失效或余额耗尽，不会自己好：30 秒冷却只会让每一轮请求
// 都白撞一趟（现场：siliconflow 402、openrouter#2 401），按 30 分钟摘掉。
const CREDENTIAL_FAILURE_COOLDOWN_MS = 30 * 60_000;
const HEADER_BUDGET_MS = 25_000;
type Health = { until: number; probing: boolean };
const upstreamHealth = new Map<string, Health>();

function recordCooldown(key: string, delayMs: number) {
  const until = Date.now() + delayMs;
  const current = upstreamHealth.get(key);
  if (current) current.until = Math.max(current.until, until);
  else upstreamHealth.set(key, { until, probing: false });
}

function retryAfterMs(value: string | null, now: number): number {
  if (!value) return DEFAULT_COOLDOWN_MS;
  const v = value.trim();
  const delay = /^\d+$/.test(v) ? Number(v) * 1000 : Date.parse(v) - now;
  return Number.isFinite(delay) ? Math.max(1000, delay) : DEFAULT_COOLDOWN_MS;
}

const rateBuckets = new Map<string, number[]>();

function corsHeaders(origin: string) {
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'authorization, content-type',
    'Access-Control-Max-Age': '86400',
  };
}

// 上游目标硬白名单：协议必须 https、主机必须在枚举内。
// api.z.ai 曾尝试接入：key 有效但 Workers 出口被 WAF 拦成 405 HTML，不列入。
const UPSTREAM_HOSTS = new Set([
  'open.bigmodel.cn', 'api.siliconflow.cn', 'openrouter.ai', 'ai-gateway.kilo.ai',
  'text.pollinations.ai', 'oai.aihorde.net',
  // 2026-11-21 实测可用的公开免费线路（默认关闭，见 README「新增免费线路」）。
  'opencode.ai', 'oai.endpoints.kepler.ai.cloud.ovh.net', 'api.llm7.io', 'blockrun.ai',
  // 2026-11-29：z.ai 官方端点（同 GLM 家族、独立额度），受 ENABLE_ZAI 开关控制。
  // 旧注释说 Workers 出口曾被 WAF 拦成 405 HTML；现在只作 bigmodel 429 之后的
  // 第二候选，被拦就按普通失败冷却自动摘除，不影响其它线路。
  'api.z.ai',
]);
// Only retain anonymous free models still listed by Kilo.
const KILO_FREE_MODELS = [
  ['nemotron-vl', 'nvidia/nemotron-3.5-super-vl:free'],
] as const;

// OpenCode 官方 CLI 的请求指纹（sst/opencode: packages/opencode/src/session/llm/request.ts）。
// User-Agent 固定 `opencode/<version>`；opencode 自家 provider 另带 x-opencode-* 四个头，
// 其他 provider 走 x-session-affinity。只在需要「官方客户端」身份的上游启用。
function opencodeClientHeaders(env: Record<string, string>, sessionID: string): Record<string, string> {
  const version = (env.OPENCODE_VERSION || '1.0.0').trim();
  return {
    'User-Agent': `opencode/${version}`,
    'x-opencode-session': sessionID,
    'x-opencode-request': `${sessionID}-msg`,
    'x-opencode-client': (env.OPENCODE_CLIENT || 'cli').trim(),
    ...(env.OPENCODE_PROJECT_ID ? { 'x-opencode-project': env.OPENCODE_PROJECT_ID.trim() } : {}),
  };
}


function assertSafeUpstreamUrl(url: string, extraHosts?: Set<string>): string {
  const parsed = new URL(url);
  if (parsed.protocol !== 'https:') throw new Error('upstream protocol blocked');
  if (!UPSTREAM_HOSTS.has(parsed.hostname) && !extraHosts?.has(parsed.hostname)) throw new Error('upstream host blocked');
  return url;
}

// 只透传白名单字段，剥离客户端塞进来的其它顶层参数。
function pickForwardFields(incoming: unknown): Record<string, unknown> {
  const forwarded: Record<string, unknown> = {};
  if (incoming && typeof incoming === 'object') {
    const source = incoming as Record<string, unknown>;
    if (Array.isArray(source.messages)) forwarded.messages = source.messages;
    if (typeof source.temperature === 'number') forwarded.temperature = source.temperature;
    if (typeof source.max_tokens === 'number') forwarded.max_tokens = source.max_tokens;
    if (source.response_format && typeof source.response_format === 'object') {
      forwarded.response_format = source.response_format;
    }
    if (typeof source.stream === 'boolean') forwarded.stream = source.stream;
    if (source.thinking && typeof source.thinking === 'object') {
      forwarded.thinking = source.thinking;
    }
  }
  return forwarded;
}

// 请求级诊断事实：只记协议层信息（Origin、CF 分配的客户端 IP、UA 摘要），
// 不记用户正文，也不记任何 Key。
function requestFacts(request: Request) {
  return {
    origin: request.headers.get('Origin') || '',
    ip: request.headers.get('CF-Connecting-IP') || 'unknown',
    ua: (request.headers.get('User-Agent') || '').slice(0, 80),
  };
}

// 早退分支日志（2026-11-29）：此前只有上游尝试会打 ai_upstream，Origin 拒绝 /
// 每 IP 限速 / 坏 body 这些"请求根本没进上游"的分支一行都不打——而这恰好是
// 手机端最常见的失败面（CGNAT 共享出口撞限速、从非白名单入口打开）。
// 没有这条日志，实时日志里只看得到"上游都没被调用过"，无从判断是谁拒的。
function logReject(event: string, request: Request, extra: Record<string, unknown> = {}) {
  console.info('ai_reject', { event, ...requestFacts(request), ...extra });
}

export default {
  async fetch(request: Request, env: Record<string, string>): Promise<Response> {
    const requestStartedAt = Date.now();
    const origin = request.headers.get('Origin') || '';
    const cors = corsHeaders(origin);
    // 本地兜底（可选）：家里那台机器的代理服务，独立出口 IP。地址由运维用
    // LOCAL_PROXY_URL 配置，不是用户可控输入；配置坏了就当没配。
    const localProxyUrl = (env.LOCAL_PROXY_URL || '').trim();
    let localProxyHosts: Set<string> | undefined;
    if (localProxyUrl) {
      try { localProxyHosts = new Set([new URL(localProxyUrl).hostname]); } catch { localProxyHosts = undefined; }
    }

    if (request.method === 'OPTIONS') {
      if (!ALLOWED_ORIGINS.has(origin)) {
        logReject('origin_blocked', request, { method: 'OPTIONS' });
        return new Response(null, { status: 403 });
      }
      return new Response(null, { status: 204, headers: cors });
    }
    if (request.method !== 'POST') {
      logReject('method_blocked', request, { method: request.method });
      return new Response('method not allowed', { status: 405, headers: cors });
    }
    if (!ALLOWED_ORIGINS.has(origin)) {
      logReject('origin_blocked', request, { method: 'POST' });
      return new Response(JSON.stringify({ error: { message: 'origin not allowed' } }), {
        status: 403,
        headers: { ...cors, 'Content-Type': 'application/json' },
      });
    }

    // 每 IP 滑窗限速（isolate 内存近似值）。
    const now = Date.now();
    const windowStart = now - 60_000;
    const ipKey = String(request.headers.get('CF-Connecting-IP') || 'unknown');
    const recentHits = (rateBuckets.get(ipKey) || []).filter((ts) => ts > windowStart);
    if (recentHits.length >= RATE_LIMIT_PER_MINUTE) {
      rateBuckets.set(ipKey, recentHits);
      // Retry-After 给出真实恢复时间：此前 429 没有这个头，客户端只能固定等 4s
      // 再打一次，把同一个 IP 的限速窗口越打越满（手机走 CGNAT 共享出口时最明显）。
      const retryAfterSec = Math.max(1, Math.ceil(((recentHits[0] ?? now) + 60_000 - now) / 1000));
      logReject('rate_limited', request, { hits: recentHits.length, limit: RATE_LIMIT_PER_MINUTE, retryAfterSec });
      return new Response(
        JSON.stringify({ error: { message: 'rate limited, slow down', code: '429' } }),
        {
          status: 429,
          headers: { ...cors, 'Content-Type': 'application/json', 'Retry-After': String(retryAfterSec) },
        },
      );
    }
    recentHits.push(now);
    rateBuckets.set(ipKey, recentHits);
    if (rateBuckets.size > 10_000) {
      for (const [key, timestamps] of rateBuckets) {
        if (timestamps.every((ts) => ts <= windowStart)) rateBuckets.delete(key);
      }
    }

    let incomingBody: unknown;
    try {
      incomingBody = await request.json();
    } catch {
      logReject('bad_body', request);
      return new Response(JSON.stringify({ error: { message: 'invalid json body' } }), {
        status: 400,
        headers: { ...cors, 'Content-Type': 'application/json' },
      });
    }
    return runProxy(request, env, incomingBody, requestStartedAt, localProxyUrl, localProxyHosts);
  },
};

// Tasks have their own edge admission. Never pass the entire environment (paid
// model overrides, local relay, configurable third parties) to the shared pool.
export function runFreeTask(env: Record<string, string>, incomingBody: unknown) {
  const request = new Request('https://ai.114124.xyz/v1/chat/completions', {
    method: 'POST', signal: AbortSignal.timeout(150_000),
  });
  return runProxy(request, {
    BIGMODEL_API_KEY: env.BIGMODEL_API_KEY,
    BIGMODEL_API_KEY_2: env.BIGMODEL_API_KEY_2,
    ENABLE_KILO_FREE: env.ENABLE_KILO_FREE,
    ENABLE_OVH_ANONYMOUS: env.ENABLE_OVH_ANONYMOUS,
    OPENROUTER_API_KEY: env.OPENROUTER_API_KEY,
    OPENROUTER_API_KEY_2: env.OPENROUTER_API_KEY_2,
  }, incomingBody, Date.now(), '', undefined, true);
}

async function runProxy(request: Request, env: Record<string, string>, incomingBody: unknown,
  requestStartedAt: number, localProxyUrl: string, localProxyHosts?: Set<string>, task = false): Promise<Response> {
    const cors = corsHeaders(request.headers.get('Origin') || '');
    const forwarded = pickForwardFields(incomingBody);

    const { thinking: _thinking, ...standard } = forwarded;
    const { response_format: _format, ...kiloBody } = standard;
    const candidates: Array<{
      label: string; url: string; model: string; key?: string;
      payload: Record<string, unknown>; timeout: number;
      headers?: Record<string, string>;
    }> = [];
    const addKeys = (label: string, url: string, model: string, keys: Array<string | undefined>, payload: Record<string, unknown>) => {
      const configured = keys.filter(Boolean).length;
      keys.forEach((key, index) => {
        if (key) candidates.push({ label: configured > 1 ? `${label}#${index + 1}` : label, url, model, key, payload, timeout: 8000 });
      });
    };
    // 主线路模型可覆盖：免费档（GLM-4.7-Flash）被打满时，切成同账户的付费 id
    // 即可绕开模型级过载，不用改代码。
    const bigmodelModel = (env.BIGMODEL_MODEL || 'GLM-4.7-Flash').trim();
    addKeys('bigmodel', 'https://open.bigmodel.cn/api/paas/v4/chat/completions', bigmodelModel,
      [env.BIGMODEL_API_KEY, env.BIGMODEL_API_KEY_2], forwarded);
    // 2026-11-29：bigmodel 免费档间歇 429 时，第二条同款 GLM 线路（z.ai 官方、
    // 独立额度）比掉到 kilo 免费小模型划算得多。默认关闭：出口可能被 WAF 拦成
    // 405 HTML，被拦就靠冷却机制摘除；密钥只在开关打开时才参与候选装配。
    if (env.ENABLE_ZAI === '1' && env.ZAI_API_KEY) {
      candidates.push({
        label: 'zai',
        url: 'https://api.z.ai/api/paas/v4/chat/completions',
        model: (env.ZAI_MODEL || 'GLM-4.7-Flash').trim(),
        key: env.ZAI_API_KEY,
        payload: forwarded,
        timeout: 8000,
      });
    }
    if (env.ENABLE_KILO_FREE === '1') {
      for (const [label, model] of KILO_FREE_MODELS) {
        candidates.push({ label: `kilo:${label}`, url: 'https://ai-gateway.kilo.ai/api/v1/chat/completions', model, payload: kiloBody, timeout: 6000 });
      }
    }
    addKeys('siliconflow', 'https://api.siliconflow.cn/v1/chat/completions', 'Qwen/Qwen3.5-4B', [env.SILICONFLOW_API_KEY], standard);
    // 2026-11-21：poolside/laguna-xs-2.1:free 已从 OpenRouter 目录整体下架（/models 里
    // 已无任何 poolside 条目），换成本次仍在售的零价 id；OPENROUTER_MODEL 可覆盖。
    const openRouterModel = (env.OPENROUTER_MODEL || 'google/gemma-4-26b-a4b-it:free').trim();
    if (openRouterModel.endsWith(':free')) addKeys('openrouter', 'https://openrouter.ai/api/v1/chat/completions', openRouterModel,
      [env.OPENROUTER_API_KEY, env.OPENROUTER_API_KEY_2], standard);
    // Alternate models improve coverage on delisting or invalid output, not quota.
    const routerKey = env.OPENROUTER_API_KEY || env.OPENROUTER_API_KEY_2;
    if (routerKey && !env.OPENROUTER_MODEL) {
      for (const [label, model] of [['gemma31', 'google/gemma-4-31b-it:free'], ['free', 'openrouter/free']]) {
        candidates.push({ label: `openrouter:${label}`, key: routerKey, model,
          url: 'https://openrouter.ai/api/v1/chat/completions', payload: standard, timeout: 8000 });
      }
    }

    // OpenCode Zen（默认关闭）。官方免费额度只对 OpenCode 客户端放行，2026-11-21 实测
    // 匿名调用被 429 FreeUsageLimitError 拦下，纯头部伪装不构成充分条件，只作尽力而为候选。
    if (env.ENABLE_OPENCODE_ZEN === '1') {
      candidates.push({
        label: 'opencode-zen',
        url: 'https://opencode.ai/inference/openai/v1/chat/completions',
        model: (env.OPENCODE_ZEN_MODEL || 'big-pickle').trim(),
        key: (env.OPENCODE_ZEN_KEY || 'public').trim(),
        payload: standard,
        timeout: 6000,
        headers: opencodeClientHeaders(env, crypto.randomUUID()),
      });
    }
    // 境外匿名免费线路（默认关闭）：不带 key、不转发客户端鉴权。顺序按 2026-11-21 中文 JSON
    // 压测定序：BlockRun 1.5s 且字段更全 → LLM7 3.3s → OVH 质量最好但只有 2 RPM/IP，放最后。
    if (env.ENABLE_EXTRA_KEYLESS === '1') {
      candidates.push({ label: 'blockrun', url: 'https://blockrun.ai/api/v1/chat/completions',
        model: (env.BLOCKRUN_MODEL || 'poolside/laguna-xs-2.1').trim(), payload: standard, timeout: 7000 });
      const llm7Token = env.LLM7_TOKEN?.trim();
      candidates.push({ label: 'llm7', url: 'https://api.llm7.io/v1/chat/completions',
        model: (env.LLM7_MODEL || 'gpt-oss:20b').trim(), ...(llm7Token ? { key: llm7Token } : {}), payload: standard, timeout: 7000 });
      candidates.push({ label: 'ovh', url: 'https://oai.endpoints.kepler.ai.cloud.ovh.net/v1/chat/completions',
        model: (env.OVH_MODEL || 'Qwen3.8-27B').trim(), payload: standard, timeout: 7000 });
    }

    // This independent anonymous lane must not enable the other keyless providers.
    if (env.ENABLE_OVH_ANONYMOUS === '1' && env.ENABLE_EXTRA_KEYLESS !== '1') {
      candidates.push({ label: 'ovh', url: 'https://oai.endpoints.kepler.ai.cloud.ovh.net/v1/chat/completions',
        model: 'Qwen3.8-27B', payload: standard, timeout: 9000 });
    }
    const mode = forwarded.stream === true ? 'sse' : 'json';
    // 本地兜底：默认排在公网免费线之后、AiHorde 之前（它走家庭出口 IP、用同一批 key）；
    // LOCAL_PROXY_FIRST=1 时改排到最前面——认定 429 是出口 IP 问题、要求先走家庭 IP 时用这个。
    // 没配 LOCAL_PROXY_URL 时这条线路不存在。
    if (localProxyUrl && localProxyHosts) {
      const localCandidate = {
        label: 'local',
        url: localProxyUrl,
        model: 'local',
        key: env.LOCAL_PROXY_TOKEN?.trim() || undefined,
        payload: forwarded,
        timeout: 12_000,
      };
      if (env.LOCAL_PROXY_FIRST === '1') candidates.unshift(localCandidate);
      else candidates.push(localCandidate);
    }
    const maxTokens = forwarded.max_tokens;
    if (env.ENABLE_POLLINATIONS_CLASSIC === '1' && mode === 'json' && typeof maxTokens === 'number' && maxTokens > 0 && maxTokens <= 768) {
      candidates.push({ label: 'pollinations', url: 'https://text.pollinations.ai/openai', model: 'openai', payload: kiloBody, timeout: 5000 });
    }
    const hordeModel = (mode === 'sse' ? env.AI_HORDE_SSE_MODEL : env.AI_HORDE_JSON_MODEL)?.trim();
    if (hordeModel) {
      candidates.push({ label: 'aihorde', url: 'https://oai.aihorde.net/v1/chat/completions', model: hordeModel,
        payload: { ...kiloBody, horde: { availability_mode: 'fail_fast', context_fit: 'reject', trusted_workers: true } }, timeout: 5500 });
    }
    // A submitted background turn can wait for long-context prefill. Preserve
    // the short failover window only for interactive synchronous clients.
    const deadline = Date.now() + (task ? 85_000 : HEADER_BUDGET_MS);
    const failures: string[] = [];
    let retryIn = Infinity;
    let attempted = false;
    const unavailableModels = new Set<string>();
    for (const item of candidates) {
      const modelKey = `${item.url}:${item.model}`;
      if (unavailableModels.has(modelKey)) continue;
      const started = Date.now();
      if (request.signal.aborted || started >= deadline) break;
      const id = `${task ? 'task:' : ''}${item.label}:${mode}`;
      const prior = upstreamHealth.get(id);
      if (prior && (prior.probing || prior.until > started)) {
        console.info('ai_upstream', { upstream: item.label, mode, event: prior.probing ? 'probe_in_flight' : 'cooldown_skip' });
        retryIn = Math.min(retryIn, prior.probing ? 1000 : prior.until - started);
        continue;
      }
      // Account-wide limits survive switches of key, model, mode and task in this isolate.
      const quota = item.label.split(/[:#]/, 1)[0];
      const quotaKey = `quota:${quota}`;
      const pool = upstreamHealth.get(quotaKey);
      if (pool && (pool.probing || pool.until > started)) {
        retryIn = Math.min(retryIn, pool.probing ? 1000 : pool.until - started);
        console.info('ai_upstream', { upstream: quota, mode, event: 'gateway_cooldown_skip' });
        continue;
      }
      if (prior) prior.probing = true;
      if (pool) pool.probing = true;
      attempted = true;
      const controller = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const arm = () => {
        clearTimeout(timer);
        const firstByteMs = task && item.label.startsWith('bigmodel') ? 45_000 : item.timeout;
        timer = setTimeout(() => controller.abort(), Math.max(0, Math.min(firstByteMs, deadline - Date.now())));
      };
      arm();
      let status = 'unavailable';
      let cooldown = DEFAULT_COOLDOWN_MS;
      let shouldCool = true;
      let gatewayLimited = false;
      let accepted = false;
      // 上游回执里的错误码：429/401/402 到底是"按 IP 限流""账户欠费"还是"key 失效"，
      // 只有它分得清（GLM 1305 = 并发超限、1113 = 欠费）。不读正文就永远在猜。
      let upstreamError = '';
      const signal = AbortSignal.any([request.signal, controller.signal]);
      try {
        const headers: Record<string, string> = { 'Content-Type': 'application/json', ...(item.headers || {}) };
        if (item.key) headers.Authorization = `Bearer ${item.key}`;
        if (item.label.startsWith('openrouter')) {
          headers['HTTP-Referer'] = 'https://nuctori.github.io/EverywhereWeGoGz/';
          headers['X-OpenRouter-Title'] = 'EverywhereWeGoGz';
        }
        const send = () => fetch(assertSafeUpstreamUrl(item.url, localProxyHosts), {
          method: 'POST', redirect: 'manual', headers,
          signal,
          body: JSON.stringify({ ...item.payload, model: item.model }),
        });
        let result = await send();
        if (result.status === 429 && item.label.startsWith('bigmodel') && !prior && !result.headers.has('Retry-After')) {
          const { code } = await readUpstreamError(result, signal);
          if (code === '1305' && !signal.aborted && Date.now() + 800 < deadline) {
            await new Promise<void>(resolve => {
              const finish = () => { clearTimeout(delay); signal.removeEventListener('abort', finish); resolve(); };
              const delay = setTimeout(finish, 800);
              signal.addEventListener('abort', finish, { once: true });
            });
            if (!signal.aborted) result = await send();
          }
        }
        const type = result.headers.get('Content-Type') || '';
        status = String(result.status);
        if (result.status === 404) unavailableModels.add(modelKey);
        const body = result.ok && /^(application\/json|text\/event-stream)\b/i.test(type)
          ? await readUsableBody(result, mode === 'sse', signal, arm) : null;
        if (body && !signal.aborted) {
          accepted = true;
          shouldCool = false;
          // An older in-flight success may not erase a newer cooldown.
          if (prior?.probing && prior.until <= started && upstreamHealth.get(id) === prior) upstreamHealth.delete(id);
          if (pool?.probing && pool.until <= started && upstreamHealth.get(quotaKey) === pool) upstreamHealth.delete(quotaKey);
          console.info('ai_result', {
            ...requestFacts(request), status: result.status, upstream: item.label, mode,
            elapsedMs: Date.now() - requestStartedAt,
          });
          return new Response(body, { status: result.status, headers: {
            ...cors, 'Content-Type': type, 'X-EWG-Upstream': item.label,
          } });
        }
        if (result.status === 429 || result.status === 503 || (result.status === 402 && item.label === 'pollinations')) {
          cooldown = retryAfterMs(result.headers.get('Retry-After'), Date.now());
        }
        gatewayLimited = result.status === 429 || (result.status === 402 && Boolean(item.key));
        // The quota is known at headers, even if the caller aborts while reading the body.
        if (gatewayLimited) {
          if (result.status === 402) cooldown = Math.max(CREDENTIAL_FAILURE_COOLDOWN_MS,
            retryAfterMs(result.headers.get('Retry-After'), Date.now()));
          recordCooldown(quotaKey, cooldown);
        }
        if (item.key && result.body && [401, 402, 403, 429].includes(result.status)) {
          // 只读带 key 的上游错误正文：分清「按 IP 限流」「账户欠费」「key 失效」。
          const detail = await readUpstreamError(result, signal);
          upstreamError = [detail.code ? `code=${detail.code}` : '', (detail.message || '').slice(0, 120)].filter(Boolean).join(' ');
        } else if (!result.body?.locked) void result.body?.cancel().catch(() => {});
        if (result.ok) status = 'invalid or empty response';
        // Request-specific errors do not indicate provider health.
        shouldCool = ![400, 413, 422].includes(result.status);
        // 凭证型失败（key 失效 / 余额耗尽）不会自己好：按长冷却摘掉，
        // 否则每轮请求都要白撞一趟。无 key 的匿名线路不受影响。
        if (item.key && (result.status === 401 || result.status === 402 || result.status === 403)) {
          cooldown = Math.max(cooldown, CREDENTIAL_FAILURE_COOLDOWN_MS);
        }
      } catch {
        if (controller.signal.aborted) status = 'header timeout';
      } finally {
        clearTimeout(timer);
        if (prior) prior.probing = false;
        if (pool) pool.probing = false;
        console.info('ai_upstream', { upstream: item.label, mode, probe: Boolean(prior || pool), status, elapsedMs: Date.now() - started,
          ...(!task && upstreamError ? { upstreamError } : {}),
          event: request.signal.aborted ? 'cancelled' : accepted ? 'content_ok' : gatewayLimited ? 'gateway_rate_limited' : 'failed' });
        if (shouldCool && !gatewayLimited && !request.signal.aborted) recordCooldown(id, cooldown);
      }
      failures.push(`${item.label}: ${status}`);
    }

    if (request.signal.aborted) {
      console.info('ai_result', { ...requestFacts(request), status: 499, mode, elapsedMs: Date.now() - requestStartedAt });
      return new Response(null, { status: 499, headers: cors });
    }
    if (!attempted && Number.isFinite(retryIn)) {
      const retryAfterSec = Math.max(1, Math.ceil(retryIn / 1000));
      console.info('ai_result', {
        ...requestFacts(request), status: 503, mode, retryAfterSec,
        elapsedMs: Date.now() - requestStartedAt,
      });
      return Response.json({ error: { message: 'All available AI upstreams are cooling down' } }, {
        status: 503, headers: { ...cors, 'Retry-After': String(retryAfterSec) },
      });
    }
    // 502 的失败摘要以前只塞进响应体，手机上只能看到一句泛化文案；
    // 落到 ai_result 里才能回答"这台手机这次是哪个上游、什么状态码挂的"。
    console.info('ai_result', {
      ...requestFacts(request), status: 502, mode, failures,
      elapsedMs: Date.now() - requestStartedAt,
    });
    return Response.json({ error: { message: `all upstreams failed: ${failures.join(' | ') || 'no upstream configured'}` } }, { status: 502, headers: cors });
}
