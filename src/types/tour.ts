// 全域旅游数据类型定义：TourSummary 面向列表，TourDetail 面向详情。
// ResolvedTour 表示完整数据，Tour 表示前端运行时可能只拿到摘要的宽类型。
export interface DayItinerary {
  day: number;
  title: string;
  description: string;
  meals: string[];
  accommodation: string;
  activities: string[];
}

export interface DataQuality {
  hasStructuredDepartureDates?: boolean;
  isDepartureDateReliable?: boolean;
  // availabilityConfidence 取值：low=结构化数据不可信，medium=部分可信，high=来源稳定可信
  availabilityConfidence?: 'low' | 'medium' | 'high';
  riskFlags?: string[];
  syntheticFields?: string[];
  fieldSources?: Record<string, 'source' | 'detail' | 'inferred' | 'unknown' | 'synthetic'>;
}

export type GeoLevel = 'country' | 'region' | 'city' | 'town' | 'poi';
export type GeoStatus = 'complete' | 'destination_only' | 'unmapped';
export type GeoSource = 'source' | 'catalog' | 'geocoder' | 'osm' | 'inferred' | 'unknown';
export type GeoConfidence = 'low' | 'medium' | 'high';

export interface GeoAddress {
  formatted?: string;
  country?: string;
  province?: string;
  city?: string;
  district?: string;
  locality?: string;
  street?: string;
  houseNumber?: string;
  postalCode?: string;
}

export interface TourGeoPoint {
  placeId: string;
  name: string;
  normalizedName: string;
  label?: string;
  country?: string;
  province?: string;
  city?: string;
  locality?: string;
  address?: GeoAddress;
  latitude: number;
  longitude: number;
  coordinateSystem: 'wgs84';
  level: GeoLevel;
  /** The recognized entity may be a POI even when only a city fallback coordinate exists. */
  semanticLevel?: GeoLevel;
  coordinateSource: 'catalog' | 'geocoder' | 'osm' | 'fallback' | 'inferred';
  precision?: 'exact' | 'approximate';
  source: GeoSource;
  confidence: GeoConfidence;
}

export interface GeoPlaceIndexEntry extends TourGeoPoint {
  tourIds: string[];
  tourCount: number;
  roles: ('departure' | 'destination' | 'stop' | 'boarding')[];
}

export interface TourGeo {
  departure?: TourGeoPoint;
  destination?: TourGeoPoint;
  stops: TourGeoPoint[];
  status: GeoStatus;
  routeRegion?: 'local' | 'nearby-province' | 'national' | 'international' | 'unknown';
}

/**
 * 上车点（集合点）。多个源站原文写明"统一在指定集合点上下车"/"回程统一送团地点"，
 * 故同一份数据同时用于上车与下车筛选，不区分两份。
 *
 * 结构化字段仅供索引与展示；语义判断以 `TourBoarding.raw` 原文为准，
 * 因为"增城广场"这类说法与站点实际名称（"增城中海城市广场"）不存在字面匹配关系。
 */
export interface BoardingPoint {
  name: string;
  /** 行政区，来自源站分组（"增城区：增城中海城市广场"）。 */
  district?: string | null;
  /** 接送门槛（"4人起接" 的 4）。低于该人数不接送，是可成行的硬条件。 */
  quota?: string | null;
  /** 所属城市，来自省份/城市层级前缀（"广东 广州 龙溪A"）。 */
  city?: string | null;
  /** 集合/发车时间，源站给出时才有。 */
  time?: string | null;
}

export interface TourBoarding {
  points: BoardingPoint[];
  /** 字段原文（含接送方式、回程地点、清单外区域门槛等非站点描述），供 AI 判定。 */
  raw?: string;
  /** 展示用摘要，如 "珠江新城B2 等4个上车点"。 */
  summary?: string;
}

export interface GeoResolution {
  input: {
    destination: string;
    hasTitle: boolean;
    itineraryDays: number;
    accommodationDays: number;
    highlightCount: number;
  };
  mining: {
    status: string;
    candidateLabels: string[];
    candidateSources: string[];
    rejectedLabels: string[];
    reasons: string[];
  };
  osm: { status: string; reason?: string; label?: string };
  geocoder: { status: string; queries: string[]; reason?: string };
  final: { status: string; source?: string; precision?: 'exact' | 'approximate'; reason?: string };
  fallback?: { status: string; reason?: string; level?: GeoLevel };
}

export type ServiceAvailability = 'included' | 'excluded' | 'unknown';

export interface MealCounts {
  breakfast: number;
  lunch: number;
  dinner: number;
}

export interface ServiceStatus {
  visaRequirements: ServiceAvailability;
  travelInsurance: ServiceAvailability;
  tourGuideService: ServiceAvailability;
}

