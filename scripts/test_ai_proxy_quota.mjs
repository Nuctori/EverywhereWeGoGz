import assert from 'node:assert/strict';
import proxy, { runFreeTask } from '../cloudflare/ai-proxy/ai-worker/worker.ts';
const env = { BIGMODEL_API_KEY: 'a', BIGMODEL_API_KEY_2: 'b', OPENROUTER_API_KEY: 'router', OPENROUTER_API_KEY_2: 'duplicate' };
const req = () => new Request('https://ai.114124.xyz/v1/chat/completions',{method:'POST',headers:{Origin:'https://nuctori.github.io'},body:JSON.stringify({messages:[],stream:false})});
const orig = fetch, clock = Date.now;
let now = clock(); const calls = [];
const ok = () => Response.json({choices:[{message:{content:'ok'}}]});
try {
  Date.now = () => now;
  globalThis.fetch = async (url,init) => {
    const model = JSON.parse(init.body).model;
    calls.push([new URL(url).hostname,init.headers.Authorization,model]);
    if (url.includes('bigmodel')) return new Response('{}',{status:429,headers:{'Retry-After':'120'}});
    return ok();
  };
  await proxy.fetch(req(),env);
  assert.deepEqual(calls.map(x=>x[1]),['Bearer a','Bearer router'],'429 must not rotate a second key');
  calls.length=0;
  await runFreeTask(env,{messages:[],stream:true});
  assert.deepEqual(calls.map(x=>x[1]),['Bearer router'],'task SSE must respect synchronous JSON cooldown');
  now += 120001; calls.length=0;
  await proxy.fetch(req(),env);
  assert.equal(calls[0][1],'Bearer a');
  const router={OPENROUTER_API_KEY:'router',OPENROUTER_API_KEY_2:'duplicate'};
  const models=[];
  globalThis.fetch=async (_,init)=>{const {model}=JSON.parse(init.body);models.push(model);return models.length===1?new Response(null,{status:404}):ok()};
  assert.equal((await proxy.fetch(req(),router)).status,200);
  assert.deepEqual(models,['google/gemma-4-26b-a4b-it:free','google/gemma-4-31b-it:free']);
  models.length=0;
  globalThis.fetch=async (_,init)=>{models.push(JSON.parse(init.body).model);return new Response(null,{status:429,headers:{'Retry-After':'90'}})};
  await proxy.fetch(req(),router);
  assert.equal(models.length,1);
  const cooled=await runFreeTask(router,{messages:[],stream:true});
  assert.equal(cooled.status,503);assert.equal(cooled.headers.get('retry-after'),'90');assert.equal(models.length,1);
  const anonymous=[];
  globalThis.fetch=async (url,init)=>{anonymous.push({url,body:JSON.parse(init.body),auth:new Headers(init.headers).has('authorization')});return ok()};
  const fallback=await runFreeTask({...router,ENABLE_OVH_ANONYMOUS:'1',OVH_MODEL:'paid',ENABLE_EXTRA_KEYLESS:'1'}, {messages:[],stream:true,thinking:{type:'disabled'}});
  assert.equal(fallback.headers.get('X-EWG-Upstream'),'ovh');
  assert.deepEqual(anonymous,[{url:'https://oai.endpoints.kepler.ai.cloud.ovh.net/v1/chat/completions',body:{messages:[],stream:true,model:'Qwen3.8-27B'},auth:false}]);
  now+=90001;const chain=[];
  globalThis.fetch=async (_,init)=>{const m=JSON.parse(init.body).model;chain.push(m);return m==='openrouter/free'?ok():new Response(null,{status:404})};
  const routed=await runFreeTask({OPENROUTER_API_KEY:'router',OPENROUTER_MODEL:'paid'}, {messages:[]});
  assert.equal(routed.headers.get('X-EWG-Upstream'),'openrouter:free');
  assert.deepEqual(chain,['google/gemma-4-26b-a4b-it:free','google/gemma-4-31b-it:free','openrouter/free']);
  now += 120001;
  const ctl = new AbortController();
  let count = 0;
  globalThis.fetch = async () => {
    count++;
    ctl.abort(); // Client leaves as quota headers arrive; the cooldown still belongs to the account.
    return new Response('{}',{status:429,headers:{'Retry-After':'70'}});
  };
  const one = { BIGMODEL_API_KEY: 'a' };
  await proxy.fetch(new Request(req(),{signal:ctl.signal}),one);
  const next = await runFreeTask(one, {messages:[],stream:true});
  assert.equal(count, 1, 'disconnect cannot erase a known quota block');
  assert.equal(next.headers.get('retry-after'),'70');
  console.log('PASS quota shared across keys, models, streaming and Workflow; independent failover; delisting recovery');
} finally {globalThis.fetch=orig;Date.now=clock;}
