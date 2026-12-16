/**
 * 子代理模型目录：发现 / 缓存 / 档位判定 / 选型
 *
 * 设计要点：
 * - 价格与能力只有 12AI 提供（/api/pricing），它是唯一价格目录；
 * - GRS 只有 /v1/models（仅 id），同名模型从 12AI 目录继承能力与参考价，自身标 cheaper；
 * - 自动选型只在 gpt / gemini 两系内进行，Claude 需显式 -m；
 * - 档位（tier）是**同一代内的名次**，跨代不可比：词根表只描述同代内的相对次序，
 *   名次由 assignTiers() 在每次载入目录时现算，缓存里的旧档位不作真源；
 * - 各代最低端不参与自动选型，任何画像的档位下限都是中端 T2。
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'fs';
import { join, dirname } from 'path';
import https from 'node:https';
import { resolveProviderKey } from './provider_keys.mjs';
import { getConfig, resolveAgentsHome } from './config.mjs';

export const CACHE_SCHEMA = 3; // 结构变更时递增，旧缓存自动失效（3：条目带 enableGroups、缓存带 accountGroups）
// 取值全部走统一内核：环境变量 > 本机配置 > 注册表默认值（键名见 config/registry.json）。
const CACHE_TTL_HOURS = Number(getConfig('runtime.model-ttl-hours', {fallback: 168}));
const UNAVAILABLE_TTL_HOURS = Number(getConfig('runtime.model-unavailable-ttl-hours', {fallback: 24}));
const HTTP_TIMEOUT_MS = Number(getConfig('runtime.model-timeout-ms', {fallback: 15000}));

const PRICING_URL = getConfig('endpoints.ai12.base-url', {fallback: 'https://cdn.12ai.org'}) + '/api/pricing';
const GRS_MODELS_URL = getConfig('endpoints.grs.base-url', {fallback: 'https://grsai.dakka.com.cn'}) + '/v1/models';

/** 参与自动选型的家族；Claude 不在此列（需显式 -m） */
export const AUTO_FAMILIES = ['gpt', 'gemini'];

/**
 * 本机共享目录（~/.agents 本体）。
 * AGENT_HOME 按全仓口径**就是** .agents 目录本身，不能再拼一层——拼成 `<AGENT_HOME>/.agents`
 * 会让缓存写到别处、读缓存永远落空（与 check.mjs / detect_host.mjs 的口径对齐）。
 */
export function agentsRoot() {
  return resolveAgentsHome();
}

export function cachePath() {
  return getConfig('runtime.model-cache', {fallback: join(agentsRoot(), 'config', 'subagent-models.json')});
}

// ---------------- 命名解析 ----------------

export function familyOf(id) {
  const s = String(id || '').toLowerCase();
  if (s.startsWith('gpt-')) return 'gpt';
  if (s.startsWith('gemini-')) return 'gemini';
  if (s.startsWith('claude-')) return 'claude';
  return null;
}

/**
 * 档位（tier）语义：**同一代内的名次**，跨代不可比。
 * 与项目侧 `项目文档/modules/LibreChat运维.md`「模型上下架与档位命名规则（2026-11-26 定稿）」同一条：
 * 同一代里最靠上的是旗舰、中间的是中端、各代最便宜的那一款是最低端；只使用中端及以上，各代最低端不参与自动选型。
 * 所以词根表只描述**同代内的相对次序**，不再充当跨代绝对档位；名次由 assignTiers() 现算。
 */
export const ROOT_ORDER = {
  gpt: ['astra', 'sol', 'terra', 'luna'],
  gemini: ['carbon', 'neon', 'argon', 'hydrogen'],
  claude: ['fable', 'opus', 'sonnet', 'haiku'],
};

/** 各家族命名的「最低端」词根：只有它承担 T3；该代缺席则这一代没有最低端（如 gpt 6.1 / 6.2 无 luna） */
export const LOWEST_ROOTS = { gpt: 'luna', gemini: 'hydrogen', claude: 'haiku' };

/** 有独立「次旗舰」名次的家族；GPT 词根只有 旗舰 / 中端 / 最低端 三档（项目侧定稿口径） */
const SECOND_SLOT_FAMILIES = new Set(['gemini', 'claude']);

/** 词根识别表：只用于辨认「同一个词根」，次序即同代内的相对次序（具体词在前，flash-lite 早于 flash） */
const FAMILY_ROOTS = {
  gpt: ['astra', 'sol', 'terra', 'luna', 'mini'],
  gemini: ['carbon', 'neon', 'argon', 'hydrogen', 'flash-lite', 'flash', 'pro'],
  claude: ['fable', 'opus', 'sonnet', 'haiku'],
};

