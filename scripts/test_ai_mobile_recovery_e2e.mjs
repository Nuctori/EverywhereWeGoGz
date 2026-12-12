// Offline, isolated mobile recovery regression. Build first, or set AI_RECOVERY_DIST.
import { chromium } from 'playwright';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import assert from 'node:assert/strict';

const root = path.resolve(process.env.AI_RECOVERY_DIST || 'dist');
const reportPath = path.resolve(process.env.AI_RECOVERY_REPORT || 'tmp/ai-mobile-recovery-e2e-results.json');
const stateKey = 'travel-ai-chat-state-v2';
const progressKey = 'travel-ai-progress-v1';
const report = { dist: root, startedAt: new Date().toISOString(), scenarios: [], pageerrors: [] };
const server = http.createServer((req, res) => {
  try {
    let pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname).replace(/^\/EverywhereWeGoGz(?=\/|$)/, '');
    if (!pathname || pathname === '/') pathname = '/index.html';
    const file = path.resolve(root, '.' + pathname);
    if (!file.startsWith(root + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
      res.writeHead(404); res.end(); return;
    }
    res.setHeader('Content-Type', ({ '.html': 'text/html', '.js': 'application/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.webp': 'image/webp' })[path.extname(file)] || 'application/octet-stream');
    fs.createReadStream(file).on('error', () => res.destroy()).pipe(res);
  } catch { res.writeHead(400); res.end(); }
});
let browser;
let origin;