export interface TourMeta {
  aiTags?: string[];
  sourceFeatures?: string[];
  sourceAttributes?: Record<string, unknown>;
  structuredDetails?: {
    accommodationDetails: string[];
    mealCounts?: MealCounts | null;
    serviceStatus: ServiceStatus;
  };
  dataQuality?: DataQuality;
}

export interface TourSummary {
  id: string;
  sourceId?: string;
  title: string;
  source: string;
  destination: string;
  duration: number;
  price: number;
  originalPrice?: number;
  priceUnit: string;
  // departureDate 是默认展示班期；departureDates 是全部班期；hotDepartureDates 是热门班期子集。
  departureDate: string;
  transportType: string;
  accommodationLevel: string;
  meals: string;
  singleSupplementNote: string;
  highlights: string[];
  rating: number;
  bookingUrl: string;
  images: string[];
  tags: string[];
  isHot: boolean;
  isNew: boolean;
  isFlashSale: boolean;
  flashSaleEndTime?: string;
  discountRate?: number;
  groupSize: string;
  theme: string;
  /** `unknown` = 该数据切片没有体力信息（例如地图降采样卡片），展示与排序都不得臆断成 easy。 */
  leisureLevel: 'easy' | 'medium' | 'hard' | 'unknown';
  suitableFor: string[];
  season: string;
  departureDates?: string[];
  hotDepartureDates?: string[];
  meta?: TourMeta;
  dataQuality?: DataQuality;
  geo?: TourGeo;
  boarding?: TourBoarding;
}

export interface TourIndexEntry {
  id: string;
  sourceId?: string;
  title: string;
  source: string;
  destination: string;
  duration: number;
  price: number;
  bookingUrl: string;
  departureDate: string;
  departureDates?: string[];
  hotDepartureDates?: string[];
  transportType: string;
  accommodationLevel: string;
  meals: string;
  highlights: string[];
  tags: string[];
  isHot: boolean;
  isNew: boolean;
  isFlashSale: boolean;
  theme: string;
  /** 见 TourSummary.leisureLevel：`unknown` 表示切片里没有体力信息。 */
  leisureLevel: 'easy' | 'medium' | 'hard' | 'unknown';
  rating: number;
  groupSize: string;
  suitableFor: string[];
  season: string;
  page: number;
  searchText?: string;
  geo?: TourGeo;
}

export interface TourMapCardEntry {
  id: string;
  sourceId?: string;
  title: string;
  source: string;
  destination: string;
  duration: number;
  price: number;
  departureDate: string;
  bookingUrl: string;
  transportType: string;
  departureDates?: string[];
  hotDepartureDates?: string[];
}

export interface TourDetail {
  sourceLogo: string;
  returnDate: string;
  accommodationStars: number;
  accommodationDetails?: string[];
  mealCounts?: MealCounts;
  serviceStatus?: ServiceStatus;
  singleSupplement: number;
  availableSeats: number;
  totalSeats: number;
  itinerary: DayItinerary[];
  inclusions: string[];
  exclusions: string[];
  optionalExpenses?: string[];
  importantNotes: string[];
  visaRequirements: string;
  travelInsurance: boolean;
  tourGuideService: boolean;
  freeWiFi: boolean;
  childPolicy: string;
  cancellationPolicy: string;
  refundPolicy: string;
  reviewCount: number;
  url?: string;
  difficulty: string;
  language: string;
  sourceId?: string;
  createdAt: string;
  updatedAt: string;
  geoResolution?: GeoResolution;
}

export type ResolvedTour = TourSummary & TourDetail;

export type Tour = TourSummary & Partial<TourDetail>;

export type FilterState = {
  destination: string;
  minPrice: number | null;
  maxPrice: number | null;
  duration: number | null;
  source: string;
  // 筛选条件里的 departureDate 表示单点选中班期，起止范围由 departureDateStart/End 表达。
  departureDate: string;
  departureDateStart: string;
  departureDateEnd: string;
  theme: string;
  sortBy: 'price_asc' | 'price_desc' | 'hot' | 'new' | 'soon';
  hideExpired: boolean;
};

export type AiRecommendationMessageRole = 'assistant' | 'user';

export interface AiRecommendationMessage {
  id: string;
  role: AiRecommendationMessageRole;
  content: string;
  createdAt: string;
}

