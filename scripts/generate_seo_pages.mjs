import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const SITE = 'https://nuctori.github.io/EverywhereWeGoGz/';
const BRAND = '老广去边度';
const cities = [
  { slug: 'huizhou', name: '惠州', tip: '海边团和温泉团不要只比天数：先看海景房是否写入行程、沙滩是否需要自费，再核对去程上车点和返程下车点。' },
  { slug: 'foshan', name: '佛山', tip: '顺德美食、古村和演出团都能排进短假。比一日游时，留意团费是否含演出票、正餐和景区接驳，别把自费项目算进已含费用。' },
  { slug: 'shaoguan', name: '韶关', tip: '温泉团重点看房型、温泉次数和单房差；山景或徒步团重点看步行强度和返程安排。同为两三天，行程强度差别可能很大。' },
  { slug: 'zhuhai', name: '珠海', tip: '海滨散步、海岛和港珠澳大桥观光不是同一类行程。先确认是坐车上桥、乘船观桥还是只在岸边远眺；涉船行程还要看天气变更规则。' },
  { slug: 'jiangmen', name: '江门', tip: '赤坎、开平碉楼、新会陈皮和恩平温泉分布在不同片区。一日团先看是否把时间留给最想去的地方；住宿团再确认门票和餐食。' },
];
const verified = new Set(['source', 'detail']);
const trim = value => typeof value === 'string' ? value.trim() : '';
const decodedEntities = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', middot: '·', ldquo: '“', rdquo: '”', lsquo: '‘', rsquo: '’' };
const plain = value => trim(value).replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (match, key) => {
  if (key[0] !== '#') return Object.hasOwn(decodedEntities, key) ? decodedEntities[key] : match;
  const point = key[1]?.toLowerCase() === 'x' ? Number.parseInt(key.slice(2), 16) : Number(key.slice(1));
  return point > 0 && point <= 0x10ffff && !(point >= 0xd800 && point <= 0xdfff) ? String.fromCodePoint(point) : match;
}).replace(/\s+/g, ' ');
const esc = value => String(value).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);
const dateOnly = value => {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return '';
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(+date) && date.toISOString().slice(0, 10) === value ? value : '';
};
const chinaCalendar = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' });
const shanghaiToday = () => chinaCalendar.format(new Date());
const departureDay = value => {
  const date = dateOnly(value);
  if (date || typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/.test(value) || !dateOnly(value.slice(0, 10))) return date;
  const instant = new Date(value);
  return Number.isNaN(+instant) ? '' : chinaCalendar.format(instant);
};
const fromGuangzhou = /广州(?:市)?(?:出发|往返|始发)|(?:出发地|集合地)[：:\s]*广州/;
const isGuangzhou = value => /^广州市?$/.test(trim(value));

// A bounded source label such as 【佛山始发】 or ＜深圳北站出发＞
// describes the origin, not the destination. Do not infer a city from prose.
const originLabel = /(?:^|[【<＜（(])([\p{Script=Han}]{2,10})(?:始发|出发)(?=$|[】>＞）)\s：:])/gu;
const lodgingOnly = /住宿套餐|仅住宿|仅含住宿|不含交通/;
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function isKnownUnavailable(entries, url, today) {
  if (!Object.hasOwn(entries, url)) return false;
  const result = entries[url];
  const checked = Date.parse(result?.checked_at);
  const dayStart = Date.parse(`${today}T00:00:00+08:00`);
  return ['unavailable', 'http_error'].includes(result?.category) &&
    (Number.isNaN(checked) || (checked >= dayStart - 168 * 3600000 && checked < dayStart + 86400000));
}

