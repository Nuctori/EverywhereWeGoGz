# EWG AI Proxy

把 LLM 上游 key 收进 Cloudflare Worker 的服务端 secrets，前端只调本 Worker，
实现"客户端不明文"。Worker 内置整条供应商链（bigmodel GLM → SiliconFlow Qwen →
OpenRouter :free），按序重试，带 Origin 白名单 + 每 IP 限速。

## 内置异步任务（与同步代理并存）

`https://ai.114124.xyz/v1/tasks`：每个任务在客户端用安全随机源生成 32 字节，转为 64 位小写 hex，每次仅通过 `X-Task-Token` 发送。不可放进 URL、日志或聊天正文；不用 Authorization、Cookie 或自建网关。仅接受原有 Origin。POST 原聊天 JSON（`stream:true`，≤256 KiB）；提交后或仍在执行时返回 `202 {"status":"pending"}`。断网时用同一 token 重投，首次创建的请求生效；GET 完成后直接读取 SSE/JSON 原始字节（≤720 KiB）、Content-Type、X-EWG-Upstream。DELETE 终止未完成任务，返回 204；不是清除历史接口。未知 404，已终止 410，推理失败 502。每 IP 每分钟创建 20 次、查询与取消合计 180 次，Cloudflare 按边缘位置近似计数。

`AI_TASKS` 绑定 `ewg-ai-tasks`（类 `AiTasks`），实例 ID 是 token 文本的 SHA-256。Workflow 保留聊天输入和结果，成功/失败保留期配置为一天；过期后不能依赖幂等性。自动重试为零，原代理内部的候选切换与短暂过载处理不变。不启用请求头采集。任务只读已有 `BIGMODEL_API_KEY`、`BIGMODEL_API_KEY_2`（固定 GLM-4.7-Flash）、`ENABLE_KILO_FREE`（可选）、`OPENROUTER_API_KEY`、`OPENROUTER_API_KEY_2`（固定 Gemma :free 与 openrouter/free）、`ENABLE_OVH_ANONYMOUS`；忽略模型覆盖和本地代理。发布前复核免费定价、至少一条可用线路、Workflow 配额与 `TASK_CREATE`、`TASK_READ` 的限流 namespace 未被占用。

本地验证（仓库根目录，Node 24；仅替换出站上游，不用线上密钥）：

```sh
npx --yes wrangler@4.173.1 deploy --cwd cloudflare/ai-proxy --dry-run --outdir .wrangler/task-test
npx --yes -p wrangler@4.173.1 -c 'node scripts/test_cloud_tasks.mjs'
node --test scripts/test_ai_proxy*.mjs
```

仅在明确批准发布后，在本目录执行以下命令。首次 deploy 按配置自动创建 Workflow，无独立 `workflows create`；先记录原版本 ID，保留控制台变量与已有 secrets。

```sh
npx wrangler@4.173.1 deployments list
npx wrangler@4.173.1 deploy --keep-vars
npx wrangler@4.173.1 workflows describe ewg-ai-tasks
```

回滚先让客户端停发新任务，恢复 `/v1/chat/completions`，在途任务查完或取消；若要回退 Worker，再执行 `npx wrangler@4.173.1 rollback <原版本ID>`。不要删除 Workflow；删除会同时丢失实例。

## 免费池与配额（2026-12-13）

- 智谱 GLM-4.7-Flash 仍优先。同步请求保留现有 Z.AI 与硅基流动配置，后台任务不继承这两家或付费模型覆盖。
- `ENABLE_KILO_FREE=1` 启用 `nvidia/nemotron-3.5-super-vl:free`。移除已不在目录中的 `reflection/beam-free`。匿名授权与配额见 https://kilo.ai/docs/gateway/usage-and-billing 。
- OpenRouter 默认 Gemma 26B，失败时尝试 Gemma 31B `:free` 和 `openrouter/free`（模型由平台选择）。只有默认配置启用多模型；429 直接跳过整组，不换 Key。免费路由可能由不同服务商处理，见 https://openrouter.ai/docs/guides/routing/routers/free-router 。
- `ENABLE_OVH_ANONYMOUS=1` 单独启用 OVHcloud `Qwen3.8-27B`，仅匿名访问，不发送鉴权或 `thinking`，不联动其他匿名服务；配置 `0` 关闭。限额每 IP 每模型 2 RPM，见 https://docs.ovhcloud.com/en/guides/public-cloud/ai-machine-learning/ai-endpoints-capabilities 。
- 本轮通过 Worker 合成中文 JSON 流式检查：Gemma 31B、OpenRouter 免费路由、OVH。Z.AI 和 Kilo Auto 超时，硅基 402，均未扩大范围。没有启用 Workers AI、自动升级或额外账户。可用性随时变化，短请求成功不保证长推荐成功。

