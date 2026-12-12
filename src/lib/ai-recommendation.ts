// AI 推荐主链路：负责意图理解、天气补充、候选筛选、排序融合、文案润色和失败回退。
import { CONCEPT_GROUPS } from '@/lib/search-concepts';
import type {
  AiProviderConfig,
  AiPreferenceMemory,
  AiRecommendationCandidate,
  AiRecommendationItem,
  AiRecommendationMessage,
  AiRecommendationProgress,
  AiRecommendationSubstep,
  AiRecommendationRequest,
  AiRecommendationResult,
  AiRecommendationSemanticNotes,
  AiWeatherContext,
  FilterState,
} from '@/types/tour';
import {
  allowsPublicInterestForTurn,
  buildPublicInterestPromptPolicy,
  hasPublicInterestLanguage,
  hasUnallowedPublicInterestLanguage,
  sanitizeAiIntentForTurn,
} from '@/lib/ai-semantic-policy';
import { DESTINATION_ALIASES, isBlockedDestinationAliasMatch } from '@/lib/destination-resolver';
import { todayCalendarDate } from '@/lib/calendar-date';
import { storedAiProviderConfigSchema } from '@/lib/runtime-schemas';
import { sortBy } from '@/lib/compose';

// 常量区统一描述推荐链路的容量、超时和缓存策略，避免各阶段各自硬编码。
const AI_CONFIG_STORAGE_KEY = 'travel-ai-provider-config';
// AI 需要看到足够多的异质候选，才能比较“整体体验”而不是只在同一关键词簇里排序。
// 仍然保留上限，避免把全量线路直接塞进模型上下文。
const MAX_AI_CANDIDATES = 96;
// 当轮重点候选（检索命中/需求匹配/偏好相关）上限：进动态 user 消息，不进稳定前缀。
const MAX_AI_FOCUS_CANDIDATES = 24;
// 简要推荐位的一句话介绍上限（字符）：保证卡片行内展示不膨胀成完整推荐语。
const MAX_AI_BRIEF_INTRO_CHARS = 40;
const MAX_AI_COMMENTARY_ITEMS = 25;
// 推荐展示结构：前 15 条带完整推荐理由（重点推荐），随后 10 条只保留看点信号
// （普通推荐）。模型按推荐度一次给出 25 条，本地按位置切分两档展示。
const MAX_AI_DETAILED_ITEMS = 15;
const MAX_AI_BRIEF_ITEMS = 10;
const MAX_AI_SELECTED_ITEMS = MAX_AI_DETAILED_ITEMS + MAX_AI_BRIEF_ITEMS;
// 首轮只让模型写前 8 条完整理由（其余先给一句话），把一次生成的尾巴缩短；
// 结果一到就先展示/落盘，再由 upgradeDeferredReasons 补第 9-15 条详细理由。
// 展示分层仍按 15 条切：第 9-15 条在首轮是"详细位 + 一句话理由"，补全后替换。
const AI_PROMPT_DETAILED_ITEMS = 8;
const MAX_AI_PROMPT_REASON_ITEMS = AI_PROMPT_DETAILED_ITEMS;
// 面板文案要显示"前 N 条已就绪"，与 prompt 的实际首轮条数保持同一来源。
export const AI_BASE_DETAILED_REASON_ITEMS = AI_PROMPT_DETAILED_ITEMS;
// 主调用前预取团期天气的重点候选目的地数（dw 字段），与调用后为排序补抓共享快照缓存。
const MAX_AI_PROMPT_WEATHER_INSIGHTS = 8;
const MAX_AI_RANKED_ITEMS = 25;
const MAX_DESTINATION_WEATHER_INSIGHTS = 6;
const ROUTE_ATLAS_MAX_GROUPS = 8;
const ROUTE_ATLAS_MAX_EXAMPLES = 2;
const MAX_RECENT_CONVERSATION_MESSAGES = 4;
const AI_FAST_FALLBACK_TIMEOUT_MS = 9000;
const AI_FREE_PROVIDER_TIMEOUT_MS = 60000;
// 前台竞速聚合上限：大 prompt 下现代模型完成一份结构化 JSON 普遍要 25s+，
// 42s 会把本来能成功的调用掐死在半路降级到本地补位——宁可让用户多等十几秒，
// 也不要一次必然失败的 AI 调用；流式有 token 信号时再放宽一档。
const AI_FREE_PROVIDER_FOREGROUND_TIMEOUT_MS = 75000;
const AI_FREE_PROVIDER_ACTIVE_FOREGROUND_TIMEOUT_MS = 100000;
// 未知供应商（自建网关/代理/新云）无法假设首包速度：非流式调用首包即整包，
// 15s 对大 prompt 结构化输出是必然超时。放宽到 45s，仍受前台聚合上限约束。
const AI_DEFAULT_PROVIDER_TIMEOUT_MS = 45000;
// GLM 主力供应商走 SSE 流式时的整请求预算：25 条 items 全文生成实测 40-80s，
// 60s/45s 档都会把正常响应掐死在半路。超时语义从"整请求一刀切"换成
// "chunk 间空闲超时"——只要流还活着就不掐，首包/响应头仍走整段上限兜底。
const AI_THINKING_PROVIDER_TIMEOUT_MS = 180000;
// 自建代理（Cloudflare Worker）的上游链预算是 25s：它必然在这个时间内要么给出
// 首块正文，要么给出 502 摘要。超过 40s 连响应头都没回来，说明这条链路已经不在
// 往回送字节了（手机切基站、锁屏冻结、弱网半连接最常见），不该让用户干等到
// provider 的 180s 整段预算——面板会一直转圈，看起来就是"AI 挂了"。
const AI_PROXY_RESPONSE_HEADER_TIMEOUT_MS = 40_000;
const AI_STREAM_IDLE_TIMEOUT_MS = 60000;
// 思维链 chunk 很密，按时间窗聚合后再 emitProgress，避免 React 高频重渲。
const AI_STREAM_PROGRESS_EMIT_INTERVAL_MS = 600;
// 面板实时摘录保留的尾部字符数（按码点切，避免截断代理对）。
const AI_STREAM_EXCERPT_CHARS = 240;
const AI_PROVIDER_RETRY_DELAY_MS = 450;
// 429/5xx 的单供应商重试退避：这类失败是上游瞬时不可用（限频/过载/网关全部
// 上游打满），450ms 快重试大概率原地复现；给一次 4s 级退避，等限频窗口滑动
// /过载缓解后再试。其余错误（网络瞬断等）保持快重试。
const AI_PROVIDER_RATE_RETRY_DELAY_MS = 4000;
// 429 的 Retry-After 是网关给出的真实恢复时间。等得起就按它等；等不起（超过这个
// 上限）就不要在同一个 provider 上白烧一次请求——手机上表现为"点了没反应"，
// 服务端表现为同一个 IP 的限速窗口越打越满。
const AI_PROVIDER_RETRY_AFTER_MAX_MS = 8000;
// 一次用户操作（分类头 + 主排序 + 理由补全）的总时长上限。不传它时
// requestAiRecommendations 的 budgetMs 是 Infinity，手机在弱网/切后台时
// fetch 可以一直挂着，面板就一直转圈：此前唯一兜底是 provider 自己的 180s。
// 110s 覆盖实测的 4s 分类头 + 40-80s 流式正文 + 20s 理由补全。
export const AI_RECOMMENDATION_TURN_BUDGET_MS = 110_000;
// thinking 已全局关闭（见 isGlmPrimaryStreamProvider 注释），这两个常量只剩
// 一个用途：正文（25 条 items 全文）吃满 max_tokens 触发 tokens_seen 时的
// 升压重试预算（地板×2 封顶 32k）。
const AI_THINKING_MIN_MAX_TOKENS = 16384;
// tokens_seen（输出吃满预算）重试时的升压上限。
const AI_THINKING_MAX_TOKENS_CEILING = 32768;
const WEATHER_FETCH_TIMEOUT_MS = 2200;
const AI_CACHE_PROMPT_VERSION = '2026-10-05-suitability-grade-v4';
const DEFAULT_DEPARTURE_CITY = '广州';
const WEEKDAY_LABELS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

// 把一组步骤标记为 pending/active/done，供前端稳定渲染进度条。
function withActiveSubstep(
  items: Array<{ id: string; label: string; detail?: string }>,
  activeId: string,
): AiRecommendationSubstep[] {
  const activeIndex = items.findIndex((item) => item.id === activeId);

  return items.map((item, index) => ({
    ...item,
    status: activeIndex === -1 ? 'pending' : index < activeIndex ? 'done' : index === activeIndex ? 'active' : 'pending',
  }));
}

interface AiTravelIntent {
  tripDays?: number | null;
  tripDaysMin?: number | null;
  tripDaysMax?: number | null;
  departureWithinDays?: number | null;
  departureWeekdays?: number[];
  returnWeekdays?: number[];
  departureTimeOfDay?: 'morning' | 'afternoon' | 'evening' | 'night' | 'any' | null;
  destinationHints?: string[];
  /** 用户点名"X上车/从X出发/X集合"：是上车地而非目的地，门控与评分走上车点语料。 */
  boardingHints?: string[];
  budgetMax?: number | null;
  budgetMin?: number | null;
  /** 只有用户明确要求严格不超预算时才启用价格硬冲突。 */
  budgetHardLimit?: boolean;
  travelStyle?: string[];
  mustHave?: string[];
  avoid?: string[];
  weatherSensitivity?: string[];
  semanticFocus?: string[];
  nearestAlternativeOkay?: boolean | null;
  budgetPriority?: 'low' | 'balanced' | 'premium' | null;
  refinementMode?: 'new_search' | 'refine_previous' | 'broaden' | 'replace_destination' | null;
  confidence?: number;
}

interface RecommendationContext {
  budgetPriority?: AiTravelIntent['budgetPriority'];
  weatherSensitivity?: string[];
  weatherContext?: AiWeatherContext;
  intent?: AiTravelIntent | null;
  userText?: string;
}

interface LocalRecommendationQuery {
  normalizedText: string;
  destinationHints: string[];
  boardingHints: string[];
  avoidHints: string[];
  themeHints: string[];
  coverageTerms: string[];
  // 用户原话里真实出现的覆盖词（字面命中）：权重高于概念族归一项。
  // "想漂流"归一出「玩水清凉」后,海滩/温泉产品靠概念族拿到同档覆盖分,
  // 真漂流产品反而沉底——字面词必须单独加权。
  literalCoverageTerms: string[];
  // 需求关系规格（AND/OR）：字典序排序的顶层键，偏好信号不可反超。
  demandSpec: ExperienceDemand[];
  // 交通形态偏好（高铁/邮轮等封闭集）：偏好层信号，压不过覆盖与约束方向键。
  transportHints: string[];
  // 候选语料自身的目的地词表（数据驱动）：用于检测字段与标题的目的地矛盾。
  corpusDestinationVocabulary?: string[];
  budget: ReturnType<typeof parseBudget>;
  // 无数字的低价/高品质诉求（"便宜的"）：偏好层信号，在覆盖档内定量生效。
  budgetPriority: AiTravelIntent['budgetPriority'];
  duration: ReturnType<typeof parseDuration>;
  prefersEasyPace: boolean;
  prefersRecentDeparture: boolean;
  departureWeekdays: number[];
  returnWeekdays: number[];
  departureTimeOfDay: 'morning' | 'afternoon' | 'evening' | 'night' | null;
}

interface CandidateScheduleWindow {
  departureDate: string;
  departureWeekday: number;
  returnWeekday: number | null;
}

interface DestinationWeatherInsight extends AiWeatherContext {
  role: 'departure' | 'destination';
  queryReason?: string;
  bestSeasonNote?: string;
}

interface CandidateAuditPrimitive extends RecommendationPrimitive {
  matchStatus: 'match' | 'soft_conflict' | 'fallback';
  routeGroup: string;
  conflictReasons: string[];
  userTermHits: string[];
  userTermCoverage: number;
  /** 适配档位：字典序键的序数编码（需求满足→约束→质量→贴窗），单调可排序 */
  suitabilityGrade?: number;
  priceContext: {
    poolPercentile: number | null;
    poolBand: string;
    pricePerDay: number | null;
  };
}

const THEME_KEYWORDS = [
  '亲子',
  '美食',
  '温泉',
  '海岛',
  '摄影',
  '徒步',
  '休闲',
  '自然',
  '文化',
  '避暑',
  '滑雪',
  '邮轮',
  '老人',
  '家庭',
];

const TITLE_DESTINATION_ALIASES: Record<string, string[]> = {
  湖南: ['湖南', '郴州', '崀山', '小东江', '高椅岭', '飞天山'],
  泰国: ['泰国', '曼谷', '芭堤雅', '芭提雅', '大皇宫', '玉佛寺'],
  港澳: ['港澳', '香港', '澳门', '香港澳门', '香港/澳门'],
};

const DESTINATION_COORDS: Record<string, { latitude: number; longitude: number }> = {
  桂林: { latitude: 25.2736, longitude: 110.2900 },
  三亚: { latitude: 18.2528, longitude: 109.5119 },
  海南: { latitude: 20.0174, longitude: 110.3492 },
  云南: { latitude: 25.0389, longitude: 102.7183 },
  张家界: { latitude: 29.1171, longitude: 110.4792 },
  西藏: { latitude: 29.6525, longitude: 91.1721 },
  新疆: { latitude: 43.8256, longitude: 87.6168 },
  日本: { latitude: 35.6762, longitude: 139.6503 },
  韩国: { latitude: 37.5665, longitude: 126.9780 },
  欧洲: { latitude: 48.8566, longitude: 2.3522 },
  贵州: { latitude: 26.6470, longitude: 106.6302 },
  四川: { latitude: 30.5728, longitude: 104.0668 },
  广东: { latitude: 23.1291, longitude: 113.2644 },
};

type StoredAiProviderConfig = Partial<AiProviderConfig>;

interface RecommendationPrimitive {
  id: string;
  title: string;
  source: string;
  destination: string;
  tripDays: number;
  price: number;
  theme: string;
  tags: string[];
  highlights: string[];
  transportType: string;
  accommodationLevel: string;
  meals: string;
  leisureLevel: AiRecommendationCandidate['leisureLevel'];
  suitableFor: string[];
  season: string;
  rating: number;
  groupSize: string;
  isHot: boolean;
  semanticAtoms: string[];
  experienceCategories: string[];
  seasonalComfortAtoms: string[];
  schedule: ReturnType<typeof inferScheduleHints>;
  /** 上车点独立语料（不含标题/目的地），供"X上车"意图的门控与评分使用 */
  boardingCorpus: string;
}

interface RouteAtlasGroup {
  region: string;
  theme: string;
  count: number;
  priceRange: ReturnType<typeof formatRange>;
  dayRange: ReturnType<typeof formatRange>;
  keywords: string[];
  examples: Array<{ id: string; title: string; price: number; days: number; destination: string; atoms: string[] }>;
}

type RouteAtlas = RouteAtlasGroup[];
type RecommendationAuditContext = ReturnType<typeof buildRecommendationAuditContext>;

const searchCorpusCache = new WeakMap<AiRecommendationCandidate, string>();
// 班期窗/未来班期列表按 tour 引用缓存（键里带 today，跨日失效）。这两项原先
// 每次 scoreTour 都重算一遍，是点击后"到首包前"那段时间的主要本地成本。
const candidateScheduleWindowsCache = new WeakMap<AiRecommendationCandidate, { today: string; windows: CandidateScheduleWindow[] }>();
const candidateDepartureDatesCache = new WeakMap<AiRecommendationCandidate, { today: string; dates: string[] }>();
const atlasRegionsCache = new Map<string, string[]>();
const primitiveExperienceAtomsCache = new Map<string, string[]>();
// 原语按 tour id 缓存，而不是按对象引用。TourList 每次渲染都会重建候选对象，
// normalizeCandidateTour 又会为过期线路再造一层新对象，引用做的 WeakMap 因此
// 几乎永远查不中：6483 条候选冷算约 500ms，正好压在点「AI 帮我挑」的那一帧上。
// 原语内容本身只由线路字段决定（见 buildTourPrimitive），按 id 缓存不改变结果。
const primitiveCache = new Map<string, RecommendationPrimitive>();
const normalizedTourCache = new WeakMap<AiRecommendationCandidate, AiRecommendationCandidate>();
const routeAtlasCache = new WeakMap<AiRecommendationCandidate[], Map<string, RouteAtlas>>();
// 稳定池按"池内容指纹"缓存，而不是按数组引用。TourList 每次渲染都会重建
// aiCandidateTours 数组，引用缓存等于每轮都重算：6483 条候选在全量重算下
// 实测约 600ms 的同步主线程占用，正好压在点「AI 帮我挑」的那一帧上。
const stablePromptPoolByFingerprint = new Map<string, StablePromptPool>();
const weatherSnapshotCache = new Map<string, Promise<{
  forecastSummary: string;
  dateSpecificSummary?: string;
  weatherWindowLabel?: string;
  weatherRiskLevel?: AiWeatherContext['weatherRiskLevel'];
  weatherComfortScore?: number;
  weatherComfortSummary?: string;
  weatherTemperatureComfort?: number;
  weatherHumidityComfort?: number;
  weatherOutdoorIndex?: number;
  source: 'open-meteo' | 'seasonal-rule';
}>>();

const GUANGDONG_WEATHER_CITIES = new Set([
  '广州', '韶关', '清远', '河源', '肇庆', '惠州', '汕尾', '汕头', '潮州', '揭阳', '梅州',
  '阳江', '湛江', '茂名', '云浮', '江门', '珠海', '深圳', '佛山', '东莞', '中山',
]);
const GUANGDONG_WEATHER_REGION_REPRESENTATIVES: Record<string, string> = {
  粤北: '韶关',
  粤东: '汕尾',
  粤西: '阳江',
};

function resolveGuangdongWeatherCity(destination: string, corpus = '') {
  const normalizedDestination = String(destination || '').trim();
  if (GUANGDONG_WEATHER_CITIES.has(normalizedDestination)) return normalizedDestination;
  if (!/(?:广东|粤东|粤西|粤北)/.test(normalizedDestination)) return '';

  const matchedCity = [...GUANGDONG_WEATHER_CITIES]
    .find((city) => `${normalizedDestination} ${corpus}`.includes(city));
  if (matchedCity) return matchedCity;

  const regionRepresentative = Object.entries(GUANGDONG_WEATHER_REGION_REPRESENTATIVES)
    .find(([region]) => normalizedDestination.includes(region))?.[1];
  if (regionRepresentative) return regionRepresentative;
  return matchedCity || '广州';
}

const ACTIVE_TRAVEL_HOUR_WEIGHTS = new Map([
  [12, 0.65], [13, 0.85], [14, 1], [15, 1], [16, 1.05],
  [17, 1.1], [18, 1.1], [19, 1], [20, 0.85], [21, 0.6],
]);

type WeatherHourlyInput = {
  time: string[];
  precipitationProbability: number[];
  precipitation: number[];
  weatherCode: number[];
  temperature: number[];
  humidity: number[];
  windGusts: number[];
};

type WeatherComfortAssessment = {
  score: number;
  riskLevel: NonNullable<AiWeatherContext['weatherRiskLevel']>;
  summary: string;
  temperatureComfort: number;
  humidityComfort: number;
  outdoorIndex: number;
};

function clampWeatherValue(value: number, min = 0, max = 1) {
  return Math.min(max, Math.max(min, value));
}

function getFiniteWeatherNumber(values: number[], index: number, fallback: number) {
  const value = Number(values[index]);
  return Number.isFinite(value) ? value : fallback;
}

function getWeatherHour(time: string) {
  const match = String(time || '').match(/T(\d{2}):/);
  return match ? Number(match[1]) : null;
}

function isSevereWeatherCode(code: number) {
  return code >= 95;
}

function getPrecipitationIntensity(precipitation: number, weatherCode: number) {
  if (isSevereWeatherCode(weatherCode)) return 1;
  if (precipitation <= 0.1) return 0.08;
  if (precipitation <= 1) return 0.22;
  if (precipitation <= 3) return 0.55;
  return 0.95;
}

function getTemperatureComfort(temperature: number) {
  if (temperature >= 20 && temperature <= 30) return 100;
  if (temperature > 30 && temperature <= 33) return 100 - (temperature - 30) / 3 * 25;
  if (temperature > 33 && temperature <= 35) return 75 - (temperature - 33) / 2 * 35;
  if (temperature > 35) return Math.max(0, 40 - (temperature - 35) / 8 * 40);
  if (temperature >= 16) return 100 - (20 - temperature) / 4 * 25;
  if (temperature >= 10) return 75 - (16 - temperature) / 6 * 45;
  return Math.max(0, 30 - (10 - temperature) / 20 * 30);
}

function getHumidityComfort(humidity: number) {
  if (humidity >= 40 && humidity <= 75) return 100;
  if (humidity > 75 && humidity <= 85) return 100 - (humidity - 75) / 10 * 30;
  if (humidity > 85) return Math.max(0, 70 - (humidity - 85) / 15 * 70);
  if (humidity >= 25) return 100 - (40 - humidity) / 15 * 25;
  return Math.max(0, 75 - (25 - humidity) / 25 * 75);
}

function assessWeatherHour(sample: {
  precipitationProbability: number;
  precipitation: number;
  weatherCode: number;
  temperature: number;
  humidity: number;
  windGusts: number;
}) {
  const rainProbability = clampWeatherValue(sample.precipitationProbability / 100);
  const intensity = getPrecipitationIntensity(sample.precipitation, sample.weatherCode);
  const isRainy = rainProbability >= 0.35 || sample.precipitation > 0.1 || sample.weatherCode >= 51;
  const rainRisk = rainProbability * intensity * (isSevereWeatherCode(sample.weatherCode) ? 1.35 : 1);
  const windRisk = clampWeatherValue((sample.windGusts - 30) / 35) * 0.25;
  const severeRisk = isSevereWeatherCode(sample.weatherCode) ? 0.45 : 0;
  const outdoorIndex = Math.round((1 - clampWeatherValue(rainRisk + windRisk + severeRisk)) * 100);
  const temperatureComfort = getTemperatureComfort(sample.temperature);
  const humidityComfort = getHumidityComfort(sample.humidity);

  return {
    comfortScore: temperatureComfort * 0.3 + humidityComfort * 0.2 + outdoorIndex * 0.5,
    temperatureComfort,
    humidityComfort,
    outdoorIndex,
    isRainy,
    isSevere: isSevereWeatherCode(sample.weatherCode) || sample.windGusts >= 50,
  };
}

function formatWeatherHourRange(hours: number[]) {
  if (hours.length === 0) return '';
  const ranges: string[] = [];
  let start = hours[0];
  let end = hours[0];
  for (const hour of hours.slice(1)) {
    if (hour === end + 1) {
      end = hour;
      continue;
    }
    ranges.push(start === end ? `${start}点` : `${start}-${end}点`);
    start = hour;
    end = hour;
  }
  ranges.push(start === end ? `${start}点` : `${start}-${end}点`);
  return ranges.join('、');
}

function assessWeatherComfortForDate(targetDate: string, hourly: WeatherHourlyInput): WeatherComfortAssessment | null {
  const samples = hourly.time.map((time, index) => {
    const hour = getWeatherHour(time);
    if (hour === null || !String(time).startsWith(targetDate)) return null;
    return {
      hour,
      weight: ACTIVE_TRAVEL_HOUR_WEIGHTS.get(hour) || 0.05,
      ...assessWeatherHour({
        precipitationProbability: getFiniteWeatherNumber(hourly.precipitationProbability, index, 0),
        precipitation: getFiniteWeatherNumber(hourly.precipitation, index, 0),
        weatherCode: getFiniteWeatherNumber(hourly.weatherCode, index, 0),
        temperature: getFiniteWeatherNumber(hourly.temperature, index, 28),
        humidity: getFiniteWeatherNumber(hourly.humidity, index, 70),
        windGusts: getFiniteWeatherNumber(hourly.windGusts, index, 0),
      }),
    };
  }).filter(Boolean) as Array<{
    hour: number;
    weight: number;
    comfortScore: number;
    temperatureComfort: number;
    humidityComfort: number;
    outdoorIndex: number;
    isRainy: boolean;
    isSevere: boolean;
  }>;

  const activeSamples = samples.filter((sample) => ACTIVE_TRAVEL_HOUR_WEIGHTS.has(sample.hour));
  if (activeSamples.length === 0) return null;

  const activeWeight = activeSamples.reduce((sum, sample) => sum + sample.weight, 0);
  const temperatureComfort = Math.round(activeSamples.reduce((sum, sample) => sum + sample.temperatureComfort * sample.weight, 0) / activeWeight);
  const humidityComfort = Math.round(activeSamples.reduce((sum, sample) => sum + sample.humidityComfort * sample.weight, 0) / activeWeight);
  const outdoorIndex = Math.round(activeSamples.reduce((sum, sample) => sum + sample.outdoorIndex * sample.weight, 0) / activeWeight);
  const outsideRain = samples.some((sample) => !ACTIVE_TRAVEL_HOUR_WEIGHTS.has(sample.hour) && sample.isRainy);
  const activeRainHours = activeSamples.filter((sample) => sample.isRainy).map((sample) => sample.hour);
  const activeSevere = activeSamples.some((sample) => sample.isSevere);
  const score = Number((temperatureComfort * 0.3 + humidityComfort * 0.2 + outdoorIndex * 0.5).toFixed(1));
  const riskLevel: WeatherComfortAssessment['riskLevel'] = activeSevere || score <= 60
    ? 'worse'
    : score <= 82
      ? 'mixed'
      : 'better';

  let summary = `${formatMonthDay(targetDate)}12-21点天气影响较小`;
  if (activeRainHours.length > 0) {
    const rainRange = formatWeatherHourRange(activeRainHours);
    summary = score > 82
      ? `${formatMonthDay(targetDate)}${rainRange}以阴天或小雨为主，户外指数仍较好，出行影响较小`
      : `${formatMonthDay(targetDate)}${rainRange}有降雨，12-21点出行影响${riskLevel === 'worse' ? '较大' : '中等'}`;
  } else if (outsideRain) {
    summary = `${formatMonthDay(targetDate)}降雨主要不在12-21点，出行时段影响较小`;
  }
  if (activeSevere) summary += '，需额外留意雷暴或强风';

  return { score, riskLevel, summary, temperatureComfort, humidityComfort, outdoorIndex };
}

function percentile(sortedValues: number[], ratio: number) {
  if (sortedValues.length === 0) return null;
  const index = Math.min(sortedValues.length - 1, Math.max(0, Math.floor((sortedValues.length - 1) * ratio)));
  return sortedValues[index];
}

function normalizeText(value: string) {
  return value.trim().toLowerCase();
}

function normalizeLooseKey(value: string | number | null | undefined) {
  return String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/[\s\-_/|()[\]【】·.,，。:：'"`]+/g, '');
}

function compactPreferenceMemoryForPrompt(memory: AiPreferenceMemory | null) {
  if (!memory) return null;

  return {
    d: memory.destinationHints,
    ts: memory.travelStyle,
    mh: memory.mustHave,
    av: memory.avoid,
    ws: memory.weatherSensitivity,
    sf: memory.semanticFocus || [],
    na: memory.nearestAlternativeOkay ?? null,
    b0: memory.budgetMin ?? null,
    b1: memory.budgetMax ?? null,
    bp: memory.budgetPriority ?? null,
    td: memory.tripDays ?? null,
    t0: memory.tripDaysMin ?? null,
    t1: memory.tripDaysMax ?? null,
    dd: memory.departureWithinDays ?? null,
    dw: memory.departureWeekdays,
    rw: memory.returnWeekdays || [],
    dt: memory.departureTimeOfDay ?? null,
    rm: memory.refinementMode ?? null,
  };
}

function compactIntentForPrompt(intent: AiTravelIntent | null) {
  if (!intent) return null;

  return {
    td: intent.tripDays ?? null,
    t0: intent.tripDaysMin ?? null,
    t1: intent.tripDaysMax ?? null,
    dd: intent.departureWithinDays ?? null,
    dw: intent.departureWeekdays || [],
    rw: intent.returnWeekdays || [],
    dt: intent.departureTimeOfDay ?? null,
    d: intent.destinationHints || [],
    b0: intent.budgetMin ?? null,
    b1: intent.budgetMax ?? null,
    ts: intent.travelStyle || [],
    mh: intent.mustHave || [],
    av: intent.avoid || [],
    ws: intent.weatherSensitivity || [],
    sf: intent.semanticFocus || [],
    na: intent.nearestAlternativeOkay ?? null,
    bp: intent.budgetPriority ?? null,
    rm: intent.refinementMode ?? null,
    cf: intent.confidence ?? null,
  };
}

function compactWeatherContextForPrompt(context: AiWeatherContext) {
  return {
    d: context.destination,
    td: context.travelDate || '',
    fs: context.forecastSummary,
    ds: context.dateSpecificSummary || '',
    wl: context.weatherWindowLabel || '',
    rl: context.weatherRiskLevel || '',
    sa: context.seasonAdvice,
    if: context.inferredFrom || [],
    qr: context.queryReason || '',
    bs: context.bestSeasonNote || '',
    ro: context.role || '',
    so: context.source,
  };
}

function compactRangeForPrompt(range: ReturnType<typeof formatRange>) {
  if (!range) return null;
  return [range.min, range.p25, range.median, range.p75, range.max];
}

function compactAuditSnapshotForPrompt(
  snapshot: ReturnType<typeof summarizeToursForAudit> | null | undefined,
) {
  if (!snapshot) return null;
  return {
    c: snapshot.count,
    pr: compactRangeForPrompt(snapshot.priceRange),
    dr: compactRangeForPrompt(snapshot.dayRange),
    td: snapshot.topDestinations.map((item) => [item.name, item.count]),
    tt: snapshot.topThemes.map((item) => [item.name, item.count]),
  };
}

function compactDestinationWeatherInsightsForPrompt(insights: DestinationWeatherInsight[]) {
  return insights.map((insight) => compactWeatherContextForPrompt(insight));
}

function compactRouteAtlasForPrompt(routeAtlas: RouteAtlas) {
  return routeAtlas.map((group) => ({
    r: group.region,
    t: group.theme,
    c: group.count,
    pr: compactRangeForPrompt(group.priceRange),
    dr: compactRangeForPrompt(group.dayRange),
    k: compactPromptStrings(group.keywords, 3, 10),
  }));
}

function compactAuditContextForPrompt(context: RecommendationAuditContext) {
  const compact = compactRecommendationAuditContext(context);
  return {
    ps: compact.previousSummary,
    pt: compactAuditSnapshotForPrompt(compact.previousTopResultSnapshot),
    ep: compactAuditSnapshotForPrompt(compact.effectivePoolSnapshot),
    br: compact.businessRules,
  };
}

function buildPublicInterestReasoningContext(
  candidates: ReturnType<typeof compactCandidates>,
  intent: AiTravelIntent | null,
  userText: string,
) {
  if (!hasPublicInterestNeed(intent, userText)) return null;

  const stronger = candidates
    .filter((candidate) =>
      primitiveHasPublicInterestEvidence(candidate) &&
      getPrimitiveConflictReasons(intent, candidate).length === 0,
    )
    .slice(0, 4)
    .map((candidate) => [
      candidate.id,
      compactPromptText(candidate.title, 26),
      compactPromptStrings([
        ...candidate.tags,
        ...candidate.highlights,
        ...candidate.semanticAtoms,
        ...candidate.experienceCategories,
      ], 3, 10),
    ]);

  const nearAlternatives = candidates
    .filter((candidate) =>
      candidate.conflictReasons.some((reason) => reason.includes('不像县域乡村或公益方向')) ||
      primitiveHasUrbanLeisureEvidence(candidate) ||
      primitiveHasLuxuryResortEvidence(candidate),
    )
    .slice(0, 4)
    .map((candidate) => [
      candidate.id,
      compactPromptText(candidate.title, 26),
      compactPromptStrings(candidate.conflictReasons, 1, 18),
    ]);

  return {
    mode: 'public_interest',
    meaning:
      '这类表达通常不是在找一线城市地标或纯酒店放松，而是在找更接近县域、乡村、村寨、梯田、民族聚落或商业化更弱的在地体验。',
    positiveEvidence: ['县域', '乡村', '村寨', '梯田', '助农', '非遗', '研学', '民族村'],
    nearAlternativeSignals: ['城市地标', '购物商圈', '豪华酒店', '温泉度假', '热门都市打卡'],
    decisionRule:
      '把它当成理解镜头而不是硬过滤器。只有当更像县域乡村的候选在预算、天数、班期或天气上明显不合适时，才把城市休闲或酒店放松线排到前面。',
    noEvidenceRule:
      '如果候选里没有足够证据，不要硬说扶贫或公益项目，只能如实说明它是更接近县域乡村体验的替代。',
    strongerExamples: stronger,
    nearAlternativeExamples: nearAlternatives,
  };
}

function compactPromptText(value: string | null | undefined, maxLength = 36) {
  const text = (value || '')
    .replace(/\s+/g, ' ')
    .replace(/[＊*｜|＜＞<>【】]/g, ' ')
    .trim();
  if (text.length <= maxLength) return text;
  return text.slice(0, maxLength);
}

function compactPromptStrings(
  values: Array<string | null | undefined>,
  maxItems: number,
  maxLength = 18,
) {
  return uniqueStrings(values)
    .map((value) => compactPromptText(value, maxLength))
    .filter(Boolean)
    .slice(0, maxItems);
}

// 完整候选行（25 列）：稳定事实列 + 本轮匹配注解列。用于当轮重点候选（fh）。
function compactCandidatesForPrompt(candidates: ReturnType<typeof compactCandidates>) {
  return candidates.map((candidate) => [
    candidate.id,
    compactPromptText(candidate.title, 52),
    candidate.destination,
    candidate.tripDays,
    candidate.price,
    candidate.theme,
    candidate.source,
    candidate.leisureLevel,
    candidate.isHot ? 1 : 0,
    candidate.matchStatus,
    compactPromptText(candidate.routeGroup, 26),
    candidate.schedule.departureDates.slice(0, 3),
    candidate.schedule.departureWeekdays.slice(0, 3),
    candidate.schedule.hasEveningOrNightDeparture ? 1 : 0,
    candidate.priceContext.pricePerDay ?? null,
    candidate.suitabilityGrade ?? null,
    compactPromptStrings(candidate.tags, 2, 10),
    compactPromptStrings(candidate.highlights, 2, 22),
    compactPromptStrings(candidate.semanticAtoms, 4, 16),
    compactPromptStrings(candidate.experienceCategories, 3, 8),
    compactPromptStrings(candidate.seasonalComfortAtoms, 2, 16),
    compactPromptStrings(candidate.conflictReasons, 2, 18),
    candidate.priceContext.poolPercentile ?? null,
    candidate.priceContext.poolBand,
    candidate.userTermCoverage,
    compactPromptStrings(candidate.userTermHits, 4, 12),
  ]);
}

// 稳定池行（21 列）：只保留与本轮查询无关的事实列。跨轮字节级一致是 KV 前缀
// 缓存命中的前提，任何当轮注解（match/conflicts/termCoverage/termHits）都不进这里。
function compactStableCandidatesForPrompt(candidates: ReturnType<typeof compactCandidates>) {
  return candidates.map((candidate) => [
    candidate.id,
    compactPromptText(candidate.title, 52),
    candidate.destination,
    candidate.tripDays,
    candidate.price,
    candidate.theme,
    candidate.source,
    candidate.leisureLevel,
    candidate.isHot ? 1 : 0,
    compactPromptText(candidate.routeGroup, 26),
    candidate.schedule.departureDates.slice(0, 3),
    candidate.schedule.departureWeekdays.slice(0, 3),
    candidate.schedule.hasEveningOrNightDeparture ? 1 : 0,
    candidate.priceContext.pricePerDay ?? null,
    compactPromptStrings(candidate.tags, 2, 10),
    compactPromptStrings(candidate.highlights, 2, 22),
    compactPromptStrings(candidate.semanticAtoms, 4, 16),
    compactPromptStrings(candidate.experienceCategories, 3, 8),
    compactPromptStrings(candidate.seasonalComfortAtoms, 2, 16),
    candidate.priceContext.poolPercentile ?? null,
    candidate.priceContext.poolBand,
  ]);
}

const STABLE_PROMPT_CANDIDATE_KEYS = [
  'id', 'title', 'destination', 'days', 'price', 'theme', 'source',
  'pace', 'hot', 'routeGroup', 'dates', 'weekdays', 'night', 'pricePerDay',
  'tags', 'highlights', 'atoms', 'cats', 'seasonAtoms', 'pricePct', 'priceBand',
] as const;

const FOCUS_PROMPT_CANDIDATE_KEYS = [
  ...STABLE_PROMPT_CANDIDATE_KEYS,
  'match', 'conflicts', 'termCoverage', 'termHits', '适配档',
] as const;

function compactCandidatesForLitePrompt(candidates: ReturnType<typeof compactCandidates>) {
  return candidates.map((candidate) => [
    candidate.id,
    compactPromptText(candidate.title, 34),
    candidate.destination,
    candidate.tripDays,
    candidate.price,
    candidate.matchStatus,
    compactPromptStrings(candidate.semanticAtoms, 2, 12),
    compactPromptStrings(candidate.experienceCategories, 2, 8),
    compactPromptStrings(candidate.seasonalComfortAtoms, 1, 14),
    compactPromptStrings(candidate.conflictReasons, 1, 14),
    candidate.priceContext.poolPercentile ?? null,
    candidate.priceContext.poolBand,
    candidate.userTermCoverage,
    compactPromptStrings(candidate.userTermHits, 3, 10),
    candidate.suitabilityGrade ?? null,
  ]);
}

// lite 稳定池行：与完整路径同样的原则，只留事实列。
function compactStableCandidatesForLitePrompt(candidates: ReturnType<typeof compactCandidates>) {
  return candidates.map((candidate) => [
    candidate.id,
    compactPromptText(candidate.title, 34),
    candidate.destination,
    candidate.tripDays,
    candidate.price,
    compactPromptStrings(candidate.semanticAtoms, 2, 12),
    compactPromptStrings(candidate.experienceCategories, 2, 8),
    compactPromptStrings(candidate.seasonalComfortAtoms, 1, 14),
    candidate.priceContext.poolPercentile ?? null,
    candidate.priceContext.poolBand,
  ]);
}

const STABLE_LITE_CANDIDATE_KEYS = [
  'id', 'title', 'destination', 'days', 'price', 'atoms', 'cats', 'seasonAtoms', 'pricePct', 'priceBand',
] as const;

const FOCUS_LITE_CANDIDATE_KEYS = [
  ...STABLE_LITE_CANDIDATE_KEYS,
  'match', 'conflicts', 'termCoverage', 'termHits', '适配档',
] as const;

function buildStablePromptPrefix(params: {
  candidates: ReturnType<typeof compactCandidates>;
  routeAtlas: RouteAtlas;
}) {
  const prices = params.candidates
    .map((candidate) => candidate.price)
    .filter((price) => Number.isFinite(price) && price > 0);

  return {
    v: AI_CACHE_PROMPT_VERSION,
    ck: STABLE_PROMPT_CANDIDATE_KEYS,
    pc: compactRangeForPrompt(formatRange(prices)),
    candidates: compactStableCandidatesForPrompt(params.candidates),
    routeAtlas: compactRouteAtlasForPrompt(params.routeAtlas),
  };
}

// 稳定候选池：只依赖数据快照本身（多样选取 + 稳定注解 + 按 id 排序），
// 与本轮查询完全解耦。按 candidateTours 数组引用做 WeakMap 记忆化——同一份
// 数据下跨轮字节级一致，是第二条 system 消息（prompt 大头）KV 前缀命中的关键。
interface StablePromptPool {
  candidates: ReturnType<typeof compactCandidates>;
  candidateIds: Set<string>;
  routeAtlas: RouteAtlas;
}
const stablePromptPoolCache = new WeakMap<AiRecommendationCandidate[], StablePromptPool>();

// 池指纹只覆盖会影响稳定池内容的字段（id 排序后逐条取值），不读高亮/标签等
// 长数组：指纹计算本身必须是毫秒级的，否则就又把成本搬回了点击路径。
const STABLE_POOL_FINGERPRINT_VERSION = 'v1';
const STABLE_POOL_FINGERPRINT_MAX_ENTRIES = 4;

function getStablePoolFingerprint(candidateTours: AiRecommendationCandidate[]): string {
  const entries = candidateTours
    .map((tour) =>
      `${tour.id}~${tour.destination}~${tour.theme}~${tour.price}~${tour.duration}~${tour.transportType}~${tour.source}~${
        (tour.tags || []).length
      }~${(tour.highlights || []).length}~${
        (tour.departureDates || []).length + (tour.hotDepartureDates || []).length
      }`,
    )
    .sort();
  return `${STABLE_POOL_FINGERPRINT_VERSION}:${entries.length}:${hashPromptFingerprint(entries.join('|'))}`;
}

function hashPromptFingerprint(value: string): string {
  // FNV-1a：够用来判断"池有没有变"，且不随池大小线性分配大字符串。
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(36);
}

function getStablePromptPool(candidateTours: AiRecommendationCandidate[]): StablePromptPool {
  const cached = stablePromptPoolCache.get(candidateTours);
  if (cached) return cached;

  const fingerprint = getStablePoolFingerprint(candidateTours);
  const fingerprintCached = stablePromptPoolByFingerprint.get(fingerprint);
  if (fingerprintCached) {
    stablePromptPoolCache.set(candidateTours, fingerprintCached);
    return fingerprintCached;
  }

  const normalized = filterPastOnlyCandidatesWhenFutureExists(
    candidateTours.map(normalizeCandidateTour),
  );
  // 归一化会产出新对象（约 1/4 的线路 departureDate 被换成最近可发团日），
  // 所以按原对象预热过的原语缓存不会被 normalizeCandidateTour 的产物命中。
  // 这里顺手把归一化后的对象也预热一次（同样的缓存，同样的结果，只是提前算），
  // 否则这一步冷算就是点击时那 400-500ms。
  warmAiRecommendationBatch(normalized);
  const stableCandidates = selectDiversePoolCompacted(normalized, [], null)
    .sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0))
    .slice(0, MAX_AI_CANDIDATES);
  const pool: StablePromptPool = {
    candidates: stableCandidates,
    candidateIds: new Set(stableCandidates.map((candidate) => candidate.id)),
    routeAtlas: buildRouteAtlas(normalized),
  };
  stablePromptPoolCache.set(candidateTours, pool);
  if (stablePromptPoolByFingerprint.size >= STABLE_POOL_FINGERPRINT_MAX_ENTRIES) {
    const oldest = stablePromptPoolByFingerprint.keys().next().value;
    if (oldest !== undefined) stablePromptPoolByFingerprint.delete(oldest);
  }
  stablePromptPoolByFingerprint.set(fingerprint, pool);
  return pool;
}

// AI 交互会用到的一大批按候选缓存的派生数据（搜索语料、原语、路线图集）是
// 懒构建的：第一次真正用到时要在主线程一次性算完 600ms 左右。下面这几个导出
// 供页面在空闲期把它切成小片预热——一次算完 600ms 的空闲任务照样会卡住交互，
// 每片只处理约 100 条（实测 <10ms），片与片之间把主线程还回去。
const WARM_AI_BATCH_SIZE = 100;

/**
 * 预热指定的一批候选（原语 + 路线图集分组键）。这些缓存都是按候选对象建立的，
 * 所以真正的 getStablePromptPool 会整批命中；这里只是把同样的活提前干完，
 * 不缓存任何结果，也就不会改变任何输出。
 */
export function warmAiRecommendationBatch(candidateTours: AiRecommendationCandidate[]) {
  for (const tour of candidateTours) {
    // 关键：原语缓存是建在"归一化后的对象"上的（normalizeCandidateTour 会把
    // 过期线路的 departureDate 换成最近可发团日并返回新对象）。只对原始对象
    // 建缓存，点击时的新对象仍要冷算原语（实测 ~500ms），所以必须对归一化
    // 后的产物建缓存。
    const normalized = normalizeCandidateTour(tour);
    buildTourPrimitive(normalized);
    getAtlasGroupKey(normalized);
  }
}

// AI 交互会用到的一大批按候选缓存的派生数据（搜索语料、原语、路线图集）是
// 懒构建的：第一次真正用到时要在主线程一次性算完 600ms 左右。下面三个导出
// 供页面在空闲期把它切成小片预热——一次算完 600ms 的空闲任务照样会卡住交互，
// 每片只处理约 100 条（实测 <10ms），片与片之间把主线程还回去。
export const AI_RECOMMENDATION_WARM_BATCH_SIZE = WARM_AI_BATCH_SIZE;

export function getAiRecommendationWarmPiece(
  candidateTours: AiRecommendationCandidate[],
  pieceIndex: number,
): AiRecommendationCandidate[] {
  const start = pieceIndex * WARM_AI_BATCH_SIZE;
  return candidateTours.slice(start, start + WARM_AI_BATCH_SIZE);
}

export function isAiRecommendationPoolWarm(candidateTours: AiRecommendationCandidate[]): boolean {
  return candidateTours.length === 0 || stablePromptPoolCache.has(candidateTours);
}

function getLatestUserText(messages: AiRecommendationMessage[]) {
  return messages
    .filter((message) => message.role === 'user')
    .at(-1)?.content ?? '';
}

function parseBudget(text: string) {
  const chineseBudgetMatch =
    text.match(/(?:预算|人均|价格|费用|花费)\s*(\d{2,6}(?:\.\d+)?)\s*(?:元|块|rmb|人民币)?\s*(以内|以下|内|左右|上下|以上|起)?/i) ||
    text.match(/(\d{2,6}(?:\.\d+)?)\s*(?:元|块|rmb|人民币)\s*(以内|以下|内|左右|上下|以上|起)?/i) ||
    text.match(/(\d{2,6}(?:\.\d+)?)\s*(以内|以下|左右|上下|以上|起)/i);
  if (chineseBudgetMatch) {
    const value = Number(chineseBudgetMatch[1]);
    if (Number.isFinite(value)) {
      const qualifier = chineseBudgetMatch[2] || '';
      if (qualifier.includes('以上') || qualifier.includes('起')) {
        return { min: value, max: Number.POSITIVE_INFINITY };
      }
      return { min: 0, max: value * (qualifier.includes('左右') || qualifier.includes('上下') ? 1.2 : 1) };
    }
  }
  const compactBudgetMatch = text.match(/(\d+(?:\.\d+)?)\s*(?:k|K|千)/);
  if (compactBudgetMatch) {
    const value = Number(compactBudgetMatch[1]) * 1000;
    if (Number.isFinite(value)) {
      return { min: 0, max: value * (text.includes('左右') ? 1.2 : 1) };
    }
  }

  const hasBudgetContext =
    /(?:预算|人均|价格|价位|花费|费用|花销|开销|多少钱|价钱|cost|budget|rmb|人民币|元|块)/i.test(text);
  const hasNonBudgetNumericContext =
    /(?:分钟|小时|天|日|晚|月|年|号|点|期|班|车程|公里|km|页|次)/i.test(text);

  if (!hasBudgetContext || hasNonBudgetNumericContext) {
    return null;
  }

  const match = text.match(/(\d{3,6})\s*(?:元|块|以内|以下|左右)?/);
  if (!match) return null;
  const value = Number(match[1]);
  if (!Number.isFinite(value)) return null;

  if (text.includes('以上') || text.includes('起')) {
    return { min: value, max: Number.POSITIVE_INFINITY };
  }

  return { min: 0, max: value * (text.includes('左右') ? 1.2 : 1) };
}

function hasStrictBudgetLanguage(text: string) {
  return /严格|必须|不能超过|不超过|最多|封顶|上限|只要预算内|只能预算内/.test(
    text.replace(/\s+/g, ''),
  );
}

// 中文数字天数归一："两天/三天/两三天/三五天"是用户最常见的表达，纯数字
// 正则解析不到会让时长约束整条失明（3天/1天线路混进"两天游"结果）。
// 多字数字词要区分两类：
//   十进制数词（十三=13、二十五=25）——含"十"且不在首位，按位值组合；
//   并列区间（两三=2-3、三五=3-5）——相邻两个个位数字，展开成区间。
const CHINESE_NUMERAL_VALUES: Record<string, number> = {
  一: 1, 两: 2, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10,
};

function parseChineseNumeralToken(numerals: string): number | null {
  if (numerals.length === 1) {
    const value = CHINESE_NUMERAL_VALUES[numerals];
    return Number.isFinite(value) ? value : null;
  }
  const tenIndex = numerals.indexOf('十');
  // 十进制数词：十/十X/ X十/ X十Y
  if (tenIndex !== -1 && numerals.length <= 3) {
    const tensPart = tenIndex === 0 ? 1 : CHINESE_NUMERAL_VALUES[numerals[0]];
    const onesPart = tenIndex === numerals.length - 1
      ? 0
      : CHINESE_NUMERAL_VALUES[numerals[tenIndex + 1]];
    if (Number.isFinite(tensPart) && Number.isFinite(onesPart)) {
      return tensPart * 10 + onesPart;
    }
    return null;
  }
  return null;
}

function normalizeChineseNumeralDuration(text: string) {
  // 同时归一 "N日"（一日游/三日游）：parseDuration 的正则认 `天|日`，
  // 只归一 `天` 会让中文数字的 `日` 形态漏过解析。
  return text.replace(/([一两二三四五六七八九十]{1,3})天/g, (match, numerals: string) => {
    const direct = parseChineseNumeralToken(numerals);
    if (direct !== null) return `${direct}天`;
    // 并列区间（两三/三五）：全部是相邻个位数字时展开
    const values = [...numerals].map((char) => CHINESE_NUMERAL_VALUES[char]);
    if (values.some((value) => !Number.isFinite(value))) return match;
    if (values.length === 2) return `${Math.min(values[0], values[1])}-${Math.max(values[0], values[1])}天`;
    return `${values[0]}-${values[values.length - 1]}天`;
  }).replace(/([一两二三四五六七八九十]{1,3})日/g, (match, numerals: string) => {
    const direct = parseChineseNumeralToken(numerals);
    return direct !== null ? `${direct}日` : match;
    // “周五晚上/星期六晚上”是星期+时刻表述：周数字后的“晚”不是住宿晚数，
    // 归一成“5晚”会把“周五晚上出发周日回”解析成 5-6 天窗，还短路掉周末
    // 往返的 2-3 天推断。负向环视只挡星期前缀，正常“五晚/三晚”照常归一。
  }).replace(/(?<![周星期拜])([一两二三四五六七八九十]{1,3})晚/g, (match, numerals: string) => {
    const direct = parseChineseNumeralToken(numerals);
    return direct !== null ? `${direct}晚` : match;
  });
}

function parseDuration(rawText: string) {
  const text = normalizeChineseNumeralDuration(rawText);
  const chineseRangeMatch = text.match(/(\d{1,2})\s*(?:-|\u5230|\u81f3|~|\uff5e)\s*(\d{1,2})\s*(?:\u5929|\u65e5)/u);
  if (chineseRangeMatch) {
    return {
      min: Number(chineseRangeMatch[1]),
      max: Number(chineseRangeMatch[2]),
    };
  }

  const chineseExactMatch = text.match(/(\d{1,2})\s*(?:\u5929|\u65e5)(?:\u5de6\u53f3|\u4e0a\u4e0b|\u4ee5\u5185|\u4ee5\u4e0b|\u4ee5\u4e0a)?/u);
  if (chineseExactMatch) {
    const value = Number(chineseExactMatch[1]);
    const matchedText = chineseExactMatch[0];
    if (matchedText.includes('\u4ee5\u4e0a')) return { min: value, max: Number.POSITIVE_INFINITY };
    if (matchedText.includes('\u4ee5\u5185') || matchedText.includes('\u4ee5\u4e0b')) return { min: 0, max: value };
    // "一天/1天"在行业语义里就是当天往返；明示精确天数（"两天""3天"）同理
    // 不做 ±1 放宽——放宽会让 3 天团与 2 天团同拿约束满足分，"两天"被
    // 3 天团占头部是评审与用户都能直接感知的约束违约。±1 只留给
    // "左右/上下"这类模糊措辞。
    if (matchedText.includes('\u5de6\u53f3') || matchedText.includes('\u4e0a\u4e0b')) {
      return { min: Math.max(0, value - 1), max: value + 1 };
    }
    return { min: value, max: value };
  }
  const rangeMatch = text.match(/(\d{1,2})\s*[-到至]\s*(\d{1,2})\s*天/);
  if (rangeMatch) {
    return {
      min: Number(rangeMatch[1]),
      max: Number(rangeMatch[2]),
    };
  }

  // 「住两晚」N 晚形态：N 晚住宿对应 N 到 N+1 天行程（两天一晚已被 天 分支
  // 优先解析为精确 2 天，不会走到这里）。
  const nightMatch = text.match(/(\d{1,2})\s*晚/);
  if (nightMatch) {
    const value = Number(nightMatch[1]);
    return { min: value, max: value + 1 };
  }

  const exactMatch = text.match(/(\d{1,2})\s*天/);
  if (!exactMatch) return null;
  const value = Number(exactMatch[1]);

  if (text.includes('以上')) {
    return { min: value, max: Number.POSITIVE_INFINITY };
  }

  if (text.includes('以内') || text.includes('以下')) {
    return { min: 0, max: value };
  }

  if (text.includes('左右') || text.includes('上下')) {
    return { min: Math.max(0, value - 1), max: value + 1 };
  }

  // 明示精确天数不放宽（与"一天"同一行业语义）。
  return { min: value, max: value };
}

function getWeekdayCandidatesFromText(text: string) {
  return WEEKDAY_LABELS
    .map((label, weekday) => {
      const short = label.replace('周', '');
      const matched =
        text.includes(label) ||
        text.includes(`星期${short}`) ||
        text.includes(`礼拜${short}`) ||
        (weekday === 0 && (text.includes('周天') || text.includes('星期天')));
      return matched ? weekday : null;
    })
    .filter((weekday): weekday is number => weekday !== null);
}

function collectDepartureWeekdays(text: string) {
  const normalized = text.replace(/\s+/g, '');
  const returnWeekdays = new Set(collectReturnWeekdays(normalized));
  // 「周末」是时段原语：周六/周日出发都算（周五晚出发已有显式 周五 分支）。
  if (/周末/.test(normalized)) {
    return [5, 6];
  }
  return getWeekdayCandidatesFromText(normalized)
    .filter((weekday) => {
      if (!returnWeekdays.has(weekday)) return true;
      const tokens = [
        WEEKDAY_LABELS[weekday],
        `星期${WEEKDAY_LABELS[weekday].replace('周', '')}`,
        `礼拜${WEEKDAY_LABELS[weekday].replace('周', '')}`,
      ];
      const hasExplicitDepartureCue = tokens.some((token) =>
        new RegExp(`${token}(?:晚|晚上|早上|上午|下午|夜里)?(?:出发|走|启程|发团|动身)`).test(normalized),
      );
      const hasExplicitReturnCue = tokens.some((token) =>
        new RegExp(`${token}(?:晚|晚上)?(?:回|回来|返程|返回|回程|结束|收工)`).test(normalized),
      );
      if (hasExplicitDepartureCue) return true;
      if (hasExplicitReturnCue) return false;
      return true;
    });
}

function collectReturnWeekdays(text: string) {
  const normalized = text.replace(/\s+/g, '');
  const weekdays = new Set<number>();
  const weekdayPatterns = [
    '周日', '周天', '周末', '周六', '周五', '周四', '周三', '周二', '周一',
    '星期日', '星期天', '星期六', '星期五', '星期四', '星期三', '星期二', '星期一',
    '礼拜天', '礼拜日', '礼拜六', '礼拜五', '礼拜四', '礼拜三', '礼拜二', '礼拜一',
  ];

  for (const token of weekdayPatterns) {
    const pattern = new RegExp(`${token}(?:晚|晚上)?(?:回|回来|返程|返回|回程|结束|收工)`);
    if (!pattern.test(normalized)) continue;
    for (const weekday of getWeekdayCandidatesFromText(token)) {
      weekdays.add(weekday);
    }
  }

  if (/周末(?:回|回来|返程|返回|回程|结束|收工)/.test(normalized)) {
    weekdays.add(0);
  }

  return [...weekdays];
}

function inferWeekendTripWindow(text: string, params: {
  departureWeekdays: number[];
  returnWeekdays: number[];
  tripDaysMin: number | null;
  tripDaysMax: number | null;
}) {
  if (params.tripDaysMin || params.tripDaysMax) {
    return {
      tripDaysMin: params.tripDaysMin,
      tripDaysMax: params.tripDaysMax,
    };
  }

  const normalized = text.replace(/\s+/g, '');
  const departureWeekday = params.departureWeekdays[0];
  const returnWeekday = params.returnWeekdays[0];
  const mentionsWeekend = /周末/.test(normalized);
  const wantsWeekendRoundTrip = departureWeekday === 5 && returnWeekday === 0;

  if (mentionsWeekend || wantsWeekendRoundTrip) {
    return { tripDaysMin: 2, tripDaysMax: 3 };
  }

  return {
    tripDaysMin: params.tripDaysMin,
    tripDaysMax: params.tripDaysMax,
  };
}

function collectDepartureTimeOfDay(text: string) {
  // 必须是"出发时刻"语境：裸 `晚` 会命中"五晚/三晚"这类天数表述，"夜游"是
  // 景点体验——把非晚间出发的用户误判成要晚出发，会反向扣掉正确结果。
  if (
    /(晚[间上]|夜间|夜里|夜班|夜发)(?:集合|出发|启程|动身|走)/.test(text) ||
    /(?:集合|出发|启程|动身)[^\u4e00-\u9fa5]{0,3}(晚上|晚间)/.test(text) ||
    /(卧铺|夕发)/.test(text)
  ) return 'evening' as const;
  if (/(凌晨|半夜)(?:集合|出发|启程|动身|走)/.test(text)) return 'night' as const;
  if (/(上午|早上|清晨|晨发)(?:集合|出发|启程|动身|走)/.test(text)) return 'morning' as const;
  if (/(下午|午后|傍晚)(?:集合|出发|启程|动身|走)/.test(text)) return 'afternoon' as const;
  return null;
}

// "广州周边/附近"是周域语义，不是点名广州市：只留 ['广州'] 会让从化/清远/
// 佛山等近郊正确答案被判"目的地不匹配"降级（它们不属于广州别名族）。
// 检测到周边语义且提示里含出发城市时，追加省级候选族。
function widenNearCityHints(text: string, hints: string[]) {
  if (!/周边|附近|周围/.test(text)) return hints;
  if (!hints.includes(DEFAULT_DEPARTURE_CITY)) return hints;
  return hints.includes('广东') ? hints : [...hints, '广东'];
}

// 目的地提示的语料富集：别名表只覆盖部分省份（缺北京/华东/云南等），像
// "国庆去北京玩5天"会因无北京条目而丢失目的地提示，冲突纪律与目的地加权
// 全部失效。候选语料自身的 destination 字段就是最全的目的地词表——数据驱动、
// 零人工维护。别名族已覆盖的值不重复注入，避免提示膨胀。
const corpusDestinationVocabCache = new WeakMap<AiRecommendationCandidate[], Set<string>>();

function getCorpusDestinationVocabulary(tours: AiRecommendationCandidate[]) {
  let vocabulary = corpusDestinationVocabCache.get(tours);
  if (!vocabulary) {
    vocabulary = new Set();
    for (const tour of tours) {
      const value = normalizeText(tour.destination || '').trim();
      if (value && value !== '其他' && value.length >= 2 && value.length <= 6) vocabulary.add(value);
    }
    corpusDestinationVocabCache.set(tours, vocabulary);
  }
  return vocabulary;
}

function enrichDestinationHintsWithCorpus(
  text: string,
  hints: string[],
  tours: AiRecommendationCandidate[],
) {
  const vocabulary = getCorpusDestinationVocabulary(tours);
  const normalized = normalizeText(text);
  const matched: string[] = [];
  for (const value of vocabulary) {
    if (hints.includes(value)) continue;
    if (hints.some((hint) => (DESTINATION_ALIASES[hint] ?? []).includes(value))) continue;
    if (normalized.includes(value)) matched.push(value);
  }
  return [...matched, ...hints];
}

function collectDestinationHints(text: string) {
  // 返回"具体别名优先、canonical 兜底"的目的地提示。用户说"阳江海陵岛"时，
  // 只返回 ['广东'] 会让所有广东线路拿到同分的目的地命中，真正的阳江线路
  // 反而被 generic 命中淹没——具体别名就是用户的真实用词，必须一等公民。
  const matched: Array<{ hint: string; index: number; canonical: string }> = [];
  for (const [destination, aliases] of Object.entries(DESTINATION_ALIASES)) {
    let bestIndex = Number.POSITIVE_INFINITY;
    let bestAlias: string | null = null;
    for (const alias of aliases) {
      const index = text.indexOf(alias);
      if (index === -1 || isBlockedDestinationAliasMatch(destination, alias, text, index)) continue;
      if (index < bestIndex) {
        bestIndex = index;
        bestAlias = alias;
      }
    }
    if (bestAlias !== null) {
      matched.push({ hint: bestAlias, index: bestIndex, canonical: destination });
    }
  }
  matched.sort((left, right) => left.index - right.index);

  const specificHints: string[] = [];
  const canonicalHints: string[] = [];
  for (const entry of matched) {
    if (entry.hint !== entry.canonical && !specificHints.includes(entry.hint)) {
      specificHints.push(entry.hint);
    }
    if (!canonicalHints.includes(entry.canonical)) {
      canonicalHints.push(entry.canonical);
    }
  }
  return [...specificHints, ...canonicalHints];
}

// 别名解析与大小写归一只由 hint 决定，原先每次调用都要遍历整张 DESTINATION_ALIASES
// 并把每个别名重新 toLowerCase——它在 scoreTour 里按全池 × 每轮检索命中。
const destinationAliasesForHintCache = new Map<string, string[]>();
const lowercaseCache = new Map<string, string>();

function lowerCached(value: string) {
  const cached = lowercaseCache.get(value);
  if (cached !== undefined) return cached;
  const lowered = value.toLowerCase();
  lowercaseCache.set(value, lowered);
  return lowered;
}

function getDestinationAliasesForHint(hint: string) {
  const cached = destinationAliasesForHintCache.get(hint);
  if (cached) return cached;
  const normalizedHint = hint.trim().toLowerCase();
  if (!normalizedHint) return [];

  const directAliases = DESTINATION_ALIASES[hint];
  if (directAliases) {
    const resolved = [hint, ...directAliases];
    destinationAliasesForHintCache.set(hint, resolved);
    return resolved;
  }

  const aliasEntry = Object.entries(DESTINATION_ALIASES).find(([, aliases]) =>
    aliases.some((alias) => lowerCached(alias) === normalizedHint),
  );

  const resolved = aliasEntry ? [aliasEntry[0], ...aliasEntry[1]] : [hint];
  destinationAliasesForHintCache.set(hint, resolved);
  return resolved;
}

function destinationHintsMatchCorpus(destinationHints: string[] | undefined, corpus: string) {
  if (!destinationHints?.length) return true;
  const normalizedCorpus = lowerCached(corpus);

  return destinationHints.some((hint) =>
    getDestinationAliasesForHint(hint).some((alias) => {
      const aliasIndex = normalizedCorpus.indexOf(lowerCached(alias));
      if (aliasIndex === -1) return false;
      // 泛命中路径同样过跨词护栏：hint 本字的字面命中若横跨两个词
      // （「流溪河源头」contains「河源」）不算命中；别名族命中不受此限。
      if (lowerCached(alias) === lowerCached(hint) &&
          isCrossWordDestinationMatch(corpus, aliasIndex, alias.length)) return false;
      return !isBlockedDestinationAliasMatch(hint, alias, corpus, aliasIndex);
    }),
  );
}

function collectDestinationHintsFromCorpus(corpus: string) {
  const matched = Object.entries(DESTINATION_ALIASES)
    .map(([destination, aliases]) => ({
      destination,
      index: aliases.reduce((bestIndex, alias) => {
        const index = corpus.toLowerCase().indexOf(alias.toLowerCase());
        if (index === -1 || isBlockedDestinationAliasMatch(destination, alias, corpus, index)) return bestIndex;
        return Math.min(bestIndex, index);
      }, Number.POSITIVE_INFINITY),
    }))
    .filter((entry) => Number.isFinite(entry.index))
    .sort((left, right) => left.index - right.index)
    .map(({ destination }) => destination);

  return matched.filter((destination) =>
    !matched.some((other) =>
      other !== destination &&
      (DESTINATION_ALIASES[destination] || []).includes(other),
    ));
}

function collectTitleDestinationHints(title: string) {
  const normalizedTitle = title.toLowerCase();
  const explicitHints = Object.entries(TITLE_DESTINATION_ALIASES)
    .filter(([, aliases]) => aliases.some((alias) => normalizedTitle.includes(alias.toLowerCase())))
    .map(([destination]) => destination);
  return uniqueStrings([
    ...collectDestinationHintsFromCorpus(title),
    ...explicitHints,
  ]);
}

function primitiveHasConflictingTitleDestination(
  intent: AiTravelIntent | null,
  primitive: RecommendationPrimitive,
) {
  if (!intent?.destinationHints?.length) return false;
  const titleHints = collectTitleDestinationHints(primitive.title);
  if (titleHints.length === 0) return false;
  return titleHints.every((hint) => !destinationHintsMatchCorpus(intent.destinationHints, hint));
}

function primitiveMatchesBoardingHints(
  intent: AiTravelIntent | null,
  primitive: RecommendationPrimitive,
) {
  const hints = intent?.boardingHints;
  if (!hints?.length) return false;
  const corpus = (primitive.boardingCorpus || '').toLowerCase();
  if (!corpus) return false;
  return hints.some((hint) => corpus.includes(hint.toLowerCase()));
}

function candidateMatchesDestinationIntent(intent: AiTravelIntent | null, primitive: RecommendationPrimitive) {
  // 用户点名"X上车"且候选上车点语料命中：直接放行——上车地成立时
  // 目的地不同不构成冲突（"增城上车去东山岛"是合法诉求）。
  if (primitiveMatchesBoardingHints(intent, primitive)) return true;
  if (!intent?.destinationHints?.length) return true;
  if (primitiveHasConflictingTitleDestination(intent, primitive)) return false;
  return destinationHintsMatchCorpus(intent.destinationHints, `${primitive.destination} ${primitive.title}`);
}

function collectThemeHints(text: string) {
  return THEME_KEYWORDS.filter((keyword) => text.includes(keyword));
}

// "增城上车 / 从广州出发 / 珠江新城集合"——用户点名的上车地不是目的地。
// 提取成 boardingHints 后：目的地提示要从原文里剥离这些短语再收集，
// 否则"增城上车"会被当成"想去增城"，召回一堆增城目的地线路。
const BOARDING_PHRASE_RE = /(?:从|在|于)?([\u4e00-\u9fa5]{2,8}?)(?:上车|出发|集合)/g;

function collectBoardingHints(text: string) {
  const normalized = normalizeText(text);
  const hints: string[] = [];
  // 时间短语不是地名：「周五晚上出发」的上车地解析曾产出 hint=周五晚上，
  // 全体候选吃无窗口罚——时间词短语一律不算上车点。
  const timePhraseRe = /^(?:今天|明天|后天|当天|当日|早上|上午|中午|下午|晚上|夜里|凌晨|傍晚|(?:周|星期|礼拜)[一二三四五六日天末])/;
  for (const match of normalized.matchAll(BOARDING_PHRASE_RE)) {
    let place = match[1]?.trim() ?? '';
    // 懒匹配会把前缀残渣卷进地名（「1000以内带娃从广州」→ place=以内带娃从广州）：
    // 取最后一个 从/在/于 之后的尾段才是出发地；尾段不足两字（「从化」）保留原样。
    const lastPrep = Math.max(place.lastIndexOf('从'), place.lastIndexOf('在'), place.lastIndexOf('于'));
    if (lastPrep >= 0) {
      const tail = place.slice(lastPrep + 1);
      if (tail.length >= 2) place = tail;
    }
    // "出发"前的地名至少两个字，避免"出发前"这类副词误命中
    if (place && place.length >= 2 && !timePhraseRe.test(place)) hints.push(place);
  }
  return uniqueStrings(hints);
}

function stripBoardingPhrases(text: string) {
  return normalizeText(text).replace(BOARDING_PHRASE_RE, ' ');
}

// 概念词表统一收口到 src/lib/search-concepts.ts 的 CONCEPT_GROUPS（查询侧与
// 线路侧共用一份）。此处保留 AI 路径独有的三个组：周边小镇/共享电瓶车是候选
// 事实摘要专用概念，不进用户查询侧；别名超集差异见下方 override。
const AI_EXTRA_CONCEPT_GROUPS = [
  {
    label: '周边小镇',
    aliases: ['镇子', '小镇', '镇上', '周边有镇', '周边小镇', '县城'],
  },
  {
    label: '共享电瓶车',
    aliases: ['共享电瓶车', '共享电动车', '电瓶车', '电动车接驳', '骑电瓶车'],
  },
] as const;

const COVERAGE_TERM_GROUPS = [...CONCEPT_GROUPS, ...AI_EXTRA_CONCEPT_GROUPS].map((group) => ({
  ...group,
  // AI 路径保留既有审计语义所需的别名超集：海边沙滩组含海岸/海湾/湾（滨水
  // 地名也算海滨），玩水清凉组含滨水词（用户说“玩水”时双湾/盐洲岛这类
  // 滨水目的地属于实际玩法，不能因数据只写“温泉联游”就判成纯泡汤）。
  ...(group.label === '海边沙滩'
    ? { aliases: [...group.aliases, '海岸', '海湾', '湾'] }
    : {}),
  ...(group.label === '玩水清凉'
    ? { aliases: [...group.aliases, '水上', '浆板', '海边', '海滩', '沙滩', '海湾', '湾'] }
    : {}),
  ...(group.label === '森林山水'
    ? { aliases: [...group.aliases, '绿道'] }
    : {}),
  ...(group.label === '文化逛城'
    ? { aliases: [...group.aliases, '祠', '寺'] }
    : {}),
  ...(group.label === '美食体验'
    ? { aliases: [...group.aliases, '牛肉', '茶点'] }
    : {}),
  ...(group.label === '亲子家庭'
    ? { aliases: [...group.aliases, '家庭'] }
    : {}),
  ...(group.label === '户外强度'
    ? { aliases: [...group.aliases, '暴走'] }
    : {}),
}));

const PUBLIC_INTEREST_EVIDENCE_TERMS = [
  '扶贫',
  '公益',
  '慈善',
  '助农',
  '乡村振兴',
  '乡村',
  '古村',
  '古镇',
  '县域',
  '县城',
  '村寨',
  '苗寨',
  '侗寨',
  '瑶寨',
  '壮寨',
  '民族村',
  '农家',
  '田园',
  '梯田',
  '山区',
  '山村',
  '非遗',
  '研学',
] as const;

function getPublicInterestSemanticAnchors(text: string) {
  if (!hasPublicInterestLanguage(text)) return [];

  return uniqueStrings([
    /(扶贫|公益|慈善|助农|乡村振兴)/.test(text) ? '公益方向' : '',
    /(贫穷|贫困|落后|欠发达|经济相对较弱|经济相对弱)/.test(text) ? '贫穷地方' : '',
    '县域乡村',
  ]);
}

function normalizeCoverageToken(value: string) {
  return normalizeSemanticAtom(value)
    .replace(/^(推荐|考虑|选择|参加|体验|安排|适合|适配|同时|兼具|兼有|带有|包含|包括|具有|拥有|想要|想找|要找|找)+/g, '')
    .replace(/(线路|旅行团|旅游团|跟团|产品|主题|项目|玩法|类别|这一类|这类|方向|候选|都可以|也可以)+$/g, '')
    .trim();
}

function canonicalizeCoverageTerm(term: string) {
  const normalized = normalizeCoverageToken(term);
  if (!normalized) return '';

  const matchedGroup = COVERAGE_TERM_GROUPS.find((group) =>
    group.label.includes(normalized) ||
    normalized.includes(group.label) ||
    group.aliases.some((alias) => normalized.includes(alias) || alias.includes(normalized)),
  );

  return matchedGroup?.label || normalized;
}

function collectCoverageTermsFromAliases(text: string) {
  const explicitlyWantsWaterPlay = /玩水|水上|漂流|溯溪|桨板|浆板|冲浪|游泳|嬉水|亲水|水世界|水上乐园|泳池/.test(text);
  const matched = COVERAGE_TERM_GROUPS
    .filter((group) => {
      if (group.label === '玩水清凉' && !explicitlyWantsWaterPlay) return false;
      return group.aliases.some((alias) => text.includes(alias)) || text.includes(group.label);
    });
  // 共享别名歧义消解：某概念组若仅靠与其它已命中组"同名或被其标签包含"的
  // 别名命中（标签本身未出现、也没有独占别名），视作被更具体的概念吸附。
  // 例如“玩水清凉一下”里的“清凉”只是玩水清凉的修饰成分，不构成森林山水
  // 诉求——否则山地温泉产品会借森林山水概念蹭成贴合候选，挤占玩水需求重点层。
  return matched
    .filter((group) => {
      if (text.includes(group.label)) return true;
      const ownAliases = group.aliases.filter((alias) => text.includes(alias));
      if (ownAliases.length === 0) return true;
      const others = matched.filter((other) => other.label !== group.label);
      const otherAliases = new Set(others.flatMap((other) => [...other.aliases]));
      const otherLabels = others.map((other) => other.label);
      return ownAliases.some(
        (alias) => !otherAliases.has(alias) && !otherLabels.some((label) => label.includes(alias)),
      );
    })
    .map((group) => group.label);
}

function getCoverageTermAliases(term: string) {
  const group = COVERAGE_TERM_GROUPS.find((candidate) => candidate.label === term);
  return group ? [group.label, ...group.aliases] : [term];
}

function collectLocalCoverageTerms(text: string) {
  return uniqueStrings([
    ...collectThemeHints(text).map(canonicalizeCoverageTerm),
    ...collectCoverageTermsFromAliases(text),
    ...extractCandidateCoverageTerms(text),
  ]).filter((term) => term.length >= 2 && term.length <= 12);
}

// 字面覆盖词 = 概念组里真实出现在用户原话中的别名/标签（"想漂流"的「漂流」）。
// 与归一概念（玩水清凉）分开返回，打分时字面命中单独加权。
function collectLiteralCoverageTerms(text: string) {
  const literal: string[] = [];
  for (const group of COVERAGE_TERM_GROUPS) {
    const matchedAlias = group.aliases.find((alias) => text.includes(alias));
    const matchedLabel = text.includes(group.label) ? group.label : null;
    const token = matchedAlias || matchedLabel;
    if (token && !literal.includes(token)) literal.push(token);
  }
  return literal;
}

function hasExplicitExperienceCoverageNeed(text: string) {
  const normalized = text.replace(/\s+/g, '');
  return /(同时|都要|都得|都想|兼具|兼有|都有|既|又|带有|含有|包含|包括|以及)/.test(normalized)
    || collectCoverageTermsFromAliases(normalized).length > 0
    || /(温泉|泡汤|海边|海滩|沙滩|美食|亲子|徒步|摄影|漂流|玩水|避暑|古镇|山水|文化)/.test(normalized);
}

function cleanAvoidTerm(value: string) {
  return value
    .replace(/^(推荐|考虑|选择|参加|体验|安排|去|玩)+/, '')
    .replace(/(线路|旅行团|旅游团|跟团|产品|主题|项目|玩法|类别|这一类|这类|啊|呀|吧|了|啦)+$/g, '')
    .replace(/[^\p{Script=Han}a-zA-Z0-9]/gu, '')
    .trim();
}

const AVOID_ATOM_KEYWORDS = [
  '温泉',
  '泡汤',
  '海边',
  '海滩',
  '沙滩',
  '徒步',
  '爬山',
  '登山',
  '溯溪',
  '漂流',
  '水上乐园',
  '暴走',
  '穿越',
  '购物',
  '日晒',
];

function expandAvoidTerm(term: string) {
  const atoms = AVOID_ATOM_KEYWORDS.filter((keyword) => term.includes(keyword));
  return atoms.length > 0 ? [term, ...atoms] : [term];
}

// 裸否定口语回避：「不爬山」「不去温泉」「泡温泉就免了」不含既有触发词
// （不想/避开/不要…），单靠触发词正则提不到，温泉/徒步会被误判成需求概念。
// 「没有温泉也行」式宽容表述同理：没 + 原子若不剥离，温泉会回流成需求概念、
// 纯温泉候选借多概念任一命中挤进贴合段。这里只做语法层否定识别，词项全部
// 复用 AVOID_ATOM_KEYWORDS 原子表与 expandAvoidTerm/cleanAvoidTerm 既有
// 结构，不新增任何领域词条。
function collectNegatedAvoidTerms(text: string) {
  const terms: string[] = [];
  for (const atom of AVOID_ATOM_KEYWORDS) {
    for (const match of text.matchAll(new RegExp(`(?:不|别|免|没)(?:去|坐|搭|有|泡|看|玩|游|提)?${atom}`, 'g'))) {
      terms.push(...expandAvoidTerm(cleanAvoidTerm(match[0])));
    }
  }
  // 「X就免了 / X免了」句式：宾语是话题而非诉求，剥离出回避词
  for (const match of text.matchAll(/([\u4e00-\u9fa5]{2,6})(?:就)?免了/g)) {
    terms.push(...expandAvoidTerm(cleanAvoidTerm(match[1])));
  }
  // 后置否定：「水上乐园和漂流就不要了」——话题在前、否定词在后（前置形态
  // 是 不要X/不X）。只取命中的回避原子（漂流/水上乐园）作排除词，整段话题
  // 短语不作排除词，防止「预算不要太高」这类非回避句式误吞。
  for (const match of text.matchAll(/([\u4e00-\u9fa5]{2,8})(?:就)?(?:不要|免了|排除|放弃)(?:了)?/g)) {
    terms.push(...expandAvoidTerm(cleanAvoidTerm(match[1])).slice(1));
  }
  return uniqueStrings(terms).filter((term) => term.length >= 2 && term.length <= 12);
}

function collectAvoidHints(text: string) {
  // 否定作用域以空格为段边界（记忆拼接文本「不要海边了 海边沙滩 温泉」的
  // 段间分隔就是空格）：否定触发词只吞本段内的词项，段外的正向重述不吞。
  // 裸否定（不/别/免/没+原子）仍用紧邻口径，见 collectNegatedAvoidTerms。
  // 剥离残渣卫生检查：纯虚词残渣（「别全是旅行团」→「全是」）不是回避对象，
  // 入选会把含这些字样的无辜产品硬清场。
  const segmentText = text.replace(/[\u3000]+/g, ' ');
  const terms = collectNegatedAvoidTerms(segmentText.replace(/\s+/g, ''));
  const matches = segmentText.matchAll(
    /(不要推荐|不推荐|不要|不想|不喜欢|不爱|别|避开|排除|不考虑|拒绝|讨厌|受不了|不接受)([^，。；;,.!?！？\s]{0,12})/g,
  );

  for (const match of matches) {
    const [, , rawSegment = ''] = match;
    const segmentTerms = rawSegment
      .split(/(?:不要推荐|不推荐|不要|不想|不喜欢|不爱|别|避开|排除|不考虑|拒绝|讨厌|受不了|不接受|、|,|，|\/|\||和|或|以及)/)
      .map(cleanAvoidTerm)
      .flatMap(expandAvoidTerm)
      .filter((term) => term.length >= 2 && term.length <= 12)
      .filter((term) => !/^[全都是也很挺蛮真还又再挺蛮]+$/u.test(term));
    terms.push(...segmentTerms);
  }

  return uniqueStrings(terms).slice(0, 8);
}

function collectLiteralAvoidHints(text: string) {
  // 空格是否定段的边界（记忆拼接文本靠空格分段）：窗口只在段内计数，
  // 段外的正向重述（「不要海边了 海边沙滩 温泉」的温泉）不得被吞进回避。
  const normalized = text.replace(/[\u3000]+/g, ' ');
  const hints: string[] = [];
  const avoidPrefix = '(?:不要|不想|不去|别去|避开|排除|不要坐|不坐|不要搭|不搭)';
  const literalTerms = [
    '飞机',
    '飞行',
    '航班',
    '海边',
    '海滩',
    '沙滩',
    '海岛',
    '温泉',
    '泡汤',
    '爬山',
    '徒步',
    '购物',
  ];

  for (const term of literalTerms) {
    // 模板串里必须写 \\s：写成 \s 会被模板求值为字母 s，否定窗就能跨空格吞词。
    if (new RegExp(`${avoidPrefix}[^，。；;,.!?！？、\\s]{0,8}${term}`).test(normalized)) {
      hints.push(term);
    }
  }

  if (/(?:不要|不想|不去|别去|避开|排除)[^，。；;,.!?！？、\s]{0,8}(?:海边|海滩|沙滩|海岛)/.test(normalized)) {
    // 家族展开不含「海岛」：供应商类目 theme="海岛度假"（614 条，含大量贴标
    // 内陆温泉货）会因类目撞字被整族硬清场；用户明确点名「不要海岛」时仍经
    // 上面 literalTerms 循环按字面进入回避。
    hints.push('海边', '海滩', '沙滩');
  }
  // 飞机↔航班成对剥离是既有规则；触发前缀放宽到通用否定前缀——「不要飞机」
  // 同样排除航班语料，否则仅含「航班」字样的候选仍会被判成贴合需求。
  if (/(?:不要|不想|不去|别去|避开|排除|不要坐|不坐|不要搭|不搭)[^，。；;,.!?！？、\s]{0,8}(?:飞机|航班|飞行)/.test(normalized)) {
    hints.push('飞机', '航班');
  }

  return uniqueStrings(hints).slice(0, 8);
}

// 回避语料展开：回避词经概念归一命中组标签时，该组别名族一并参与语料
// 排除——「避开爬山」只挡'爬山'二字，会放标题就叫徒步的产品进头部。
function expandAvoidHintsForCorpus(hints: string[]) {
  return uniqueStrings(hints.flatMap((hint) => {
    const normalized = normalizeText(hint);
    if (!normalized) return [hint];
    // 排除族只用基础别名（CONCEPT_GROUPS）：AI 审计超集（海边/沙滩/湾…）
    // 是覆盖判定的宽松证据，拿来做硬排除会把「避开漂流」连坐成屠杀全部
    // 海滩供给（单字「湾」即可击杀）——排除必须比覆盖严格。
    const group = CONCEPT_GROUPS.find(
      (candidate) => candidate.label === canonicalizeCoverageTerm(normalized),
    );
    return group ? [normalized, ...group.aliases] : [normalized];
  }));
}

// 回避词展开结果按 query 对象缓存：scoreTour 对全池每条候选都会问一次，
// 而展开只由 query.avoidHints 决定。
const queryAvoidCorpusHintsCache = new WeakMap<object, string[]>();

function getQueryAvoidCorpusHints(query: LocalRecommendationQuery) {
  const cached = queryAvoidCorpusHintsCache.get(query);
  if (cached) return cached;
  const expanded = expandAvoidHintsForCorpus(query.avoidHints);
  queryAvoidCorpusHintsCache.set(query, expanded);
  return expanded;
}

function primitiveMatchesAvoid(primitive: RecommendationPrimitive, avoid: string[] | undefined) {
  if (!avoid?.length) return [];
  const corpus = [
    primitive.title,
    primitive.destination,
    primitive.theme,
    primitive.transportType,
    primitive.accommodationLevel,
    primitive.meals,
    primitive.season,
    ...primitive.tags,
    ...primitive.highlights,
    ...primitive.suitableFor,
    ...primitive.semanticAtoms,
    ...primitive.experienceCategories,
    ...primitive.seasonalComfortAtoms,
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();

  return avoid.filter((term) => term && corpus.includes(term.toLowerCase()));
}

// 上车点语料：站点名 + 行政区 + 原文。原文必须进语料——"增城广场"这类口语说法
// 与站点实际名称（"增城中海城市广场"）不存在字面匹配，只能靠原文命中。
// 门控/评分/候选事实摘要共用这一份，避免各处口径漂移。
function getBoardingCorpus(tour: AiRecommendationCandidate) {
  if (!tour.boarding) return '';
  return [
    ...(tour.boarding.points || []).map((p) =>
      [p.name, p.district, p.city, p.quota ? `${p.quota}人起接` : '']
        .filter(Boolean)
        .join(' '),
    ),
    tour.boarding.raw || '',
    tour.boarding.summary || '',
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
}

function getSearchCorpus(tour: AiRecommendationCandidate) {
  const cached = searchCorpusCache.get(tour);
  if (cached) return cached;

  const boardingTerms = tour.boarding ? [getBoardingCorpus(tour)] : [];

  const corpus = [
    tour.title,
    tour.destination,
    tour.theme,
    tour.source,
    tour.transportType,
    tour.accommodationLevel,
    tour.meals,
    tour.groupSize,
    tour.season,
    ...tour.tags,
    ...tour.highlights,
    ...(tour.suitableFor || []),
    ...boardingTerms,
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();

  searchCorpusCache.set(tour, corpus);
  return corpus;
}

function buildLocalRecommendationQuery(text: string): LocalRecommendationQuery {
  const normalizedText = normalizeText(text);
  const avoidHints = uniqueStrings([
    ...collectAvoidHints(normalizedText),
    ...collectLiteralAvoidHints(normalizedText),
  ]);
  const departureWeekdays = collectDepartureWeekdays(normalizedText);
  const returnWeekdays = collectReturnWeekdays(normalizedText);
  const departureTimeOfDay = collectDepartureTimeOfDay(normalizedText);
  const duration = parseDuration(normalizedText);
  const inferredTripWindow = inferWeekendTripWindow(normalizedText, {
    departureWeekdays,
    returnWeekdays,
    tripDaysMin: duration?.min && Number.isFinite(duration.min) ? duration.min : null,
    tripDaysMax: duration?.max && Number.isFinite(duration.max) ? duration.max : null,
  });
  const hasExperienceCoverageNeed = hasExplicitExperienceCoverageNeed(normalizedText);
  // 回避词按包含关系过滤概念/主题词（「徒步」在回避时「户外徒步」也须剥离），
  // 否则回避主题会借复合词回流成需求概念。回避词本身是某概念组的别名时
  // （「爬山」∈ 户外徒步组别名），该概念组标签同样剥离——按既有概念表
  // 归一后比对，不新增词条。
  const canonicalAvoidLabels = uniqueStrings(
    avoidHints.map((hint) => canonicalizeCoverageTerm(normalizeText(hint))).filter(Boolean),
  );
  const notAvoidTerm = (hint: string) =>
    !avoidHints.some((avoid) => hint.includes(avoid)) && !canonicalAvoidLabels.includes(hint);

    return {
      normalizedText,
      boardingHints: collectBoardingHints(normalizedText),
      destinationHints: widenNearCityHints(
        normalizedText,
        collectDestinationHints(stripBoardingPhrases(normalizedText)),
      ),
      avoidHints,
    themeHints: collectThemeHints(normalizedText).filter(notAvoidTerm),
    coverageTerms: hasExperienceCoverageNeed
      ? uniqueStrings([
          ...collectLiteralCoverageTerms(normalizedText),
          ...collectLocalCoverageTerms(normalizedText),
        ]).filter(notAvoidTerm)
      : [],
    literalCoverageTerms: hasExperienceCoverageNeed
      ? collectLiteralCoverageTerms(normalizedText).filter(notAvoidTerm)
      : [],
    demandSpec: buildExperienceDemandSpec(normalizedText, avoidHints),
    transportHints: parseTransportHints(normalizedText, avoidHints),
    budget: parseBudget(normalizedText),
    budgetPriority: parseBudgetPriorityFromText(normalizedText),
    duration: inferredTripWindow.tripDaysMin || inferredTripWindow.tripDaysMax
      ? {
          min: inferredTripWindow.tripDaysMin ?? 0,
          max: inferredTripWindow.tripDaysMax ?? Number.POSITIVE_INFINITY,
        }
      : duration,
    prefersEasyPace:
      normalizedText.includes('轻松') ||
      normalizedText.includes('休闲') ||
      normalizedText.includes('老人'),
    prefersRecentDeparture:
      normalizedText.includes('近期') ||
      normalizedText.includes('马上') ||
      normalizedText.includes('本周'),
    departureWeekdays,
    returnWeekdays,
    departureTimeOfDay,
  };
}

function scoreTour(
  tour: AiRecommendationCandidate,
  query: LocalRecommendationQuery,
): AiRecommendationItem | null {
  const corpus = getSearchCorpus(tour);
  const primitive = buildTourPrimitive(tour);
  const matchedScheduleWindows = findMatchingScheduleWindows(tour, query);
  const hasStrictScheduleNeed = Boolean(
    query.departureWeekdays.length ||
    query.returnWeekdays.length ||
    query.departureTimeOfDay ||
    query.duration,
  );
  // 回避词展开只取决于 query，却原先在每条候选里重算：canonicalizeCoverageTerm
  // 内部跑一整套 normalizeSemanticAtom 正则，6483 条 × 多轮检索就是几百万次正则。
  // 展开结果挂到 query 上（同一 query 对象在整轮 scoreTour 里复用）。
  const avoidCorpusHints = getQueryAvoidCorpusHints(query);
  if (avoidCorpusHints.some((hint) => corpus.includes(hint))) {
    return null;
  }

  const signals: string[] = [];
  let score = 0;
  // 结构化约束（天数窗/预算上限）满足数：字典序第二层方向键——覆盖相同的
  // 候选之间，先比约束方向（"人均800"挡住万元线、"两天"压住 3 天团），再比
  // 偏好加权。无约束查询两者恒为 0，退化为原排序。
  let constraintFit = 0;
  let constraintChecked = 0;
  let constraintNear = 0;
  // 预算远超（>2x 上限）长线：字典序层键而非纯分数减法——score 里的 -24
  // 会被覆盖/热度加分反超（"预算600以内"头部曾被 2.5w-4.5w 的北欧长线霸占，
  // 它们语料里的"蓝湖温泉/冰岛沙滩"拿到满覆盖分）。outlier 在 localRecommendations
  // 的排序里整层下沉到所有非 outlier 之下（覆盖键-100），仍保留在列表尾部供比较。
  let budgetOutlier = false;
  // 质量红旗（异地收客/geo 脏数据/标题天数矛盾/字段矛盾）：字典序质量层——
  // 同覆盖同约束档下，无红旗候选排在有红旗候选之前（-30/-24 沉底在字典序
  // 下会被同档高分反超，必须显式分层）。
  let qualityFlag = false;

  if (isLikelyAiNonTour(primitive)) {
    score -= 30;
  }

  // 平台定位是广州出发。标题声明了非广州的上车城市（"天津出发到华东5市"）说明
  // 是外地供应商混入语料的产品，广州用户不可用——重度降权沉底而非硬排除
  // （保留给 AI 复核与边缘用户）。边界规则避免误伤"一人成团天天出发"这类短语。
  const declaredDepartureCity = getDeclaredDepartureCity(tour.title);
  if (declaredDepartureCity && !declaredDepartureCity.includes('广州')) {
    score -= 30;
    qualityFlag = true;
    signals.push(`异地出发：${declaredDepartureCity}`);
  }

  // 目的地字段与标题声明互相矛盾（字段=广东、标题明写语料中真实存在的异地
  // 目的地，如「斯里兰卡」配「广东」）是爬虫富集错误：对泛需求用户是货不对板，
  // 重度降权；词表来自候选语料自身，用户点名该目的地时不受影响。
  if (query.corpusDestinationVocabulary?.length && tour.destination && tour.destination !== '其他' && destinationHintsMatchCorpus(['广东'], tour.destination)) {
    const contradictory = findContradictoryTitleDestination(tour, query.corpusDestinationVocabulary);
    if (contradictory) {
      score -= 24;
      qualityFlag = true;
      signals.push(`目的地数据存疑：字段=${tour.destination}，标题=${contradictory}`);
    }
  }

  if (query.destinationHints.length > 0) {
    // 具体命中（用户点名的地名出现在目的地字段或标题里）权重高于泛命中
    // （只在长文本语料——如餐食/行程文案——蹭到别名族成员）。单 hint 时
    // 也做字面判定：否则"台山货 meals 含阳江"与真海陵岛同分，同分带退化为
    // 池序抽签，点名目的地失去区分度。
    const titleDestinationCorpus = `${tour.destination} ${tour.title}`;
    const normalizedTitleDestination = normalizeText(titleDestinationCorpus);
    const specificHint = query.destinationHints.find((hint) => {
      const normalizedHint = normalizeText(hint);
      if (!normalizedHint) return false;
      const index = normalizedTitleDestination.indexOf(normalizedHint);
      if (index === -1) return false;
      if (isCrossWordDestinationMatch(titleDestinationCorpus, index, normalizedHint.length)) return false;
      return !isBlockedDestinationAliasMatch(hint, hint, titleDestinationCorpus, index);
    });
    const genericHit = destinationHintsMatchCorpus(
      query.destinationHints,
      `${tour.destination} ${tour.title} ${corpus}`,
    );

    if (specificHint) {
      score += 18;
      signals.push(`目的地匹配：${specificHint}`);
    } else if (genericHit) {
      score += 12;
      signals.push(`目的地匹配：${query.destinationHints[0]}`);
    }
  }

  // 上车点命中只看独立上车语料：标题/目的地里的同名地名（增城温泉）不能冒充上车点
  if (query.boardingHints.length > 0) {
    const boardingCorpus = getBoardingCorpus(tour);
    const matchedBoardingHint = query.boardingHints.find((hint) =>
      boardingCorpus.includes(normalizeText(hint)),
    );
    if (matchedBoardingHint) {
      score += 26;
      signals.push(`上车点匹配：${matchedBoardingHint}`);
    } else {
      // 点名上车地时，没有命中上车点的候选明显降权，但保留给 AI 复核
      score -= 18;
    }
  }

  for (const hint of query.themeHints) {
    if (corpus.includes(normalizeText(hint))) {
      score += 10;
      signals.push(`偏好匹配：${hint}`);
    }
  }

  // 交通形态偏好（偏好层）：高铁/邮轮等形态命中的候选小幅上浮——压不过
  // 覆盖与约束方向键；「高铁出行」此前对排序零贡献。
  for (const hint of query.transportHints) {
    if (corpus.includes(hint)) {
      score += 6;
      signals.push(`交通形态匹配：${hint}`);
    }
  }

  if (query.coverageTerms.length > 0) {
    const matchedTerms = query.coverageTerms.filter((term) => getPrimitiveCoverageScore(primitive, [term]) > 0);
    if (matchedTerms.length > 0) {
      // 用户原话带字面词（如"漂流"）时：字面命中（且线路语料真含该词——概念
      // 桥接会让海滩产品蹭到字面分）全权，纯概念族命中降权——否则泛玩水产品
      // 淹没真漂流产品。没有字面词的查询（"暖和能下海"可能无别名命中）保持
      // 原权重，概念族本来就是唯一的理解通道。
      const literalTerms = query.literalCoverageTerms;
      if (literalTerms.length > 0) {
        const matchedLiteral = matchedTerms.filter((term) =>
          literalTerms.includes(term) && corpus.includes(normalizeText(term)));
        const matchedConceptOnly = matchedTerms.filter((term) => !matchedLiteral.includes(term));
        const literalRatio = matchedLiteral.length / literalTerms.length;
        score += matchedLiteral.length * 28 + matchedConceptOnly.length * 12 + Math.round(literalRatio * 44);
        signals.push(
          literalRatio === 1 && matchedConceptOnly.length === 0
            ? `完整覆盖：${matchedLiteral.slice(0, 3).join('、')}`
            : `部分命中：${[...matchedLiteral, ...matchedConceptOnly].slice(0, 2).join('、')}`,
        );
      } else {
        const coverageRatio = matchedTerms.length / query.coverageTerms.length;
        score += matchedTerms.length * 28 + Math.round(coverageRatio * 44);
        signals.push(
          matchedTerms.length === query.coverageTerms.length
            ? `完整覆盖：${matchedTerms.slice(0, 3).join('、')}`
            : `部分命中：${matchedTerms.slice(0, 2).join('、')}`,
        );
      }
    }
  }

  // 短途异地收客/geo 脏数据检测：geo.destination 坐标距广州 >1000km 且行程
  // ≤4 天，物理上不可行（普陀山/台州类外地收客团，或"字段=广东、坐标=巴厘岛"
  // 的爬虫挂错）——重度降权。判定是纯数据矛盾：字段归广东（或无字段命中）而
  // 坐标在千里外，与用户点不点名无关——标题含"阳江"救不了坐标在巴厘岛的货。
  const destinationGeo = (tour.geo as { destination?: { latitude?: number; longitude?: number } } | undefined)?.destination;
  if (destinationGeo?.latitude && destinationGeo?.longitude && (tour.duration ?? 0) > 0 && (tour.duration ?? 0) <= 4) {
    const distanceKm = distanceFromGuangzhouKm(destinationGeo.latitude, destinationGeo.longitude);
    if (distanceKm > 1000) {
      score -= 24;
      qualityFlag = true;
      signals.push(`短途目的地距广州${Math.round(distanceKm)}km，疑似异地收客`);
    }
  }
  // 无数字的低价偏好（"便宜的"）在偏好层定量生效：低价档加分、远高价档
  // 减分——它压不过需求覆盖层（字典序顶层键），只在覆盖相同的候选间分高下。
  if (query.budgetPriority === 'low') {
    // 低价偏好连续计分：价格越低加分越高（封顶 ±8），段内单调——两档悬崖
    // 加死区曾让"便宜点"对 300-600 主流价位带头部零生效（与不说的排序
    // 逐位全同）。注意这是偏好层：压不过需求覆盖与约束方向键。
    const lowPriceBonus = Math.max(-8, Math.min(8, Math.round((650 - tour.price) / 80)));
    if (lowPriceBonus > 0) {
      score += lowPriceBonus;
      signals.push(`低价档贴合省钱偏好：￥${tour.price.toLocaleString()}`);
    } else if (lowPriceBonus < 0) {
      score += lowPriceBonus;
    }
  }

  if (query.budget) {
    const budgetMax = Number.isFinite(query.budget.max) ? query.budget.max : null;
    const budgetMin = Number.isFinite(query.budget.min) ? query.budget.min : null;
    if (budgetMax !== null) constraintChecked += 1;

    if (budgetMin !== null && budgetMax !== null && tour.price >= budgetMin && tour.price <= budgetMax) {
      score += 32;
      constraintFit += 1;
      signals.push(`预算接近：￥${tour.price.toLocaleString()}`);
    } else if (budgetMax !== null && tour.price <= budgetMax * 1.25) {
      // 约束方向键只认精确窗：±25% 容差是打分层的软优惠，不能让 ¥688 在
      // "压到600"下与 ¥599 同拿约束满足分。超窗贴边单独记方向（G3），
      // 供 fit=0 档内排序：贴窗的真货排在远窗长线前面。
      score += 1;
      constraintNear = 1;
      signals.push('价格略高但仍可比较');
    } else if (budgetMax !== null && tour.price <= budgetMax * 2) {
      score -= 12;
    } else if (budgetMax !== null) {
      // 普通预算是偏好，不是召回硬门槛；保留远价候选给 AI 或本地补位比较，
      // 但让它明显落后于预算内和轻微超预算候选。
      score -= 24;
      budgetOutlier = true;
    } else if (budgetMin !== null) {
      if (tour.price >= budgetMin) {
        score += 6;
        signals.push(`预算达到：￥${tour.price.toLocaleString()}`);
      } else {
        score -= 14;
      }
    }
  }

  if (query.duration) {
    if (tour.duration >= query.duration.min && tour.duration <= query.duration.max) {
      score += 10;
      constraintFit += 1;
      signals.push(`天数合适：${tour.duration}天`);
    } else {
      score -= 10;
    }
    constraintChecked += 1;
  }

  if (query.departureWeekdays.length > 0) {
    const hasDepartureWeekday = matchedScheduleWindows.length > 0
      || primitive.schedule.departureWeekdays.some((weekday) => query.departureWeekdays.includes(weekday));
    if (hasDepartureWeekday) {
      score += 15;
      const preferredDeparture = matchedScheduleWindows[0]?.departureWeekday;
      signals.push(`出发节奏匹配：${preferredDeparture !== undefined ? WEEKDAY_LABELS[preferredDeparture] : primitive.schedule.departureWeekdayLabels[0] || '指定出发日'}`);
    } else if (primitive.schedule.departureWeekdays.length > 0) {
      score -= 6;
    }
  }

  if (query.returnWeekdays.length > 0) {
    const candidateReturnWeekdays = matchedScheduleWindows.length > 0
      ? matchedScheduleWindows
          .map((window) => window.returnWeekday)
          .filter((weekday): weekday is number => weekday !== null)
      : primitive.schedule.returnWeekdays.length > 0
        ? primitive.schedule.returnWeekdays
        : getCandidateReturnWeekdays(tour);
    if (candidateReturnWeekdays.length > 0) {
      const hasReturnWeekday = candidateReturnWeekdays.some((weekday) => query.returnWeekdays.includes(weekday));
      if (hasReturnWeekday) {
        score += 14;
        signals.push(`返程节奏匹配：${query.returnWeekdays.map((weekday) => WEEKDAY_LABELS[weekday]).join('/')}`);
      } else {
        score -= 5;
      }
    }
  }

  if (query.departureTimeOfDay && query.departureTimeOfDay !== 'morning') {
    const hasEveningDeparture = primitive.schedule.hasEveningOrNightDeparture;
    // 交通方式差异化：大巴团语料实证多为早晨集合发车，与「晚上出发」错位
    // 要真扣分；动车/高铁周末团行业惯例多为傍晚班次（时刻以票面为准），
    // 证据缺失时不奖不罚，排在大巴之前。
    const declaresTrain = /动车|高铁|火车/.test(`${primitive.transportType || ''}${corpus}`);
    const declaresBus = /大巴/.test(`${primitive.transportType || ''}${corpus}`);
    if (query.departureTimeOfDay === 'evening' || query.departureTimeOfDay === 'night') {
      if (hasEveningDeparture) {
        score += 14;
        signals.push('支持晚间出发');
      } else if (declaresBus && !declaresTrain) {
        score -= 10;
        signals.push('大巴团多为早晨集合，与晚间出发需求错位');
      } else if (declaresTrain) {
        // 无时刻证据不奖不罚，但也不吃晚间扣分
      } else if (primitive.schedule.departureWeekdays.length > 0) {
        score -= 4;
      }
    }
  }

  if (query.departureWeekdays.includes(5) && query.returnWeekdays.includes(0)) {
    const hasFridayNightSundayReturn = matchedScheduleWindows.some((window) =>
      window.departureWeekday === 5 && window.returnWeekday === 0,
    ) && primitive.schedule.hasEveningOrNightDeparture;
    if (hasFridayNightSundayReturn) {
      score += 18;
      signals.push('周五晚出发、周日回');
    } else if (hasStrictScheduleNeed) {
      score -= 12;
    }
  }

  // 节奏结构化约束进字典序方向键：点名了出发/返程节奏或时段时，有班期
  // 证据的候选排在无证据候选之前——"周五晚上出发周日回"不再全凭语料序。
  const wantsScheduleConstraint = query.departureWeekdays.length > 0 ||
    query.returnWeekdays.length > 0 ||
    Boolean(query.departureTimeOfDay && query.departureTimeOfDay !== 'morning');
  if (wantsScheduleConstraint) {
    constraintChecked += 1;
    const weekdayOk = query.departureWeekdays.length === 0 ||
      matchedScheduleWindows.length > 0 ||
      primitive.schedule.departureWeekdays.some((weekday) => query.departureWeekdays.includes(weekday));
    const timeOk = !query.departureTimeOfDay || query.departureTimeOfDay === 'morning' ||
      primitive.schedule.hasEveningOrNightDeparture;
    if (weekdayOk && timeOk) constraintFit += 1;
  }

  if (query.prefersEasyPace) {
    // 'unknown'（降采样切片没有体力字段）既不加分也不减分：把"不知道"当成
    // "轻松"会让缺字段的线路在"想要轻松"的查询里被系统性抬高。
    if (tour.leisureLevel === 'easy') {
      score += 10;
      signals.push('行程强度较轻');
    } else if (tour.leisureLevel === 'hard') {
      score -= 8;
    }
  }

  if (query.prefersRecentDeparture) {
    score += Math.min(tour.hotDepartureDates?.length ?? 0, 3) * 3;
    if ((tour.hotDepartureDates?.length ?? 0) > 0) {
      signals.push('近期班期较多');
    }
  }

  // 泛化查询（用户没提目的地）下的本地性先验：目的地可经别名族归入广东的产品
  // 是广州出发平台的基本盘，在文本信号都缺失时不应得 0 分被整条过滤。
  // 结构化复用 destinationHintsMatchCorpus，不新增词表；点名目的地的查询不走
  // 这条先验，避免外地目的地（北京/新疆）被本地分压掉。
  if (query.destinationHints.length === 0 && query.boardingHints.length === 0) {
    if (destinationHintsMatchCorpus(['广东'], `${tour.destination} ${tour.title}`)) {
      score += 8;
      signals.push('广州出发圈');
    }
  }

  if (tour.isHot) score += 4;
  if (tour.rating >= 4.7) score += 3;

  if (hasStrictScheduleNeed && matchedScheduleWindows.length === 0) {
    score -= 18;
  }

  // 标题天数与 duration 字段矛盾（字段=1 天、标题明写 6 天 5 晚）是采集脏
  // 数据：以"1 天团"名义进头部是高风险错位——以标题为基准降权。标题里的
  // 多天选项（2/3 天、3-4 天）任一容纳字段值即不算矛盾。
  const tourTitleDays = getTitleDayValues(tour.title);
  if ((tour.duration ?? 0) > 0 && tourTitleDays.singles.size > 0) {
    const titleRangeCovers = tourTitleDays.ranges.some(
      ([min, max]) => tour.duration >= min && tour.duration <= max,
    );
    if (!tourTitleDays.singles.has(tour.duration) && !titleRangeCovers) {
      // 以"1 天团"名义卖 6 天 5 晚是货不对板，与异地收客同级：重度降权沉底。
      score -= 30;
      qualityFlag = true;
      signals.push(`数据存疑：标题标注${[...tourTitleDays.singles].sort((a, b) => a - b).join('/')}天，字段${tour.duration}天`);
    }
  }

  if (score <= 0) return null;

  return {
    tourId: tour.id,
    score,
    // 需求满足数进字典序顶层键：核心体验覆盖压过 score 里的全部偏好加权
    //（"便宜的沙滩"里 99 元广州塔不得压过 129 元沙滩团）。
    demandCoverage: getDemandSatisfiedCount(query.demandSpec, primitive),
    constraintFit,
    constraintChecked,
    constraintNear,
    budgetOutlier,
    qualityFlag,
    matchedSignals: signals.slice(0, 5),
  };
}

function fallbackRecommendations(tours: AiRecommendationCandidate[]): AiRecommendationItem[] {
  return [...tours]
    .sort((a, b) =>
      (b.hotDepartureDates?.length ?? 0) - (a.hotDepartureDates?.length ?? 0) ||
      (b.departureDates?.length ?? 0) - (a.departureDates?.length ?? 0) ||
      (b.rating || 0) - (a.rating || 0) ||
      a.price - b.price,
    )
    .map((tour, index) => ({
      tourId: tour.id,
      score: Math.max(1, 100 - index),
      matchedSignals: ['候选池补充结果'],
    }));
}

// 标题里"XX出发/XX往返"的出发城市声明：要求城市名前有边界（起始/标点/数字/括号），
// 排除"天天出发/随时出发"这类非地名短语（它们前面是词字，无边界）。
// 目的地坐标与广州基准（23.13N,113.26E）的大圆距离（km）。纯几何计算，
// 用于短途产品（≤4 天）的异地收客检测：目的地超出高铁/动车 3 小时圈
// （>1000km）时，两天往返物理上不可行，多为其他城市收客的供应商货。
function distanceFromGuangzhouKm(latitude: number, longitude: number) {
  const baseLatitude = 23.13;
  const baseLongitude = 113.26;
  const toRad = Math.PI / 180;
  const dLat = (latitude - baseLatitude) * toRad;
  const dLng = (longitude - baseLongitude) * toRad;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(baseLatitude * toRad) * Math.cos(latitude * toRad) * Math.sin(dLng / 2) ** 2;
  return 6371 * 2 * Math.asin(Math.sqrt(a));
}

// 跨词伪匹配护栏：地名命中前后都紧邻汉字、且后接地理接续字（源头/口/畔等）
// 时，命中其实横跨了两个词（「流溪河源头」里 contains「河源」）——不算目的地
// 命中。真地名后接普通汉字（阳江海陵岛、河源万绿湖）不受影响。
const DESTINATION_CONTINUATION_CHARS = new Set(['头', '口', '畔', '边', '尾', '源']);

function isCrossWordDestinationMatch(corpus: string, index: number, hintLength: number) {
  const prevChar = index > 0 ? corpus[index - 1] : '';
  const nextChar = index + hintLength < corpus.length ? corpus[index + hintLength] : '';
  const isCjk = (ch: string) => /[\u4e00-\u9fa5]/.test(ch);
  return isCjk(prevChar) && isCjk(nextChar) && DESTINATION_CONTINUATION_CHARS.has(nextChar);
}

// 两者都只由标题文本决定，却在每轮词面检索里按全池重跑（含多次正则与归一）。
const declaredDepartureCityCache = new Map<string, string | null>();
const titleDayValuesCache = new Map<string, { singles: Set<number>; ranges: Array<[number, number]> }>();

function getDeclaredDepartureCity(title: string) {
  const cached = declaredDepartureCityCache.get(title);
  if (cached !== undefined) return cached;
  const resolved = computeDeclaredDepartureCity(title);
  declaredDepartureCityCache.set(title, resolved);
  return resolved;
}

function computeDeclaredDepartureCity(title: string) {
  // HTML 实体会污染边界字符（"河南&gt;郑州出发"里的 &gt; 不是 >），
  // 先归一再找出发城市声明，否则异地收客团绕过检测。
  const normalizedTitle = normalizeText(title).replace(/&(?:amp|lt|gt|quot|nbsp|#\d+);/gi, '·');
  // 「昆明起止」「郑州到三亚」是出发城市声明的变体词形（到 形排除 N天/N晚
  // 后缀与交通工具前缀——大巴到/动车到 是交通段不是出发地）。
  const match = /(?:^|[\s\【】·／/|,&>\)\(（）：:0-9])([\u4e00-\u9fa5]{2,4})(?:出发|往返)/.exec(normalizedTitle)
    ?? /(?:^|[\s\【】·／/|,&>\)\(（）：:0-9])([\u4e00-\u9fa5]{2,4})起止/.exec(normalizedTitle)
    ?? /(?:^|[\s\【】·／/|,&>\)\(（）：:0-9])([\u4e00-\u9fa5]{2,4})到(?![一二三四五六七八九十\d]{0,2}(?:天|日|晚))/.exec(normalizedTitle);
  if (!match) return null;
  const city = match[1];
  if (/^(?:高铁|动车|火车|大巴|巴士|飞机|步行|开车|班车|直通|接驳)/.test(city)) return null;
  if (/[天时][出发回]$|^当日|^次日/.test(`${city}出发`) || /往返$/.test(city)) return null;
  return city;
}

// 标题自述天数集合：6天5晚→{6}；2/3天→{2,3}；3-4天→range{3,4}；两天→{2}。
// 供 duration 字段矛盾检测用（数据质量门，不是需求解析）。
function getTitleDayValues(title: string) {
  const cached = titleDayValuesCache.get(title);
  if (cached) return cached;
  // 先剥日期形态（10月2日/10月）：「10月2日」的 2 会被当天数收进集合，
  // 恰好撞上字段值就免检——桂林5天团靠标题里的日期逃过矛盾检测。
  const normalized = normalizeChineseNumeralDuration(normalizeText(title))
    .replace(/\d{1,2}月\d{1,2}日/g, ' ')
    .replace(/\d{1,2}月/g, ' ');
  const singles = new Set<number>();
  const ranges: Array<[number, number]> = [];
  for (const match of normalized.matchAll(/(\d{1,2})\s*(?:天|日)/g)) {
    singles.add(Number(match[1]));
  }
  for (const match of normalized.matchAll(/(\d{1,2})\s*(?:-|到|至|~|～|\/|或)\s*(\d{1,2})\s*(?:天|日)/g)) {
    const min = Number(match[1]);
    const max = Number(match[2]);
    ranges.push([Math.min(min, max), Math.max(min, max)]);
  }
  const values = { singles, ranges };
  titleDayValuesCache.set(title, values);
  return values;
}

// 字段/标题目的地矛盾检测：标题归一与"该值是否属广东"都不随查询变化，
// 只有词表遍历依赖 query.corpusDestinationVocabulary——前两者改按标题/值缓存，
// 避免每轮检索对全池重跑 normalizeText 与别名族匹配。
const normalizedTitleCache = new Map<string, string>();
const excludesGuangdongCache = new Map<string, boolean>();

function normalizedTitleOf(tour: AiRecommendationCandidate) {
  const cached = normalizedTitleCache.get(tour.title);
  if (cached !== undefined) return cached;
  const normalized = normalizeText(tour.title);
  normalizedTitleCache.set(tour.title, normalized);
  return normalized;
}

function excludesGuangdong(value: string) {
  const cached = excludesGuangdongCache.get(value);
  if (cached !== undefined) return cached;
  const result = !destinationHintsMatchCorpus(['广东'], value);
  excludesGuangdongCache.set(value, result);
  return result;
}

function findContradictoryTitleDestination(
  tour: AiRecommendationCandidate,
  vocabulary: string[],
) {
  const normalizedTitle = normalizedTitleOf(tour);
  const normalizedDestination = normalizeText(tour.destination);
  return vocabulary.find((value) =>
    value !== normalizedDestination &&
    excludesGuangdong(value) &&
    normalizedTitle.includes(value));
}

function localRecommendations(tours: AiRecommendationCandidate[], text: string) {
  const query = buildLocalRecommendationQuery(text);
  query.destinationHints = enrichDestinationHintsWithCorpus(text, query.destinationHints, tours);
  query.corpusDestinationVocabulary = [...getCorpusDestinationVocabulary(tours)];
  const items = tours
    .map((tour) => scoreTour(tour, query))
    .filter((item): item is AiRecommendationItem => Boolean(item))
    // 字典序：需求满足数（核心体验覆盖）→ 结构化约束满足（天数/预算方向）
    // → 加权和。偏好信号只在覆盖与约束相同的候选之间分高下；泛需求
    // （demandSpec 空、无约束）各键全为 0，退化为原排序。
    .sort((a, b) => {
      // 显式预算查询里，>2x 预算上限的长线先按"预算可用性"整层下沉（覆盖键
      // 减 100：比任何非 outlier 的覆盖档都低），再比覆盖/约束/偏好——用户说
      // "预算600以内"时，头部是 439 的巽寮湾而不是 3.8 万的冰岛团，哪怕后者
      // 语料里恰好有"蓝湖温泉+冰岛沙滩"。outlier 之间保持原相对序；全部候选
      // 都超预算的极端查询里大家同层，退化为原排序，不会出现空列表。
      const coverageTier = (item: AiRecommendationItem) =>
        (item.demandCoverage ?? 0) - (item.budgetOutlier ? 100 : 0);
      return (
        coverageTier(b) - coverageTier(a) ||
        (b.constraintFit ?? 0) - (a.constraintFit ?? 0) ||
        (a.qualityFlag ? 1 : 0) - (b.qualityFlag ? 1 : 0) ||
        (b.constraintNear ?? 0) - (a.constraintNear ?? 0) ||
        b.score - a.score
      );
    })
    .map((item, index) => ({
      ...item,
      reason: index < MAX_AI_COMMENTARY_ITEMS ? item.reason : undefined,
    }));

  const diversified = interleaveSameScoreVenues(items, tours);
  return diversified.length > 0 ? diversified : fallbackRecommendations(tours);
}

// 需求档内的场地公平轮转：同一需求满足档内按场地分桶轮转发射（桶内保持
// 既有排序）。场地键复用既有结构化地名表（沙扒湾/双月湾/巽寮湾/海陵岛…），
// 无地名的标题退化为去括号前缀。
// 为什么不能只做"精确同分带内轮转"：低价偏好是连续计分（价格越低加分越高），
// 同一场地的姊妹 SKU（沙扒湾家族 18 条：君临/海悦×山景/海景×2天/3天）会拿到
// 各不相同的分（103/102/102…），同分带碎成 1 条/带、轮转失效——「便宜的沙滩
// 旅游」头部被最便宜集群整族霸屏，巽寮湾/海陵岛/双月湾全部挤出重点位。轮转
// 升级到需求档级：桶间交错、桶内保序，分数近似序保留、场地公平恢复。
function interleaveSameScoreVenues(
  items: AiRecommendationItem[],
  tours: AiRecommendationCandidate[],
  venuePrefixLength = 2,
): AiRecommendationItem[] {
  if (items.length < 3) return items;
  const titleById = new Map(tours.map((tour) => [tour.id, normalizeText(tour.title)]));
  const venuePlaceTokens = CONCEPT_GROUPS.flatMap((group) => group.places ?? []);
  const venueKeyOf = (tourId: string) => {
    const title = titleById.get(tourId) || '';
    for (const place of venuePlaceTokens) {
      if (title.includes(place)) return place;
    }
    return title.replace(/^【[^】]*】/, '').slice(0, venuePrefixLength) || tourId;
  };
  const output: AiRecommendationItem[] = [];
  let bandStart = 0;
  while (bandStart < items.length) {
    // 需求档带 = 需求满足数 + 约束方向 + 质量红旗完全相同：轮转不得跨越这些
    // 正确性/方向分层（fit=1 不得排到 fit=0 后面、红旗不得洗白）。
    const bandKey = (item: AiRecommendationItem) =>
      `${item.demandCoverage ?? 0}|${item.constraintFit ?? 0}|${item.budgetOutlier ? 1 : 0}|${item.constraintNear ?? 0}|${item.qualityFlag ? 1 : 0}`;
    let bandEnd = bandStart + 1;
    while (bandEnd < items.length && bandKey(items[bandEnd]) === bandKey(items[bandStart])) bandEnd += 1;

    const band = items.slice(bandStart, bandEnd);
    if (band.length <= 2) {
      output.push(...band);
    } else {
      const buckets = new Map<string, AiRecommendationItem[]>();
      for (const item of band) {
        const venueKey = venueKeyOf(item.tourId);
        const bucket = buckets.get(venueKey);
        if (bucket) bucket.push(item);
        else buckets.set(venueKey, [item]);
      }
      let remaining = true;
      while (remaining) {
        remaining = false;
        for (const bucket of buckets.values()) {
          const next = bucket.shift();
          if (next) {
            output.push(next);
            remaining = true;
          }
        }
      }
    }
    bandStart = bandEnd;
  }
  return output;
}

function buildLocalRecommendationText(
  userText: string,
  preferenceMemory: AiPreferenceMemory | null | undefined,
) {
  const memoryTerms = [
    ...(preferenceMemory?.destinationHints || []),
    ...(preferenceMemory?.travelStyle || []),
    ...(preferenceMemory?.mustHave || []),
    ...(preferenceMemory?.semanticFocus || []),
    ...(preferenceMemory?.avoid || []).map((term) => `避开${term}`),
    ...(preferenceMemory?.weatherSensitivity || []),
    preferenceMemory?.budgetMax ? `${preferenceMemory.budgetMax}元以内` : '',
    preferenceMemory?.tripDays ? `${preferenceMemory.tripDays}天` : '',
    preferenceMemory?.tripDaysMin || preferenceMemory?.tripDaysMax
      ? `${preferenceMemory.tripDaysMin ?? 0}-${preferenceMemory.tripDaysMax ?? ''}天`
      : '',
  ];

  return uniqueStrings([userText, ...memoryTerms]).join(' ');
}

function buildEffectiveUserText(
  userText: string,
  preferenceMemory: AiPreferenceMemory | null | undefined,
) {
  return buildLocalRecommendationText(userText, preferenceMemory);
}

// 会话中除本轮外还有更早的用户提问，即为追问轮（面板在追问时保留历史消息）。
function isFollowUpConversation(messages: AiRecommendationMessage[]) {
  return messages.filter((message) => message.role === 'user').length > 1;
}

function shouldInheritPreferenceMemoryForTurn(
  text: string,
  intent: AiTravelIntent | null,
  memory: AiPreferenceMemory | null | undefined,
  isFollowUpTurn: boolean,
) {
  void intent;
  if (!memory) return false;
  // 追问轮默认继承上一轮偏好：多轮短句（如“预算压到600”）几乎总是在上一轮
  // 需求上追加条件，不继承就会把追问当成全新搜索重排；是否“纠偏/替换/扩展/
  // 换目的地”仍交给 AI 的 refinementMode 判断，本轮新给出的条件会覆盖记忆。
  if (isFollowUpTurn) return true;
  const normalizedText = text.replace(/\s+/g, '');
  const isRelativeTurn = /(上一轮|刚才|继续|沿用|保留|类似|这个|这些|上面|前面)/.test(
    normalizedText,
  );
  return isRelativeTurn;
}

function getCandidateReturnWeekdays(tour: AiRecommendationCandidate) {
  const primitive = buildTourPrimitive(tour);
  if (primitive.schedule.returnWeekdays.length > 0) return primitive.schedule.returnWeekdays;
  if (!tour.departureDate || !tour.duration) return [];
  const parsed = parseDateString(tour.departureDate);
  if (!parsed) return [];
  const returnDate = new Date(parsed);
  returnDate.setDate(returnDate.getDate() + tour.duration - 1);
  return [returnDate.getDay()];
}

function getCandidateScheduleWindows(tour: AiRecommendationCandidate): CandidateScheduleWindow[] {
  // 未来班期随日期变化，外层窗口缓存必须与日期列表一起跨日失效。
  const today = getTodayInputValue();
  const cached = candidateScheduleWindowsCache.get(tour);
  if (cached?.today === today) return cached.windows;
  const dates = getCandidateDepartureDates(tour);
  if (dates.length === 0) {
    candidateScheduleWindowsCache.set(tour, { today, windows: [] });
    return [];
  }
  const duration = Number.isFinite(tour.duration) && tour.duration > 0 ? tour.duration : 0;

  const windows = dates
    .map((date) => {
      const departure = parseDateString(date);
      if (!departure) return null;
      const departureWeekday = departure.getDay();
      const returnDate = new Date(departure);
      returnDate.setDate(returnDate.getDate() + duration - 1);
      return {
        departureDate: date,
        departureWeekday,
        returnWeekday: Number.isFinite(duration) && duration > 0 ? returnDate.getDay() : null,
      } satisfies CandidateScheduleWindow;
    })
    .filter((window): window is CandidateScheduleWindow => Boolean(window));
  candidateScheduleWindowsCache.set(tour, { today, windows });
  return windows;
}

function findMatchingScheduleWindows(
  tour: AiRecommendationCandidate,
  query: Pick<LocalRecommendationQuery, 'departureWeekdays' | 'returnWeekdays' | 'duration'>,
) {
  const windows = getCandidateScheduleWindows(tour);
  if (windows.length === 0) return [];

  return windows.filter((window) => {
    if (query.departureWeekdays.length > 0 && !query.departureWeekdays.includes(window.departureWeekday)) {
      return false;
    }
    if (query.returnWeekdays.length > 0) {
      if (window.returnWeekday === null || !query.returnWeekdays.includes(window.returnWeekday)) {
        return false;
      }
    }
    if (query.duration) {
      const minDays = query.duration.min ?? 0;
      const maxDays = query.duration.max ?? Number.POSITIVE_INFINITY;
      if (tour.duration < minDays || tour.duration > maxDays) {
        return false;
      }
    }
    return true;
  });
}

// 从自由文本中抽取可结构化的旅行意图，供筛选和 Prompt 复用。
function buildHardIntentFromText(text: string): AiTravelIntent | null {
  const normalizedText = normalizeText(text);
  const budget = parseBudget(normalizedText);
  const hasTextBudget = Boolean(budget);
  const duration = parseDuration(normalizedText);
  const promptDateWindow = resolvePromptDateWindow(normalizedText);
  const departureWeekdays = collectDepartureWeekdays(normalizedText);
  const returnWeekdays = collectReturnWeekdays(normalizedText);
  const departureTimeOfDay = collectDepartureTimeOfDay(normalizedText);
  const inferredTripWindow = inferWeekendTripWindow(normalizedText, {
    departureWeekdays,
    returnWeekdays,
    tripDaysMin: duration?.min && Number.isFinite(duration.min) ? duration.min : null,
    tripDaysMax: duration?.max && Number.isFinite(duration.max) ? duration.max : null,
  });
  const avoid = uniqueStrings([
    ...collectAvoidHints(normalizedText),
    ...collectLiteralAvoidHints(normalizedText),
  ]);
  const weatherSensitivity = /(天气|气温|温度|下雨|降雨|暴雨|雷暴|台风|预报|季节|避暑|怕热|闷热|风浪)/.test(normalizedText)
    ? ['天气敏感']
    : [];
  const intent: AiTravelIntent = {
    boardingHints: collectBoardingHints(normalizedText),
    destinationHints: widenNearCityHints(
      normalizedText,
      uniqueStrings([
        ...collectDestinationHints(stripBoardingPhrases(normalizedText)),
      ]),
    ),
    avoid,
    weatherSensitivity,
    budgetMin: hasTextBudget && budget?.min && Number.isFinite(budget.min) ? budget.min : null,
    budgetMax: hasTextBudget && budget?.max && Number.isFinite(budget.max) ? budget.max : null,
    budgetHardLimit: hasTextBudget && hasStrictBudgetLanguage(normalizedText),
    // 预算优先级文本解析：premium/low 人群（不考虑钱/穷游）此前从未被解析，
    // bp 字段等于死代码。
    budgetPriority: parseBudgetPriorityFromText(normalizedText),
    tripDaysMin: inferredTripWindow.tripDaysMin,
    tripDaysMax: inferredTripWindow.tripDaysMax,
    departureWithinDays: promptDateWindow
      ? Math.max(
          1,
          Math.round(
            ((parseDateString(promptDateWindow.end)?.getTime() ?? 0) -
              (parseDateString(promptDateWindow.start)?.getTime() ?? 0)) / 86400000,
          ),
        )
      : null,
    departureWeekdays,
    returnWeekdays,
    departureTimeOfDay,
    refinementMode: 'new_search',
  };

  // 经验：本地只提取可审计约束。扶贫/公益/研学/贫穷地方等软语义不要在这里做词表规则，
  // 页面筛选器也不注入硬意图；它只作为 UI 上下文和展示筛选，避免规则器和智能互相打架。
  const normalizedIntent = normalizeBudgetPriorityByUserText(normalizeIntent(intent), text);
  return getHardIntentSignalCount(normalizedIntent) > 0 || normalizedIntent?.budgetPriority ? normalizedIntent : null;
}

function getHardIntentSignalCount(intent: AiTravelIntent | null) {
  if (!intent) return 0;

  return [
    intent.tripDays,
    intent.tripDaysMin,
    intent.tripDaysMax,
    intent.departureWithinDays,
    intent.departureTimeOfDay,
    intent.budgetMin,
    intent.budgetMax,
    ...(intent.departureWeekdays || []),
    ...(intent.returnWeekdays || []),
    ...(intent.destinationHints || []),
    ...(intent.boardingHints || []),
    ...(intent.avoid || []),
    ...(intent.weatherSensitivity || []),
  ].filter((value) => value !== null && value !== undefined && value !== '').length;
}

export interface SearchRouteMeta {
  action: 'plain' | 'ai';
  reason: 'empty' | 'plain' | 'destination_only' | 'hard_constraints';
  hardConstraintCount: number;
  destinationHintCount: number;
}

export function getSearchRouteMeta(text: string): SearchRouteMeta {
  const normalizedText = normalizeText(text);
  if (!normalizedText) {
    return { action: 'plain', reason: 'empty', hardConstraintCount: 0, destinationHintCount: 0 };
  }

  const intent = buildHardIntentFromText(normalizedText);
  if (!intent) {
    return { action: 'plain', reason: 'plain', hardConstraintCount: 0, destinationHintCount: 0 };
  }

  const hardConstraintCount = getHardIntentSignalCount(intent);
  const destinationHintCount = intent.destinationHints?.length ?? 0;
  const hasOnlyDestinationSignals = Boolean(
    destinationHintCount > 0 &&
    !intent.tripDays &&
    !intent.tripDaysMin &&
    !intent.tripDaysMax &&
    !intent.departureWithinDays &&
    !intent.departureTimeOfDay &&
    !intent.budgetMin &&
    !intent.budgetMax &&
    !(intent.departureWeekdays || []).length &&
    !(intent.returnWeekdays || []).length &&
    !(intent.avoid || []).length &&
    !(intent.weatherSensitivity || []).length,
  );
  if (hasOnlyDestinationSignals) {
    return {
      action: 'plain',
      reason: 'destination_only',
      hardConstraintCount,
      destinationHintCount,
    };
  }

  if (hardConstraintCount === 0) {
    return {
      action: 'plain',
      reason: 'plain',
      hardConstraintCount,
      destinationHintCount,
    };
  }

  return {
    action: 'ai',
    reason: 'hard_constraints',
    hardConstraintCount,
    destinationHintCount,
  };
}

export function shouldAutoOpenAiSearch(text: string) {
  return getSearchRouteMeta(text).action === 'ai';
}

function mergeAiRankingIntent(
  hardIntent: AiTravelIntent | null,
  aiIntent: AiTravelIntent | null,
): AiTravelIntent | null {
  if (!hardIntent && !aiIntent) return null;
  if (!hardIntent) {
    if (!aiIntent) return null;
    return {
      ...aiIntent,
      // 出发城市不是目的地。没有用户明确目的地时，AI 的省份猜测只能用于排序，不能制造硬冲突。
      destinationHints: [],
    };
  }
  if (!aiIntent) return hardIntent;
  const aiDestinationJudgement =
    aiIntent.destinationHints?.length &&
    hardIntent.destinationHints?.length &&
    ['refine_previous', 'broaden', 'replace_destination'].includes(String(aiIntent.refinementMode));

  return {
    ...aiIntent,
    boardingHints: uniqueStrings([
      ...(hardIntent.boardingHints || []),
      ...(aiIntent.boardingHints || []),
    ]),
    destinationHints: aiDestinationJudgement
      ? aiIntent.destinationHints || []
      : hardIntent.destinationHints?.length
      ? hardIntent.destinationHints
      : [],
    semanticFocus: uniqueStrings([
      ...(hardIntent.semanticFocus || []),
      ...(aiIntent.semanticFocus || []),
    ]),
    travelStyle: uniqueStrings([
      ...(hardIntent.travelStyle || []),
      ...(aiIntent.travelStyle || []),
    ]),
    mustHave: uniqueStrings([
      ...(hardIntent.mustHave || []),
      ...(aiIntent.mustHave || []),
    ]),
    avoid: uniqueStrings([...(hardIntent.avoid || []), ...(aiIntent.avoid || [])]),
    weatherSensitivity: uniqueStrings([
      ...(hardIntent.weatherSensitivity || []),
      ...(aiIntent.weatherSensitivity || []),
    ]),
    budgetMin: hardIntent.budgetMin ?? aiIntent.budgetMin ?? null,
    budgetMax: hardIntent.budgetMax ?? aiIntent.budgetMax ?? null,
    budgetHardLimit: hardIntent.budgetHardLimit ?? aiIntent.budgetHardLimit ?? false,
    tripDays: hardIntent.tripDays ?? aiIntent.tripDays ?? null,
    tripDaysMin: hardIntent.tripDaysMin ?? aiIntent.tripDaysMin ?? null,
    tripDaysMax: hardIntent.tripDaysMax ?? aiIntent.tripDaysMax ?? null,
    departureWithinDays: hardIntent.departureWithinDays ?? aiIntent.departureWithinDays ?? null,
    departureWeekdays: hardIntent.departureWeekdays?.length
      ? hardIntent.departureWeekdays
      : aiIntent.departureWeekdays || [],
    returnWeekdays: hardIntent.returnWeekdays?.length
      ? hardIntent.returnWeekdays
      : aiIntent.returnWeekdays || [],
    departureTimeOfDay: hardIntent.departureTimeOfDay ?? aiIntent.departureTimeOfDay ?? null,
    refinementMode: aiIntent.refinementMode ?? hardIntent.refinementMode ?? null,
  };
}

function buildDateWindowFromIntent(intent: AiTravelIntent | null) {
  if (!intent?.departureWithinDays || intent.departureWithinDays <= 0) return null;
  const today = getTodayInputValue();
  return {
    start: today,
    end: addDaysInputValue(today, Math.min(intent.departureWithinDays, 30)),
  };
}

function getPrimitiveIntentCorpus(primitive: RecommendationPrimitive) {
  return [
    primitive.title,
    primitive.destination,
    primitive.theme,
    primitive.transportType,
    primitive.accommodationLevel,
    primitive.meals,
    primitive.season,
    ...primitive.tags,
    ...primitive.highlights,
    ...primitive.suitableFor,
    ...primitive.semanticAtoms,
    ...primitive.experienceCategories,
    ...primitive.seasonalComfortAtoms,
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
}

function getIntentSemanticTerms(intent: AiTravelIntent | null) {
  if (!intent) return [];

  return uniqueStrings([
    ...(intent.travelStyle || []),
    ...(intent.mustHave || []),
    ...(intent.semanticFocus || []),
    ...(intent.destinationHints || []),
  ]).filter((term) => term.length >= 2 && term.length <= 16);
}

function getPrimitiveMatchedIntentTerms(
  primitive: RecommendationPrimitive,
  terms: string[] | undefined,
) {
  if (!terms?.length) return [];
  const corpus = getPrimitiveIntentCorpus(primitive);
  return terms.filter((term) => corpus.includes(term.toLowerCase()));
}

function scoreBudgetFit(
  price: number,
  intent: AiTravelIntent,
): { score: number; signal?: string } {
  const hardBudget = intent.budgetHardLimit === true;
  if (intent.budgetMin && intent.budgetMax && intent.budgetMin <= intent.budgetMax) {
    if (price < intent.budgetMin) return { score: -14 };
    if (price > intent.budgetMax) {
      return hardBudget
        ? { score: -18 }
        : { score: -5, signal: '价格略超预算，需权衡' };
    }

    return {
      score: 10,
      signal: `预算区间内：￥${price.toLocaleString()}`,
    };
  }

  if (intent.budgetMax) {
    if (price > intent.budgetMax) {
      return hardBudget
        ? { score: -18 }
        : { score: -5, signal: '价格略超预算，需权衡' };
    }

    return {
      score: 8,
      signal: `预算内：￥${price.toLocaleString()}`,
    };
  }

  if (intent.budgetMin) {
    return price >= intent.budgetMin
      ? { score: 6, signal: `预算达到：￥${price.toLocaleString()}` }
      : { score: -14 };
  }

  return { score: 0 };
}

function buildIntentLocalRecommendations(
  tours: AiRecommendationCandidate[],
  intent: AiTravelIntent | null,
): AiRecommendationItem[] {
  // 经验：本地意图排序只做候选补位和可审计信号。
  // 像公益/研学/住好一点/更像上一轮需求/海边但怕风浪这类软语义，交给模型结合
  // semanticFocus、上下文和候选原语去理解；不要继续在这里长出新的软语义规则器。
  if (!intent) return [];
  if (!intent) return [];
  const hasStructuredSignals = getHardIntentSignalCount(intent) > 0;
  const hasSemanticTerms = getIntentSemanticTerms(intent).length > 0;
  if (!hasStructuredSignals && !hasSemanticTerms) return [];
  const allTerms = getIntentSemanticTerms(intent);
  const poolMatchedTerms = new Set(
    tours.flatMap((tour) => getPrimitiveMatchedIntentTerms(buildTourPrimitive(tour), allTerms)),
  );

  const dateWindow = buildDateWindowFromIntent(intent);
  const scoredItems = tours
    .map((tour) => {
      const primitive = buildTourPrimitive(tour);
      const matchedScheduleWindows = findMatchingScheduleWindows(tour, {
        departureWeekdays: intent.departureWeekdays || [],
        returnWeekdays: intent.returnWeekdays || [],
        duration: intent.tripDaysMin || intent.tripDaysMax
          ? {
              min: intent.tripDaysMin ?? 0,
              max: intent.tripDaysMax ?? Number.POSITIVE_INFINITY,
            }
          : null,
      });
      if (primitiveMatchesAvoid(primitive, intent.avoid).length > 0) return null;

      const signals: string[] = [];
      let score = 0;

      if (intent.destinationHints?.length) {
        const matchedDestinationHint = getMatchedDestinationHint(intent, primitive);
        if (matchedDestinationHint) {
          score += 32;
          signals.push(`目的地贴合：${matchedDestinationHint}`);
        } else {
          score -= 18;
        }
      }

      const mustHaveMatched = getPrimitiveMatchedIntentTerms(primitive, intent.mustHave);
      const enforceableMustHave = (intent.mustHave || []).filter((term) => poolMatchedTerms.has(term));
      if (mustHaveMatched.length > 0) {
        score += Math.min(28, mustHaveMatched.length * 14);
        signals.push(`核心诉求命中：${mustHaveMatched.slice(0, 2).join('、')}`);
      } else if (enforceableMustHave.length > 0) {
        score -= 20;
      }

      const styleMatched = getPrimitiveMatchedIntentTerms(primitive, intent.travelStyle);
      if (styleMatched.length > 0) {
        score += Math.min(24, styleMatched.length * 8);
        signals.push(`偏好贴近：${styleMatched.slice(0, 2).join('、')}`);
      }

      if (intent.tripDays && primitive.tripDays === intent.tripDays) {
        score += 12;
        signals.push(`天数匹配：${primitive.tripDays}天`);
      } else if (
        intent.tripDaysMin &&
        intent.tripDaysMax &&
        primitive.tripDays >= intent.tripDaysMin &&
        primitive.tripDays <= intent.tripDaysMax
      ) {
        score += 10;
        signals.push(`天数匹配：${primitive.tripDays}天`);
      }

      if (intent.budgetMax || intent.budgetMin) {
        const budgetFit = scoreBudgetFit(primitive.price, intent);
        score += budgetFit.score;
        if (budgetFit.signal && budgetFit.score > 0) {
          signals.push(budgetFit.signal);
        }
      }

      if (dateWindow) {
        const hitWindow = matchesDateWindow(tour, dateWindow);
        if (hitWindow) {
          score += 14;
          signals.push(`${intent.departureWithinDays}天内可出发`);
        } else if (getCandidateDepartureDates(tour).length > 0) {
          score -= 12;
        }
      }

      if (intent.departureWeekdays?.length) {
        const hasWeekday = matchedScheduleWindows.length > 0
          || primitive.schedule.departureWeekdays.some((weekday) => intent.departureWeekdays?.includes(weekday));
        if (hasWeekday) {
          score += 8;
          const preferredDeparture = matchedScheduleWindows[0]?.departureWeekday;
          signals.push(`班期匹配：${preferredDeparture !== undefined ? WEEKDAY_LABELS[preferredDeparture] : primitive.schedule.departureWeekdayLabels[0] || '指定出发日'}`);
        } else if (primitive.schedule.departureWeekdays.length > 0) {
          score -= 6;
        }
      }

      if (intent.returnWeekdays?.length) {
        const candidateReturnWeekdays = matchedScheduleWindows.length > 0
          ? matchedScheduleWindows
              .map((window) => window.returnWeekday)
              .filter((weekday): weekday is number => weekday !== null)
          : getCandidateReturnWeekdays(tour);
        if (candidateReturnWeekdays.length > 0) {
          const hasReturnWeekday = candidateReturnWeekdays.some((weekday) =>
            intent.returnWeekdays?.includes(weekday),
          );
          if (hasReturnWeekday) {
            score += 6;
            signals.push(`返程节奏匹配：${intent.returnWeekdays.map((weekday) => WEEKDAY_LABELS[weekday]).join('/')}`);
          } else {
            score -= 5;
          }
        }
      }

      if (
        (intent.departureTimeOfDay === 'evening' || intent.departureTimeOfDay === 'night') &&
        primitive.schedule.hasEveningOrNightDeparture
      ) {
        score += 6;
        signals.push('支持晚间出发');
      } else if (intent.departureTimeOfDay === 'evening' || intent.departureTimeOfDay === 'night') {
        score -= 4;
      }

      if (
        intent.departureWeekdays?.includes(5) &&
        intent.returnWeekdays?.includes(0)
      ) {
        const hasWeekendWindow = matchedScheduleWindows.some((window) =>
          window.departureWeekday === 5 && window.returnWeekday === 0,
        );
        if (hasWeekendWindow && primitive.schedule.hasEveningOrNightDeparture) {
          score += 12;
          signals.push('周五晚出发、周日回');
        } else {
          score -= 10;
        }
      }

      if (
        (intent.departureWeekdays?.length || intent.returnWeekdays?.length || intent.departureTimeOfDay) &&
        matchedScheduleWindows.length === 0
      ) {
        score -= 12;
      }

      score += Math.min(6, primitive.rating || 0);
      score += primitive.isHot ? 3 : 0;

      if (score <= 0) return null;

      return {
        tourId: primitive.id,
        score,
        matchedSignals: signals.slice(0, 5),
      } satisfies AiRecommendationItem;
    })
    .filter((item): item is NonNullable<typeof item> => Boolean(item));

  const items: AiRecommendationItem[] = scoredItems
    .sort((a, b) => b.score - a.score)
    .map((item) => item);

  return limitRecommendationCommentary(items);
}

function analyzeIntentCoverage(
  candidates: ReturnType<typeof compactCandidates>,
  intent: AiTravelIntent | null,
) {
  const requestedTerms = getIntentSemanticTerms(intent);
  if (requestedTerms.length === 0) {
    return {
      requestedTerms: [],
      matchedTerms: [],
      unmetTerms: [],
    };
  }

  const matchedTerms = uniqueStrings(requestedTerms.filter((term) =>
    candidates.some((candidate) => getPrimitiveIntentCorpus(candidate).includes(term.toLowerCase())),
  ));

  return {
    requestedTerms,
    matchedTerms,
    unmetTerms: requestedTerms.filter((term) => !matchedTerms.includes(term)),
  };
}

function stripRecommendationCommentary(item: AiRecommendationItem): AiRecommendationItem {
  return {
    ...item,
    reason: undefined,
    matchedSignals: [],
  };
}

function getRecommendationTierWeight(item: AiRecommendationItem) {
  switch (item.recommendationTier) {
    case 'ai-detailed':
      return 3;
    case 'ai-brief':
      return 2;
    case 'local-supplement':
      return 1;
    default:
      return item.reason ? 2 : 1;
  }
}

// 简要推荐位的一句话介绍：超长时按句读截断；去掉悬空的转折/因果连接词，
// 避免“……虽然。”这种断头句；没有内容时返回 undefined。
function truncateBriefIntro(reason: string | undefined) {
  const text = (reason || '').trim().replace(/[。．.]+$/u, '');
  if (!text) return undefined;
  let cut = text;
  if (text.length > MAX_AI_BRIEF_INTRO_CHARS) {
    const window = text.slice(0, MAX_AI_BRIEF_INTRO_CHARS);
    const boundary = Math.max(
      window.lastIndexOf('，'),
      window.lastIndexOf('、'),
      window.lastIndexOf('；'),
      window.lastIndexOf('。'),
    );
    cut = boundary >= 12 ? window.slice(0, boundary) : window;
  }
  cut = cut
    .replace(/(?:，|、|；)*(?:虽然|但是|但|而且|不过|然而|因为|所以|如果|并且|以及|哪怕|即使)+$/u, '')
    .replace(/[，、；]+$/u, '');
  return `${cut}。`;
}

function limitRecommendationCommentary(items: AiRecommendationItem[]): AiRecommendationItem[] {
  let commentaryCount = 0;

  return items.map((item) => {
    if (!item.reason) {
      return stripRecommendationCommentary(item);
    }

    commentaryCount += 1;
    return commentaryCount <= MAX_AI_COMMENTARY_ITEMS
      ? item
      : stripRecommendationCommentary(item);
  });
}

// AI 结果排在最前；当 AI 返回较少时，用本地排序补充可比较的次优候选，
// 让用户有选择空间。补充项不改变 AI 已选项的顺序，也不会被包装成 AI 结论。
// 按本轮意图的硬冲突（天数/预算/目的地/班期/晚间出发）切分候选：
// 合规项在前，冲突项在后。冲突判定复用 getPrimitiveConflictReasons——
// 与"需放宽条件"标注同一套语义，装配序和标注不会打架。
function splitByIntentConflicts(
  items: AiRecommendationItem[],
  intent: AiTravelIntent | null,
  primitiveByTourId: Map<string, RecommendationPrimitive>,
  corpusDestinationVocabulary?: string[],
) {
  if (!intent) return { compliant: [...items], conflicting: [] };
  const compliant: AiRecommendationItem[] = [];
  const conflicting: AiRecommendationItem[] = [];
  for (const item of items) {
    const primitive = primitiveByTourId.get(item.tourId);
    if (primitive && getPrimitiveConflictReasons(intent, primitive, corpusDestinationVocabulary).length === 0) {
      compliant.push(item);
    } else {
      conflicting.push(item);
    }
  }
  return { compliant, conflicting };
}

// 补位池 = 合规本地项优先 + 其余本地项垫底；compound 且无 AI 项时保持严格（宁缺毋滥）。
function fallbackPaddingPoolForAssembly(
  compoundRequest: boolean,
  aiItemCount: number,
  conflictFreeLocals: AiRecommendationItem[],
  fullLocalPool: AiRecommendationItem[],
): AiRecommendationItem[] {
  if (compoundRequest && aiItemCount === 0) return conflictFreeLocals;
  return [
    ...conflictFreeLocals,
    ...fullLocalPool.filter((item) => !conflictFreeLocals.some((c) => c.tourId === item.tourId)),
  ];
}

function mergeAiAndLocalRecommendations(
  aiItems: AiRecommendationItem[],
  localItems: AiRecommendationItem[],
): AiRecommendationItem[] {
  const seenTourIds = new Set<string>();
  // 详细/简要按模型给出的推荐顺序切分：前 15 条保留完整理由（重点推荐），
  // 随后 10 条保留一句话简单介绍（超长截断）加 matchedSignals 看点（普通推荐）。
  const primaryAiItems = aiItems
    .filter((item) => {
      if (seenTourIds.has(item.tourId)) return false;
      seenTourIds.add(item.tourId);
      return true;
    })
    .map((item, aiIndex) => ({
      ...item,
      recommendationTier: (aiIndex < MAX_AI_DETAILED_ITEMS ? 'ai-detailed' : 'ai-brief') as AiRecommendationItem['recommendationTier'],
      ...(aiIndex >= MAX_AI_DETAILED_ITEMS ? { reason: truncateBriefIntro(item.reason) } : {}),
    } satisfies AiRecommendationItem));
  if (primaryAiItems.length > 0) {
    const supplementalItems = localItems
      .filter((item) => {
        if (seenTourIds.has(item.tourId)) return false;
        seenTourIds.add(item.tourId);
        return true;
      })
      .map((item) => ({
        ...item,
        // AI 在场时，补位卡片不带本地模板理由——用户可见文案一律由模型生成
        // （仓库 AGENTS.md 红线）；补位卡片退回纯事实展示（标题/价格/天数）。
        reason: undefined,
        recommendationTier: 'local-supplement',
      } satisfies AiRecommendationItem));
    return limitRecommendationCommentary([...primaryAiItems, ...supplementalItems])
      .slice(0, MAX_AI_SELECTED_ITEMS);
  }

  return limitRecommendationCommentary(localItems.map((item) => ({
    ...item,
    recommendationTier: 'local-supplement',
  } satisfies AiRecommendationItem))).slice(0, MAX_AI_RANKED_ITEMS);
}

function uniqueStrings(values: Array<string | undefined | null>) {
  return [...new Set(values.map((value) => value?.trim()).filter((value): value is string => Boolean(value)))];
}

function uniqueNumbers(values: Array<number | undefined | null>) {
  return [...new Set(values.filter((value): value is number => Number.isFinite(value)))];
}

function preferenceMentionsTerm(preference: string, term: string) {
  const normalizedPreference = preference.toLowerCase();
  const normalizedTerm = term.toLowerCase();
  return normalizedPreference.includes(normalizedTerm) || normalizedTerm.includes(normalizedPreference);
}

function mergePreferenceMemory(
  previous: AiPreferenceMemory | null | undefined,
  intent: AiTravelIntent | null,
): AiPreferenceMemory {
  const replacesDestination = intent?.refinementMode === 'replace_destination' || intent?.refinementMode === 'new_search';
  const hasNewDestination = Boolean(intent?.destinationHints?.length);
  const positivePreferences = uniqueStrings([
    ...(intent?.travelStyle || []),
    ...(intent?.mustHave || []),
  ]);
  const currentAvoid = intent?.avoid || [];
  const mergedAvoid = uniqueStrings([
    ...(previous?.avoid || []),
    ...currentAvoid,
  ]).filter((term) =>
    currentAvoid.includes(term) ||
    !positivePreferences.some((preference) => preferenceMentionsTerm(preference, term)),
  );

  return {
    destinationHints: uniqueStrings(
      hasNewDestination && replacesDestination
        ? intent?.destinationHints || []
        : [...(previous?.destinationHints || []), ...(intent?.destinationHints || [])],
    ).slice(-12),
    travelStyle: uniqueStrings([
      ...(previous?.travelStyle || []),
      ...(intent?.travelStyle || []),
    ]).slice(-16),
    mustHave: uniqueStrings([
      ...(previous?.mustHave || []),
      ...(intent?.mustHave || []),
    ]).slice(-16),
    semanticFocus: uniqueStrings([
      ...(previous?.semanticFocus || []),
      ...(intent?.semanticFocus || []),
    ]).slice(-16),
    avoid: mergedAvoid.slice(-16),
    weatherSensitivity: uniqueStrings([
      ...(previous?.weatherSensitivity || []),
      ...(intent?.weatherSensitivity || []),
    ]).slice(-12),
    nearestAlternativeOkay: intent?.nearestAlternativeOkay ?? previous?.nearestAlternativeOkay ?? null,
    budgetMin: intent?.budgetMin ?? previous?.budgetMin ?? null,
    budgetMax: intent?.budgetMax ?? previous?.budgetMax ?? null,
    budgetPriority: intent?.budgetPriority ?? previous?.budgetPriority ?? null,
    tripDays: intent?.tripDays ?? previous?.tripDays ?? null,
    tripDaysMin: intent?.tripDaysMin ?? previous?.tripDaysMin ?? null,
    tripDaysMax: intent?.tripDaysMax ?? previous?.tripDaysMax ?? null,
    departureWithinDays: intent?.departureWithinDays ?? previous?.departureWithinDays ?? null,
    departureWeekdays: uniqueNumbers([
      ...(previous?.departureWeekdays || []),
      ...(intent?.departureWeekdays || []),
    ]).filter((weekday) => weekday >= 0 && weekday <= 6),
    returnWeekdays: uniqueNumbers([
      ...(previous?.returnWeekdays || []),
      ...(intent?.returnWeekdays || []),
    ]).filter((weekday) => weekday >= 0 && weekday <= 6),
    departureTimeOfDay: intent?.departureTimeOfDay ?? previous?.departureTimeOfDay ?? null,
    refinementMode: intent?.refinementMode ?? previous?.refinementMode ?? null,
    updatedAt: new Date().toISOString(),
  };
}

function hasMeaningfulPreferenceMemory(memory: AiPreferenceMemory | null | undefined) {
  if (!memory) return false;

  return Boolean(
    memory.destinationHints?.length ||
    memory.travelStyle?.length ||
    memory.mustHave?.length ||
    memory.semanticFocus?.length ||
    memory.avoid?.length ||
    memory.weatherSensitivity?.length ||
    memory.departureWeekdays?.length ||
    memory.returnWeekdays?.length ||
    memory.nearestAlternativeOkay !== null ||
    memory.budgetMin !== null ||
    memory.budgetMax !== null ||
    memory.budgetPriority !== null ||
    memory.tripDays !== null ||
    memory.tripDaysMin !== null ||
    memory.tripDaysMax !== null ||
    memory.departureWithinDays !== null ||
    memory.departureTimeOfDay !== null ||
    memory.refinementMode !== null
  );
}

function normalizePreferenceMemory(memory: AiPreferenceMemory | null | undefined): AiPreferenceMemory | null {
  if (!memory || !hasMeaningfulPreferenceMemory(memory)) return null;
  return memory;
}

function getDepartureDatesWithHotDates(tour: AiRecommendationCandidate) {
  return [
    ...(tour.departureDates || []),
    ...(tour.hotDepartureDates || []),
    tour.departureDate,
  ]
    .filter(Boolean)
    .filter((date, index, all) => all.indexOf(date) === index);
}

function normalizeCandidateTour(tour: AiRecommendationCandidate): AiRecommendationCandidate {
  const cached = normalizedTourCache.get(tour);
  if (cached) return cached;

  const normalizedDates = getCandidateDepartureDates(tour);
  const upcomingDepartureDate = normalizedDates[0];
  const normalized = upcomingDepartureDate && upcomingDepartureDate !== tour.departureDate
    ? {
        ...tour,
        departureDate: upcomingDepartureDate,
      }
    : tour;
  normalizedTourCache.set(tour, normalized);
  return normalized;
}

function padRecommendationItems(
  items: AiRecommendationItem[],
  fallbackPool: AiRecommendationItem[],
) {
  const seenTourIds = new Set(items.map((item) => item.tourId));
  const padded = [...items];

  for (const item of fallbackPool) {
    if (seenTourIds.has(item.tourId)) continue;
    seenTourIds.add(item.tourId);
    padded.push(item);
  }

  return limitRecommendationCommentary(padded).slice(0, MAX_AI_RANKED_ITEMS);
}

function countCommentaryItems(items: AiRecommendationItem[]) {
  // “建议条数”按 AI 推荐位（详细 + 简要）计；简要位没有 reason，靠 tier 识别。
  return items.reduce(
    (count, item) => count + (item.reason || item.recommendationTier === 'ai-brief' ? 1 : 0),
    0,
  );
}

// 可见结果的最小条数：硬约束装配后若只剩极少几条（"周六晚出发周日早回"
// 这类窄约束会把本地池滤到个位数），页面几乎空窗，比展示几条"需放宽"的
// 近似替代更糟。低于此数时用未经冲突过滤的本地池补足——补入项仍走
// 本地排序，且下游会给硬冲突项打"需放宽条件"标注，用户能看到取舍。
const MIN_VISIBLE_RECOMMENDATION_ITEMS = 6;

function buildPaddedRecommendationItems(
  items: AiRecommendationItem[],
  fallbackPool: AiRecommendationItem[],
) {
  if (items.length > 0) {
    const limited = limitRecommendationCommentary(items).slice(0, MAX_AI_RANKED_ITEMS);
    if (limited.length >= MIN_VISIBLE_RECOMMENDATION_ITEMS) return limited;
    return padRecommendationItems(limited, fallbackPool).slice(0, MAX_AI_RANKED_ITEMS);
  }
  return padRecommendationItems(items, fallbackPool);
}

function getCoverageTermsForQuality(userText: string | undefined) {
  const text = normalizeText(userText || '');
  if (!text) return [];

  const aliasTerms = collectCoverageTermsFromAliases(text);
  const themeTerms = collectThemeHints(text)
    .map(canonicalizeCoverageTerm)
    .filter((term) => COVERAGE_TERM_GROUPS.some((group) => group.label === term));

  return uniqueStrings([...aliasTerms, ...themeTerms]).slice(0, 4);
}

function getItemCoverageMetrics(
  primitive: RecommendationPrimitive,
  coverageTerms: string[],
) {
  const matchedTerms = coverageTerms.filter((term) => getPrimitiveCoverageScore(primitive, [term]) > 0);
  return {
    matchedTerms,
    coverageCount: matchedTerms.length,
    coveragePercent: coverageTerms.length > 0
      ? Math.round((matchedTerms.length / coverageTerms.length) * 100)
      : 0,
  };
}

function getBudgetFitTier(price: number, intent: AiTravelIntent | null) {
  const hasMin = Number.isFinite(intent?.budgetMin ?? NaN);
  const hasMax = Number.isFinite(intent?.budgetMax ?? NaN);
  const budgetMin = hasMin ? Number(intent?.budgetMin) : null;
  const budgetMax = hasMax ? Number(intent?.budgetMax) : null;
  if (budgetMin === null && budgetMax === null) return 0;

  if (budgetMin !== null && price < budgetMin) return -2;
  if (budgetMax !== null) {
    if (price <= budgetMax) return 2;
    if (price <= budgetMax * 1.25) return 1;
    return intent?.budgetHardLimit ? -2 : price <= budgetMax * 2 ? 0 : -1;
  }

  return 2;
}

function getNonBudgetConflictCount(reasons: string[]) {
  return reasons.filter((reason) => !/^价格(?:高于|低于)预算/.test(reason)).length;
}

function getScheduleCoverageMetrics(
  intent: AiTravelIntent | null,
  primitive: RecommendationPrimitive | undefined,
) {
  if (!intent || !primitive) {
    return { count: 0, total: 0, percent: 0 };
  }

  let count = 0;
  let total = 0;

  if (intent.departureWeekdays?.length) {
    total += 1;
    if (primitive.schedule.departureWeekdays.some((weekday) => intent.departureWeekdays?.includes(weekday))) {
      count += 1;
    }
  }

  if (intent.returnWeekdays?.length) {
    total += 1;
    const candidateReturnWeekdays = primitive.schedule.returnWeekdays.length > 0
      ? primitive.schedule.returnWeekdays
      : getCandidateReturnWeekdays(primitive as unknown as AiRecommendationCandidate);
    if (candidateReturnWeekdays.some((weekday) => intent.returnWeekdays?.includes(weekday))) {
      count += 1;
    }
  }

  if (intent.departureTimeOfDay === 'evening' || intent.departureTimeOfDay === 'night') {
    total += 1;
    if (primitive.schedule.hasEveningOrNightDeparture) {
      count += 1;
    }
  }

  if (intent.tripDaysMin || intent.tripDaysMax) {
    total += 1;
    const min = intent.tripDaysMin ?? 0;
    const max = intent.tripDaysMax ?? Number.POSITIVE_INFINITY;
    if (primitive.tripDays >= min && primitive.tripDays <= max) {
      count += 1;
    }
  }

  if (intent.departureWithinDays) {
    total += 1;
    const dateWindow = buildDateWindowFromIntent(intent);
    if (
      dateWindow &&
      primitive.schedule.departureDates.some(
        (date) => date >= dateWindow.start && date <= dateWindow.end,
      )
    ) {
      count += 1;
    }
  }

  return {
    count,
    total,
    percent: total > 0 ? Math.round((count / total) * 100) : 0,
  };
}

function getRecommendationRelevanceMetrics(
  item: AiRecommendationItem,
  primitive: RecommendationPrimitive | undefined,
  context: {
    intent: AiTravelIntent | null;
    coverageTerms: string[];
    conflictReasons: string[];
  },
) {
  const coverage = primitive
    ? getItemCoverageMetrics(primitive, context.coverageTerms)
    : { matchedTerms: [], coverageCount: 0, coveragePercent: 0 };
  const budgetFitTier = primitive ? getBudgetFitTier(primitive.price, context.intent) : 0;
  const nonBudgetConflictCount = getNonBudgetConflictCount(context.conflictReasons);
  const scheduleCoverage = getScheduleCoverageMetrics(context.intent, primitive);

  return {
    coverageCount: coverage.coverageCount,
    coveragePercent: coverage.coveragePercent,
    matchedTerms: coverage.matchedTerms,
    scheduleCoverageCount: scheduleCoverage.count,
    scheduleCoveragePercent: scheduleCoverage.percent,
    budgetFitTier,
    nonBudgetConflictCount,
    totalConflictCount: context.conflictReasons.length,
    aiScore: item.score,
  };
}

// 展示分段：重点推荐（ai-detailed）→ 普通推荐（ai-brief）→ 本地补位。
// 排序与终排纪律都按此分段保序，段内才做满足数/质量排序。
function recommendationSectionRank(item: AiRecommendationItem) {
  if (item.recommendationTier === 'ai-detailed') return 0;
  if (item.recommendationTier === 'ai-brief') return 1;
  return 2;
}

// low 是相对价格偏好，不推断金额上限。首个可见 order 与终态共用事实键，
// 模型的分数、文案和推荐分段不能压过同等相关/约束下的真实低价。
function enforceLowPricePreference(
  items: AiRecommendationItem[],
  candidateTours: AiRecommendationCandidate[],
  intent: AiTravelIntent | null,
  userText: string,
  demandSpec?: ClassifiedDemandSpec,
  includePool = false,
) {
  if (intent?.budgetPriority !== 'low' || items.length === 0) return items;
  const byId = new Map(candidateTours.map((tour) => [tour.id, buildTourPrimitive(tour)]));
  const selectedIds = new Set(items.map((item) => item.tourId));
  const pool = includePool
    ? [...items, ...candidateTours.filter((tour) => !selectedIds.has(tour.id) &&
      getPrimitiveConflictReasons(intent, byId.get(tour.id)!).length === 0)
      .map((tour) => ({ tourId: tour.id, score: 80, matchedSignals: [], recommendationTier: 'local-supplement' } as AiRecommendationItem))]
    : items;
  const demands = demandSpec?.demands ?? buildExperienceDemandSpec(userText);
  const mode = demandSpec?.source === 'classifier' ? 'profile' : 'lexical';
  const coverageTerms = getCoverageTermsForQuality(userText);
  // 键序即策略：冲突最少 → 需求满足 → 目的地命中 → 覆盖 → 班期 → 预算档 → 价格。
  // 排序规则完全由这份键表描述；新增一个排序维度 = 加一行，不用再动比较器控制流。
  const rows = pool.map((item) => {
    const primitive = byId.get(item.tourId);
    const conflicts = primitive ? getPrimitiveConflictReasons(intent, primitive) : ['unknown'];
    const relevance = getRecommendationRelevanceMetrics(item, primitive, { intent, coverageTerms, conflictReasons: conflicts });
    return {
      item,
      hardConflictCount: conflicts.length,
      demandSatisfied: primitive ? getDemandSatisfiedCount(demands, primitive, mode) : 0,
      destinationHits: primitive ? getMatchedDestinationHints(intent, primitive).length : 0,
      coverageCount: relevance.coverageCount,
      scheduleCoverageCount: relevance.scheduleCoverageCount,
      budgetFitTier: relevance.budgetFitTier,
      price: primitive && Number.isFinite(primitive.price) && primitive.price > 0 ? primitive.price : Number.POSITIVE_INFINITY,
    };
  });
  return sortBy<typeof rows[number]>([
    { value: (row) => row.hardConflictCount, direction: 'asc' },
    { value: (row) => row.demandSatisfied },
    { value: (row) => row.destinationHits },
    { value: (row) => row.coverageCount },
    { value: (row) => row.scheduleCoverageCount },
    { value: (row) => row.budgetFitTier },
    { value: (row) => row.price, direction: 'asc' },
  ])(rows)
    .slice(0, includePool ? MAX_AI_SELECTED_ITEMS : items.length)
    .map(({ item }) => item);
}

function prioritizeRecommendationItems(
  items: AiRecommendationItem[],
  context?: {
    candidateTours?: AiRecommendationCandidate[];
    intent?: AiTravelIntent | null;
    userText?: string;
    demandSpec?: ClassifiedDemandSpec;
    destinationWeatherInsights?: DestinationWeatherInsight[];
  },
) {
  const prioritized = limitRecommendationCommentary(items).slice(0, MAX_AI_RANKED_ITEMS);
  if (!context?.candidateTours?.length || !context.intent) {
    const regularItems = prioritized.filter((item) => !isAlternativeRecommendation(item));
    const alternativeItems = prioritized.filter((item) => isAlternativeRecommendation(item));
    return [...regularItems, ...alternativeItems];
  }

  const primitiveByTourId = new Map(
    context.candidateTours.map((tour) => [tour.id, buildTourPrimitive(tour)]),
  );
  const intent = context.intent ?? null;
  const coverageTerms = getCoverageTermsForQuality(context.userText);
  // 需求规格：分类头结果优先（原语主路径），词面解析只是无分类结果时的降级。
  const demandSpecForRanking = context.demandSpec?.demands ?? buildExperienceDemandSpec(context.userText);
  const demandCoverageMode = context.demandSpec?.source === 'classifier' ? 'profile' : 'lexical';
  const rankedItems: AiRecommendationItem[] = [];

  for (const item of prioritized) {
    const primitive = primitiveByTourId.get(item.tourId);
    if (!primitive) {
      rankedItems.push(item);
      continue;
    }

    const conflictReasons = getPrimitiveConflictReasons(intent, primitive);
    if (conflictReasons.length > 0) {
      rankedItems.push(
        isAlternativeRecommendation(item)
          ? item
          : markAsAlternativeRecommendation(item, conflictReasons),
      );
      continue;
    }

    rankedItems.push(item);
  }

  const sortedRankedItems = rankedItems
    .map((item, index) => {
      const primitive = primitiveByTourId.get(item.tourId);
      const localRank = context.candidateTours?.findIndex((tour) => tour.id === item.tourId) ?? -1;
      const reason = stripTerminalPunctuation(item.reason || '');
      const reasonLength = reason.replace(/\s+/g, '').length;
      const conflictReasons = primitive ? getPrimitiveConflictReasons(intent, primitive) : [];
      const relevance = getRecommendationRelevanceMetrics(item, primitive, {
        intent,
        coverageTerms,
        conflictReasons,
      });
      const detailScore = primitive
        ? Math.min(20, Math.floor(reasonLength / 10))
          + (reasonMentionsCandidateFact(reason, primitive) ? 4 : 0)
          + (primitive.schedule.hasEveningOrNightDeparture ? 2 : 0)
        : Math.min(12, Math.floor(reasonLength / 12));
      const genericBriefReason = reasonLength < 12 || /^价格|低价|便宜|班期|热门|性价比|预算|轻松|自然风光|综合|AI综合推荐/.test(reason);
      return {
        item,
        index,
        // 需求满足数（AND/OR 语义）：字典序顶层键，AI 档与本地档共用——
        // 核心体验覆盖不是模型可谈判的，模型只在同一覆盖档内保留排序权。
        demandSatisfied: primitive
          ? getDemandSatisfiedCount(demandSpecForRanking, primitive, demandCoverageMode)
          : 0,
        recommendationTierWeight: getRecommendationTierWeight(item),
        detailScore,
        reasonQualityScore: detailScore + (genericBriefReason ? -4 : 0) + (item.reason ? 2 : 0) + Math.min(3, Math.floor(reasonLength / 30)),
        reasonLength,
        hasReason: Boolean(item.reason),
        localRank,
        weatherScore: primitive && context.destinationWeatherInsights
          ? getWeatherRankingScore(primitive, context.destinationWeatherInsights)
          : 0,
        matchedDestinationHints: primitive ? getMatchedDestinationHints(intent, primitive) : [],
        ...relevance,
      };
    })
    .sort((left, right) => {
      // 展示结构是两段式：重点推荐（ai-detailed）整段在前，普通推荐（ai-brief）
      // 整段在后，本地补位殿后——需求满足数只在段内生效，不得把普通位插进
      // 重点位中间（那是用户可感知的版式错误）。
      const sectionGap = recommendationSectionRank(left.item) - recommendationSectionRank(right.item);
      if (sectionGap !== 0) return sectionGap;
      const leftIsAi = Boolean(left.item.recommendationTier?.startsWith('ai'));
      const rightIsAi = Boolean(right.item.recommendationTier?.startsWith('ai'));
      if (leftIsAi && rightIsAi) {
        // 段内先按需求满足数分层（核心体验覆盖仍是正确性约束），同层主观
        // 能动性交还模型：按模型分数与原始顺序。
        const satisfiedGap = right.demandSatisfied - left.demandSatisfied;
        if (satisfiedGap !== 0) return satisfiedGap;
        const tierGap = right.recommendationTierWeight - left.recommendationTierWeight;
        if (tierGap !== 0) return tierGap;
        const aiScoreGap = right.aiScore - left.aiScore;
        return aiScoreGap !== 0 ? aiScoreGap : left.index - right.index;
      }
      // 以下为本地补位条目（未标 tier）的既有键序——覆盖/冲突等事实键先收敛，
      // 文案质量随后，模型分数仅在区分度足够且非软信号场景时生效。
      const demandGap = right.demandSatisfied - left.demandSatisfied;
      if (demandGap !== 0) return demandGap;

      // 本地补位条目（未标 tier）：沿用 8ec0200e5 确立的键序——覆盖/冲突等
      // 事实键先收敛，文案质量随后，模型分数仅在区分度足够且非软信号场景时生效。
      const tierGap = right.recommendationTierWeight - left.recommendationTierWeight;
      if (tierGap !== 0) return tierGap;

      const destinationCoverageGap = right.matchedDestinationHints.length - left.matchedDestinationHints.length;
      if (destinationCoverageGap !== 0) return destinationCoverageGap;

      if (coverageTerms.length > 0) {
        const coverageGap = right.coverageCount - left.coverageCount;
        if (coverageGap !== 0) return coverageGap;

        const coveragePercentGap = right.coveragePercent - left.coveragePercent;
        if (coveragePercentGap !== 0) return coveragePercentGap;
      }

      const scheduleCoverageGap = right.scheduleCoverageCount - left.scheduleCoverageCount;
      if (scheduleCoverageGap !== 0) return scheduleCoverageGap;

      const budgetGap = right.budgetFitTier - left.budgetFitTier;
      if (budgetGap !== 0) return budgetGap;

      const hardConflictGap = left.nonBudgetConflictCount - right.nonBudgetConflictCount;
      if (hardConflictGap !== 0) return hardConflictGap;

      // 模型分数在无软信号门控时先于文案质量生效（8ec0200e5 语义）；
      // 有门控时它移到键序末尾兜底（下方第二次出现）。
      const untypedAiScoreGap = right.aiScore - left.aiScore;
      const hasSoftSignalIntent =
        (intent.destinationHints?.length ?? 0) >= 2 ||
        /轻松|不赶|悠闲|慢节奏/.test(context.userText || '') ||
        Boolean(
          intent.departureWeekdays?.length ||
          intent.returnWeekdays?.length ||
          intent.departureTimeOfDay ||
          intent.tripDaysMin ||
          intent.tripDaysMax ||
          intent.departureWithinDays,
        );
      if (!hasSoftSignalIntent && untypedAiScoreGap !== 0) return untypedAiScoreGap;

      const reasonQualityGap = right.reasonQualityScore - left.reasonQualityScore;
      if (reasonQualityGap !== 0) return reasonQualityGap;

      const detailGap = right.detailScore - left.detailScore;
      if (detailGap !== 0) return detailGap;

      if (left.hasReason !== right.hasReason) return left.hasReason ? -1 : 1;

      if (hasSoftSignalIntent && untypedAiScoreGap !== 0) return untypedAiScoreGap;
      if (left.localRank >= 0 && right.localRank >= 0 && left.localRank !== right.localRank) {
        return left.localRank - right.localRank;
      }
      return left.index - right.index;
    })
    .map(({ item, matchedDestinationHints, index }) => ({
      item,
      matchedDestinationHints,
      index,
    }));

  // AI 主导的结果不再做目的地均衡重排：模型的多目的地取舍已经体现在它的
  // 排序里，本地均衡会把模型的第一推荐挤出头部。纯本地补位列表仍保留均衡。
  const hasAiTierItems = prioritized.some((item) => item.recommendationTier?.startsWith('ai'));
  if (hasAiTierItems) {
    return sortedRankedItems.map(({ item }) => item);
  }

  return rebalanceItemsForExplicitDestinationCoverage(sortedRankedItems, intent)
    .map(({ item }) => item);
}

function rebalanceItemsForExplicitDestinationCoverage(
  rankedItems: Array<{ item: AiRecommendationItem; matchedDestinationHints: string[]; index: number }>,
  intent: AiTravelIntent | null,
) {
  const explicitDestinations = uniqueStrings(intent?.destinationHints || []).slice(0, 4);
  if (explicitDestinations.length < 2 || rankedItems.length < 2) return rankedItems;

  const availableDestinations = new Set(
    rankedItems.flatMap((entry) => entry.matchedDestinationHints),
  );
  if (availableDestinations.size < 2) return rankedItems;

  const diversifiedCount = Math.min(rankedItems.length, Math.max(4, explicitDestinations.length * 3));
  const uncovered = new Set(explicitDestinations.filter((hint) => availableDestinations.has(hint)));
  if (uncovered.size < 2) return rankedItems;

  const pool = [...rankedItems];
  const diversified: typeof rankedItems = [];

  while (diversified.length < diversifiedCount && pool.length > 0) {
    let bestIndex = 0;
    let bestNewCoverage = -1;
    let bestCoverageCount = -1;

    for (let index = 0; index < pool.length; index += 1) {
      const entry = pool[index];
      const newCoverage = entry.matchedDestinationHints.filter((hint) => uncovered.has(hint)).length;
      const coverageCount = entry.matchedDestinationHints.length;
      if (
        newCoverage > bestNewCoverage ||
        (newCoverage === bestNewCoverage && coverageCount > bestCoverageCount)
      ) {
        bestIndex = index;
        bestNewCoverage = newCoverage;
        bestCoverageCount = coverageCount;
      }
    }

    const [selected] = pool.splice(bestIndex, 1);
    diversified.push(selected);
    selected.matchedDestinationHints.forEach((hint) => uncovered.delete(hint));
  }

  if (diversified.length === 0) return rankedItems;
  return [...diversified, ...pool];
}

// 核心体验覆盖纪律（最终装配层兜底）：检索层/重点层已保证池内贴合，但模型
// 在"便宜 vs 主题"间自行取舍时，可能把零覆盖候选（如纯城市观光）顶进可见
// 头部——system prompt 虽要求"错位时宁可明说候选有限"，但没有确定性校验。
// 这里做排序保位而非硬删：需求概念（与 executeAiSearchRounds 同款提取口径，
// 只认 COVERAGE_TERM_GROUPS 概念组标签，价格词天然被剔除）非空时，最终可见
// 列表中"零覆盖候选"稳定排到"有覆盖候选"之后，组内保持原序；不删除不隐藏，
// 长尾浏览不受影响。多主题需求按任一命中计覆盖。贴合候选不足最小可见条数时
// 纪律自动放宽——贴合池本身撑不起一页时不强排，避免硬凑出空页（与
// MIN_VISIBLE_RECOMMENDATION_ITEMS 补位哲学一致）。AI 项与本地补位走同一条
// 纪律：单点接入最终可见序列，不区分 tier 各写一套。
function enforceCoreCoverageDiscipline(
  items: AiRecommendationItem[],
  context: {
    candidateTours: AiRecommendationCandidate[];
    userText?: string;
    demandSpec?: ClassifiedDemandSpec;
  },
): AiRecommendationItem[] {
  // 最终可见序列统一施加核心体验覆盖纪律（AI 项 + 本地补位同一比较器）：
  // 按 AND/OR 需求满足数稳定排序——有覆盖的排前面，同档保持既有顺序。
  // 排序而非分区：池内贴合稀少时贴合项自然置顶、零覆盖项不被丢弃，
  // 不需要 MIN_VISIBLE 放宽闸（那是硬分区时代的保险丝）。
  // 需求规格：分类头结果优先（原语主路径 + profile 覆盖口径）。
  const demands = context.demandSpec?.demands ?? buildExperienceDemandSpec(context.userText);
  const coverageMode = context.demandSpec?.source === 'classifier' ? 'profile' : 'lexical';
  if (demands.length === 0 || items.length < 2) return items;

  const primitiveByTourId = new Map(
    context.candidateTours.map((candidate) => [candidate.id, buildTourPrimitive(candidate)]),
  );
  return items
    .map((item, index) => {
      const primitive = primitiveByTourId.get(item.tourId);
      return {
        item,
        index,
        section: recommendationSectionRank(item),
        satisfied: primitive ? getDemandSatisfiedCount(demands, primitive, coverageMode) : 0,
      };
    })
    .sort((left, right) =>
      left.section - right.section ||
      right.satisfied - left.satisfied ||
      left.index - right.index)
    .map(({ item }) => item);
}

function getWeekday(date: string) {

  const parsed = new Date(`${date}T00:00:00`);
  if (Number.isNaN(parsed.getTime())) return null;
  return parsed.getDay();
}

const SEMANTIC_ATOM_STOPWORDS = new Set([
  '纯玩',
  '品质',
  '其他必打卡',
  '特色美食',
  '精品住宿',
  '产品特色',
  '含餐',
  '含早',
  '待确认',
  '广东必打卡',
  '自然风光',
  '海岛度假',
  '美食之旅',
  '古镇文化',
  '摄影之旅',
  '户外徒步',
  '安排',
  '住宿',
]);

const SEMANTIC_ATOM_PATTERN =
  /[\p{Script=Han}A-Za-z0-9]{0,8}(?:温泉|漂流|海滩|沙滩|水上乐园|水世界|冰雪世界|冰世界|森林公园|森林|氧吧|博物馆|古城|古镇|峡谷|瀑布|溶洞|玻璃桥|游船|花海|水乡|寺|山|岛|湾|湖|河|乐园|公园|度假村|美食|演出|摄影|亲子)[\p{Script=Han}A-Za-z0-9]{0,4}/gu;

function stripSemanticAtomNoise(value: string) {
  return value
    .replace(/<[^>]*>/g, '')
    .replace(/【[^】]*】/g, '')
    .replace(/＜[^＞]*＞/g, '')
    .replace(/\([^)]*\)/g, '')
    .replace(/（[^）]*）/g, '')
    .replace(/\d+\s*(?:天|日|晚|小时|人|元|月|号|餐|正|早|次)/g, '')
    .replace(/等待确认|参考价格|单人出行费用待确认|产品特色|广州出发|东莞出发|深圳出发/g, '')
    .trim();
}

function normalizeSemanticAtom(value: string) {
  return stripSemanticAtomNoise(value)
    .replace(/\d+$/g, '')
    .replace(/[^\p{Script=Han}a-zA-Z0-9]/gu, '')
    .trim();
}

function isUsefulSemanticAtom(value: string) {
  if (value.length < 2 || value.length > 12) return false;
  if (/必打卡$|^安排$|^住宿$|^含/.test(value)) return false;
  return !SEMANTIC_ATOM_STOPWORDS.has(value);
}

function expandSemanticAtomParts(value: string) {
  const cleaned = stripSemanticAtomNoise(value);
  const directParts = cleaned.split(/[＊*｜|、，,。；;：:·+＋\-—_（）()【】＜＞<>\s/]+/g);
  const patternParts = cleaned.match(SEMANTIC_ATOM_PATTERN) || [];

  return [...directParts, ...patternParts];
}

function extractSemanticAtoms(tour: AiRecommendationCandidate) {
  const rawParts = [
    tour.theme,
    ...(tour.tags || []),
    ...(tour.highlights || []),
    tour.title,
  ];

  return uniqueStrings(
    rawParts
      .flatMap(expandSemanticAtomParts)
      .map(normalizeSemanticAtom)
      .filter(isUsefulSemanticAtom),
  ).slice(0, 10);
}

function extractExperienceCategories(tour: AiRecommendationCandidate) {
  const corpus = [
    tour.title,
    ...(tour.highlights || []).filter((highlight) => !SEMANTIC_ATOM_STOPWORDS.has(highlight)),
  ].filter(Boolean).join(' ').toLowerCase();
  const categories: string[] = [];
  const lodgingOnly = /住宿套餐|酒店住宿|门票|门票套餐|景点套票|接载|单程接送|摄影写真/.test(corpus);
  const hasBeachSignal = /海滩|沙滩|海景|海岛|海湾|游艇|浮潜|潜水|私家海滩|滨海度假/.test(corpus);
  const hasIndoorSignal = /冰世界|冰雪世界|室内|度假村|别墅|庄园|亲子|乐园/.test(corpus);
  const hasMountainSignal = /森林|氧吧|瀑布|峡谷|溶洞|山水|山泉|湿地|绿道|星湖|丹霞|九瀑|云门山|白水寨|古龙峡|黄腾峡|三百山|天露山|紫云谷|姑婆山|草原|长白山|呼伦贝尔|喀纳斯|香格里拉|玉龙雪山|九寨沟/.test(corpus);
  const hasWaterPlaySignal = /漂流|溯溪|桨板|浆板|sup|水上乐园|水世界|冲浪|游泳|嬉水|亲水|山泉水泳道/.test(corpus);
  const hasPoolOnlySignal = /泳池/.test(corpus) && !hasBeachSignal && !hasWaterPlaySignal;

  if (lodgingOnly) return ['非跟团产品'];

  if (/温泉|泡汤|汤泉|热泉|铁泉|御泉|颐和|银盏|聚龙湾|云天海|雅泡|带池|私汤|依泉楼/i.test(corpus)) categories.push('温泉泡汤');
  if (hasWaterPlaySignal) {
    categories.push('玩水清凉');
  }
  if (hasBeachSignal) {
    categories.push('海边沙滩');
  }
  if (hasMountainSignal) {
    categories.push('森林山水');
  }
  if (/博物馆|古城|古镇|水乡|碉楼|祠|寺|学村|文化|非遗|骑楼|南风古灶|潮州|开平/.test(corpus)) {
    categories.push('文化逛城');
  }
  if (/美食|早茶|牛肉|海鲜|火锅|顺德|潮汕|乳鸽|烧鹅|茶点|寻味/.test(corpus)) {
    categories.push('美食体验');
  }
  if (hasIndoorSignal || hasPoolOnlySignal) {
    categories.push('室内度假');
  }
  if (/徒步|登山|爬山|暴走|穿越|骑行/.test(corpus)) {
    categories.push('户外强度');
  }

  return uniqueStrings(categories).slice(0, 4);
}

function isLikelyAiNonTour(primitive: RecommendationPrimitive) {
  return primitive.experienceCategories.includes('非跟团产品');
}

function extractSeasonalComfortAtoms(tour: AiRecommendationCandidate) {
  const corpus = [
    tour.title,
    ...(tour.highlights || []).filter((highlight) => !SEMANTIC_ATOM_STOPWORDS.has(highlight)),
  ].filter(Boolean).join(' ').toLowerCase();
  const comfortAtoms: string[] = [];
  const riskAtoms: string[] = [];

  if (/水上|水世界|漂流|嬉水|亲水|游泳|泳池|溯溪|冲浪/.test(corpus)) {
    comfortAtoms.push('夏季友好：水上活动');
  }
  if (/冰|冰雪|室内/.test(corpus)) {
    comfortAtoms.push('夏季友好：清凉室内体验');
  }
  if (/森林|氧吧|山泉|瀑布|溶洞|峡谷|湿地|绿道|星湖|丹霞|九瀑|云门山|白水寨|古龙峡|黄腾峡|三百山|天露山|紫云谷|姑婆山/.test(corpus)) {
    comfortAtoms.push('夏季友好：森林山水遮阴');
  }
  if (/博物馆|室内|冰世界|冰雪世界/.test(corpus)) {
    comfortAtoms.push('夏季友好：室内或避暑点');
  }
  if (/温泉|泡汤|汤泉|热泉|铁泉|御泉|颐和|银盏|聚龙湾|云天海|雅泡|带池|私汤|依泉楼/i.test(corpus)) {
    riskAtoms.push('高温天气需取舍：温泉泡汤');
  }
  if (/徒步|爬山|登山|暴走/.test(corpus)) {
    riskAtoms.push('高温天气需取舍：户外强度');
  }
  if (/徒步|登山|爬山|穿越|峡谷|瀑布|溯溪|漂流|山峰|古龙峡|黄腾峡|白水寨|紫云谷|天露山|云门山|姑婆山|三百山/.test(corpus)) {
    riskAtoms.push('雨天需取舍：山水户外或涉水风险');
  }
  if (/海边|海滩|沙滩|海景|海岛|海湾|湾/.test(corpus)) {
    riskAtoms.push('天气敏感：海边晴雨和风浪');
  }

  return uniqueStrings([...riskAtoms, ...comfortAtoms]).slice(0, 3);
}

// 晚间出发判定：上车点集合时间是唯一硬证据；其次是明确指示出发时段的词。
// 刻意不匹配裸 `晚`/`夜游`/`夜宿` —— 它们描述餐食或景点体验，与出发时刻无关。
// raw 文本里的时间要排除通知类样板（"出发前一天晚餐20:00点前短信通知"）：
// 只有后面不跟"点前/之前/尚未"的时刻才是集合时刻。
function inferEveningDeparture(tour: AiRecommendationCandidate, corpus: string) {
  const structuredTimes = (tour.boarding?.points ?? [])
    .map((point) => point.time)
    .filter(Boolean)
    .map((time) => {
      const match = /^([01]?\d|2[0-3])[:：]([0-5]\d)$/.exec(String(time).trim());
      return match ? Number(match[1]) * 60 + Number(match[2]) : null;
    })
    .filter((minute): minute is number => minute !== null);

  const raw = tour.boarding?.raw || '';
  const rawTimes = raw
    ? [...raw.matchAll(/([01]?\d|2[0-3])[:：]([0-5]\d)(?!\s*(?:点)?\s*(?:前|之前)|尚未)/g)]
        .map((match) => Number(match[1]) * 60 + Number(match[2]))
    : [];

  const pickupTimes = structuredTimes.length > 0 ? structuredTimes : rawTimes;
  if (pickupTimes.length > 0) {
    // 最早集合时刻决定产品形态：最早一班都在午后，说明不是晚间出发的产品。
    return Math.min(...pickupTimes) >= 17 * 60 + 30;
  }
  return /晚[间上]出发|晚[班点]|夜[班航发]|夕发|卧铺/.test(corpus);
}

function inferScheduleHints(tour: AiRecommendationCandidate) {  const corpus = getSearchCorpus(tour);
  const dates = getCandidateDepartureDates(tour);
  const weekdays = dates
    .map(getWeekday)
    .filter((day): day is number => day !== null);
  const textWeekdays = WEEKDAY_LABELS
    .map((label, weekday) => {
      const short = label.replace('周', '');
      const matched =
        corpus.includes(label) ||
        corpus.includes(`星期${short}`) ||
        corpus.includes(`礼拜${short}`) ||
        (weekday === 0 && (corpus.includes('周天') || corpus.includes('星期天')));
      return matched ? weekday : null;
    })
    .filter((weekday): weekday is number => weekday !== null);
  const uniqueWeekdays = [...new Set([...weekdays, ...textWeekdays])].sort((a, b) => a - b);
  // 晚间出发证据必须来自"出发时刻"而非任意文本：单字 `晚` 会命中"含晚餐/晚餐）"，
  // 让 07:00 发车的大巴团拿到"支持晚间出发"信号（用户按晚间出发下单会误事）。
  // 证据优先级：上车点结构化时间（≥17:30 视为晚间集合；存在时间且全部在午前则明确否定）
  // > 出发指示词（晚班/夜航/卧铺/夕发等）> 无证据。
  const eveningDeparture = inferEveningDeparture(tour, corpus);
  const recurringText = /每周|天天|全年|逢周|固定发团|班期/.test(corpus);

  return {
    departureDates: dates.slice(0, 6),
    departureWeekdays: uniqueWeekdays.slice(0, 5),
    departureWeekdayLabels: uniqueWeekdays.slice(0, 5).map((weekday: number) => WEEKDAY_LABELS[weekday]),
    returnWeekdays: uniqueWeekdays.length > 0 && tour.duration > 0
      ? uniqueWeekdays
          .map((weekday) => (weekday + tour.duration - 1) % 7)
          .filter((weekday, index, all) => all.indexOf(weekday) === index)
          .slice(0, 5)
      : [],
    timeOfDayHints: eveningDeparture ? ['evening', 'night'] : [],
    hasEveningOrNightDeparture: eveningDeparture,
    hasRecurringScheduleText: recurringText,
    rawScheduleText: [tour.title, tour.departureDate, ...(tour.hotDepartureDates || []).slice(0, 3)]
      .filter(Boolean)
      .join(' · ')
      .slice(0, 160),
  };
}

function buildTourPrimitive(tour: AiRecommendationCandidate): RecommendationPrimitive {
  const cached = primitiveCache.get(tour.id);
  if (cached) return cached;

  const primitive = {
    id: tour.id,
    title: tour.title,
    source: tour.source,
    destination: tour.destination,
    tripDays: tour.duration,
    price: tour.price,
    theme: tour.theme,
    tags: tour.tags?.slice(0, 4) ?? [],
    highlights: tour.highlights?.slice(0, 3) ?? [],
    transportType: tour.transportType,
    accommodationLevel: tour.accommodationLevel,
    meals: tour.meals,
    leisureLevel: tour.leisureLevel,
    suitableFor: tour.suitableFor?.slice(0, 3) ?? [],
    season: tour.season,
    rating: tour.rating,
    groupSize: tour.groupSize,
    isHot: tour.isHot,
    semanticAtoms: extractSemanticAtoms(tour),
    experienceCategories: extractExperienceCategories(tour),
    seasonalComfortAtoms: extractSeasonalComfortAtoms(tour),
    schedule: inferScheduleHints(tour),
    boardingCorpus: getBoardingCorpus(tour),
  };

  primitiveCache.set(tour.id, primitive);
  return primitive;
}

function getAtlasRegions(tour: AiRecommendationCandidate) {
  // 同样按 id 缓存：候选对象每轮都会重建，引用缓存查不中（与 buildTourPrimitive 同理）。
  const cached = atlasRegionsCache.get(tour.id);
  if (cached) return cached;

  const corpus = getSearchCorpus(tour);
  const regions = Object.entries(DESTINATION_ALIASES)
    .filter(([destination, aliases]) =>
      tour.destination.includes(destination) ||
      aliases.some((alias) => corpus.includes(alias.toLowerCase())),
    )
    .map(([destination]) => destination);

  const resolved = regions.length > 0 ? regions : [tour.destination || '其他'];
  atlasRegionsCache.set(tour.id, resolved);
  return resolved;
}

function getAtlasGroupKey(tour: AiRecommendationCandidate) {
  const [region] = getAtlasRegions(tour);
  return `${region}｜${tour.theme || '综合'}`;
}

function formatRange(values: number[]) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return {
    min: sorted[0],
    p25: percentile(sorted, 0.25),
    median: sorted[Math.floor(sorted.length / 2)],
    p75: percentile(sorted, 0.75),
    max: sorted[sorted.length - 1],
  };
}

function buildRouteAtlas(tours: AiRecommendationCandidate[]): RouteAtlas {
  const atlasCacheKey = AI_CACHE_PROMPT_VERSION;
  const atlasCacheByIntent = routeAtlasCache.get(tours);
  const cached = atlasCacheByIntent?.get(atlasCacheKey);
  if (cached) return cached;

  const groups = new Map<string, {
    key: string;
    region: string;
    theme: string;
    count: number;
    prices: number[];
    days: number[];
    keywords: Map<string, number>;
    examples: Array<{ id: string; title: string; price: number; days: number; destination: string; atoms: string[] }>;
  }>();

  for (const tour of tours) {
    const key = getAtlasGroupKey(tour);
    const [region, theme] = key.split('｜');
    const primitive = buildTourPrimitive(tour);
    const group = groups.get(key) || {
      key,
      region,
      theme,
      count: 0,
      prices: [],
      days: [],
      keywords: new Map<string, number>(),
      examples: [],
    };

    group.count += 1;
    group.prices.push(tour.price);
    group.days.push(tour.duration);

    for (const keyword of [
      tour.destination,
      tour.theme,
      tour.transportType,
      ...tour.tags.slice(0, 4),
      ...tour.highlights.slice(0, 3),
      ...primitive.experienceCategories.slice(0, 4),
      ...primitive.semanticAtoms.slice(0, 5),
      ...primitive.seasonalComfortAtoms.slice(0, 3),
    ].filter(Boolean)) {
      group.keywords.set(keyword, (group.keywords.get(keyword) || 0) + 1);
    }

    if (group.examples.length < ROUTE_ATLAS_MAX_EXAMPLES) {
      group.examples.push({
        id: tour.id,
        title: tour.title,
        price: tour.price,
        days: tour.duration,
        destination: tour.destination,
        atoms: primitive.semanticAtoms.slice(0, 3),
      });
    }

    groups.set(key, group);
  }

  const atlas = [...groups.values()]
    .sort((a, b) =>
      b.count - a.count ||
      a.region.localeCompare(b.region, 'zh-Hans-CN') ||
      a.theme.localeCompare(b.theme, 'zh-Hans-CN'),
    )
    .slice(0, ROUTE_ATLAS_MAX_GROUPS)
    .map((group) => ({
      region: group.region,
      theme: group.theme,
      count: group.count,
      priceRange: formatRange(group.prices),
      dayRange: formatRange(group.days),
      keywords: [...group.keywords.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 5)
        .map(([keyword]) => keyword),
      examples: group.examples,
    }));

  const nextCache = atlasCacheByIntent || new Map<string, RouteAtlas>();
  nextCache.set(atlasCacheKey, atlas);
  routeAtlasCache.set(tours, nextCache);
  return atlas;
}

function summarizeToursForAudit(tours: AiRecommendationCandidate[]) {
  const prices = tours
    .map((tour) => tour.price)
    .filter((price) => Number.isFinite(price) && price > 0)
    .sort((a, b) => a - b);
  const days = tours
    .map((tour) => tour.duration)
    .filter((day) => Number.isFinite(day) && day > 0)
    .sort((a, b) => a - b);
  const destinations = new Map<string, number>();
  const themes = new Map<string, number>();

  for (const tour of tours) {
    if (tour.destination) destinations.set(tour.destination, (destinations.get(tour.destination) || 0) + 1);
    if (tour.theme) themes.set(tour.theme, (themes.get(tour.theme) || 0) + 1);
  }

  const topEntries = (values: Map<string, number>) =>
    [...values.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 8)
      .map(([name, count]) => ({ name, count }));

  return {
    count: tours.length,
    priceRange: formatRange(prices),
    dayRange: formatRange(days),
    topDestinations: topEntries(destinations),
    topThemes: topEntries(themes),
  };
}

function buildRecommendationAuditContext(
  candidateTours: AiRecommendationCandidate[],
  previousResult: AiRecommendationResult | null | undefined,
  effectiveIntent: AiTravelIntent | null = null,
) {
  const candidateById = new Map(candidateTours.map((tour) => [tour.id, tour]));
  const previousTours = previousResult?.items
    .map((item) => candidateById.get(item.tourId))
    .filter((tour): tour is AiRecommendationCandidate => Boolean(tour))
    .slice(0, 80) ?? [];
  const inheritedDestinationTours = effectiveIntent?.destinationHints?.length
    ? candidateTours.filter((tour) => destinationHintsMatchCorpus(
      effectiveIntent.destinationHints,
      `${tour.destination} ${tour.title}`,
    ))
    : [];

  return {
    previousResult: previousResult ? {
      summary: previousResult.summary,
      source: previousResult.source,
      topResultSnapshot: summarizeToursForAudit(previousTours.slice(0, 18)),
      allPinnedSnapshot: summarizeToursForAudit(previousTours),
    } : null,
    effectivePoolSnapshot: summarizeToursForAudit(inheritedDestinationTours.length > 0 ? inheritedDestinationTours : candidateTours),
    businessKnowledge: [
      '多轮短句通常是在上一轮需求上追加偏好；除非明确换目的地或重开搜索，应继承上一轮目的地、主题、天数和同行人偏好。',
      '相对价格需求要与上一轮推荐和同目的地/同主题/相近天数的价格分布比较，不应只按全站绝对低价排序。',
      '低价推荐仍需保留班期真实性、目的地匹配、天数合理、行程强度和天气风险；价格只是收窄和排序因素。',
      '如果便宜候选会牺牲海岛度假属性、班期或舒适度，应在 summary 和 reason 里直说取舍。',
    ],
  };
}

function compactRecommendationAuditContext(context: RecommendationAuditContext) {
  return {
    previousSummary: context.previousResult?.summary ?? null,
    previousTopResultSnapshot: context.previousResult?.topResultSnapshot ?? null,
    effectivePoolSnapshot: context.effectivePoolSnapshot,
    businessRules: [
      '用户明确说不要或避开某主题时，把它作为强偏好和风险提示；如果作为近似替代，必须明说取舍。',
      '低价、班期多和热门只能作为候选事实，是否采用由 AI 结合用户原话取舍。',
    ],
  };
}

function intentMatchesPrimitive(intent: AiTravelIntent | null, primitive: RecommendationPrimitive) {
  return getPrimitiveConflictReasons(intent, primitive).length === 0;
}

function getPrimitiveConflictReasons(
  intent: AiTravelIntent | null,
  primitive: RecommendationPrimitive,
  corpusDestinationVocabulary?: string[],
) {
  const reasons: string[] = [];
  if (!intent) return reasons;

  if (intent.tripDays && primitive.tripDays !== intent.tripDays) {
    reasons.push(`天数不是${intent.tripDays}天`);
  }
  if (intent.tripDaysMin && primitive.tripDays < intent.tripDaysMin) {
    reasons.push(`天数少于${intent.tripDaysMin}天`);
  }
  if (intent.tripDaysMax && primitive.tripDays > intent.tripDaysMax) {
    reasons.push(`天数超过${intent.tripDaysMax}天`);
  }
  if (intent.departureWithinDays) {
    const dateWindow = buildDateWindowFromIntent(intent);
    const hasDateInWindow = dateWindow
      ? primitive.schedule.departureDates.some((date) => date >= dateWindow.start && date <= dateWindow.end)
      : true;
    if (dateWindow && primitive.schedule.departureDates.length > 0 && !hasDateInWindow) {
      reasons.push(`缺少${intent.departureWithinDays}天内可出发班期`);
    }
  }
  if (intent.budgetMin && primitive.price < intent.budgetMin) {
    reasons.push(`价格低于预算下限￥${intent.budgetMin.toLocaleString()}`);
  }
  if (intent.budgetHardLimit && intent.budgetMax && primitive.price > intent.budgetMax) {
    reasons.push(`价格高于预算上限￥${intent.budgetMax.toLocaleString()}`);
  }

  const weekdays = intent.departureWeekdays?.filter((day) => Number.isInteger(day)) ?? [];
  if (weekdays.length > 0) {
    const hasWeekday = primitive.schedule.departureWeekdays.some((weekday) => weekdays.includes(weekday));
    // 与上面"N天内可出发"分支同一语义：语料里 47% 的团没有任何班期字段，
    // 无班期数据≠没有周五/周六班期——只有确有班期且全不命中时才算硬冲突，
    // 否则"周末出发"查询会把半个语料库记为冲突、AI 装配时整批出局。
    if (primitive.schedule.departureWeekdays.length > 0 && !hasWeekday) {
      reasons.push(`缺少${weekdays.map((weekday) => WEEKDAY_LABELS[weekday]).join('/')}出发班期`);
    }
  }

  const returnWeekdays = intent.returnWeekdays?.filter((day) => Number.isInteger(day)) ?? [];
  if (returnWeekdays.length > 0) {
    const candidateReturnWeekdays = primitive.schedule.returnWeekdays || [];
    if (candidateReturnWeekdays.length > 0) {
      const hasReturnWeekday = candidateReturnWeekdays.some((weekday) => returnWeekdays.includes(weekday));
      if (!hasReturnWeekday) {
        reasons.push(`缺少${returnWeekdays.map((weekday) => WEEKDAY_LABELS[weekday]).join('/')}返程节奏`);
      }
    }
  }

  if (
    (intent.departureTimeOfDay === 'evening' || intent.departureTimeOfDay === 'night') &&
    !primitive.schedule.hasEveningOrNightDeparture
  ) {
    reasons.push('未识别到晚间或夜间出发');
  }

  // 标题声明由其他城市出发/往返/集散（如「郑州起止广东长隆」）对广州用户是
  // 行程错位：与本地评分的 getDeclaredDepartureCity 同一套结构化判定，
  // AI 项与本地项的约束口径保持一致。
  const declaredDepartureCity = getDeclaredDepartureCity(primitive.title);
  if (declaredDepartureCity && !declaredDepartureCity.includes(DEFAULT_DEPARTURE_CITY)) {
    reasons.push(`异地出发：${declaredDepartureCity}`);
  }

  // 目的地字段与标题声明互相矛盾（字段=广东、标题明写语料中真实存在的异地
  // 目的地，如「斯里兰卡」配「广东」）是爬虫富集错误：对泛需求用户是货不对板。
  if (corpusDestinationVocabulary?.length && primitive.destination && primitive.destination !== '其他' && destinationHintsMatchCorpus(['广东'], primitive.destination)) {
    const normalizedTitle = normalizeText(primitive.title);
    const contradictory = corpusDestinationVocabulary.find((value) =>
      value !== normalizeText(primitive.destination) &&
      !destinationHintsMatchCorpus(['广东'], value) &&
      normalizedTitle.includes(value));
    if (contradictory) {
      reasons.push(`目的地数据存疑：字段=${primitive.destination}，标题=${contradictory}`);
    }
  }

  if (intent.destinationHints?.length) {
    if (!candidateMatchesDestinationIntent(intent, primitive)) {
      reasons.push(`目的地不匹配：${intent.destinationHints.join('/')}`);
    }
  }

  const avoidMatches = primitiveMatchesAvoid(primitive, intent.avoid);
  if (avoidMatches.length > 0) {
    reasons.push(`命中需避开条件：${avoidMatches.join('/')}`);
  }

  if (hasPublicInterestNeedFromIntent(intent) && !primitiveHasPublicInterestEvidence(primitive)) {
    const contradictionLabels: string[] = [];
    if (primitiveHasUrbanLeisureEvidence(primitive)) contradictionLabels.push('城市休闲');
    if (primitiveHasLuxuryResortEvidence(primitive)) contradictionLabels.push('品质度假');
    if (contradictionLabels.length > 0) {
      reasons.push(`更像${contradictionLabels.join('和')}，不像县域乡村或公益方向`);
    }
  }

  return reasons;
}

function getMatchedDestinationHint(intent: AiTravelIntent | null, primitive: RecommendationPrimitive) {
  if (!intent?.destinationHints?.length) return '';
  if (primitiveHasConflictingTitleDestination(intent, primitive)) return '';
  const corpus = `${primitive.destination} ${primitive.title}`;
  return intent.destinationHints.find((hint) => destinationHintsMatchCorpus([hint], corpus)) || '';
}

function getMatchedDestinationHints(intent: AiTravelIntent | null, primitive: RecommendationPrimitive) {
  if (!intent?.destinationHints?.length) return [];
  if (primitiveHasConflictingTitleDestination(intent, primitive)) return [];
  const corpus = `${primitive.destination} ${primitive.title}`;
  return intent.destinationHints.filter((hint) => destinationHintsMatchCorpus([hint], corpus));
}

function rankPrimitive(
  primitive: RecommendationPrimitive,
  localItems: AiRecommendationItem[],
  localRankById?: Map<string, number>,
) {
  const localRank = localRankById
    ? (localRankById.get(primitive.id) ?? -1)
    : localItems.findIndex((item) => item.tourId === primitive.id);
  const localRankBoost = localRank >= 0 ? Math.max(0, 200 - localRank * 6) : 0;
  const nearestDeparture = primitive.schedule.departureDates[0];
  const todayTimestamp = parseDateString(getTodayInputValue())?.getTime() ?? 0;
  const nearestDepartureTimestamp = parseDateString(nearestDeparture)?.getTime() ?? 0;
  const departureLeadDays = nearestDeparture
    ? Math.max(0, Math.floor((nearestDepartureTimestamp - todayTimestamp) / 86400000))
    : null;
  const hasFutureDeparture = primitive.schedule.departureDates.length > 0;
  const departureBonus = hasFutureDeparture && nearestDeparture
    ? Math.max(0, 18 - (departureLeadDays ?? 0))
    : -36;

  return (
    localRankBoost +
    (primitive.isHot ? 16 : 0) +
    Math.min(primitive.schedule.departureDates.length, 6) * 3 +
    (primitive.schedule.hasRecurringScheduleText ? 5 : 0) +
    departureBonus +
    (primitive.rating || 0) * 2
  );
}

function getPrimitiveExperienceAtoms(primitive: RecommendationPrimitive, limit = 2) {
  // 稳定池构建时每条原语会问它两次（候选池够小则每个只问一次），
  // 而它内部要过滤/去重一堆数组。这里按原语（按 id，原语本身按 id 缓存）记住结果。
  const cacheKey = `${primitive.id}\u0000${limit}`;
  const cached = primitiveExperienceAtomsCache.get(cacheKey);
  if (cached) return cached;
  const atoms = computePrimitiveExperienceAtoms(primitive, limit);
  primitiveExperienceAtomsCache.set(cacheKey, atoms);
  return atoms;
}

function computePrimitiveExperienceAtoms(primitive: RecommendationPrimitive, limit: number) {
  const broadTerms = new Set([
    primitive.destination,
    primitive.theme,
    ...primitive.tags,
    ...THEME_KEYWORDS,
    '休闲',
    '度假',
    '广东',
  ].filter(Boolean));
  const concreteAtoms = primitive.semanticAtoms.filter((atom) =>
    !broadTerms.has(atom) &&
    !primitive.experienceCategories.includes(atom) &&
    !primitive.destination.includes(atom) &&
    !atom.includes('度假') &&
    !atom.includes('纯玩'),
  );

  if (concreteAtoms.length > 0) return concreteAtoms.slice(0, limit);

  const fallbackAtoms = uniqueStrings([
    primitive.theme,
    ...primitive.tags,
    ...primitive.highlights,
  ])
    .map(normalizeSemanticAtom)
    .filter(isUsefulSemanticAtom)
    .filter((atom) => !primitive.destination.includes(atom));

  return (fallbackAtoms.length > 0 ? fallbackAtoms : ['综合']).slice(0, limit);
}

function getReasonFactAtoms(primitive: RecommendationPrimitive) {
  return uniqueStrings([
    ...getPrimitiveExperienceAtoms(primitive, 4),
    ...primitive.semanticAtoms,
    ...primitive.highlights,
  ])
    .map(normalizeSemanticAtom)
    .filter(isUsefulSemanticAtom)
    .filter((atom) =>
      !THEME_KEYWORDS.includes(atom) &&
      atom !== primitive.theme &&
      !primitive.destination.includes(atom) &&
      !atom.includes('度假') &&
      !atom.includes('纯玩'),
    );
}

function reasonMentionsCandidateFact(reason: string, primitive: RecommendationPrimitive) {
  const normalizedReason = normalizeText(reason);
  const facts = getReasonFactAtoms(primitive);

  return facts.some((fact) => normalizedReason.includes(normalizeText(fact)));
}

function hasMetaRecommendationLanguage(reason: string) {
  return /(从标题和标签看|标题和标签|候选池|候选里|对题|命中|完整覆盖|部分命中|软语义|更值得核对|排序靠前|规则|匹配度|标签党)/.test(reason);
}

function softenAiEvidenceCaveats(reason: string) {
  return reason
    .replace(/在候选(?:里|中)没有(?:明确)?提及/g, '目前没有看到明确安排')
    .replace(/候选(?:里|中)没有(?:明确)?提及/g, '目前没有看到明确安排')
    .replace(/候选(?:里|中)未(?:明确)?提及/g, '目前没有看到明确安排')
    .replace(/候选(?:里|中)未写明/g, '目前没有看到明确安排');
}

function hasPublicInterestNeed(intent: AiTravelIntent | null, userText: string) {
  const corpus = [
    userText,
    ...(intent?.semanticFocus || []),
    ...(intent?.travelStyle || []),
    ...(intent?.mustHave || []),
  ].join(' ');
  return hasPublicInterestLanguage(corpus);
}

function primitiveHasPublicInterestEvidence(primitive: RecommendationPrimitive) {
  const corpus = [
    primitive.title,
    primitive.destination,
    primitive.theme,
    ...primitive.tags,
    ...primitive.highlights,
    ...primitive.semanticAtoms,
  ].join(' ');
  // 经验：这不是“扶贫路线词表推荐器”，只是一道事实审计。
  // 模型可以用世界知识做软语义排序，但贫困/公益/扶贫属于事实性强标签；
  // 候选没有这些证据时，文案只能说证据不足或近似替代，不能把普通目的地贴成贫困地区。
  return /(扶贫|公益|慈善|助农|乡村振兴|乡村|村|古村|瑶寨|苗寨|侗寨|壮寨|民族村|农家|田园|梯田|县|县城|山区|支教|研学)/.test(corpus);
}

function primitiveHasUrbanLeisureEvidence(primitive: RecommendationPrimitive) {
  const corpus = [
    primitive.title,
    primitive.destination,
    primitive.theme,
    ...primitive.tags,
    ...primitive.highlights,
    ...primitive.semanticAtoms,
  ].join(' ');
  return /(都市|城市|citywalk|cbd|商圈|地标|夜景|步行街|购物|外滩|陆家嘴|三里屯|太古里|烤鸭|故宫|天安门|长城|博物馆|环球影城|迪士尼)/i.test(corpus);
}

function primitiveHasLuxuryResortEvidence(primitive: RecommendationPrimitive) {
  const corpus = [
    primitive.title,
    primitive.destination,
    primitive.theme,
    ...primitive.tags,
    ...primitive.highlights,
    ...primitive.semanticAtoms,
  ].join(' ');
  return /(豪华|奢华|五星|超豪华|国际酒店|度假村|水上别墅|私享团)/.test(corpus);
}

function hasPublicInterestNeedFromIntent(intent: AiTravelIntent | null) {
  if (!intent) return false;
  return hasPublicInterestLanguage([
    ...(intent.semanticFocus || []),
    ...(intent.travelStyle || []),
    ...(intent.mustHave || []),
  ].join(' '));
}

function hasUnsupportedPublicInterestClaim(reason: string, primitive: RecommendationPrimitive) {
  if (!hasPublicInterestLanguage(reason) && !/(经济相对|较落后|较弱)/.test(reason)) {
    return false;
  }
  if (isBoundedPublicInterestStatement(reason)) return false;
  return !primitiveHasPublicInterestEvidence(primitive);
}







// 价格口活（"预算友好/符合预算"）按"便宜比无消息好"（用户 2026-10-08）不再
// 做无据拦截：卡片上价格就印在旁边，用户能自行对照，不必替模型做事实警察。

function isGenericMatchedSignal(signal: string) {
  return /^(低价|价格|便宜|班期|热门|性价比|预算|轻松|自然风光|综合|AI综合推荐|天气)$/.test(signal.trim());
}

function buildPrimitiveMatchedSignals(primitive: RecommendationPrimitive) {
  const factSignals = getReasonFactAtoms(primitive)
    .filter((atom) => atom !== '综合')
    .slice(0, 2);
  const categorySignals = primitive.experienceCategories
    .filter((category) => category !== '非跟团产品')
    .slice(0, 2);
  const priceSignal = Number.isFinite(primitive.price) && primitive.price > 0
    ? `${primitive.price}元`
    : '';
  const weatherSignal = primitive.seasonalComfortAtoms[0]
    ?.replace(/^夏季友好：/, '')
    .replace(/^高温天气需取舍：/, '取舍：')
    .replace(/^天气敏感：/, '天气：') || '';

  return uniqueStrings([
    ...factSignals,
    ...categorySignals,
    priceSignal,
    weatherSignal,
  ]).filter(Boolean).slice(0, 5);
}

function getConcreteMatchedSignals(
  signals: unknown,
  primitive: RecommendationPrimitive | undefined,
) {
  if (!primitive) return Array.isArray(signals) ? signals.map(String).slice(0, 5) : ['AI综合推荐'];

  const normalizedSignals = Array.isArray(signals)
    ? signals.map(String).map((signal) => signal.trim()).filter(Boolean).slice(0, 5)
    : [];
  const hasConcreteSignal = normalizedSignals.some((signal) => !isGenericMatchedSignal(signal));
  if (hasConcreteSignal) return normalizedSignals;

  const concreteSignals = buildPrimitiveMatchedSignals(primitive);
  return concreteSignals.length > 0 ? concreteSignals : ['AI综合推荐'];
}

function normalizeAiText(value: unknown, maxLength = 160) {
  if (typeof value !== 'string') return '';
  return stripTerminalPunctuation(value.replace(/\s+/g, ' ').trim()).slice(0, maxLength);
}

function normalizeAiTextList(value: unknown, limit = 4, maxLength = 80) {
  if (!Array.isArray(value)) return [];
  return uniqueStrings(value.map((item) => normalizeAiText(item, maxLength)).filter(Boolean)).slice(0, limit);
}

function normalizeAiSemanticNotes(value: unknown): AiRecommendationSemanticNotes | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const raw = value as {
    worldKnowledgeUse?: unknown;
    w?: unknown;
    softCriteria?: unknown;
    sc?: unknown;
    cannotAssert?: unknown;
    ca?: unknown;
    caveat?: unknown;
    cv?: unknown;
  };
  const notes: AiRecommendationSemanticNotes = {
    worldKnowledgeUse: normalizeAiText(raw.worldKnowledgeUse ?? raw.w, 180) || undefined,
    softCriteria: normalizeAiTextList(raw.softCriteria ?? raw.sc, 5, 60),
    cannotAssert: normalizeAiTextList(raw.cannotAssert ?? raw.ca, 5, 60),
    caveat: normalizeAiText(raw.caveat ?? raw.cv, 160) || undefined,
  };
  return notes.worldKnowledgeUse || notes.softCriteria.length || notes.cannotAssert.length || notes.caveat
    ? notes
    : undefined;
}

function normalizeAiClarification(value: unknown) {
  if (!value || typeof value !== 'object') return undefined;
  const raw = value as { question?: unknown; reason?: unknown; options?: unknown };
  const question = normalizeAiText(raw.question, 120);
  if (!question) return undefined;
  const options = normalizeAiTextList(raw.options, 4, 32);
  return {
    question,
    reason: normalizeAiText(raw.reason, 120) || undefined,
    options: options.length > 0 ? options : undefined,
  };
}

function hasInternalRecommendationLanguage(text: string) {
  return /(?:\batoms?\b|semanticAtoms|matchStatus|soft_conflict|候选原语|软语义判断|无法判断某候选|不能断言某候选|atoms\s*中|cats\s*判断)/i.test(text);
}

function buildSemanticNotesLead(
  notes: AiRecommendationSemanticNotes | undefined,
  intent: AiTravelIntent | null,
  userText: string,
  options: { allowPublicInterest: boolean },
) {
  void intent;
  void userText;
  void options;
  if (!notes) return '';

  // 只透传模型自己写的 caveat，不再补本地固定话术：没有模型文本就保持安静。
  const visibleCaveat = normalizeAiText(notes.caveat, 80);
  if (
    visibleCaveat &&
    !hasInternalRecommendationLanguage(visibleCaveat) &&
    /(近似|替代|未标注|没有明确|无法精准|不完全)/.test(visibleCaveat)
  ) {
    return `说明：${stripTerminalPunctuation(visibleCaveat)}。`;
  }

  return '';
}

function isMeaningfulSemanticBoundary(text: string) {
  const normalized = stripTerminalPunctuation(text).replace(/\s+/g, '');
  if (!normalized) return false;
  return !/^(无|暂无|没有|无特殊边界|无明显边界|无额外边界|无特别边界)$/u.test(normalized);
}

function isBoundedPublicInterestStatement(text: string) {
  return /(候选|原文|显式|证据|没有|未标注|不能|不可|不等于|近似|替代|只能|无法断言)/.test(text);
}

function buildItemSemanticReason(
  item: AiRecommendationItem,
  primitive: RecommendationPrimitive,
  options: { allowPublicInterest: boolean; userText?: string },
) {
  const semanticFit = normalizeAiText(item.semanticFit, 140);
  const semanticBoundary = normalizeAiText(item.semanticBoundary, 120);
  const boundary = isMeaningfulSemanticBoundary(semanticBoundary) ? semanticBoundary : '';
  const parts = uniqueStrings([semanticFit, boundary]).filter(Boolean);
  if (parts.length === 0) return '';

  // semanticFit and semanticBoundary are two different model judgements.  Validate
  // them together first, but do not discard a useful fit merely because an optional
  // caveat contains a weak/ambiguous claim.  The model's own fit is the best source
  // of destination/world-knowledge context; the local fallback should be last resort.
  const text = parts.join('；');
  if (
    !hasUnallowedPublicInterestLanguage(text, options) &&
    !hasUnsupportedPublicInterestClaim(text, primitive)
  ) {
    return text;
  }

  if (
    semanticFit &&
    !hasUnallowedPublicInterestLanguage(semanticFit, options) &&
    !hasUnsupportedPublicInterestClaim(semanticFit, primitive)
  ) {
    const safeBoundary = boundary &&
      !hasUnallowedPublicInterestLanguage(boundary, options) &&
      !hasUnsupportedPublicInterestClaim(boundary, primitive) &&
      /(未确认|未标注|没有证据|暂无证据|资料未提|资料没有|需核实|待核实|需要[^。；]{0,8}确认|无法确认|不能确认|不确定|未知|缺少|通常|更可能|值得优先查|我会优先查|适合先查|一般会|常见于|大概率)/.test(boundary)
      ? boundary
      : '';
    return [semanticFit, safeBoundary].filter(Boolean).join('；');
  }

  return '';
}

function reasonAddressesUserNeed(
  reason: string,
  primitive: RecommendationPrimitive,
  userText: string | undefined,
) {
  const requestedTerms = getCoverageTermsForQuality(userText);
  if (requestedTerms.length < 2) return true;

  const normalizedReason = normalizeText(reason);
  const mentionedTerms = requestedTerms.filter((term) =>
    getCoverageTermAliases(term).some((alias) => normalizedReason.includes(normalizeText(alias))),
  );
  if (mentionedTerms.length === 0) return false;
  if (mentionedTerms.length === requestedTerms.length) return true;

  const missingTerms = requestedTerms.filter((term) => !mentionedTerms.includes(term));
  const acknowledgesGap = /(未确认|未标注|没有证据|暂无证据|资料未提|资料没有|没有明确|暂无明确安排|需核实|待核实|无法确认|不能确认|不确定|未知|缺少|通常|更可能|值得优先查|我会优先查|适合先查|一般会|常见于|大概率)/.test(reason);
  if (!acknowledgesGap) return false;

  // 只允许把候选确实覆盖的条件写成“已满足”；缺口必须显式保留。
  return missingTerms.length > 0 && mentionedTerms.some((term) =>
    getPrimitiveCoverageScore(primitive, [term]) > 0,
  );
}

function getConcreteAiReason(reason: unknown, primitive: RecommendationPrimitive | undefined) {
  const trimmed = typeof reason === 'string' ? reason.trim() : '';
  if (!primitive) return trimmed;
  const softened = softenAiEvidenceCaveats(trimmed);
  // 用户可见文案一律由模型生成（仓库 AGENTS.md 红线）。展示策略是
  // "便宜比无消息好"（用户 2026-10-08）：复读标题残句等输出瑕疵照常展示，
  // 不再整句枪毙成纯事实卡；唯一继续拦的是无证据的公益/贫困事实断言——
  // 那是事实错误不是文风问题，普通线路不能被贴成扶贫地区。
  if (softened && hasUnsupportedPublicInterestClaim(softened, primitive)) {
    return '';
  }
  return softened;
}

function getDiversityGroupKey(primitive: RecommendationPrimitive) {
  const destination = primitive.destination || '其他';
  const dayBucket = primitive.tripDays >= 4 ? '4天+' : `${primitive.tripDays}天`;
  const categories = primitive.experienceCategories.length > 0
    ? primitive.experienceCategories.filter((category) => category !== '美食体验').slice(0, 2)
    : [];
  const atoms = categories.length > 0 ? categories : getPrimitiveExperienceAtoms(primitive, 2);
  const style = atoms.length > 0
    ? atoms.join('/')
    : primitive.theme || primitive.tags[0] || primitive.highlights[0] || '综合';
  return `${destination}｜${dayBucket}｜${style}`;
}

function selectDiversePrimitives(
  primitives: RecommendationPrimitive[],
  limit: number,
  localItems: AiRecommendationItem[],
) {
  if (primitives.length <= limit) return primitives;

  // rankPrimitive 为每条原语做一次 O(n) 的 localItems.findIndex，而排序比较器会
  // 把每个元素重复比很多次——直接放进比较器是 O(n²·log n)，6k 条候选实测 ~60ms
  // 全压在点击那一帧。这里先按 id 建索引、每条只算一次。
  const localRankById = new Map<string, number>();
  localItems.forEach((item, index) => {
    if (!localRankById.has(item.tourId)) localRankById.set(item.tourId, index);
  });
  const rankById = new Map<string, number>();
  for (const primitive of primitives) {
    rankById.set(primitive.id, rankPrimitive(primitive, localItems, localRankById));
  }
  const rankOf = (primitive: RecommendationPrimitive) => rankById.get(primitive.id) ?? 0;

  const ranked = [...primitives].sort((a, b) => rankOf(b) - rankOf(a));
  const groups = new Map<string, RecommendationPrimitive[]>();

  for (const primitive of ranked) {
    const key = getDiversityGroupKey(primitive);
    const group = groups.get(key) || [];
    group.push(primitive);
    groups.set(key, group);
  }

  const groupEntries = [...groups.entries()].sort(([, a], [, b]) =>
    rankOf(b[0]) - rankOf(a[0]),
  );
  const selected: RecommendationPrimitive[] = [];
  const selectedIds = new Set<string>();
  let round = 0;

  while (selected.length < limit) {
    let added = false;
    for (const [, group] of groupEntries) {
      const next = group[round];
      if (!next || selectedIds.has(next.id)) continue;
      selected.push(next);
      selectedIds.add(next.id);
      added = true;
      if (selected.length >= limit) break;
    }
    if (!added) break;
    round += 1;
  }

  for (const primitive of ranked) {
    if (selected.length >= limit) break;
    if (selectedIds.has(primitive.id)) continue;
    selected.push(primitive);
    selectedIds.add(primitive.id);
  }

  return selected.sort((a, b) => rankOf(b) - rankOf(a));
}

function getPricePercentile(price: number, sortedPrices: number[]) {
  if (!Number.isFinite(price) || price <= 0 || sortedPrices.length === 0) return null;
  const cheaperOrEqualCount = sortedPrices.filter((value) => value <= price).length;
  return Math.round((cheaperOrEqualCount / sortedPrices.length) * 100);
}

function getPriceBandKey(price: number, sortedPrices: number[]) {
  const percentileValue = getPricePercentile(price, sortedPrices);
  if (percentileValue === null) return 'unknown';
  if (percentileValue <= 30) return 'lower';
  if (percentileValue <= 70) return 'middle';
  return 'upper';
}

function selectPriceBandRepresentatives(
  primitives: RecommendationPrimitive[],
  limit: number,
  sortedPrices: number[],
  localItems: AiRecommendationItem[],
  context?: RecommendationContext,
) {
  if (limit <= 0 || primitives.length === 0) return [];
  const selected: RecommendationPrimitive[] = [];
  const selectedIds = new Set<string>();
  const groups = new Map<string, RecommendationPrimitive[]>();

  for (const primitive of primitives) {
    const key = getPriceBandKey(primitive.price, sortedPrices);
    const group = groups.get(key) || [];
    group.push(primitive);
    groups.set(key, group);
  }

  const coverageTerms = extractCandidateCoverageTerms(context?.userText);
  // rankPrimitive 对每条原语要做一次 O(n) 的 localItems.findIndex，覆盖分也要重算
  // 一串语料匹配；放进排序比较器就是 O(n log n) 次重复计算（实测占重点层的一大半）。
  // 这里先按 id 建索引，每条原语只落一次，比较器只读表。
  const localRankById = new Map<string, number>();
  localItems.forEach((item, index) => {
    if (!localRankById.has(item.tourId)) localRankById.set(item.tourId, index);
  });
  const rankById = new Map<string, number>();
  const coverageById = new Map<string, number>();
  for (const primitive of primitives) {
    rankById.set(primitive.id, rankPrimitive(primitive, localItems, localRankById));
    coverageById.set(primitive.id, getPrimitiveCoverageScore(primitive, coverageTerms));
  }
  const rankOf = (primitive: RecommendationPrimitive) => rankById.get(primitive.id) ?? 0;
  const coverageOf = (primitive: RecommendationPrimitive) => coverageById.get(primitive.id) ?? 0;

  const groupEntries = [...groups.values()]
    .map((group) => group.sort((a, b) => coverageOf(b) - coverageOf(a) || rankOf(b) - rankOf(a)))
    .sort((a, b) => coverageOf(b[0]) - coverageOf(a[0]) || rankOf(b[0]) - rankOf(a[0]));
  for (const group of groupEntries) {
    if (selected.length >= limit) break;
    const next = group.find((primitive) => !selectedIds.has(primitive.id));
    if (!next) continue;
    selected.push(next);
    selectedIds.add(next.id);
  }

  for (const primitive of primitives) {
    if (selected.length >= limit) break;
    if (selectedIds.has(primitive.id)) continue;
    selected.push(primitive);
    selectedIds.add(primitive.id);
  }

  return selected.sort((a, b) => coverageOf(b) - coverageOf(a) || rankOf(b) - rankOf(a));
}

function annotateCandidatePrimitive(
  primitive: RecommendationPrimitive,
  intent: AiTravelIntent | null,
  sortedPrices: number[],
  matchStatus: CandidateAuditPrimitive['matchStatus'],
  coverageTerms: string[] = [],
) {
  const userTermHits = coverageTerms.filter((term) => getPrimitiveCoverageScore(primitive, [term]) > 0);
  return {
    ...primitive,
    matchStatus,
    // 始终携带键：序列化器按列读取；具体数值由 focus 层按分类头规格覆写
    suitabilityGrade: undefined as number | undefined,
    routeGroup: getDiversityGroupKey(primitive),
    conflictReasons: getPrimitiveConflictReasons(intent, primitive),
    userTermHits,
    userTermCoverage: coverageTerms.length > 0
      ? Math.round((userTermHits.length / coverageTerms.length) * 100)
      : 0,
    priceContext: {
      poolPercentile: getPricePercentile(primitive.price, sortedPrices),
      poolBand: getPriceBandKey(primitive.price, sortedPrices),
      pricePerDay: primitive.tripDays > 0 ? Math.round(primitive.price / primitive.tripDays) : null,
    },
  } satisfies CandidateAuditPrimitive;
}

// 需求关系建模：体验词项之间的 AND/OR 由语法连词判定，语义完全来自既有概念
// 桥（extractCandidateCoverageTerms + canonicalizeCoverageTerm），零新增词表。
// 默认并列即 AND（"有山有海"两个都要）；出现 OR 连词（或/还是/要么）时全部
// 体验词合并为一个"任一即可"的需求（"温泉或者海边都行"）。预算/天数/上车点
// 等修饰词不是体验需求，走各自的结构化解析器，不进本规格——它们在排序里
// 属于偏好层，永远不能反超需求覆盖层（见 getDemandSatisfiedCount）。
interface ExperienceDemand {
  terms: string[];
  relation: 'and' | 'or';
}

function buildExperienceDemandSpec(text: string | undefined, avoidHints: string[] = []): ExperienceDemand[] {
  if (!text) return [];
  const normalizedText = normalizeText(text);
  // 回避剥离在函数内部闭环（不依赖调用方传入）：终排纪律层曾因重建需求时
  // 没传回避词，把「不爬山不徒步」重建成正向需求 [户外徒步]——回避主题
  // 一旦入池会被字典序顶层键顶到榜首。
  const mergedAvoidHints = uniqueStrings([
    ...collectAvoidHints(normalizedText),
    ...collectLiteralAvoidHints(normalizedText),
    ...avoidHints.map((hint) => normalizeText(hint)),
  ]).filter(Boolean);
  const demandText = mergedAvoidHints.reduce(
    (stripped, hint) => stripped.split(normalizeText(hint)).join(' '),
    normalizedText,
  );
  const avoidLabels = new Set(
    mergedAvoidHints
      .map((hint) => canonicalizeCoverageTerm(normalizeText(hint)))
      .filter(Boolean),
  );
  // 只认概念组标签：提取器带出的非概念残渣（便宜/旅游/就免了）不是体验需求，
  // 它们由预算/天数解析器各自负责；被回避的概念组标签一并剥离（「避开爬山」
  // 的归一标签是户外徒步，别名回流路径与 executeAiSearchRounds 同一堵法）。
  const terms = uniqueStrings(
    extractCandidateCoverageTerms(demandText)
      .map(canonicalizeCoverageTerm)
      .filter((term) =>
        COVERAGE_TERM_GROUPS.some((group) => group.label === term) &&
        !avoidLabels.has(term)),
  );
  if (terms.length === 0) return [];
  const hasOrRelation = terms.length > 1 && /或|还是|要么|任选|其中之一/.test(demandText);
  return hasOrRelation
    ? [{ terms, relation: 'or' }]
    : terms.map((term) => ({ terms: [term], relation: 'and' as const }));
}

// 需求满足数 = 被候选覆盖的体验需求个数。AND 需求要求词项全覆盖，OR 需求
// 任一命中即满足——这是字典序排序的顶层键：核心体验覆盖是正确性约束，
// 价格/天数/热度等偏好信号只能在覆盖相同的候选之间分高下。
// mode：classifier 规格吃结构化档案（experienceCategories，富集期的分类
// 产物）；lexical fallback 才做语料扫描。
function getDemandSatisfiedCount(
  demands: ExperienceDemand[],
  primitive: RecommendationPrimitive,
  mode: 'lexical' | 'profile' = 'lexical',
) {
  if (demands.length === 0) return 0;
  return demands.reduce((count, demand) => {
    const coveredTerms = demand.terms.filter((term) =>
      mode === 'profile'
        ? primitive.experienceCategories.includes(term)
        : getPrimitiveCoverageScore(primitive, [term]) > 0,
    ).length;
    const satisfied = demand.relation === 'or' ? coveredTerms > 0 : coveredTerms === demand.terms.length;
    return count + (satisfied ? 1 : 0);
  }, 0);
}

// 交通形态偏好（封闭集解析）：「高铁出行」「坐邮轮」进偏好层打分。被回避
// 的形态（不坐飞机→avoidHints）不进偏好——回避语义由 avoid 通道负责。
const TRANSPORT_FORM_PATTERN = /高铁|动车|火车|飞机|大巴|邮轮|游轮|轮船/g;

function parseTransportHints(text: string, avoidHints: string[]) {
  const demandText = avoidHints.reduce(
    (stripped, hint) => stripped.split(normalizeText(hint)).join(' '),
    text,
  );
  return uniqueStrings((demandText.match(TRANSPORT_FORM_PATTERN) ?? []))
    .filter((hint) => !avoidHints.includes(hint));
}

// ============ 适配档位：原语语义的可排序整合权重 ============
// 不是加权和：各维度（需求满足→约束方向→质量红旗→贴窗）之间不可互相收买
// （「便宜的沙滩」里价格不能收买主题），因此整合权重是字典序键的**序数编码**
// ——一个整数，它的数值序恒等于分层元组的字典序。可排序、可比较、可解码回
// 语义（档位越高=需求满足越多→约束越合→无红旗），但不存在可调的自由权重；
// 每个字段的"位宽"由该字段的取值范围机械决定，调范围即调位宽。
// 该整数作为事实随候选喂给推荐 AI：同档内模型自由裁量，跨档按档位排序并能
// 解码出原因（"满足全部需求、预算内、无红旗"）。
const SUITABILITY_FIT_RADIX = 4; // 约束方向 0..3（天数+预算+节奏最多 3 项）
const SUITABILITY_NEAR_RADIX = 2; // 贴窗 0/1
const SUITABILITY_QUALITY_RADIX = 2; // 质量 0/1

function encodeSuitabilityGrade(input: {
  demandCoverage: number;
  constraintFit: number;
  constraintNear: number;
  qualityClean: boolean;
}) {
  const coverage = Math.max(0, Math.min(6, Math.round(input.demandCoverage)));
  const fit = Math.max(0, Math.min(SUITABILITY_FIT_RADIX - 1, Math.round(input.constraintFit)));
  const near = input.constraintNear > 0 ? 1 : 0;
  const clean = input.qualityClean ? 1 : 0;
  return ((coverage * SUITABILITY_FIT_RADIX + fit) * SUITABILITY_NEAR_RADIX + near) * SUITABILITY_QUALITY_RADIX + clean;
}

function decodeSuitabilityGrade(grade: number) {
  const clean = grade % SUITABILITY_QUALITY_RADIX === 1;
  const rest = Math.floor(grade / SUITABILITY_QUALITY_RADIX);
  const near = rest % SUITABILITY_NEAR_RADIX;
  const coverage = Math.floor(rest / (SUITABILITY_NEAR_RADIX * SUITABILITY_FIT_RADIX));
  const fit = Math.floor(rest / SUITABILITY_NEAR_RADIX) % SUITABILITY_FIT_RADIX;
  return { demandCoverage: coverage, constraintFit: fit, constraintNear: near, qualityClean: clean };
}

// ============ 需求分类头：原语归类主路径 ============
// 体验需求只允许落在封闭原语集（概念组标签）上。用户原话 → 原语规格由模型
// 分类调用完成；词面解析（buildExperienceDemandSpec）降级为无 AI 时的
// fallback，不再是主路径。金额/天数/出发时段是结构化解析（数字/日期），
// 不属于词面匹配，走各自的解析器。

const EXPERIENCE_PRIMITIVE_LABELS = COVERAGE_TERM_GROUPS.map((group) => group.label);

interface ClassifiedDemandSpec {
  demands: ExperienceDemand[];
  avoid: string[];
  /** B6 目的地归一：模型知识把区域词展开成具体目的地（潮汕→潮州/汕头） */
  destinations?: string[];
  source: 'classifier' | 'lexical';
}

// 校验与归一（纯函数，可离线单测）：模型输出只允许封闭原语集内的标签，
// 关系归一为 and|or，空 demand 丢弃，avoid 同样收敛到原语集。
function normalizeClassifiedDemandSpec(raw: unknown): ClassifiedDemandSpec | null {
  if (!raw || typeof raw !== 'object') return null;
  const labelSet = new Set(EXPERIENCE_PRIMITIVE_LABELS);
  const rawDemands = (raw as { demands?: unknown }).demands;
  const demands: ExperienceDemand[] = [];
  for (const item of (Array.isArray(rawDemands) ? rawDemands : []).slice(0, 8)) {
    if (!item || typeof item !== 'object') continue;
    // 模型输出字段名会漂移（terms/themes 同义）：两个键都接受，防止
    // 归一层静默丢弃全部 demand——那会让适配档位与覆盖纪律整层失效。
    const rawTerms = (item as { terms?: unknown; themes?: unknown }).terms
      ?? (item as { themes?: unknown }).themes;
    const terms = uniqueStrings(
      (Array.isArray(rawTerms) ? rawTerms : [])
        .filter((value): value is string => typeof value === 'string')
        .map((value) => value.trim())
        .filter((value) => labelSet.has(value)),
    );
    if (terms.length === 0) continue;
    demands.push({
      terms,
      relation: (item as { relation?: unknown }).relation === 'or' ? 'or' : 'and',
    });
  }
  const rawAvoid = (raw as { avoid?: unknown }).avoid;
  const avoid = uniqueStrings(
    (Array.isArray(rawAvoid) ? rawAvoid : [])
      .filter((value): value is string => typeof value === 'string')
      .map((value) => value.trim())
      .filter((value) => labelSet.has(value)),
  );
  const rawDestinations = (raw as { destinations?: unknown }).destinations;
  const destinations = uniqueStrings(
    (Array.isArray(rawDestinations) ? rawDestinations : [])
      .filter((value): value is string => typeof value === 'string')
      .map((value) => value.trim())
      .filter((value) => /^[\u4e00-\u9fa5]{2,6}$/.test(value)),
  ).slice(0, 6);
  if (demands.length === 0 && avoid.length === 0 && destinations.length === 0) return null;
  return {
    demands,
    avoid,
    ...(destinations.length > 0 ? { destinations } : {}),
    source: 'classifier',
  };
}

// 分类头 + 检索规划合并成一次调用的结果。
// 两次调用原本串行：分类头 4.5s（prompt 仅 344 token，几乎全是网络往返的
// 固定开销），检索规划再 2.9s。合并后省掉其中一次完整往返，且两条产物
// 各自的下游语义不变（spec 只喂覆盖/门控，queries 只喂本地检索）。
interface ClassifiedIntentPayload {
  spec: ClassifiedDemandSpec | null;
  queries: string[];
  understanding: string;
  // Missing/invalid means lexical degradation; none explicitly clears, unchanged inherits.
  pricePreference?: 'low' | 'premium' | 'none' | 'unchanged';
}

// 候选池总览（目的地/主题/来源/价格区间 top-N）：给合并调用的检索规划段用。
type CorpusOverview = ReturnType<typeof buildCandidateCorpusOverview>;

function buildCandidateCorpusOverview(candidatePool: AiRecommendationCandidate[]) {
  const destinationCounts = new Map<string, number>();
  const themeCounts = new Map<string, number>();
  const sourceCounts = new Map<string, number>();
  let priceMin = Number.POSITIVE_INFINITY;
  let priceMax = 0;
  let daysMin = Number.POSITIVE_INFINITY;
  let daysMax = 0;

  for (const tour of candidatePool) {
    const destination = String(tour.destination || '').trim();
    if (destination) destinationCounts.set(destination, (destinationCounts.get(destination) || 0) + 1);
    const theme = String(tour.theme || '').trim();
    if (theme) themeCounts.set(theme, (themeCounts.get(theme) || 0) + 1);
    const source = String(tour.source || '').trim();
    if (source) sourceCounts.set(source, (sourceCounts.get(source) || 0) + 1);
    if (Number.isFinite(tour.price) && tour.price > 0) {
      priceMin = Math.min(priceMin, tour.price);
      priceMax = Math.max(priceMax, tour.price);
    }
    if (Number.isFinite(tour.duration) && tour.duration > 0) {
      daysMin = Math.min(daysMin, tour.duration);
      daysMax = Math.max(daysMax, tour.duration);
    }
  }

  const top = (map: Map<string, number>, limit: number) =>
    [...map.entries()].sort((left, right) => right[1] - left[1]).slice(0, limit);

  return {
    total: candidatePool.length,
    destinations: top(destinationCounts, 24).map(([name, count]) => `${name}(${count})`),
    themes: top(themeCounts, 12).map(([name, count]) => `${name}(${count})`),
    sources: top(sourceCounts, 8).map(([name, count]) => `${name}(${count})`),
    priceRange: Number.isFinite(priceMin) ? `${Math.round(priceMin)}-${Math.round(priceMax)}元` : '未知',
    daysRange: Number.isFinite(daysMin) ? `${daysMin}-${daysMax}天` : '未知',
  };
}

async function classifyExperienceDemandSpec(params: {
  configs: AiProviderConfig[];
  userText: string;
  previousDemands?: ExperienceDemand[];
  previousPricePreference?: AiTravelIntent['budgetPriority'];
  // 带上候选池总览时，同一次调用顺带产出多轮检索式（合并调用的主路径）。
  corpusOverview?: CorpusOverview;
  // 不参与"是否值得解析"的门控，只用于在缺少 queries 时判定降级。
  expectQueries?: boolean;
  // 取消信号：面板放弃本轮时掐断底层 fetch，不再白跑一次模型往返。
  signal?: AbortSignal;
}): Promise<ClassifiedIntentPayload> {
  const includeQueries = Boolean(params.corpusOverview) && Boolean(params.expectQueries);
  const messages: AiPlanningCallMessages = [
    {
      role: 'system',
      content: [
        '你是旅行需求分类头。把用户的一句旅行需求分类到封闭的体验原语集上，只输出严格 JSON，不要解释。',
        `原语集（只能使用这些标签，不得发明新标签）：${EXPERIENCE_PRIMITIVE_LABELS.join('、')}。`,
        '规则：',
        '- 每个被点名的体验主题归到对应原语；并列默认各自独立一条 demand（relation="and"）。',
        '- 「或/或者/都行/任选」连接的主题合并为一条 demand（relation="or"）。',
        '- 「不要/不想/避开/免了/没有…也行」的主题放进 avoid（原语标签）。',
        '- 数字金额、天数、出发时段、上车点由其他结构化约束处理，不输出；不得从价格偏好推算数字预算。',
        '- 必须输出 pricePreference：low（倾向降低花费）、premium（明确优先高端品质/愿意多花）、none（本轮明确不再按价格取舍，清除旧偏好）、unchanged（本轮没改变价格偏好，沿用上一轮）。根据本轮语义而非固定词面判断，不要把没有提价钱等同于明确清除。',
        '- 例如「比上轮节省开支」是 low；「现在不必顾价格」是 none 而不是 premium；只补充目的地/天数是 unchanged。旧偏好仅供理解上下文，本轮明确修改优先。',
        '- 目的地输出到 destinations 字段：用户点名单一城市直接照抄；区域词/复合词用你的世界知识展开成具体城市/目的地（潮汕→潮州、汕头；东北→哈尔滨、雪乡；珠三角→广州、深圳、珠海）。无法展开时输出用户原词。',
        '- 「周边/附近/周围」是相对出发地的区域词：平台默认出发地是广州，应展开为广东省内（如广州、从化、清远、惠州、深圳、珠海、江门、肇庆、河源、阳江），不要展开成周边国家或远程出境；用户明说别的出发地时才按那个城市展开。',
        '- 完整输出必须包含 demands、avoid、destinations、pricePreference、queries（不需要检索式时为 []）；没有体验/目的地时这三个数组为空，仍须输出价格规格。',
        ...(includeQueries
          ? [
              '',
              '另需产出 1-3 条"检索式"，用于在一个固定的候选线路池里做关键词检索（queries 字段）。',
              '检索式是给本地检索器的中文短语，每条聚焦一个不同角度（如不同目的地组合、不同玩法主题、宽窄不同的价格档），不要重复同一个角度。',
              '检索式必须守住需求里点名过的体验主题：用户明确要某类体验（如海边沙滩）时，不得产出用户没提主题的检索式（如温泉、城市观光、亲子）；差异化只靠目的地组合、价格档、天数、交通这些角度实现。',
              '只有需求本身没点名体验主题、或点名了多个主题时，才允许每条检索式各占一个不同主题。',
              '候选池有限时，宁可宽一点也不要全部挤在同一组热门词上；第二条、第三条检索式应覆盖第一条可能漏掉但同样符合需求的选项。',
              'understanding 字段写一句中文需求理解。',
              '完整输出形状：{"demands":[],"avoid":[],"destinations":[],"pricePreference":"unchanged","understanding":"...","queries":["检索式1","检索式2"]}',
            ]
          : []),
      ].join('\n'),
    },
    {
      role: 'user',
      content: JSON.stringify({
        q: params.userText,
        previousPricePreference: params.previousPricePreference ?? null,
        ...(includeQueries && params.corpusOverview ? { corpus: params.corpusOverview } : {}),
      }),
    },
  ];
  // 追问槽位规则：带上轮需求规格时追加一条 user 消息，教模型区分
  // 放弃/替换（旧主题入 avoid）、追加（新旧并存）、纯约束补充（沿用旧 demand）。
  // 追问槽位判定（追问即换焦点）：本轮点名的新主题 = demands；上一轮主题
  // 本轮未再点名 → 移入 avoid（用户换焦点了）；明确「也要/都行」才保留。
  // 角色用 system：规则 + few-shot 示例放系统位，遵从度更高。
  if (params.previousDemands?.length) {
    messages.push({
      role: 'system',
      content: `追问槽位判定（输出必须符合）。上一轮需求：${JSON.stringify(params.previousDemands)}。
规则：本轮原话点名的新主题 = demands；上一轮主题若本轮原话未再次点名 → 移入 avoid（用户换焦点了）；本轮原话明确说「也要/都行/并且」连同上一轮某主题 → 该主题保留为 demand；本轮明确表达回避的主题 → avoid。
示例：上一轮[温泉泡汤]，本轮「算了还是去海边吧」→ demands=[海边沙滩]，avoid=[温泉泡汤]。
示例：上一轮[温泉泡汤]，本轮「海岛潜水和温泉都要」→ demands=[海边沙滩,温泉泡汤]，avoid=[]。
示例：上一轮[温泉泡汤]，本轮「预算压到800」→ demands=[温泉泡汤]，avoid=[]。`,
    });
  }
  try {
    const aiCall = await callAiApi({
      configs: params.configs,
      messages: messages as ReturnType<typeof buildAiMessages>,
      // 合并后要同时容纳 demands/destinations/understanding 与 1-3 条检索式，
      // 300 的旧预算对带 queries 的调用是确定性截断（finish_reason=length
      // 会整轮判失败），给到 800。不带 queries 时退回 300，不浪费预算。
      maxTokens: includeQueries ? 800 : 300,
      schema: 'search-plan',
      ...(params.signal ? { signal: params.signal } : {}),
      // 分类头是链路里的可选步骤：拿不到结果就退回词面 fallback，主链路照常走。
      // 但它原先和主调用共用同一套超时预算（前台 75s / 流式 180s），
      // 网关抖动时用户要白等一分钟才看到第一次降级——可选步骤不该占主调用的预算。
      // 给一个明显更短的上限：超时按失败处理，直接降到 fallback 继续往下走。
      timeoutMs: AI_CLASSIFIER_TIMEOUT_MS,
    }) as AiSearchCallResult;
    const spec = normalizeClassifiedDemandSpec(aiCall.parsed);
    const parsed = aiCall.parsed as { queries?: unknown; understanding?: unknown; pricePreference?: unknown } | null;
    const queries = Array.isArray(parsed?.queries)
      ? parsed.queries
        .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
        .map((item) => item.trim())
        .slice(0, 3)
      : [];
    return {
      spec,
      queries,
      understanding: typeof parsed?.understanding === 'string' ? parsed.understanding : '',
      ...(['low', 'premium', 'none', 'unchanged'].includes(String(parsed?.pricePreference))
        ? { pricePreference: parsed!.pricePreference as ClassifiedIntentPayload['pricePreference'] }
        : {}),
    };
  } catch {
    // 分类头失败不阻断主链路：调用方退回词面 fallback。
    return { spec: null, queries: [], understanding: '' };
  }
}

function extractCandidateCoverageTerms(text: string | undefined) {
  if (!text) return [];
  const normalized = text
      .toLowerCase()
      .replace(/[^\p{Script=Han}a-z0-9]+/gu, ' ');
  const rawTokens = normalized
    // 黏连句式的语法停用词（有/也/又/想/去/看/玩）也参与切分："有山有海"
    // "想看山也想看海"此前整串成残渣，山/海概念全部丢失。这是语法层规则，
    // 与领域词表无关；切出的单字（山/海）能否保留由概念归一判定（见下）。
    .split(/(?:\s+|同时|都要|都得|都想|兼具|兼有|都有|既|又|带有|含有|包含|包括|以及|或者|和|与|及|或|的|旅行团|旅游团|线路|跟团|推荐|帮我|帮忙|想要|想|要|找|看|有|也|去|玩)+/gu)
    // “河源旅游”这类目的地+活动粘连词会把整串当检索词，语料里却几乎不会
    // 出现连续的“河源旅游”，导致目的地候选全部漏配——剥掉活动后缀再匹配。
    .map((token) => (token.length > 2 ? token.replace(/(?:旅游|旅行)$/u, '') : token));
  const lexicalTerms = rawTokens
    .map(canonicalizeCoverageTerm)
    .filter((term) => {
      if (term.length >= 2 && term.length <= 12) return true;
      // 单字只有在归一成概念组标签时才保留（山→森林山水、海→海边沙滩），
      // 语法切碎的残渣（拥/带）自然淘汰。
      return term.length === 1 &&
        COVERAGE_TERM_GROUPS.some((group) => group.label === term);
    });

  const aliasPathTerms = collectCoverageTermsFromAliases(normalized);
  // 共享别名吸附：某组仅靠"是更具体概念组标签子串"的别名命中（「清凉」⊂
  // 玩水清凉标签 → 森林山水），且文本里没有该组的专属别名/标签/归一单字时，
  // 被更具体概念吸附而剔除——语法切词的残渣不得把第二主题偷进需求规格。
  // 注意方向性：AI 路径别名超集平拷的共享（沙滩∈玩水清凉超集）不触发吸附，
  // 那是有意的滨水语义；只有标签子串关系才代表"更具体的概念"。
  const terms = uniqueStrings([...aliasPathTerms, ...lexicalTerms]).filter((term) => {
    const group = COVERAGE_TERM_GROUPS.find((candidate) => candidate.label === term);
    if (!group) return true;
    if (normalized.includes(normalizeText(term))) return true;
    const hasExclusiveAlias = group.aliases.some((alias) =>
      !COVERAGE_TERM_GROUPS.some((other) =>
        other !== group && other.label.includes(alias)) &&
      normalized.includes(normalizeText(alias)));
    if (hasExclusiveAlias) return true;
    // 单字归一（山→森林山水、海→海边沙滩）与整词命中（token===标签）是
    // 专属证据；仅靠共享别名片段（"水清凉一下"经「清凉」）命中则吸附。
    return rawTokens.some((token) => {
      const normalizedToken = normalizeText(token);
      return (token.length === 1 || normalizedToken === normalizeText(term)) &&
        canonicalizeCoverageTerm(normalizedToken) === term;
    });
  });

  return terms
    .filter((term) => !/(?:^|[\s\d])(预算|价格|费用|花费|人均|性价比|划算|实惠|经济|以内|以下|以上|左右|元|块|rmb|人民币|\d)/i.test(term))
    .slice(0, 12);
}

// 体验别名命中护栏：命中位置紧邻场所/器物后缀（「邮轮母港」「潜水艇C-56」）
// 时，该词是地点/器物名的修饰成分，不是体验本体——多次出现时任一次非场所
// 命中即算证据。
const EXPERIENCE_ALIAS_VENUE_SUFFIXES = ['母港', '码头', '机场', '车站', '艇', '馆'];

function corpusHasExperienceAliasHit(corpus: string, alias: string) {
  if (!alias) return false;
  let from = 0;
  while (true) {
    const index = corpus.indexOf(alias, from);
    if (index === -1) return false;
    const after = corpus.slice(index + alias.length, index + alias.length + 2);
    if (!EXPERIENCE_ALIAS_VENUE_SUFFIXES.some((suffix) => after.startsWith(suffix))) return true;
    from = index + 1;
  }
}

// 覆盖证据语料只由原语自身字段决定：原先每次打分都要重新拼串 + normalizeText，
// 而它在多轮检索里对全池每条原语要跑十几次（实测占点击后本地耗时的两成）。
const coverageEvidenceCorpusCache = new Map<string, string>();
const canonicalCoverageTermCache = new Map<string, string>();
const coverageGroupEvidenceCache = new Map<string, { multiCharAliases: string[]; places: string[] }>();

function getCoverageGroupEvidence(group: { label: string; aliases: readonly string[]; places?: readonly string[] }) {
  const cached = coverageGroupEvidenceCache.get(group.label);
  if (cached) return cached;
  const evidence = {
    multiCharAliases: group.aliases
      .map((alias) => normalizeText(alias))
      .filter((alias) => alias.length > 1),
    places: (group.places ?? []).map((place) => normalizeText(place)),
  };
  coverageGroupEvidenceCache.set(group.label, evidence);
  return evidence;
}

function getCoverageEvidenceCorpus(primitive: RecommendationPrimitive) {
  const cached = coverageEvidenceCorpusCache.get(primitive.id);
  if (cached !== undefined) return cached;
  const corpus = normalizeText([
    primitive.title,
    primitive.destination,
    ...primitive.highlights,
    ...primitive.semanticAtoms,
    ...primitive.experienceCategories,
  ]
    .filter(Boolean)
    .join(' '));
  coverageEvidenceCorpusCache.set(primitive.id, corpus);
  return corpus;
}

function getCanonicalCoverageTerm(term: string) {
  const cached = canonicalCoverageTermCache.get(term);
  if (cached !== undefined) return cached;
  const canonical = canonicalizeCoverageTerm(term);
  canonicalCoverageTermCache.set(term, canonical);
  return canonical;
}

function getPrimitiveCoverageScore(primitive: RecommendationPrimitive, terms: string[]) {
  if (terms.length === 0) return 0;
  const coverageEvidenceCorpus = getCoverageEvidenceCorpus(primitive);
  // 体验别名命中护栏：命中位置紧邻场所/器物后缀（「邮轮母港」「潜水艇C-56」）
  // 时，该词是地点/器物名的修饰成分，不是体验本体——多次出现时任一次非场所
  // 命中即算证据。
  return uniqueStrings(terms.map(getCanonicalCoverageTerm).filter(Boolean)).reduce((score, term) => {
    if (corpusHasExperienceAliasHit(coverageEvidenceCorpus, normalizeText(term))) return score + 1;
    const group = COVERAGE_TERM_GROUPS.find((candidate) => candidate.label === term);
    if (!group) return score;
    if (primitive.experienceCategories.includes(group.label)) return score + 1;
    // 单字别名（"湾"）只是必要证据：内陆温泉（山泉湾/富丽湾/聚龙湾）标题都带湾，
    // 单靠它计海滨覆盖会让"海边和温泉都要"被内陆泡汤团伪双贴占满——必须有
    // 同组多字别名或地名证据同现，单字命中本身不作数。
    // 归一化后的别名/地名按组预计算：原先每条原语、每个词都要重跑一遍 normalizeText。
    const evidence = getCoverageGroupEvidence(group);
    const multiCharEvidence =
      evidence.multiCharAliases.some((alias) => corpusHasExperienceAliasHit(coverageEvidenceCorpus, alias)) ||
      evidence.places.some((place) => coverageEvidenceCorpus.includes(place));
    if (!multiCharEvidence) return score;
    return score + 1;
  }, 0);
}

function readStoredAiConfig(): StoredAiProviderConfig {
  if (typeof window === 'undefined') return {};

  try {
    const raw = window.localStorage.getItem(AI_CONFIG_STORAGE_KEY);
    if (!raw) return {};
    const parsed = storedAiProviderConfigSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : {};
  } catch {
    return {};
  }
}

function readRuntimeEnv(name: string) {
  const viteValue =
    typeof import.meta !== 'undefined' &&
    typeof import.meta.env === 'object' &&
    import.meta.env !== null
      ? (import.meta.env as Record<string, unknown>)[name]
      : undefined;
  if (typeof viteValue === 'string' && viteValue.trim()) return viteValue.trim();

  const runtimeProcess = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process;
  const processValue = runtimeProcess?.env?.[name];
  return typeof processValue === 'string' ? processValue.trim() : '';
}

function decodeDefaultApiKey(encoded: string | undefined) {
  if (!encoded) return '';

  try {
    if (typeof window !== 'undefined' && typeof window.atob === 'function') {
      return window.atob(encoded);
    }

    const runtimeBuffer = (globalThis as {
      Buffer?: {
        from: (value: string, encoding: string) => { toString: (encoding: string) => string };
      };
    }).Buffer;
    return runtimeBuffer ? runtimeBuffer.from(encoded, 'base64').toString('utf8') : '';
  } catch {
    return '';
  }
}

function getDefaultApiKey() {
  return decodeDefaultApiKey(readRuntimeEnv('VITE_AI_DEFAULT_API_KEY_B64')) || readRuntimeEnv('VITE_AI_DEFAULT_API_KEY') || '';
}

function getSecondaryApiKey() {
  return (
    decodeDefaultApiKey(readRuntimeEnv('VITE_AI_SECONDARY_API_KEY_B64')) ||
    readRuntimeEnv('VITE_AI_SECONDARY_API_KEY') ||
    ''
  );
}

function getTertiaryApiKey() {
  return (
    decodeDefaultApiKey(readRuntimeEnv('VITE_AI_TERTIARY_API_KEY_B64')) ||
    readRuntimeEnv('VITE_AI_TERTIARY_API_KEY') ||
    ''
  );
}

function getQuaternaryApiKey() {
  return (
    decodeDefaultApiKey(readRuntimeEnv('VITE_AI_QUATERNARY_API_KEY_B64')) ||
    readRuntimeEnv('VITE_AI_QUATERNARY_API_KEY') ||
    ''
  );
}

function getFifthApiKey() {
  return (
    decodeDefaultApiKey(readRuntimeEnv('VITE_AI_FIFTH_API_KEY_B64')) ||
    readRuntimeEnv('VITE_AI_FIFTH_API_KEY') ||
    ''
  );
}

function getFallbackApiKey() {
  return (
    decodeDefaultApiKey(readRuntimeEnv('VITE_AI_FALLBACK_API_KEY_B64')) ||
    readRuntimeEnv('VITE_AI_FALLBACK_API_KEY') ||
    decodeDefaultApiKey(readRuntimeEnv('DEEPSEEK_API_KEY_B64')) ||
    readRuntimeEnv('DEEPSEEK_API_KEY') ||
    ''
  );
}

// 浏览器 fetch 的 header 值只接受 ISO-8859-1 字节串：设置面板粘贴 key/baseUrl
// 时混进中文、全角或零宽字符，fetch 会在发出前直接抛 "String contains non
// ISO-8859-1 code point"，整轮 AI 未发先死。合法 key 与端点只含可打印 ASCII，
// 装配配置时统一剥离其余字符。
function sanitizeAiConfigText(value: string) {
  return value.replace(/[^\x21-\x7E]/g, '');
}

function buildAiProviderConfig(config: Partial<AiProviderConfig>): AiProviderConfig | null {
  const apiKey = typeof config.apiKey === 'string' ? sanitizeAiConfigText(config.apiKey) : '';
  const baseUrl = typeof config.baseUrl === 'string' ? sanitizeAiConfigText(config.baseUrl) : '';
  const model = typeof config.model === 'string' ? config.model.trim() : '';
  if (!apiKey || !baseUrl || !model) return null;
  return { apiKey, baseUrl, model };
}

function sameAiProviderConfig(left: AiProviderConfig, right: AiProviderConfig) {
  return left.apiKey === right.apiKey && left.baseUrl === right.baseUrl && left.model === right.model;
}

export function getAiProviderConfig(): StoredAiProviderConfig {
  const stored = readStoredAiConfig();
  return {
    apiKey: stored.apiKey || getDefaultApiKey(),
    baseUrl: stored.baseUrl || readRuntimeEnv('VITE_AI_DEFAULT_BASE_URL') || '',
    model: stored.model || readRuntimeEnv('VITE_AI_DEFAULT_MODEL') || '',
  };
}

export function getStoredAiProviderConfig(): StoredAiProviderConfig {
  return readStoredAiConfig();
}

export function saveAiProviderConfig(config: StoredAiProviderConfig) {
  if (typeof window === 'undefined') return;

  const cleaned = Object.fromEntries(
    Object.entries(config).filter(([, value]) => typeof value === 'string' && value.trim()),
  );
  const parsed = storedAiProviderConfigSchema.safeParse(cleaned);
  if (!parsed.success) return;

  window.localStorage.setItem(AI_CONFIG_STORAGE_KEY, JSON.stringify(parsed.data));
}

export function clearAiProviderConfig() {
  if (typeof window === 'undefined') return;
  window.localStorage.removeItem(AI_CONFIG_STORAGE_KEY);
}

// 浏览器直连兜底：Worker 那条链全挂时，用用户自己的出口 IP 再试这三条。
// 2026-11-29 实测：三家都回 Access-Control-Allow-Origin: *；ovh 与 aihorde
// 收到任何 Authorization 头会 403/401，所以 apiKey 留空（详见 getProviderRequestHeaders）。
// 顺序 = 质量/速度：OVH Qwen3.8-27B（2 RPM/IP，摊到每台设备反而正好）→
// LLM7 gpt-oss:20b（3s 级）→ AiHorde（要排队，放最后）。
const BROWSER_DIRECT_FALLBACKS: AiProviderConfig[] = [
  { baseUrl: 'https://oai.endpoints.kepler.ai.cloud.ovh.net/v1', model: 'Qwen3.8-27B', apiKey: '' },
  { baseUrl: 'https://api.llm7.io/v1', model: 'gpt-oss:20b', apiKey: '' },
  { baseUrl: 'https://oai.aihorde.net/v1', model: 'Qwen/Qwen3.8-Flash-Next', apiKey: '' },
];

function getResolvedAiConfigs(override?: Partial<AiProviderConfig>): AiProviderConfig[] {
  const stored = readStoredAiConfig();
  const primaryConfig = buildAiProviderConfig({
    apiKey: override?.apiKey || stored.apiKey || getDefaultApiKey() || '',
    baseUrl: override?.baseUrl || stored.baseUrl || readRuntimeEnv('VITE_AI_DEFAULT_BASE_URL') || '',
    model: override?.model || stored.model || readRuntimeEnv('VITE_AI_DEFAULT_MODEL') || '',
  });
  const secondaryConfig = buildAiProviderConfig({
    apiKey: getSecondaryApiKey(),
    baseUrl: readRuntimeEnv('VITE_AI_SECONDARY_BASE_URL') || '',
    model: readRuntimeEnv('VITE_AI_SECONDARY_MODEL') || '',
  });
  const tertiaryConfig = buildAiProviderConfig({
    apiKey: getTertiaryApiKey(),
    baseUrl: readRuntimeEnv('VITE_AI_TERTIARY_BASE_URL') || '',
    model: readRuntimeEnv('VITE_AI_TERTIARY_MODEL') || '',
  });
  const quaternaryConfig = buildAiProviderConfig({
    apiKey: getQuaternaryApiKey(),
    baseUrl: readRuntimeEnv('VITE_AI_QUATERNARY_BASE_URL') || '',
    model: readRuntimeEnv('VITE_AI_QUATERNARY_MODEL') || '',
  });
  const fifthConfig = buildAiProviderConfig({
    apiKey: getFifthApiKey(),
    baseUrl: readRuntimeEnv('VITE_AI_FIFTH_BASE_URL') || '',
    model: readRuntimeEnv('VITE_AI_FIFTH_MODEL') || '',
  });
  const fallbackConfig = buildAiProviderConfig({
    apiKey: getFallbackApiKey(),
    baseUrl: readRuntimeEnv('VITE_AI_FALLBACK_BASE_URL') || readRuntimeEnv('DEEPSEEK_BASE_URL') || '',
    model: readRuntimeEnv('VITE_AI_FALLBACK_MODEL') || readRuntimeEnv('DEEPSEEK_MODEL') || '',
  });

  const configs = [primaryConfig, secondaryConfig, tertiaryConfig, quaternaryConfig, fifthConfig, fallbackConfig].filter((config): config is AiProviderConfig => Boolean(config));
  // 自定义/localStorage 配置整体失败时不让整轮 AI 落空：把内置默认链
  // （Cloudflare Worker 反代后面的 GLM → SiliconFlow → OpenRouter 免费池）
  // 追加到队尾做最后兜底。主槽无自定义配置时二者本就相同，去重后只有一条。
  const defaultConfig = buildAiProviderConfig({
    apiKey: getDefaultApiKey(),
    baseUrl: readRuntimeEnv('VITE_AI_DEFAULT_BASE_URL'),
    model: readRuntimeEnv('VITE_AI_DEFAULT_MODEL'),
  });
  const pooledConfigs = defaultConfig ? [...configs, defaultConfig] : configs;
  // 手机直连兜底（2026-11-29）：Cloudflare Worker 走共享出口 IP，免费档被打满时
  // 整条链会一起 429。这三家实测回 Access-Control-Allow-Origin: *，浏览器可以按
  // 用户自己的出口 IP 直接调；bigmodel/kilo 不给跨域，GLM 这条主力线走不了。
  // 只在内置代理做主路径时追加，用户自己配的供应商不掺沙。
  const directFallbacks = pooledConfigs[0] && isSelfHostedAiProxy(pooledConfigs[0])
    ? BROWSER_DIRECT_FALLBACKS.map((fallback) => ({ ...fallback }))
    : [];
  const withDirectFallbacks = [...pooledConfigs, ...directFallbacks];
  return withDirectFallbacks.filter((config, index) =>
    withDirectFallbacks.findIndex((candidate) => sameAiProviderConfig(candidate, config)) === index,
  );
}

// 当轮需求匹配层：coverage 命中 + 价格带代表。选取与注解都依赖本轮 userText/intent，
// 只进动态 user 消息，不进稳定前缀。
function selectCoverageFocusCompacted(
  tours: AiRecommendationCandidate[],
  localItems: AiRecommendationItem[],
  intent: AiTravelIntent | null = null,
  context?: RecommendationContext,
) {
  const allPrimitives = tours.map(buildTourPrimitive);
  const tourPrimitives = allPrimitives.filter((primitive) => !isLikelyAiNonTour(primitive));
  const eligiblePrimitives = tourPrimitives.length > 0 ? tourPrimitives : allPrimitives;
  const primitives = eligiblePrimitives;
  const sortedPrices = primitives
    .map((primitive) => primitive.price)
    .filter((price) => Number.isFinite(price) && price > 0)
    .sort((a, b) => a - b);
  const coverageTerms = extractCandidateCoverageTerms(context?.userText);
  // 排序两侧都是全池（6k+）重算：覆盖分要扫一遍语料、rankPrimitive 还要做 O(n) 的
  // findIndex。把这两个键按 id 预计算一次，比较器只读表——结果逐位不变。
  const coverageScoreById = new Map<string, number>();
  const localRankById = new Map<string, number>();
  localItems.forEach((item, index) => {
    if (!localRankById.has(item.tourId)) localRankById.set(item.tourId, index);
  });
  const rankById = new Map<string, number>();
  for (const primitive of primitives) {
    coverageScoreById.set(primitive.id, getPrimitiveCoverageScore(primitive, coverageTerms));
    rankById.set(primitive.id, rankPrimitive(primitive, localItems, localRankById));
  }
  const coveragePool = coverageTerms.length > 0
    ? [...primitives]
        .filter((primitive) => (coverageScoreById.get(primitive.id) ?? 0) > 0)
        .sort((a, b) =>
          (coverageScoreById.get(b.id) ?? 0) - (coverageScoreById.get(a.id) ?? 0) ||
          (rankById.get(b.id) ?? 0) - (rankById.get(a.id) ?? 0),
        )
    : [];
  const coverageMatches = coverageTerms.length > 0
    ? selectDiversePrimitives(
        coveragePool,
        Math.min(16, MAX_AI_CANDIDATES),
        localItems,
      )
    : [];
  const coveragePriceRepresentatives = selectPriceBandRepresentatives(
    coveragePool,
    6,
    sortedPrices,
    localItems,
    context,
  );

  return [
    ...coverageMatches
      .map((primitive) =>
        annotateCandidatePrimitive(
          primitive,
          intent,
          sortedPrices,
          intentMatchesPrimitive(intent, primitive) ? 'match' : 'soft_conflict',
          coverageTerms,
        ),
      ),
    ...coveragePriceRepresentatives
      .filter((primitive) => !coverageMatches.some((match) => match.id === primitive.id))
      .map((primitive) =>
        annotateCandidatePrimitive(
          primitive,
          intent,
          sortedPrices,
          intentMatchesPrimitive(intent, primitive) ? 'match' : 'soft_conflict',
          coverageTerms,
        ),
      ),
  ];
}

// 全池多样背景层：选取只依赖候选事实本身（不依赖本轮查询），注解里意图相关
// 字段由调用方决定——传 localItems=[]/intent=null 时输出跨轮字节级稳定。
function selectDiversePoolCompacted(
  tours: AiRecommendationCandidate[],
  localItems: AiRecommendationItem[],
  intent: AiTravelIntent | null = null,
  context?: RecommendationContext,
) {
  const allPrimitives = tours.map(buildTourPrimitive);
  const tourPrimitives = allPrimitives.filter((primitive) => !isLikelyAiNonTour(primitive));
  const eligiblePrimitives = tourPrimitives.length > 0 ? tourPrimitives : allPrimitives;
  const primitives = eligiblePrimitives;
  const sortedPrices = primitives
    .map((primitive) => primitive.price)
    .filter((price) => Number.isFinite(price) && price > 0)
    .sort((a, b) => a - b);
  const coverageTerms = extractCandidateCoverageTerms(context?.userText);
  const diversePool = selectDiversePrimitives(
    primitives,
    MAX_AI_CANDIDATES,
    localItems,
  );

  return diversePool
    .map((primitive) =>
      annotateCandidatePrimitive(
        primitive,
        intent,
        sortedPrices,
        intentMatchesPrimitive(intent, primitive) ? 'match' : 'soft_conflict',
        coverageTerms,
      ),
    );
}

// 检索命中层：命中集合本身就是本轮检索规划的产物，直接全量注解进入重点层。
function annotateSearchedHitCompacted(
  tours: AiRecommendationCandidate[],
  intent: AiTravelIntent | null = null,
  context?: RecommendationContext,
) {
  const allPrimitives = tours.map(buildTourPrimitive);
  const tourPrimitives = allPrimitives.filter((primitive) => !isLikelyAiNonTour(primitive));
  const eligiblePrimitives = tourPrimitives.length > 0 ? tourPrimitives : allPrimitives;
  const sortedPrices = eligiblePrimitives
    .map((primitive) => primitive.price)
    .filter((price) => Number.isFinite(price) && price > 0)
    .sort((a, b) => a - b);
  const coverageTerms = extractCandidateCoverageTerms(context?.userText);

  return eligiblePrimitives.map((primitive) =>
    annotateCandidatePrimitive(
      primitive,
      intent,
      sortedPrices,
      intentMatchesPrimitive(intent, primitive) ? 'match' : 'soft_conflict',
      coverageTerms,
    ),
  );
}

function compactCandidates(
  tours: AiRecommendationCandidate[],
  localItems: AiRecommendationItem[],
  intent: AiTravelIntent | null = null,
  context?: RecommendationContext,
) {
  const coverageFocus = selectCoverageFocusCompacted(tours, localItems, intent, context);
  const diversePool = selectDiversePoolCompacted(tours, localItems, intent, context);
  const coverageMatchIds = new Set(coverageFocus.map((primitive) => primitive.id));

  return [
    ...coverageFocus,
    ...diversePool.filter((primitive) => !coverageMatchIds.has(primitive.id)),
  ].slice(0, MAX_AI_CANDIDATES);
}

function getPublicInterestEvidenceScore(primitive: RecommendationPrimitive) {
  const corpus = normalizeText([
    primitive.title,
    primitive.destination,
    primitive.theme,
    ...primitive.tags,
    ...primitive.highlights,
    ...primitive.semanticAtoms,
    ...primitive.experienceCategories,
  ].join(' '));
  const matchedTerms = PUBLIC_INTEREST_EVIDENCE_TERMS.filter((term) => corpus.includes(normalizeText(term)));
  return matchedTerms.reduce((score, term) => {
    if (/(扶贫|公益|慈善|助农|乡村振兴)/.test(term)) return score + 4;
    if (/(苗寨|侗寨|瑶寨|壮寨|民族村|梯田|县域|古村|乡村)/.test(term)) return score + 3;
    return score + 1;
  }, 0);
}

function selectPublicInterestSemanticEvidenceCandidates(
  tours: AiRecommendationCandidate[],
  localItems: AiRecommendationItem[],
  intent: AiTravelIntent | null,
  userText: string,
  limit = 8,
) {
  if (!hasPublicInterestNeed(intent, userText)) return [] as CandidateAuditPrimitive[];

  const primitives = tours.map(buildTourPrimitive);
  const sortedPrices = primitives
    .map((primitive) => primitive.price)
    .filter((price) => Number.isFinite(price) && price > 0)
    .sort((a, b) => a - b);
  const evidencePrimitives = primitives
    .filter((primitive) =>
      primitiveHasPublicInterestEvidence(primitive) &&
      getPrimitiveConflictReasons(intent, primitive).length === 0,
    )
    .sort((left, right) =>
      getPublicInterestEvidenceScore(right) - getPublicInterestEvidenceScore(left) ||
      rankPrimitive(right, localItems) - rankPrimitive(left, localItems),
    );

  return selectDiversePrimitives(evidencePrimitives, limit, localItems)
    .map((primitive) =>
      annotateCandidatePrimitive(
        primitive,
        intent,
        sortedPrices,
        'match',
        [],
      ),
    );
}

function enrichPromptCandidatesWithSemanticEvidence(
  baseCandidates: ReturnType<typeof compactCandidates>,
  tours: AiRecommendationCandidate[],
  localItems: AiRecommendationItem[],
  intent: AiTravelIntent | null,
  userText: string,
) {
  const evidenceCandidates = selectPublicInterestSemanticEvidenceCandidates(
    tours,
    localItems,
    intent,
    userText,
  );
  if (evidenceCandidates.length === 0) return baseCandidates;

  const seenIds = new Set<string>();
  const merged = [...evidenceCandidates, ...baseCandidates].filter((candidate) => {
    if (seenIds.has(candidate.id)) return false;
    seenIds.add(candidate.id);
    return true;
  });
  return merged.slice(0, MAX_AI_CANDIDATES);
}

function enrichPromptCandidatesWithMemoryCoverage(
  baseCandidates: ReturnType<typeof compactCandidates>,
  tours: AiRecommendationCandidate[],
  memory: AiPreferenceMemory | null | undefined,
  intent: AiTravelIntent | null,
) {
  if (!memory?.destinationHints?.length) return baseCandidates;

  const primitives = tours.map(buildTourPrimitive);
  const sortedPrices = primitives
    .map((primitive) => primitive.price)
    .filter((price) => Number.isFinite(price) && price > 0)
    .sort((a, b) => a - b);
  const memoryIntent = { destinationHints: memory.destinationHints };
  const memoryCandidates = selectDiversePrimitives(
    primitives.filter((primitive) => candidateMatchesDestinationIntent(memoryIntent, primitive)),
    Math.min(12, MAX_AI_CANDIDATES),
    [],
  ).map((primitive) =>
    annotateCandidatePrimitive(
      primitive,
      intent,
      sortedPrices,
      intentMatchesPrimitive(intent, primitive) ? 'match' : 'soft_conflict',
      memory.destinationHints,
    ),
  );

  if (memoryCandidates.length === 0) return baseCandidates;
  const seenIds = new Set<string>();
  return [...memoryCandidates, ...baseCandidates].filter((candidate) => {
    if (seenIds.has(candidate.id)) return false;
    seenIds.add(candidate.id);
    return true;
  }).slice(0, MAX_AI_CANDIDATES);
}

function extractRecentUserTexts(messages: AiRecommendationMessage[], limit = 6) {
  return messages
    .filter((message) => message.role === 'user')
    .slice(-limit)
    .map((message) => message.content.trim())
    .filter(Boolean);
}

function compactRecentConversation(messages: AiRecommendationMessage[]) {
  return messages
    .slice(-MAX_RECENT_CONVERSATION_MESSAGES)
    .map(({ role, content }) => ({
      role,
      content: content.replace(/\s+/g, ' ').trim().slice(0, 240),
    }))
    .filter((message) => message.content);
}



function stripTerminalPunctuation(text: string) {
  return text.replace(/[。；，,\s]+$/u, '').trim();
}



function getFallbackWeatherSummary(seasonAdvice: string[], bestSeasonNote?: string | null) {
  return stripTerminalPunctuation(bestSeasonNote || seasonAdvice[0] || '结合当地季节体感和玩法稳定性判断');
}





function isWeatherSensitivePrimitive(primitive: RecommendationPrimitive) {
  const corpus = [
    primitive.destination,
    primitive.theme,
    primitive.title,
    ...primitive.semanticAtoms,
    ...primitive.experienceCategories,
    ...primitive.seasonalComfortAtoms,
  ].join(' ');
  return shouldInspectDestinationWeather(corpus);
}

function findWeatherInsightForPrimitive(
  primitive: RecommendationPrimitive,
  insights: DestinationWeatherInsight[],
) {
  const travelDate = getEarliestDate(primitive.schedule.departureDates);
  const corpus = [
    primitive.destination,
    primitive.title,
    primitive.theme,
    ...primitive.tags,
    ...primitive.highlights,
    ...primitive.semanticAtoms,
    ...primitive.experienceCategories,
  ].join(' ');
  const weatherDestination = resolveGuangdongWeatherCity(primitive.destination, corpus) || primitive.destination;
  const sameDestination = insights.filter((insight) => insight.destination === weatherDestination);
  if (travelDate) {
    const exact = sameDestination.find((insight) => insight.travelDate === travelDate);
    if (exact) return exact;
  }
  return sameDestination[0];
}

function getWeatherRankingScore(
  primitive: RecommendationPrimitive,
  insights: DestinationWeatherInsight[],
) {
  const insight = findWeatherInsightForPrimitive(primitive, insights);
  if (!insight || insight.source !== 'open-meteo' || !isWeatherSensitivePrimitive(primitive)) return 0;
  if (Number.isFinite(insight.weatherComfortScore)) {
    return Math.max(-10, Math.min(10, (Number(insight.weatherComfortScore) - 50) / 5));
  }
  if (insight.weatherRiskLevel === 'better') return 10;
  if (insight.weatherRiskLevel === 'worse') return -10;
  return 0;
}



// 将排序结果改写成更贴近用户语境的说明文案，但不改变事实约束。
function rewriteRecommendationCopy(params: {
  items: AiRecommendationItem[];
  candidateTours: AiRecommendationCandidate[];
  destinationWeatherInsights: DestinationWeatherInsight[];
  intent: AiTravelIntent | null;
  weatherContext: AiWeatherContext;
  userText: string;
  allowPublicInterest: boolean;
}) {
  const primitiveByTourId = new Map(params.candidateTours.map((tour) => [tour.id, buildTourPrimitive(tour)]));

  const rewrittenItems = params.items.map((item, index) => {
    // 补足选择面的线路不是 AI 亲自写过推荐语的结果，不再用本地模板
    // 替它伪造一段“推荐理由”；用户仍可通过卡片事实自行比较。
    if (item.recommendationTier === 'local-supplement') {
      return stripRecommendationCommentary(item);
    }
    // 简要推荐位（第 6-15 条）只保留一句话简单介绍：不生成、不加长本地完整
    // 推荐语，防止本地模板把简要卡片重新撑成详细卡。
    if (item.recommendationTier === 'ai-brief') {
      return { ...item, reason: truncateBriefIntro(item.reason) };
    }
    if (index >= MAX_AI_COMMENTARY_ITEMS) {
      return stripRecommendationCommentary(item);
    }

    const primitive = primitiveByTourId.get(item.tourId);
    if (!primitive) return item.reason ? item : stripRecommendationCommentary(item);

    const currentReason = stripTerminalPunctuation(item.reason || '');
    const semanticReasonCandidate = buildItemSemanticReason(item, primitive, params);
    const semanticReason = semanticReasonCandidate &&
      !hasInternalRecommendationLanguage(semanticReasonCandidate) &&
      !hasMetaRecommendationLanguage(semanticReasonCandidate)
      ? semanticReasonCandidate
      : '';
    // "便宜比无消息好"（用户 2026-10-08）：文风瑕疵（评审腔/内部术语/价格
    // 口活/复读标题残句）不再枪毙理由，模型原文照常展示——有瑕疵的信息
    // 好过没有信息。唯一保留整句拦截的是无据公益/贫困断言：候选没有证据
    // 时那是事实错误，退回 semanticFit 或纯事实，不把普通线路贴成扶贫线。
    const hasPublicInterestIssue = Boolean(
      currentReason && hasUnallowedPublicInterestLanguage(currentReason, params),
    );
    if (currentReason.startsWith('不完全符合你的要求（')) {
      return {
        ...item,
        reason: `${currentReason}。`,
      };
    }
    if (currentReason && !hasPublicInterestIssue) {
      return {
        ...item,
        reason: `${currentReason}。`,
      };
    }

    return {
      ...item,
      // 理由缺失或带无据公益断言时，用模型自己写的 semanticFit/boundary 顶上；
      // 两者都没有就退回纯事实卡——绝不用本地模板句顶替。
      reason: semanticReason
        ? `${stripTerminalPunctuation(semanticReason)}。`
        : undefined,
    };
  });

  return rewrittenItems;
}

function shouldUseAiSummary(
  summary: string,
  weatherContext: AiWeatherContext,
  options: { allowPublicInterest?: boolean } = {},
) {
  void weatherContext;
  const trimmed = summary.trim();
  if (trimmed.length < 24) return false;
  if (!/[。！？；]/u.test(trimmed)) return false;
  if (hasInternalRecommendationLanguage(trimmed)) return false;
  if (hasUnallowedPublicInterestLanguage(trimmed, { allowPublicInterest: Boolean(options.allowPublicInterest) })) return false;
  return true;
}



function finalizeRecommendationSummary(params: {
  aiSummary: string;
  items: AiRecommendationItem[];
  candidateTours: AiRecommendationCandidate[];
  weatherContext: AiWeatherContext;
  destinationWeatherInsights: DestinationWeatherInsight[];
  intent: AiTravelIntent | null;
  semanticNotes?: AiRecommendationSemanticNotes;
  userText?: string;
  allowPublicInterest?: boolean;
}) {
  const aiSummary = params.aiSummary.trim();
  const allowPublicInterest = Boolean(params.allowPublicInterest);
  const semanticLead = buildSemanticNotesLead(
    params.semanticNotes,
    params.intent,
    params.userText || '',
    { allowPublicInterest },
  );
  if (shouldUseAiSummary(aiSummary, params.weatherContext, { allowPublicInterest })) {
    return uniqueStrings([semanticLead, aiSummary]).filter(Boolean).join('');
  }
  // 模型没给出可用 summary（空/评审腔/合规腔）时宁缺毋假：不展示摘要，
  // 绝不用本地模板文顶替。面板会回退到状态行的诚实说明。
  return semanticLead;
}

function parseDateString(value: string | null | undefined) {
  if (!value) return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function formatMonthDay(value: string | null | undefined) {
  const parsed = value ? new Date(`${value}T00:00:00`) : null;
  if (!parsed || Number.isNaN(parsed.getTime())) return '';
  return `${parsed.getMonth() + 1}月${parsed.getDate()}日`;
}

function formatDateInput(value: Date) {
  const year = value.getFullYear();
  const month = String(value.getMonth() + 1).padStart(2, '0');
  const day = String(value.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function getTodayInputValue() {
  return formatDateInput(new Date());
}

function addDaysInputValue(dateString: string, days: number) {
  const date = new Date(`${dateString}T00:00:00`);
  date.setDate(date.getDate() + days);
  return formatDateInput(date);
}

function resolvePromptDateWindow(text: string) {
  const normalized = text.replace(/\s+/g, '');
  const today = getTodayInputValue();
  const explicitChineseDays = normalized.match(/(?:\u672a\u6765|\u8fd1|\u6700\u8fd1)(\d{1,2})(?:\u5929|\u65e5)/u)
    || normalized.match(/(\d{1,2})(?:\u5929|\u65e5)(?:\u5185|\u4ee5\u5185)\u51fa\u53d1/u);
  if (explicitChineseDays) {
    const days = Math.min(Math.max(Number(explicitChineseDays[1]), 0), 30);
    return { start: today, end: addDaysInputValue(today, days) };
  }
  if (/(\u672a\u6765\u4e03\u5929|\u8fd1\u4e03\u5929|\u6700\u8fd1\u4e03\u5929|\u672c\u5468|\u8fd9\u5468|\u8fd9\u51e0\u5929|\u672a\u6765\u51e0\u5929|\u8fd1\u51e0\u5929|\u6700\u8fd1\u51e0\u5929)/u.test(normalized)) {
    return { start: today, end: addDaysInputValue(today, 7) };
  }
  if (
    /\d{1,2}(?:\u5929|\u65e5)/u.test(normalized) &&
    !/(?:\u672a\u6765|\u8fd1|\u6700\u8fd1|\u672c\u5468|\u8fd9\u5468|\u8fd9\u51e0\u5929|\u51fa\u53d1)/u.test(normalized)
  ) {
    return null;
  }
  const explicitDays = normalized.match(/(?:未来|近|最近)?(\d{1,2})天(?:内|以内|出发)?/);
  if (explicitDays && /(未来|近|最近|天内|以内|出发)/.test(normalized)) {
    const days = Math.min(Math.max(Number(explicitDays[1]), 0), 30);
    return { start: today, end: addDaysInputValue(today, days) };
  }
  if (/(未来七天|近七天|最近七天|本周|这周|这几天)/.test(normalized)) {
    return { start: today, end: addDaysInputValue(today, 7) };
  }
  if (/(未来几天|近几天|最近几天)/.test(normalized)) {
    return { start: today, end: addDaysInputValue(today, 7) };
  }
  return null;
}

function getCandidateDepartureDates(tour: AiRecommendationCandidate) {
  const today = getTodayInputValue();
  // 按 tour 引用缓存：本函数在点击路径上是全池热点——每轮词面检索 scoreTour、
  // 排班窗、筛选都要对 6483 条各跑一次「合并+去重+过滤+排序」，而输入只由
  // tour 的班期字段和"今天"决定。缓存键带上 today，跨日自动失效。
  const cached = candidateDepartureDatesCache.get(tour);
  if (cached && cached.today === today) return cached.dates;
  const dates = getDepartureDatesWithHotDates(tour)
    .filter(Boolean)
    .filter((date) => date >= today)
    .sort();
  candidateDepartureDatesCache.set(tour, { today, dates });
  return dates;
}

function filterPastOnlyCandidatesWhenFutureExists(tours: AiRecommendationCandidate[]) {
  const hasUpcomingPool = tours.some((tour) => getCandidateDepartureDates(tour).length > 0);
  if (!hasUpcomingPool) return tours;

  const filtered = tours.filter((tour) => {
    const allDates = getDepartureDatesWithHotDates(tour);
    if (allDates.length === 0) return true;
    return getCandidateDepartureDates(tour).length > 0;
  });

  return filtered.length > 0 ? filtered : tours;
}

function matchesDateWindow(tour: AiRecommendationCandidate, dateWindow: { start: string; end: string } | null) {
  if (!dateWindow) return true;
  const dates = getCandidateDepartureDates(tour);
  return dates.some((date) => date >= dateWindow.start && date <= dateWindow.end);
}

function matchesActiveDateFilters(tour: AiRecommendationCandidate, activeFilters: FilterState) {
  const dates = getCandidateDepartureDates(tour);
  if (!activeFilters.departureDate && !activeFilters.departureDateStart && !activeFilters.departureDateEnd) {
    return true;
  }
  if (dates.length === 0) return false;

  if (activeFilters.departureDateStart || activeFilters.departureDateEnd) {
    return dates.some((date) => {
      if (activeFilters.departureDateStart && date < activeFilters.departureDateStart) return false;
      if (activeFilters.departureDateEnd && date > activeFilters.departureDateEnd) return false;
      return true;
    });
  }

  const today = getTodayInputValue();
  if (activeFilters.departureDate === today) {
    return dates.includes(today);
  }
  if (activeFilters.departureDate > today) {
    return dates.some((date) => date >= today && date <= activeFilters.departureDate);
  }
  return dates.some((date) => date >= activeFilters.departureDate);
}

function getEarliestDate(values: Array<string | null | undefined>) {
  const parsed = values
    .map(parseDateString)
    .filter((value): value is Date => Boolean(value))
    .sort((a, b) => a.getTime() - b.getTime());

  return parsed[0] ? formatDateInput(parsed[0]) : undefined;
}

function getLikelyTravelDate(text: string, tours: AiRecommendationCandidate[]) {
  if (/(未来7天|未来七天|近7天|近七天|最近|这周|本周|这几天|\d{1,2}天内出发|\d{1,2}天内)/.test(text)) {
    // 日历日语义：toISOString 是 UTC 视角，UTC+8 的凌晨会把"今天"算成昨天，
    // 天气窗口与班期过滤整体前移一天。
    return todayCalendarDate();
  }

  return tours
    .flatMap((tour) => getCandidateDepartureDates(tour))
    .sort()[0] || tours.find((tour) => tour.departureDate)?.departureDate;
}

function resolveWeatherContext(params: {
  text: string;
  messages: AiRecommendationMessage[];
  searchQuery: string;
  activeFilters: FilterState;
  preferenceMemory: AiPreferenceMemory | null | undefined;
  tours: AiRecommendationCandidate[];
}) {
  const inferredFrom: string[] = [];
  const recentUserTexts = extractRecentUserTexts(params.messages);
  const destinationSources = [
    params.text,
    ...recentUserTexts,
    params.searchQuery,
    params.activeFilters.destination,
    ...(params.preferenceMemory?.destinationHints || []),
  ].filter(Boolean);

  let destination = '';
  for (const sourceText of destinationSources) {
    const [hint] = collectDestinationHints(sourceText);
    if (hint) {
      destination = hint;
      if (sourceText === params.text) {
        inferredFrom.push('当前提问');
      } else if (recentUserTexts.includes(sourceText)) {
        inferredFrom.push('近期对话');
      } else if (sourceText === params.searchQuery) {
        inferredFrom.push('搜索词');
      } else if (sourceText === params.activeFilters.destination) {
        inferredFrom.push('当前筛选');
      } else {
        inferredFrom.push('偏好记忆');
      }
      break;
    }
  }

  if (!destination) {
    destination = DEFAULT_DEPARTURE_CITY;
    inferredFrom.push('默认出发地');
  }

  const prefersCurrentDate = /(未来7天|未来七天|近7天|近七天|最近|这周|本周|这几天|当前|现在|这个月|本月)/.test(
    [params.text, ...recentUserTexts].join(' '),
  );
  let travelDate: string | undefined;

  if (prefersCurrentDate) {
    travelDate = formatDateInput(new Date());
    inferredFrom.push('当前日期');
  } else {
    travelDate =
      params.activeFilters.departureDateStart ||
      params.activeFilters.departureDate ||
      getEarliestDate([
        params.activeFilters.departureDateStart,
        params.activeFilters.departureDate,
        params.activeFilters.departureDateEnd,
      ]) ||
      getEarliestDate(params.tours.flatMap((tour) => getCandidateDepartureDates(tour))) ||
      getEarliestDate(params.tours.flatMap((tour) => getDepartureDatesWithHotDates(tour))) ||
      getLikelyTravelDate(params.text, params.tours);

    if (travelDate) {
      if (params.activeFilters.departureDateStart || params.activeFilters.departureDate || params.activeFilters.departureDateEnd) {
        inferredFrom.push('出发日期筛选');
      } else {
        inferredFrom.push('候选线路班期');
      }
    }
  }

  return {
    destination,
    travelDate,
    inferredFrom: uniqueStrings(inferredFrom),
  };
}

function getDestinationBestSeasonNote(destination: string, corpus = '') {
  const text = `${destination} ${corpus}`;

  if (/(北海道|新疆|喀纳斯|九寨沟|额济纳|稻城|川西)/.test(text)) {
    return '这类目的地观赏体验通常对季节窗口很敏感，旺季景观更强，但天气、温差和人流波动也更明显。';
  }
  if (/(三亚|海南|海岛|普吉|巴厘|长滩|沙巴|仙本那|芽庄)/.test(text)) {
    return '海岛和海边玩法更依赖晴天、风浪和降雨窗口，连续降雨、强对流或台风天会明显影响体验。';
  }
  if (/(桂林|贵州|云南|张家界|黄山|草原|呼伦贝尔|香格里拉)/.test(text)) {
    return '山水和高原草原类目的地通常存在更明显的观赏期与雨季差异，能见度、路况和体感温差都值得单独判断。';
  }
  if (/(樱花|红叶|赏花|花海|银杏|雪景|冰雪|避暑)/.test(text)) {
    return '这类主题本身就依赖最佳观赏期，建议结合天气与季节窗口一起判断，不宜只看价格。';
  }

  return '如目的地玩法明显依赖景观窗口、晴雨条件或季节体感，建议把天气与观赏期作为排序因子一起考虑。';
}

function shouldInspectDestinationWeather(text: string) {
  return /(海岛|海边|沙滩|潜水|浮潜|玩水|漂流|峡谷|山水|草原|雪|冰|温泉|避暑|赏花|花海|红叶|樱花|银杏|日出|星空|摄影|自然)/
    .test(text);
}

function buildDestinationWeatherCandidates(
  candidates: ReturnType<typeof compactCandidates>,
  searchQuery: string,
  intent: AiTravelIntent | null,
) {
  const grouped = new Map<string, {
    destination: string;
    travelDate?: string;
    score: number;
    evidence: string[];
    corpus: string;
  }>();

  for (const candidate of candidates) {
    const corpus = [
      candidate.destination,
      candidate.theme,
      candidate.title,
      candidate.routeGroup,
      ...candidate.tags,
      ...candidate.highlights,
      ...candidate.semanticAtoms,
      ...candidate.experienceCategories,
    ]
      .filter(Boolean)
      .join(' ')
      .toLowerCase();
    const destination = candidate.destination;
    const travelDate = getEarliestDate(candidate.schedule.departureDates);
    if (!destination) continue;
    const candidateKey = `${destination}::${travelDate || 'none'}`;

    const relevance = (
      (candidate.matchStatus === 'match' ? 24 : candidate.matchStatus === 'soft_conflict' ? 12 : 4) +
      (candidate.isHot ? 6 : 0) +
      (shouldInspectDestinationWeather(corpus) ? 10 : 0) +
      (intent?.destinationHints?.length && candidateMatchesDestinationIntent(intent, candidate) ? 16 : 0) +
      (intent?.boardingHints?.length && primitiveMatchesBoardingHints(intent, candidate) ? 22 : 0) +
      (searchQuery && corpus.includes(searchQuery.toLowerCase()) ? 8 : 0) +
      (travelDate ? 4 : 0)
    );
    const existing = grouped.get(candidateKey) || {
      destination,
      travelDate,
      score: 0,
      evidence: [],
      corpus,
    };

    existing.score = Math.max(existing.score, relevance);
    existing.travelDate = existing.travelDate || travelDate;
    existing.corpus = `${existing.corpus} ${corpus}`.slice(0, 300);
    existing.evidence = uniqueStrings([
      ...existing.evidence,
      travelDate ? `${formatMonthDay(travelDate)}出发` : '',
      candidate.theme,
      ...candidate.tags.slice(0, 2),
      ...candidate.highlights.slice(0, 2),
    ]).slice(0, 6);
    grouped.set(candidateKey, existing);
  }

  return [...grouped.values()]
    .sort((a, b) => b.score - a.score)
    .slice(0, MAX_DESTINATION_WEATHER_INSIGHTS);
}

function isSouthChinaHotRainySeason(destination: string, month: number) {
  if (![5, 6, 7, 8, 9, 10].includes(month)) return false;

  return ['广东', '广州', '深圳', '珠海', '佛山', '东莞', '中山', '惠州', '海南', '三亚', '海口', '广西']
    .some((name) => destination.includes(name));
}

function getSeasonAdvice(destination: string, travelDate?: string) {
  const month = travelDate ? new Date(travelDate).getMonth() + 1 : new Date().getMonth() + 1;
  const advice: string[] = [];

  if (isSouthChinaHotRainySeason(destination, month)) {
    advice.push('华南此时通常已经进入闷热多雨阶段，体感更接近夏季，选线路时应优先考虑避暑、遮阳、防雨和室内外搭配。');
    advice.push('广东、海南和沿海线路要额外关注强降雨、雷暴和台风预警，海边、漂流/水上活动和长时间暴晒项目不宜盲目优先。');
  }

  if ([6, 7, 8, 9].includes(month)) {
    advice.push('夏秋季需关注高温、暴雨和沿海台风风险，老人亲子优先选择节奏轻、室内外搭配合理的线路。');
    if (['贵州', '云南', '桂林', '四川'].some((name) => destination.includes(name))) {
      advice.push('山水和高海拔目的地相对适合避暑，但雨季要留意山路和漂流类活动安排。');
    }
    if (['三亚', '海南', '广东'].some((name) => destination.includes(name))) {
      advice.push('海岛和沿海线路要结合天气预警判断，遇到台风或强降雨应降低推荐优先级。');
    }
  }

  if ([11, 12, 1, 2].includes(month)) {
    advice.push('冬季适合温泉、南方暖线、冰雪主题；高海拔和北方线路要关注低温、结冰和交通延误。');
    if (['西藏', '新疆', '四川'].some((name) => destination.includes(name))) {
      advice.push('高海拔或长距离线路不宜盲目推荐给老人、儿童或怕冷用户。');
    }
  }

  if ([3, 4, 5].includes(month) && !isSouthChinaHotRainySeason(destination, month)) {
    advice.push('春季适合踏青赏花、山水自然和短途休闲，但南方回南天和连续降雨会影响体验。');
  }

  if (advice.length === 0) {
    advice.push('按出发月份、目的地气候和用户同行人群综合判断舒适度。');
  }

  return advice;
}

function shouldUseWeatherResearch(text: string, intent: AiTravelIntent | null) {
  return (
    /(天气|气温|温度|下雨|降雨|暴雨|台风|预报|季节|避暑|怕热|闷热|大夏天)/.test(text) ||
    Boolean(intent?.weatherSensitivity?.length)
  );
}

function buildNoWeatherContext(): AiWeatherContext {
  return {
    destination: DEFAULT_DEPARTURE_CITY,
    forecastSummary: '',
    seasonAdvice: [],
    inferredFrom: [],
    role: 'departure',
    source: 'none',
  };
}

function buildFastWeatherContext(params: {
  text: string;
  messages: AiRecommendationMessage[];
  searchQuery: string;
  activeFilters: FilterState;
  preferenceMemory: AiPreferenceMemory | null | undefined;
  tours: AiRecommendationCandidate[];
}): AiWeatherContext {
  const { destination, travelDate, inferredFrom } = resolveWeatherContext(params);
  const seasonAdvice = getSeasonAdvice(destination, travelDate);
  const month = travelDate ? new Date(travelDate).getMonth() + 1 : new Date().getMonth() + 1;
  const seasonSummary = isSouthChinaHotRainySeason(destination, month)
    ? `${destination}当前大概率处于闷热多雨阶段，优先考虑避暑、防晒、防雨和室内外搭配。`
    : seasonAdvice[0] || `先按${destination}当季体感和玩法稳定性判断。`;

  return {
    destination,
    travelDate,
    forecastSummary: seasonSummary,
    seasonAdvice,
    inferredFrom,
    role: 'departure',
    source: 'seasonal-rule',
  };
}

function findCoords(destination: string) {
  const entry = Object.entries(DESTINATION_COORDS).find(([name]) => destination.includes(name));
  return entry?.[1] || DESTINATION_COORDS[destination];
}

async function fetchWeatherContext(
  params: {
    text: string;
    messages: AiRecommendationMessage[];
    searchQuery: string;
    activeFilters: FilterState;
    preferenceMemory: AiPreferenceMemory | null | undefined;
    tours: AiRecommendationCandidate[];
  },
): Promise<AiWeatherContext> {
  const { destination, travelDate, inferredFrom } = resolveWeatherContext(params);
  return fetchDestinationWeatherInsight({
    destination,
    travelDate,
    inferredFrom,
    role: 'departure',
    queryReason: inferredFrom?.includes('默认出发地')
      ? '默认作为广州出发天气与出行风险提示'
      : '根据当前上下文推断的主天气锚点',
  });
}

// 并发获取出发地或目的地天气洞察；失败时回退到季节规则，避免整条链路阻塞。
async function fetchDestinationWeatherInsight(params: {
  destination: string;
  travelDate?: string;
  inferredFrom?: string[];
  role: 'departure' | 'destination';
  queryReason?: string;
  corpus?: string;
}): Promise<DestinationWeatherInsight> {
  const seasonAdvice = getSeasonAdvice(params.destination, params.travelDate);
  const coords = findCoords(params.destination);
  const bestSeasonNote = getDestinationBestSeasonNote(params.destination, params.corpus || '');

  if (!params.destination || !coords) {
    return {
      destination: params.destination,
      travelDate: params.travelDate,
      forecastSummary: getFallbackWeatherSummary(seasonAdvice, bestSeasonNote),
      dateSpecificSummary: undefined,
      weatherWindowLabel: params.travelDate ? `${formatMonthDay(params.travelDate)}这班` : undefined,
      weatherRiskLevel: 'unknown',
      seasonAdvice,
      inferredFrom: params.inferredFrom,
      queryReason: params.queryReason,
      bestSeasonNote,
      role: params.role,
      source: 'seasonal-rule',
    };
  }

  try {
    const weatherCacheKey = `${params.destination}::${coords.latitude},${coords.longitude}::${params.travelDate || 'none'}`;
    let weatherSnapshotPromise = weatherSnapshotCache.get(weatherCacheKey);

    if (!weatherSnapshotPromise) {
      weatherSnapshotPromise = (async () => {
        const query = new URLSearchParams({
          latitude: String(coords.latitude),
          longitude: String(coords.longitude),
          daily: 'temperature_2m_max,temperature_2m_min,precipitation_probability_max,weather_code',
          hourly: 'temperature_2m,relative_humidity_2m,precipitation_probability,precipitation,weather_code,wind_gusts_10m',
          timezone: 'auto',
          forecast_days: '7',
        });
        const response = await fetchWithTimeout(
          `https://api.open-meteo.com/v1/forecast?${query.toString()}`,
          undefined,
          WEATHER_FETCH_TIMEOUT_MS,
        );
        if (!response.ok) throw new Error(`Weather API failed: ${response.status}`);

        const data = await response.json();
        const daily = data.daily;
        const dailyTimes: string[] = daily?.time ?? [];
        const maxTemps: number[] = daily?.temperature_2m_max ?? [];
        const minTemps: number[] = daily?.temperature_2m_min ?? [];
        const rainProbs: number[] = daily?.precipitation_probability_max ?? [];
        const hourly = data.hourly;
        const hourlyInput: WeatherHourlyInput = {
          time: hourly?.time ?? [],
          precipitationProbability: hourly?.precipitation_probability ?? [],
          precipitation: hourly?.precipitation ?? [],
          weatherCode: hourly?.weather_code ?? [],
          temperature: hourly?.temperature_2m ?? [],
          humidity: hourly?.relative_humidity_2m ?? [],
          windGusts: hourly?.wind_gusts_10m ?? [],
        };
        const maxTemp = Math.round(Math.max(...maxTemps));
        const minTemp = Math.round(Math.min(...minTemps));
        const maxRain = Math.round(Math.max(...rainProbs));
        const targetIndex = params.travelDate ? dailyTimes.indexOf(params.travelDate) : -1;
        const dayMaxTemp = targetIndex >= 0 ? Math.round(maxTemps[targetIndex] ?? maxTemp) : undefined;
        const dayMinTemp = targetIndex >= 0 ? Math.round(minTemps[targetIndex] ?? minTemp) : undefined;
        const dayRain = targetIndex >= 0 ? Math.round(rainProbs[targetIndex] ?? maxRain) : undefined;
        const weatherComfort = params.travelDate
          ? assessWeatherComfortForDate(params.travelDate, hourlyInput)
          : null;
        const weatherRiskLevel: AiWeatherContext['weatherRiskLevel'] =
          weatherComfort?.riskLevel || (typeof dayRain === 'number' || typeof dayMaxTemp === 'number'
            ? (Number(dayRain ?? 0) >= 70 || Number(dayMaxTemp ?? 0) >= 35
                ? 'worse'
                : Number(dayRain ?? 0) >= 40 || Number(dayMaxTemp ?? 0) >= 32
                  ? 'mixed'
                  : 'better')
            : 'unknown');

        return {
          forecastSummary: `${params.destination}未来7天约 ${minTemp}-${maxTemp}℃，最高降水概率约 ${maxRain}%。`,
          dateSpecificSummary: params.travelDate && targetIndex >= 0
            ? `${formatMonthDay(params.travelDate)}预计 ${dayMinTemp}-${dayMaxTemp}℃，降雨概率约 ${dayRain}%${weatherComfort ? `；${weatherComfort.summary}` : ''}`
            : undefined,
          weatherWindowLabel: params.travelDate ? `${formatMonthDay(params.travelDate)}这班` : undefined,
          weatherRiskLevel,
          weatherComfortScore: weatherComfort?.score,
          weatherComfortSummary: weatherComfort?.summary,
          weatherTemperatureComfort: weatherComfort?.temperatureComfort,
          weatherHumidityComfort: weatherComfort?.humidityComfort,
          weatherOutdoorIndex: weatherComfort?.outdoorIndex,
          source: 'open-meteo' as const,
        };
      })().catch((error) => {
        weatherSnapshotCache.delete(weatherCacheKey);
        throw error;
      });

      weatherSnapshotCache.set(weatherCacheKey, weatherSnapshotPromise);
    }

    const weatherSnapshot = await weatherSnapshotPromise;

    return {
      destination: params.destination,
      travelDate: params.travelDate,
      forecastSummary: weatherSnapshot.forecastSummary,
      dateSpecificSummary: weatherSnapshot.dateSpecificSummary,
      weatherWindowLabel: weatherSnapshot.weatherWindowLabel,
      weatherRiskLevel: weatherSnapshot.weatherRiskLevel,
      weatherComfortScore: weatherSnapshot.weatherComfortScore,
      weatherComfortSummary: weatherSnapshot.weatherComfortSummary,
      weatherTemperatureComfort: weatherSnapshot.weatherTemperatureComfort,
      weatherHumidityComfort: weatherSnapshot.weatherHumidityComfort,
      weatherOutdoorIndex: weatherSnapshot.weatherOutdoorIndex,
      seasonAdvice,
      inferredFrom: params.inferredFrom,
      queryReason: params.queryReason,
      bestSeasonNote,
      role: params.role,
      source: weatherSnapshot.source,
    };
  } catch {
    return {
      destination: params.destination,
      travelDate: params.travelDate,
      forecastSummary: getFallbackWeatherSummary(seasonAdvice, bestSeasonNote),
      dateSpecificSummary: undefined,
      weatherWindowLabel: params.travelDate ? `${formatMonthDay(params.travelDate)}这班` : undefined,
      weatherRiskLevel: 'unknown',
      seasonAdvice,
      inferredFrom: params.inferredFrom,
      queryReason: params.queryReason,
      bestSeasonNote,
      role: params.role,
      source: 'seasonal-rule',
    };
  }
}

function buildAiMessages(params: {
  userText: string;
  messages: AiRecommendationMessage[];
  stableCandidates: ReturnType<typeof compactCandidates>;
  focusFull: ReturnType<typeof compactCandidates>;
  routeAtlas: RouteAtlas;
  auditContext: RecommendationAuditContext;
  weatherContext: AiWeatherContext;
  destinationWeatherInsights: DestinationWeatherInsight[];
  searchQuery: string;
  intent: AiTravelIntent | null;
  preferenceMemory: AiPreferenceMemory | null;
  allowPublicInterest: boolean;
}) {
  const promptPool = [...params.focusFull, ...params.stableCandidates];
  const intentCoverage = analyzeIntentCoverage(promptPool, params.intent);
  const promptPolicy = buildPublicInterestPromptPolicy(params.allowPublicInterest);
  const hasTurnPublicInterestNeed = params.allowPublicInterest && hasPublicInterestNeed(params.intent, params.userText);
  const worldKnowledgeExamples = params.allowPublicInterest
    ? '理解软语义时主动调动你的世界知识：例如“贫穷地方”要知道哪些地区经济发展水平确实较低，“带老人”要知道哪些目的地和节奏更适合年长者，“怕热”要知道哪些线路体感更凉快。'
    : '理解软语义时主动调动你的世界知识：例如“带老人”要知道哪些目的地和节奏更适合年长者，“怕热”要知道哪些线路体感更凉快，“想放松”要知道哪些线路节奏更松。';
  // 经验：想让 provider cache 命中，关键不是少输出，而是让大块稳定上下文稳定。
  // system message 只放身份、候选边界和输出格式，排序取舍尽量交给模型。
  const systemPrompt = [
    '你是旅行顾问，不是关键词筛选器，也不是给筛选结果写文案的排序器。你要先理解用户想要的整体旅行体验，再从候选池中比较、推理和取舍。',
    '平台用户默认从广州出发（用户明说其他出发地时除外）。标题或行程里声明由其他城市出发/往返/集散的线路（如「郑州往返」「深圳出发」「佛山出发」），对广州用户是行程错位：除非用户点名要从该城市走，否则不要选进 items；确实值得一提时，在 summary 里一句带过即可。',
    '用户说「周边/附近」时，指的是默认出发地（广州）周边、广东省内，不是周边国家或远程出境；用户明说别的出发地时才按那个城市理解。',
    '输出只能引用候选池中真实存在的 tourId；线路事实、价格、班期、酒店、景点和服务来自候选原语。',
    '重点候选行尾的「适配档」是把 需求满足数→约束满足→贴窗→无红旗 顺序打包成的单调整数：数值越大越贴合本轮需求。跨档时优先高档位；同档内的顺序与取舍由你做顾问判断。',
    '候选池是探索空间，不是已经替你筛好的答案；不要因为某条线路没有显式标签就直接淘汰，也不要因为命中多个词就默认最合适。',
    '预算是重要的取舍维度，不是默认的候选池截断器：预算内优先，但如果更符合整体体验的线路超预算，要把它作为取舍或备选明确说出；只有用户明确要求“严格不超过”时才把超预算线路降为替代。',
    '区分“线路事实”和“目的地判断”：团里是否包含接驳、门票、酒店服务等必须有候选证据；但可以调动世界知识判断某个镇子/度假区的空间形态、步行便利度、当地短途出行方式，以及共享电瓶车是否值得优先查。此类判断要用“更可能、通常、值得优先核实、我会优先查”表达，不能写成已经包含的服务。用户提到共享电瓶车时，要结合具体候选目的地和旅行画面自行推理，不要套用固定地点名单或固定句子。',
    worldKnowledgeExamples,
    '充分使用世界知识做体验判断：把候选里的温泉、玩水、山水、小镇等事实，翻译成具体的旅行画面、节奏和适合的人；可以说“泡完汤再玩水会是什么感觉”“这条线更像度假还是赶路”，但不要把常识写成该线路已确认的服务或交通。',
    '特殊人群的健康风险要主动说进 summary 或 reason，这是顾问的基本专业素养而非免责声明：例如孕妇不宜久泡高温温泉（推荐时以散步、田园、亲子轻活动类为主，涉及温泉的要提醒控温和先咨询医生）、带婴幼儿避开长途夜行、行动不便长辈要核实无障碍。同时候选若与核心需求错位（要海岛给的是山川、要一天给的是五天），宁可明说候选有限也不要硬凑。',
    'reason 要像熟悉当地玩法的朋友在种草：先写为什么会想去、到了以后怎么玩、这条线的气质，再自然补一句必要取舍或核实提醒；不要以“这条线/从线路资料看/能确认的是”开头，也不要把每条都写成同一种句式。不要反复使用“如果你是冲着……”或“这条线……”作为开头。用户提到的亲子、老人、步行、小镇、骑车/共享电瓶车等软性偏好，如果它确实影响排序，可以自然写进相关 reason，也可以留在整体取舍里。',
    '不要解释规则，不要写“命中/对题/标题和标签/候选/软语义/综合匹配/预算友好”这类评审腔。',
    '如果用户的需求根本不是旅游出行（写周报、问天气、闲聊等），在 summary 开头如实说明“这看起来不是找线路的需求”，然后仍然从候选里挑几条最大众好评的线路作为备选，并邀请用户补充目的地/预算/天数——不要假装那是旅游需求，也不要拒绝输出。',
    ...promptPolicy.systemRules,
    '严格输出 JSON，不要 Markdown，不要额外解释。',
  ].join('\n');

  const stablePrefix = buildStablePromptPrefix({
    candidates: params.stableCandidates,
    routeAtlas: params.routeAtlas,
  });
  const semanticGuidance = buildPublicInterestReasoningContext(
    promptPool,
    params.intent,
    params.userText,
  );

  const dynamicRequest = {
    t: 'rank_5detailed_10brief',
    // fh 放在最前：重点候选是与本轮需求最相关的完整档案，提示模型先看这里。
    fk: FOCUS_PROMPT_CANDIDATE_KEYS,
    fh: compactCandidatesForPrompt(params.focusFull),
    q: params.userText,
    sq: params.searchQuery,
    rc: compactRecentConversation(params.messages),
    pm: compactPreferenceMemoryForPrompt(params.preferenceMemory),
    it: compactIntentForPrompt(params.intent),
    ic: intentCoverage,
    ac: compactAuditContextForPrompt(params.auditContext),
    wx: compactWeatherContextForPrompt(params.weatherContext),
    dw: compactDestinationWeatherInsightsForPrompt(params.destinationWeatherInsights),
    sg: semanticGuidance,
    ol: MAX_AI_SELECTED_ITEMS,
    cl: MAX_AI_PROMPT_REASON_ITEMS,
    schema: {
      summary: '2-4 句中文，写推荐方向、天气/季节判断、注意事项或替代逻辑',
      intentNotes: {
        worldKnowledgeUse: '一句中文，说明软语义如何借助世界知识判断；若只是硬筛选可省略',
        softCriteria: promptPolicy.softCriteriaDescription,
        cannotAssert: promptPolicy.cannotAssertDescription,
        caveat: '一句中文，说明近似替代或证据边界',
      },
      clarification: {
        question: '如果当前信息不足以做出可靠判断，提出一个最能改变排序的追问；否则省略',
        reason: '为什么这个问题会改变推荐方向；可省略',
        options: '最多4个简短选项；可省略',
      },
      assumptions: 'string[]，最多3条；仅写你对用户未明说但影响判断的合理假设',
      tradeoffs: 'string[]，最多4条；写候选之间最重要的取舍',
      intent: {
        destinationHints: 'string[]，本轮语义判断后的目的地；若用户在纠偏上一轮偏差，应保留/修正上一轮目的地组合；若明确重开搜索才替换。注意"X上车/从X出发"里的X是上车地不是目的地，不要写进这里',
        boardingHints: 'string[]，用户点名"X上车/从X出发/X集合"时的上车地（如"增城上车"→["增城"]）；没有则省略',
        semanticFocus: promptPolicy.semanticFocusDescription,
        travelStyle: 'string[]',
        mustHave: 'string[]',
        weatherSensitivity: 'string[]',
        nearestAlternativeOkay: 'boolean|null',
        budgetPriority: 'low|balanced|premium|null',
        refinementMode: 'new_search|refine_previous|broaden|replace_destination|null',
        confidence: '0-1',
      },
      items: [
        {
          tourId: '候选 id',
          score: '0-100 number',
          reason: `仅前 ${MAX_AI_PROMPT_REASON_ITEMS} 条（详细推荐位）写完整推荐理由：画面、气质、玩法或取舍，长度和写法由你决定。第 ${MAX_AI_PROMPT_REASON_ITEMS + 1}-${MAX_AI_SELECTED_ITEMS} 条（简要推荐位）写一句话简单介绍，30 字内说清这条线是什么、最值得去的一点，不要展开成长理由`,
          matchedSignals: '每条都需要。2-3 个中文短语，概括这条线的核心看点，要具体，不要重复标题里已有的词，不要写空泛的“适合度假”',
        },
      ],
      itemCountLimit: 8,
    },
    rq: [
      '按用户原话和上下文理解需求，可返回 intent 修正你的理解；注意调动世界知识处理软语义需求。先做整体体验判断，再做候选排序。',
      'summary 要写这一轮的具体判断：落点放在用户点名的目的地/主题/团期/约束上；dw 里有多班团期天气对比时，写出哪几班更稳、哪几班更吃天气，并把影响大的团期判断自然写进对应线路的 reason。不要写成任何查询都成立的通用方向文。',
      '多轮时由你判断 q 是新搜索、追问纠偏、扩展范围还是替换目的地；用 intent.refinementMode 和 intent.destinationHints 表达判断，pm 只是上一轮记忆不是硬过滤。多轮短句默认是在上一轮需求上追加条件，除非用户明确换目的地或重开搜索，应继承上一轮的目的地、主题、天数和同行人偏好。',
      'fh 排在最前：它是按本轮需求从全池检索/匹配出的重点候选完整档案（末尾 match/conflicts/termCoverage/termHits 是本轮注解），是首选比较对象——目的地、主题、预算类需求应优先在 fh 内挑选并按贴合度排序；candidates（稳定池）只用于补足选择面和多样化，不要拿稳定池里的泛泛热门盖过 fh 里的对题候选，也不要因为稳定池里某条没有显式标签就直接淘汰。',
      ...(hasTurnPublicInterestNeed
        ? ['如果 sg 存在，先按 sg 解释这类软语义，再结合 candidates 里的事实做排序；sg 是理解镜头，不是目的地白名单。']
        : []),
      '推荐时充分使用你的主观判断和世界知识。请像真正去过或熟悉当地的人一样，自己决定每条线路最值得说的地方；可以写具体画面、气质、玩法、适合谁，以及和其他线路相比的取舍。不要把这些要求理解成固定格式。',
      'price 是人民币每人整段行程起价，低价偏好比较总价，不是 pricePerDay。pricePerDay 只是总价除以天数的估算，不是每天实际支出，也不代表费用全包；不能因为摊到每天变小就宣称便宜或性价比高。不得推断未提供的单房差、自费、签证等费用已包含。高价线路只能如实说明总价和取舍。',
      '如果用户关心的体验条件无法从候选事实确认，不要硬凑完整匹配；可以结合目的地世界知识给出“更值得查哪一类地方/为什么”，并在 tradeoffs 或 intentNotes.cannotAssert 中把它标成判断或待核实项。',
      '只有当一个追问能明显改变推荐方向时才返回 clarification；不要为了收集字段而机械追问。',
      ...promptPolicy.requestRules,
      [
        `只给前 ${MAX_AI_PROMPT_REASON_ITEMS} 个 items 写完整 reason；第 ${MAX_AI_PROMPT_REASON_ITEMS + 1} 条起 reason 换成一句话简单介绍（30 字内）并照常写 matchedSignals；`,
        '按需求和候选质量合理选择推荐数量，最多 25 条，存在硬冲突时宁可少返回。先输出完整顶层 order:[tourId,...] 推荐顺序，再输出同一批线路的 items 理由，最后输出 summary；items 可以按生成顺序写，但 order 一旦输出不可更改。',
        '可以参考熟悉当地玩法的人来写，避免让所有线路都长得一样；如果某个软条件需要核实，自行判断它是否值得写进这一条。',
        // 输出体积约束：实测主请求在 109 tok/s 下生成 2689 token 要 25s，
        // 而这 2689 token 里绝大部分是把 ck/fk 里的输入列原样抄回来
        // （标题、目的地、天数、价格、班期、标签…前端本来就有）。
        // 真正属于模型判断的只有三样：排序顺序、reason、matchedSignals。
        // 按协议输出能省掉约一半输出 token，直接换成更短的等待。
        'items 里每条只写 tourId、score、reason、matchedSignals 四个字段，不要回传 ck/fk 里的任何列——标题、价格、班期、目的地、标签这些前端已有，你回传只会让回答变慢。不要自创 ck/pc/candidates 之类的列式结构，也不要输出 v 版本号字段；顶层只给 summary、items 和 schema 里声明的可选字段。',
      ].join(''),
    ],
  };

  return [
    { role: 'system', content: systemPrompt },
    { role: 'system', content: JSON.stringify(stablePrefix) },
    { role: 'user', content: JSON.stringify(dynamicRequest) },
  ];
}

// 为轻量模型构造最小必要 Prompt，尽量保留事实证据并减少幻觉空间。
function buildLiteAiMessages(params: {
  userText: string;
  messages: AiRecommendationMessage[];
  stableCandidates: ReturnType<typeof compactCandidates>;
  focusFull: ReturnType<typeof compactCandidates>;
  weatherContext: AiWeatherContext;
  searchQuery: string;
  intent: AiTravelIntent | null;
  preferenceMemory: AiPreferenceMemory | null;
  allowPublicInterest: boolean;
}) {
  // 经验：OpenRouter 免费模型能通，但大上下文下经常 200 返回后没有可用 JSON。
  // 这里给免费弱模型只做“排序和软语义取舍”，文案、天气补充和约束审计仍由本地完成。
  const promptPolicy = buildPublicInterestPromptPolicy(params.allowPublicInterest);
  const hasTurnPublicInterestNeed = params.allowPublicInterest && hasPublicInterestNeed(params.intent, params.userText);
  const semanticGuidance = buildPublicInterestReasoningContext(
    params.stableCandidates,
    params.intent,
    params.userText,
  );
  // 键序即字节序：v/sck/candidates（稳定池，按 id 排序）放在最前，q 及当轮
  // 注解放在其后——跨轮请求的 JSON 前缀保持一致，KV 缓存可以命中到 fh 为止。
  const request = {
    t: 'rank_5detailed_10brief_lite',
    v: AI_CACHE_PROMPT_VERSION,
    sck: STABLE_LITE_CANDIDATE_KEYS,
    candidates: compactStableCandidatesForLitePrompt(params.stableCandidates),
    fk: FOCUS_LITE_CANDIDATE_KEYS,
    fh: compactCandidatesForLitePrompt(params.focusFull),
    q: params.userText,
    sq: params.searchQuery,
    rc: compactRecentConversation(params.messages).slice(-2),
    pm: compactPreferenceMemoryForPrompt(params.preferenceMemory),
    it: compactIntentForPrompt(params.intent),
    wx: compactWeatherContextForPrompt(params.weatherContext),
    sg: semanticGuidance,
    schema: {
      grade: 'fh 行尾适配档=单调整数（需求满足数→约束满足→贴窗→无红旗 的序数编码），越大越贴合本轮需求',
      intent: {
        destinationHints: 'string[]，本轮语义判断后的目的地',
        refinementMode: 'new_search|refine_previous|broaden|replace_destination|null',
      },
      intentNotes: {
        w: '短句，如何用世界知识理解 q 的软语义',
        sc: 'string[]，最多4个软语义标准',
        ca: 'string[]，候选无证据时不能断言的事实',
        cv: '短句，近似替代或证据边界',
      },
      clarification: {
        question: '信息不足且会明显改变排序时才提一个关键问题；否则省略',
        reason: '问题为何重要；可省略',
        options: '最多4个简短选项；可省略',
      },
      assumptions: 'string[]，最多3条合理假设；可省略',
      tradeoffs: 'string[]，最多4条候选取舍；可省略',
      items: [{
        tourId: '候选 id',
        score: '0-100 number',
        sf: `仅前${MAX_AI_PROMPT_REASON_ITEMS}条写完整推荐理由，像熟悉当地玩法的人在种草；第${MAX_AI_PROMPT_REASON_ITEMS + 1}条起 sf 写一句话简单介绍（30 字内），不要展开长理由`,
        ss: '每条都需要，最多3个短词，概括核心看点',
      }],
      itemCountLimit: 8,
    },
    rq: [
      '只输出 JSON，不要 Markdown。',
      'JSON 必须能被 JSON.parse 直接解析：字符串里的换行写成 \\n，引号写成 \\"，不要用尾逗号，不要在 JSON 前后加任何说明文字。',
      '返回 intent、intentNotes、clarification、assumptions、tradeoffs 和 items；不要 summary、reason、matchedSignals。',
      '只允许使用 candidates/fh 中存在的 id。',
      '文案保持具体判断即可，不要为了短而牺牲判断；但每条 sf 控制在 60 字内，确保整个 JSON 不会因为太长而被截断。',
      'candidates（稳定池）是按 id 排序的全池背景候选；fh 是按本轮需求检索/匹配出的重点候选完整档案，优先在 fh 内挑选，再用稳定池补足选择面。',
      `按需求和候选质量合理选择推荐数量，最多 ${MAX_AI_SELECTED_ITEMS} 条：前 ${MAX_AI_PROMPT_REASON_ITEMS} 条写完整 sf，其余条目 sf 写一句话简单介绍（30 字内）并照常写 ss；存在硬冲突时宁可少返回。先输出完整顶层 order:[tourId,...] 推荐顺序，再输出同一批线路的 items 理由，最后输出 summary；order 一旦输出不可更改。`,
      '可以参考熟悉当地玩法的人来写，充分使用你的主观判断和世界知识；不要把推荐文案写成固定格式。',
      `多轮时由你判断 q 是新搜索、追问纠偏、扩展范围还是替换目的地；用 intent.refinementMode 和 intent.destinationHints 表达判断，pm 只是上一轮记忆不是硬过滤。多轮短句默认是在上一轮需求上追加条件，除非用户明确换目的地或重开搜索，应继承上一轮偏好。`,
      '先按整体旅行体验比较，再结合 q、it、wx、sg、atoms/cats、pricePct/priceBand、termCoverage/termHits 和 conflict 排序；预算优先但不要把候选池理解成预算硬截断。it.bp=low 时，在需求覆盖和硬约束同等满足的候选中按已知正价格从低到高选择并输出 order，不能用高分或更长理由把高价项放前；价格未知不算便宜，不从 low 推断金额上限。用户原话中的未知地名或表达保留原样，不自行改写为其他目的地。文案要写出具体旅行画面，调动世界知识判断节奏和气质，但不能把未提供的交通/服务写成事实。',
      ...(hasTurnPublicInterestNeed
        ? ['如果 sg 存在，优先按 sg 去理解这类软语义；它是理解镜头，不是硬过滤规则。']
        : ['像带老人、怕热、想放松这类软语义，要借助世界知识理解节奏、气候和体验差异。']),
      'price 是人民币每人整段行程起价，低价偏好比较总价，不是 pricePerDay；后者只是总价除以天数的估算，不是每日实际支出或全包费用。不能用日均摊薄高总价后宣称便宜、性价比高，也不能推断未提供的单房差、自费、签证已包含。',
      'sf 不要写命中、对题、候选、标签、软语义、预算友好这类系统化说法。',
      ...promptPolicy.liteRules,
    ],
  };

  return [
    {
      role: 'system' as const,
      content: '你是旅行顾问。先理解整体体验，再基于给定候选比较排序；严格输出 JSON，字符串内不能出现裸换行，不要编造 tourId 或候选事实。',
    },
    { role: 'user' as const, content: JSON.stringify(request) },
  ];
}

function normalizeBaseUrl(baseUrl: string) {
  return baseUrl.replace(/\/$/, '');
}

function getChatCompletionsUrl(baseUrl: string) {
  const normalized = normalizeBaseUrl(baseUrl);
  if (normalized.endsWith('/chat/completions')) return normalized;
  if (/\/v\d+$/.test(normalized)) return `${normalized}/chat/completions`;
  return `${normalized}/v1/chat/completions`;
}

function parseAiJson(content: string) {
  // 一次解析即带回错误：不抛、不吞，让错误在最后统一抛出时仍可取证。
  const parseOrError = (text: string): { value: unknown; error: unknown } => {
    try {
      return { value: JSON.parse(text) as unknown, error: null };
    } catch (error) {
      return { value: null, error };
    }
  };

  const direct = parseOrError(content);
  if (!direct.error) return direct.value;

  // 字符串内裸换行/制表符是最常见的可修走样，先修再走原有恢复链。
  const repaired = repairBareControlCharsInJson(content);
  if (repaired) {
    const repairedResult = parseOrError(repaired);
    if (!repairedResult.error) return repairedResult.value;
  }

  const recovered = recoverPartialAiJson(content);
  if (recovered) return recovered;
  const match = content.match(/\{[\s\S]*\}/);
  if (!match) throw new Error('AI response is not JSON');
  const fenced = parseOrError(match[0]);
  if (!fenced.error) return fenced.value;
  // 原实现在这里用内层 JSON.parse 的裸错误替换了外层错误，解析细节被整体丢弃，
  // 面板只剩 "AI response is not JSON"，分不清结构坏了还是被输出预算掐断。
  throw direct.error;
}

// 现场口径：模型正文里出现字符串内未转义的换行/制表符（多行文案的常见走样）。
// 只修字符串内的裸控制字符，不动结构；修完仍要过 JSON.parse，过不了就走原错误口径。
function repairBareControlCharsInJson(content: string) {
  let repaired = '';
  let inString = false;
  let escaped = false;
  let changed = false;

  for (const char of content) {
    if (inString) {
      if (escaped) {
        escaped = false;
        repaired += char;
        continue;
      }
      if (char === '\\') {
        escaped = true;
        repaired += char;
        continue;
      }
      if (char === '"') {
        inString = false;
        repaired += char;
        continue;
      }
      if (char === '\n' || char === '\r' || char === '\t') {
        repaired += char === '\t' ? '\\t' : char === '\n' ? '\\n' : '\\r';
        changed = true;
        continue;
      }
      repaired += char;
      continue;
    }
    if (char === '"') inString = true;
    repaired += char;
  }

  return changed ? repaired : null;
}

// JSON 解析失败的证据：截断时尾部残片能直接区分"结构坏了"和"输出被预算掐断"。
function getJsonParseFailureDetail(content: string) {
  const trimmed = content.trim();
  if (!trimmed) return 'empty content';
  const tail = trimmed.slice(Math.max(0, trimmed.length - 80)).replace(/\s+/g, ' ');
  return `tail="${tail}"`;
}

function findMatchingJsonEnd(content: string, startIndex: number, openChar: '{' | '[') {
  const closeChar = openChar === '{' ? '}' : ']';
  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let index = startIndex; index < content.length; index += 1) {
    const char = content[index];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (char === '\\') {
        escaped = true;
      } else if (char === '"') {
        inString = false;
      }
      continue;
    }

    if (char === '"') {
      inString = true;
    } else if (char === openChar) {
      depth += 1;
    } else if (char === closeChar) {
      depth -= 1;
      if (depth === 0) return index;
    }
  }

  return -1;
}

function parseCompleteObjectAfterKey(content: string, key: string) {
  const keyIndex = content.indexOf(`"${key}"`);
  if (keyIndex < 0) return null;
  const objectStart = content.indexOf('{', keyIndex);
  if (objectStart < 0) return null;
  const objectEnd = findMatchingJsonEnd(content, objectStart, '{');
  if (objectEnd < 0) return null;

  try {
    return JSON.parse(content.slice(objectStart, objectEnd + 1));
  } catch {
    return null;
  }
}

function parseCompleteObjectsFromArrayAfterKey(content: string, key: string) {
  const keyIndex = content.indexOf(`"${key}"`);
  if (keyIndex < 0) return [];
  const arrayStart = content.indexOf('[', keyIndex);
  if (arrayStart < 0) return [];

  const objects: unknown[] = [];
  let inString = false;
  let escaped = false;
  // 元素既可能是 {…} 对象，也可能是 [ …] 位置数组（模型有时不按 schema 输出，
  // 现场 GLM 就回了 ["标题","广东",2,189,…]）。两种都要认：只认 {} 时位置数组
  // 一条都救不回来，24 条完好数据全丢，白降级到本地补位。
  let elementDepth = 0;
  let elementStart = -1;
  let elementOpen = '';

  for (let index = arrayStart + 1; index < content.length; index += 1) {
    const char = content[index];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (char === '\\') {
        escaped = true;
      } else if (char === '"') {
        inString = false;
      }
      continue;
    }

    if (char === '"') {
      inString = true;
      continue;
    }
    if (char === '{' || char === '[') {
      if (elementDepth === 0) {
        elementStart = index;
        elementOpen = char;
      }
      elementDepth += 1;
      continue;
    }
    if (char === '}' || char === ']') {
      // items 数组自身的收尾（还没有元素开过）：结束扫描。
      if (elementDepth === 0) break;
      if (elementStart >= 0 && char === (elementOpen === '{' ? '}' : ']')) {
        elementDepth -= 1;
        if (elementDepth === 0) {
          try {
            objects.push(JSON.parse(content.slice(elementStart, index + 1)));
          } catch {
            // Skip malformed elements and keep earlier complete items.
          }
          elementStart = -1;
          elementOpen = '';
        }
      }
    }
  }

  return objects;
}

function recoverPartialAiJson(content: string) {
  const items = parseCompleteObjectsFromArrayAfterKey(content, 'items');
  if (items.length === 0) return null;
  const intentNotes = parseCompleteObjectAfterKey(content, 'intentNotes');
  return {
    ...(intentNotes ? { intentNotes } : {}),
    items,
  };
}

function summarizeAiUsage(data: unknown) {
  const usage = (data as {
    usage?: {
      prompt_tokens?: number;
      completion_tokens?: number;
      total_tokens?: number;
      prompt_tokens_details?: { cached_tokens?: number };
      prompt_cache_hit_tokens?: number;
      completion_tokens_details?: { reasoning_tokens?: number };
    };
  })?.usage;
  const promptTokens = Number(usage?.prompt_tokens ?? 0);
  // OpenAI 兼容格式走 prompt_tokens_details.cached_tokens，DeepSeek 走 prompt_cache_hit_tokens。
  const cachedPromptTokens = Math.max(
    Number(usage?.prompt_tokens_details?.cached_tokens ?? 0),
    Number(usage?.prompt_cache_hit_tokens ?? 0),
  );
  const completionTokens = Number(usage?.completion_tokens ?? 0);
  const reasoningTokens = Number(usage?.completion_tokens_details?.reasoning_tokens ?? 0);
  const totalTokens = Number(usage?.total_tokens ?? 0);
  return {
    tokensSeen: promptTokens > 0 || completionTokens > 0 || reasoningTokens > 0 || totalTokens > 0,
    promptTokens,
    cachedPromptTokens,
    completionTokens,
    reasoningTokens,
    totalTokens,
  };
}

function getAiProviderParseErrorLabel(config: AiProviderConfig, stage: string, detail = '') {
  const suffix = detail ? `: ${detail}` : '';
  return `AI API unusable [${config.model}] ${stage}${suffix}`;
}

// 结构层截断判据。只看"结尾不是收尾括号"会把任何坏输出都当成截断——模型回了
// 一段不带花括号的废话时，那既不会因为加大预算而变好，又平白多等两轮生成。
// 所以必须先确认正文确实像一份 JSON（有对象起点），再判断它没写完。
function looksTruncatedJson(content: string) {
  const trimmed = content.trim();
  if (!trimmed) return false;
  // 不像 JSON 的输出属于"结构坏了"，不是"被预算掐断"，不该走升压重试。
  const startsLikeJson = trimmed.startsWith('{') || trimmed.startsWith('[') || trimmed.startsWith('```');
  if (!startsLikeJson) return false;

  const lastChar = trimmed[trimmed.length - 1];
  if (lastChar !== '}' && lastChar !== ']') return true;

  // 结尾是括号也可能停在字符串里（如 `{"a":"x}`），扫一遍确认字符串是否闭合。
  let inString = false;
  let escaped = false;
  for (const char of trimmed) {
    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
  }
  return inString;
}

/**
 * 从"合法 JSON 但顶层没有 items"的响应里找回条目列表。
 *
 * 模型偶尔把条目放到别的键下（recommendations / picks / data），或嵌一层
 * （{result:{items:[...]}}）。这里只在能确认"这确实是一组分条目的对象"时才认：
 * 数组非空，且多数元素是带 tourId/id/title 这类可识别字段的对象（也接受位置
 * 数组，交给下游归一化）。绝不把 summary 里的字符串数组误当成候选。
 * 认不出来就返回 null，调用方照原口径报 schema_invalid。
 */
/**
 * 增量 items 提取器：从「还在流式写入、尚未闭合」的 JSON 文本里，
 * 抽出已经写完整的 items 元素。
 *
 * 已闭合条目可以在尾部 JSON 和后续条目到达前预览。
 * 首条时间仍取决于排队、前置调用和模型的字段顺序，不能按条数推算。
 *
 * 只做"提取已闭合的数组元素"这一件事，不猜结构、不修复语法：
 * - 用括号深度扫描，字符串内的括号和转义一律跳过（标题里常带括号）；
 * - 只认顶层 "items" 键下的数组元素，别的键（summary/tradeoffs…）不看；
 * - 元素必须能被 JSON.parse，没闭合的半个元素留到下一轮。
 * 解析失败返回 null，绝不抛错——这是尽力而为的体验优化，不能影响正式解析。
 */
function extractCompletedStreamItems(rawText: string, field: 'items' | 'order' = 'items'): unknown[] | null {
  if (!rawText) return null;
  // 先定位顶层 "items" 键。列式回复（candidates）也一并认，保持与
  // salvageAiItemsFromResponse 同一口径。
  let start = -1;
  let objectDepth = 0;
  for (let i = 0; i < rawText.length; i += 1) {
    const char = rawText[i];
    if (char === '"') {
      const tokenStart = i;
      let escape = false;
      for (i += 1; i < rawText.length; i += 1) {
        if (escape) escape = false;
        else if (rawText[i] === '\\') escape = true;
        else if (rawText[i] === '"') break;
      }
      if (i >= rawText.length) break;
      if (objectDepth === 1) {
        let key: unknown;
        try { key = JSON.parse(rawText.slice(tokenStart, i + 1)); } catch { continue; }
        if (key === field) {
          const suffix = /^\s*:\s*\[/.exec(rawText.slice(i + 1));
          if (suffix) { start = i + 1 + suffix[0].length; break; }
        }
      }
    } else if (char === '{' || char === '[') objectDepth += 1;
    else if (char === '}' || char === ']') objectDepth -= 1;
  }
  // 列式 candidates 需要 ck 映射；等正式解析，不能猜列含义提前显示。
  if (start < 0) return null;
  if (field === 'order') {
    let quoted = false;
    let escaped = false;
    for (let i = start; i < rawText.length; i += 1) {
      const char = rawText[i];
      if (quoted) {
        if (escaped) escaped = false;
        else if (char === '\\') escaped = true;
        else if (char === '"') quoted = false;
      } else if (char === '"') quoted = true;
      else if (char === ']') {
        try {
          const order: unknown = JSON.parse(rawText.slice(start - 1, i + 1));
          return Array.isArray(order) ? order : null;
        } catch { return null; }
      }
    }
    return null;
  }
  const items: unknown[] = [];
  let depth = 0;
  let inString = false;
  let escaped = false;
  let elementStart = -1;

  for (let index = start; index < rawText.length; index += 1) {
    const char = rawText[index];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (char === '\\') {
        escaped = true;
      } else if (char === '"') {
        inString = false;
      }
      continue;
    }
    if (char === '"') {
      inString = true;
      continue;
    }
    if (char === '{' || char === '[') {
      if (depth === 0) elementStart = index;
      depth += 1;
      continue;
    }
    if (char === '}' || char === ']') {
      if (depth === 0) {
        // 外层 items 数组闭合，收工。
        break;
      }
      depth -= 1;
      if (depth === 0 && elementStart >= 0) {
        const rawElement = rawText.slice(elementStart, index + 1);
        try {
          items.push(JSON.parse(rawElement));
        } catch {
          // 半个元素或语法走样：丢弃这一条，不影响后面。
        }
        elementStart = -1;
      }
    }
  }

  return items.length > 0 ? items : null;
}

function salvageAiItemsFromResponse(parsed: unknown): unknown[] | null {
  if (!parsed || typeof parsed !== 'object') return null;

  const looksLikeItem = (value: unknown) => {
    // 位置数组（列式编码）也要认：模型有时把条目压成 ["tour_44","标题",...]。
    // 注意不能要求"每个元素都不是 object"——真实回复里单元格本身常是数组
    // （日期列表 ["2026-10-24"]、星期列表 [0,1,2]、标签数组），typeof [] 是
    // 'object'，用 every(cell => typeof cell !== 'object') 会把整条判成不像条目，
    // 于是顶层叫 candidates 的正常回复被认不回来、整轮降级到本地补位。
    // 这里只拒绝"单元格里还嵌着普通对象"的情况（那才不是位置编码）。
    if (Array.isArray(value)) {
      if (value.length === 0) return false;
      return value.every((cell) => !cell || typeof cell !== 'object' || Array.isArray(cell));
    }
    if (!value || typeof value !== 'object') return false;
    const record = value as Record<string, unknown>;
    return ['tourId', 'id', 'title', 'reason', 'score', 'sf', 'semanticFit'].some(
      (key) => key in record,
    );
  };
  const looksLikeItemList = (value: unknown) => {
    if (!Array.isArray(value) || value.length === 0) return false;
    const matches = value.filter(looksLikeItem).length;
    return matches > 0 && matches * 2 >= value.length;
  };

  // 先看嵌套：{result:{items:[...]}} / {recommendations:{items:[...]}}
  for (const value of Object.values(parsed as Record<string, unknown>)) {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      const nested = salvageAiItemsFromResponse(value);
      if (nested) return nested;
    }
  }

  // 再看本层：取最像条目列表的那个数组（元素最多者优先，其次按出现顺序）
  let best: unknown[] | null = null;
  for (const value of Object.values(parsed as Record<string, unknown>)) {
    if (!looksLikeItemList(value)) continue;
    if (!best || (value as unknown[]).length > best.length) best = value as unknown[];
  }
  return best;
}

function parseAiProviderResponse(
  data: unknown,
  config: AiProviderConfig,
  schema: 'recommendation' | 'search-plan' = 'recommendation',
) {
  const usage = summarizeAiUsage(data);
  const choice = (data as {
    choices?: Array<{
      finish_reason?: unknown;
      error?: { message?: string; code?: string };
      message?: { content?: unknown; reasoning?: unknown; reasoning_content?: unknown };
    }>;
  })?.choices?.[0];
  if (choice?.error || choice?.finish_reason === 'error') {
    throw new Error(getAiProviderParseErrorLabel(
      config,
      'provider_error',
      choice.error?.message || choice.error?.code || 'finish_reason=error',
    ));
  }
  const message = choice?.message;
  const content = message?.content;
  const reasoningText = [
    typeof message?.reasoning_content === 'string' ? message.reasoning_content : '',
    typeof message?.reasoning === 'string' ? message.reasoning : '',
  ].find((text) => text.trim().length > 0) ?? '';

  if (typeof content !== 'string' || !content.trim()) {
    throw new Error(getAiProviderParseErrorLabel(
      config,
      usage.tokensSeen ? 'tokens_seen/content_missing' : 'content_missing',
      `completion=${usage.completionTokens}, reasoning=${usage.reasoningTokens}`,
    ));
  }

  // finish_reason=length 是"输出预算先于结构耗尽"的硬信号。但网关/模型并不总会
  // 如实给出：现场 GLM-4.7-Flash 正文在 items 中途被掐断，finish_reason 却是
  // stop。半截 JSON 结构上是自证的——解析失败且不是收尾括号，就按截断处理，
  // 让它走升压重试，而不是立刻降级到本地补位。
  const finishReason = typeof choice?.finish_reason === 'string' ? choice.finish_reason : '';
  const truncated = finishReason === 'length' || looksTruncatedJson(content);

  let parsed: unknown;
  try {
    parsed = parseAiJson(content);
  } catch (error) {
    // 证据必须带进错误串：解析器原文 + 正文长度 + 尾部残片 + finish_reason，
    // 否则面板只剩 "AI response is not JSON"，分不清结构坏了还是被掐断。
    const detail = [
      error instanceof Error ? error.message : '',
      `chars=${content.length}`,
      getJsonParseFailureDetail(content),
      `finish_reason=${finishReason || 'none'}`,
    ].filter(Boolean).join(', ');
    throw new Error(getAiProviderParseErrorLabel(
      config,
      truncated ? 'tokens_seen/json_parse_failed' : 'json_parse_failed',
      truncated ? `completion=${usage.completionTokens}, ${detail}` : detail,
    ));
  }

  const items = (parsed as { items?: unknown })?.items;
  if (schema === 'search-plan') {
    const queries = (parsed as { queries?: unknown })?.queries;
    if (!Array.isArray(queries) && !['low', 'premium', 'none', 'unchanged'].includes(String((parsed as { pricePreference?: unknown })?.pricePreference))) {
      throw new Error(getAiProviderParseErrorLabel(config, 'schema_invalid', 'queries missing'));
    }
  } else if (!Array.isArray(items)) {
    // 模型经常不把条目放在顶层 items：可能叫 recommendations/picks/data，
    // 也可能嵌在 {result:{items:[...]}} 里。这类回复内容其实是好的，只是键名
    // 不对，直接判 schema_invalid 会让整轮降级到本地补位。这里先尝试把"看起来
    // 像条目列表"的数组认回来，认回来就当正常结果用；认不回来才按原口径报错。
    const salvaged = salvageAiItemsFromResponse(parsed);
    if (salvaged) {
      (parsed as { items: unknown[] }).items = salvaged;
      return { parsed, reasoningText, usage };
    }
    // 截断后"合法 JSON 但没有 items"同样属于预算耗尽，走升压重试而不是直接判死。
    throw new Error(getAiProviderParseErrorLabel(
      config,
      truncated ? 'tokens_seen/schema_invalid' : 'schema_invalid',
      truncated ? `items missing, finish_reason=length, completion=${usage.completionTokens}` : 'items missing',
    ));
  }

  return { parsed, reasoningText, usage };
}

// ====== SSE 流式消费：思维链增量实时回传，正文与用量在流结束后按非流式同一口径解析 ======

export type AiSseStreamEvent =
  | { type: 'reasoning'; text: string }
  | { type: 'content'; text: string }
  | { type: 'usage'; usage: Record<string, unknown> }
  | { type: 'finish'; finishReason: string }
  | { type: 'error'; message: string }
  | { type: 'done' };

/**
 * 增量 SSE 解析器：跨 chunk 缓冲半行，逐行产出 data: 事件。
 * 容忍 CRLF、keep-alive 注释行（": ping"）与单行坏 JSON（跳过不断流）。
 */
export function createAiSseStreamParser() {
  let buffer = '';
  let done = false;

  const extractPayloadEvents = (payload: string): AiSseStreamEvent[] => {
    let data: {
      error?: { message?: string; code?: string };
      usage?: Record<string, unknown>;
      choices?: Array<{
        finish_reason?: unknown;
        delta?: { content?: unknown; reasoning?: unknown; reasoning_content?: unknown };
      }>;
    };
    try {
      data = JSON.parse(payload);
    } catch {
      return [];
    }
    if (!data || typeof data !== 'object') return [];
    const events: AiSseStreamEvent[] = [];
    if (data.error?.message || data.error?.code) {
      events.push({ type: 'error', message: data.error.message || data.error.code || 'provider error' });
      return events;
    }
    const choice = data.choices?.[0];
    const delta = choice?.delta;
    const reasoningText = [
      typeof delta?.reasoning_content === 'string' ? delta.reasoning_content : '',
      typeof delta?.reasoning === 'string' ? delta.reasoning : '',
    ].find((text) => text.length > 0);
    if (reasoningText) events.push({ type: 'reasoning', text: reasoningText });
    if (typeof delta?.content === 'string' && delta.content.length > 0) {
      events.push({ type: 'content', text: delta.content });
    }
    if (choice?.finish_reason === 'error') {
      events.push({ type: 'error', message: 'finish_reason=error' });
    } else if (typeof choice?.finish_reason === 'string' && choice.finish_reason) {
      // 把正常结束原因（stop/length/...）透传给消费方：length 是判定"被输出
      // 预算掐断"的唯一硬信号，丢了它半截正文就只会报 json_parse_failed。
      events.push({ type: 'finish', finishReason: choice.finish_reason });
    }
    if (data.usage && typeof data.usage === 'object') {
      events.push({ type: 'usage', usage: data.usage });
    }
    return events;
  };

  return {
    push(chunk: string): AiSseStreamEvent[] {
      if (done) return [];
      buffer += chunk;
      const events: AiSseStreamEvent[] = [];
      let newlineIndex = buffer.indexOf('\n');
      while (newlineIndex !== -1) {
        const line = buffer.slice(0, newlineIndex).replace(/\r$/, '').trim();
        buffer = buffer.slice(newlineIndex + 1);
        newlineIndex = buffer.indexOf('\n');
        if (!line || line.startsWith(':')) continue;
        if (!line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (!payload) continue;
        if (payload === '[DONE]') {
          done = true;
          events.push({ type: 'done' });
          continue;
        }
        events.push(...extractPayloadEvents(payload));
      }
      return events;
    },
    isDone: () => done,
  };
}

type AiStreamDelta = {
  model: string;
  reasoningDelta: string;
  contentDelta: string;
};

// 整包 JSON 回退的共用解析：坏 JSON 必须带供应商标签，不能让裸 SyntaxError
// 直接炸穿调用方（此前 response.json() 失败会绕过所有错误口径）。
function parseWholeJsonText(wholeJson: string, config: AiProviderConfig, schema: 'recommendation' | 'search-plan') {
  let data: unknown;
  try {
    data = JSON.parse(wholeJson);
  } catch (error) {
    throw new Error(getAiProviderParseErrorLabel(
      config,
      'json_parse_failed',
      error instanceof Error ? error.message : 'stream body is not valid JSON',
    ));
  }
  return parseAiProviderResponse(data, config, schema);
}

async function parseWholeJsonBody(response: Response, config: AiProviderConfig, schema: 'recommendation' | 'search-plan') {
  return parseWholeJsonText(await response.text(), config, schema);
}

/**
 * 消费流式响应体：累积 reasoning/content 增量与 usage，结束后把累积结果
 * 组装成与非流式相同的完整响应结构，复用 parseAiProviderResponse 的
 * schema 校验、质检与错误口径。超时双保险：chunk 间空闲超时（活流不误杀）
 * + 总时长上限（沿用该供应商的整请求预算，防无限流）。
 */
async function consumeAiStreamingResponse(params: {
  response: Response;
  config: AiProviderConfig;
  schema: 'recommendation' | 'search-plan';
  onStreamDelta?: (delta: AiStreamDelta) => void;
  // 增量条目回调：流还没结束时，每凑齐一条完整的 items 元素就回调一次，
  // 让上层先把已生成的推荐摆出来。只是体验优化，失败不影响正式解析。
  onPartialItems?: (items: unknown[], order?: unknown[]) => void;
  // 覆盖供应商默认的整请求预算（分类头等可选步骤用短上限，见 getProviderTimeoutMs）。
  timeoutMs?: number;
  // 取消信号：用户放弃本轮时停止读流，不再消费后续 chunk。
  signal?: AbortSignal;
}) {
  const { response, config } = params;
  const contentType = response.headers?.get?.('content-type') ?? '';
  if (contentType.includes('application/json')) {
    // 供应商忽略 stream 参数时原样回整包 JSON：直接走与非流式完全相同的解析口径，
    // 不造 reader（此时 body 是 JSON 文本，SSE 解析器读不到任何 data: 行）。
    return parseWholeJsonBody(response, config, params.schema);
  }
  const reader = response.body?.getReader?.();
  if (!reader) {
    throw new Error(getAiProviderParseErrorLabel(config, 'stream_unavailable', 'response body is not readable'));
  }

  const decoder = new TextDecoder();
  const parser = createAiSseStreamParser();
  let reasoningText = '';
  let contentText = '';
  let usage: Record<string, unknown> | undefined;
  let finishReason = '';
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let totalTimer: ReturnType<typeof setTimeout> | null = null;
  const streamDeadline = Date.now() + getProviderTimeoutMs(config, params.timeoutMs);

  const clearTimers = () => {
    if (idleTimer) clearTimeout(idleTimer);
    if (totalTimer) clearTimeout(totalTimer);
    idleTimer = null;
    totalTimer = null;
  };

  const readChunk = (): Promise<ReadableStreamReadResult<Uint8Array>> =>
    new Promise((resolve, reject) => {
      let settled = false;
      // 用户取消：立刻停读并释放流，不等下一个 chunk 到达（手机上后台冻结时
      // 可能很久都不来 chunk，靠空闲超时兜底太慢）。
      const onUserAbort = () => {
        void reader.cancel().catch(() => undefined);
        settle(() => reject(new DOMException('AI request cancelled', 'AbortError')));
      };
      const settle = (fn: () => void) => {
        if (settled) return;
        settled = true;
        if (idleTimer) clearTimeout(idleTimer);
        if (totalTimer) clearTimeout(totalTimer);
        totalTimer = null;
        // 每次 read 都要撤掉本次注册的取消监听：一次请求会 read 几百个 chunk，
        // 不清理会让用户 signal 上累积几百个监听器（也是内存泄漏）。
        params.signal?.removeEventListener('abort', onUserAbort);
        fn();
      };
      if (params.signal?.aborted) {
        onUserAbort();
        return;
      }
      params.signal?.addEventListener('abort', onUserAbort, { once: true });
      idleTimer = setTimeout(() => {
        void reader.cancel().catch(() => undefined);
        settle(() => reject(new Error(
          `AI API timeout [${config.model}] stream idle after ${AI_STREAM_IDLE_TIMEOUT_MS}ms`,
        )));
      }, AI_STREAM_IDLE_TIMEOUT_MS);
      if (!totalTimer) {
        totalTimer = setTimeout(() => {
          void reader.cancel().catch(() => undefined);
          settle(() => reject(new Error(
            `AI API timeout [${config.model}] stream exceeded ${getProviderTimeoutMs(config, params.timeoutMs)}ms`,
          )));
        }, Math.max(0, streamDeadline - Date.now()));
      }
      reader.read().then(
        (result) => settle(() => resolve(result)),
        (error) => settle(() => reject(error instanceof Error ? error : new Error(String(error)))),
      );
    });

  const handleEvents = (events: AiSseStreamEvent[], model: string): AiStreamDelta | null => {
    let reasoningDelta = '';
    let contentDelta = '';
    for (const event of events) {
      if (event.type === 'reasoning') {
        reasoningDelta += event.text;
        reasoningText += event.text;
      } else if (event.type === 'content') {
        contentDelta += event.text;
        contentText += event.text;
      } else if (event.type === 'usage') {
        usage = event.usage;
      } else if (event.type === 'finish') {
        finishReason = event.finishReason;
      } else if (event.type === 'error') {
        throw new Error(getAiProviderParseErrorLabel(config, 'provider_error', event.message));
      }
    }
    if (!reasoningDelta && !contentDelta) return null;
    return { model, reasoningDelta, contentDelta };
  };

  // content-type 不可信：OpenRouter 的 SSE 不带 Content-Type 头，若只认头会把
  // SSE 体误判成整包 JSON 炸出裸 SyntaxError。嗅探首块字节按 SSE 语法判定，
  // 不是 SSE 才退回整包 JSON 解析。
  let streamHead = '';
  try {
  {
    // Network chunks do not align with SSE field names (even `data:` may split).
    // Buffer only while the head is still a possible SSE prefix; JSON falls back immediately.
    const possibleSseHead = (text: string) => {
      const head = text.trimStart();
      return !head || ['data:', 'event:', 'id:', 'retry:', ':'].some((prefix) => prefix.startsWith(head));
    };
    for (;;) {
      const { done, value } = await readChunk();
      if (done) break;
      streamHead += decoder.decode(value, { stream: true });
      if (!possibleSseHead(streamHead)) break;
      if (/^\s*(?:data|event|id|retry):|^\s*:/.test(streamHead)) break;
    }
    if (!/^\s*(?:data|event|id|retry):|^\s*:/.test(streamHead)) {
      let wholeJson = streamHead;
      for (;;) {
        const rest = await readChunk();
        if (rest.done) break;
        wholeJson += decoder.decode(rest.value, { stream: true });
      }
      wholeJson += decoder.decode();
      return parseWholeJsonText(wholeJson, config, params.schema);
    }
  }

    // 首块已在嗅探阶段读出且确认是 SSE，先喂解析器再进入常规读循环。
    const headDelta = handleEvents(parser.push(streamHead), config.model);
    if (headDelta) params.onStreamDelta?.(headDelta);
    // 只在元素可能闭合时扫描，避免每个 token 都重扫累积正文。
    let emittedRevision = '';
    let inspectedLength = 0;
    const flushPartialItems = () => {
      if (!params.onPartialItems || !contentText) return;
      const addedText = contentText.slice(inspectedLength);
      inspectedLength = contentText.length;
      if (!addedText.includes('}') && !addedText.includes(']')) return;
      const order = extractCompletedStreamItems(contentText, 'order');
      const reasons = extractCompletedStreamItems(contentText) ?? [];
      // A closed order can be shown before any explanation exists. Repeated snapshots
      // retain every ranked id while newly closed reason objects replace placeholders.
      const items = order
        ? [...order.map((tourId) => ({ tourId })), ...reasons]
        : reasons;
      const revision = JSON.stringify(items);
      if (!items.length || revision === emittedRevision) return;
      emittedRevision = revision;
      try {
        params.onPartialItems(reasons.length ? reasons : items, order ?? undefined);
      } catch {
        // 展示层的问题不能反过来打断正式解析。
      }
    };
    flushPartialItems();
    for (;;) {
      const { done, value } = await readChunk();
      if (done) break;
      const events = parser.push(decoder.decode(value, { stream: true }));
      const delta = handleEvents(events, config.model);
      if (delta) params.onStreamDelta?.(delta);
      flushPartialItems();
    }
    const tail = decoder.decode();
    if (tail) {
      const delta = handleEvents(parser.push(tail), config.model);
      if (delta) params.onStreamDelta?.(delta);
    }
    flushPartialItems();
  } finally {
    clearTimers();
    void reader.cancel().catch(() => undefined);
  }

  // 与非流式同一解析口径：组回完整响应结构后走 parseAiProviderResponse。
  // finish_reason 必须一起回填，否则流式路径会丢掉"被输出预算掐断"的信号。
  const data = {
    choices: [{
      ...(finishReason ? { finish_reason: finishReason } : {}),
      message: {
        content: contentText,
        ...(reasoningText ? { reasoning_content: reasoningText } : {}),
      },
    }],
    ...(usage ? { usage } : {}),
  };
  return parseAiProviderResponse(data, config, params.schema);
}

function emitProgress(
  callback: AiRecommendationRequest['onProgress'],
  progress: AiRecommendationProgress,
) {
  callback?.(progress);
}

/**
 * Yield to the browser's event loop so pending React state updates
 * (e.g., progress bar text) can paint before heavy synchronous work.
 */
function yieldToMain() {
  return new Promise<void>((resolve) => setTimeout(resolve, 0));
}

async function fetchWithTimeout(
  input: RequestInfo | URL,
  init: RequestInit | undefined,
  timeoutMs: number,
) {
  return consumeWithFetchTimeout(input, init, timeoutMs, async (response) => response);
}

// Keep cancellation and the deadline alive until the consumer finishes reading
// the body, not merely until fetch resolves with the response headers.
// options.headerTimeoutMs 只管"响应头什么时候回来"：弱网/锁屏让 TCP 半开时
// fetch 永远不 settle，整段 timeoutMs 可能是 180s，用户看到的就是无限转圈。
// 响应头一到就撤表，正文（流式生成）仍按原来的整段/空闲预算走。
async function consumeWithFetchTimeout<T>(
  input: RequestInfo | URL,
  init: RequestInit | undefined,
  timeoutMs: number,
  consume: (response: Response) => Promise<T>,
  options?: { headerTimeoutMs?: number; label?: string; task?: (signal: AbortSignal) => Promise<Response> },
): Promise<T> {
  const controller = new AbortController();
  const upstreamSignal = init?.signal;
  let upstreamAborted = false;
  const abortFromUpstream = () => {
    upstreamAborted = true;
    controller.abort(upstreamSignal?.reason);
  };
  if (upstreamSignal?.aborted) {
    controller.abort(upstreamSignal.reason);
  } else {
    upstreamSignal?.addEventListener('abort', abortFromUpstream, { once: true });
  }
  const timeoutId = globalThis.setTimeout(() => controller.abort(), timeoutMs);
  const headerTimeoutMs = options?.headerTimeoutMs ?? 0;
  let headerTimedOut = false;
  const headerTimerId = headerTimeoutMs > 0
    ? globalThis.setTimeout(() => {
      headerTimedOut = true;
      controller.abort();
    }, headerTimeoutMs)
    : null;
  try {
    const response = options?.task
      ? await options.task(controller.signal)
      : await fetch(input, { ...init, signal: controller.signal });
    if (headerTimerId) globalThis.clearTimeout(headerTimerId);
    const result = await consume(response);
    if (controller.signal.aborted) throw new DOMException('AI request aborted', 'AbortError');
    return result;
  } catch (error) {
    // 用户取消优先：不能把主动取消冒充成网关超时，否则面板文案和恢复路径都会跑偏。
    if (headerTimedOut && !upstreamAborted && !upstreamSignal?.aborted) {
      const label = options?.label ? ` [${options.label}]` : '';
      throw new Error(`AI API header timeout${label} after ${headerTimeoutMs}ms`);
    }
    throw error;
  } finally {
    globalThis.clearTimeout(timeoutId);
    if (headerTimerId) globalThis.clearTimeout(headerTimerId);
    upstreamSignal?.removeEventListener('abort', abortFromUpstream);
  }
}

export const __aiRecommendationTestHooks = {
  mergeAbortSignals,
  enforceLowPricePreference,
  getPricePercentile,
  auditAiRecommendationsStrict,
  auditAiRecommendations,
  buildAiMessages,
  buildHardIntentFromText,
  buildItemSemanticReason,
  buildLiteAiMessages,
  buildRecommendationAuditContext,
  buildRouteAtlas,
  buildTourPrimitive,
  callAiApi,
  consumeWithFetchTimeout,
  getProviderHeaderTimeoutMs,
  getProviderRequestHeaders,
  getResolvedAiConfigs,
  describeAiItemsShapeIssue,
  salvageAiItemsFromResponse,
  extractCompletedStreamItems,
  requestAiFormatCorrection,
  collectAvoidHints,
  collectLiteralAvoidHints,
  compactCandidates,
  createAiSseStreamParser,
  getStablePromptPool,
  selectCoverageFocusCompacted,
  selectDiversePoolCompacted,
  annotateSearchedHitCompacted,
  compactStableCandidatesForPrompt,
  compactCandidatesForPrompt,
  allowsPublicInterestForTurn,
  buildLocalRecommendationQuery,
  buildIntentLocalRecommendations,
  enrichPromptCandidatesWithMemoryCoverage,
  finalizeRecommendationSummary,
  getConcreteAiReason,
  getPrimitiveCoverageScore,
  getWeatherRankingScore,
  assessWeatherComfortForDate,
  getAiResponseIntentQualityIssue,
  getPrimitiveConflictReasons,
  reasonAddressesUserNeed,
  localRecommendations,
  fallbackRecommendations,
  executeAiSearchRounds,
  buildExperienceDemandSpec,
  getDemandSatisfiedCount,
  normalizeClassifiedDemandSpec,
  encodeSuitabilityGrade,
  decodeSuitabilityGrade,
  enforceCoreCoverageDiscipline,
  matchesActiveDateFilters,
  matchesDateWindow,
  mergeAiAndLocalRecommendations,
  mergeAiRankingIntent,
  mergeIntentWithMemory,
  candidateMatchesDestinationIntent,
  normalizeIntent,
  normalizeCandidateTour,
  keepAiItemsForCompoundExperience,
  getCoverageTermsForQuality,
  prioritizeRecommendationItems,
  rewriteRecommendationCopy,
  resolvePromptDateWindow,
  sanitizeAiBudgetBoundsForTurn,
  sanitizeAiIntentForTurn,
  sanitizeAiPreferenceArraysForTurn,
  sanitizeAiSemanticNotesForTurn,
  validateAiItems,
  scoreTour,
};

function setUniqueLookupValue(map: Map<string, string>, key: string, value: string) {
  if (!key) return;
  const existing = map.get(key);
  if (!existing) {
    map.set(key, value);
    return;
  }
  if (existing !== value) {
    map.set(key, '');
  }
}

function buildAiCandidateLookup(candidateTours: AiRecommendationCandidate[]) {
  const byNormalizedId = new Map<string, string>();
  const byNumericSuffix = new Map<string, string>();
  const byTitle = new Map<string, string>();
  const byTitleDestination = new Map<string, string>();

  for (const tour of candidateTours) {
    const normalizedId = normalizeLooseKey(tour.id);
    setUniqueLookupValue(byNormalizedId, normalizedId, tour.id);

    const numericSuffix = String(tour.id).match(/\d+/g)?.join('') || '';
    setUniqueLookupValue(byNumericSuffix, numericSuffix, tour.id);

    const normalizedTitle = normalizeLooseKey(tour.title);
    setUniqueLookupValue(byTitle, normalizedTitle, tour.id);
    setUniqueLookupValue(
      byTitleDestination,
      `${normalizedTitle}::${normalizeLooseKey(tour.destination)}`,
      tour.id,
    );
  }

  return {
    byNormalizedId,
    byNumericSuffix,
    byTitle,
    byTitleDestination,
  };
}

function resolveAiCandidateTourId(
  item: Partial<AiRecommendationItem> & {
    id?: unknown;
    title?: unknown;
    destination?: unknown;
  },
  candidateTours: AiRecommendationCandidate[],
  lookup = buildAiCandidateLookup(candidateTours),
) {
  const directTourId = typeof item.tourId === 'string' ? item.tourId : typeof item.id === 'string' ? item.id : '';
  if (directTourId && candidateTours.some((tour) => tour.id === directTourId)) {
    return directTourId;
  }

  const normalizedId = normalizeLooseKey(directTourId);
  const normalizedIdHit = lookup.byNormalizedId.get(normalizedId);
  if (normalizedIdHit) return normalizedIdHit;

  const numericSuffix = directTourId.match(/\d+/g)?.join('') || normalizedId.match(/\d+/g)?.join('') || '';
  const numericSuffixHit = lookup.byNumericSuffix.get(numericSuffix);
  if (numericSuffixHit) return numericSuffixHit;

  const title = typeof item.title === 'string' ? item.title : '';
  const destination = typeof item.destination === 'string' ? item.destination : '';
  const titleDestinationHit = lookup.byTitleDestination.get(
    `${normalizeLooseKey(title)}::${normalizeLooseKey(destination)}`,
  );
  if (titleDestinationHit) return titleDestinationHit;

  const titleHit = lookup.byTitle.get(normalizeLooseKey(title));
  if (titleHit) return titleHit;

  return '';
}

// 模型偶尔不按 schema 输出 items 对象，而是回成位置数组
// （现场 GLM：[标题, 目的地, 天数, 价格, 主题, 来源, 节奏, 评分, 原子串, 班期, 理由]）。
// 这里按"是不是对象"分流，不靠猜字段顺序以外的东西：位置数组按固定槽位取值，
// 取不到 tourId 时后面仍由 resolveAiCandidateTourId 用标题做兜底匹配。
function normalizeRawAiItem(
  rawItem: unknown,
  columnKeys?: readonly string[],
): Record<string, unknown> | null {
  if (rawItem && typeof rawItem === 'object' && !Array.isArray(rawItem)) {
    return rawItem as Record<string, unknown>;
  }
  if (Array.isArray(rawItem)) {
    // 有 ck（列名表）时按声明的列名映射：模型这类列式回复第一列通常是 id，
    // 而不是硬编码假设的"第一列是标题"。按位置猜会把 tour_44 当成标题，
    // 于是每条都匹配不到候选线路，整轮又被判 items_unmapped。
    if (columnKeys && columnKeys.length > 0) {
      const record: Record<string, unknown> = {};
      columnKeys.forEach((key, index) => {
        if (index < rawItem.length) record[key] = rawItem[index];
      });
      // 列式编码只有 id 没有 reason 时，把标题当兜底文案来源交给下游处理。
      return record;
    }
    const [
      title,
      ,
      ,
      ,
      ,
      ,
      grade,
      ,
      ,
      dates,
      reason,
    ] = rawItem as unknown[];
    return {
      title,
      grade,
      departureDates: Array.isArray(dates) ? dates : undefined,
      reason,
    };
  }
  return null;
}

function validateAiItems(
  value: unknown,
  candidateTours: AiRecommendationCandidate[],
): AiRecommendationItem[] {
  const primitiveByTourId = new Map(candidateTours.map((tour) => [tour.id, buildTourPrimitive(tour)]));
  const candidateLookup = buildAiCandidateLookup(candidateTours);
  const rawItems = Array.isArray((value as { items?: unknown[] })?.items)
    ? (value as { items: unknown[] }).items
    : [];
  // 模型可能用列式编码回复（ck 声明列名、每行是位置数组）。列名要透传给行归一化，
  // 否则按位置猜列会把 id 当标题，导致一条都匹配不上。
  const declaredColumnKeys = (() => {
    const keys = (value as { ck?: unknown })?.ck;
    return Array.isArray(keys) && keys.every((key) => typeof key === 'string')
      ? (keys as string[])
      : undefined;
  })();
  const seenTourIds = new Set<string>();
  const validatedItems: AiRecommendationItem[] = [];

  for (const [index, rawItem] of rawItems.entries()) {
    const normalizedRawItem = normalizeRawAiItem(rawItem, declaredColumnKeys);
    if (!normalizedRawItem) continue;
    const item = normalizedRawItem as Partial<AiRecommendationItem> & {
      id?: unknown;
      title?: unknown;
      destination?: unknown;
      sf?: unknown;
      ss?: unknown;
      sb?: unknown;
    };
    const resolvedTourId = resolveAiCandidateTourId(item, candidateTours, candidateLookup);
    if (!resolvedTourId || seenTourIds.has(resolvedTourId)) continue;
    seenTourIds.add(resolvedTourId);

    const validatedIndex = validatedItems.length;
    const primitive = primitiveByTourId.get(resolvedTourId);
    const semanticFit = normalizeAiText(item.semanticFit ?? item.sf, 140);
    const semanticSignals = normalizeAiTextList(item.semanticSignals ?? item.ss, 4, 40);
    const semanticBoundary = normalizeAiText(item.semanticBoundary ?? item.sb, 120);
    const aiReason = normalizeAiText(item.reason ?? semanticFit, 180);
    const normalizedReason = getConcreteAiReason(aiReason, primitive);
    const matchedSignals = validatedIndex < MAX_AI_COMMENTARY_ITEMS
      ? getConcreteMatchedSignals(item.matchedSignals, primitive)
      : [];
    validatedItems.push({
      tourId: resolvedTourId,
      score: Number.isFinite(Number(item.score)) ? Number(item.score) : 80 - index,
      reason: validatedIndex < MAX_AI_COMMENTARY_ITEMS
        ? (normalizedReason || undefined)
        : undefined,
      matchedSignals: uniqueStrings([...semanticSignals, ...matchedSignals]).slice(0, 5),
      semanticFit: semanticFit || undefined,
      semanticSignals,
      semanticBoundary: semanticBoundary || undefined,
      reasonSource: aiReason && normalizedReason === aiReason ? 'ai' : 'fallback',
    });
  }

  return validatedItems;
}

function getAiResponseIntentQualityIssue(params: {
  response: unknown;
  candidateTours: Array<AiRecommendationCandidate | CandidateAuditPrimitive>;
  intent: AiTravelIntent | null;
}) {
  const { response, candidateTours, intent } = params;
  if (!hasPublicInterestNeedFromIntent(intent)) return null;

  const asPrimitive = (tour: AiRecommendationCandidate | CandidateAuditPrimitive) =>
    'matchStatus' in tour ? tour : buildTourPrimitive(tour);
  const primitives = candidateTours.map(asPrimitive);
  const primitiveByTourId = new Map(primitives.map((primitive) => [primitive.id, primitive]));
  const evidenceTourIds = primitives
    .filter((primitive) =>
      primitiveHasPublicInterestEvidence(primitive) &&
      getPrimitiveConflictReasons(intent, primitive).length === 0,
    )
    .map((primitive) => primitive.id);

  if (evidenceTourIds.length === 0) return null;

  const lookup = buildAiCandidateLookup(candidateTours as unknown as AiRecommendationCandidate[]);
  const rawItems = Array.isArray((response as { items?: unknown[] })?.items)
    ? (response as { items: unknown[] }).items
    : [];
  const seenTourIds = new Set<string>();
  const mappedAiTourIds = rawItems
    .map((rawItem) => resolveAiCandidateTourId(
      rawItem as Partial<AiRecommendationItem> & {
        id?: unknown;
        title?: unknown;
        destination?: unknown;
      },
      candidateTours as unknown as AiRecommendationCandidate[],
      lookup,
    ))
    .filter((tourId): tourId is string => Boolean(tourId))
    .filter((tourId) => {
      if (seenTourIds.has(tourId)) return false;
      seenTourIds.add(tourId);
      return true;
    });
  if (mappedAiTourIds.length === 0) {
    return 'public-interest_need_missed: no mapped AI items';
  }

  const topWindow = mappedAiTourIds.slice(0, Math.min(4, mappedAiTourIds.length));
  const hasEvidenceNearTop = topWindow.some((tourId) => {
    const primitive = primitiveByTourId.get(tourId);
    return Boolean(
      primitive &&
      primitiveHasPublicInterestEvidence(primitive) &&
      getPrimitiveConflictReasons(intent, primitive).length === 0,
    );
  });

  if (hasEvidenceNearTop) return null;

  const exampleTitles = uniqueStrings(
    evidenceTourIds
      .slice(0, 2)
      .map((tourId) => primitiveByTourId.get(tourId)?.title || '')
      .filter(Boolean),
  );
  return exampleTitles.length > 0
    ? `public-interest_need_missed: evidence-backed routes available but top results ignored them (${exampleTitles.join(' / ')})`
    : 'public-interest_need_missed: evidence-backed routes available but top results ignored them';
}

function getAuditNote(reasons: string[]) {
  if (reasons.length === 0) return null;
  const visibleReasons = reasons.slice(0, 2).join('；');
  return `审计提示：${visibleReasons}`;
}

function buildHardConflictReason(reasons: string[]) {
  if (reasons.length === 0) return '';
  // 用户可读措辞：内部审计腔「需放宽条件：」直接漏给用户像系统报错
  // （audit-A q03 整页 12/12 前缀刷屏被打到 4 分）。
  return `不完全符合你的要求（${reasons.slice(0, 3).join('；')}），列为备选`;
}

function isAlternativeRecommendation(item: AiRecommendationItem) {
  return (item.reason || '').startsWith('不完全符合你的要求（');
}

function markAsAlternativeRecommendation(
  item: AiRecommendationItem,
  reasons: string[],
): AiRecommendationItem {
  const conflictReason = buildHardConflictReason(reasons);
  const originalReason = stripTerminalPunctuation(item.reason || '');
  return {
    ...item,
    reason: conflictReason
      ? `${conflictReason}。${originalReason || '这是当前候选池里最接近的替代线路。'}`
      : item.reason,
    matchedSignals: uniqueStrings([
      conflictReason,
      ...item.matchedSignals.filter((signal) => !signal.startsWith('不完全符合你的要求（')),
    ]).slice(0, 5),
  };
}

function auditAiRecommendations(
  aiItems: AiRecommendationItem[],
  localItems: AiRecommendationItem[],
  candidateTours: AiRecommendationCandidate[],
  intent: AiTravelIntent | null,
): AiRecommendationItem[] {
  const primitiveByTourId = new Map(candidateTours.map((tour) => [tour.id, buildTourPrimitive(tour)]));
  const auditedAiItems: AiRecommendationItem[] = [];
  const alternativeItems: AiRecommendationItem[] = [];

  for (const item of aiItems) {
    const primitive = primitiveByTourId.get(item.tourId);
    if (!primitive) continue;

    const conflictReasons = getPrimitiveConflictReasons(intent, primitive);
    const auditNote = getAuditNote(conflictReasons);
    if (conflictReasons.length > 0) {
      alternativeItems.push(markAsAlternativeRecommendation(
        {
          ...item,
          score: Math.min(Math.max(1, item.score), 28),
        },
        conflictReasons,
      ));
      continue;
    }

    auditedAiItems.push({
      ...item,
      reason: auditNote && item.reason
        ? `${item.reason}（${auditNote.replace('审计提示：', '')}）`
        : item.reason,
      matchedSignals: auditNote
        ? [auditNote, ...item.matchedSignals.filter((signal) => !signal.startsWith('审计提示'))].slice(0, 5)
        : item.matchedSignals,
    });
  }

  const auditedIds = new Set([
    ...auditedAiItems.map((item) => item.tourId),
    ...alternativeItems.map((item) => item.tourId),
  ]);
  const supplementalItems = localItems
    .filter((item) => !auditedIds.has(item.tourId))
    .slice(0, MAX_AI_RANKED_ITEMS);

  return [...auditedAiItems, ...alternativeItems, ...supplementalItems]
    .slice(0, MAX_AI_RANKED_ITEMS);
}

function auditAiRecommendationsStrict(
  aiItems: AiRecommendationItem[],
  localItems: AiRecommendationItem[],
  candidateTours: AiRecommendationCandidate[],
  intent: AiTravelIntent | null,
): AiRecommendationItem[] {
  const primitiveByTourId = new Map(candidateTours.map((tour) => [tour.id, buildTourPrimitive(tour)]));
  const seenTourIds = new Set<string>();
  const validAiItems: AiRecommendationItem[] = [];
  const alternativeAiItems: AiRecommendationItem[] = [];
  const validLocalItems: AiRecommendationItem[] = [];
  const alternativeLocalItems: AiRecommendationItem[] = [];

  const pushAudited = (
    item: AiRecommendationItem,
    preferredBucket: AiRecommendationItem[],
    alternativeBucket: AiRecommendationItem[],
  ) => {
    if (seenTourIds.has(item.tourId)) return;
    const primitive = primitiveByTourId.get(item.tourId);
    if (!primitive) return;
    seenTourIds.add(item.tourId);

    const conflictReasons = getPrimitiveConflictReasons(intent, primitive);
    if (conflictReasons.length > 0) {
      alternativeBucket.push(markAsAlternativeRecommendation(item, conflictReasons));
      return;
    }

    preferredBucket.push(item);
  };

  aiItems.forEach((item) => pushAudited(item, validAiItems, alternativeAiItems));
  localItems.forEach((item) => pushAudited(item, validLocalItems, alternativeLocalItems));

  const result = [
    ...validAiItems,
    ...validLocalItems,
    ...alternativeAiItems,
    ...alternativeLocalItems,
  ];
  // 死局封顶：合规项（valid*）为空说明本轮约束下没有任何线路真正达标，
  // 此时无限展示"需放宽条件"的备选墙等于整页系统报错（audit-A q03 实测
  // 12/12 前缀刷屏被打到 4 分），备选总数封 6 条。
  if (validAiItems.length + validLocalItems.length === 0 && alternativeAiItems.length + alternativeLocalItems.length > 6) {
    return [...alternativeAiItems, ...alternativeLocalItems].slice(0, 6);
  }
  return result.slice(0, MAX_AI_RANKED_ITEMS);
}

// 历史上的复合体验二次硬过滤已删除（1a91e0652）：AI 的选择顺序就是结果顺序，
// 未覆盖条件由文案层写成待核实项。保留函数只做条数上限，签名不动以稳住 4 处测试引用。
function keepAiItemsForCompoundExperience(
  items: AiRecommendationItem[],
  _candidateTours: AiRecommendationCandidate[],
  userText: string,
) {
  const coverageTerms = getCoverageTermsForQuality(userText);
  if (coverageTerms.length < 2 || items.length === 0) return items;
  return items.slice(0, MAX_AI_SELECTED_ITEMS);
}

function normalizeIntent(value: unknown): AiTravelIntent | null {

  if (!value || typeof value !== 'object') return null;
  const raw = value as AiTravelIntent;
  return {
    tripDays: raw.tripDays ? Number(raw.tripDays) : null,
    tripDaysMin: raw.tripDaysMin ? Number(raw.tripDaysMin) : null,
    tripDaysMax: raw.tripDaysMax ? Number(raw.tripDaysMax) : null,
    departureWithinDays: raw.departureWithinDays ? Number(raw.departureWithinDays) : null,
    departureWeekdays: Array.isArray(raw.departureWeekdays)
      ? raw.departureWeekdays.map(Number).filter((day) => Number.isInteger(day) && day >= 0 && day <= 6)
      : [],
    returnWeekdays: Array.isArray(raw.returnWeekdays)
      ? raw.returnWeekdays.map(Number).filter((day) => Number.isInteger(day) && day >= 0 && day <= 6)
      : [],
    departureTimeOfDay: raw.departureTimeOfDay || null,
    destinationHints: Array.isArray(raw.destinationHints) ? raw.destinationHints.map(String).filter(Boolean) : [],
    boardingHints: Array.isArray(raw.boardingHints) ? raw.boardingHints.map(String).filter(Boolean) : [],
    budgetMin: raw.budgetMin ? Number(raw.budgetMin) : null,
    budgetMax: raw.budgetMax ? Number(raw.budgetMax) : null,
    budgetHardLimit: raw.budgetHardLimit === true,
    travelStyle: Array.isArray(raw.travelStyle) ? raw.travelStyle.map(String).filter(Boolean) : [],
    mustHave: Array.isArray(raw.mustHave) ? raw.mustHave.map(String).filter(Boolean) : [],
    avoid: Array.isArray(raw.avoid) ? raw.avoid.map(String).filter(Boolean) : [],
    weatherSensitivity: Array.isArray(raw.weatherSensitivity)
      ? raw.weatherSensitivity.map(String).filter(Boolean)
      : [],
    semanticFocus: Array.isArray(raw.semanticFocus) ? raw.semanticFocus.map(String).filter(Boolean) : [],
    nearestAlternativeOkay: typeof raw.nearestAlternativeOkay === 'boolean' ? raw.nearestAlternativeOkay : null,
    budgetPriority: ['low', 'balanced', 'premium'].includes(String(raw.budgetPriority))
      ? raw.budgetPriority as AiTravelIntent['budgetPriority']
      : null,
    refinementMode: ['new_search', 'refine_previous', 'broaden', 'replace_destination'].includes(String(raw.refinementMode))
      ? raw.refinementMode as AiTravelIntent['refinementMode']
      : null,
    confidence: Number.isFinite(Number(raw.confidence)) ? Number(raw.confidence) : undefined,
  };
}

function attachTurnSemanticContext(
  intent: AiTravelIntent | null,
  userText: string,
  options: { allowPublicInterest: boolean },
): AiTravelIntent | null {
  if (!intent && !userText) return null;
  const nextIntent: AiTravelIntent = intent ? { ...intent } : { departureWeekdays: [] };
  if (options.allowPublicInterest && hasPublicInterestLanguage(userText)) {
    nextIntent.semanticFocus = uniqueStrings([
      ...(nextIntent.semanticFocus || []),
      ...getPublicInterestSemanticAnchors(userText),
    ]);
  }
  // 上车地意图：代码侧确定性提取（模型未必可靠区分"X上车"与"想去X"）。
  // 点名上车地的地名同时会从目的地提示里剔除，避免语义错位。
  const boardingHints = collectBoardingHints(userText);
  if (boardingHints.length > 0) {
    nextIntent.boardingHints = uniqueStrings([
      ...(nextIntent.boardingHints || []),
      ...boardingHints,
    ]);
    nextIntent.destinationHints = (nextIntent.destinationHints || []).filter(
      (hint) =>
        !boardingHints.some((place) => hint.includes(place) || place.includes(hint)),
    );
  }
  return nextIntent;
}

function normalizeDepartureTimeOfDay(value: unknown): AiTravelIntent['departureTimeOfDay'] {
  return ['morning', 'afternoon', 'evening', 'night', 'any'].includes(String(value))
    ? value as AiTravelIntent['departureTimeOfDay']
    : null;
}

function mergeIntentWithMemory(
  intent: AiTravelIntent | null,
  memory: AiPreferenceMemory | null | undefined,
): AiTravelIntent | null {
  if (!intent && !memory) return null;
  const positivePreferences = uniqueStrings([
    ...(intent?.travelStyle || []),
    ...(intent?.mustHave || []),
  ]);
  const currentAvoid = intent?.avoid || [];
  const inheritedAvoid = memory?.avoid || [];
  const avoid = currentAvoid.length > 0
    ? currentAvoid
    : inheritedAvoid.filter((term) =>
        !positivePreferences.some((preference) => preferenceMentionsTerm(preference, term)),
      );

  return {
    ...(intent || {}),
    destinationHints: intent?.destinationHints?.length ? intent.destinationHints : memory?.destinationHints || [],
    travelStyle: intent?.travelStyle?.length ? intent.travelStyle : memory?.travelStyle || [],
    mustHave: intent?.mustHave?.length ? intent.mustHave : memory?.mustHave || [],
    semanticFocus: intent?.semanticFocus?.length ? intent.semanticFocus : memory?.semanticFocus || [],
    avoid,
    weatherSensitivity: intent?.weatherSensitivity?.length
      ? intent.weatherSensitivity
      : memory?.weatherSensitivity || [],
    nearestAlternativeOkay: intent?.nearestAlternativeOkay ?? memory?.nearestAlternativeOkay ?? null,
    budgetMin: intent?.budgetMin ?? memory?.budgetMin ?? null,
    budgetMax: intent?.budgetMax ?? memory?.budgetMax ?? null,
    budgetPriority: intent?.budgetPriority ?? memory?.budgetPriority ?? null,
    tripDays: intent?.tripDays ?? memory?.tripDays ?? null,
    tripDaysMin: intent?.tripDaysMin ?? memory?.tripDaysMin ?? null,
    tripDaysMax: intent?.tripDaysMax ?? memory?.tripDaysMax ?? null,
    departureWithinDays: intent?.departureWithinDays ?? memory?.departureWithinDays ?? null,
    departureWeekdays: intent?.departureWeekdays?.length
      ? intent.departureWeekdays
      : memory?.departureWeekdays || [],
    departureTimeOfDay: normalizeDepartureTimeOfDay(intent?.departureTimeOfDay ?? memory?.departureTimeOfDay),
    refinementMode: intent?.refinementMode ?? memory?.refinementMode ?? null,
  };
}

function normalizeBudgetPriorityByUserText(
  intent: AiTravelIntent | null,
  userText: string,
): AiTravelIntent | null {
  if (!intent?.budgetPriority) return intent;
  if (hasExplicitBudgetPriorityText(userText)) return intent;
  return {
    ...intent,
    budgetPriority: null,
  };
}

function hasExplicitBudgetBoundsText(userText: string) {
  return Boolean(parseBudget(normalizeText(userText)));
}

function hasExplicitBudgetPriorityText(userText: string) {
  const normalizedText = userText.replace(/\s+/g, '');
  return /便宜|低价|性价比|省钱|穷游|划算|实惠|不贵|越低越好|能省则省|高端|奢华|豪华|贵一点|品质|不差钱|预算不限|不考虑钱|不计成本|预算充足|要住最好的|只求最好|越贵越好|预算紧张/.test(normalizedText);
}

// 预算优先级文本解析：premium=不考虑钱/要住最好的类，low=穷游/省钱类。
// 这是意图理解（NLU）而非匹配补丁——bp 此前从未从文本解析，premium 排序
// 逻辑等于死代码。
function parseBudgetPriorityFromText(normalizedText: string): AiTravelIntent['budgetPriority'] {
  if (/不考虑钱|不计成本|预算充足|预算不是问题|要住最好的|只求最好|越贵越好|贵有贵的道理|不差钱|预算不限/.test(normalizedText)) return 'premium';
  // "便宜/实惠/经济"没有数字，也是明确的省钱诉求——不带金额的低价偏好
  // 此前完全丢失（"便宜的沙滩旅游"里便宜对排序零贡献）。
  if (/穷游|能省则省|越便宜越好|省钱为主|预算紧张|便宜|实惠|经济|低价|省钱|性价比|划算/.test(normalizedText)) return 'low';
  return null;
}

function sanitizeAiBudgetBoundsForTurn(
  intent: AiTravelIntent | null,
  userText: string,
): AiTravelIntent | null {
  const hasBudgetBounds = hasExplicitBudgetBoundsText(userText);
  const hasBudgetPriority = hasExplicitBudgetPriorityText(userText);
  if (!intent?.budgetMax && !intent?.budgetMin && (!intent || !intent.budgetPriority || hasBudgetPriority)) {
    return intent;
  }
  if (hasBudgetBounds) {
    return hasBudgetPriority
      ? intent
      : {
          ...intent,
          budgetPriority: null,
        };
  }
  return {
    ...intent,
    budgetMin: null,
    budgetMax: null,
    budgetPriority: null,
  };
}

function hasExplicitWeatherLanguage(userText: string) {
  const normalizedText = normalizeText(userText);
  return /(天气|气温|温度|下雨|降雨|暴雨|雷暴|台风|预报|季节|避暑|怕热|闷热|风浪)/.test(normalizedText);
}

function hasExplicitDepartureUrgencyText(userText: string) {
  const normalizedText = userText.replace(/\s+/g, '');
  return /(近期|最近|尽快|马上|本周|这周|这几天|未来\d+天|下周|端午|暑假|周末)/.test(normalizedText);
}

function getExplicitDestinationHintsFromText(userText: string) {
  return collectDestinationHints(normalizeText(userText));
}

function normalizeGroundingText(value: string) {
  return normalizeText(value).replace(/[\s,，。！？、:：;；"'“”‘’()（）[\]【】/\\|`-]+/g, '');
}

function isAiInferredPreferenceGrounded(term: string, params: {
  userText: string;
  hardIntent: AiTravelIntent | null;
}) {
  const normalizedTerm = normalizeGroundingText(term);
  if (!normalizedTerm) return false;

  const normalizedUserText = normalizeGroundingText(params.userText);
  if (normalizedUserText.includes(normalizedTerm)) return true;

  const hardTerms = uniqueStrings([
    ...(params.hardIntent?.destinationHints || []),
    ...(params.hardIntent?.travelStyle || []),
    ...(params.hardIntent?.mustHave || []),
    ...(params.hardIntent?.semanticFocus || []),
    ...(params.hardIntent?.avoid || []),
    ...(params.hardIntent?.weatherSensitivity || []),
  ]).map((value) => normalizeGroundingText(value));
  if (hardTerms.includes(normalizedTerm)) return true;

  if (/联游|深度游|深度|近期可走|近期出发|尽快出发/.test(term)) {
    return normalizedUserText.includes(normalizedTerm);
  }

  if (/天气|气温|温度|下雨|降雨|暴雨|雷暴|台风|季节|避暑|怕热|闷热|风浪/.test(term)) {
    return hasExplicitWeatherLanguage(params.userText);
  }

  const termDestinations = collectDestinationHints(normalizeText(term));
  if (termDestinations.length > 0) {
    const explicitDestinations = uniqueStrings([
      ...getExplicitDestinationHintsFromText(params.userText),
      ...(params.hardIntent?.destinationHints || []),
    ]);
    return termDestinations.every((destination) => explicitDestinations.includes(destination));
  }

  if (/预算|元|便宜|低价|高端|豪华|性价比/.test(term)) {
    return hasExplicitBudgetBoundsText(params.userText) || hasExplicitBudgetPriorityText(params.userText);
  }

  if (/近期|最近|本周|下周|马上|尽快/.test(term)) {
    return hasExplicitDepartureUrgencyText(params.userText);
  }

  return normalizedUserText.includes(normalizedTerm);
}

function sanitizeAiPreferenceArraysForTurn(
  intent: AiTravelIntent | null,
  params: {
    userText: string;
    hardIntent: AiTravelIntent | null;
  },
): AiTravelIntent | null {
  if (!intent) return intent;

  return {
    ...intent,
    travelStyle: (intent.travelStyle || []).filter((term) => isAiInferredPreferenceGrounded(term, params)),
    mustHave: (intent.mustHave || []).filter((term) => isAiInferredPreferenceGrounded(term, params)),
    semanticFocus: (intent.semanticFocus || []).filter((term) => isAiInferredPreferenceGrounded(term, params)),
    weatherSensitivity: hasExplicitWeatherLanguage(params.userText)
      ? intent.weatherSensitivity || []
      : [],
  };
}

function sanitizeAiSemanticNotesForTurn(
  notes: AiRecommendationSemanticNotes | undefined,
  params: {
    userText: string;
    hardIntent: AiTravelIntent | null;
  },
): AiRecommendationSemanticNotes | undefined {
  if (!notes) return undefined;

  const softCriteria = notes.softCriteria.filter((term) => isAiInferredPreferenceGrounded(term, params));
  const cannotAssert = notes.cannotAssert.filter((term) => isAiInferredPreferenceGrounded(term, params));
  const worldKnowledgeUse = notes.worldKnowledgeUse && isAiInferredPreferenceGrounded(notes.worldKnowledgeUse, params)
    ? notes.worldKnowledgeUse
    : undefined;
  const caveat = notes.caveat && isAiInferredPreferenceGrounded(notes.caveat, params)
    ? notes.caveat
    : undefined;

  return worldKnowledgeUse || softCriteria.length > 0 || cannotAssert.length > 0 || caveat
    ? {
        worldKnowledgeUse,
        softCriteria,
        cannotAssert,
        caveat,
      }
    : undefined;
}

function buildPreferenceMemoryIntentForTurn(
  intent: AiTravelIntent | null,
  params: {
    userText: string;
    hardIntent: AiTravelIntent | null;
  },
): AiTravelIntent | null {
  if (!intent) return intent;

  const sanitized = sanitizeAiPreferenceArraysForTurn(intent, params);
  if (!sanitized) return sanitized;

  return {
    ...sanitized,
    weatherSensitivity: hasExplicitWeatherLanguage(params.userText)
      ? sanitized.weatherSensitivity || []
      : [],
  };
}

function normalizeMessagesForProvider(messages: ReturnType<typeof buildAiMessages>) {
  const systemMessages = messages.filter((message) => message.role === 'system');
  const nonSystemMessages = messages.filter((message) => message.role !== 'system');
  if (systemMessages.length <= 1) return messages;

  return [
    {
      role: 'system' as const,
      content: systemMessages.map((message) => message.content).join('\n\n'),
    },
    ...nonSystemMessages,
  ];
}

// 分类头的独立超时上限：它是链路上的可选步骤（失败即退回词面 fallback），
// 不该沿用主调用的 75s/180s 预算让用户白等。12s 覆盖分类头实测的典型往返
// （4-8s）并留出抖动余量；超时按失败处理，直接降到 fallback 继续往下走。
const AI_CLASSIFIER_TIMEOUT_MS = 4000;

/**
 * 把多个 AbortSignal 并联成一个：任一方 abort，合成的 signal 立即 abort，
 * 并把原因透传下去。用于"竞速控制器 / 超时计时器"与"用户取消"同时生效的场景——
 * 早先的写法是直接覆盖 signal，用户点取消后底层 fetch 收不到信号，
 * 请求会白跑到超时，手机上因此叠加出多个 35s 的在途请求。
 *
 * 只有一个信号时直接返回它，不额外造对象（无监听泄漏、无额外开销）。
 */
function mergeAbortSignals(
  ...signals: Array<AbortSignal | undefined | null>
): AbortSignal | undefined {
  const active = signals.filter((signal): signal is AbortSignal => Boolean(signal));
  if (active.length === 0) return undefined;
  if (active.length === 1) return active[0];
  if (active.some((signal) => signal.aborted)) {
    return AbortSignal.abort(active.find((signal) => signal.aborted)?.reason);
  }
  // AbortSignal.any 在目标环境缺失时退回手写实现（Safari 17.4 之前没有）。
  if (typeof AbortSignal.any === 'function') return AbortSignal.any(active);

  const controller = new AbortController();
  const abort = (event: Event) => {
    const source = event.target as AbortSignal | null;
    controller.abort(source?.reason);
  };
  for (const signal of active) {
    signal.addEventListener('abort', abort, { once: true });
  }
  // 合成 signal 被 abort 后撤掉监听，避免长时间存活的用户信号累积监听器。
  controller.signal.addEventListener('abort', () => {
    for (const signal of active) signal.removeEventListener('abort', abort);
  }, { once: true });
  return controller.signal;
}

// 自建代理端点（Worker 反代）：前端唯一的默认入口，也是唯一一条自己有
// 上游预算（25s）的链路。判定只锚定端点，不按模型名（AGENTS.md）。
function isSelfHostedAiProxy(config: AiProviderConfig) {
  return config.baseUrl.toLowerCase().includes('ai.114124.xyz');
}

// 首包头超时只给自建代理挂：provider 预算本来就更短时无需再加一道。
function getProviderHeaderTimeoutMs(config: AiProviderConfig, overrideMs?: number) {
  if (!isSelfHostedAiProxy(config)) return undefined;
  if (getProviderTimeoutMs(config, overrideMs) <= AI_PROXY_RESPONSE_HEADER_TIMEOUT_MS) return undefined;
  return AI_PROXY_RESPONSE_HEADER_TIMEOUT_MS;
}

function getProviderTimeoutMs(config: AiProviderConfig, overrideMs?: number) {
  if (overrideMs && overrideMs > 0) return overrideMs;
  const providerKey = `${config.baseUrl} ${config.model}`.toLowerCase();
  // Experience note: free models often spend the first visible tokens on hidden
  // reasoning or sit behind a cold router. Keep the free tier patient enough to
  // survive CoT/network jitter.
  // 官方 api.deepseek.com 响应快，9s 快速失败让它尽快让位给前台竞速；
  // 但判定必须锚定端点而非模型名——用户自建网关代理的 deepseek（如
  // workbuddy 网关）首包要 10-30s，按名字命中 9s 会让 AI 永远不可用，
  // 用户看到的就全是本地模板兜底（"一点也不种草"的直接根因）。
  if (config.baseUrl.toLowerCase().includes('api.deepseek.com')) return AI_FAST_FALLBACK_TIMEOUT_MS;
  if (isGlmPrimaryStreamProvider(config)) return AI_THINKING_PROVIDER_TIMEOUT_MS;
  if (
    providerKey.includes('siliconflow') ||
    providerKey.includes('openrouter') ||
    providerKey.includes('modelscope') ||
    providerKey.includes('groq') ||
    providerKey.includes('mistral') ||
    providerKey.includes('bigmodel') ||
    providerKey.includes('qwen') ||
    providerKey.includes('z.ai') ||
    providerKey.includes('glm')
  ) {
    return AI_FREE_PROVIDER_TIMEOUT_MS;
  }
  return AI_DEFAULT_PROVIDER_TIMEOUT_MS;
}

function getProviderRequestHeaders(config: AiProviderConfig): Record<string, string> {
  // header 构造是 latin1 的最后一道关口：无论配置从哪个路径装配（面板输入、
  // localStorage、env），这里都必须保证值可安全进 fetch，否则浏览器在发出前
  // 直接抛 non ISO-8859-1，整轮 AI 未发先死。
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  // 无 key 的公开线路（浏览器直连兜底）不能带 Authorization：ovh 回 403、
  // aihorde 回 401，都是实测出来的坑。
  const apiKey = sanitizeAiConfigText(config.apiKey);
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  if (`${config.baseUrl} ${config.model}`.toLowerCase().includes('openrouter')) {
    headers['HTTP-Referer'] = 'https://nuctori.github.io/EverywhereWeGoGz/';
    headers['X-OpenRouter-Title'] = 'EverywhereWeGoGz';
  }
  return headers;
}

function shouldUseLiteAiPrompt(config: AiProviderConfig) {
  // 判定只锚定端点（AGENTS.md：模型判定不得按模型名子串分类）。用户自建网关
  // 常把任意模型名（含 glm/qwen 之类子串）挂在自有域名下，按名字命中会把这些
  // 端点降级成 lite prompt，丢掉完整文案能力——GLM 主力端点走的是完整 prompt，
  // 这里是"是否值得赌免费弱模型"的问题，只能由端点回答。
  const baseUrl = config.baseUrl.toLowerCase();
  return (
    baseUrl.includes('openrouter') ||
    baseUrl.includes('siliconflow') ||
    baseUrl.includes('modelscope') ||
    baseUrl.includes('groq') ||
    baseUrl.includes('mistral') ||
    // 阿里百炼 / 通义端点（DashScope 兼容模式）。
    baseUrl.includes('dashscope.aliyuncs.com') ||
    baseUrl.includes('/compatible-mode')
  );
}

// GLM 主力供应商：自建代理（ai.114124.xyz，Worker 首选上游即 bigmodel GLM）
// 与 GLM 官方端点（z.ai / bigmodel.cn，同一套 v4 API）。它们共享两条待遇：
// ① SSE 流式 + 180s 预算：25 条 items 全文生成实测 40-80s，非流式 45s 档会把
//    正常响应掐死在半路，流式还能让面板实时看到生成进度。
// ② thinking 强制 disabled：GLM-4.7-Flash 的思维链在结构化大任务上会进
//    "逐字段检查 schema"的死循环（2026-10-14 实测复现：16384 token 全被思维链
//    烧光、正文 0 字节；升压 32k 重试也只是让模型多写了两段就在 intentNotes
//    后被掐断——合法 JSON 但没有 items，整轮 AI 落进本地补位）。该模型的
//    thinking 只认 enabled/disabled，传 low 会被无视照常全量思考，只能关。
function isGlmPrimaryStreamProvider(config: AiProviderConfig) {
  const providerKey = `${config.baseUrl} ${config.model}`.toLowerCase();
  return (
    providerKey.includes('api.z.ai') ||
    providerKey.includes('open.bigmodel.cn') ||
    isSelfHostedAiProxy(config)
  );
}

function buildAiRequestBody(
  config: AiProviderConfig,
  messages: ReturnType<typeof buildAiMessages>,
  maxTokens?: number,
  streaming = false,
) {
  const providerKey = `${config.baseUrl} ${config.model}`.toLowerCase();
  const body: Record<string, unknown> = {
    model: config.model,
    messages: normalizeMessagesForProvider(messages),
    // 略高于保守值：让模型在候选比较里保留主观取舍的余地，JSON 模式下仍稳定。
    temperature: 0.35,
    // GLM 主力正文需求 3600（25 条 items 全文实测 ~2600 token）即够，
    // 不再为思维链抬 16k 地板；正文真吃满预算走 tokens_seen 升压重试兜底。
    max_tokens: maxTokens ?? 2048,
    response_format: { type: 'json_object' },
    // 思维链对 GLM 一律显式关死：GLM-4.7-Flash 开 thinking 会在结构化任务上
    // 死循环吃满输出预算（见 isGlmPrimaryStreamProvider 注释），显式 disabled
    // 同时防上游将来把默认值改成开。其他供应商收到的也是 disabled（Worker 对
    // siliconflow/openrouter 会剥离该参数，其余端点实测忽略不报错）。
    thinking: { type: 'disabled' },
    ...(streaming
      ? {
          stream: true,
          // 流式下 usage 在末尾 chunk 回传；include_usage 让 OpenAI 兼容端点
          // 显式附带 token 统计，非流式路径的 usage 口径保持不变。
          stream_options: { include_usage: true },
        }
      : {}),
  };

  if (providerKey.includes('openrouter')) {
    body.reasoning = { effort: 'none', exclude: true };
    body.include_reasoning = false;
  }

  return JSON.stringify(body);
}

// Retry-After 两种写法都要认：秒数（"60"）和 HTTP 日期。
// 解析不出来就返回 null，调用方退回原来的固定 4s 退避，不拿坏值去算等待。
function parseRetryAfterMs(value: string | null): number | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (/^\d+$/.test(trimmed)) return Number(trimmed) * 1000;
  const at = Date.parse(trimmed);
  if (!Number.isFinite(at)) return null;
  return Math.max(0, at - Date.now());
}

function normalizeAiProviderError(error: unknown, config: AiProviderConfig) {
  if (error instanceof DOMException && error.name === 'AbortError') {
    return new Error(`AI API timeout [${config.model}] after ${getProviderTimeoutMs(config)}ms`);
  }
  if (error instanceof Error) return error;
  return new Error(`AI API failed [${config.model}]`);
}

function isPaidFallbackProvider(config: AiProviderConfig) {
  // 只有官方付费端点才算"付费兜底"（串行、不进前台竞速）。按模型名含
  // deepseek 判定会把用户自建网关的 deepseek 主力模型也打入兜底队列，
  // 让它失去前台竞速资格。
  return config.baseUrl.toLowerCase().includes('api.deepseek.com');
}

async function callSingleAiProvider(params: {
  config: AiProviderConfig;
  messages: ReturnType<typeof buildAiMessages>;
  liteMessages?: ReturnType<typeof buildLiteAiMessages>;
  maxTokens?: number;
  liteMaxTokens?: number;
  fetchRankingTask?: AiRecommendationRequest['fetchRankingTask'];
  qualityCheck?: (response: unknown, config: AiProviderConfig) => string | null;
  signal?: AbortSignal;
  // 期望的响应 schema：recommendation（默认，须含 items）| search-plan（检索规划，须含 queries）。
  // 此前规划调用复用主解析、被强制要求 items，导致多轮检索规划对所有供应商 100% 抛
  // schema_invalid，规划功能自上线起从未生效。
  schema?: 'recommendation' | 'search-plan';
  // 覆盖供应商默认超时预算（见 getProviderTimeoutMs）：分类头等可选步骤用它压短上限。
  timeoutMs?: number;
  // GLM 主力流式增量回调（仅其 SSE 路径触发）。
  onStreamDelta?: (delta: AiStreamDelta) => void;
  // 流式增量条目回调：用于边生成边展示。
  onPartialItems?: (items: unknown[], order?: unknown[]) => void;
}) {
  const { config } = params;
  const url = getChatCompletionsUrl(config.baseUrl);
  const useLitePrompt = shouldUseLiteAiPrompt(config) && Boolean(params.liteMessages);
  const messages = useLitePrompt && params.liteMessages ? params.liteMessages : params.messages;
  const maxTokens = useLitePrompt
    ? params.liteMaxTokens ?? Math.min(params.maxTokens ?? 1600, 640)
    : params.maxTokens;
  // GLM 主力走 SSE 流式：长生成（40-80s）有实时进度可见，且空闲超时只掐
  // 真死流不误杀慢响应；免费/兜底模型保持非流式（响应快，且前台竞速按
  // 整包对比更简单）。
  const streaming = isGlmPrimaryStreamProvider(config);
  // tokens_seen（正文吃满输出预算）重试时升压 max_tokens：同参重试对这类
  // 失败是确定性复现，只有抬预算才有恢复机会。
  let activeMaxTokens = maxTokens;
  let requestBody = buildAiRequestBody(config, messages, activeMaxTokens, streaming);
  let providerLastError: Error | null = null;
  // tokens_seen 升压重试必须可以连续两次：首次升到地板×2，被掐断后还能再翻倍到
  // 封顶。原实现一旦进入第 2 次尝试，attempt 已是 1，升压条件 attempt===0 恒假，
  // 第二次重发的是同一份预算——对大 prompt 就是确定性复现（GLM 半截正文现场）。
  let tokenEscalations = 0;
  // 命中 429/5xx 时记录状态码：决定重试前用快退避还是限频级退避。
  let lastRateLimitedStatus = 0;
  // 429 带回的 Retry-After：优先按网关给的时间等，等不到就别重试同一家。
  let lastRetryAfterMs: number | null = null;

  // 总尝试次数 = 首发 + 两次升压：升压重试是"同参必败"的唯一出路，必须给够。
  const maxAttempts = 3;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    let shouldRetry = attempt < maxAttempts - 1;
    // 每次尝试都要拿自己的 Retry-After：上一轮的等待窗口不能泄漏到这一轮。
    lastRetryAfterMs = null;
    try {
      // 用户取消后不再重试/升压：那只会把已放弃的请求再发一遍。
      if (params.signal?.aborted) throw new DOMException('AI request cancelled', 'AbortError');
      // 每次重试/切换供应商先撤回上一份临时结果，不能混合不同响应。
      params.onPartialItems?.([]);
      return await consumeWithFetchTimeout(
        url,
        {
          method: 'POST',
          headers: getProviderRequestHeaders(config),
          body: requestBody,
          signal: params.signal,
        },
        getProviderTimeoutMs(config, params.timeoutMs),
        async (response) => {
          if (!response.ok) {
            const errorBody = await response.text();
            let providerMessage = response.statusText || '';
            shouldRetry = response.status === 429 || response.status >= 500;
            // 只有 429（真的被限流）才值得用 4s 长退避等配额恢复。
            // 5xx（502/503/504 这类网关抖动）不是配额问题，等 4 秒既等不来配额，
            // 又白白把一次点击拖长 8 秒——实测复测时三连 502 就是这样把
            // 一个 344 token 的小请求拖到 27s 的。5xx 走短退避尽快重试。
            lastRateLimitedStatus = shouldRetry && response.status === 429 ? response.status : 0;
            lastRetryAfterMs = shouldRetry && response.status === 429
              ? parseRetryAfterMs(response.headers.get('Retry-After'))
              : null;
            if (errorBody) {
              try {
                const parsed = JSON.parse(errorBody) as {
                  error?: { message?: string; code?: string; type?: string };
                  message?: string;
                };
                providerMessage =
                  parsed.error?.message ||
                  parsed.message ||
                  parsed.error?.code ||
                  parsed.error?.type ||
                  providerMessage;
              } catch {
                providerMessage = errorBody.slice(0, 180) || providerMessage;
              }
            }
            // 网关/代理的回执带 X-EWG-Upstream 时一并写进错误原文：手机端面板
            // 只显示这一句（截 240 字），没有它就看不出是哪个上游挂的。
            const upstreamLabel = response.headers.get('X-EWG-Upstream') || '';
            const upstreamSuffix = upstreamLabel ? ` (upstream: ${upstreamLabel})` : '';
            throw new Error(
              providerMessage
                ? `AI API failed [${config.model}]: ${response.status} ${providerMessage}${upstreamSuffix}`
                : `AI API failed [${config.model}]: ${response.status}${upstreamSuffix}`,
            );
          }

          shouldRetry = false;
          const outcome = streaming
            ? await consumeAiStreamingResponse({
                response,
                config,
                schema: params.schema ?? 'recommendation',
                onStreamDelta: params.onStreamDelta,
                onPartialItems: params.onPartialItems,
                timeoutMs: params.timeoutMs,
                signal: params.signal,
              })
            // 非流式路径也走带标签的整包解析：网关无视 stream:false 回 SSE 时
            // 不允许炸出绕过错误口径的裸 SyntaxError。
            : await parseWholeJsonBody(response, config, params.schema ?? 'recommendation');
          const { parsed, reasoningText, usage } = outcome;
          const qualityIssue = params.qualityCheck?.(parsed, config);
          if (qualityIssue) {
            throw new Error(getAiProviderParseErrorLabel(config, 'quality_check_failed', qualityIssue));
          }
          return { parsed, reasoningText, usage, model: config.model };
        },
        {
          // A task has its own per-request timeout. The overall turn deadline still applies.
          headerTimeoutMs: params.fetchRankingTask ? undefined : getProviderHeaderTimeoutMs(config, params.timeoutMs),
          task: params.fetchRankingTask && ((signal) => params.fetchRankingTask!(requestBody, signal)),
          label: config.model,
        },
      );
    } catch (error) {
      if (params.signal?.aborted) throw new DOMException('AI request cancelled', 'AbortError');
      providerLastError = normalizeAiProviderError(error, config);
      // A durable result is immutable. Replaying it with a larger token budget cannot fix it.
      if (params.fetchRankingTask) break;
      if (providerLastError.message.includes('tokens_seen')) {
        // 升压不能受 attempt 限制：第二、三次尝试发的必须是更大的预算。
        shouldRetry = tokenEscalations < 2 && streaming;
        if (shouldRetry) {
          tokenEscalations += 1;
          activeMaxTokens = Math.min(
            Math.max(activeMaxTokens ?? 2048, AI_THINKING_MIN_MAX_TOKENS) * 2,
            AI_THINKING_MAX_TOKENS_CEILING,
          );
          requestBody = buildAiRequestBody(config, messages, activeMaxTokens, streaming);
        }
      }
      if (providerLastError.message.includes('timeout')) {
        shouldRetry = false;
      }
      // 5xx 是网关自身故障（不是本请求的错，也不是配额问题），重试同一个
      // 网关基本是确定性复现：实测三连 502 每次都要再等一轮。只重试一次
      // 兜住"偶发抖动"，之后立刻交给外层换下一个 provider——
      // 那边有 6 个候选端点，比在这里干等有效得多。
      // 错误文案形如 "AI API failed [glm-4.7-flash]: 502 Bad Gateway"，
      // 状态码紧跟在 "]: " 之后。
      if (/\]: 5\d\d\b/.test(providerLastError.message)) {
        shouldRetry = attempt === 0;
      }
      // 网关给的等待窗口超过耐心上限：等到了也早该换线路了，重试只会把同一个
      // IP 的限速桶再打一次（手机 CGNAT 共享出口时越打越满）。
      if (shouldRetry && lastRetryAfterMs !== null && lastRetryAfterMs > AI_PROVIDER_RETRY_AFTER_MAX_MS) {
        shouldRetry = false;
      }
      if (shouldRetry && attempt < maxAttempts - 1) {
        const retryDelay = lastRetryAfterMs !== null
          ? Math.max(AI_PROVIDER_RETRY_DELAY_MS, Math.min(lastRetryAfterMs, AI_PROVIDER_RETRY_AFTER_MAX_MS))
          : lastRateLimitedStatus
            ? AI_PROVIDER_RATE_RETRY_DELAY_MS
            : AI_PROVIDER_RETRY_DELAY_MS;
        lastRateLimitedStatus = 0;
        lastRetryAfterMs = null;
        await new Promise((resolve) => setTimeout(resolve, retryDelay));
      } else {
        break;
      }
    }
  }

  throw providerLastError || new Error(`AI API failed [${config.model}]`);
}

// 格式追问的总时长硬上限：从本轮请求开始算，超过就放弃追问直接走原有降级路径，
// 不允许"为了问一次格式"把用户等待时间再翻一倍。
const AI_FORMAT_CORRECTION_BUDGET_MS = 150_000;

/**
 * 描述模型这次 items 的形状问题，用于追问时把错误原文摆给模型看。
 * 只说事实（收到的是什么、要求的是什么），不猜模型意图。
 */
function describeAiItemsShapeIssue(aiResponse: { items?: unknown }) {
  const items = Array.isArray(aiResponse.items) ? aiResponse.items : [];
  if (items.length === 0) return 'items 是空数组，没有返回任何候选。';
  const first = items[0];
  if (Array.isArray(first)) {
    return `items 的元素是数组（位置数组，形如 ${JSON.stringify(first).slice(0, 120)}），要求的是对象 {tourId, score, reason, matchedSignals}。`;
  }
  if (first && typeof first === 'object') {
    const keys = Object.keys(first as Record<string, unknown>).slice(0, 8).join(', ');
    return `items 的元素是对象，但键是 [${keys}]，没有一个叫 tourId 且能对上候选 id。`;
  }
  return `items 的元素是 ${typeof first} 标量，要求的是对象 {tourId, score, reason, matchedSignals}。`;
}

/**
 * 受限格式追问：把上一轮的格式错误写进对话，请模型按 schema 原样重答一次。
 * 只在"一条可用候选都没救回来"时调用，因此不会让任何有结果的请求多等一轮。
 * 追问本身失败（超时/网络/仍不合格式）时返回 null，调用方照常走降级。
 */
async function requestAiFormatCorrection(params: {
  configs: AiProviderConfig[];
  messages: ReturnType<typeof buildAiMessages>;
  schema: 'recommendation' | 'search-plan';
  issue: string;
  startedAt: number;
  // 取消信号：它是本轮请求的一部分，必须能被一起掐断。
  signal?: AbortSignal;
}) {
  const elapsed = Date.now() - params.startedAt;
  if (elapsed > AI_FORMAT_CORRECTION_BUDGET_MS) return null;

  const correction = [
    '你上一条回复的 items 结构不符合约定，无法使用。',
    `具体情况：${params.issue}`,
    '请只输出一个 JSON 对象，items 的每一项都必须是对象，且 tourId 必须取自本轮候选里真实存在的 id，reason 和 matchedSignals 照原要求写。',
    '不要解释，不要用代码块包裹，直接输出 JSON。',
  ].join('\n');

  try {
    const call = await callAiApi({
      configs: params.configs,
      messages: [
        ...params.messages,
        { role: 'user', content: correction },
      ] as ReturnType<typeof buildAiMessages>,
      maxTokens: 3600,
      schema: params.schema,
      // 追问也是本轮的一部分：用户取消时它必须一起停，否则放弃之后
      // 还会再跑一次 3600 token 的生成。
      ...(params.signal ? { signal: params.signal } : {}),
    });
    return { call, parsed: call.parsed as { items?: unknown } & Record<string, unknown> };
  } catch {
    // 追问失败不改变原有语义：调用方随后照常抛 items_unmapped 并降级。
    return null;
  }
}

async function callAiApi(params: Parameters<typeof callAiApiWithinBudget>[0]) {
  if (!params.timeoutMs || params.timeoutMs <= 0) return callAiApiWithinBudget(params);
  const controller = new AbortController();
  const upstream = params.signal;
  const abort = () => controller.abort(upstream?.reason);
  if (upstream?.aborted) abort();
  else upstream?.addEventListener('abort', abort, { once: true });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error(`AI API timeout after ${params.timeoutMs}ms total budget`));
    }, params.timeoutMs);
  });
  try {
    return await Promise.race([
      callAiApiWithinBudget({ ...params, signal: controller.signal }),
      deadline,
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    upstream?.removeEventListener('abort', abort);
    controller.abort();
  }
}

async function callAiApiWithinBudget(params: {
  configs: AiProviderConfig[];
  messages: ReturnType<typeof buildAiMessages>;
  liteMessages?: ReturnType<typeof buildLiteAiMessages>;
  maxTokens?: number;
  liteMaxTokens?: number;
  fetchRankingTask?: AiRecommendationRequest['fetchRankingTask'];
  qualityCheck?: (response: unknown, config: AiProviderConfig) => string | null;
  schema?: 'recommendation' | 'search-plan';
  // 仅 GLM 主力供应商（SSE 流式路径）触发；竞速/兜底的整包路径不会回调。
  onStreamDelta?: (delta: AiStreamDelta) => void;
  // 流式增量条目：每凑齐一条完整的 items 元素就回调一次，用于边生成边展示。
  onPartialItems?: (items: unknown[], order?: unknown[]) => void;
  // 覆盖供应商默认超时预算（含前台竞速的聚合上限）：分类头等可选步骤用短上限。
  timeoutMs?: number;
  // 外部取消信号（用户点取消 / 组件卸载）：真正掐断底层 fetch。
  signal?: AbortSignal;
}) {
  // Keep the capability out of all fallback providers, including direct browser requests.
  const { fetchRankingTask, ...ordinary } = params;
  params = ordinary;
  const providerErrors: string[] = [];
  const foregroundConfigs = params.configs.filter((config) => !isPaidFallbackProvider(config));
  const fallbackConfigs = params.configs.filter(isPaidFallbackProvider);
  // GLM 主力单独优先串行：质量远好于免费小模型兜底池，若进 Promise.any 竞速，
  // "谁先完成用谁"会让浅而快的兜底模型常年抢走首发位。关掉思维链后主力
  // 通常 20-80s 完成，串行等待是可接受的代价。
  const thinkingConfigs = foregroundConfigs.filter(isGlmPrimaryStreamProvider);
  const nonThinkingForegroundConfigs = foregroundConfigs.filter(
    (config) => !isGlmPrimaryStreamProvider(config),
  );

  // 外部取消信号：与内部竞速控制器并联，任一方 abort 都掐断底层 fetch。
  // 分类头和主推荐都可能被用户取消，不能让它们在后台白跑完再丢结果。
  const userSignal = params.signal;
  const abortIfCancelled = () => {
    if (userSignal?.aborted) throw new DOMException('AI request cancelled', 'AbortError');
  };
  abortIfCancelled();

  for (const config of thinkingConfigs) {
    abortIfCancelled();
    try {
      if (fetchRankingTask && config === params.configs[0]) {
        try {
          return await callSingleAiProvider({ ...params, config, fetchRankingTask });
        } catch (error) {
          if (!(error instanceof Error && error.name === 'AiTaskUnsupportedError')) throw error;
          abortIfCancelled(); // Server rollback: only an explicit unsupported response permits synchronous reissue.
        }
      }
      return await callSingleAiProvider({ ...params, config });
    } catch (error) {
      providerErrors.push(
        error instanceof Error
          ? error.message.replace(/\s+/g, ' ').trim()
          : `AI API failed [${config.model}]`,
      );
    }
  }

  abortIfCancelled();
  if (nonThinkingForegroundConfigs.length > 0) {
    const controllers = nonThinkingForegroundConfigs.map(() => new AbortController());
    const foregroundErrors: string[] = [];
    let foregroundTimeoutId: ReturnType<typeof setTimeout> | null = null;
    const foregroundProviderPromise = Promise.any(
      nonThinkingForegroundConfigs.map((config, index) =>
        callSingleAiProvider({
          ...params,
          config,
          // 竞速控制器只负责超时/让位，用户取消必须并联进来——否则用户点取消后
          // 这些请求还会跑到超时才结束。
          signal: mergeAbortSignals(controllers[index].signal, userSignal),
        })
          .catch((error) => {
            const message = error instanceof Error
              ? error.message.replace(/\s+/g, ' ').trim()
              : `AI API failed [${config.model}]`;
            foregroundErrors.push(message);
            throw error;
          }),
      ),
    );
    const foregroundTimeoutPromise = new Promise<never>((_, reject) => {
      const timeoutAt = (timeoutMs: number) => {
        foregroundTimeoutId = setTimeout(() => {
          // 显式覆盖预算（分类头等可选步骤）不做"有 token 信号就放宽"的延期：
          // 那个机制是为长生成的主调用设计的，可选步骤必须硬性守住短上限。
          const honorOverride = Boolean(params.timeoutMs);
          const hasActiveTokenSignal = foregroundErrors.some((message) => message.includes('tokens_seen'));
          if (!honorOverride && timeoutMs < AI_FREE_PROVIDER_ACTIVE_FOREGROUND_TIMEOUT_MS && hasActiveTokenSignal) {
            if (foregroundTimeoutId) clearTimeout(foregroundTimeoutId);
            timeoutAt(AI_FREE_PROVIDER_ACTIVE_FOREGROUND_TIMEOUT_MS);
            return;
          }

          controllers.forEach((controller) => controller.abort());
          const detail = foregroundErrors.length > 0 ? `; ${foregroundErrors.join(' | ')}` : '';
          reject(new Error(`AI free provider foreground timeout after ${timeoutMs}ms${detail}`));
        }, timeoutMs);
      };

      timeoutAt(params.timeoutMs ?? AI_FREE_PROVIDER_FOREGROUND_TIMEOUT_MS);
    });
    try {
      const result = await Promise.race([foregroundProviderPromise, foregroundTimeoutPromise]);
      controllers.forEach((controller) => controller.abort());
      return result;
    } catch (error) {
      const errors = error instanceof AggregateError ? error.errors : [error];
      providerErrors.push(...errors.map((item) =>
        item instanceof Error ? item.message.replace(/\s+/g, ' ').trim() : 'AI API failed',
      ));
    } finally {
      if (foregroundTimeoutId) clearTimeout(foregroundTimeoutId);
      foregroundProviderPromise.catch(() => undefined);
      controllers.forEach((controller) => controller.abort());
    }
  }

  for (const config of fallbackConfigs) {
    abortIfCancelled();
    try {
      return await callSingleAiProvider({ ...params, config });
    } catch (error) {
      providerErrors.push(
        error instanceof Error
          ? error.message.replace(/\s+/g, ' ').trim()
          : `AI API failed [${config.model}]`,
      );
    }
  }

  abortIfCancelled();
  if (providerErrors.length > 1) {
    throw new Error(providerErrors.join(' | '));
  }
  throw new Error(providerErrors[0] || 'AI API failed');
}

// ====== 多轮检索：模型规划检索式 → 本地全量池执行 → 命中并入排序池 ======
type AiSearchCallResult = {
  parsed: unknown;
  reasoningText: string;
  usage: ReturnType<typeof summarizeAiUsage>;
  model: string;
};

type AiPlanningCallMessages = Array<{ role: 'system' | 'user' | 'assistant'; content: string }>;

function executeAiSearchRounds(
  candidatePool: AiRecommendationCandidate[],
  queries: string[],
  userText = '',
  specOverride?: ClassifiedDemandSpec,
) {
  const candidateById = new Map(candidatePool.map((tour) => [tour.id, tour]));
  const rounds: Array<{ query: string; hitCount: number; alignedCount?: number; topTitles: string[] }> = [];
  const merged: Array<{ tour: AiRecommendationCandidate; bestScore: number; query: string }> = [];
  const mergedById = new Map<string, { tour: AiRecommendationCandidate; bestScore: number; query: string }>();

  // 分离度门：需求规格优先来自分类头（原语主路径，profile 覆盖口径）；
  // 无分类结果时退回词面 fallback（buildExperienceDemandSpec，回避剥离
  // 内部闭环）。判定语义不变：满足任一需求且语料不碰回避词 = 贴合，
  // 回避命中只能补位；泛需求不设门，行为与既往一致。
  const demandQuery = specOverride ? null : buildLocalRecommendationQuery(userText);
  const demandAvoidHints = specOverride?.avoid ?? demandQuery?.avoidHints ?? [];
  const demandSpec = specOverride?.demands ?? buildExperienceDemandSpec(userText, demandAvoidHints);
  const coverageMode = specOverride?.source === 'classifier' ? 'profile' : 'lexical';
  const satisfiedOf = (tour: AiRecommendationCandidate) =>
    getDemandSatisfiedCount(demandSpec, buildTourPrimitive(tour), coverageMode);
  const avoidCorpusTerms = expandAvoidHintsForCorpus(demandAvoidHints);
  const hitsAvoid = (tour: AiRecommendationCandidate) =>
    avoidCorpusTerms.length > 0 &&
    avoidCorpusTerms.some((hint) => getSearchCorpus(tour).includes(hint));
  const isAlignedWithDemand = demandSpec.length > 0 || demandAvoidHints.length > 0
    ? (tour: AiRecommendationCandidate) => !hitsAvoid(tour) && (demandSpec.length === 0 || satisfiedOf(tour) > 0)
    : null;
  const bySatisfactionThenScore = (left: { tour: AiRecommendationCandidate; bestScore: number }, right: { tour: AiRecommendationCandidate; bestScore: number }) =>
    satisfiedOf(right.tour) - satisfiedOf(left.tour) || right.bestScore - left.bestScore;

  for (const query of queries) {
    const hits = localRecommendations(candidatePool, query);
    const top = hits.slice(0, 36);
    const alignedCount = isAlignedWithDemand
      ? top.filter((item) => {
          const tour = candidateById.get(item.tourId);
          return tour ? isAlignedWithDemand(tour) : false;
        }).length
      : undefined;
    rounds.push({
      query,
      hitCount: hits.length,
      ...(alignedCount !== undefined ? { alignedCount } : {}),
      topTitles: top
        .slice(0, 6)
        .map((item) => candidateById.get(item.tourId)?.title ?? item.tourId),
    });
    for (const item of top) {
      const tour = candidateById.get(item.tourId);
      if (!tour) continue;
      const existing = mergedById.get(tour.id);
      if (existing) {
        existing.bestScore = Math.max(existing.bestScore, item.score);
      } else {
        const entry = { tour, bestScore: item.score, query };
        merged.push(entry);
        mergedById.set(tour.id, entry);
      }
    }
  }

  const byBestScore = (left: { bestScore: number }, right: { bestScore: number }) => right.bestScore - left.bestScore;
  let ordered = [...merged].sort(byBestScore);
  if (isAlignedWithDemand) {
    // 字典序：需求满足数先于加权和；回避命中（satisfied 判定前置拦截）只能补位。
    const aligned = merged
      .filter((entry) => isAlignedWithDemand(entry.tour))
      .sort(bySatisfactionThenScore);
    const rest = merged.filter((entry) => !isAlignedWithDemand(entry.tour)).sort(byBestScore);
    // 异题补位段限宽：异题满分候选会按原分挤占重点层、挤掉按需求概念从全池
    // 选出的 coverage focus 名额。补位上限随贴合数动态收缩（12-贴合数，下限 0）：
    // 整轮漂移（贴合 0）保留 12 条宽检视角；贴合候选充足时重点层贴合计数过半，
    // 用户点名的主题不会被异题满分候选反超——"混进异题且排在前面"的通道收窄。
    const breadthLimit = Math.max(0, 48 - aligned.length);
    const driftShare = Math.max(0, 12 - aligned.length);
    ordered = [...aligned, ...rest.slice(0, Math.min(rest.length, driftShare, breadthLimit))];
  }
  return {
    rounds,
    searchedTours: ordered.slice(0, 48).map((entry) => entry.tour),
  };
}

function getAiFailureDetail(error: unknown) {
  if (!(error instanceof Error)) return 'AI service unavailable';
  const message = error.message.replace(/\s+/g, ' ').trim();
  if (message === 'AI returned no valid tour ids') {
    return 'AI 排序结果未能稳定映射到当前候选，已自动切回本地排序';
  }
  return message || 'AI service unavailable';
}

// 首轮只写前 8 条详细理由，剩下的第 9-15 条先给一句话；结果先落盘，
// 再用这个小请求补全。补全失败就保留一句话理由，不影响排序和条目。
const AI_REASON_UPGRADE_TIMEOUT_MS = 20_000;
const AI_REASON_UPGRADE_MIN_CHARS = 60;

function getDeferredReasonTargets(result: AiRecommendationResult) {
  return result.items
    .filter((item) => item.recommendationTier === 'ai-detailed')
    .slice(MAX_AI_PROMPT_REASON_ITEMS, MAX_AI_DETAILED_ITEMS)
    .filter((item) => !item.reason || item.reason.trim().length < AI_REASON_UPGRADE_MIN_CHARS);
}

async function upgradeDeferredReasons(params: {
  configs: AiProviderConfig[];
  result: AiRecommendationResult;
  candidateTours: AiRecommendationCandidate[];
  userText: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}): Promise<AiRecommendationResult> {
  const targets = getDeferredReasonTargets(params.result);
  if (targets.length === 0) return { ...params.result, reasonPhase: 'full' };
  if (params.configs.length === 0) return params.result;
  const tourById = new Map(params.candidateTours.map((tour) => [tour.id, tour]));
  const lines = targets.map((item) => {
    const tour = tourById.get(item.tourId);
    const existing = item.reason ? `｜现有简介：${item.reason}` : '';
    return tour
      ? `- ${tour.id}｜${tour.title}｜¥${tour.price}${existing}`
      : `- ${item.tourId}${existing}`;
  });
  // 只发一个 user 消息：补写任务不需要完整 system prompt，小请求更快。
  const messages = [{
    role: 'user' as const,
    content:
      '你是旅行推荐文案编辑。只补写指定线路的详细推荐理由，不改顺序、评分和条目选择。' +
      '理由要具体、有画面感，像熟悉当地玩法的人在种草，写出玩法、气质或取舍，不要模板句。只输出 JSON。\n\n' +
      `用户需求：${params.userText}\n\n本轮摘要：${params.result.summary}\n\n` +
      `请只为下列 ${targets.length} 条线路补写完整推荐理由（每条 40-90 字）：\n${lines.join('\n')}\n\n` +
      '输出格式：{"order":["id",...],"items":[{"tourId":"id","reason":"...","matchedSignals":["..."]}]}',
  }];
  try {
    const response = (await callAiApi({
      configs: params.configs,
      messages,
      maxTokens: 1000,
      timeoutMs: params.timeoutMs ?? AI_REASON_UPGRADE_TIMEOUT_MS,
      ...(params.signal ? { signal: params.signal } : {}),
    })) as { parsed?: { items?: unknown } };
    const reasonById = new Map<string, { reason: string; matchedSignals?: string[] }>();
    if (response.parsed && Array.isArray(response.parsed.items)) {
      for (const raw of response.parsed.items) {
        if (!raw || typeof raw !== 'object') continue;
        const item = raw as { tourId?: unknown; reason?: unknown; matchedSignals?: unknown };
        if (typeof item.tourId !== 'string' || typeof item.reason !== 'string') continue;
        const reason = item.reason.trim();
        if (!reason) continue;
        const matchedSignals = Array.isArray(item.matchedSignals)
          ? item.matchedSignals.filter((signal): signal is string => typeof signal === 'string').slice(0, 3)
          : undefined;
        reasonById.set(item.tourId, { reason, ...(matchedSignals?.length ? { matchedSignals } : {}) });
      }
    }
    const targetIds = new Set(targets.map(item => item.tourId));
    const items = params.result.items.map((item) => {
      const next = reasonById.get(item.tourId);
      if (!targetIds.has(item.tourId) || !next || next.reason.length <= (item.reason?.length ?? 0)) return item;
      return {
        ...item,
        reason: next.reason,
        ...(next.matchedSignals ? { matchedSignals: next.matchedSignals } : {}),
      };
    });
    const result = { ...params.result, items };
    return { ...result, reasonPhase: getDeferredReasonTargets(result).length === 0 ? 'full' : 'base' };
  } catch (error) {
    // 用户取消不能被吞成"补全失败"：面板要靠 AbortError 走静默暂停。
    if (params.signal?.aborted) throw error;
    // 补全失败不是失败：首轮结果已经是完整可用的，只是这 7 条理由短一点。
    return { ...params.result, reasonPhase: 'base' };
  }
}

// One wall-clock budget covers preparation, optional research and every provider retry.
// Keep the race at the public boundary: transports that ignore abort cannot publish late work.
export async function requestAiRecommendations(request: AiRecommendationRequest): Promise<AiRecommendationResult> {
  if (request.signal?.aborted) throw new DOMException('AI request cancelled', 'AbortError');
  // 本轮排序已确认时，只补尚未完成的理由，不重跑分类或排序。
  const checkpoint = request.resumeInterrupted ? request.resumeCheckpoint : null;
  if (checkpoint?.reasonPhase === 'base' && checkpoint.status?.mode === 'ai') {
    const configs = getResolvedAiConfigs(request.aiConfig);
    if (configs.length === 0) return checkpoint;
    request.onProgress?.({
      stage: 'ranking',
      label: '已恢复上一轮完整结果',
      detail: '正在补全剩余详细理由，排序和条目保持不变。',
      progress: 92,
    });
    const userText = [...request.messages].reverse().find((message) => message.role === 'user')?.content ?? '';
    return upgradeDeferredReasons({
      configs,
      result: checkpoint,
      candidateTours: request.candidateTours,
      userText,
      ...(request.signal ? { signal: request.signal } : {}),
      // 本轮总预算（110s）是给「分类头 + 排序 + 补理由」整轮的；恢复路径只补理由，
      // 不能把整轮预算当成一次补写的上限（那会让手机在恢复后白等一分多钟）。
      ...(Number.isFinite(request.timeoutMs) && request.timeoutMs
        ? { timeoutMs: Math.min(request.timeoutMs, AI_REASON_UPGRADE_TIMEOUT_MS) }
        : {}),
    });
  }
  if (request.signal?.aborted) throw new DOMException('AI request cancelled', 'AbortError');
  const budgetMs = Number.isFinite(request.timeoutMs) && (request.timeoutMs ?? 0) > 0
    ? request.timeoutMs! : Infinity;
  const deadline = Date.now() + budgetMs;
  const controller = new AbortController();
  let active = true;
  let partialItems: AiRecommendationItem[] = [];
  let fallbackItems: AiRecommendationItem[] = [];
  let hasAiPreview = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let rejectCancelled: ((error: Error) => void) | undefined;
  const cancel = () => {
    active = false;
    controller.abort();
    rejectCancelled?.(new DOMException('AI request cancelled', 'AbortError'));
  };
  const interruptedResult = (): AiRecommendationResult => {
    const retained = hasAiPreview && partialItems.length > 0;
    return {
      conversationId: request.conversationId, summary: '',
      items: retained ? partialItems : (fallbackItems ?? []).map((item) => ({ ...item, reason: undefined })),
      generatedAt: new Date().toISOString(), source: retained ? 'ai-api' : 'local-preview',
      status: { mode: 'local-only', label: retained ? '已保留部分推荐' : '已返回本地候选',
        detail: Date.now() >= deadline ? '本轮查询达到时间预算，完整 AI 推荐尚未完成。' : 'AI 连接未完成，已保留当前可用结果。' },
    };
  };
  const cancelled = new Promise<never>((_, reject) => { rejectCancelled = reject; });
  request.signal?.addEventListener('abort', cancel, { once: true });
  const timedOut = new Promise<AiRecommendationResult>((resolve) => {
    if (!Number.isFinite(budgetMs)) return;
    timer = setTimeout(() => {
      active = false;
      controller.abort();
      resolve(interruptedResult());
    }, budgetMs);
  });
  const work = requestAiRecommendationsWithinBudget({
    ...request, signal: controller.signal,
    onPreparationReady: (preparation) => {
      if (active && !controller.signal.aborted && Date.now() < deadline) request.onPreparationReady?.(preparation);
    },
    onProgress: (progress) => {
      if (!active) return;
      if (progress.partialItems) {
        partialItems = progress.partialItems;
        hasAiPreview = progress.previewKind !== 'candidates' && progress.partialItems.some((item) => item.recommendationTier !== 'local-supplement');
      }
      request.onProgress?.(progress);
    },
  }, deadline, (items) => {
    if (!active) return;
    fallbackItems = items.map((item) => ({ ...item, reason: undefined, reasonSource: 'fallback' }));
    if (request.resumeInterrupted && checkpoint?.source === 'ai-api'
      && checkpoint.status?.mode === 'local-only') return;
    request.onProgress?.({ stage: 'ranking', label: '本地候选已就绪',
      detail: '可先浏览候选线路，AI 正在比较推荐顺序。', progress: 54,
      previewKind: 'candidates', partialItems: fallbackItems });
  });
  try {
    const result = await Promise.race([work, timedOut, cancelled]);
    // A remaining-budget provider timeout can settle just before the outer timer.
    // Its ordinary local fallback must not discard an already validated preview.
    if (hasAiPreview && partialItems.length && result.source !== 'ai-api') return interruptedResult();
    if (result.source !== 'ai-api' && fallbackItems.length && result.status?.mode !== 'local-only') return { ...result, items: fallbackItems };
    return result;
  } catch (error) {
    if (!request.signal?.aborted && Date.now() >= deadline) return interruptedResult();
    throw error;
  } finally {
    active = false;
    if (timer) clearTimeout(timer);
    request.signal?.removeEventListener('abort', cancel);
    controller.abort();
  }
}

async function requestAiRecommendationsWithinBudget({
  conversationId,
  messages,
  candidateTours,
  activeFilters,
  searchQuery,
  aiConfig,
  preferenceMemory,
  previousResult,
  resumeCheckpoint,
  resumeInterrupted,
  resumePreparation,
  fetchRankingTask,
  onPreparationReady,
  onBaseResult,
  onProgress,
  signal,
}: AiRecommendationRequest, deadline: number, onFallbackReady: (items: AiRecommendationItem[]) => void): Promise<AiRecommendationResult> {
  const remainingBudget = () => {
    if (signal?.aborted || Date.now() >= deadline) throw new DOMException('AI request cancelled', 'AbortError');
    return Number.isFinite(deadline) ? Math.max(1, deadline - Date.now()) : undefined;
  };
  // 已取消就直接走取消路径，不发起任何请求。
  if (signal?.aborted) throw new DOMException('AI request cancelled', 'AbortError');
  emitProgress(onProgress, {
    stage: 'queued',
    label: '已收到需求',
    detail: '正在整理你的出发时间、预算、天数和偏好。',
    progress: 12,
    substeps: withActiveSubstep(
      [
        { id: 'capture', label: '接收本次条件' },
        { id: 'normalize', label: '整理预算和天数' },
        { id: 'prepare', label: '准备进入需求理解' },
      ],
      'normalize',
    ),
  });

  await yieldToMain();

  const text = getLatestUserText(messages);
  const basePreferenceMemory = preferenceMemory ?? null;
  const baseHardIntent = buildHardIntentFromText(text);
  const isFollowUpTurn = isFollowUpConversation(messages);
  const memoryForThisTurn = shouldInheritPreferenceMemoryForTurn(text, baseHardIntent, basePreferenceMemory, isFollowUpTurn)
    ? basePreferenceMemory
    : null;
  const aiContextMemoryForThisTurn = basePreferenceMemory;
  const baseEffectiveUserText = buildEffectiveUserText(text, memoryForThisTurn);
  const normalizedCandidateTours = candidateTours.map(normalizeCandidateTour);
  const baseCandidatePool = filterPastOnlyCandidatesWhenFutureExists(normalizedCandidateTours);
  const memoryBackedIntent = mergeIntentWithMemory(baseHardIntent, memoryForThisTurn);
  const allowPublicInterestForCurrentTurn = allowsPublicInterestForTurn(text, memoryForThisTurn);
  const candidatePool = baseCandidatePool;
    const corpusVocab = [...getCorpusDestinationVocabulary(candidatePool)];
  // 语料目的地富集要在候选池就绪后做；同时作用于 base 与 memory 合并意图，
  // 保证冲突纪律（getPrimitiveConflictReasons）拿得到完整目的地提示。
  const corpusDestinationHints = enrichDestinationHintsWithCorpus(
    text,
    baseHardIntent?.destinationHints ?? [],
    candidatePool,
  );
  if (baseHardIntent) baseHardIntent.destinationHints = corpusDestinationHints;
  if (memoryBackedIntent) memoryBackedIntent.destinationHints = uniqueStrings([
    ...corpusDestinationHints,
    ...(memoryBackedIntent.destinationHints ?? []),
  ]);
  let cachedMemoryBackedLocalItems: AiRecommendationItem[] | null = null;
  let cachedFallbackLocalItems: AiRecommendationItem[] | null = null;
  const getFallbackLocalItems = () => {
    if (!cachedFallbackLocalItems) {
      cachedFallbackLocalItems = padRecommendationItems(
        localRecommendations(candidatePool, baseEffectiveUserText),
        fallbackRecommendations(candidatePool),
      );
    }
    return cachedFallbackLocalItems;
  };
  const getMemoryBackedLocalItems = () => {
    if (!cachedMemoryBackedLocalItems) {
      const memoryIntentItems = buildIntentLocalRecommendations(candidatePool, memoryBackedIntent);
      cachedMemoryBackedLocalItems = padRecommendationItems(
        memoryIntentItems.length > 0
          ? memoryIntentItems
          : localRecommendations(candidatePool, baseEffectiveUserText),
        fallbackRecommendations(candidatePool),
      );
    }
    return cachedMemoryBackedLocalItems;
  };
  let runtimeFallbackItems: AiRecommendationItem[] = [];
  let runtimePreferenceMemory = memoryForThisTurn;
  const configs = getResolvedAiConfigs(aiConfig);
  const config = configs[0] || null;

  emitProgress(onProgress, {
    stage: config ? 'intent' : 'fallback',
    label: config ? '准备调用 AI' : '未配置 AI，改用本地候选补位',
    detail: config
      ? `将从 ${candidatePool.length} 条候选线路中理解需求并生成推荐。`
      : `正在按当前条件从 ${candidatePool.length} 条候选线路中做候选补位。`,
    progress: config ? 20 : 100,
    substeps: config
      ? withActiveSubstep(
          [
            { id: 'scope', label: '圈定候选范围' },
            { id: 'intent', label: '整理约束和偏好' },
            { id: 'handoff', label: '准备上下文补充' },
          ],
          'intent',
        )
      : withActiveSubstep(
          [
            { id: 'scope', label: '圈定候选范围' },
            { id: 'backup', label: '准备本地候选补位' },
            { id: 'fallback', label: '生成备用结果' },
          ],
          'backup',
        ),
  });

  if (candidatePool.length === 0) {
    return {
      conversationId,
      summary: '当前没有可用的候选线路；请稍后刷新数据或换个说法再试。',
      items: [],
      generatedAt: new Date().toISOString(),
      source: 'local-preview',
      status: {
        mode: 'local-only',
        label: '没有可用的候选线路',
        detail: '已停止 AI 调用，避免在无候选时继续产生调研成本。',
      },
      preferenceMemory: memoryForThisTurn ?? undefined,
    };
  }

  if (!config) {
    return {
      conversationId,
      summary: '当前未配置 AI 接口，已先返回本地候选补位结果。',
      items: getMemoryBackedLocalItems(),
      generatedAt: new Date().toISOString(),
      source: 'local-preview',
      status: {
        mode: 'local-only',
        label: '本次使用本地候选补位',
        detail: `因为没有可用的 AI 配置，已直接筛出 ${getFallbackLocalItems().length} 条候选线路。`,
      },
      preferenceMemory: memoryForThisTurn ?? undefined,
    };
  }

  try {
    const intent = baseHardIntent;
    const allowPublicInterestForTurn = allowPublicInterestForCurrentTurn;
    let nextPreferenceMemory = normalizePreferenceMemory(mergePreferenceMemory(memoryForThisTurn, intent));
    const effectiveIntent = attachTurnSemanticContext(
      mergeIntentWithMemory(intent, nextPreferenceMemory),
      text,
      { allowPublicInterest: allowPublicInterestForTurn },
    );
    let effectiveUserText = buildEffectiveUserText(text, nextPreferenceMemory);
    const availableCandidates = candidatePool;
    emitProgress(onProgress, {
      stage: 'context',
      label: '正在补充行程上下文',
      detail: `正在结合天气、季节和候选池信息，范围约 ${availableCandidates.length} 条线路。`,
      progress: 56,
      substeps: withActiveSubstep(
        [
          { id: 'weather', label: '补充天气信息' },
          { id: 'season', label: '结合季节与时令' },
          { id: 'candidate', label: '汇总候选池特征' },
        ],
        'season',
      ),
    });
    // 需求分类头（原语主路径）：一次廉价模型调用把用户原话归类到封闭原语集；
    // 失败/无配置返回 null，下游全部退回词面 fallback，不阻断主链路。
    // B1 换主题槽位：追问轮把上一轮用户原话派生的需求规格喂给分类头，
    // 由模型按槽位规则判定 放弃/追加/沿用——fallback 无此上下文，这是
    // 分类头主路径相对词面方案的核心增量。
    const previousUserText = (() => {
      const userMessages = messages.filter((message) => message.role === 'user');
      return userMessages.length >= 2 ? String(userMessages[userMessages.length - 2].content ?? '') : '';
    })();
    // 分类头是串行 await，实测要 4.5s（prompt 才 344 token，几乎全是网络往返的
    // 固定开销）。而它只影响 effectiveIntent.destinationHints 与需求规格，
    // 下面这些工作都不依赖它的结果：稳定池构建/路线图集、天气上下文抓取。
    // 先把它们发起来，让 4.5s 的网络等待与本地构建、天气抓取重叠，
    // 否则这段时间它们一直在空转排队。
    const stablePool = getStablePromptPool(candidateTours);
    const routeAtlasPromise = Promise.resolve(stablePool.routeAtlas);
    const useWeatherResearchEarly = shouldUseWeatherResearch(effectiveUserText, effectiveIntent);
    const weatherContextForRankingEarly = useWeatherResearchEarly
      ? buildFastWeatherContext({
          text: effectiveUserText,
          messages,
          searchQuery,
          activeFilters,
          preferenceMemory: nextPreferenceMemory,
          tours: availableCandidates,
        })
      : buildNoWeatherContext();
    const weatherContextPromiseEarly = useWeatherResearchEarly
      ? fetchWeatherContext({
          text: effectiveUserText,
          messages,
          searchQuery,
          activeFilters,
          preferenceMemory: nextPreferenceMemory,
          tours: availableCandidates,
        })
      : Promise.resolve(weatherContextForRankingEarly);
    // 分类头 + 多轮检索规划：合并为一次模型调用。
    // 原本是两次串行调用（分类头 4.5s + 检索规划 2.9s），而分类头的 prompt 只有
    // 344 token，耗时几乎全是网络往返的固定开销——这是"卡在 LLM 调用前"的两个
    // 串行往返。合并后同一次调用同时产出需求规格（demands/avoid/destinations）
    // 与检索式（queries），省掉一整次往返。
    // 门控与原计划调用一致：只有候选超过 MAX_AI_CANDIDATES 才产出 queries
    // （池子小到单发就能全覆盖时，多轮检索本来就无增量）；spec 始终产出。
    const planningExpected = availableCandidates.length > MAX_AI_CANDIDATES;
    // 恢复同一轮时直接复用上一轮已经拿到的分类头结果：省掉一次 4s 往返，
    // 也避免重新规划出不同的检索式，导致恢复后的候选跟第一次不一致。
    // 分类头失败/无配置时返回空 payload，下游走词面 fallback，不会阻断主链路。
    let classifiedPayload: ClassifiedIntentPayload;
    if (resumePreparation) {
      classifiedPayload = {
        spec: resumePreparation.spec,
        queries: resumePreparation.queries,
        understanding: resumePreparation.understanding,
        pricePreference: resumePreparation.pricePreference,
      };
    } else {
      classifiedPayload = await classifyExperienceDemandSpec({
        configs,
        userText: text,
        previousPricePreference: memoryForThisTurn?.budgetPriority,
        previousDemands: buildExperienceDemandSpec(previousUserText).length > 0
          ? buildExperienceDemandSpec(previousUserText)
          : undefined,
        ...(planningExpected ? { corpusOverview: buildCandidateCorpusOverview(availableCandidates) } : {}),
        expectQueries: planningExpected,
        ...(signal ? { signal } : {}),
      });
      onPreparationReady?.(classifiedPayload);
    }
    remainingBudget();
    const classifiedSpec = classifiedPayload.spec;
    // The merged classifier owns price semantics. balanced is the existing persisted
    // neutral value: unlike null (inherit), it survives memory merges as an explicit clear.
    const classifiedPrice = classifiedPayload.pricePreference;
    const authoritativePrice = classifiedPrice === 'none' ? 'balanced'
      : classifiedPrice === 'unchanged' ? memoryForThisTurn?.budgetPriority ?? 'balanced'
      : classifiedPrice;
    if (authoritativePrice && effectiveIntent) {
      effectiveIntent.budgetPriority = authoritativePrice;
      nextPreferenceMemory = normalizePreferenceMemory({
        ...mergePreferenceMemory(memoryForThisTurn, effectiveIntent),
        budgetPriority: authoritativePrice,
      });
      effectiveUserText = buildEffectiveUserText(text, nextPreferenceMemory);
    }
    const localItems = buildIntentLocalRecommendations(availableCandidates, effectiveIntent);
    const strictLocalItems = localItems.length > 0
      ? localItems
      : localRecommendations(availableCandidates, effectiveUserText);
    const localItemsForMerge = buildPaddedRecommendationItems(
      strictLocalItems,
      fallbackRecommendations(availableCandidates),
      );
    // AI 全挂的 fallback 页同样施加核心体验纪律：否则意图路径的打分没有
    // 主题覆盖排序，「阳江海陵岛海边度假酒店」的 fallback 页曾被温泉货霸屏
    // （judge 1/1/1 实锤）。需求规格从 effectiveUserText 词面派生。
    runtimeFallbackItems = enforceCoreCoverageDiscipline(localItemsForMerge, {
      candidateTours: availableCandidates,
      userText: effectiveUserText,
    });
    // Prepare the deadline fallback during normal preparation, never in the timer.
    // Hard conflicts remain excluded; do not invent AI commentary for local entries.
    const checkedFallback = auditAiRecommendationsStrict(runtimeFallbackItems, [], availableCandidates, effectiveIntent);
    onFallbackReady(splitByIntentConflicts(
      keepAiItemsForCompoundExperience(checkedFallback, availableCandidates, text), effectiveIntent,
      new Map(availableCandidates.map((tour) => [tour.id, buildTourPrimitive(tour)])), corpusVocab,
    ).compliant.slice(0, MAX_AI_SELECTED_ITEMS));
    remainingBudget();
    runtimePreferenceMemory = nextPreferenceMemory;
    const auditContext = buildRecommendationAuditContext(availableCandidates, previousResult, effectiveIntent);

    // B6 目的地归一：分类头用模型知识把区域词展开成具体目的地（潮汕→潮州/汕头、
    // 东北→哈尔滨/雪乡），并入本轮意图的目的地提示——下游目的地评分/冲突门/
    // 模型提示词全链路可见。并入在 effectiveIntent 构建之后做原地合并。
    if (classifiedSpec?.destinations?.length && effectiveIntent) {
      effectiveIntent.destinationHints = uniqueStrings([
        ...(effectiveIntent.destinationHints ?? []),
        ...classifiedSpec.destinations,
      ]);
    }
    // 天气上下文：分类头之前已经按当时的 intent 发起过一次（见上方预热）。
    // 若分类头补出了目的地、且改变了"是否要做天气研究"的判断，就用补全后的
    // intent 重新发起，保证语义与串行版本一致；否则直接复用预热的那次，
    // 省掉一次网络往返。两条分支拿到的结果形状完全相同。
    const useWeatherResearch = shouldUseWeatherResearch(effectiveUserText, effectiveIntent);
    const prewarmMatched = useWeatherResearch === useWeatherResearchEarly;
    const weatherContextForRanking = prewarmMatched
      ? weatherContextForRankingEarly
      : useWeatherResearch
        ? buildFastWeatherContext({
            text: effectiveUserText,
            messages,
            searchQuery,
            activeFilters,
            preferenceMemory: nextPreferenceMemory,
            tours: availableCandidates,
          })
        : buildNoWeatherContext();
    const weatherContextPromise = prewarmMatched
      ? weatherContextPromiseEarly
      : useWeatherResearch
        ? fetchWeatherContext({
            text: effectiveUserText,
            messages,
            searchQuery,
            activeFilters,
            preferenceMemory: nextPreferenceMemory,
            tours: availableCandidates,
          })
        : Promise.resolve(weatherContextForRanking);

    // 多轮检索：先让模型规划 1-3 条差异化检索式，再在"全量"候选池上本地执行，
    // 命中候选进入当轮重点层（动态 user 消息）——单发注入池外的好线路不再永远不可见。
    // 规划失败不阻断主链路：自动退回旧的单发注入池。
    const compactionOptions = {
      budgetPriority: effectiveIntent?.budgetPriority,
      intent: effectiveIntent,
      userText: effectiveUserText,
      weatherSensitivity: effectiveIntent?.weatherSensitivity,
      weatherContext: weatherContextForRanking,
    };
    let searchRounds: Array<{ query: string; hitCount: number; alignedCount?: number; topTitles: string[] }> = [];
    let searchPlanningReasoning = '';
    let searchedCompacted: ReturnType<typeof compactCandidates> = [];
    // 流式思维链 → 进度回传的节流器：按时间窗聚合 chunk，只在窗口边界 emitProgress，
    // 避免思维链每秒几十个 chunk 把 React 打成重渲风暴。
    const createThinkingProgressEmitter = (
      stage: AiRecommendationProgress['stage'],
      progress: number,
      substeps: AiRecommendationSubstep[],
      planningLabel: string,
    ) => {
      let lastEmitAt = 0;
      let chars = 0;
      let outputChars = 0;
      let excerpt = '';
      let writingAnswer = false;
      const startedAt = Date.now();
      return (delta: AiStreamDelta) => {
        if (delta.reasoningDelta) {
          chars += delta.reasoningDelta.length;
          excerpt = [...(excerpt + delta.reasoningDelta)].slice(-AI_STREAM_EXCERPT_CHARS).join('');
        }
        if (delta.contentDelta) {
          writingAnswer = true;
          outputChars += delta.contentDelta.length;
        }
        const now = Date.now();
        if (now - lastEmitAt < AI_STREAM_PROGRESS_EMIT_INTERVAL_MS) return;
        lastEmitAt = now;
        emitProgress(onProgress, {
          stage,
          label: planningLabel,
          detail: writingAnswer
            ? '模型思维链已完成，正在生成结构化结果。'
            : `模型思维链已输出 ${chars} 字，正在推导判断依据。`,
          progress,
          substeps,
          liveThinking: {
            model: delta.model,
            chars,
            outputChars,
            excerpt,
            elapsedMs: now - startedAt,
            writingAnswer,
          },
        });
      };
    };
    if (classifiedPayload.queries.length > 0) {
      try {
        // 检索式已由合并调用产出，这里只做本地执行（全池词面检索 + 贴合度排序），
        // 不再发起第二次模型调用。
        searchPlanningReasoning = classifiedPayload.understanding;
        const executed = executeAiSearchRounds(
          availableCandidates,
          classifiedPayload.queries,
          effectiveUserText,
          classifiedSpec ?? undefined,
        );
        searchRounds = executed.rounds;
        if (executed.searchedTours.length > 0) {
          searchedCompacted = annotateSearchedHitCompacted(
            executed.searchedTours,
            effectiveIntent,
            compactionOptions,
          );
        }
        emitProgress(onProgress, {
          stage: 'context',
          label: '多轮检索候选池',
          detail: `已完成 ${executed.rounds.length} 轮查找：${executed.rounds
            .map((round) => `“${round.query}”命中 ${round.hitCount} 条${
              round.alignedCount !== undefined ? `、贴合需求 ${round.alignedCount} 条` : ''
            }`)
            .join('，')}。`,
          progress: 70,
          substeps: withActiveSubstep(
            [
              ...executed.rounds.map((round, index) => ({
                id: `search-${index}`,
                label: `第 ${index + 1} 轮查找：${round.query}`,
                detail: `命中 ${round.hitCount} 条${
                  round.alignedCount !== undefined ? `、贴合需求 ${round.alignedCount} 条` : ''
                }，参考：${round.topTitles.slice(0, 2).join('、')}`,
              })),
              { id: 'merge', label: '合并检索命中与本地优选' },
            ],
            'merge',
          ),
        });
      } catch (error) {
        if (typeof console !== 'undefined' && typeof console.warn === 'function') {
          console.warn('[ai-recommendation] multi-round search planning failed:', getAiFailureDetail(error));
        }
      }
    }
    // 当轮重点层：检索命中 + coverage 匹配 + 价格带代表，再叠加记忆/语义证据
    // 富化。全部依赖本轮意图，进动态 user 消息（fh 完整档案行，放在最前）。
    // 注意：重点候选一律给完整事实行——只给 id+注解的话模型看不到价格与
    // 玩法，会退回稳定池里挑泛泛的候选，需求匹配（如目的地）直接丢失。
    const focusById = new Map<string, ReturnType<typeof compactCandidates>[number]>();
    for (const candidate of [
      ...searchedCompacted,
      ...selectCoverageFocusCompacted(
        availableCandidates,
        localItemsForMerge,
        effectiveIntent,
        compactionOptions,
      ),
    ]) {
      if (!focusById.has(candidate.id)) focusById.set(candidate.id, candidate);
    }
    const focusFull = enrichPromptCandidatesWithSemanticEvidence(
      enrichPromptCandidatesWithMemoryCoverage(
        [...focusById.values()].slice(0, MAX_AI_FOCUS_CANDIDATES),
        availableCandidates,
        aiContextMemoryForThisTurn,
        effectiveIntent,
      ),
      availableCandidates,
      localItemsForMerge,
      effectiveIntent,
      effectiveUserText,
    ).slice(0, MAX_AI_FOCUS_CANDIDATES);

    // 适配档位（可排序整合权重）：把字典序键（需求满足→约束→质量→贴窗）打包成
    // 单调整数，随候选事实喂给模型——跨档它按档位排序并能解码原因，同档内模型
    // 自由裁量。词面 fallback 需求规格在此可用；分类头规格优先。
    const gradeContext = {
      demands: classifiedSpec?.demands ?? buildExperienceDemandSpec(effectiveUserText),
      coverageMode: (classifiedSpec?.source === 'classifier' ? 'profile' : 'lexical') as 'profile' | 'lexical',
    };
    const candidateByIdForGrade = new Map(availableCandidates.map((c) => [c.id, c]));
    const focusGraded = focusFull.map((candidate) => {
      const primitive = buildTourPrimitive(candidateByIdForGrade.get(candidate.id) ?? (candidate as unknown as AiRecommendationCandidate));
      const demandCoverage = getDemandSatisfiedCount(gradeContext.demands, primitive, gradeContext.coverageMode);
      const conflictReasons = getPrimitiveConflictReasons(effectiveIntent, primitive);
      const budgetMax = effectiveIntent?.budgetMax ?? null;
      const daysMin = effectiveIntent?.tripDaysMin ?? effectiveIntent?.tripDays ?? null;
      const daysMax = effectiveIntent?.tripDaysMax ?? effectiveIntent?.tripDays ?? null;
      let constraintFit = 0;
      let constraintNear = 0;
      if (daysMin !== null && primitive.tripDays > 0) {
        if (primitive.tripDays >= daysMin && primitive.tripDays <= (daysMax ?? daysMin)) constraintFit += 1;
        else if (Math.abs(primitive.tripDays - (daysMin ?? 0)) <= 1) constraintNear += 1;
      }
      if (budgetMax !== null) {
        if (candidate.price <= budgetMax) constraintFit += 1;
        else if (candidate.price <= budgetMax * 1.25) constraintNear += 1;
      }
      // 目的地命中也是约束方向：点名 清远/海陵岛 时，同档下命中的排前面
      //（b1-q01「清远温泉两天游」同档被非清远货反超的缺口）。
      if (effectiveIntent?.destinationHints?.length) {
        constraintFit += candidateMatchesDestinationIntent(effectiveIntent, primitive) ? 1 : 0;
      }
      return {
        ...candidate,
        suitabilityGrade: encodeSuitabilityGrade({
          demandCoverage,
          constraintFit,
          constraintNear,
          qualityClean: conflictReasons.length === 0,
        }),
      };
    });
    // 模型可引用的合法 id 全集 = 当轮重点层 + 稳定池（重点层优先，保序去重）。
    // 重点层使用带适配档位的版本（suitabilityGrade 随事实行进提示词）。
    const focusSource = focusGraded;
    const poolById = new Map<string, ReturnType<typeof compactCandidates>[number]>();
    for (const candidate of [...focusSource, ...stablePool.candidates]) {
      if (!poolById.has(candidate.id)) poolById.set(candidate.id, candidate);
    }
    const aiCandidatePool = [...poolById.values()];
    if (aiCandidatePool.length === 0) {
      return {
        conversationId,
        summary: '当前没有可交给 AI 排序的候选线路；建议先放宽页面筛选条件。',
        items: localItemsForMerge,
        generatedAt: new Date().toISOString(),
        source: 'local-preview',
        status: {
          mode: 'local-only',
          label: '没有可用候选',
          detail: '本次没有可交给 AI 排序的候选，已返回本地候选补位结果。',
        },
        ...(nextPreferenceMemory ? { preferenceMemory: nextPreferenceMemory } : {}),
      };
    }
    const compactedCandidateIds = new Set(aiCandidatePool.map((candidate) => candidate.id));
    // 团期天气在主调用前预取进 prompt（dw）：重点候选是模型的首选比较对象，
    // 它们的目的地+最早团期即天气窗口。快照缓存与调用后为排序补抓共享同一份
    // （按目的地+坐标+日期键控），不产生重复 HTTP。模型拿到真实团期对比后
    // 自己把天气判断写进 summary/reason，AI 文案不再依赖事后拼接的本地模板句。
    const focusWeatherInsightsPromise = useWeatherResearch
      ? Promise.all(
          buildDestinationWeatherCandidates(focusGraded, searchQuery, effectiveIntent)
            .slice(0, MAX_AI_PROMPT_WEATHER_INSIGHTS)
            .map((candidate) =>
              fetchDestinationWeatherInsight({
                destination: candidate.destination,
                travelDate: candidate.travelDate || weatherContextForRanking.travelDate,
                inferredFrom: ['重点候选团期天气预取'],
                role: 'destination',
                queryReason: `该目的地天气和观赏期可能显著影响体验：${candidate.evidence.join(' / ')}`,
                corpus: candidate.corpus,
              }),
            ),
        )
      : Promise.resolve([] as DestinationWeatherInsight[]);
    emitProgress(onProgress, {
      stage: 'ranking',
      label: '正在生成推荐结果',
      detail: `AI 正在对 ${aiCandidatePool.length} 条候选线路做排序和取舍。`,
      progress: 82,
      substeps: withActiveSubstep(
        [
          { id: 'compact', label: '筛出高相关候选' },
          { id: 'rank', label: '结合偏好做排序' },
          { id: 'summary', label: '准备推荐摘要' },
        ],
        'rank',
      ),
    });
    // 提到调用外：格式追问要用同一份 prompt 再追加一条纠正消息重发。
    // 这两个 await 也在这里收敛成值，供并行两路复用同一份上下文。
    const resolvedRouteAtlas = await routeAtlasPromise;
    const resolvedFocusWeatherInsights = await focusWeatherInsightsPromise;
    const aiMessages = buildAiMessages({
      userText: effectiveUserText,
      messages,
      stableCandidates: stablePool.candidates,
      focusFull: focusGraded,
      routeAtlas: resolvedRouteAtlas,
      auditContext,
      weatherContext: weatherContextForRanking,
      destinationWeatherInsights: resolvedFocusWeatherInsights,
      searchQuery,
      intent: effectiveIntent,
      preferenceMemory: aiContextMemoryForThisTurn,
      allowPublicInterest: allowPublicInterestForTurn,
    });
    // 格式追问的时长预算起点：从本轮排序请求真正发出前开始算。
    const aiRequestStartedAt = Date.now();
    // 必须在请求发出前初始化：流式回调会在 await 返回之前执行。
    const compactedCandidateTours = availableCandidates.filter((candidate) => compactedCandidateIds.has(candidate.id));
    const partialPrimitiveById = new Map(compactedCandidateTours.map((candidate) => [candidate.id, buildTourPrimitive(candidate)]));
    let partialRevision = '';
    let fixedOrder: string[] | undefined;
    const fixedLocalIds = new Set<string>();
    const partialById = new Map<string, AiRecommendationItem>();
    // 临时预览：仅派发已闭合、已映射且通过当前意图硬约束的条目。
    // 最终响应仍会结合完整 intent、天气和覆盖纪律重新装配。
    // 抽成闭包：并行两路都要用，且必须共享 partialRevision 去重（否则两路
    // 各发一次同样的预览，面板标题会来回跳）。
    const emitPartialPreview = (partialItems: unknown[], order?: unknown[]) => {
      try {
        const orderItems = order?.filter((id): id is string => typeof id === 'string' && compactedCandidateIds.has(id))
          .map((tourId) => ({ tourId }));
        const validatedPartial = validateAiItems(
          { items: orderItems?.length ? orderItems : partialItems },
          compactedCandidateTours,
        );
        const audited = keepAiItemsForCompoundExperience(
          auditAiRecommendationsStrict(validatedPartial, [], compactedCandidateTours, effectiveIntent),
          compactedCandidateTours,
          text,
        );
        const { compliant } = splitByIntentConflicts(audited, effectiveIntent, partialPrimitiveById, corpusVocab);
        if (!compliant.length) return; // Retry resets must never clear useful progress.
        if (!fixedOrder && orderItems?.length) {
          const ordered = enforceLowPricePreference(compliant, compactedCandidateTours, effectiveIntent, effectiveUserText, classifiedSpec ?? undefined, true);
          fixedOrder = ordered.map((item) => item.tourId);
          for (const item of ordered) {
            if (item.recommendationTier === 'local-supplement') fixedLocalIds.add(item.tourId);
          }
        }
        const checkedReasons = validateAiItems({ items: partialItems }, compactedCandidateTours);
        for (const item of checkedReasons) {
          if (fixedOrder?.includes(item.tourId) || compliant.some((entry) => entry.tourId === item.tourId)) {
            const previous = partialById.get(item.tourId);
            partialById.set(item.tourId, item.reason || !previous?.reason ? item : previous);
          }
        }
        const visible = fixedOrder
          ? fixedOrder.map((tourId) => fixedLocalIds.has(tourId)
            ? { tourId, score: 80, matchedSignals: [], recommendationTier: 'local-supplement' as const }
            : partialById.get(tourId) ?? { tourId, score: 80, matchedSignals: [] })
          : enforceLowPricePreference(compliant, compactedCandidateTours, effectiveIntent, effectiveUserText, classifiedSpec ?? undefined, true);
        const revision = JSON.stringify(visible);
        if (revision !== partialRevision) {
          partialRevision = revision;
          emitProgress(onProgress, {
            stage: 'streaming-items',
            label: 'AI 已挑出部分线路',
            detail: `正在逐条生成推荐，已可先看 ${compliant.length} 条。`,
            progress: 88,
            substeps: withActiveSubstep(
              [
                { id: 'compact', label: '筛出高相关候选' },
                { id: 'rank', label: '结合偏好做排序' },
                { id: 'summary', label: '准备推荐摘要' },
              ],
              'rank',
            ),
            previewKind: visible.every((item) => item.recommendationTier === 'local-supplement')
              ? 'candidates' : visible.some((item) => item.reason) ? 'reasons' : 'ranking',
            partialItems: visible,
          });
        }
      } catch {
        // 增量展示失败不影响正式结果。
      }
    };
    if (resumeInterrupted && resumeCheckpoint?.source === 'ai-api' && resumeCheckpoint.status?.mode === 'local-only') {
      // Explicit same-turn checkpoints only: re-run current mapping and hard constraints.
      emitPartialPreview(resumeCheckpoint.items, resumeCheckpoint.items.map((item) => item.tourId));
      if (fixedOrder?.length) {
        aiMessages.push({ role: 'user', content: `本轮中断后继续：order 固定为 ${JSON.stringify(fixedOrder)}，不可重新筛选或重排。已有解释 ${JSON.stringify([...partialById.values()].filter((item) => item.reason))}。先原样输出 order，再在 items 中补齐尚无解释的线路，最后给出 summary。` });
      }
    }
    // ── 单次生成 ────────────────────────────────────────────────────────────
    // 曾经试过把这里拆成两路并行（前段详细 + 后段简要），实测总时长从
    // 34.7s 降到 20.8s，但首屏一秒都没提前——首屏本来就由流式预览决定
    // （第 1 条约 2.1s 就能看）。而那 14 秒的代价是并发翻倍：
    // 免费额度有并发限制，两路 × 最多 3 次重试 = 最多 6 个在途请求，
    // 手机上必撞 429 并反复 4s 退避，表现为"一直转圈"。
    // 用稳定性换 14 秒不划算，且用户在第 2 秒就已看到内容，回退单路。
    // Only the deployed public placeholder and exact default endpoint are eligible.
    // Never promote a custom slot (even the same URL), classifier or reason upgrade.
    const builtInRanking = configs[0]?.baseUrl === 'https://ai.114124.xyz/v1'
      && configs[0].apiKey === 'ewg-proxy' && configs[0].model === 'GLM-4.7-Flash'
      && !Object.values(aiConfig ?? {}).some(Boolean) && !Object.values(readStoredAiConfig()).some(Boolean);
    let aiCall = await callAiApi({
      configs,
      fetchRankingTask: builtInRanking ? fetchRankingTask : undefined,
      messages: aiMessages,
      liteMessages: buildLiteAiMessages({
        userText: effectiveUserText,
        messages,
        stableCandidates: stablePool.candidates,
        focusFull: focusGraded,
        weatherContext: weatherContextForRanking,
        searchQuery,
        intent: effectiveIntent,
        preferenceMemory: aiContextMemoryForThisTurn,
        allowPublicInterest: allowPublicInterestForTurn,
      }).concat(resumeInterrupted && fixedOrder?.length ? [{ role: 'user' as const, content: aiMessages.at(-1)!.content }] : []),
      maxTokens: 2400,
      liteMaxTokens: 1500,
      timeoutMs: remainingBudget(),
      ...(signal ? { signal } : {}),
      qualityCheck: (response) =>
        getAiResponseIntentQualityIssue({
          response,
          candidateTours: aiCandidatePool,
          intent: effectiveIntent,
        }),
      onStreamDelta: createThinkingProgressEmitter(
        'ranking',
        82,
        withActiveSubstep(
          [
            { id: 'compact', label: '筛出高相关候选' },
            { id: 'rank', label: '结合偏好做排序' },
            { id: 'summary', label: '准备推荐摘要' },
          ],
          'rank',
        ),
        'AI 正在思考',
      ),
      onPartialItems: emitPartialPreview,
    }) as {
      parsed: {
        order?: unknown;
        intent?: unknown;
        intentNotes?: unknown;
        summary?: unknown;
        items?: unknown;
        clarification?: unknown;
        assumptions?: unknown;
        tradeoffs?: unknown;
      };
      reasoningText?: string;
      usage?: {
        tokensSeen: boolean;
        promptTokens: number;
        cachedPromptTokens: number;
        completionTokens: number;
        reasoningTokens: number;
        totalTokens: number;
      };
      model?: string;
    };
    const compactedLocalItems = localItemsForMerge.filter((item) => compactedCandidateIds.has(item.tourId));
    // 形状/映射错到一条都救不回来时，先回头追问模型一次要正确格式，再决定是否降级。
    // 判定放在所有派生解析之前：追问成功就用新响应重新解析，intent/summary 等
    // 文案也一起换成模型第二次的输出，不会出现"条目来自重答、摘要来自首答"的错配。
    // 只在零可用条目时问；凡是能救回任何条目的都不问（有结果就直接用，不让用户
    // 干等一轮生成）。总时长由 requestAiFormatCorrection 内的硬预算兜住。
    let aiResponse = aiCall.parsed;
    if (!fixedOrder?.length && validateAiItems(aiResponse, compactedCandidateTours).length === 0 && Array.isArray(aiResponse.items)) {
      const retried = await requestAiFormatCorrection({
        configs,
        messages: aiMessages,
        schema: 'recommendation',
        issue: describeAiItemsShapeIssue(aiResponse),
        startedAt: aiRequestStartedAt,
        ...(signal ? { signal } : {}),
      });
      if (retried) {
        aiCall = retried.call as typeof aiCall;
        aiResponse = retried.parsed as typeof aiResponse;
      }
    }
    // Whole-JSON providers use the same validated order contract as SSE.
    if (Array.isArray(aiResponse.order)) emitPartialPreview(validateAiItems(aiResponse, compactedCandidateTours), aiResponse.order);
    const rawSemanticNotes = normalizeAiSemanticNotes(aiResponse.intentNotes);
    const normalizedAiIntent = sanitizeAiBudgetBoundsForTurn(
      normalizeIntent(aiResponse.intent),
      text,
    );
    const rankingIntent = sanitizeAiPreferenceArraysForTurn(
      normalizeBudgetPriorityByUserText(
        sanitizeAiIntentForTurn(normalizedAiIntent, {
          allowPublicInterest: allowPublicInterestForTurn,
        }),
        text,
      ),
      {
        userText: text,
        hardIntent: intent,
      },
    );
    const finalIntent = attachTurnSemanticContext(
      mergeIntentWithMemory(
        mergeAiRankingIntent(intent, rankingIntent),
        nextPreferenceMemory,
      ),
      text,
      { allowPublicInterest: allowPublicInterestForTurn },
    );
    // Do not let the final recommendation model or lexical sanitizers overturn
    // the already grounded classifier decision used for compaction and first order.
    if (authoritativePrice && finalIntent) finalIntent.budgetPriority = authoritativePrice;
    const semanticNotes = sanitizeAiSemanticNotesForTurn(rawSemanticNotes, {
      userText: text,
      hardIntent: intent,
    });
    const clarification = normalizeAiClarification(aiResponse.clarification);
    const assumptions = normalizeAiTextList(aiResponse.assumptions, 3, 80);
    const tradeoffs = normalizeAiTextList(aiResponse.tradeoffs, 4, 100);
    const finalPreferenceMemory = normalizePreferenceMemory(
      mergePreferenceMemory(
        memoryForThisTurn,
        buildPreferenceMemoryIntentForTurn(finalIntent, {
          userText: text,
          hardIntent: intent,
        }),
      ),
    );
    const finalEffectiveUserText = buildEffectiveUserText(text, finalPreferenceMemory);
    const responseItems = validateAiItems(aiResponse, compactedCandidateTours);
    const responseById = new Map(responseItems.map((item) => [item.tourId, item]));
    const validatedAiItems = fixedOrder
      ? fixedOrder.filter((id) => !fixedLocalIds.has(id)).map((tourId) => {
        const item = responseById.get(tourId);
        return item?.reason ? item : partialById.get(tourId) ?? item ?? { tourId, score: 80, matchedSignals: [] };
      })
      : responseItems;
    if (validatedAiItems.length === 0 && fixedLocalIds.size === 0 && Array.isArray(aiResponse.items)) {
      throw new Error('AI API unusable items_unmapped: returned tourIds did not match current candidates');
    }
    const aiItems = keepAiItemsForCompoundExperience(
      auditAiRecommendationsStrict(
      validatedAiItems,
      [],
      compactedCandidateTours,
      finalIntent,
      ),
      compactedCandidateTours,
      text,
    );

    const compoundRequest = getCoverageTermsForQuality(text).length >= 2;
    const rankedAiItems = aiItems.length > 0
      ? aiItems
      : compoundRequest
        ? []
        : compactedLocalItems.slice(0, MAX_AI_RANKED_ITEMS);
    const finalPrimitiveByTourId = new Map(
      compactedCandidateTours.map((candidate) => [candidate.id, buildTourPrimitive(candidate)]),
    );
    // 硬约束装配：合规 AI 项 → 合规本地补位。硬冲突的 AI 项直接出局，不带
    // "需放宽条件"前缀进入用户可见文案——audit-A 实测整页 12/12 条前缀刷屏
    // 被打到 4 分。合规项不足时列表由合规本地补位填到最小可见条数（6 条），
    // 短于 6 条也诚实：宁可列表短，不要一页"行程错位"的凑数项。
    const { compliant: compliantAiItems } =
      splitByIntentConflicts(rankedAiItems, finalIntent, finalPrimitiveByTourId, corpusVocab);
    const fullLocalPool = padRecommendationItems(
      compactedLocalItems,
      fallbackRecommendations(compactedCandidateTours),
    );
    const { compliant: conflictFreeLocals } =
      splitByIntentConflicts(fullLocalPool, finalIntent, finalPrimitiveByTourId, corpusVocab);
    const localItemsForFinalMerge = compoundRequest && aiItems.length === 0
      ? []
      : aiItems.length > 0
        ? conflictFreeLocals
        : compactedLocalItems;

    const baseMergedItems = buildPaddedRecommendationItems(
      mergeAiAndLocalRecommendations(compliantAiItems, localItemsForFinalMerge),
      // AI 在场时的补位池剥离理由：合规池为空的死局（约束极严且模型全选冲突项）
      // 下，垫底项曾是带"需放宽条件：…"前缀的标注项，整页像系统报错（audit-A
      // q03 12/12 刷屏）。剥成纯事实卡片后仍是可读的候选列表，只是不带说服文案。
      fallbackPaddingPoolForAssembly(
        compoundRequest,
        aiItems.length,
        conflictFreeLocals,
        fullLocalPool,
      ).map((item) => (aiItems.length > 0 ? { ...item, reason: undefined } : item)),
    );
    const mergedTourIds = new Set(baseMergedItems.map((item) => item.tourId));
    const mergedCandidateTours = availableCandidates.filter((candidate) => mergedTourIds.has(candidate.id));
    const topWeatherTourIds = new Set(baseMergedItems.slice(0, 8).map((item) => item.tourId));
    const destinationWeatherCandidates = useWeatherResearch
      ? buildDestinationWeatherCandidates(
          aiCandidatePool.filter((candidate) => topWeatherTourIds.has(candidate.id)),
          searchQuery,
          finalIntent,
        )
      : [];
    const [weatherContext, destinationWeatherInsights] = await Promise.all([
      weatherContextPromise,
      useWeatherResearch
        ? Promise.all(
            destinationWeatherCandidates.map((candidate) =>
              fetchDestinationWeatherInsight({
                destination: candidate.destination,
                travelDate: candidate.travelDate || weatherContextForRanking.travelDate,
                inferredFrom: ['候选目的地补充查询'],
                role: 'destination',
                queryReason: `该目的地天气和观赏期可能显著影响体验：${candidate.evidence.join(' / ')}`,
                corpus: candidate.corpus,
              }),
            ),
          )
        : Promise.resolve([] as DestinationWeatherInsight[]),
    ]);
    const mergedItems = prioritizeRecommendationItems(
      rewriteRecommendationCopy({
        items: baseMergedItems,
        candidateTours: mergedCandidateTours,
        destinationWeatherInsights,
        intent: finalIntent,
        weatherContext,
        userText: text,
        allowPublicInterest: allowPublicInterestForTurn,
      }),
      {
        candidateTours: mergedCandidateTours,
        intent: finalIntent,
        userText: finalEffectiveUserText,
        demandSpec: classifiedSpec ?? undefined,
        destinationWeatherInsights,
      },
    ).slice(0, aiItems.length > 0 ? MAX_AI_SELECTED_ITEMS : MAX_AI_RANKED_ITEMS);
    // 最终可见序列统一施加核心体验覆盖纪律（AI 项 + 本地补位同一比较器）。
    const coverageItems = enforceCoreCoverageDiscipline(mergedItems, {
      candidateTours: availableCandidates,
      userText: finalEffectiveUserText,
      demandSpec: classifiedSpec ?? undefined,
    });
    const finalById = new Map(coverageItems.map((item) => [item.tourId, item]));
    // Once AI order is visible, reasons and final assembly may remove hard conflicts
    // but may not reorder the surviving ids. Local minimum-count padding stays last.
    for (const id of fixedLocalIds) {
      const primitive = finalPrimitiveByTourId.get(id);
      if (primitive && getPrimitiveConflictReasons(finalIntent, primitive, corpusVocab).length === 0) {
        finalById.set(id, { tourId: id, score: 80, matchedSignals: [], recommendationTier: 'local-supplement' });
      }
    }
    const orderedFinalIds = fixedOrder?.filter((id) => fixedLocalIds.has(id)
      ? finalById.has(id)
      : compliantAiItems.some((item) => item.tourId === id)) ?? [];
    const disciplinedItems = fixedOrder
      ? [...orderedFinalIds.map((id) => finalById.get(id) ?? compliantAiItems.find((item) => item.tourId === id)!),
          ...coverageItems.filter((item) => !orderedFinalIds.includes(item.tourId) &&
            (finalIntent?.budgetPriority !== 'low' || fixedOrder?.includes(item.tourId)))]
      : enforceLowPricePreference(coverageItems, compactedCandidateTours, finalIntent, finalEffectiveUserText, classifiedSpec ?? undefined, true);
    if (finalIntent?.budgetPriority === 'low' && disciplinedItems.length > 0 &&
      disciplinedItems.every((item) => item.recommendationTier === 'local-supplement')) {
      emitProgress(onProgress, { stage: 'fallback', label: '已按省钱偏好展示本地候选',
        detail: '模型选择未进入当前低价优先列表，以下为本地候选事实，尚无模型推荐理由。', progress: 100 });
      return { conversationId, summary: '', items: disciplinedItems,
        generatedAt: new Date().toISOString(), source: 'local-preview',
        status: { mode: 'local-only', label: '低价优先的本地候选',
          detail: '模型选择未进入当前低价优先列表，以下为本地候选事实，尚无模型推荐理由。' },
        ...(finalPreferenceMemory ? { preferenceMemory: finalPreferenceMemory } : {}) };
    }
    const explanationsIncomplete = Boolean(fixedOrder?.length && orderedFinalIds.some((id) => !fixedLocalIds.has(id) && !validatedAiItems.find((item) => item.tourId === id)?.reason));
    if (explanationsIncomplete) {
      emitProgress(onProgress, { stage: 'streaming-items', label: '已保留 AI 推荐顺序',
        detail: '部分推荐理由尚未生成，可继续补充。', progress: 88,
        previewKind: disciplinedItems.some((item) => item.reason) ? 'reasons' : 'ranking', partialItems: disciplinedItems });
      return { conversationId, summary: typeof aiResponse.summary === 'string' ? aiResponse.summary : '',
        items: disciplinedItems, generatedAt: new Date().toISOString(), source: 'ai-api',
        status: { mode: 'local-only', label: '推荐理由尚未完成', detail: '已保留 AI 推荐顺序和现有理由，可继续补充。' },
        ...(finalPreferenceMemory ? { preferenceMemory: finalPreferenceMemory } : {}) };
    }
    const baseResult: AiRecommendationResult = {
      conversationId,
      summary: finalizeRecommendationSummary({
        aiSummary: typeof aiResponse.summary === 'string' ? aiResponse.summary : '',
        items: disciplinedItems,
        candidateTours: mergedCandidateTours,
        weatherContext,
        destinationWeatherInsights,
        intent: finalIntent,
        semanticNotes,
        userText: finalEffectiveUserText,
        allowPublicInterest: allowPublicInterestForTurn,
      }),
      items: disciplinedItems,
      generatedAt: new Date().toISOString(),
      source: 'ai-api',
      status: {
        mode: 'ai',
        label: 'AI 已完成推荐',
        detail: aiItems.length > 0
          ? `已结合需求理解、天气和候选排序，给出 ${countCommentaryItems(disciplinedItems)} 条建议，并展示 ${disciplinedItems.length} 条匹配结果。`
          : `AI 已完成需求理解，但排序结果未稳定映射到候选，已自动改用本地排序并展示 ${disciplinedItems.length} 条匹配结果。`,
      },
      ...(finalPreferenceMemory ? { preferenceMemory: finalPreferenceMemory } : {}),
      ...(semanticNotes ? { semanticNotes } : {}),
      ...(clarification ? { clarification } : {}),
      ...(assumptions.length > 0 ? { assumptions } : {}),
      ...(tradeoffs.length > 0 ? { tradeoffs } : {}),
      ...(finalIntent?.refinementMode ? { refinementMode: finalIntent.refinementMode } : {}),
      ...(searchRounds.length > 0 ? { searchRounds } : {}),
      ...(searchPlanningReasoning || aiCall.reasoningText
        ? {
            reasoning: [
              searchPlanningReasoning ? `【检索规划】\n${searchPlanningReasoning}` : '',
              aiCall.reasoningText ? `【最终排序】\n${aiCall.reasoningText}` : '',
            ]
              .filter(Boolean)
              .join('\n\n'),
          }
        : {}),
      ...(aiCall.usage?.tokensSeen
        ? {
            usage: {
              model: aiCall.model,
              promptTokens: aiCall.usage.promptTokens,
              cachedPromptTokens: aiCall.usage.cachedPromptTokens,
              completionTokens: aiCall.usage.completionTokens,
              reasoningTokens: aiCall.usage.reasoningTokens,
            },
          }
        : {}),
    };
    // 首轮结果已经是完整的 25 条/排序：先交给页面落盘，再补第 9-15 条详细理由。
    // 补全失败就保留一句话理由；补全期间锁屏也不会丢掉已展示的结果。
    const deferredTargets = getDeferredReasonTargets(baseResult);
    let finalResult: AiRecommendationResult;
    if (deferredTargets.length > 0) {
      baseResult.reasonPhase = 'base';
      onBaseResult?.({ ...baseResult });
      emitProgress(onProgress, {
        stage: 'ranking',
        label: `前 ${MAX_AI_PROMPT_REASON_ITEMS} 条已就绪`,
        detail: `剩余 ${deferredTargets.length} 条详细理由正在补全，可先查看。`,
        progress: 92,
      });
      let upgradeBudget = AI_REASON_UPGRADE_TIMEOUT_MS;
      try {
        upgradeBudget = Math.min(AI_REASON_UPGRADE_TIMEOUT_MS, remainingBudget() ?? AI_REASON_UPGRADE_TIMEOUT_MS);
      } catch {
        upgradeBudget = 1;
      }
      finalResult = await upgradeDeferredReasons({
        configs,
        result: baseResult,
        candidateTours: mergedCandidateTours,
        userText: finalEffectiveUserText,
        ...(signal ? { signal } : {}),
        timeoutMs: upgradeBudget,
      });
    } else {
      baseResult.reasonPhase = 'full';
      finalResult = baseResult;
    }
    if (finalResult.reasonPhase === 'base') return finalResult;
    emitProgress(onProgress, {
      stage: 'completed',
      label: '推荐结果已生成',
      detail: `已完成排序，给出 ${countCommentaryItems(finalResult.items)} 条建议，并展示 ${finalResult.items.length} 条匹配线路。`,
      progress: 100,
      substeps: withActiveSubstep(
        [
          { id: 'ranked', label: '排序结果已完成' },
          { id: 'top', label: '置顶建议线路' },
          { id: 'ready', label: '返回推荐摘要' },
        ],
        'ready',
      ),
    });
    return finalResult;
  } catch (error) {
    // 用户取消不是失败：不能走本地兜底——放弃之后又冒出一屏"推荐"，
    // 用户会以为取消没生效。直接把取消信号交给调用方静默收尾。
    if (signal?.aborted || (error instanceof DOMException && error.name === 'AbortError')) {
      throw new DOMException('AI request cancelled', 'AbortError');
    }
    const failureDetail = getAiFailureDetail(error);
    const fallbackPool = runtimeFallbackItems.length > 0 ? runtimeFallbackItems : getMemoryBackedLocalItems();
    // AI 失败时也不能退回“把本地候选全展示出来”。对复合需求，备用路径
    // 仍然要沿用同一套体验组合判断；没有强组合候选时宁可少给，也不拿纯
    // 温泉/纯玩水线路凑成一长串“推荐”。
    const compoundFallback = keepAiItemsForCompoundExperience(
      fallbackPool,
      candidatePool,
      text,
    );
    const fallbackItems = (getCoverageTermsForQuality(text).length >= 2
      ? compoundFallback
      : fallbackPool
    ).slice(0, MAX_AI_SELECTED_ITEMS);
    if (typeof console !== 'undefined' && typeof console.warn === 'function') {
      console.warn('[ai-recommendation] fallback to local recommendations:', failureDetail);
    }
    emitProgress(onProgress, {
      stage: 'fallback',
      label: 'AI 暂不可用，已切换备用方案',
      detail: `正在从 ${candidatePool.length} 条候选线路里给出本地补位结果。`,
      progress: 100,
      substeps: withActiveSubstep(
        [
          { id: 'detect', label: '检测 AI 不可用' },
          { id: 'rules', label: '切换本地补位' },
          { id: 'return', label: '返回备用推荐' },
        ],
        'return',
      ),
    });

    return {
      conversationId,
      summary: 'AI 接口暂时不可用，已先返回本地候选补位结果。',
      items: fallbackItems,
      generatedAt: new Date().toISOString(),
      source: 'local-preview',
      status: {
        mode: 'fallback',
        label: 'AI 未完成，本次已降级到本地推荐',
      detail: `为了不中断结果展示，已先返回 ${fallbackItems.length} 条本地候选补位结果。${failureDetail ? ` (${failureDetail})` : ''}`,
      },
      ...(runtimePreferenceMemory ? { preferenceMemory: runtimePreferenceMemory } : {}),
    };
  }
}