function selectTours(tours, city, today, availability) {
  const candidates = [];
  for (const tour of tours) {
    if (tour?.destination !== city.name || !trim(tour.id)) continue;
    const { departure, destination } = tour.geo ?? {};
    if (destination?.province && !/^广东省?$/.test(destination.province)) continue;
    if (destination?.country && destination.country !== '中国') continue;
    const title = plain(tour.title);
    const source = plain(tour.source);
    const duration = tour.duration;
    if (!title || !source || !Number.isFinite(duration) || duration < 0.5 || duration > 3) continue;
    if (tour.meta?.sourceAttributes?.productType === 'FREE_TOUR' || lodgingOnly.test(title) ||
      [...title.matchAll(originLabel)].some(([, place]) => !place.startsWith('广州'))) continue;
    if (trim(departure?.city) && !isGuangzhou(departure.city)) continue;
    if (destination?.level === 'city' && trim(destination.city) && destination.city.replace(/市$/, '') !== city.name) continue;
    const quality = tour.dataQuality ?? tour.meta?.dataQuality ?? {};
    if (quality.syntheticFields?.length || quality.riskFlags?.length) continue;
    const fields = quality.fieldSources ?? {};
    const explicitDuration = /(?<![\d./~-])([1-9](?:\.\d+)?)\s*(?:天|日)(?![\d])/u.exec(title.split(/[＊*丨|]/, 1)[0]);
    if (explicitDuration && !/[\d]\s*[/~–-]\s*[\d]\s*天/.test(title) && Number(explicitDuration[1]) !== duration) continue;
    const rawDates = [tour.departureDate, ...(Array.isArray(tour.departureDates) ? tour.departureDates : [])].filter(value => value != null && value !== '');
    const dates = [...new Set(rawDates.map(departureDay).filter(Boolean))].sort();
    if ((tour.departureDates != null && !Array.isArray(tour.departureDates)) || (rawDates.length && !dates.length)) {
      console.warn(`[seo] ${JSON.stringify(tour.id)}: no valid departure dates in a populated field; skipping`);
      continue;
    }
    const upcoming = dates.filter(date => date >= today);
    if (dates.length && !upcoming.length) continue;
    const listedDates = verified.has(fields.departureDates) && quality.isDepartureDateReliable !== false && quality.hasStructuredDepartureDates !== false ? upcoming.slice(0, 3) : [];
    const boarding = Array.isArray(tour.boarding?.points) ? tour.boarding.points : [];
    const guangzhou = (isGuangzhou(departure?.city) && departure.source !== 'inferred' && departure.confidence !== 'low') || fromGuangzhou.test(title);
    let url;
    try {
      url = new URL(trim(tour.bookingUrl));
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hostname.endsWith('cctpage.com')) continue;
    } catch { continue; }
    if (isKnownUnavailable(availability, trim(tour.bookingUrl), today) || isKnownUnavailable(availability, url.href, today)) continue;
    const rawBoarding = trim(tour.boarding?.raw).replace(/：/g, ':');
    const points = boarding.flatMap(point => {
      const name = plain(point?.name);
      const time = trim(point?.time);
      const quota = plain(point?.quota);
      if (!name || name.length > 55 || /\d{1,2}[:：]\d{2}/.test(name) ||
        (fields.boarding && !verified.has(fields.boarding))) return [];
      // Require a positive source-text match in an explicit departure/meeting
      // field. A parsed name or time by itself may be a hotel check-in or a policy.
      const line = rawBoarding.split(/\r?\n/).find(text =>
        /^(?:集合(?:地点|时间|安排)|上车(?:地点|时间|安排)|出发(?:地点|时间)|发车时间)\s*:/.test(text.trim()) && text.includes(name));
      if (!line) return [];
      const matchingTime = /^([01]\d|2[0-3]):[0-5]\d$/.test(time) &&
        (line.includes(`${time}${name}`) || line.includes(`${time} ${name}`) || line.includes(`${name} ${time}`));
      return [`${name}${matchingTime ? ` ${time}` : ''}${quota && line.includes(quota) ? `（${quota}）` : ''}`];
    }).slice(0, 3);
    const unit = plain(tour.priceUnit).replace(/^元\s*\/\s*/, '');
    const price = verified.has(fields.price) && Number.isFinite(tour.price) && tour.price > 0 && unit ? `¥${tour.price} / ${unit}` : '';
    const details = new URLSearchParams({ tour: tour.id });
    if (trim(tour.sourceId)) details.set('sourceId', tour.sourceId);
    candidates.push({ title, source, duration, listedDates, guangzhou, price, points, url: url.href, details });
  }
  candidates.sort((a, b) => Number(Boolean(b.listedDates.length)) - Number(Boolean(a.listedDates.length)) || Number(b.guangzhou) - Number(a.guangzhou) || Number(Boolean(b.points.length)) - Number(Boolean(a.points.length)) || (a.listedDates[0] ?? '').localeCompare(b.listedDates[0] ?? ''));
  const sources = new Map();
  const seen = new Set();
  const result = [];
  for (const tour of candidates) {
    const nameKey = `${tour.source}/${tour.title}`;
    if (seen.has(tour.url) || seen.has(nameKey) || (sources.get(tour.source) ?? 0) >= 4) continue;
    seen.add(tour.url);
    seen.add(nameKey);
    sources.set(tour.source, (sources.get(tour.source) ?? 0) + 1);
    result.push(tour);
    if (result.length >= 10) break;
  }
  return result;
}