## 新增免费线路（默认关闭）

`ENABLE_EXTRA_KEYLESS=1`：按 BlockRun → LLM7 → OVHcloud 顺序尝试境外匿名线路，全部不带 key、不转发客户端鉴权。顺序来自 2026-11-21 的真实中文 JSON 抽取压测（BlockRun 1.5s 且字段最全，OVH 质量好但只有 2 RPM/IP，放最后）。

- BlockRun `https://blockrun.ai/api/v1`，默认 `poolside/laguna-xs-2.1`（`BLOCKRUN_MODEL` 可换），30 RPM / 300 req/h per IP；网关可能替换模型，不要假设模型身份。
- LLM7 `https://api.llm7.io/v1`，默认 `gpt-oss:20b`（`LLM7_MODEL` 可换），有免费 token 时放 `LLM7_TOKEN`。
- OVHcloud `https://oai.endpoints.kepler.ai.cloud.ovh.net/v1`，默认 `Qwen3.8-27B`（`OVH_MODEL` 可换），匿名 2 RPM/IP/模型。

2026-11-21 家宽出口实测三条均返回正常正文；Worker 是共享出口，限流表现会明显更差，开启前必须在隔离 Worker 里跑通中文需求解析与排序流。匿名不等于保密：这三家会看到用户需求原文，且可能用于训练。

`ENABLE_OPENCODE_ZEN=1`：OpenCode Zen 免费额度。按 `sst/opencode` 的 `session/llm/request.ts` 复刻客户端指纹（`User-Agent: opencode/<版本>` + `x-opencode-session` / `x-opencode-request` / `x-opencode-client`，配置了 `OPENCODE_PROJECT_ID` 才带 `x-opencode-project`），端点 `https://opencode.ai/inference/openai/v1`，鉴权默认 `Bearer public`（`OPENCODE_ZEN_KEY` 可覆盖），模型默认 `big-pickle`（`OPENCODE_ZEN_MODEL` 可换）。

2026-11-21 实测：Zen 的 `/v1/models` 列出 12 个 $0 模型，但 `/chat/completions` 带不带 opencode 头都返回 429 `FreeUsageLimitError`（官方文档同样写明免费额度需要 OpenCode 客户端）。头是必要条件而非充分条件，且第三方报告称 Zen 封 Cloudflare Worker 出口 IP。因此该线路只作 best-effort 保留，默认关闭；配额判定条件变化前不要依赖它。

完整调研（各供应商 base URL、免费额度、实测证据、已下架名单）见 [`docs/free-llm-pool-survey.md`](docs/free-llm-pool-survey.md)。

## 额外匿名兜底（默认关闭）

- `ENABLE_POLLINATIONS_CLASSIC=1`：仅用于明确设置了短输出预算（不超过 768 tokens）的非流式请求。使用 Classic 公共入口，402 时按 `Retry-After` 冷却，不支付也不补发。
- `AI_HORDE_JSON_MODEL` / `AI_HORDE_SSE_MODEL`：分别配置通过验证的固定模型 ID。匿名调用，只用受信节点，无法及时服务就快速失败，不自动缩短输入。

这两条线路在现有上游之后、共享 25 秒预算，不转发客户端鉴权。仅在隔离 Worker 实测相应模式通过后配置生产变量；匿名不等于保密，不应发送凭据或敏感信息。

## 被动健康路由

每个 Worker 实例按上游候选和 JSON/SSE 模式记录冷却；失败后跳过，冷却到期只放行一条真实请求试探。429/503 有有效 `Retry-After` 时按它冷却，默认 30 秒。所有候选暂不可用且本次未发上游请求时，返回 503 和 `Retry-After`。已转发的响应不会与其他上游拼接。