// All model calls terminate inside the page. The route guard denies every
// request outside this server, including CDN assets and accidental real APIs.
async function fixture(entry, mode = 'partial') {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block' });
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  page.on('pageerror', error => {
    const detail = { message: error.message, stack: error.stack || String(error) };
    entry.pageerrors.push(detail);
    report.pageerrors.push({ scenario: entry.name, ...detail });
  });
  await context.route('**/*', route => {
    if (new URL(route.request().url()).origin === origin) return route.continue();
    entry.blockedExternal.push(route.request().url());
    return route.abort('blockedbyclient');
  });
  await context.addInitScript(({ initialMode }) => {
    if (location.protocol === 'about:') return; // No storage on the detached blank document.
    window.__recoveryMode = sessionStorage.getItem('recovery-test-mode') || initialMode;
    window.__recoveryCalls = JSON.parse(sessionStorage.getItem('recovery-test-calls') || '[]');
    window.__setRecoveryMode = mode => {
      window.__recoveryMode = mode;
      sessionStorage.setItem('recovery-test-mode', mode);
    };
    window.__setVisibility = state => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: state });
      Object.defineProperty(document, 'hidden', { configurable: true, value: state === 'hidden' });
      document.dispatchEvent(new Event('visibilitychange'));
    };
    // 真正离开页面的信号：只有 pagehide 该中断本轮；可见性变化必须让请求继续跑。
    window.__setPageHide = () => window.dispatchEvent(new Event('pagehide'));
    window.__setOnline = online => {
      Object.defineProperty(navigator, 'onLine', { configurable: true, value: online });
      window.dispatchEvent(new Event(online ? 'online' : 'offline'));
    };
    const realFetch = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.url || String(input);
      let body = init?.body;
      if (url === 'https://ai.114124.xyz/v1/tasks') {
        // Legacy streaming fixtures exercise the synchronous rollback path. Never
        // send a simulated task to the network guard (it looks like an outage).
        if (initialMode !== 'cloud') return new Response(null, { status: 405 });
        const headers = new Headers(init.headers);
        const token = headers.get('X-Task-Token');
        if (!/^[a-f0-9]{64}$/.test(token) || headers.has('Authorization')) return new Response(null, { status: 400 });
        const saved = JSON.parse(sessionStorage.getItem('cloud-job') || 'null');
        if (init.method === 'POST') {
          sessionStorage.setItem('cloud-posts', String(Number(sessionStorage.getItem('cloud-posts')) + 1));
          sessionStorage.setItem('cloud-job', JSON.stringify({ token, body }));
          return new Response(null, { status: 202 });
        }
        if (!saved || token !== saved.token) return new Response(null, { status: 404 });
        if (init.method !== 'GET') throw Error('detaching cancelled the job');
        if (window.__recoveryMode !== 'complete') return new Response(null, { status: 202 });
        body = saved.body;
      } else if (!url.includes('chat/completions')) return realFetch(input, init);
      const request = JSON.parse(body || '{}');
      const prompt = JSON.stringify(request.messages);
      const ranking = prompt.includes('rank_5detailed_10brief');
      // 首轮 8 条详细理由之后的补全请求：不是分类头，也不是排序，单独记录。
      const upgrade = !ranking && prompt.includes('补写完整推荐理由');
      const call = { ranking, upgrade, messages: request.messages, mode: window.__recoveryMode };
      window.__recoveryCalls.push(call);
      sessionStorage.setItem('recovery-test-calls', JSON.stringify(window.__recoveryCalls));
      if (window.__recoveryMode === 'offline') throw new TypeError('Failed to fetch (offline recovery fixture)');
      if (upgrade) {
        if (window.__recoveryMode === 'emptyUpgrade') return new Response(JSON.stringify({ choices: [{ message: { content: '{"items":[]}' } }] }), { headers: { 'content-type': 'application/json' } });
        const upgradeIds = [...new Set([...prompt.matchAll(/tour_\d+/g)].map(match => match[0]))].slice(0, 7);
        const content = JSON.stringify({
          order: upgradeIds,
          items: upgradeIds.map(id => ({ tourId: id, reason: '补全详细理由专属文案，具体到玩法、画面和取舍。如果更想放慢脚步，可以先核对每一天的自由活动时间、集合地点与返程安排，再决定是否报名。', matchedSignals: ['行程体验'] })),
        });
        const encoder = new TextEncoder();
        return new Response(new ReadableStream({ start(controller) {
          controller.enqueue(encoder.encode('data: ' + JSON.stringify({ choices: [{ delta: { content } }] }) + '\n\n'));
          controller.enqueue(encoder.encode('data: [DONE]\n\n'));
          controller.close();
        } }), { headers: { 'content-type': 'text/event-stream' } });
      }
      if (!ranking) return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ queries: ['推荐线路'], demands: [], destinations: [] }) } }] }), { headers: { 'content-type': 'application/json' } });
      const index = await (await realFetch('/EverywhereWeGoGz/data/tours-index.json')).json();
      const ids = new Set([...prompt.matchAll(/tour_\d+/g)].map(match => match[0]));
      const tours = index.filter(tour => ids.has(tour.id) && tour.price > 0).slice(0, 2);
      if (tours.length !== 2) throw new Error('Recovery fixture requires two real ranking candidates');
      call.order = tours.map(tour => tour.id);
      sessionStorage.setItem('recovery-test-calls', JSON.stringify(window.__recoveryCalls));
      const items = tours.map(tour => ({ tourId: tour.id, score: 95, reason: '恢复回归专属推荐理由', matchedSignals: ['行程体验'] }));
      const encoder = new TextEncoder();
      const frame = text => encoder.encode('data: ' + JSON.stringify({ choices: [{ delta: { content: text } }] }) + '\n\n');
      let done = false;
      let emitted = false;
      return new Response(new ReadableStream({ start(controller) {
        window.__activeRecoveryRank = window.__recoveryCalls.filter(entry => entry.ranking).length;
        const abort = () => {
          if (done) return;
          done = true;
          controller.error(new DOMException('Recovery fixture aborted', 'AbortError'));
        };
        init?.signal?.addEventListener('abort', abort, { once: true });
        if (init?.signal?.aborted) { abort(); return; }
        window.__finishRecovery = () => {
          if (done) throw new Error('Cannot finish an aborted stream');
          done = true;
          const tail = emitted
            ? JSON.stringify(items[1]) + '],"summary":"恢复回归完成摘要"}'
            : JSON.stringify({ order: call.order, items, summary: '恢复回归完成摘要' });
          controller.enqueue(frame(tail));
          controller.enqueue(encoder.encode('data: [DONE]\n\n'));
          controller.close();
          init?.signal?.removeEventListener('abort', abort);
        };
        if (window.__recoveryMode === 'complete') { window.__finishRecovery(); return; }
        if (window.__recoveryMode !== 'noPartial') {
          emitted = true;
          controller.enqueue(frame('{"order":' + JSON.stringify(call.order) + ',"items":[' + JSON.stringify(items[0]) + ','));
        }
      } }), { headers: { 'content-type': 'text/event-stream' } });
    };
  }, { initialMode: mode });
  try {
    await page.goto(origin + '/EverywhereWeGoGz/');
    await page.locator('.tour-card h3').first().waitFor({ timeout: 60000 });
    return { page, context };
  } catch (error) { await context.close(); throw error; }
}
async function snapshot(page) {
  return page.evaluate(({ stateKey, progressKey }) => ({
    state: JSON.parse(localStorage.getItem(stateKey) || '{}'),
    progress: JSON.parse(localStorage.getItem(progressKey) || 'null'),
    calls: window.__recoveryCalls,
    capsule: [...document.querySelectorAll('button[aria-label]')].map(el => el.getAttribute('aria-label')).filter(label => label.startsWith('打开 AI 面板')),
  }), { stateKey, progressKey });
}
async function waitState(page, predicate) {
  await page.waitForFunction(({ key, source }) => (0, eval)('(' + source + ')')(JSON.parse(localStorage.getItem(key) || '{}')), { key: stateKey, source: predicate.toString() });
  return (await snapshot(page)).state;
}
async function rankCount(page, count) {
  await page.waitForFunction(n => window.__recoveryCalls.filter(call => call.ranking).length === n && window.__activeRecoveryRank === n, count);
}
async function search(page, prompt = '帮我挑一些线路') {
  await page.locator('input').first().fill(prompt);
  await page.getByRole('button', { name: 'AI 帮我挑', exact: true }).first().click();
  await page.locator('input').first().blur();
}
async function openPanel(page) {
  const panel = page.getByRole('dialog', { name: 'AI 帮你挑', exact: true });
  if (!(await panel.isVisible())) await page.getByRole('button', { name: /^打开 AI 面板/ }).click();
  await panel.waitFor();
  return panel;
}
async function interrupt(page) {
  // 真实的离开顺序：先 hidden，再 pagehide。切标签只改可见性，不再算中断。
  await page.evaluate(() => {
    window.__setVisibility('hidden');
    window.__setPageHide();
  });
  await page.waitForFunction(key => !localStorage.getItem(key), progressKey);
  return waitState(page, state => !!state.pendingContext && state.pendingContext.recoveryState === 'background');
}
function assertOneUser(state, prompt) {
  assert.equal(state.messages.filter(message => message.role === 'user' && message.content === prompt).length, 1, 'same turn must have exactly one user message');
  assert.equal(state.pendingContext.messages.filter(message => message.role === 'user' && message.content === prompt).length, 1, 'pending request must not duplicate user message');
}
function resumeText(call) { return JSON.stringify(call.messages); }
async function finish(page) {
  await page.evaluate(() => window.__finishRecovery());
  const state = await waitState(page, state => state.pendingPrompt === null && state.pendingContext === null && state.result?.status?.mode === 'ai');
  assert.equal(state.autoResumeRemaining, 0, 'successful completion resets retry budget');
  assert.ok(state.messages.some((message, index) => index > state.messages.findLastIndex(entry => entry.role === 'user') && message.role === 'assistant'), 'completion persists assistant receipt after the current user');
  assert.equal(state.result.source, 'ai-api', 'completion persists the model result rather than local fallback');
  assert.ok(state.result.items.some(item => item.reason.includes('恢复回归专属推荐理由')), 'completed model reasons persist');
  await page.locator('.tour-card').filter({ hasText: '恢复回归专属推荐理由' }).first().waitFor();
  return snapshot(page);
}
async function run(name, mode, test) {
  const entry = { name, status: 'running', pageerrors: [], blockedExternal: [], evidence: {} };
  report.scenarios.push(entry);
  let context;
  let page;
  console.log('START', name);
  try {
    ({ context, page } = await fixture(entry, mode));
    await test(page, entry.evidence);
  } catch (error) { entry.failure = error.stack || String(error); }
  finally {
    if (page && !page.isClosed()) {
      try { entry.final = await snapshot(page); } catch (error) { entry.snapshotFailure = String(error); }
    }
    if (context) {
      try { await context.close(); } catch (error) { entry.cleanupFailure = error.stack || String(error); }
    }
    entry.status = entry.failure || entry.cleanupFailure || entry.pageerrors.length ? 'failed' : 'passed';
    console.log(entry.status === 'passed' ? 'PASS' : 'FAIL', name, entry.failure || entry.pageerrors.map(error => error.stack).join('\n'));
  }
}
try {
  assert.ok(fs.existsSync(path.join(root, 'index.html')), 'Build output missing: ' + root);
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  origin = 'http://127.0.0.1:' + server.address().port;
  browser = await chromium.launch({ headless: true });
  await run('cloud ranking survives page disposal without a second submit', 'cloud', async page => {
    await search(page);
    const before = await waitState(page, state => state.pendingContext?.cloudTask?.accepted);
    await page.goto('about:blank');
    await page.goto(origin + '/EverywhereWeGoGz/');
    const resumed = await waitState(page, state => state.pendingContext?.recoveryState === 'running' && state.pendingContext.cloudTask?.accepted);
    assert.equal(resumed.pendingContext.turnId, before.pendingContext.turnId);
    assert.equal(resumed.pendingContext.cloudTask.token, before.pendingContext.cloudTask.token);
    await page.evaluate(() => window.__setRecoveryMode('complete'));
    const done = await waitState(page, state => state.result?.status?.mode === 'ai' && !state.pendingContext);
    assert.equal(done.result.source, 'ai-api');
    assert.equal(await page.evaluate(() => sessionStorage.getItem('cloud-posts')), '1');
  });
  await run('repeated lock/unlock keeps auto-advancing the same turn', 'partial', async (page, evidence) => {
    const prompt = '帮我挑一些线路';
    await search(page, prompt);
    const initial = await waitState(page, state => !!state.pendingContext?.checkpoint?.items?.length);
    const turnId = initial.pendingContext.turnId;
    const order = initial.pendingContext.checkpoint.items.map(item => item.tourId);
    assert.ok(turnId);
    evidence.initial = initial;
    // 用户锁屏等待、反复解锁：每一次回到前台都必须自动续跑，不需要手动点继续。
    for (let cycle = 0; cycle < 4; cycle += 1) {
      const paused = await interrupt(page);
      assertOneUser(paused, prompt);
      assert.equal(paused.pendingContext.turnId, turnId);
      assert.deepEqual(paused.pendingContext.checkpoint.items.map(item => item.tourId), order);
      await page.evaluate(() => window.__setVisibility('visible'));
      await rankCount(page, cycle + 2);
      await waitState(page, state => state.pendingContext?.recoveryState === 'running' && !!state.pendingContext.checkpoint?.items?.length);
    }
    const ranking = (await snapshot(page)).calls.filter(call => call.ranking);
    const classifierCalls = (await snapshot(page)).calls.filter(call => !call.ranking && !call.upgrade).length;
    assert.equal(classifierCalls, 1, 'resumes must reuse the classified preparation instead of re-running it');
    for (const call of ranking.slice(1)) {
      assert.match(resumeText(call), /本轮中断后继续/, 'every foreground return must resume with a continuation instruction');
      const instruction = call.messages.find(message => message.content.includes('本轮中断后继续'))?.content;
      const fixed = instruction?.match(/order 固定为 (\[[^\]]*\])/);
      assert.ok(fixed, 'resume instruction must explicitly pin checkpoint order');
      assert.deepEqual(JSON.parse(fixed[1]), order, 'resumes pin exactly this turn checkpoint');
    }
    evidence.ranking = ranking;
    evidence.completed = await finish(page);
  });
  await run('hidden tab keeps the running request instead of aborting it', 'partial', async (page, evidence) => {
    const prompt = '帮我挑一些线路';
    await search(page, prompt);
    await waitState(page, state => !!state.pendingContext?.checkpoint?.items?.length);
    await page.evaluate(() => window.__setVisibility('hidden'));
    await page.waitForTimeout(800);
    const background = await snapshot(page);
    assert.equal(background.state.pendingContext?.recoveryState, 'running', 'visibility change must not suspend the turn');
    assert.ok(background.progress, 'in-flight progress must survive a background tab');
    assert.equal(background.state.autoResumeRemaining, 2, 'a background tab must not spend the auto-resume budget');
    assert.equal(background.state.pendingPrompt, prompt, 'the turn stays pending while it runs');
    evidence.background = background;
    await page.evaluate(() => window.__setVisibility('visible'));
    evidence.completed = await finish(page);
  });
  await run('new turn without partial cannot inherit old checkpoint', 'partial', async (page, evidence) => {
    await search(page);
    const old = await waitState(page, state => !!state.pendingContext?.checkpoint?.items?.length);
    await interrupt(page);
    await page.evaluate(() => window.__setRecoveryMode('noPartial'));
    await search(page, '这次改去其他地方');
    await rankCount(page, 2);
    const fresh = await waitState(page, state => state.pendingContext?.prompt === '这次改去其他地方');
    assert.notEqual(fresh.pendingContext.turnId, old.pendingContext.turnId);
    assert.equal(fresh.pendingContext.checkpoint, null, 'new turn starts without a checkpoint');
    await page.evaluate(() => window.__setVisibility('visible'));
    await interrupt(page);
    await page.evaluate(() => window.__setVisibility('visible'));
    await rankCount(page, 3);
    const current = await snapshot(page);
    assert.equal(current.state.pendingContext.checkpoint, null);
    const call = current.calls.filter(call => call.ranking).at(-1);
    // Candidate lists naturally contain previous ids: gate the fixed-order instruction,
    // not mere occurrence of an id elsewhere in the ranking prompt.
    assert.doesNotMatch(resumeText(call), /本轮中断后继续/, 'no checkpoint means no fixed-order resume instruction');
    evidence.old = old;
    evidence.resumed = current;
    evidence.completed = await finish(page);
  });
  await run('offline to online restores pending turn', 'partial', async (page, evidence) => {
    await search(page);
    const initial = await waitState(page, state => !!state.pendingContext?.checkpoint?.items?.length);
    await page.evaluate(() => { window.__setRecoveryMode('offline'); window.__setOnline(false); });
    await waitState(page, state => state.pendingContext?.recoveryState === 'offline');
    evidence.offline = await snapshot(page);
    assertOneUser(evidence.offline.state, initial.pendingContext.prompt);
    await page.evaluate(() => { window.__setRecoveryMode('partial'); window.__setOnline(true); });
    await rankCount(page, 2);
    const resumed = await waitState(page, state => state.pendingContext?.recoveryState === 'running');
    assert.equal(resumed.pendingContext.turnId, initial.pendingContext.turnId);
    assertOneUser(resumed, initial.pendingContext.prompt);
    evidence.completed = await finish(page);
  });
  await run('old completion never marks interrupted current turn completed', 'complete', async (page, evidence) => {
    await search(page);
    await waitState(page, state => state.result?.status?.mode === 'ai' && state.pendingContext === null);
    await page.evaluate(() => window.__setRecoveryMode('noPartial'));
    await search(page, '再帮我挑一些线路');
    await rankCount(page, 2);
    await interrupt(page);
    const panel = await openPanel(page);
    evidence.panel = await panel.innerText();
    assert.equal(await panel.getByText('AI完成', { exact: true }).count(), 0, 'old result must not expose an unqualified current-completion badge');
    assert.match(evidence.panel, /继续本轮/);
    evidence.paused = await snapshot(page);
    assert.equal(evidence.paused.state.result.status.mode, 'ai', 'previous readable result is retained independently');
    assert.equal(evidence.paused.state.pendingContext.checkpoint, null);
  });
  await run('incomplete reasons stay retryable after reload without reranking', 'noPartial', async page => {
    await page.waitForFunction(() => performance.getEntriesByType('resource').some(entry => entry.name.includes('/data/tours-index.json?v=')));
    const seed = await page.evaluate(async () => {
      const index = await (await fetch('/EverywhereWeGoGz/data/tours-index.json')).json();
      const ids = index.slice(0, 10).map(tour => tour.id);
      const catalogVersion = new URL(performance.getEntriesByType('resource').find(entry => entry.name.includes('/data/tours-index.json?v=')).name).searchParams.get('v');
      return { catalogVersion, conversationId: 'reason-retry',
        messages: [{ id: 'user', role: 'user', content: '帮我挑一些线路', createdAt: new Date().toISOString() }],
        result: { conversationId: 'reason-retry', summary: '已排序', generatedAt: new Date().toISOString(), source: 'ai-api', reasonPhase: 'base',
          status: { mode: 'ai', label: '已排序', detail: '已排序' }, items: ids.map(tourId => ({ tourId, reason: '简介', score: 90, matchedSignals: [], recommendationTier: 'ai-detailed' })) },
        pendingContext: null, pendingPrompt: null };
    });
    await page.addInitScript(({ key, seed }) => {
      if (sessionStorage.getItem('seed-reason-test')) return;
      sessionStorage.setItem('seed-reason-test', '1');
      sessionStorage.setItem('recovery-test-mode', 'emptyUpgrade');
      localStorage.setItem(key, JSON.stringify(seed));
    }, { key: stateKey, seed });
    await page.reload();
    await page.locator('.tour-card h3').first().waitFor();
    const panel = await openPanel(page);
    const retry = panel.getByRole('button', { name: '补齐剩余理由' });
    await retry.waitFor();
    const order = (await snapshot(page)).state.result.items.map(item => item.tourId);
    await page.evaluate(() => window.__setRecoveryMode('emptyUpgrade'));
    await retry.click();
    await page.waitForFunction(() => window.__recoveryCalls.some(call => call.upgrade));
    const paused = await waitState(page, state => state.pendingContext?.recoveryState === 'paused' && state.result?.reasonPhase === 'base');
    assert.deepEqual(paused.result.items.map(item => item.tourId), order);
    await page.reload();
    const restoredPanel = await openPanel(page);
    const restoredRetry = restoredPanel.getByRole('button', { name: '补齐剩余理由' });
    await restoredRetry.waitFor();
    await page.evaluate(() => window.__setRecoveryMode('complete'));
    await restoredRetry.click();
    const completed = await waitState(page, state => state.result?.reasonPhase === 'full' && !state.pendingContext && !state.pendingPrompt);
    assert.deepEqual(completed.result.items.map(item => item.tourId), order);
    assert.equal((await snapshot(page)).calls.filter(call => !call.upgrade).length, 0);
    await retry.waitFor({ state: 'hidden' });
  });
  await run('reload persists pending context then completion clears it', 'partial', async (page, evidence) => {
    await search(page);
    const initial = await waitState(page, state => !!state.pendingContext?.checkpoint?.items?.length);
    await interrupt(page);
    evidence.beforeReload = await snapshot(page);
    await page.reload();
    await page.locator('.tour-card h3').first().waitFor({ timeout: 60000 });
    const restored = await waitState(page, state => !!state.pendingContext);
    assert.equal(restored.pendingContext.turnId, initial.pendingContext.turnId);
    for (const field of ['prompt', 'activeFilters', 'searchQuery', 'messages', 'preferenceMemory', 'previousResult', 'checkpoint']) {
      assert.deepEqual(restored.pendingContext[field], initial.pendingContext[field], 'reload preserves ' + field);
    }
    assertOneUser(restored, initial.pendingContext.prompt);
    await page.waitForFunction(() => window.__recoveryCalls.filter(call => call.ranking).length >= 2 && typeof window.__finishRecovery === 'function' && window.__activeRecoveryRank >= 2);
    evidence.completed = await finish(page);
    await page.reload();
    const settled = await waitState(page, state => state.pendingContext === null && state.pendingPrompt === null && state.result?.status?.mode === 'ai');
    assert.equal(settled.autoResumeRemaining, 0);
    evidence.afterCompletedReload = await snapshot(page);
  });
} catch (error) { report.fatal = error.stack || String(error); }
finally {
  try { if (browser) await browser.close(); } catch (error) { report.browserCleanupFailure = String(error); }
  if (server.listening) await new Promise(resolve => server.close(resolve));
  report.finishedAt = new Date().toISOString();
  report.exitCode = report.fatal || report.browserCleanupFailure || report.pageerrors.length || report.scenarios.some(entry => entry.status !== 'passed') ? 1 : 0;
  fs.mkdirSync(path.dirname(reportPath), { recursive: true });
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2));
  process.exitCode = report.exitCode;
  console.log('RECOVERY RESULT', JSON.stringify({ exitCode: report.exitCode, reportPath, scenarios: report.scenarios.map(({ name, status }) => ({ name, status })), fatal: report.fatal }));
}