export const TIER_INDEX = { T0: 0, T1: 1, T2: 2, T3: 3 };

/** 档位中文名，与项目侧命名一致（T3 在自动选型里不可用） */
export const TIER_NAMES = { T0: '旗舰', T1: '次旗舰', T2: '中端', T3: '最低端' };

/**
 * 自动选型的档位下限：中端。
 * 各代最低端（T3 = 该代最便宜的一款）一律不进候选——用户口径「不要最低端的模型，只要中端及旗舰等型号」；
 * batch 这类省钱画像也不能破这条地板，省钱只在中端及以上的候选里省。
 */
export const MIN_SELECTABLE_TIER = 'T2';

/** 取词根：表内词根即同代内的相对次序；表外词根退化成整段后缀，只作两两比较，不赋档位含义 */
export function rootOf(id) {
  const family = familyOf(id);
  if (!family) return null;
  const s = String(id).toLowerCase();
  for (const word of FAMILY_ROOTS[family]) {
    if (s.includes(word)) return word;
  }
  return s;
}

/** 已知单价（12AI 直报或 GRS 继承的参考价）；两边都没有返回 null，绝不编造 */
function priceRankOf(entry) {
  if (entry.inPrice != null) return entry.inPrice;
  if (entry.priceRef && entry.priceRef.inPrice != null) return entry.priceRef.inPrice;
  return null;
}

/**
 * 按「同一代内的名次」重算档位；每次载入目录都跑，缓存里的 tier 不作真源。
 * 规则：
 * 1. 同一家族 + 同一代为**一架梯子**；梯子内表内词根按 ROOT_ORDER 次序，表外词根按单价降序（贵的在前）；
 * 2. T3（最低端）只由该家族命名的最低端词根承担，且只占一款；该代没有它时这一代就没有最低端
 *    （gpt 6.1 / 6.2 无 luna：sol 是旗舰、terra 是中端，都不是最低端）；
 * 3. 名次 0 → 旗舰 T0；有次旗舰名次的家族在梯子够长（≥3 档）时第 2 名 → 次旗舰 T1；其余 → 中端 T2；
 * 4. 同代只有一款时没有梯子可比，落中端 T2：不冒充旗舰、也不算最低端，保持可用
 *    （项目侧口径：单型号代按用户点名保留）。
 */
export function assignTiers(models) {
  const groups = new Map();
  for (const m of models) {
    if (m.kind !== 'chat') {
      // 非对话模型不参与档位：清掉缓存里可能残留的旧口径档位，避免旧值被当成真源
      m.tier = null;
      m.tierSource = null;
      continue;
    }
    const key = `${m.family}|${m.generation}`;
    if (!groups.has(key)) groups.set(key, new Map());
    const byRoot = groups.get(key);
    const root = rootOf(m.id);
    if (!byRoot.has(root)) byRoot.set(root, []);
    byRoot.get(root).push(m);
  }

  for (const [key, byRoot] of groups) {
    const family = key.split('|')[0];
    const ladder = ROOT_ORDER[family] || [];
    const roots = [...byRoot.keys()];
    const lowestPrice = (root) => {
      let best = null;
      for (const m of byRoot.get(root)) {
        const p = priceRankOf(m);
        if (p != null && (best == null || p < best)) best = p;
      }
      return best;
    };
    const known = roots.filter((r) => ladder.includes(r)).sort((a, b) => ladder.indexOf(a) - ladder.indexOf(b));
    const unknown = roots.filter((r) => !ladder.includes(r)).sort((a, b) => {
      const pa = lowestPrice(a);
      const pb = lowestPrice(b);
      if (pa == null && pb == null) return a.localeCompare(b);
      if (pa == null) return 1; // 无价者不占上位
      if (pb == null) return -1;
      if (pa !== pb) return pb - pa; // 贵的在前
      return a.localeCompare(b);
    });
    const ordered = [...known, ...unknown];
    const tierByRoot = new Map();
    let source = 'rank';

    if (ordered.length <= 1) {
      // 同代只有一款：没有梯子可比，不编旗舰也不编最低端
      for (const root of ordered) tierByRoot.set(root, 'T2');
      source = 'only';
    } else {
      const lowest = LOWEST_ROOTS[family];
      let lowestRoot = null;
      if (lowest && ordered.includes(lowest)) lowestRoot = lowest;
      else if (!known.length) {
        // 旧代没有命名梯子：已知单价里最便宜者为最低端；全都无价时退回排序末位（无价者不冒充便宜）
        lowestRoot = ordered.filter((r) => lowestPrice(r) != null)
          .sort((a, b) => lowestPrice(a) - lowestPrice(b))[0] || ordered[ordered.length - 1];
      }
      if (lowestRoot) tierByRoot.set(lowestRoot, 'T3');
      const rest = ordered.filter((r) => r !== lowestRoot);
      const hasSecond = SECOND_SLOT_FAMILIES.has(family) && rest.length >= 3;
      rest.forEach((root, i) => {
        tierByRoot.set(root, i === 0 ? 'T0' : (i === 1 && hasSecond ? 'T1' : 'T2'));
      });
    }

    for (const [root, list] of byRoot) {
      for (const m of list) {
        m.tier = tierByRoot.get(root);
        m.tierSource = source;
      }
    }
  }
  return models;
}