通过 Worker 实时日志查看 `ai_upstream` 的跳过、试探、首个有效正文判定和耗时；不记录用户正文或 Key。流式成功仅代表已出现有效正文，不代表后续流完整。429 和带密钥的 402 按供应商共享冷却，覆盖不同密钥、模型、JSON/SSE 和任务入口；503 等可用性故障仍隔离。智谱无 Retry-After 的 1305 过载仅在原密钥上短暂退避一次。健康状态不会跨实例共享，且没有定时探测。

## 日志与排障

`wrangler.toml` 里开了 `[observability]`，日志会留在 Cloudflare Dashboard
（Workers → ewg-ai-proxy → Logs）；临时盯现场仍可用：

```bash
cd cloudflare/ai-proxy
npx wrangler tail ewg-ai-proxy --format pretty
```

三类事件：

- `ai_reject`：请求没进上游就被拒。`event` 取值 `origin_blocked`（不在 Origin 白名单——手机从镜像站、
  自定义入口或转发链接打开就是这个）、`rate_limited`（每 IP 20 次/分钟，附 `hits` / `retryAfterSec`；
  手机 4G/5G 走 CGNAT 共享出口时最容易撞）、`bad_body`、`method_blocked`。带 `origin`、完整客户端 `ip`
  和 UA 摘要，不带用户正文与 Key。
- `ai_upstream`：逐个上游的尝试（原有），看 `event` / `status` / `elapsedMs`。
- `ai_result`：一次请求的最终归属。200 带 `upstream`（命中的线路）与 `elapsedMs`；502 带 `failures`
  （每个候选的状态）；503 带 `retryAfterSec`（全部冷却中）；499 是客户端取消。

限速 429 现在带 `Retry-After`，前端据此决定等还是直接降级。前端侧：`X-EWG-Upstream` 会进错误文案；
失败原文显示在面板「本次查找未完成：…（原文）」，并落到 `localStorage['travel-ai-chat-state-v2']`
的 `pendingContext.lastFailure`。

## 第二条 GLM 线路（z.ai，默认关闭）

`ENABLE_ZAI=1` 且配置了 `ZAI_API_KEY` 时，候选链在 bigmodel 之后插入 `api.z.ai`
官方端点（同一款 GLM-4.7-Flash、独立额度），用来接住 bigmodel 免费档的间歇 429。
`ZAI_MODEL` 可覆盖模型 id。旧记录说 Workers 出口会被 WAF 拦成 405 HTML，所以默认关闭、
只作第二候选：被拦就按普通失败冷却自动摘除，不影响其它线路。

`ENABLE_ZAI` 未开启时 `ZAI_API_KEY` 不参与候选装配，密钥不会外发。

## 凭证型失败的冷却

401 / 402 / 403 是 key 失效或余额耗尽，不会自己好。带 key 的候选遇到这三种状态会冷却
30 分钟（`CREDENTIAL_FAILURE_COOLDOWN_MS`），而不是默认 30 秒——否则每一轮请求都要白撞
一趟（现场：SiliconFlow 402、OpenRouter#2 401）。匿名线路不受影响。

## 本地兜底线路（可选）

Cloudflare Workers 走共享出口 IP，免费档按出口 IP 限流，所以 bigmodel / z.ai /
OpenRouter 免费档在 Worker 里常年 429。本地兜底把同一批 key 挪到**你家里的出口 IP**
再试一轮：Worker 在这一条上转发请求，命中后以 `local:<line>` 标记。

```bash
# 1) 本机起服务（key 只在本机环境变量里，不进仓库）
#    Windows PowerShell 里先设好 BIGMODEL_API_KEY / ZAI_API_KEY / SILICONFLOW_API_KEY / OPENROUTER_API_KEY
$env:LOCAL_PROXY_TOKEN="<随机串>"; npm run proxy:local
curl http://127.0.0.1:8787/health          # 看到候选列表就算起好了

# 2) 开隧道（二选一）
npx cloudflared tunnel --url http://localhost:8787     # 临时 URL，重启会变
cloudflared tunnel route dns <tunnel> home.114124.xyz  # 固定子域，推荐

# 3) 写进 Worker
npx wrangler secret put LOCAL_PROXY_URL    # https://home.114124.xyz/v1/chat/completions
npx wrangler secret put LOCAL_PROXY_TOKEN  # 与第 1 步同一个随机串
```

