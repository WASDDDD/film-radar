// 刮削公开片库：把各采集站的完整片单按页拉下来，逐条核验可播后并入本机片库。
// 只入库真正通过清单核验的条目；未核验的绝不展示。进度持久化到 scraped-catalog.json。
import { readFileSync, writeFileSync, appendFileSync, existsSync, renameSync } from 'node:fs';
import { __debug, PROVIDERS } from './vod-sources.mjs';

const { toItem, resolveEpisode, withMedia, norm, JUNK } = __debug;
const FILE = new URL('./scraped-catalog.json', import.meta.url);
const UA = 'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Mobile Safari/537.36';
const MAX_ITEMS = Number(process.env.SCRAPE_MAX || 0);   // 0 = 不设上限，按上游片单一直刮
const PER_PAGE = 50;                                        // 每页拉取条数
const CONCURRENCY = 4;                                      // 每来源核验并发
const ADULT = /伦理|成人|情色|色情|三级|午夜|艳情|迷奸|诱惑|禁片|福利/i;
const SHORT = /短剧|漫剧|微短剧/i;                                   // 短剧/漫剧不入正式片库
const HD_PROVIDERS = new Set(['4kvm', 'bfzy', 'lzzy', 'dytt', 'iqiyi', 'modu', 'wujin']);           // 高码率来源：其同名高清片可升级覆盖已有的低清片
const HDTV = 1060;                                                   // 短边≥1060 视为 1080P+
const pxOf = x => (x.width || 0) * (x.height || 0);
// 「高清」不只看分辨率：源站里 1080P@800kbps 压得跟 720P 差不多甚至更糊。
// 码率未知（早期入库没有这一项）不因此踢出高清，已知且低于 1200kbps 的不算高清。
const isHdItem = x => Math.min(x.width || 0, x.height || 0) >= HDTV && (!Number(x.bitrate || 0) || Number(x.bitrate) >= 1200);
const CATEGORY = [[/动画|动漫|番剧/i, '动漫'], [/真人秀|脱口秀|综艺|选秀/i, '综艺'], [/纪录片/i, '纪录'], [/体育|篮球|足球|运动/i, '体育']];
const AREA = [[/大陆|内地|中国$/, '中国'], [/香港|港/, '香港'], [/台湾|台$/, '台湾'], [/日本|日韩/, '日本'], [/韩国/, '韩国'], [/美国|欧美|英国|法国|德国|意大利|西班牙|加拿大|澳大利亚/, '欧美'], [/泰国|印度|新加坡|马来/, '亚洲其他']];
const SUFFIX = /(?:动画|动漫|国语|粤语|普通话|中字|双字|高清|超清|完整版|未删减|特别版|版|\d{2,4})$/u;

function base(t) { let s = norm(t); for (let i = 0; i < 4; i++) { const n = s.replace(SUFFIX, ''); if (n === s || !n) break; s = n; } return s; }

// 存储分两处：条目按行追加到 scraped-items.jsonl（每条一行，只增不改，片库变大也不变慢）；
// 游标与已见标题放 scraped-catalog.json 小文件，定时落盘。
const LINES = new URL('./scraped-items.jsonl', import.meta.url);
const META = FILE;

function load() {
  let meta = { cursor: {}, seen: [], updatedAt: '' };
  try { if (existsSync(META)) meta = { ...meta, ...JSON.parse(readFileSync(META, 'utf8')) }; } catch {}
  const items = [];
  if (existsSync(LINES)) {
    for (const line of readFileSync(LINES, 'utf8').split('\n')) {
      if (!line) continue;
      try { items.push(JSON.parse(line)); } catch {}
    }
  } else if (existsSync(META)) {
    try { const old = JSON.parse(readFileSync(META, 'utf8')); if (Array.isArray(old.items)) items.push(...old.items); } catch {}
  }
  // 同名片按分辨率取最高一条（升级后可覆盖旧低清记录）
  const best = new Map();
  for (const it of items) {
    const k = `${base(it.title)}|${it.year}`;
    const cur = best.get(k);
    if (!cur || pxOf(it) > pxOf(cur)) best.set(k, it);
  }
  return { items: [...best.values()], cursor: meta.cursor || {}, seen: meta.seen || [], updatedAt: meta.updatedAt || '' };
}
const state = load();
const seen = new Set(state.seen);
const index = new Map();   // key → state.items 下标，便于同名片按分辨率原地升级
state.items.forEach((it, i) => index.set(`${base(it.title)}|${it.year}`, i));
const upgradeTried = new Set();   // 本轮已尝试升级的 key，避免同名低清每圈重复核验高清源
let saving = 0, appended = 0, upgraded = 0;