/** 模型用途分类：自动选型只允许 chat */
const KIND_RULES = [
  [/embedding/i, 'embedding'],
  [/tts|lyria|speech|whisper|\baudio\b/i, 'audio'],
  [/(^|-)image|banana|flux|dall/i, 'image'],
  [/video|sora|veo/i, 'video'],
];

export function kindOf(id, outputModalities = '') {
  const s = String(id);
  for (const [re, kind] of KIND_RULES) {
    if (re.test(s)) return kind;
  }
  if (outputModalities && !/text/i.test(outputModalities)) return 'other';
  return 'chat';
}

export function generationOf(id) {
  const family = familyOf(id);
  const s = String(id).toLowerCase();
  let m;
  if (family === 'claude') {
    m = s.match(/^claude-[a-z]+-(\d+)(?:-(\d+))?/);
    if (!m) return 0;
    return Number(m[1]) + (m[2] ? Number('0.' + m[2]) : 0);
  }
  // 图像模型形如 gpt-image-2.6-*：世代号前多一个 image 段，旧正则匹配不到会全判 0
  m = s.match(/^(?:gpt(?:-image)?|gemini)-(\d+(?:\.\d+)?)/);
  return m ? Number(m[1]) : 0;
}

/** 是否是 gemini 的廉价 flash 带（识图专用，排除 pro/argon/carbon 高价线与 lite 纯提取） */
export function isGeminiFlashBand(id) {
  const s = String(id).toLowerCase();
  if (familyOf(s) !== 'gemini') return false;
  return s.includes('flash') && !s.includes('flash-lite');
}

// ---------------- 网络 ----------------

function httpGetJson(url, key, timeoutMs = HTTP_TIMEOUT_MS) {
  return new Promise((resolve) => {
    let u;
    try {
      u = new URL(url);
    } catch (e) {
      resolve({ ok: false, error: 'URL 无效: ' + e.message });
      return;
    }
    const headers = { Accept: 'application/json' };
  if (key) headers.Authorization = 'Bearer' + ' ' + key;
    const req = https.request({ hostname: u.hostname, path: u.pathname + u.search, method: 'GET', headers, timeout: timeoutMs }, (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => {
        if (res.statusCode !== 200) {
          resolve({ ok: false, status: res.statusCode, error: `HTTP ${res.statusCode}` });
          return;
        }
        try {
          resolve({ ok: true, status: 200, json: JSON.parse(body) });
        } catch (e) {
          resolve({ ok: false, error: '响应不是 JSON: ' + e.message });
        }
      });
    });
    req.on('timeout', () => { req.destroy(); resolve({ ok: false, error: 'timeout' }); });
    req.on('error', (e) => resolve({ ok: false, error: e.code || e.message }));
    req.end();
  });
}

/** 12AI /api/pricing：价格 + 输入模态 + 发布日 + 计费类型 + 折扣 + 分组可见性 */
export async function fetchTwelveaiPricing() {
  const key = resolveProviderKey('twelveai');
  if (!key) return { ok: false, error: '缺少 12AI 密钥' };
  const r = await httpGetJson(PRICING_URL, key);
  if (!r.ok) return r;
  const data = (r.json.data || []).map((m) => ({
    id: m.model_name,
    inputModalities: m.input_modalities || '',
    outputModalities: m.output_modalities || '',
    releasedAt: m.release_date || null,
    quotaType: Number(m.quota_type || 0),
    modelRatio: Number(m.model_ratio || 0),
    completionRatio: Number(m.completion_ratio || 0),
    modelPrice: Number(m.model_price || 0),
    protocols: m.supported_endpoint_types || [],
    // 目录列出不等于本账号能用：enable_groups 是本模型开通的分组，auto_groups 是当前密钥所属分组。
    // 两者不相交时调用会得到 `No available channel for model X under group Y`——这不是密钥坏了。
    enableGroups: Array.isArray(m.enable_groups) ? m.enable_groups.map(String) : [],
  }));
  return {
    ok: true,
    models: data,
    discounts: r.json.model_discounts || {},
    pricingVersion: r.json.pricing_version || null,
    accountGroups: Array.isArray(r.json.auto_groups) ? r.json.auto_groups.map(String) : [],
  };
}

