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

// 结构变更时递增，旧缓存自动失效。
// 4：单价改为真实人民币口径（tiered_expr/分组倍率/按次）；5：条目新增 apiListed（带密钥 /v1/models 交叉校验）。
export const CACHE_SCHEMA = 5;
// 取值全部走统一内核：环境变量 > 本机配置 > 注册表默认值（键名见 config/registry.json）。
const CACHE_TTL_HOURS = Number(getConfig('runtime.model-ttl-hours', {fallback: 168}));
const UNAVAILABLE_TTL_HOURS = Number(getConfig('runtime.model-unavailable-ttl-hours', {fallback: 24}));
const HTTP_TIMEOUT_MS = Number(getConfig('runtime.model-timeout-ms', {fallback: 15000}));

function ai12Base() {
  return getConfig('endpoints.ai12.base-url', {fallback: 'https://cdn.12ai.org'});
}

function grsBase() {
  return getConfig('endpoints.grs.base-url', {fallback: 'https://grsai.dakka.com.cn'});
}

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
  // GRS 用产品名本身当 ID（nano-banana / nano-banana-2 / nano-banana-pro …），与 12AI 的
  // `gemini-*-image` / `gemini-nano-banana-*` 是同一产品线，归入 gemini 才能共用世代换算与 image 画像。
  // 这些 ID 的 kindOf 均为 image，不会进入任何对话画像。
  if (s === 'nano-banana' || s.startsWith('nano-banana-')) return 'gemini';
  if (s.startsWith('claude-')) return 'claude';
  return null;
}

/**
 * 展示口径的家族：比 familyOf 宽（deepseek / grok / glm / kimi / seedance / nano-banana …），
 * 只用于「按家族分组展示价格表」，不参与 SUBAGENT 的自动选型（选型仍只认 familyOf 的三系）。
 * 家族既是名字前缀也是账单归属，所以按前缀表从长到短匹配，匹配不到就用首个连字符段兜底。
 */
const ANY_FAMILY_PREFIXES = [
  'nano-banana', 'deepseek', 'gemini', 'claude', 'seedance', 'minimax',
  'gpt', 'grok', 'glm', 'kimi', 'lyria', 'wan', 'agnes', 'qwen', 'doubao',
  'llama', 'mistral', 'hailuo', 'kling', 'vidu', 'flux', 'sora', 'veo',
];