顺序上它默认排在公网免费线之后、AiHorde 之前；`LOCAL_PROXY_FIRST=1` 时改排到最前面
（认定 429 是出口 IP 问题、要求先走家庭 IP 时用这个）。没配 `LOCAL_PROXY_URL` 时这条线路
不存在，不影响原有链路。本地代理同样只认 `Authorization: Bearer $LOCAL_PROXY_TOKEN`，
没有令牌一律 401（隧道是公网地址）。流式响应透传，不做整包缓冲。

> 前提判断：如果 429 是**账户级**（GLM 的 1305 并发/额度、1113 欠费），换出口 IP 也不会好；
> 只有**IP 级**限流才靠本地出口解决。`ai_upstream` 日志里的 `upstreamError` 会带上游错误码，
> 先看它再决定值不值得把这条链路常开。

## 浏览器直连兜底（前端内置）

Worker 那条链全挂时，前端会按**用户自己的出口 IP**再试三条公开线路：OVHcloud
`Qwen3.8-27B` → LLM7 `gpt-oss:20b` → AiHorde `Qwen/Qwen3.8-Flash-Next`。原因是
Cloudflare 走共享出口，免费档按 IP 打满时整条链一起 429，而每台手机各有自己的出口。

2026-11-29 实测：这三家都回 `Access-Control-Allow-Origin: *`，浏览器可以直接调；
bigmodel（GLM）与 kilo 不给跨域，所以主力线走不了这条路。OVH 与 AiHorde 收到任何
`Authorization` 头会 403/401，所以直连配置的 `apiKey` 必须为空
（见 `getProviderRequestHeaders`）。只在主路径是 `ai.114124.xyz` 时追加，用户自己配的
供应商不会被掺入；代价是用户需求原文会发给这三家匿名线路。

## 布署

```bash
npx wrangler secret put BIGMODEL_API_KEY      # 智谱开放平台 key（账号 1）
npx wrangler secret put BIGMODEL_API_KEY_2    # 智谱第二账号 key（可选；配置即启用双 key 轮换）
npx wrangler secret put SILICONFLOW_API_KEY   # 硅基流动 key（新 key 只进这里，不进前端）
npx wrangler secret put OPENROUTER_API_KEY    # OpenRouter key
npx wrangler secret put OPENROUTER_API_KEY_2  # OpenRouter 第二把 key（双把轮换免费日额度）
npx wrangler deploy --keep-vars --var ENABLE_KILO_FREE:1
```

可选开关（同样走 `--var`）：`ENABLE_EXTRA_KEYLESS=1`、`ENABLE_OPENCODE_ZEN=1`、`ENABLE_ZAI=1`、`LOCAL_PROXY_FIRST=1`；可选覆盖 `BIGMODEL_MODEL` / `OVH_MODEL` / `LLM7_MODEL` / `LLM7_TOKEN` / `BLOCKRUN_MODEL` / `OPENCODE_ZEN_MODEL` / `OPENCODE_ZEN_KEY` / `OPENCODE_VERSION` / `OPENCODE_CLIENT` / `OPENCODE_PROJECT_ID` / `OPENROUTER_MODEL` / `ZAI_MODEL`。

OpenRouter 线路的默认免费 id 为 `google/gemma-4-26b-a4b-it:free`。2026-11-21 原来的 `poolside/laguna-xs-2.1:free` 已从 OpenRouter 目录整体下架（`/api/v1/models` 里已无任何 poolside 条目），换 id 前保持 `:free` 后缀，否则该候选会被 `endsWith(':free')` 判断直接跳过。

从 `cloudflare/ai-proxy` 目录执行。现有前端继续使用 `https://ai.114124.xyz/v1`，不需要重新发布前端。

故障优先切换可用候选；仅智谱明确返回 1305 且没有 `Retry-After` 时，首次请求在预算内短等 800 毫秒再试一次。请求级 400、413、422 不触发冷却；持续推理帧延长空闲窗口，但不突破整条链预算。

## 注意

- 免费版 Workers 无持久化存储，限速是每 isolate 内存近似值，防脚本小子足够，
  防不了分布式；上游仍有各自的硬限额兜底。
- 上游、免费模型白名单和路由顺序由 `ai-worker/worker.ts` 固定。