/** GRS /v1/models：只有 id */
export async function fetchGrsModels() {
  const key = resolveProviderKey('grs');
  if (!key) return { ok: false, error: '缺少 GRS 密钥' };
  const r = await httpGetJson(GRS_MODELS_URL, key);
  if (!r.ok) return r;
  const arr = r.json.data || r.json.models || [];
  const ids = arr.map((m) => (typeof m === 'string' ? m : m.id || m.name)).filter(Boolean);
  return { ok: true, models: ids };
}

// ---------------- 目录构建 ----------------

function discountOf(discounts, id) {
  const star = discounts && discounts['*'];
  if (star && star[id] && typeof star[id].discount === 'number') return star[id].discount;
  return 1;
}

function round(n, digits = 4) {
  return Number(Number(n || 0).toFixed(digits));
}

export function buildCatalog(pricing, grsIds, options = {}) {
  const discounts = options.discounts || {};
  const entries = [];
  const index = new Map();

  for (const p of pricing) {
    const family = familyOf(p.id);
    if (!family) continue;
    const discount = discountOf(discounts, p.id);
    const entry = {
      id: p.id,
      provider: 'twelveai',
      family,
      generation: generationOf(p.id),
      quotaType: p.quotaType,
      kind: kindOf(p.id, p.outputModalities),
      inPrice: p.quotaType === 0 ? round(p.modelRatio * discount) : null,
      outPrice: p.quotaType === 0 ? round(p.modelRatio * discount * (p.completionRatio || 0)) : null,
      pricePerCall: p.quotaType === 1 ? p.modelPrice : null,
      discount,
      rawRatio: p.modelRatio,
      vision: /image/i.test(p.inputModalities),
      releasedAt: p.releasedAt,
      protocols: p.protocols,
      enableGroups: p.enableGroups || [],
    };
    entries.push(entry);
    index.set(`${entry.id}|${entry.provider}`, entry);
  }

  const twelveaiById = new Map(entries.map((e) => [e.id, e]));
  for (const raw of grsIds) {
    const id = String(raw);
    const family = familyOf(id);
    if (!family) continue;
    const base = twelveaiById.get(id);
    const entry = {
      id,
      provider: 'grs',
      family,
      generation: generationOf(id),
      quotaType: base ? base.quotaType : 0,
      kind: base ? base.kind : kindOf(id),
      inPrice: null,
      outPrice: null,
      pricePerCall: null,
      priceRef: base && base.inPrice != null ? { provider: 'twelveai', inPrice: base.inPrice, outPrice: base.outPrice } : null,
      cheaper: true,
      discount: 1,
      rawRatio: null,
      vision: base ? base.vision : true,
      releasedAt: base ? base.releasedAt : null,
      protocols: base ? base.protocols : [],
      // GRS 是另一套通道，目录里没有分组信息；可用性由它自己的 /v1/models 列表决定，不套 12AI 的分组口径
      enableGroups: null,
    };
    entries.push(entry);
    index.set(`${entry.id}|${entry.provider}`, entry);
  }

  // 档位按「同一代内的名次」现算，不在条目构造时按词根写死（GRS 同名条目与 12AI 同根同代，自动落同一档）
  return assignTiers(entries);
}

// ---------------- 缓存 ----------------

function readCache() {
  const p = cachePath();
  if (!existsSync(p)) return null;
  try {
    return JSON.parse(readFileSync(p, 'utf-8'));
  } catch {
    return null;
  }
}

function writeCache(cache) {
  const p = cachePath();
  try {
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, JSON.stringify(cache, null, 2) + '\n', 'utf-8');
    return true;
  } catch {
    return false;
  }
}

function fresh(cache) {
  if (!cache || !cache.fetchedAt) return false;
  if (cache.version !== CACHE_SCHEMA) return false;
  const ageHours = (Date.now() - new Date(cache.fetchedAt).getTime()) / 3600000;
  return ageHours < (cache.ttlHours || CACHE_TTL_HOURS);
}

/** 标记某模型的不可用状态（TTL 内选型跳过） */
export function markUnavailable(id, provider, reason) {
  const cache = readCache() || { version: CACHE_SCHEMA, models: [], unavailable: {} };
  cache.unavailable = cache.unavailable || {};
  cache.unavailable[`${id}|${provider}`] = { at: new Date().toISOString(), reason: String(reason || '').slice(0, 200) };
  writeCache(cache);
}