export function familyOfAny(id) {
  const s = String(id || '').toLowerCase();
  if (!s) return null;
  for (const f of ANY_FAMILY_PREFIXES) {
    if (s === f || s.startsWith(f + '-')) return f;
  }
  const m = /^([a-z][a-z0-9]*)-/.exec(s);
  return m ? m[1] : s;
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
  // 图像等按次模型没有 token 单价，只有单次价。不把它算进来，同代图像候选会全部是 Infinity，
  // 「世代降序 → 价格升序」里的价格这一档就形同虚设（只剩 id 字典序兜底）。
  if (entry.pricePerCall != null) return entry.pricePerCall;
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

/**
 * 计价展示用的用途分类：比 kindOf 宽（seedance / wan / agnes / MiniMax-H3 这类视频，
 * 以及输出模态里同时带 text 的 image 模型）。自动选型仍用 kindOf，避免新分类改变选型边界。
 */
export function kindOfPriced(id, outputModalities = '') {
  const s = String(id);
  if (/embedding/i.test(s)) return 'embedding';
  const out = String(outputModalities || '').toLowerCase();
  if (/image/.test(out)) return 'image';
  if (/video/.test(out)) return 'video';
  if (/audio|speech/.test(out)) return 'audio';
  if (/tts|lyria|speech|whisper/i.test(s)) return 'audio';
  if (/(^|-)image|banana|flux|dall/i.test(s)) return 'image';
  if (/video|sora|veo|seedance|minimax|(^|-)wan-|agnes-|hailuo|kling/i.test(s)) return 'video';
  return 'chat';
}

/**
 * Google 图片模型的「Nano Banana 产品世代」换算（只对 gemini 图片产品线生效）。
 *
 * 产品端与 API 端的世代号是错位的：`gemini-3.1-flash-image` 的产品世代是 **Nano Banana 2**（2026-05），
 * 而 `gemini-nano-banana-3` 是 **Nano Banana 3**（2026-12）。直接解析 ID 里的版本号去比大小，
 * 会把半年前的 NB2 排在最新的 NB3 前面。所以图片模型不能沿用「ID 版本号即世代」的规则。
 * 权威映射与版本状态见 knowledge/知识库/内容制作类/生图模型选型.md。
 *
 * 返回 null 表示「不是可识别的 Google 图片产品」，交回 generationOf 按 ID 版本号解析：
 * - NB2.1 起 Google 把产品名写进了 API ID：`gemini-nano-banana-<产品世代>` 直接取号；
 * - 更早的 `gemini-<底层 Gemini 版本>-<档位>-image`：Gemini 2.x 代 = Nano Banana 初代，
 *   Gemini 3.x 代 = Nano Banana 2（`pro` 档是 NB Pro 线，与 NB2 同波次，不单列世代）；
 * - 未覆盖的新版本号体系（如未来 `gemini-4-*-image`）不猜，交回 ID 版本号排序。
 */
export function nanoBananaGenerationOf(id) {
  const s = String(id || '').toLowerCase();
  if (familyOf(s) !== 'gemini') return null;
  // 产品名写进 ID 的世代：12AI 的 `gemini-nano-banana-*` 与 GRS 的 `nano-banana-*` 同一规则。
  // 带编号取编号；`nano-banana-pro*` 是 NB Pro 线（与 NB2 同波次）；无编号的 `nano-banana` / `-fast` 是初代。
  if (s === 'nano-banana' || s.startsWith('nano-banana-') || s.startsWith('gemini-nano-banana')) {
    const branded = s.match(/(?:^|-)nano-banana-(\d+(?:\.\d+)?)(?:-|$)/);
    if (branded) return Number(branded[1]);
    if (/(?:^|-)nano-banana-pro(?:-|$)/.test(s)) return 2;
    return 1;
  }
  const legacy = s.match(/^gemini-(\d+(?:\.\d+)?)-(?:flash|pro)(?:-lite)?-image(?:-|$)/);
  if (!legacy) return null;
  const geminiVersion = Number(legacy[1]);
  if (geminiVersion < 3) return 1; // Gemini 2.5 Flash Image = Nano Banana 初代
  if (geminiVersion < 4) return 2; // Gemini 3.x Flash/Pro Image = Nano Banana 2 / NB Pro
  return null;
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
  // 图片模型先按 Nano Banana 产品世代换算，避免把 NB2（API 版本 3.1）排到 NB3 前面
  const productGeneration = nanoBananaGenerationOf(id);
  if (productGeneration != null) return productGeneration;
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

// ---------------- 人民币定价内核 ----------------
//
// 12AI 是 New-API 引擎，目录里同时存在三种计费形态，只读 model_ratio 会算错：
//   A. billing_mode=tiered_expr：模型自带美元绝对单价表达式（如 p * 5 + c * 30），
//      p/c/cr/cc 的系数**就是 USD/百万 token**，不需要再乘 2；
//   B. quota_type=1：按次计费，price = model_price（USD/次）；
//   C. 其余按 token：model_ratio 是老式「配额倍率」，USD/1M = model_ratio × 1e6 / quota_per_unit。
// 三种形态都要再乘「分组综合倍率」和币种折算：¥ = USD × usd_exchange_rate（12AI 当前 1，不是 7.3）。

const DEFAULT_QUOTA_PER_UNIT = 500000;
const DEFAULT_USD_EXCHANGE_RATE = 1;

function finiteNumber(value, fallback = null) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function roundPrice(n, digits = 6) {
  return Number(Number(n || 0).toFixed(digits));
}

/** 解析表达式里的长度条件（`len <= 272000` / `p + cr / 20 <= 100000`）。 */
function parseLengthCondition(text) {
  const m = /(<=|>=|<|>)\s*([0-9][0-9_]*)/.exec(String(text || ''));
  if (!m) return {text: String(text || '').trim(), op: null, value: null};
  return {text: String(text || '').trim(), op: m[1], value: Number(m[2].replace(/_/g, ''))};
}

/** 计费表达式里的核心 token 系数；其余标识符一律当多模态扩展项（img_o / img / ai …）。 */
export const BILLING_CORE_KEYS = ['p', 'c', 'cr', 'cc', 'cc1h', 'cc12h'];

/** 扩展模态系数的中文标签，展示层与知识库共用同一份。 */
export const BILLING_EXTRA_LABELS = {
  img_o: '图像输出token',
  img: '图像输入token',
  ai: '音频输入token',
};

/**
 * 扫描表达式里所有 `tier("name", body)` 调用，支持单档与三元两支。
 * 用括号配平而不是正则截断 body：body 里可能有 `fixed(0.05)` 这类嵌套调用。
 */
function scanTierCalls(text) {
  const calls = [];
  let cursor = 0;
  while (true) {
    const start = text.indexOf('tier(', cursor);
    if (start < 0) break;
    let i = start + 'tier('.length;
    while (i < text.length && /\s/.test(text[i])) i += 1;
    const quote = text[i];
    if (quote !== '"' && quote !== "'") break;
    const nameEnd = text.indexOf(quote, i + 1);
    if (nameEnd < 0) break;
    const name = text.slice(i + 1, nameEnd);
    i = nameEnd + 1;
    while (i < text.length && /[\s,]/.test(text[i])) i += 1;
    const bodyStart = i;
    let depth = 1;
    let bodyEnd = -1;
    for (; i < text.length; i += 1) {
      const ch = text[i];
      if (ch === '(') depth += 1;
      else if (ch === ')') {
        depth -= 1;
        if (depth === 0) { bodyEnd = i; break; }
      }
    }
    if (bodyEnd < 0) break;
    calls.push({name, raw: text.slice(bodyStart, bodyEnd).trim()});
    cursor = bodyEnd + 1;
  }
  return calls;
}

/**
 * 解析 billing_expr。
 * 支持两种真实形态：
 *   1) 单档：`tier("base", p * 2 + c * 12 + img_o * 120)`（无 `? :`）
 *   2) 两档：`长度条件 ? tier("base", …) : tier("long_context", …)`
 * 结构变化时返回空数组，由 computeAi12Price 标「无法解析、未出价」，
 * **绝不按 model_ratio 猜一个看起来合理的数**。
 *
 * @returns {Array<{name:string, condition:object|null, negated:boolean, coeff:object, fixed:number|null, raw:string}>}
 */
export function parseBillingExpr(expr) {
  const text = String(expr || '');
  const calls = scanTierCalls(text);
  if (!calls.length) return [];
  const q = text.indexOf('?');
  const condition = q >= 0 ? parseLengthCondition(text.slice(0, q)) : null;
  const tiers = [];
  for (const [index, call] of calls.entries()) {
    const raw = call.raw;
    const fixedMatch = /^fixed\(\s*([0-9.]+)\s*\)$/.exec(raw);
    const coeff = {};
    if (!fixedMatch) {
      // 系数即绝对价；同时抓扩展模态（img_o / img / ai…），展示层按标签输出。
      for (const hit of raw.matchAll(/\b([A-Za-z_][A-Za-z0-9_]*)\s*\*\s*([0-9]+(?:\.[0-9]+)?)/g)) {
        if (hit[1] === 'fixed') continue;
        coeff[hit[1]] = Number(hit[2]);
      }
    }
    if (!Object.keys(coeff).length && fixedMatch == null) continue; // 认不出系数的档位不参与出价
    tiers.push({
      name: call.name,
      condition,
      // 第二档是同一条件取反（长上下文），展示层据此写「不满足 …」
      negated: index > 0,
      coeff,
      fixed: fixedMatch ? Number(fixedMatch[1]) : null,
      raw,
    });
  }
  return tiers;
}

/**
 * 单模型在某分组下的综合倍率，严格对齐 12AI 前端算价函数 m()：
 *   s = model.group_ratio?.[group] ?? 顶层 group_ratio[group] × 折扣
 * 模型级 group_ratio 已经内含 group_model_ratio 与 promotion 折扣，**不能再乘一次**；
 * model_discounts['*'] 与 model.promotion.discount 是同一促销的镜像字段，也只乘一次。
 */
export function groupFactorOf(model, {group, groupRatio = {}, modelDiscounts = {}} = {}) {
  const own = model && model.groupRatio ? model.groupRatio[group] : undefined;
  if (typeof own === 'number' && Number.isFinite(own)) return own;
  const top = finiteNumber(groupRatio && groupRatio[group], 1);
  const activeDiscount = (entry) => {
    if (!entry || typeof entry.discount !== 'number') return null;
    // expired_at 是秒级时间戳；0 表示不过期。已过期的促销不能继续参与折算。
    const expiredAt = Number(entry.expired_at || 0);
    if (expiredAt > 0 && expiredAt < Math.floor(Date.now() / 1000)) return null;
    return entry.discount;
  };
  const byGroup = modelDiscounts && modelDiscounts[group] && modelDiscounts[group][model && model.id];
  const byStar = modelDiscounts && modelDiscounts['*'] && modelDiscounts['*'][model && model.id];
  let discount = 1;
  const perGroup = activeDiscount(byGroup);
  const perStar = activeDiscount(byStar);
  if (perGroup != null) discount = perGroup;
  else if (perStar != null) discount = perStar;
  else if (model && model.promotion && typeof model.promotion.discount === 'number') discount = model.promotion.discount;
  return top * discount;
}

/**
 * 当前密钥对某模型的实际路由分组。
 * New-API 的 auto 分组按 auto_groups 列表顺序，路由「第一个出现在 enable_groups 里的组」，
 * 所以交集有多个时取 auto_groups 里靠前的那个，并把其余可选组放进 alternatives。
 *
 * accountAvailable：
 *   true   交集非空（或模型不限分组）
 *   false  enable_groups 非空但与 auto_groups 无交集 —— 本账号未开通，调用会回 No available channel
 *   null   没有密钥，无法判断（匿名只按 --group 或默认分组出参考价）
 *
 * apiListed（可选，来自带密钥的 GET /v1/models）：
 *   true  接口确认这把密钥能调该模型。若它的组不在站点全局 auto_groups 里（典型是绑死单一分组、
 *         例如 ClaudeCode-CC 的密钥），说明 auto_groups 不适用于这把密钥，按 enable_groups[0]
 *         也就是该密钥绑定的那个组折算，否则会把「确定能调」误判成「未开通」。
 *   false 目录有价但接口不返回（管理员未定价 / 未挂渠道），调用会回 400 model_price_error。
 *   null  未验证，不据此做任何判断。
 */
export function effectiveGroupOf(model, {accountGroups = [], group = null, apiListed = null} = {}) {
  const enable = Array.isArray(model && model.enableGroups) ? model.enableGroups : [];
  const account = Array.isArray(accountGroups) ? accountGroups : [];
  if (group) {
    const enabled = !enable.length || enable.includes(group);
    // 接口已确认这把密钥能调，且该模型确实挂在这个组上 → 就算组名不在账号轮询表里也算可用
    // （单分组密钥显式 --group 的场景，否则会把确定能调的模型报成「未开通」）。
    const available = apiListed === true && enabled
      ? true
      : (!account.length ? null : enabled && account.includes(group));
    return {group, accountAvailable: available, alternatives: [], source: 'explicit'};
  }
  if (!enable.length) {
    return {group: account[0] || 'default', accountAvailable: account.length ? true : null, alternatives: [], source: 'open'};
  }
  if (!account.length) {
    return {group: enable[0], accountAvailable: null, alternatives: [], source: 'anonymous'};
  }
  const hits = account.filter((g) => enable.includes(g));
  if (!hits.length) {
    // 单分组密钥：接口已确认能调，但该组不在站点 auto_groups 里 → 用该密钥绑定的组折算。
    if (apiListed === true) {
      return {group: enable[0], accountAvailable: true, alternatives: [], source: 'single-group'};
    }
    return {group: null, accountAvailable: false, alternatives: [], source: 'blocked'};
  }
  return {group: hits[0], accountAvailable: true, alternatives: hits.slice(1), source: 'auto'};
}

/** 把 /api/pricing 的原始记录规整成内部字段（抓取与离线解析共用同一份）。 */
export function normalizePricingRow(raw) {
  const modalities = (v) => (Array.isArray(v) ? v.join(',') : String(v || ''));
  return {
    id: String(raw.model_name || raw.id || ''),
    displayName: raw.display_name || '',
    inputModalities: modalities(raw.input_modalities),
    outputModalities: modalities(raw.output_modalities),
    releasedAt: raw.release_date || null,
    quotaType: Number(raw.quota_type || 0),
    modelRatio: Number(raw.model_ratio || 0),
    completionRatio: raw.completion_ratio == null ? 1 : Number(raw.completion_ratio),
    modelPrice: Number(raw.model_price || 0),
    protocols: raw.supported_endpoint_types || [],
    // 目录列出不等于本账号能用：enable_groups 是本模型开通的厂商池；auto_groups 是站点全局的
    // auto 轮询顺序（匿名与带 key 返回相同，不代表「当前密钥所属分组」，见计价规范 §2.4.3）。
    enableGroups: Array.isArray(raw.enable_groups) ? raw.enable_groups.map(String) : [],
    billingMode: raw.billing_mode || null,
    billingExpr: raw.billing_expr || null,
    groupRatio: raw.group_ratio && typeof raw.group_ratio === 'object' ? raw.group_ratio : null,
    promotion: raw.promotion && typeof raw.promotion === 'object' ? raw.promotion : null,
    cacheRatio: raw.cache_ratio == null ? null : Number(raw.cache_ratio),
    createCacheRatio: raw.create_cache_ratio == null ? null : Number(raw.create_cache_ratio),
    contextLength: raw.context_length == null ? null : Number(raw.context_length),
    maxOutputTokens: raw.max_output_tokens == null ? null : Number(raw.max_output_tokens),
    capabilities: Array.isArray(raw.capabilities) ? raw.capabilities : [],
    description: raw.description || '',
  };
}

/**
 * 单条 12AI 目录记录 → 真实人民币单价。
 * @param {object} model normalizePricingRow 的结果（或字段齐全的同形对象）
 * @param {object} ctx {group, accountGroups, groupRatio, modelDiscounts, quotaPerUnit, usdExchangeRate}
 * @returns {object} mode/input/output/cacheRead/cacheWrite/perCall/tiers/group/accountAvailable…
 */
export function computeAi12Price(model, ctx = {}) {
  const quotaPerUnit = finiteNumber(ctx.quotaPerUnit, DEFAULT_QUOTA_PER_UNIT) || DEFAULT_QUOTA_PER_UNIT;
  const usdExchangeRate = finiteNumber(ctx.usdExchangeRate, DEFAULT_USD_EXCHANGE_RATE);
  const geo = effectiveGroupOf(model, ctx);
  const out = {
    mode: null,
    group: geo.group,
    groupSource: geo.source,
    accountAvailable: geo.accountAvailable,
    alternatives: geo.alternatives,
    groupFactor: null,
    quotaPerUnit,
    usdExchangeRate,
    input: null,
    output: null,
    cacheRead: null,
    cacheWrite: null,
    cacheWrite1h: null,
    cacheWrite12h: null,
    perCall: null,
    tiers: [],
    note: '',
  };
  if (!geo.group) {
    out.note = '本账号未开通该模型的分组，无可用价格';
    return out;
  }
  // 单分组密钥的组不在站点 auto_groups 里：这个价是按该密钥绑定的组算的参考价，必须写明来源，
  // 否则读表的人会以为它走的是 auto 路由。
  const groupNote = geo.source === 'single-group' ? `不在 auto_groups，按单分组 ${geo.group} 折算` : '';
  const withGroupNote = (text) => (groupNote ? [groupNote, text].filter(Boolean).join('；') : (text || ''));
  const factor = groupFactorOf(model, {
    group: geo.group,
    groupRatio: ctx.groupRatio || {},
    modelDiscounts: ctx.modelDiscounts || {},
  });
  out.groupFactor = factor;
  const scale = factor * usdExchangeRate;
  // p/c/cr/cc 系数是 USD/百万 token 绝对价：× 分组倍率 × 汇率即人民币，不再 × 2。
  const money = (v) => (v == null ? null : roundPrice(v * scale));

  if (model.billingMode === 'tiered_expr') {
    const tiers = parseBillingExpr(model.billingExpr);
    if (tiers.length) {
      out.mode = tiers.some((t) => t.fixed != null) ? 'per_call' : 'tiered';
      out.tiers = tiers.map((t) => ({
        name: t.name,
        condition: t.condition,
        negated: t.negated,
        raw: t.raw,
        input: money(t.coeff.p),
        output: money(t.coeff.c),
        cacheRead: money(t.coeff.cr),
        cacheWrite: money(t.coeff.cc),
        cacheWrite1h: money(t.coeff.cc1h),
        cacheWrite12h: money(t.coeff.cc12h),
        perCall: t.fixed == null ? null : roundPrice(t.fixed * scale),
        extras: Object.fromEntries(Object.entries(t.coeff)
          .filter(([key]) => !BILLING_CORE_KEYS.includes(key))
          .map(([key, value]) => [key, roundPrice(value * scale)])),
      }));
      const base = out.tiers[0];
      Object.assign(out, {
        input: base.input,
        output: base.output,
        cacheRead: base.cacheRead,
        cacheWrite: base.cacheWrite,
        cacheWrite1h: base.cacheWrite1h,
        cacheWrite12h: base.cacheWrite12h,
        perCall: base.perCall,
        extras: base.extras,
      });
      const longTier = out.tiers[1];
      if (longTier && longTier.condition && longTier.condition.value != null) {
        out.note = withGroupNote(`长上下文（不满足 ${longTier.condition.text}）另有阶梯价`);
      }
      if (!out.note) out.note = groupNote;
      return out;
    }
    // 铁律：目录说是 tiered_expr 但表达式认不出时，宁可不出价，也不回退到 model_ratio。
    // 回退会拿老式倍率冒充阶梯价（实测可偏差 30~375 倍），比缺价危险得多。
    out.mode = 'unknown';
    out.note = withGroupNote('阶梯表达式无法解析，未出价');
    return out;
  }

  if (Number(model.quotaType) === 1) {
    out.mode = 'per_call';
    out.perCall = roundPrice(finiteNumber(model.modelPrice, 0) * scale);
    if (groupNote) out.note = groupNote;
    return out;
  }

  out.mode = 'token';
  const baseInputUsd = finiteNumber(model.modelRatio, 0) * (1000000 / quotaPerUnit);
  out.input = roundPrice(baseInputUsd * scale);
  out.output = roundPrice(out.input * finiteNumber(model.completionRatio, 1));
  if (model.cacheRatio != null) out.cacheRead = roundPrice(out.input * finiteNumber(model.cacheRatio, 1));
  if (model.createCacheRatio != null) out.cacheWrite = roundPrice(out.input * finiteNumber(model.createCacheRatio, 1));
  if (groupNote) out.note = groupNote;
  return out;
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
    if (key) headers.Authorization = 'Bearer ' + key;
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

/**
 * 从 /v1/models 的响应里取 id 数组。
 * 返回空数组表示「这个响应里没有可用列表」（`{"data": null}`、`[]`、字段改名），
 * 调用方必须把它当成接口异常，而不是「一个模型都没有」——后者会把整站模型误标成未就绪。
 */
export function modelIdsFrom(json) {
  if (!json || typeof json !== 'object') return [];
  const arr = Array.isArray(json.data) ? json.data : (Array.isArray(json.models) ? json.models : null);
  if (!arr) return [];
  return arr
    .map((m) => (typeof m === 'string' ? m : (m && (m.id || m.name)) || ''))
    .map((m) => String(m).trim())
    .filter(Boolean);
}

/** 12AI /api/pricing：价格 + 输入模态 + 发布日 + 计费类型 + 折扣 + 分组可见性 */
export async function fetchTwelveaiPricing() {
  const key = resolveProviderKey('twelveai');
  if (!key) return { ok: false, error: '缺少 12AI 密钥' };
  const r = await httpGetJson(ai12Base() + '/api/pricing', key);
  if (!r.ok) return r;
  const data = (r.json.data || []).map(normalizePricingRow);
  return {
    ok: true,
    models: data,
    discounts: r.json.model_discounts || {},
    groupRatio: r.json.group_ratio && typeof r.json.group_ratio === 'object' ? r.json.group_ratio : {},
    pricingVersion: r.json.pricing_version || null,
    accountGroups: Array.isArray(r.json.auto_groups) ? r.json.auto_groups.map(String) : [],
  };
}

/**
 * 12AI /v1/models（带密钥）：这把密钥真实可调用的模型集合。
 * 它同时剔除了管理员未定价 / 未挂渠道的模型，所以是「目录有价 ≠ 真能调」的唯一硬证据。
 * 空列表或畸形结构一律返回 ok:false：宁可少一次交叉校验，也不能把全站标成未就绪。
 */
export async function fetchTwelveaiModels() {
  const key = resolveProviderKey('twelveai');
  if (!key) return { ok: false, error: '缺少 12AI 密钥' };
  const r = await httpGetJson(ai12Base() + '/v1/models', key);
  if (!r.ok) return r;
  const ids = modelIdsFrom(r.json);
  if (!ids.length) return { ok: false, error: '返回空或畸形的模型列表（视为接口异常，不做交叉校验）' };
  return { ok: true, models: ids };
}

/**
 * 12AI /api/status：币种与配额基准的唯一来源。
 * quota_per_unit 决定老式 model_ratio 的 USD 基准（500000 → ratio 1 = 2 USD/1M），
 * usd_exchange_rate 决定 USD→CNY（12AI 当前 1:1，不是 7.3），price 是充值单价。
 * 拿不到时返回 ok:false，由调用方显式降级为默认值并在输出里标注「未取到」。
 */
export async function fetchTwelveaiStatus() {
  const key = resolveProviderKey('twelveai');
  const r = await httpGetJson(ai12Base() + '/api/status', key);
  if (!r.ok) return r;
  const data = r.json.data || {};
  return {
    ok: true,
    quotaPerUnit: finiteNumber(data.quota_per_unit, DEFAULT_QUOTA_PER_UNIT),
    usdExchangeRate: finiteNumber(data.usd_exchange_rate, DEFAULT_USD_EXCHANGE_RATE),
    price: finiteNumber(data.price, null),
    displayInCurrency: data.display_in_currency == null ? null : Boolean(data.display_in_currency),
    version: data.version || null,
  };
}

/** GRS /v1/models：只有 id */
export async function fetchGrsModels() {
  const key = resolveProviderKey('grs');
  if (!key) return { ok: false, error: '缺少 GRS 密钥' };
  const r = await httpGetJson(grsBase() + '/v1/models', key);
  if (!r.ok) return r;
  const ids = modelIdsFrom(r.json);
  if (!ids.length) return { ok: false, error: '返回空或畸形的模型列表（视为接口异常）' };
  return { ok: true, models: ids };
}

// ---------------- 目录构建 ----------------

function round(n, digits = 4) {
  return Number(Number(n || 0).toFixed(digits));
}

export function buildCatalog(pricing, grsIds, options = {}) {
  const discounts = options.discounts || {};
  // 带密钥的 /v1/models 清单（可选）：拿到才做「目录有价 ≠ 真能调」的交叉校验，
  // 拿不到就是 null——绝不把「没验证」当成「全站都不可用」。
  const listed = options.twelveaiListed instanceof Set
    ? options.twelveaiListed
    : (Array.isArray(options.twelveaiListed) ? new Set(options.twelveaiListed) : null);
  const priceCtx = {
    // 显式 --group 优先；否则按当前密钥的 auto_groups 与模型 enable_groups 求交（New-API 的 auto 路由顺序）
    group: options.group || null,
    accountGroups: options.accountGroups || [],
    groupRatio: options.groupRatio || {},
    modelDiscounts: discounts,
    quotaPerUnit: options.quotaPerUnit,
    usdExchangeRate: options.usdExchangeRate,
  };
  const entries = [];
  const index = new Map();

  for (const p of pricing) {
    const family = familyOf(p.id);
    if (!family) continue;
    const apiListed = listed ? listed.has(p.id) : null;
    // 单价是真实人民币：tiered_expr 的美元绝对价、按次 model_price、老式 model_ratio×基准，
    // 三者都已在 computeAi12Price 里乘过分组倍率与 usd_exchange_rate。
    const price = computeAi12Price(p, {...priceCtx, apiListed});
    const entry = {
      id: p.id,
      provider: 'twelveai',
      family,
      generation: generationOf(p.id),
      quotaType: p.quotaType,
      kind: kindOf(p.id, p.outputModalities),
      inPrice: price.input,
      outPrice: price.output,
      cacheReadPrice: price.cacheRead,
      cacheWritePrice: price.cacheWrite,
      // 多模态扩展项（img_o / img / ai…）的 ¥/M 系数；普通 token 模型为 null
      priceExtras: price.extras || null,
      pricePerCall: price.perCall,
      priceMode: price.mode,
      priceUnit: price.mode === 'per_call' ? 'per_call' : 'per_million',
      priceGroup: price.group,
      groupFactor: price.groupFactor,
      groupAlternatives: price.alternatives,
      // 目录列出 ≠ 本账号可用：false 表示分组未开通（调用会回 No available channel），null 表示无密钥无法判断
      accountAvailable: price.accountAvailable,
      // 带密钥 /v1/models 的交叉校验结果：false = 目录有价但接口不返回（未定价/未挂渠道），null = 未验证
      apiListed,
      tiers: price.tiers,
      discount: price.groupFactor,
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
      cacheReadPrice: null,
      cacheWritePrice: null,
      pricePerCall: null,
      priceMode: 'reference',
      priceUnit: null,
      priceRef: base && base.inPrice != null ? { provider: 'twelveai', inPrice: base.inPrice, outPrice: base.outPrice } : null,
      cheaper: true,
      discount: 1,
      rawRatio: null,
      vision: base ? base.vision : true,
      releasedAt: base ? base.releasedAt : null,
      protocols: base ? base.protocols : [],
      // GRS 是另一套通道，目录里没有分组信息；可用性由它自己的 /v1/models 列表决定，不套 12AI 的分组口径
      enableGroups: null,
      accountAvailable: true,
      // 能进这个列表的 GRS 条目本来就在它自己的 /v1/models 里
      apiListed: true,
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
 * 缓存里的 generation 也只当文本：载入即按当前规则重算。
 * 否则改一次世代口径（如 Google 图片模型改按 Nano Banana 产品世代换算），旧缓存要等 TTL 过期才生效，
 * 期间选型沿用的是旧口径的错值。
 */
export function refreshGenerations(models) {
  return models.map((m) => (m && m.id ? { ...m, generation: generationOf(m.id) } : m));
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
      models: assignTiers(refreshGenerations(cache.models)),
      source: 'cache',
      fetchedAt: cache.fetchedAt,
      notes,
      unavailable,
      accountGroups: Array.isArray(cache.accountGroups) ? cache.accountGroups : [],
      priceBasis: cache.priceBasis || null,
    };
  }

  // 四个来源并行：价格目录、GRS 在架、币种基准，以及带密钥的 12AI /v1/models（真实性交叉校验）。
  const [twelveai, grs, status, ai12Models] = await Promise.all([
    fetchTwelveaiPricing(),
    fetchGrsModels(),
    fetchTwelveaiStatus(),
    fetchTwelveaiModels(),
  ]);
  if (twelveai.ok || grs.ok) {
    // 币种与配额基准以 /api/status 实测为准；取不到时退回 New-API 默认值，并在 notes 里明说「未取到」，
    // 不把默认值伪装成实测值（usd_exchange_rate 猜错会把整张表放大 7 倍）。
    const quotaPerUnit = status.ok ? status.quotaPerUnit : DEFAULT_QUOTA_PER_UNIT;
    const usdExchangeRate = status.ok ? status.usdExchangeRate : DEFAULT_USD_EXCHANGE_RATE;
    const models = buildCatalog(twelveai.ok ? twelveai.models : [], grs.ok ? grs.models : [], {
      discounts: twelveai.ok ? twelveai.discounts : {},
      groupRatio: twelveai.ok ? twelveai.groupRatio : {},
      accountGroups: twelveai.ok ? twelveai.accountGroups || [] : [],
      twelveaiListed: ai12Models.ok ? new Set(ai12Models.models) : null,
      quotaPerUnit,
      usdExchangeRate,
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
      // 价格口径随缓存落盘：缓存命中时 UI 仍能说明「这张表按哪天的汇率与哪个分组算的」
      priceBasis: {
        quotaPerUnit,
        usdExchangeRate,
        statusSource: status.ok ? 'api/status' : 'default',
        price: status.ok ? status.price : null,
      },
      sources: {
        twelveai: { ok: twelveai.ok, count: twelveai.ok ? twelveai.models.length : 0, error: twelveai.error || null },
        twelveaiModels: { ok: ai12Models.ok, count: ai12Models.ok ? ai12Models.models.length : 0, error: ai12Models.error || null },
        grs: { ok: grs.ok, count: grs.ok ? grs.models.length : 0, error: grs.error || null },
        status: { ok: status.ok, error: status.error || null },
      },
      models,
      unavailable: cache && cache.unavailable ? cache.unavailable : {},
    });
    if (!twelveai.ok) notes.push(`12AI 价格拉取失败（${twelveai.error}），价格信息缺失`);
    if (!ai12Models.ok && twelveai.ok) {
      notes.push(`12AI /v1/models 未取到（${ai12Models.error}），本轮未做「未定价模型」交叉校验`);
    }
    if (!grs.ok) notes.push(`GRS 模型拉取失败（${grs.error}），GRS 通道不可用`);
    if (!status.ok) notes.push(`12AI /api/status 未取到（${status.error}），按 quota_per_unit=${quotaPerUnit}、usd_exchange_rate=${usdExchangeRate} 的默认口径折算`);
    return {
      models,
      source: 'network',
      fetchedAt,
      notes,
      unavailable: unavailableSet(readCache()),
      accountGroups,
      priceBasis: { quotaPerUnit, usdExchangeRate, statusSource: status.ok ? 'api/status' : 'default' },
    };
  }

  if (cache && cache.version === CACHE_SCHEMA && Array.isArray(cache.models) && cache.models.length) {
    notes.push(`两个平台都拉取失败（12AI: ${twelveai.error}; GRS: ${grs.error}），沿用旧缓存 ${cache.fetchedAt}`);
    return {
      models: assignTiers(refreshGenerations(cache.models)),
      source: 'stale-cache',
      fetchedAt: cache.fetchedAt,
      notes,
      unavailable,
      accountGroups: Array.isArray(cache.accountGroups) ? cache.accountGroups : [],
      priceBasis: cache.priceBasis || null,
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
  // 图像默认选型属实验性：只作 --auto image 的兜底；产品级默认仍以 image-agent 与 video-gen-agent 关键镜头子技能的现有配置为准。
  // - families 数组顺序即家族优先级：美学/图像归 Gemini（gemini > gpt）；
  // - 同家族内按世代降序 → 单次价升序，不跨家族比较 generation（gemini 与 gpt 的版本号体系不可比）；
  //   Google 图片模型的 generation 已按 Nano Banana 产品世代换算（nanoBananaGenerationOf），
  //   不是 API ID 里的版本号：gemini-3.1-flash-image 是 NB2，gemini-nano-banana-3 是 NB3；
  // - excludeLite：与「审美不用 lite」同一条规则，排除 -lite / flash-lite-image 这类廉价低配线；
  // - 无 tiers：--tier 对 image 画像不生效（图像模型没有档位概念），传入会被静默忽略。
  image: {
    kind: 'image',
    providers: DEFAULT_PROVIDER_ORDER,
    families: ['gemini', 'gpt'],
    excludeLite: true,
    note: '图像生成（实验性：gemini > gpt，家族内取最新世代；产品级默认仍以 image-agent 与 video-gen-agent 关键镜头子技能为准）',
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
  // 目录列出的模型不都对本账号开放，判据分两层：
  //   1) 带密钥 /v1/models 说「接口根本不返回」→ 未就绪（管理员未定价 / 未挂渠道，调用回 400 model_price_error）；
  //   2) 分组交集为空且接口也没证实可调 → 未开通（调用回 No available channel）。
  // 条目上的 accountAvailable 已经把「单分组密钥」的情况算成可用（见 effectiveGroupOf），
  // 所以这里优先用它的结论；老缓存没有该字段时退回分组交集判断。
  const notReady = [];
  const groupBlocked = [];
  const availabilityOf = (m) => {
    if (m.provider !== 'twelveai') return 'ok';
    // 与 CLI 状态列同一优先级：先判分组没开通，再判界面不返回（未就绪）。
    // 一个模型可能两个原因同时成立，此时「未开通」是更根本的那条，两边不能各说各话。
    if (m.accountAvailable === false) return 'blocked';
    if (m.apiListed === false) return 'not-ready';
    if (m.accountAvailable === true) return 'ok';
    if (!Array.isArray(m.enableGroups) || !m.enableGroups.length) return 'ok';
    if (!accountGroups.length) return 'ok';
    return m.enableGroups.some((g) => accountGroups.includes(g)) ? 'ok' : 'blocked';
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
    const availability = availabilityOf(m);
    if (availability === 'not-ready') { notReady.push(m); return false; }
    if (availability === 'blocked') { groupBlocked.push(m); return false; }
    if (profile.requireVision && m.vision !== true) return false;
    // 地板约束：只留中端及以上（T3 = 各代最低端，任何画像都不用，batch 这类省钱画像也不例外）
    if (wantKind === 'chat' && (!m.tier || TIER_INDEX[m.tier] > TIER_INDEX[MIN_SELECTABLE_TIER])) return false;
    return true;
  });

  if (profile.geminiFlashBand) {
    candidates = candidates.filter((m) => isGeminiFlashBand(m.id));
  }

  const skipNotes = [];
  if (notReady.length) {
    skipNotes.push(`已跳过 ${notReady.length} 个接口未返回（管理员未定价/未挂渠道）的模型：${notReady.slice(0, 3).map((m) => m.id).join('、')}${notReady.length > 3 ? ' 等' : ''}`);
  }
  if (groupBlocked.length) {
    skipNotes.push(`已跳过 ${groupBlocked.length} 个本账号分组（${accountGroups.join('/') || '未知'}）未开通的模型：${groupBlocked.slice(0, 3).map((m) => m.id).join('、')}${groupBlocked.length > 3 ? ' 等' : ''}`);
  }
  const groupNote = skipNotes.length ? `；${skipNotes.join('；')}` : '';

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
  const money = (n) => (n == null ? '-' : String(round(n, 4)));
  // 单价统一是真实人民币口径（¥/百万 token 或 ¥/次）：tiered_expr 的美元绝对价、按次 model_price、
  // 老式 model_ratio×基准都已乘过分组倍率与 usd_exchange_rate（见 computeAi12Price）。
  const priceOf = (m) => (m.quotaType === 1
    ? (m.pricePerCall == null ? '按次 n/a' : `按次 ¥${money(m.pricePerCall)}`)
    : (m.inPrice == null ? 'n/a' : `¥${money(m.inPrice)}/${money(m.outPrice)}`));
  // 「目录里有」和「本账号能用」是两件事，且有两层原因：
  //   未就绪 = 管理员未定价/未挂渠道，接口 /v1/models 不返回（调用回 400 model_price_error）；
  //   未开通 = 分组没覆盖（调用回 No available channel）。
  const groupBlocked = (m) => {
    if (m.provider !== 'twelveai') return false;
    if (m.accountAvailable === false) return true;
    if (m.accountAvailable === true) return false;
    if (m.apiListed === false) return false;
    // 老缓存没存 accountAvailable 时的兼容判据
    if (!Array.isArray(m.enableGroups) || !m.enableGroups.length) return false;
    if (!accountGroups.length) return false;
    return !m.enableGroups.some((g) => accountGroups.includes(g));
  };
  // 与 CLI 状态列同一优先级：分组没开通 > 接口不返回（未就绪）。
  const offTag = (m) => {
    if (groupBlocked(m)) return ' 本账号未开通';
    if (m.provider === 'twelveai' && m.apiListed === false) return ' 未就绪(不在/v1/models)';
    return '';
  };

  lines.push('档位 = 同一代内的名次，跨代不可比（T0 旗舰 / T1 次旗舰 / T2 中端 / T3 各代最低端）；T3 不参与自动选型');
  lines.push('单价 = 真实人民币（¥/百万 token；按次模型为 ¥/次），已按当前密钥分组倍率与 usd_exchange_rate 折算');
  if (accountGroups.length) {
    lines.push(`本账号分组: ${accountGroups.join(' / ')}（标「本账号未开通」的模型不参与自动选型，点名调用会回 No available channel；标「未就绪」的是管理员未定价/未挂渠道，调用回 400 model_price_error）`);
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