export interface AiRecommendationItem {
  tourId: string;
  score: number;
  reason?: string;
  matchedSignals: string[];
  /** 需求满足数：字典序排序的顶层键（核心体验覆盖），泛需求为 0 */
  demandCoverage?: number;
  /** 结构化约束满足数/检查数（天数窗、预算上限）：字典序第二层方向键 */
  constraintFit?: number;
  constraintChecked?: number;
  /** 质量红旗（异地收客/geo/字段矛盾/标题天数矛盾）：同档排无红旗之后 */
  qualityFlag?: boolean;
  /** 预算超窗但贴边（≤1.25x）：fit=0 档内的次级方向键 */
  constraintNear?: number;
  /** 预算远超（>2x 上限）长线：显式预算查询下沉到同档非 outlier 之后 */
  budgetOutlier?: boolean;
  semanticFit?: string;
  semanticSignals?: string[];
  semanticBoundary?: string;
  /** 内部文案来源：模型原文优先，只有模型没有给出可用文案时才是兜底。 */
  reasonSource?: 'ai' | 'fallback';
  recommendationTier?: 'ai-detailed' | 'ai-brief' | 'local-supplement';
}

// AI 推荐流程模式：ai=正常调用模型，fallback=模型失败后降级，local-only=只走本地规则。
export type AiRecommendationProcessMode = 'ai' | 'fallback' | 'local-only';

// AI 推荐阶段按 queued → intent → context → ranking → completed/fallback 流转。
// streaming-items 是 ranking 中的一个子状态：模型还在逐条写 items，
// 但已经有若干条完整可用，先把它们摆出来，避免用户对着加载态干等。
export type AiRecommendationProgressStage =
  | 'queued'
  | 'intent'
  | 'context'
  | 'ranking'
  | 'streaming-items'
  | 'completed'
  | 'fallback';

// 子步骤状态按 pending → active → done 演进。
export type AiRecommendationSubstepStatus = 'pending' | 'active' | 'done';

export interface AiRecommendationSubstep {
  id: string;
  label: string;
  detail?: string;
  status: AiRecommendationSubstepStatus;
}

// 流式思维链快照：主供应商（thinking）走 SSE 时边生成边回传，面板实时展示"模型在干什么"。
export interface AiRecommendationLiveThinking {
  /** 正在输出的模型 */
  model?: string;
  /** 思维链已输出字符数 */
  chars: number;
  /** 正文 JSON 已输出字符数（与思维链分开统计） */
  outputChars?: number;
  /** 思维链尾部摘录（限长，用于实时滚动展示） */
  excerpt: string;
  /** 本次 AI 调用已进行毫秒数 */
  elapsedMs: number;
  /** 思维链是否已结束、进入正文 JSON 生成阶段 */
  writingAnswer: boolean;
}

export interface AiRecommendationProgress {
  stage: AiRecommendationProgressStage;
  label: string;
  detail: string;
  progress: number;
  substeps?: AiRecommendationSubstep[];
  /** 主供应商流式思维链的当前快照；仅在流式调用进行中存在 */
  liveThinking?: AiRecommendationLiveThinking;
  /**
   * 流式增量推荐：模型还在生成后续条目时，已经写完整并通过校验的那部分。
   * 仅供 UI 提前展示，正式结果仍以请求结束后的完整解析为准。
   */
  partialItems?: AiRecommendationItem[];
  /** Candidate filtering is local; ranking and reasons are model output. */
  previewKind?: 'candidates' | 'ranking' | 'reasons';
}

export interface AiRecommendationStatus {
  mode: AiRecommendationProcessMode;
  label: string;
  detail: string;
}

export interface AiRecommendationSemanticNotes {
  worldKnowledgeUse?: string;
  softCriteria: string[];
  cannotAssert: string[];
  caveat?: string;
}

export interface AiRecommendationClarification {
  question: string;
  reason?: string;
  options?: string[];
}

export interface AiRecommendationSearchRound {
  query: string;
  hitCount: number;
  /** 贴合用户点名体验主题的命中数；需求提取不出概念主题时缺省 */
  alignedCount?: number;
  topTitles?: string[];
}

export interface AiRecommendationUsage {
  model?: string;
  promptTokens?: number;
  cachedPromptTokens?: number;
  completionTokens?: number;
  reasoningTokens?: number;
}

export interface AiRecommendationResult {
  conversationId: string;
  summary: string;
  items: AiRecommendationItem[];
  generatedAt: string;
  /** 模型思维链（检索规划 + 最终排序），仅主供应商开启 thinking 时存在 */
  reasoning?: string;
  /** 多轮查找轨迹：每轮检索式、命中数与参考命中 */
  searchRounds?: AiRecommendationSearchRound[];
  /** 主供应商返回的 token 用量，含前缀 KV 缓存命中 */
  usage?: AiRecommendationUsage;
  /** 本轮多轮模式：new_search / refine_previous / broaden / replace_destination */
  refinementMode?: string;
  source: 'local-preview' | 'ai-api';
  status?: AiRecommendationStatus;
  /**
   * 理由补全阶段：base = 排序/条目已定、第 9-15 条详细理由还在补；
   * full = 全部详细理由已就绪。旧数据没有这个字段，视同 full。
   */
  reasonPhase?: 'base' | 'full';
  preferenceMemory?: AiPreferenceMemory;
  semanticNotes?: AiRecommendationSemanticNotes;
  clarification?: AiRecommendationClarification;
  assumptions?: string[];
  tradeoffs?: string[];
}