function unavailableSet(cache) {
  const out = new Set();
  if (!cache || !cache.unavailable) return out;
  for (const [k, v] of Object.entries(cache.unavailable)) {
    const at = new Date(v.at).getTime();
    if (Number.isFinite(at) && (Date.now() - at) / 3600000 < UNAVAILABLE_TTL_HOURS) out.add(k);
  }
  return out;
}

/**
 * 载入目录。
 * @returns {Promise<{models:Array, source:'cache'|'network'|'stale-cache'|'fallback', fetchedAt, notes:string[]}>}
 */
export async function loadCatalog({ refresh = false } = {}) {
  const notes = [];
  const cache = readCache();
  const unavailable = unavailableSet(cache);

  // 缓存里的 tier 只当文本：载入即按当前规则重算，避免旧口径的档位残留
  if (!refresh && fresh(cache) && Array.isArray(cache.models) && cache.models.length) {
    return {
      models: assignTiers(cache.models),
      source: 'cache',
      fetchedAt: cache.fetchedAt,
      notes,
      unavailable,
      accountGroups: Array.isArray(cache.accountGroups) ? cache.accountGroups : [],
    };
  }

  const [twelveai, grs] = await Promise.all([fetchTwelveaiPricing(), fetchGrsModels()]);
  if (twelveai.ok || grs.ok) {
    const models = buildCatalog(twelveai.ok ? twelveai.models : [], grs.ok ? grs.models : [], {
      discounts: twelveai.ok ? twelveai.discounts : {},
    });
    const fetchedAt = new Date().toISOString();
    // 账号分组随目录一起缓存：选型时要拿它和条目的 enableGroups 对账（见 selectModel）
    const accountGroups = twelveai.ok
      ? (twelveai.accountGroups || [])
      : (Array.isArray(cache && cache.accountGroups) ? cache.accountGroups : []);
    writeCache({
      version: CACHE_SCHEMA,
      fetchedAt,
      ttlHours: CACHE_TTL_HOURS,
      pricingVersion: twelveai.ok ? twelveai.pricingVersion : null,
      accountGroups,
      sources: {
        twelveai: { ok: twelveai.ok, count: twelveai.ok ? twelveai.models.length : 0, error: twelveai.error || null },
        grs: { ok: grs.ok, count: grs.ok ? grs.models.length : 0, error: grs.error || null },
      },
      models,
      unavailable: cache && cache.unavailable ? cache.unavailable : {},
    });
    if (!twelveai.ok) notes.push(`12AI 价格拉取失败（${twelveai.error}），价格信息缺失`);
    if (!grs.ok) notes.push(`GRS 模型拉取失败（${grs.error}），GRS 通道不可用`);
    return { models, source: 'network', fetchedAt, notes, unavailable: unavailableSet(readCache()), accountGroups };
  }

  if (cache && cache.version === CACHE_SCHEMA && Array.isArray(cache.models) && cache.models.length) {
    notes.push(`两个平台都拉取失败（12AI: ${twelveai.error}; GRS: ${grs.error}），沿用旧缓存 ${cache.fetchedAt}`);
    return {
      models: assignTiers(cache.models),
      source: 'stale-cache',
      fetchedAt: cache.fetchedAt,
      notes,
      unavailable,
      accountGroups: Array.isArray(cache.accountGroups) ? cache.accountGroups : [],
    };
  }

  // 没有兜底型号表：两个上游都不可达时宁可不选型，也不拿几个月前写死的型号去花钱。
  // 这些型号（gpt-6.1-* / gemini-3.8-flash）迟早下架或被换名，那时调用会以 404 失败，
  // 而失败点离家目录很远、更难查；直接报错反而能把人引向 --refresh-models。
  const detail = `两边的失败原因：12AI ${twelveai.error}；GRS ${grs.error}`;
  const err = new Error(`CATALOG_UNAVAILABLE：${detail}`);
  err.code = 'CATALOG_UNAVAILABLE';
  err.notes = [
    '出路一：--refresh-models 强制重拉（多数情况是上游临时抽风）',
    `出路二：查配置键 runtime.model-ttl-hours 是否被设成异常值（当前 ${CACHE_TTL_HOURS}）`,
    '出路三：查本机网络与密钥（secrets.ai12.api-key / secrets.grs.api-key 或其环境变量）',
    `手动点名型号可绕开目录：-m <model>@<provider>`,
  ];
  throw err;
}

// ---------------- 选型 ----------------

/**
 * 平台默认优先级：12AI 优先、GRS 兜底。
 * 这是一条**当前判断**而不是事实——眼下的理由是 12AI 有唯一价格目录（能比价、能看出定价异常），
 * GRS 只给型号列表、拿不到折扣，所以"GRS 更便宜"只能靠猜，不该作为把顺序反过来排的依据。
 * 要换成 GRS 优先只改这里一处，别在各画像里再抄一份。
 */