// 浏览顺序：高清优先（1080P+ 排前面，低清退到后面），同级按像素、年份排。
// 107k 条排序一次约 40ms，缓存到 items 变更后再重算，避免每次翻页都排。
const TIER = x => {
  const s = Math.min(x.width || 0, x.height || 0), l = Math.max(x.width || 0, x.height || 0);
  return l >= 3400 ? 5 : l >= 2400 ? 4 : s >= 1060 ? 3 : s >= 700 ? 2 : s >= 480 ? 1 : 0;
};
// 同分辨率内按码率排：源站里大量「1080P」只有 800kbps，跟 2Mbps 的 1080P 放一起观感差一截。
// 码率未知（早期入库没这一项）当作中性值，不因此沉底。
const kb = x => Number(x.bitrate || 0);
const bwRank = x => { const k = kb(x); return k >= 100 ? Math.min(k, 4000) : 1200; };
let order = null, hdList = null;
function invalidateOrder() { order = null; hdList = null; }
// 高清条目单独缓存一份，browse 的分类计数与总数都按它算，避免每次请求重扫 10 万条。
function hdCache() {
  if (!hdList) hdList = ordered().filter(x => Math.min(x.width || 0, x.height || 0) >= 1060);
  return hdList;
}
function ordered() {
  if (order) return order;
  order = state.items.slice().sort((a, b) =>
    TIER(b) - TIER(a) ||
    pxOf(b) - pxOf(a) ||
    bwRank(b) - bwRank(a) ||
    String(b.year || '').localeCompare(String(a.year || '')) ||
    String(a.title || '').localeCompare(String(b.title || '')));
  return order;
}

// 追加一条：立即写盘，不重写历史。
function appendItem(item) {
  invalidateOrder();
  state.items.push(item);
  try { appendFileSync(LINES, JSON.stringify(item) + '\n'); appended++; } catch {}
}
// 元数据落盘（游标、已见集合）：2 秒防抖，文件很小。
function save() {
  clearTimeout(saving);
  saving = setTimeout(() => {
    state.seen = [...seen];
    state.updatedAt = new Date().toISOString();
    const body = JSON.stringify({ cursor: state.cursor, seen: state.seen, updatedAt: state.updatedAt });
    const tmp = `${META}.tmp`;
    try { writeFileSync(tmp, body); renameSync(tmp, META.pathname); } catch { try { writeFileSync(META, body); } catch {} }
  }, 2000);
}