export interface AiProviderConfig {
  apiKey: string;
  baseUrl: string;
  model: string;
}

export interface AiWeatherContext {
  destination: string;
  travelDate?: string;
  forecastSummary: string;
  dateSpecificSummary?: string;
  weatherWindowLabel?: string;
  weatherRiskLevel?: 'better' | 'mixed' | 'worse' | 'unknown';
  weatherComfortScore?: number;
  weatherComfortSummary?: string;
  weatherTemperatureComfort?: number;
  weatherHumidityComfort?: number;
  weatherOutdoorIndex?: number;
  seasonAdvice: string[];
  inferredFrom?: string[];
  queryReason?: string;
  bestSeasonNote?: string;
  role?: 'departure' | 'destination';
  source: 'open-meteo' | 'seasonal-rule' | 'none';
}

export interface AiPreferenceMemory {
  destinationHints: string[];
  travelStyle: string[];
  mustHave: string[];
  avoid: string[];
  weatherSensitivity: string[];
  semanticFocus?: string[];
  nearestAlternativeOkay?: boolean | null;
  budgetMin?: number | null;
  budgetMax?: number | null;
  budgetPriority?: 'low' | 'balanced' | 'premium' | null;
  tripDays?: number | null;
  tripDaysMin?: number | null;
  tripDaysMax?: number | null;
  departureWithinDays?: number | null;
  departureWeekdays: number[];
  returnWeekdays?: number[];
  departureTimeOfDay?: string | null;
  refinementMode?: 'new_search' | 'refine_previous' | 'broaden' | 'replace_destination' | null;
  updatedAt: string;
}

export type AiRecommendationCandidate = Pick<
  TourSummary,
  | 'id'
  | 'title'
  | 'source'
  | 'destination'
  | 'duration'
  | 'price'
  | 'departureDate'
  | 'departureDates'
  | 'transportType'
  | 'accommodationLevel'
  | 'meals'
  | 'highlights'
  | 'tags'
  | 'isHot'
  | 'theme'
  | 'suitableFor'
  | 'leisureLevel'
  | 'season'
  | 'rating'
  | 'groupSize'
  | 'hotDepartureDates'
  | 'boarding'
  | 'geo'
>;

export interface AiRecommendationPreparation {
  spec: {
    demands: Array<{ terms: string[]; relation: 'and' | 'or' }>;
    avoid: string[];
    /** 模型知识展开后的具体目的地（区域词归一）。 */
    destinations?: string[];
    source: 'classifier' | 'lexical';
  } | null;
  queries: string[];
  understanding: string;
  pricePreference?: 'low' | 'premium' | 'none' | 'unchanged';
}

export interface AiRecommendationRequest {
  /** Only the built-in final ranking can detach; the transport never receives headers or credentials. */
  fetchRankingTask?: (body: string, signal: AbortSignal) => Promise<Response>;
  /** Optional caller deadline; omitted for progressive enrichment. Provider timeouts still apply. */
  timeoutMs?: number;
  conversationId: string;
  messages: AiRecommendationMessage[];
  candidateTours: AiRecommendationCandidate[];
  activeFilters: FilterState;
  searchQuery: string;
  aiConfig?: Partial<AiProviderConfig>;
  preferenceMemory?: AiPreferenceMemory | null;
  previousResult?: AiRecommendationResult | null;
  /** Only the caller that owns a suspended attempt may request same-turn resume. */
  resumeInterrupted?: boolean;
  /** Validated result from this exact turn, never a previous conversation result. */
  resumeCheckpoint?: AiRecommendationResult | null;
  /**
   * 上一轮已经拿到的分类头结果。恢复同一轮时传回来，跳过 4s 的分类头调用，
   * 也避免重新规划出不同的检索式（恢复后结果跟第一次不一致）。
   */
  resumePreparation?: AiRecommendationPreparation | null;
  /** 分类头结果就绪时回调一次；面板据此落盘，供中断恢复复用。 */
  onPreparationReady?: (preparation: AiRecommendationPreparation) => void;
  /**
   * 首轮结果（25 条、排序已定，前 8 条详细、其余一句话）已就绪时回调一次。
   * 面板先把这份结果展示/落盘，补全第 9-15 条详细理由不会白丢。
   */
  onBaseResult?: (result: AiRecommendationResult) => void;
  onProgress?: (progress: AiRecommendationProgress) => void;
  // 取消信号：面板点「取消这次查找」或组件卸载时 abort，真正掐断底层 fetch。
  // 不传时行为与既往一致（无法取消，跑到超时/完成）。
  signal?: AbortSignal;
}