const DEFAULT_PROVIDER_ORDER = ['twelveai', 'grs'];

/** 画像 → 目标档位与平台优先级；档位是「同一代内的名次」，各代最低端（T3）不出现在任何画像里 */
export const PROFILES = {
  // review / aesthetic 的设计意图是「GPT 当代第 2 名」（知识库 §5），不是"更高的档位优先"：
  // - GPT 各代都没有次旗舰（`SECOND_SLOT_FAMILIES` 不含 gpt），所以「当代第 2 名」在新口径下恒为当代中端 T2，
  //   于是 tiers 把 T2 排在最前，T0（旗舰）只作"该代没有中端"时的兜底；T1 在 GPT 里不存在，T3 是各代最低端（不参与自动选型）。
  // - families 锁 gpt 而不是 AUTO_FAMILIES：档位是"同一代内的名次"，跨家族比档位会把落点漂到 gemini 的次旗舰
  //   （T1，真实目录里是 `gemini-4-neon`），那违背"评审靠 GPT 的结构与文字严谨性分工"的设计意图，也把
  //   高频动作的开销从 sol 档抬到 neon 档。要换成别的家族/档位是画像策略问题，改这里而不是改排序规则。
  review: { tiers: ['T2', 'T0'], providers: DEFAULT_PROVIDER_ORDER, families: ['gpt'], note: '评审/方案（锁 GPT 当代第 2 名；GPT 各代没有次旗舰，第 2 名即当代中端）' },
  batch: { tiers: ['T2', 'T1', 'T0'], providers: DEFAULT_PROVIDER_ORDER, families: AUTO_FAMILIES, note: '批量/省钱（中端地板：只在中端及以上里取最便宜，不用各代最低端；平台与其他画像同序）' },
  premium: { tiers: ['T0', 'T1'], providers: DEFAULT_PROVIDER_ORDER, families: AUTO_FAMILIES, note: '顶配（用户点名最强）' },
  vision: { tiers: ['T1', 'T2', 'T0'], providers: DEFAULT_PROVIDER_ORDER, families: ['gemini'], geminiFlashBand: true, requireVision: true, note: '识图（gemini flash 带内取最新；单型号代算中端）' },
  // 图像默认选型属实验性：只作 --auto image 的兜底；产品级默认仍以 image-agent / keyshot-pipeline 现有配置为准。
  // - families 数组顺序即家族优先级：美学/图像归 Gemini（gemini > gpt）；
  // - 同家族内按名字世代降序 → 价格升序，不跨家族比较 generation（gemini-3.1 与 gpt-image-2.6 版本号体系不可比）；
  // - excludeLite：与「审美不用 lite」同一条规则，排除 -lite / flash-lite-image 这类廉价低配线；
  // - 无 tiers：--tier 对 image 画像不生效（图像模型没有档位概念），传入会被静默忽略。
  image: {
    kind: 'image',
    providers: DEFAULT_PROVIDER_ORDER,
    families: ['gemini', 'gpt'],
    excludeLite: true,
    note: '图像生成（实验性：gemini > gpt，家族内取最新世代；产品级默认仍以 image-agent / keyshot-pipeline 为准）',
  },
};

function priceRank(entry) {
  const p = priceRankOf(entry);
  return p == null ? Number.POSITIVE_INFINITY : p;
}

/** 按 id 找条目，provider 优先序决定命中哪个平台的同名模型 */
export function findModel(models, id, providerOrder = ['twelveai', 'grs']) {
  const matches = models.filter((m) => m.id === id);
  if (!matches.length) return null;
  for (const p of providerOrder) {
    const hit = matches.find((m) => m.provider === p);
    if (hit) return hit;
  }
  return matches[0];
}

/**
 * 选型。
 * @returns {{entry:object, tier:string, reason:string}}
 */