async function listPage(provider, pg) {
  // 4KVM 首页是「最近更新」混合剧集/综艺，只有 type_id=9 是纯电影片单，按它翻页。
  const url = provider.adapter === '4kvm'
    ? `${provider.api}/api/vod?type_id=9&pg=${pg}`
    : `${provider.api}?ac=detail&pg=${pg}&pagesize=${PER_PAGE}`;
  const res = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(12000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = await res.json();
  return data.list || data.data?.list || [];
}

// 后台刮削状态
let running = false, stopFlag = false, added = 0, tried = 0, lastError = '';
let startedAt = 0, rateMark = {at: 0, items: 0, rate: 0};
const byProvider = () => { const out = {}; for (const x of state.items) out[x.vodProvider] = (out[x.vodProvider] || 0) + 1; return out; };
const byKind = () => { const out = {}; for (const x of state.items) out[x.kind] = (out[x.kind] || 0) + 1; return out; };
export function scrapeStatus() {
  const now = Date.now();
  if (rateMark.at && now - rateMark.at > 5000) {
    rateMark = { at: now, items: state.items.length, rate: Math.round(((state.items.length - rateMark.items) / (now - rateMark.at)) * 60000) };
  } else if (!rateMark.at) rateMark = { at: now, items: state.items.length, rate: 0 };
  return {
    running: running && !stopFlag, items: state.items.length, cap: MAX_ITEMS,
    added, tried, upgraded, lastError, rate: rateMark.rate,
    startedAt, elapsed: running && startedAt ? Math.round((now - startedAt) / 1000) : 0,
    providers: byProvider(), kinds: byKind(),
    cursor: state.cursor, updatedAt: state.updatedAt,
  };
}
export function stopScraping() { stopFlag = true; return scrapeStatus(); }

// 核验并入库一条：与站内检索同样的门槛（ENDLIST、无 DRM、片长达标）。
async function ingest(provider, raw) {
  const item = toItem(provider, raw);
  if (!item) return null;
  if (ADULT.test(`${item.title} ${item.genres?.join(' ') || ''} ${item.summary || ''}`)) return null;
  if (JUNK.test(item.title)) return null;
  if ((item.genres || []).some(g => SHORT.test(g))) return null;      // 上游标了短剧/漫剧的直接跳过
  const key = `${base(item.title)}|${item.year}`;
  const exIdx = index.has(key) ? index.get(key) : -1;
  const ex = exIdx >= 0 ? state.items[exIdx] : null;
  if (ex && isHdItem(ex)) return null;                                 // 已有高清，跳过重复核验
  if (ex && !HD_PROVIDERS.has(provider.id)) return null;               // 已有低清，但本来源非高清源，不重复核验
  if (!ex) seen.add(key);                                              // 新片先占位，避免每轮重复核验不可播条目
  else upgradeTried.add(key);                                          // 升级尝试标记，避免同名低清每圈重复核验
  tried++;
  try {
    const resolved = await resolveEpisode(item.episodes[0], provider.id);
    if (!resolved) return null;
    const min = item.kind === 'tv' ? 600 : 1200;
    if (!(resolved.duration >= min)) return null;          // 正片门槛，短剧/试看不入库
    const full = withMedia(item, resolved);
    // 4KVM / 暴风是新增的高清补充源：只收 1080P+，避免把它们的低清条目灌进片库拉低画质。
    if (['4kvm', 'bfzy', 'lzzy', 'dytt'].includes(provider.id) && !isHdItem(full)) return null;
    // 分集入口只留标题与按需解析的 key，控制库文件体积
    full.media = full.media.map(m => ({
      key: m.key, label: m.label, type: m.type, credit: m.credit, vodEpisode: m.vodEpisode,
      ...(m.url ? { url: m.url, expectedDuration: m.expectedDuration, width: m.width, height: m.height, verified: m.verified } : {}),
    }));
    full.episodes = undefined;
    full.region = AREA.find(([re]) => re.test(full.area || ''))?.[1] || '';
    full.category = CATEGORY.find(([re]) => (full.genres || []).some(g => re.test(g)))?.[1] || (full.kind === 'tv' ? '剧集' : '电影');
    full.actors = undefined;                                  // 演员表体积大且展示用不到，不落盘
    if (full.summary) full.summary = String(full.summary).replace(/<[^>]+>/g, ' ').replace(/&nbsp;/gi, ' ').replace(/\s+/g, ' ').trim().slice(0, 180);
    if (ex) {
      // 同名片高清覆盖低清：原地替换 + 追加落盘（load 时按分辨率去重会保留高清）
      if (pxOf(full) > pxOf(ex)) {
        state.items[exIdx] = full;
        invalidateOrder();
        try { appendFileSync(LINES, JSON.stringify(full) + '\n'); appended++; } catch {}
        upgraded++;
      }
      return null;
    }
    return full;
  } catch (e) { lastError = `${provider.id}: ${e.message}`; return null; }
}

// 一次刮削会话：按来源轮流翻页，核验入库，直到达到上限或外部叫停。
export async function startScraping({ maxItems = MAX_ITEMS } = {}) {
  if (running) { stopFlag = false; return scrapeStatus(); }   // 还在收尾时点继续 = 撤销暂停，别丢掉这一轮
  running = true; stopFlag = false; added = 0; tried = 0; startedAt = Date.now(); rateMark = {at: Date.now(), items: state.items.length, rate: 0};
  // 高清优先，且按「高清产出率」分配翻页份额：dytt/lzzy/bfzy/iqiyi 实测 100% 1080P，
  // 每家一轮多推两页；wujin 全库 720P（0% 高清）不再占份额，ffzy 保留一页做补充。
  // 数组里重复出现的 id 就是「一轮多翻几页」——cursors 仍按 provider 各自推进。
  const order = ['dytt', 'dytt', 'lzzy', 'lzzy', 'bfzy', 'bfzy', 'iqiyi', 'iqiyi', '4kvm', 'modu', 'ffzy'];
  const queue = order.map(id => PROVIDERS.find(p => p.id === id)).filter(Boolean);
  try {
    const capped = () => maxItems > 0 && state.items.length >= maxItems;
    // 一家一家按顺序翻页太慢（单家核验并发就那么多）。改成两两并行：
    // 同一时刻推两家上游的下一页，各自内部仍受 CONCURRENCY 限制，不会把某一家打爆。
    const onePage = async provider => {
      if (stopFlag || capped()) return;
      const pg = (state.cursor[provider.id] || 1);
      let rows = [];
      try { rows = await listPage(provider, pg); }
      catch (e) { lastError = `${provider.id} p${pg}: ${e.message}`; state.cursor[provider.id] = pg + 1; return; }
      state.cursor[provider.id] = pg + 1;
      if (!rows.length) { state.cursor[provider.id] = 1; return; }   // 走完一轮从头再来（上游片单会更新）
      const fresh = rows.filter(raw => {
        const item = toItem(provider, raw); if (!item) return false;
        const key = `${base(item.title)}|${item.year}`;
        if (!seen.has(key)) return true;                       // 新片
        const idx = index.has(key) ? index.get(key) : -1;      // 已有：仅「低清 + 本来源为高清源 + 本轮未试过」才交给 ingest 升级
        const ex = idx >= 0 ? state.items[idx] : null;
        return !!ex && !isHdItem(ex) && HD_PROVIDERS.has(provider.id) && !upgradeTried.has(key);
      });
      // 逐条核验（并发受控），通过即入库
      const jobs = fresh.slice(0, 20).map(raw => () => ingest(provider, raw));
      let i = 0;
      await Promise.all(Array.from({ length: Math.min(CONCURRENCY, jobs.length) }, async () => {
        while (i < jobs.length) {
          const at = i++;
          const got = await jobs[at]();
          if (got) { appendItem(got); added++; save(); }
        }
      }));
      save();
      await new Promise(r => setTimeout(r, 400));        // 翻页之间歇一拍，别把上游打急了
    };
    outer: while (!stopFlag && !capped()) {
      for (let k = 0; k < queue.length; k += 2) {
        if (stopFlag || capped()) break outer;
        await Promise.all(queue.slice(k, k + 2).map(onePage));
      }
    }
  } finally { running = false; save(); }
  return scrapeStatus();
}

// 浏览已入库片库：支持关键词与类型过滤、分页。
// quality: 'hd'（默认，只出 1080P+）| 'all'（连低清一起出）；'1080' 作为旧值等同 'hd'。
export function browse({ q = '', kind = 'all', category = 'all', region = 'all', quality = 'hd', page = 1, limit = 24 } = {}) {
  const term = norm(q);
  const isHd = x => Math.min(x.width || 0, x.height || 0) >= 1060;
  const onlyHd = quality !== 'all';
  const rows = ordered().filter(x =>
    (kind === 'all' || x.kind === kind) &&
    (category === 'all' || x.category === category) &&
    (region === 'all' || x.region === region) &&
    (!onlyHd || isHd(x)) &&
    (!term || norm(x.title).includes(term) || norm(x.original || '').includes(term)));
  const pages = Math.max(1, Math.ceil(rows.length / limit));
  const p = Math.min(Math.max(1, page), pages);
  // 分类计数，供前端展示分类标签
  const facets = { category: {}, region: {}, kind: {} };
  const hdRows = hdCache();                       // 全库高清条目，计数与筛选共用
  const facetBase = onlyHd ? hdRows : state.items;
  for (const x of facetBase) {
    if (x.category) facets.category[x.category] = (facets.category[x.category] || 0) + 1;
    if (x.region) facets.region[x.region] = (facets.region[x.region] || 0) + 1;
    facets.kind[x.kind] = (facets.kind[x.kind] || 0) + 1;
  }
  return {
    total: rows.length, page: p, pages, facets,
    quality: onlyHd ? 'hd' : 'all',
    hdTotal: hdRows.length, allTotal: state.items.length,
    blockedLow: onlyHd ? state.items.length - hdRows.length : 0,
    items: rows.slice((p - 1) * limit, (p - 1) * limit + limit),
    updatedAt: state.updatedAt,
  };
}