const route = slug => `destinations/${slug}/`;
const canonical = url => `<link rel="canonical" href="${esc(url)}">`;
const asset = (base, name) => `${base}seo/${name}`;
const cityLinks = (pages, base) => pages.map(({ slug, name }) => `<li><a href="${base}${route(slug)}">${esc(name)}跟团游</a></li>`).join('');
const card = (tour, base) => `<article class="seo-card">
<h3>${esc(tour.title)}</h3>
<dl><div><dt>供应商</dt><dd>${esc(tour.source)}</dd></div><div><dt>行程</dt><dd>${tour.duration} 天</dd></div>
<div><dt>参考价</dt><dd>${esc(tour.price || '价格待核实')}</dd></div>
<div><dt>已公布班期</dt><dd>${tour.listedDates.length ? tour.listedDates.map(d => `<time datetime="${d}">${d}</time>`).join('、') : '待向供应商确认'}</dd></div>
<div><dt>出发城市</dt><dd>${tour.guangzhou ? '资料标注广州' : '广州上车待核实'}</dd></div>
<div><dt>资料所列上车点</dt><dd>${tour.points.length ? tour.points.map(esc).join('、') : '暂无明确站点和时间'}</dd></div></dl>
<p class="seo-actions"><a href="${base}#tour?${esc(tour.details)}" data-seo-event="seo_tour_detail_click">查看站内行程</a><a href="${esc(tour.url)}" rel="noopener noreferrer" data-seo-event="seo_supplier_outbound_click">去供应商确认</a></p></article>`;

// Show one real itinerary per indexed city before React takes over the root.
// Link to the comparison section, which starts with this exact itinerary.
function homePreview(indexed, base, updated) {
  if (!indexed.length) return '';
  const rows = indexed.map(({ slug, name, tours }) => {
    const tour = tours[0];
    return `<article class="seo-card"><h3><a href="${base}${route(slug)}#seo-tours">${esc(name)} · ${esc(tour.title)}</a></h3>
<p>${esc(tour.source)} · ${tour.duration} 天 · ${tour.price ? `参考价 ${esc(tour.price)}` : '价格待核实'}${tour.listedDates.length ? ` · 班期 ${tour.listedDates[0]}` : ''}</p></article>`;
  });
  return `<section aria-label="周边线路速览"><h2>周边线路速览</h2>
<p>${updated ? `数据更新：${updated}。` : ''}班期不代表实时余位，请向供应商确认广州上车点。</p>${rows.join('\n')}</section>`;
}