export function selectModel(models, options = {}) {
  const profileName = options.profile || 'review';
  const profile = PROFILES[profileName] || PROFILES.review;
  const unavailable = options.unavailable || new Set();
  // image 画像没有档位概念（PROFILES.image 无 tiers），--tier 只对对话画像生效，这里静默忽略
  const tiers = options.tier ? [options.tier] : (profile.tiers || []);
  const families = options.families || profile.families;

  const wantKind = profile.kind || 'chat';
  const accountGroups = Array.isArray(options.accountGroups) ? options.accountGroups : [];
  // 目录列出的模型不都对本账号开放：12AI 条目带 enableGroups，与账号 auto_groups 不相交时调用必回
  // 「No available channel for model X under group Y」——那是分组没开通，不是密钥坏了。
  // 自动选型阶段就跳过，免得隔几小时撞一次 503；GRS 条目没有分组信息（null），不套这条规则；
  // 显式 -m 点名不受影响，仍按真实接口报错并把模型记入不可用清单。
  const groupBlocked = [];
  const groupsOverlap = (m) => {
    if (m.provider !== 'twelveai') return true;
    if (!Array.isArray(m.enableGroups) || !m.enableGroups.length) return true;
    if (!accountGroups.length) return true;
    return m.enableGroups.some((g) => accountGroups.includes(g));
  };
  // 显式约束：自动选型的档位下限是中端（T2），各代最低端不参与选型——
  // 用户口径「不要最低端的模型，只要中端及旗舰等型号」；要指定最低端只能用 -m 点名。
  if (wantKind === 'chat' && options.tier && TIER_INDEX[options.tier] > TIER_INDEX[MIN_SELECTABLE_TIER]) {
    return {
      entry: null,
      tier: options.tier,
      reason: `--tier ${options.tier}（${TIER_NAMES[options.tier]}）是各代最低端，不参与自动选型；请用 T0/T1/T2，或用 -m 显式点名型号`,
    };
  }
  let candidates = models.filter((m) => {
    if (!families.includes(m.family)) return false;
    if (m.kind !== wantKind) return false; // 除图像画像外，只选对话模型
    if (profile.excludeLite && /(^|-)lite/.test(m.id)) return false; // 审美不用 lite：排除图像廉价低配线
    if (wantKind === 'chat' && m.quotaType !== 0) return false; // 按次计费不参与性价比排序
    if (unavailable.has(`${m.id}|${m.provider}`)) return false;
    if (!groupsOverlap(m)) {
      groupBlocked.push(m);
      return false;
    }
    if (profile.requireVision && m.vision !== true) return false;
    // 地板约束：只留中端及以上（T3 = 各代最低端，任何画像都不用，batch 这类省钱画像也不例外）
    if (wantKind === 'chat' && (!m.tier || TIER_INDEX[m.tier] > TIER_INDEX[MIN_SELECTABLE_TIER])) return false;
    return true;
  });

  if (profile.geminiFlashBand) {
    candidates = candidates.filter((m) => isGeminiFlashBand(m.id));
  }

  const groupNote = groupBlocked.length
    ? `；已跳过 ${groupBlocked.length} 个本账号分组（${accountGroups.join('/') || '未知'}）未开通的模型：${groupBlocked.slice(0, 3).map((m) => m.id).join('、')}${groupBlocked.length > 3 ? ' 等' : ''}`
    : '';

  if (!candidates.length) return { entry: null, tier: null, reason: '没有满足条件的候选模型' + groupNote };

  const providerRank = (p) => {
    const i = profile.providers.indexOf(p);
    return i === -1 ? 99 : i;
  };
  // 家族优先级来自 families 数组顺序（如 image: gemini > gpt）
  const familyRank = (f) => {
    const i = families.indexOf(f);
    return i === -1 ? 99 : i;
  };
  const tierRank = (tier) => {
    const i = tiers.indexOf(tier);
    return i === -1 ? 99 : i;
  };

  candidates.sort((a, b) => {
    if (wantKind !== 'chat') {
      // 非对话模型没有档位词表：家族优先级 → 世代降序 → 平台优先 → 价格。
      // 不跨家族比 generation：gemini-3.1 与 gpt-image-2.6 的版本号体系不可比。
      const fa = familyRank(a.family);
      const fb = familyRank(b.family);
      if (fa !== fb) return fa - fb;
      if (b.generation !== a.generation) return b.generation - a.generation;
      const ir = providerRank(a.provider) - providerRank(b.provider);
      if (ir !== 0) return ir;
      // 注意：价格可能都是 Infinity（无目录价），Infinity - Infinity = NaN 会让比较器失效
      if (priceRank(a) !== priceRank(b)) return priceRank(a) < priceRank(b) ? -1 : 1;
      // 目录返回顺序不稳定，补一个确定性兜底，避免同世代同价时选型漂移
      return a.id.localeCompare(b.id);
    }
    const ta = tierRank(a.tier);
    const tb = tierRank(b.tier);
    if (ta !== tb) return ta - tb;
    if (b.generation !== a.generation) return b.generation - a.generation;
    // 平台排在价格之前：GRS 没有价格接口，同名模型在它那边一律 n/a（Infinity）。
    // 让价格先比，等于拿「没标价的 GRS 条目」和 12AI 的真价放同一个刻度，
    // 旗舰画像就会掉到 GRS 上——那不是更便宜，只是不知道多少钱。
    const ra = providerRank(a.provider);
    const rb = providerRank(b.provider);
    if (ra !== rb) return ra - rb;
    // 同平台内才比价；两侧同为 Infinity 时不能直接相减（NaN）
    if (priceRank(a) !== priceRank(b)) return priceRank(a) < priceRank(b) ? -1 : 1;
    return a.id.localeCompare(b.id);
  });

  const entry = candidates[0];
  // 兜底断言：地板约束已在过滤层生效，这里再挡一次，避免以后改排序或回退时静默落回最低端
  if (wantKind === 'chat' && TIER_INDEX[entry.tier] > TIER_INDEX[MIN_SELECTABLE_TIER]) {
    return {
      entry: null,
      tier: tiers[0] || null,
      reason: `${profileName}: 候选 ${entry.id}@${entry.provider} 落在 ${entry.tier}（${TIER_NAMES[entry.tier]}），低于自动选型下限 ${MIN_SELECTABLE_TIER}（${TIER_NAMES[MIN_SELECTABLE_TIER]}），拒绝选用`,
    };
  }
  const reason = (wantKind === 'chat'
    ? `${profileName}: 目标档位 ${tiers[0]}（${TIER_NAMES[tiers[0]] || '无'}；${profile.note}）→ ${entry.id}@${entry.provider}，世代 ${entry.generation}，档位 ${entry.tier}（${TIER_NAMES[entry.tier]}）`
    : `${profileName}: ${profile.note} → ${entry.id}@${entry.provider}，${entry.family} 家族，世代 ${entry.generation}`) + groupNote;
  return { entry, tier: tiers[0] || null, reason };
}

