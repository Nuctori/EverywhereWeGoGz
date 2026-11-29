// 本地 AI 代理：把同一批上游 key 从「家里的出口 IP」发出去。
//
// 背景（2026-11-29）：Worker 跑在 Cloudflare 共享出口上，免费档按出口 IP 限流，
// bigmodel / zai / OpenRouter 免费档在那边几乎常年 429。这台机器的家庭出口
// 是独立 IP，额度判定完全不同——所以让 Worker 在所有远端候选都失败时，
// 回落到这里再试一轮。
//
// 用法：
//   node cloudflare/ai-proxy/local-proxy/server.mjs
//   # 另开一个终端做隧道（二选一）：
//   npx cloudflared tunnel --url http://localhost:8787          # 临时 URL
//   cloudflared tunnel route dns <tunnel> home.114124.xyz      # 固定子域
// 然后把隧道地址写进 Worker：
//   npx wrangler secret put LOCAL_PROXY_URL     # https://home.114124.xyz/v1/chat/completions
//   npx wrangler secret put LOCAL_PROXY_TOKEN   # 和本地 .env 里的同一个随机串
//
// 密钥只从本机环境变量读，不写文件、不进 Worker。
import http from 'node:http';
import { Readable } from 'node:stream';

const CHAT_PATH = '/v1/chat/completions';
const MAX_BODY_BYTES = 4 * 1024 * 1024;
const CANDIDATE_TIMEOUT_MS = 15_000;

const DEFAULT_OPENROUTER_MODEL = 'google/gemma-4-26b-a4b-it:free';

// 与 Worker 内的候选顺序保持一致：GLM 两条 → 硅基流动 → OpenRouter 两条。
// 测试时可用 LOCAL_PROXY_TEST_UPSTREAM 把整条链替换成单个桩地址。
export function buildCandidates(env = process.env) {
  const stub = (env.LOCAL_PROXY_TEST_UPSTREAM || '').trim();
  if (stub) return [{ label: 'test', url: stub, model: 'stub-model', key: 'stub-key' }];
  const openRouterModel = (env.OPENROUTER_MODEL || DEFAULT_OPENROUTER_MODEL).trim();
  const candidates = [];
  const add = (label, url, model, key) => {
    const trimmed = typeof key === 'string' ? key.trim() : '';
    if (trimmed) candidates.push({ label, url, model, key: trimmed });
  };
  add('bigmodel#1', 'https://open.bigmodel.cn/api/paas/v4/chat/completions', 'GLM-4.7-Flash', env.BIGMODEL_API_KEY);
  add('bigmodel#2', 'https://open.bigmodel.cn/api/paas/v4/chat/completions', 'GLM-4.7-Flash', env.BIGMODEL_API_KEY_2);
  add('zai', 'https://api.z.ai/api/paas/v4/chat/completions', (env.ZAI_MODEL || 'GLM-4.7-Flash').trim(), env.ZAI_API_KEY);
  add('siliconflow', 'https://api.siliconflow.cn/v1/chat/completions', 'Qwen/Qwen3.5-4B', env.SILICONFLOW_API_KEY);
  add('openrouter', 'https://openrouter.ai/api/v1/chat/completions', openRouterModel, env.OPENROUTER_API_KEY);
  add('openrouter#2', 'https://openrouter.ai/api/v1/chat/completions', openRouterModel, env.OPENROUTER_API_KEY_2);
  return candidates;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function jsonResponse(res, status, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body),
    ...extraHeaders,
  });
  res.end(body);
}

function hasContent(data) {
  const content = data?.choices?.[0]?.message?.content;
  return typeof content === 'string' && content.trim().length > 0;
}

// 请求体原样转发，只替换 model；Worker 的鉴权头不透传。
async function forward(candidate, payload, fetchImpl) {
  const headers = { 'Content-Type': 'application/json' };
  if (candidate.key) headers.Authorization = `Bearer ${candidate.key}`;
  if (candidate.url.includes('openrouter')) {
    headers['HTTP-Referer'] = 'https://nuctori.github.io/EverywhereWeGoGz/';
    headers['X-OpenRouter-Title'] = 'EverywhereWeGoGz';
  }
  return fetchImpl(candidate.url, {
    method: 'POST',
    headers,
    signal: AbortSignal.timeout(CANDIDATE_TIMEOUT_MS),
    body: JSON.stringify({ ...payload, model: candidate.model }),
  });
}