function renderCity(page, indexed, base, updated) {
  const { slug, name, tip, tours, indexable } = page;
  const title = `广州周边·${name}跟团游｜短途线路、参考价与班期 - ${BRAND}`;
  const description = `比较${name}一至三天跟团游线路的价格、班期和供应商；核对广州出发与上车点信息，预订前请向供应商确认。`;
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title><meta name="description" content="${esc(description)}">
${canonical(new URL(route(slug), SITE))}${indexable ? '' : '<meta name="robots" content="noindex,follow">'}
<link rel="icon" href="${base}brand/laoguang-favicon.png"><link rel="stylesheet" href="${asset(base, 'pages.css')}">
<script defer src="${asset(base, 'events.js')}"></script></head><body class="seo-city" data-seo-destination="${slug}">
<main class="seo-wrap"><nav aria-label="当前位置"><a href="${base}">${BRAND}首页</a> / ${esc(name)}</nav>
<header class="seo-intro"><p class="seo-kicker">广州周边 · 1–3 天跟团游</p><h1>${esc(name)}跟团游：线路、班期与上车点</h1><p>${esc(tip)}</p></header>
<section aria-labelledby="seo-tours"><h2 id="seo-tours">${esc(name)}线路对比</h2>
<p>价格、班期和集合点来自供应商资料，不代表实时余位。未明确标注广州出发的线路，请先核对能否在广州上车。${updated ? `数据更新：<time datetime="${updated}">${updated}</time>。` : ''}</p>
${tours.length ? tours.map(tour => card(tour, base)).join('\n') : '<p>暂未找到资料足够的短途线路，可返回首页查看其他目的地。</p>'}</section>
<nav class="seo-nav" aria-label="其他周边目的地"><ul>${cityLinks(indexed.filter(other => other.slug !== slug), base)}</ul></nav></main></body></html>`;
}

const dist = process.argv[2] ?? 'dist';
const today = process.argv[3] ?? shanghaiToday();
if (!dateOnly(today)) throw new Error('Invalid comparison date');
const configuredBase = (process.env.APP_BASE ?? '').trim().replace(/^\/+|\/+$/g, '');
if (configuredBase && !/^[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*$/.test(configuredBase)) throw new Error('Invalid APP_BASE');
const base = configuredBase ? `/${configuredBase}/` : '/';
const list = JSON.parse(readFileSync(join(dist, 'data/tours-list.json'), 'utf8'));
const meta = JSON.parse(readFileSync(join(dist, 'data/tours-meta.json'), 'utf8'));
const availability = JSON.parse(readFileSync(process.argv[4] ?? new URL('../src/data/tour-availability-cache.json', import.meta.url), 'utf8'));
if (!Array.isArray(list)) throw new Error('Expected tours-list.json array');
if (!isObject(meta) || (meta.latestUpdatedAt != null && typeof meta.latestUpdatedAt !== 'string')) {
  throw new Error('Invalid tours-meta.json: latestUpdatedAt must be a string or unknown');
}
const timestamp = trim(meta.latestUpdatedAt);
const updated = dateOnly(timestamp.slice(0, 10));
if (timestamp && !updated) throw new Error('Invalid tours-meta.json: latestUpdatedAt has no valid calendar date');
if (!isObject(availability?.entries)) throw new Error('Expected availability cache entries map');
const pages = cities.map(city => {
  const tours = selectTours(list, city, today, availability.entries);
  return { ...city, tours, indexable: tours.length >= 3 && new Set(tours.map(tour => tour.source)).size >= 2 };
});
const indexed = pages.filter(page => page.indexable);
const homePath = join(dist, 'index.html');
const home = readFileSync(homePath, 'utf8');
if (!home.includes('<div id="root"></div>') || !home.includes('</head>')) throw new Error('Built homepage template changed');
writeFileSync(homePath, home
  .replace('</head>', `${canonical(SITE)}\n<link rel="stylesheet" href="${asset(base, 'pages.css')}">\n</head>`)
  .replace('<div id="root"></div>', () => `<div id="root"><main class="seo-wrap seo-intro"><p class="seo-kicker">${BRAND}</p><h1>广州出发周边游线路聚合</h1><p>比较广州及周边跟团游的参考价、供应商、班期和上车点。按目的地浏览短途线路，预订前向供应商确认。</p>${homePreview(indexed, base, updated)}</main></div>
${indexed.length ? `<nav class="seo-wrap seo-nav" aria-label="热门周边目的地"><h2>按目的地找周边游</h2><ul>${cityLinks(indexed, base)}</ul></nav>` : ''}`));
for (const page of pages) {
  const dir = join(dist, route(page.slug));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'index.html'), renderCity(page, indexed, base, updated));
}
if (base === new URL(SITE).pathname) {
  const urls = [SITE, ...indexed.map(page => new URL(route(page.slug), SITE).href)];
  writeFileSync(join(dist, 'sitemap.xml'), `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.map(url => `  <url><loc>${esc(url)}</loc></url>`).join('\n')}\n</urlset>\n`);
}
console.log(`SEO generated: ${pages.map(page => `${page.slug}=${page.tours.length}${page.indexable ? '' : ' (noindex)'}`).join(', ')}`);