/** 供 --list-models 使用的表格行 */
export function formatCatalog(models, { resolveKey, accountGroups = [] } = {}) {
  const lines = [];
  const keyOf = (p) => (resolveKey ? (resolveKey(p) ? 'key' : 'no-key') : '');
  const priceOf = (m) => (m.quotaType === 1
    ? `按次 $${m.pricePerCall}`
    : (m.inPrice == null ? 'n/a' : `${m.inPrice}/${m.outPrice ?? '-'}`));
  // 「目录里有」和「本账号能用」是两件事：分组未开通的条目照样出现在价格目录里，调用会回 No available channel
  const groupBlocked = (m) => {
    if (m.provider !== 'twelveai') return false;
    if (!Array.isArray(m.enableGroups) || !m.enableGroups.length) return false;
    if (!accountGroups.length) return false;
    return !m.enableGroups.some((g) => accountGroups.includes(g));
  };
  const offTag = (m) => (groupBlocked(m) ? ' 本账号未开通' : '');

  lines.push('档位 = 同一代内的名次，跨代不可比（T0 旗舰 / T1 次旗舰 / T2 中端 / T3 各代最低端）；T3 不参与自动选型');
  if (accountGroups.length) {
    lines.push(`本账号分组: ${accountGroups.join(' / ')}（标「本账号未开通」的模型不参与自动选型，点名调用会回 No available channel）`);
  }
  const chat = models.filter((m) => m.kind === 'chat');
  for (const family of ['gpt', 'gemini', 'claude']) {
    const list = chat.filter((m) => m.family === family);
    if (!list.length) continue;
    lines.push(`\n[${family}] ${list.length} 个（对话，参与自动选型）`);
    list.sort((a, b) => b.generation - a.generation || (priceRank(a) - priceRank(b)) || a.id.localeCompare(b.id));
    for (const m of list) {
      const flags = [m.tier || '?', m.vision ? 'vision' : '', m.cheaper ? 'cheaper' : '', keyOf(m.provider)]
        .filter(Boolean).join(' ');
      lines.push(`  ${m.id.padEnd(30)} ${String(m.provider).padEnd(9)} ${priceOf(m).padEnd(14)} ${flags}${offTag(m)}`);
    }
  }

  const others = models.filter((m) => m.kind !== 'chat');
  if (others.length) {
    lines.push(`\n[非对话模型] ${others.length} 个（不参与对话自动选型，可用 --auto image 或 -m 指定）`);
    for (const kind of ['image', 'audio', 'embedding', 'video', 'other']) {
      const list = others.filter((m) => m.kind === kind);
      if (!list.length) continue;
      lines.push(`  -- ${kind} ${list.length} 个`);
      list.sort((a, b) => b.generation - a.generation || a.id.localeCompare(b.id));
      for (const m of list) {
        const call = m.quotaType === 1 ? '按次' : '';
        lines.push(`  ${m.id.padEnd(30)} ${String(m.provider).padEnd(9)} ${priceOf(m).padEnd(14)} ${[call, m.cheaper ? 'cheaper' : '', keyOf(m.provider)].filter(Boolean).join(' ')}${offTag(m)}`);
      }
    }
  }
  return lines.join('\n');
}