export function createHandler({ env = process.env, fetchImpl = fetch } = {}) {
  const token = (env.LOCAL_PROXY_TOKEN || '').trim();
  const candidates = buildCandidates(env);

  return async function handle(req, res) {
    const url = req.url || '/';
    if (req.method === 'GET' && url.startsWith('/health')) {
      return jsonResponse(res, 200, { ok: true, candidates: candidates.map((c) => c.label) });
    }
    if (!url.startsWith(CHAT_PATH)) return jsonResponse(res, 404, { error: { message: 'not found' } });
    if (req.method !== 'POST') return jsonResponse(res, 405, { error: { message: 'method not allowed' } });
    // 隧道是公网地址：没有共享令牌任何人都能白嫖这台机器的额度。
    if (!token || req.headers.authorization !== `Bearer ${token}`) {
      return jsonResponse(res, 401, { error: { message: 'invalid local proxy token' } });
    }
    if (candidates.length === 0) {
      return jsonResponse(res, 503, { error: { message: 'no local upstream key configured' } });
    }

    let payload;
    try {
      payload = JSON.parse(await readBody(req));
    } catch {
      return jsonResponse(res, 400, { error: { message: 'invalid json body' } });
    }
    const wantsStream = payload?.stream === true;
    const failures = [];

    for (const candidate of candidates) {
      const started = Date.now();
      try {
        const upstream = await forward(candidate, payload, fetchImpl);
        const contentType = upstream.headers.get('content-type') || '';
        if (!upstream.ok) {
          failures.push(`${candidate.label}: ${upstream.status}`);
          await upstream.body?.cancel().catch(() => {});
          continue;
        }
        // 流式：拿到响应头就立刻透传，不做整包缓冲。
        if (wantsStream && upstream.body && /^text\/event-stream\b/i.test(contentType)) {
          res.writeHead(200, {
            'Content-Type': contentType,
            'X-EWG-Upstream': `local:${candidate.label}`,
            'X-Local-Proxy-Ms': String(Date.now() - started),
          });
          Readable.fromWeb(upstream.body).pipe(res);
          return undefined;
        }
        const text = await upstream.text();
        let data;
        try { data = JSON.parse(text); } catch { data = null; }
        // 空正文（免费模型常见的 reasoning-only 回复）不算成功。
        if (!data || !hasContent(data)) {
          failures.push(`${candidate.label}: empty content`);
          continue;
        }
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'X-EWG-Upstream': `local:${candidate.label}`,
          'X-Local-Proxy-Ms': String(Date.now() - started),
        });
        res.end(text);
        return undefined;
      } catch (error) {
        failures.push(`${candidate.label}: ${error?.name === 'TimeoutError' ? 'timeout' : String(error?.message || error)}`);
      }
    }

    return jsonResponse(res, 502, {
      error: { message: `all local upstreams failed: ${failures.join(' | ') || 'none configured'}` },
    });
  };
}

export function start({ env = process.env } = {}) {
  const port = Number((env.LOCAL_PROXY_PORT || '8787').trim()) || 8787;
  const handler = createHandler({ env });
  const server = http.createServer((req, res) => {
    handler(req, res).catch((error) => {
      console.error('local-ai-proxy error', error);
      if (!res.headersSent) jsonResponse(res, 500, { error: { message: 'internal error' } });
      else res.destroy();
    });
  });
  server.listen(port, () => {
    const labels = buildCandidates(env).map((c) => c.label);
    console.log(`local-ai-proxy listening on http://127.0.0.1:${port}${CHAT_PATH}`);
    console.log(`candidates: ${labels.length ? labels.join(' -> ') : '(none — set BIGMODEL_API_KEY / ZAI_API_KEY / ...)'}`);
    if (!(env.LOCAL_PROXY_TOKEN || '').trim()) console.warn('LOCAL_PROXY_TOKEN 未设置：所有请求都会被 401 拒绝');
  });
  return server;
}

const invokedDirectly = process.argv[1] && import.meta.url === new URL(`file://${process.argv[1].replace(/\\/g, '/')}`).href;
if (invokedDirectly) start();
