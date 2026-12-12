import assert from 'node:assert/strict';
import { requestAiRecommendations } from '../src/lib/ai-recommendation.ts';
import { pendingAiRequestSchema } from '../src/lib/runtime-schemas.ts';

const baseUrl = 'https://ai.114124.xyz/v1';
Object.assign(process.env, { VITE_AI_DEFAULT_MODEL: 'GLM-4.7-Flash', VITE_AI_DEFAULT_BASE_URL: baseUrl, VITE_AI_DEFAULT_API_KEY: 'ewg-proxy' });
const tours = [300, 450, 600].map((price, i) => ({ id: `t${i}`, price, title: '奔县游山水线路', destination: '', source: 'test', duration: 2, departureDate: '2099-01-01', departureDates: ['2099-01-01'], tags: [], highlights: [], theme: '', transportType: '大巴', rating: 4.6 }));
const items = tours.map(({ id }, i) => ({ tourId: id, score: 99-i, reason: `模型理由${id}`, matchedSignals: [] }));
const answer = data => Response.json({ choices: [{ message: { content: JSON.stringify(data) } }] });
const result = { order: tours.map(t => t.id), items, summary: '模型摘要' };
const original = globalThis.fetch;
async function run(aiConfig, expected, mobile = true) {
  let classifiers = 0, tasks = 0, direct = 0;
  globalThis.fetch = async (_, init) => {
    if (JSON.parse(init.body).max_tokens <= 800) {
      classifiers++;
      return answer({ demands: [], avoid: [], destinations: [], queries: [] });
    }
    direct++;
    return answer(result);
  };
  let sent;
  const recommendation = await requestAiRecommendations({ conversationId: 'check', messages: [{ role: 'user', content: '奔县游' }], candidateTours: tours, activeFilters: {}, searchQuery: '', aiConfig,
    fetchRankingTask: mobile ? async (body, signal) => { tasks++; sent = body; assert.ok(!signal.aborted); return answer(result); } : undefined,
  });
  assert.equal(tasks, expected, 'only the built-in mobile ranking may be detached');
  assert.equal(classifiers, 1);
  assert.equal(direct, 1 - expected);
  assert.equal(recommendation.source, 'ai-api', JSON.stringify(recommendation.status));
  if (expected) { assert.equal(JSON.parse(sent).stream, true); assert.doesNotMatch(sent, /ewg-proxy|private-key|Authorization/); }
}
try {
  await run({}, 1);
  await run({}, 0, false);
  await run({ baseUrl, apiKey: 'private-key' }, 0);
  await run({ baseUrl: 'https://ai.114124.xyz.example.org/v1', apiKey: 'private-key' }, 0);
  await run({ model: 'private-model' }, 0);
  const task = { token: 'a'.repeat(64), accepted: true };
  assert.deepEqual(pendingAiRequestSchema.pick({ cloudTask: true }).parse({ cloudTask: task }), { cloudTask: task });
  console.log('PASS mobile task pipeline, synchronous classifier, desktop, custom credentials, lookalike URL, pending checkpoint');
} finally { globalThis.fetch = original; }
