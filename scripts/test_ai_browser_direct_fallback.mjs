// 手机直连兜底契约（2026-11-29）。
// Cloudflare Worker 那条链全挂时，让浏览器按「用户自己的出口 IP」再试三条公开线路。
// 只有这三家回 Access-Control-Allow-Origin: *（实测），GLM/bigmodel 不给跨域，走不了这条路。
// 要注意：ovh 和 aihorde 收到任何 Authorization 头都会 401/403，所以这两条必须无鉴权头。
import assert from 'node:assert/strict';
import { __aiRecommendationTestHooks as h } from '../src/lib/ai-recommendation.ts';

const proxyPrimary = { baseUrl: 'https://ai.114124.xyz/v1', model: 'GLM-4.7-Flash', apiKey: 'test' };
const configs = h.getResolvedAiConfigs(proxyPrimary);
const directUrls = configs.map((config) => config.baseUrl);

// 1. 主线路是自建代理时，三条直连兜底必须排在后面。
for (const expected of ['https://oai.endpoints.kepler.ai.cloud.ovh.net/v1', 'https://api.llm7.io/v1', 'https://oai.aihorde.net/v1']) {
  assert.ok(directUrls.includes(expected), `missing browser-direct fallback: ${expected}`);
}
assert.equal(directUrls[0], 'https://ai.114124.xyz/v1', 'the proxy must stay the primary path');
const ovhIndex = directUrls.indexOf('https://oai.endpoints.kepler.ai.cloud.ovh.net/v1');
const hordeIndex = directUrls.indexOf('https://oai.aihorde.net/v1');
assert.ok(ovhIndex < hordeIndex, 'the fastest/strongest direct line must come before the slow horde');

// 2. 用户自己配了别的供应商时不许插直连（不能把用户的需求擅自发给第三方）。
const custom = h.getResolvedAiConfigs({ baseUrl: 'https://example.test/v1', model: 'custom', apiKey: 'k' });
assert.ok(!custom.some((config) => config.baseUrl.includes('llm7')), 'custom providers must not get direct fallbacks');

// 3. 无 key 的线路不能带鉴权头（ovh 403 / aihorde 401 都实测过）。
const publicHeaders = h.getProviderRequestHeaders({ baseUrl: 'https://oai.aihorde.net/v1', model: 'x', apiKey: '' });
assert.equal(publicHeaders.Authorization, undefined, 'keyless lines must not send an Authorization header');
const keyedHeaders = h.getProviderRequestHeaders({ baseUrl: 'https://ai.114124.xyz/v1', model: 'x', apiKey: 'secret' });
assert.equal(keyedHeaders.Authorization, 'Bearer secret');

console.log('PASS browser-direct fallbacks: appended after proxy, skipped for custom providers, keyless headers');
