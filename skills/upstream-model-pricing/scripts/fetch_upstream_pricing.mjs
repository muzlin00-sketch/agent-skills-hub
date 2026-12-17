#!/usr/bin/env node
/**
 * 上游中转平台实时目录 + 人民币计价拉取（12AI / GRS）。
 *
 * 为什么不是「拉 /v1/models 就算查过价」：
 * - 12AI 是 New-API 引擎，价格目录在 /api/pricing，且同一份目录里有三种计费形态：
 *   billing_mode=tiered_expr（表达式里的 p/c 系数是 USD/百万 token 绝对价）、
 *   quota_type=1（按次，model_price）、其余按 model_ratio（老式配额倍率，×1e6/quota_per_unit）。
 *   只读 model_ratio 会把 gpt-5.6-sol 这类阶梯模型算高十几倍。
 * - 目录价还要乘分组倍率（模型级 group_ratio 优先于顶层 group_ratio，且已内含促销折扣），
 *   再按 /api/status 的 usd_exchange_rate 折成人民币（12AI 当前 1:1，不是 7.3）。
 * - 「默认分组」建出来的 Key 在服务端是 auto：调用时按 auto_groups 顺序命中第一个包含该模型的
 *   厂商池（GPT→openai-mix ×0.6；轮询表里没有 openai-official-discount，所以命不中 ×2.5），且现行计费池全部按厂商
 *   划分、已不存在名为 default 的独立池。auto_groups 是站点全局轮询表，匿名与带 API 密钥返回相同，
 *   所以接口本身看不出令牌身份；令牌真实可调用集合只能看带 API 密钥的 GET /v1/models。
 * - /api/pricing 有目录不等于真能调：管理员未定价或未挂渠道的模型不会出现在 /v1/models，
 *   调用会回 400 model_price_error（"has not been priced by the administrator yet"）。
 *   两者取交集才能避免「假开通」。
 * - GRS /v1/models 只给在架 id，价格在官网公开页 https://grsai.com/models（credits / 20000 = ¥）。
 *
 * 本脚本零外部依赖，地址与密钥全部读本仓 tools/lib 的配置/平台/密钥内核；
 * 默认只拉目录与价格、零推理开销，--probe 才发最小 chat 请求做真调探活，
 * --token-info 走两个对 API 密钥开放的零成本只读端点（不打印任何密钥字符）。
 */
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));

const USAGE = `上游中转平台实时目录与人民币计价（12AI + GRS）

用法:
  node fetch_upstream_pricing.mjs [选项]

选项:
  --provider <all|ai12|grs>   拉取平台，默认 all
  --kind <chat|image|video|audio|embedding|all>
                              模型用途，默认 chat（对话模型）
  --family <gpt,gemini,claude,deepseek,...>
                              只看指定家族，逗号分隔；如 --family deepseek 或 --family gpt,claude
  --group <groupName>         覆盖 12AI 计费分组（默认按当前密钥 auto_groups 与模型
                              enable_groups 的交集自动取实际路由组）
  --markup <倍率>             额外输出一列「×倍率 含加成参考价(¥)」，如 --markup 1.2；
                              默认只显示上游真实人民币成本价
  --token-info                零推理只读查询当前 12AI API 密钥（推理令牌）：脱敏名称、无限额度状态、
                              累计已用人民币金额（/api/usage/token/ 与
                              /v1/dashboard/billing/usage 双源交叉校验）；不打印任何密钥字符
  --probe                     对筛选出的对话模型发最小 POST /v1/chat/completions 真调探活
                              （报真实 HTTP 状态码与延迟；默认不发任何推理请求）
  --probe-limit <N>           探活条数上限，默认 20（防止无意中把上百个模型全刷一遍）
  --json                      结构化 JSON 输出到 stdout，日志走 stderr
  --fixture-dir <dir>         离线测试：从目录读取 ai12-pricing.json / ai12-status.json /
                              ai12-models.json / ai12-token-usage.json /
                              ai12-billing-usage.json / grs-models.json / grs-models.html，
                              缺哪个就跳过对应校验，零网络跑通全部算价分支
  -h, --help                  显示本帮助（不联网、不读凭据）

分组与币种（先看懂这两条，再看数字）:
  默认分组 = auto。控制台建 Key 时不选分组，服务端绑定的是 auto（自动路由），而不是一个叫
  default 的计费池——现行计费池全部按厂商划分（openai-mix / google-mix / anthropic-mix /
  deepseek-official-discount …），已不存在独立的 default 组。auto 调用时按 auto_groups 顺序
  命中第一个包含该模型的厂商池并按该组倍率扣费：GPT 模型通常同时挂 openai-mix 与
  openai-official-discount，但轮询表里只有 openai-mix，所以落在 ×0.6，命不中 ×2.5 的官方组。
  绑死单一分组的密钥（如 ClaudeCode-CC）不在轮询表里，若带密钥的 /v1/models 确认能调，
  就按该分组折算参考价并注明来源，不能报「未开通」。
  /api/pricing 的 auto_groups 是站点全局轮询顺序，匿名与带 API 密钥请求返回完全相同，接口本身
  不区分单分组令牌与 auto 令牌；令牌真实可调用集合只能看带 API 密钥的 GET /v1/models。
  充 ¥1 得 $1 额度（1 元人民币兑 1 美元站内额度）。模型详情页 USD | CNY | 充值价 三档分别
  乘 1、usd_exchange_rate（当前 1）、price（当前 1），所以三档显示同一数值属正常，
  不是漏乘 7.3 的 bug——这是 1:1 的真实人民币成本口径。

人民币口径（12AI New-API）:
  阶梯 billing_expr: p/c/cr/cc 系数本身就是 USD/百万 token，× 分组倍率 × usd_exchange_rate
  按次 quota_type=1: model_price × 分组倍率 × usd_exchange_rate
  普通倍率: model_ratio × (1000000 / quota_per_unit) × 分组倍率 × usd_exchange_rate
  分组倍率: 模型级 group_ratio[group] 优先；否则顶层 group_ratio[group] × 一次促销折扣

GRS 口径:
  文本 ¥/百万 token、图像 ¥/次、视频 ¥/秒；官方换算恒等式 ¥ = credits / 20000。
  公开价格页优先 grsai.com/models，访问受限时回退镜像 <endpoints.grs.mirror-web-url>/models。

示例:
  node fetch_upstream_pricing.mjs --kind chat
  node fetch_upstream_pricing.mjs --kind chat --token-info
  node fetch_upstream_pricing.mjs --provider ai12 --family gpt,claude --group openai-mix
  node fetch_upstream_pricing.mjs --kind image --markup 1.2
  node fetch_upstream_pricing.mjs --json > pricing.json
`;

const VALUE_OPTIONS = new Set(['--provider', '--kind', '--family', '--group', '--markup', '--probe-limit', '--fixture-dir']);
const KIND_VALUES = ['chat', 'image', 'video', 'audio', 'embedding', 'all'];
const PROVIDER_VALUES = ['all', 'ai12', 'grs'];

function usageError(message) {
  console.error(`错误：${message}`);
  console.error('用 --help 查看用法');
  process.exit(1);
}

// ---------------- 参数（先解析、后联网：--help 与坏参数都不读凭据、不发请求） ----------------

function parseArgs(argv) {
  const args = {
    provider: 'all',
    kind: 'chat',
    families: null,
    group: null,
    markup: null,
    probe: false,
    probeLimit: 20,
    tokenInfo: false,
    json: false,
    help: false,
    fixtureDir: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '-h' || token === '--help') {
      args.help = true;
      continue;
    }
    if (token === '--probe') {
      args.probe = true;
      continue;
    }
    if (token === '--token-info') {
      args.tokenInfo = true;
      continue;
    }
    if (token === '--json') {
      args.json = true;
      continue;
    }
    if (!VALUE_OPTIONS.has(token)) usageError(`未知参数 ${token}`);
    const value = argv[i + 1];
    if (value === undefined || value === '' || value.startsWith('-')) usageError(`缺少取值 ${token} <value>`);
    i += 1;
    if (token === '--provider') {
      if (!PROVIDER_VALUES.includes(value)) usageError(`--provider 取值必须是 ${PROVIDER_VALUES.join('|')}，收到 ${value}`);
      args.provider = value;
    } else if (token === '--kind') {
      if (!KIND_VALUES.includes(value)) usageError(`--kind 取值必须是 ${KIND_VALUES.join('|')}，收到 ${value}`);
      args.kind = value;
    } else if (token === '--family') {
      const list = value.split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);
      if (!list.length) usageError('缺少取值 --family <gpt,gemini,...>');
      for (const f of list) {
        if (!/^[a-z0-9][a-z0-9.-]*$/.test(f)) usageError(`--family 取值非法：${f}`);
      }
      args.families = list;
    } else if (token === '--group') {
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value)) usageError(`--group 取值非法：${value}`);
      args.group = value;
    } else if (token === '--markup') {
      const n = Number(value);
      if (!Number.isFinite(n) || n <= 0) usageError(`--markup 必须是大于 0 的数字，收到 ${value}`);
      args.markup = n;
    } else if (token === '--probe-limit') {
      const n = Number(value);
      if (!Number.isInteger(n) || n < 1) usageError(`--probe-limit 必须是大于等于 1 的整数，收到 ${value}`);
      args.probeLimit = n;
    } else if (token === '--fixture-dir') {
      const dir = String(value);
      if (!existsSync(dir)) usageError(`--fixture-dir 目录不存在：${dir}`);
      args.fixtureDir = dir;
    }
  }
  return args;
}

// ---------------- 通用工具 ----------------

function positiveNumber(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function unique(list) {
  return [...new Set(list.filter(Boolean))];
}

function textWidth(text) {
  let width = 0;
  for (const ch of String(text)) {
    width += /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6]/.test(ch) ? 2 : 1;
  }
  return width;
}

function pad(text, width) {
  const value = String(text);
  return value + ' '.repeat(Math.max(0, width - textWidth(value)));
}

function rmb(value) {
  if (value == null || !Number.isFinite(Number(value))) return '—';
  const n = Number(value);
  const abs = Math.abs(n);
  if (abs === 0) return '0.00';
  if (abs >= 1) return n.toFixed(2);
  if (abs >= 0.01) return n.toFixed(4).replace(/0+$/, '').replace(/\.$/, '');
  return String(Number(n.toPrecision(3)));
}

function withMarkup(value, markup) {
  if (value == null || !Number.isFinite(Number(value))) return null;
  return Number((Number(value) * markup).toFixed(6));
}

function stripTags(html) {
  return String(html || '')
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .trim();
}

// ---------------- 网络 ----------------

async function fetchText(url, {key, timeoutMs = 30000} = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const headers = {Accept: 'application/json,text/html;q=0.9,*/*;q=0.8', 'User-Agent': 'upstream-model-pricing/1.0'};
    if (key) headers.Authorization = `Bearer ${key}`;
    const res = await fetch(url, {headers, signal: controller.signal});
    const text = await res.text();
    if (!res.ok) return {ok: false, status: res.status, url, error: `HTTP ${res.status}`};
    return {ok: true, status: res.status, url, text};
  } catch (error) {
    const reason = error && error.name === 'AbortError' ? 'timeout' : (error && (error.cause?.code || error.message)) || '网络错误';
    return {ok: false, url, error: String(reason)};
  } finally {
    clearTimeout(timer);
  }
}

async function fetchJson(url, options) {
  const r = await fetchText(url, options);
  if (!r.ok) return r;
  try {
    return {...r, json: JSON.parse(r.text)};
  } catch {
    return {...r, ok: false, error: '响应不是 JSON'};
  }
}

function readFixtureJson(dir, name) {
  const file = join(dir, name);
  if (!existsSync(file)) return {ok: false, error: `fixture 缺少 ${name}`};
  try {
    return {ok: true, json: JSON.parse(readFileSync(file, 'utf8')), url: `fixture://${name}`};
  } catch (error) {
    return {ok: false, error: `${name} 不是合法 JSON：${error.message}`};
  }
}

function readFixtureText(dir, name) {
  const file = join(dir, name);
  if (!existsSync(file)) return {ok: false, error: `fixture 缺少 ${name}`};
  return {ok: true, text: readFileSync(file, 'utf8'), url: `fixture://${name}`};
}

/**
 * 可选 fixture：没有这个文件就返回 null，由调用方标「未验证」。
 * 不能用 readFixtureJson 的失败态代替——「没给清单」和「清单里没有该模型」是两件事，
 * 混在一起会把所有模型误判成「未就绪」。
 */
function optionalFixtureJson(dir, name) {
  if (!existsSync(join(dir, name))) return null;
  return readFixtureJson(dir, name);
}

// ---------------- GRS 公开价格页解析 ----------------

const KIND_LABELS = {
  text: 'chat', 文本模型: 'chat',
  image: 'image', 图片模型: 'image',
  video: 'video', 视频模型: 'video',
};

const UNIT_LABELS = {
  'token pricing': 'per_million', 'token 计费': 'per_million',
  'per request': 'per_request', '按次计费': 'per_request',
  'per second': 'per_second', '按秒计费': 'per_second',
};

function unitFromSuffix(text) {
  const s = String(text || '').trim().toLowerCase();
  if (!s) return null;
  if (s.includes('/ m') || s.includes('/m') || s.includes('百万')) return 'per_million';
  if (s.includes('/ request') || s.includes('/ 次') || s.includes('/次')) return 'per_request';
  if (s.includes('/ sec') || s.includes('/ 秒') || s.includes('/秒')) return 'per_second';
  return null;
}

function priceRole(label) {
  const s = String(label || '').trim().toLowerCase();
  if (!s) return null;
  if (s.includes('input') || s.includes('输入')) return 'input';
  if (s.includes('output') || s.includes('输出')) return 'output';
  if (s.includes('cache') || s.includes('缓存')) return 'cache';
  return null;
}

/**
 * 解析 GRS 官网 /models 页面（Next.js SSR 的卡片结构）。
 * 卡片结构变化或页面改版时返回空结果的模型，由调用方标「价格未取到」，
 * 绝不按模型名或旧价格猜一个数字。
 */
export function parseGrsPricingHtml(html) {
  const source = String(html || '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<svg[\s\S]*?<\/svg>/gi, '');
  const models = [];
  const cardRe = /<article\b[\s\S]*?<\/article>/gi;
  let cardMatch;
  while ((cardMatch = cardRe.exec(source))) {
    const card = cardMatch[0];
    const idMatch = /<h4[^>]*>([\s\S]*?)<\/h4>/i.exec(card);
    const id = idMatch ? stripTags(idMatch[1]) : '';
    if (!id) continue;

    const kindMatch = /(?:>)(文本模型|图片模型|视频模型|Text|Image|Video)(?:<)/.exec(card);
    const kindLabel = kindMatch ? kindMatch[1] : '';
    const unitMatch = /(Token pricing|Token 计费|Per request|按次计费|Per second|按秒计费)/i.exec(card);
    const pageUnit = unitMatch ? UNIT_LABELS[unitMatch[1].toLowerCase()] || null : null;
    const maintenance = /Under Maintenance|该模型维护中|维护中/.test(card);
    const descriptionMatch = /<p class="mt-4[^"]*">([\s\S]*?)<\/p>/i.exec(card);
    const description = descriptionMatch ? stripTags(descriptionMatch[1]) : '';

    const prices = [];
    const priceWarnings = [];
    // 先收集全部价格位置，再用「上一个价格结束 → 下一个价格开始」的窗口取标签与 credits，
    // 避免固定 600 字符窗口把相邻档位的标签/credit 串到当前价格上。
    const matches = [...card.matchAll(/¥\s*([0-9][0-9.,]*)\s*(?:<span[^>]*>([^<]*)<\/span>)?/g)];
    for (const [index, priceMatch] of matches.entries()) {
      const cnyShown = Number(priceMatch[1].replace(/,/g, ''));
      const suffixUnit = unitFromSuffix(priceMatch[2]);
      const blockStart = index === 0 ? 0 : matches[index - 1].index + matches[index - 1][0].length;
      const blockEnd = index + 1 < matches.length
        ? matches[index + 1].index
        : Math.min(card.length, priceMatch.index + 320);
      const before = card.slice(blockStart, priceMatch.index);
      const labels = [...before.matchAll(/<div class="text-\[11px\] font-medium text-slate-500">([^<]+)<\/div>/g)];
      const label = labels.length ? stripTags(labels[labels.length - 1][1]) : '';
      const after = card.slice(priceMatch.index, blockEnd);
      const creditsMatch = /([0-9][0-9,]*)\s*(?:credits|积分)/i.exec(after);
      const credits = creditsMatch ? Number(creditsMatch[1].replace(/,/g, '')) : null;
      // 官方换算恒等式：¥ = credits / 20000；页面直标的 ¥ 用来交叉校验，缺 credits 时回退用它。
      const converted = credits && credits > 0 ? credits / 20000 : null;
      const cny = converted == null ? cnyShown : converted;
      let mismatch = null;
      if (converted != null && cnyShown > 0) {
        const diff = Math.abs(cnyShown - converted) / converted;
        if (diff > 0.01) {
          mismatch = {shown: cnyShown, converted: Number(converted.toFixed(6)), diff: Number(diff.toFixed(4))};
          priceWarnings.push(`页面¥${cnyShown} 与 credits 换算 ¥${converted.toFixed(4)} 偏差 ${(diff * 100).toFixed(1)}%`);
        }
      }
      prices.push({
        label,
        role: priceRole(label),
        unit: suffixUnit || pageUnit || 'per_million',
        credits,
        cny: Number(cny.toFixed(6)),
        mismatch,
      });
    }

    const rolePrice = (role) => prices.find((p) => p.role === role) || null;
    const input = rolePrice('input');
    const output = rolePrice('output');
    const cache = rolePrice('cache');
    const resolutions = prices.filter((p) => !p.role && p.label && p.label !== 'Price by resolution');
    const perRequest = prices.find((p) => p.unit === 'per_request') || null;
    const perSecond = prices.find((p) => p.unit === 'per_second') || null;

    models.push({
      id,
      kind: KIND_LABELS[kindLabel.toLowerCase()] || KIND_LABELS[kindLabel] || (perSecond ? 'video' : perRequest ? 'image' : 'chat'),
      kindLabel,
      maintenance,
      description,
      input: input ? input.cny : null,
      output: output ? output.cny : null,
      cache: cache ? cache.cny : null,
      perRequest: perRequest ? perRequest.cny : null,
      perSecond: perSecond ? perSecond.cny : null,
      resolutions,
      prices,
      priceWarnings,
    });
  }
  return models;
}

// ---------------- 平台数据装配 ----------------

function kindMatches(kind, wanted) {
  return wanted === 'all' || kind === wanted;
}

function familyMatches(family, families) {
  if (!families || !families.length) return true;
  return families.includes(family);
}

/**
 * 12AI 状态列：分组交集只说明「这个组开了」，/v1/models 才说明「真能调」。
 * 优先级：分组未覆盖 > 目录有价但接口不返回（未定价/未挂渠道）> 接口已确认 > 仅分组推断。
 */
function ai12StatusText(row) {
  if (row.accountAvailable === false) return '未开通';
  if (row.apiListed === false) return '未就绪(不在/v1/models)';
  if (row.apiListed === true) return '开通';
  if (row.accountAvailable === true) return '开通(未验API)';
  return '未知';
}

// 扩展模态标签由 model_catalog 提供；--help 路径不加载内核，所以运行时再赋值。
let billingExtraLabels = {};

function priceCells(row) {
  if (row.mode === 'per_second' || row.perSecond != null) {
    return {input: `¥${rmb(row.perSecond)}/秒`, output: '—', cache: '—'};
  }
  if (row.mode === 'per_call' || row.perCall != null) {
    return {input: `¥${rmb(row.perCall)}/次`, output: '—', cache: '—'};
  }
  return {input: `¥${rmb(row.input)}`, output: `¥${rmb(row.output)}`, cache: row.cacheRead == null ? '—' : `¥${rmb(row.cacheRead)}`};
}

function markupCells(row, markup) {
  if (row.mode === 'per_second' || row.perSecond != null) return `¥${rmb(withMarkup(row.perSecond, markup))}/秒`;
  if (row.mode === 'per_call' || row.perCall != null) return `¥${rmb(withMarkup(row.perCall, markup))}/次`;
  return `¥${rmb(withMarkup(row.input, markup))}/${rmb(withMarkup(row.output, markup))}`;
}

function sortRows(rows, familyOrder) {
  const rank = (family) => {
    const i = familyOrder.indexOf(family);
    return i === -1 ? familyOrder.length : i;
  };
  return rows.sort((a, b) => rank(a.family) - rank(b.family)
    || (b.generation || 0) - (a.generation || 0)
    || (a.input ?? Number.POSITIVE_INFINITY) - (b.input ?? Number.POSITIVE_INFINITY)
    || a.id.localeCompare(b.id));
}

function groupRowsByFamily(rows, familyOrder) {
  const buckets = new Map();
  for (const row of rows) {
    if (!buckets.has(row.family)) buckets.set(row.family, []);
    buckets.get(row.family).push(row);
  }
  const ordered = [...buckets.keys()].sort((a, b) => {
    const ia = familyOrder.indexOf(a);
    const ib = familyOrder.indexOf(b);
    if (ia !== -1 || ib !== -1) return (ia === -1 ? 999 : ia) - (ib === -1 ? 999 : ib);
    return String(a).localeCompare(String(b));
  });
  return ordered.map((family) => [family, sortRows(buckets.get(family), familyOrder)]);
}

function printTable(rows, {markup, noteFor}) {
  const headers = ['模型', '分组', '状态', '¥输入/M', '¥输出/M', '¥缓存读/M', '备注'];
  if (markup) headers.splice(3, 0, `×${markup} 含加成(¥)`);
  const widths = headers.map((h) => textWidth(h));
  const body = rows.map((row) => {
    const cells = priceCells(row);
    const values = [
      row.id,
      row.group || '—',
      row.provider === 'grs'
        ? (row.apiListed === null ? '未知(未验API)' : row.apiListed ? '在架' : 'API未列')
        : ai12StatusText(row),
      cells.input,
      cells.output,
      cells.cache,
      noteFor(row),
    ];
    if (markup) values.splice(3, 0, markupCells(row, markup));
    return values;
  });
  for (const values of body) {
    values.forEach((v, i) => { widths[i] = Math.max(widths[i], textWidth(v)); });
  }
  const line = (values) => values.map((v, i) => (i === values.length - 1 ? String(v) : pad(v, widths[i]))).join('  ');
  console.log(line(headers));
  for (const values of body) console.log(line(values));
}

async function loadAi12({fixtureDir, timeoutMs}) {
  if (fixtureDir) {
    const pricing = readFixtureJson(fixtureDir, 'ai12-pricing.json');
    const status = readFixtureJson(fixtureDir, 'ai12-status.json');
    // /v1/models 清单是可选 fixture：没给就只跳过可达性校验，不把「没验」当成「未就绪」。
    const models = optionalFixtureJson(fixtureDir, 'ai12-models.json');
    return {
      pricing,
      status,
      models,
      baseUrl: `fixture://${fixtureDir}`,
      pricingUrl: 'fixture://ai12-pricing.json',
      modelsUrl: 'fixture://ai12-models.json',
    };
  }
  const {PLATFORMS} = await import('../../../tools/lib/platform.mjs');
  const {getConfig} = await import('../../../tools/lib/config.mjs');
  const {resolveProviderKey} = await import('../../../tools/lib/provider_keys.mjs');
  const base = getConfig('endpoints.ai12.base-url', {fallback: PLATFORMS.ai12.baseUrl()});
  const direct = getConfig('endpoints.ai12.direct-base-url', {fallback: PLATFORMS.ai12.directBaseUrl});
  const bases = unique([base, direct]);
  const key = resolveProviderKey('twelveai');
  let pricing = null;
  let status = null;
  let models = null;
  for (const candidate of bases) {
    pricing = await fetchJson(`${candidate}/api/pricing`, {key, timeoutMs});
    if (pricing.ok) {
      status = await fetchJson(`${candidate}/api/status`, {key, timeoutMs});
      // 带 API 密钥的 /v1/models 才是令牌真实可调用集合；匿名拉不到（也不会去猜）。
      models = key
        ? await fetchJson(`${candidate}/v1/models`, {key, timeoutMs})
        : {ok: false, error: '未配置 12AI 密钥，跳过 /v1/models（无法校验真实可调用集合）'};
      return {pricing, status, models, baseUrl: candidate, pricingUrl: `${candidate}/api/pricing`, modelsUrl: `${candidate}/v1/models`};
    }
  }
  return {
    pricing: pricing || {ok: false, error: '未尝试任何 12AI 地址'},
    status,
    models: null,
    baseUrl: bases[0] || '',
    pricingUrl: `${bases[0] || ''}/api/pricing`,
    modelsUrl: `${bases[0] || ''}/v1/models`,
  };
}

/**
 * API 密钥（推理令牌）的两个零成本只读端点。
 * 这类令牌访问 /api/user/self 会 401，但这两个端点是专门对 API 密钥开放的：
 *   GET /api/usage/token/             → name / unlimited_quota / total_used（quota 单位）/ expires_at
 *   GET /v1/dashboard/billing/usage   → total_usage（美分，精度到 0.000001 元）
 * 两者互相校验：total_used / quota_per_unit 与 total_usage / 100 应相等。
 */
async function loadAi12TokenInfo({fixtureDir, timeoutMs, baseUrl}) {
  if (fixtureDir) {
    return {
      usage: optionalFixtureJson(fixtureDir, 'ai12-token-usage.json'),
      billing: optionalFixtureJson(fixtureDir, 'ai12-billing-usage.json'),
    };
  }
  const {PLATFORMS} = await import('../../../tools/lib/platform.mjs');
  const {getConfig} = await import('../../../tools/lib/config.mjs');
  const {resolveProviderKey} = await import('../../../tools/lib/provider_keys.mjs');
  const key = resolveProviderKey('twelveai');
  if (!key) return {usage: {ok: false, error: '未配置 12AI 密钥'}, billing: {ok: false, error: '未配置 12AI 密钥'}};
  const base = baseUrl || getConfig('endpoints.ai12.base-url', {fallback: PLATFORMS.ai12.baseUrl()});
  return {
    usage: await fetchJson(`${base}/api/usage/token/`, {key, timeoutMs}),
    billing: await fetchJson(`${base}/v1/dashboard/billing/usage`, {key, timeoutMs}),
  };
}

async function loadGrs({fixtureDir, timeoutMs}) {
  if (fixtureDir) {
    const models = readFixtureJson(fixtureDir, 'grs-models.json');
    const page = readFixtureText(fixtureDir, 'grs-models.html');
    return {models, page, modelsUrl: 'fixture://grs-models.json', pageUrl: 'fixture://grs-models.html'};
  }
  const {PLATFORMS} = await import('../../../tools/lib/platform.mjs');
  const {getConfig} = await import('../../../tools/lib/config.mjs');
  const {resolveProviderKey} = await import('../../../tools/lib/provider_keys.mjs');
  const base = getConfig('endpoints.grs.base-url', {fallback: PLATFORMS.grs.baseUrl()});
  const web = getConfig('endpoints.grs.web-url', {fallback: PLATFORMS.grs.webUrl()});
  const mirror = getConfig('endpoints.grs.mirror-web-url', {fallback: PLATFORMS.grs.mirrorWebUrl()});
  const key = resolveProviderKey('grs');
  const models = key
    ? await fetchJson(`${base}/v1/models`, {key, timeoutMs})
    : {ok: false, error: '未配置 GRS 密钥，跳过 /v1/models'};

  const pageUrls = [];
  for (const origin of [web, mirror]) {
    try {
      pageUrls.push(`${new URL(origin).origin}/models`);
    } catch {
      // 配置里的地址不是合法 URL 时不参与回退，交由下一个候选
    }
  }
  const candidates = unique(pageUrls);
  let page = null;
  for (const url of candidates) {
    page = await fetchText(url, {timeoutMs: Math.max(timeoutMs, 30000)});
    if (page.ok) return {models, page, modelsUrl: `${base}/v1/models`, pageUrl: url};
  }
  return {models, page: page || {ok: false, error: '没有可用的公开价格页地址'}, modelsUrl: `${base}/v1/models`, pageUrl: candidates[0] || ''};
}

function assembleAi12(pricing, status, args, mod, apiModels = null) {
  if (!pricing.ok) return {ok: false, error: pricing.error || '12AI 价格目录不可用', models: []};
  const data = Array.isArray(pricing.json.data) ? pricing.json.data : [];
  const accountGroups = Array.isArray(pricing.json.auto_groups) ? pricing.json.auto_groups.map(String) : [];
  // 带 API 密钥的 /v1/models：令牌真实可调用集合。拉不到就是 null（未知），不能当成空集合，
  // 否则所有模型都会被误标「未就绪」。HTTP 200 但 {"data": null} / [] 同属接口异常：
  // 必须要求合法数组且 ids.length > 0 才算验证成功。
  const apiIds = mod.modelIdsFrom(apiModels && apiModels.ok ? apiModels.json : null);
  const apiOk = Boolean(apiModels && apiModels.ok && apiIds.length > 0);
  const apiError = apiOk
    ? null
    : (apiModels && apiModels.ok
      ? '返回空或畸形的模型列表（视为接口异常，本轮不做交叉校验）'
      : (apiModels?.error || '未拉取'));
  const apiSet = new Set(apiIds);
  const groupRatio = pricing.json.group_ratio && typeof pricing.json.group_ratio === 'object' ? pricing.json.group_ratio : {};
  const modelDiscounts = pricing.json.model_discounts && typeof pricing.json.model_discounts === 'object' ? pricing.json.model_discounts : {};
  const usableGroup = pricing.json.usable_group && typeof pricing.json.usable_group === 'object' ? pricing.json.usable_group : {};
  const quotaPerUnit = (status && status.ok ? positiveNumber(status.json?.data?.quota_per_unit, 500000) : 500000) || 500000;
  const usdExchangeRate = (status && status.ok ? positiveNumber(status.json?.data?.usd_exchange_rate, 1) : 1) || 1;
  // 显式 --group 必须能对上一个真实分组：顶层倍率、平台可用分组表、模型级倍率任一处出现都算已知。
  // 对不上时不能静默按 ×1 算出一个「看起来正常」的价，要在表头与行内明确告警。
  const knownGroups = new Set(Object.keys(groupRatio));
  for (const key of Object.keys(usableGroup)) knownGroups.add(key);
  for (const raw of data) {
    if (raw.group_ratio && typeof raw.group_ratio === 'object') {
      for (const key of Object.keys(raw.group_ratio)) knownGroups.add(key);
    }
  }
  const groupUnknown = Boolean(args.group) && !knownGroups.has(args.group);
  const ctx = {group: args.group, accountGroups, groupRatio, modelDiscounts, quotaPerUnit, usdExchangeRate};

  const rows = [];
  for (const raw of data) {
    const model = mod.normalizePricingRow(raw);
    const kind = mod.kindOfPriced(model.id, model.outputModalities);
    const family = mod.familyOfAny(model.id);
    if (!kindMatches(kind, args.kind) || !familyMatches(family, args.families)) continue;
    const apiListed = apiOk ? apiSet.has(model.id) : null;
    // apiListed 要参与分组判定：单分组密钥的组不在自动路由表里时，接口是「能调」的唯一证据。
    const price = mod.computeAi12Price(model, {...ctx, apiListed});
    // 致命陷阱：/api/pricing 里 enable_groups 与 auto_groups 有交集，看着「开通」，
    // 但管理员没定价或没挂渠道时 /v1/models 不会返回它，调用直接 400 model_price_error。
    const notReady = Boolean(apiOk && price.accountAvailable !== false && !apiListed);
    const noteParts = [];
    if (groupUnknown) {
      noteParts.push(`未知分组 ${args.group}（顶层倍率 / usable_group / 模型级 group_ratio 均未登记），按 ×1 计算，结果仅供参考`);
    } else if (price.note) {
      noteParts.push(price.note);
    }
    if (notReady) {
      noteParts.push('/api/pricing 有目录但 /v1/models 未列出：管理员未定价或未挂渠道，调用会被拒（实测未定价回 400 model_price_error: has not been priced by the administrator yet）');
    }
    rows.push({
      provider: 'ai12',
      id: model.id,
      displayName: model.displayName,
      family,
      kind,
      generation: mod.generationOf(model.id),
      quotaType: model.quotaType,
      vision: /image/i.test(model.inputModalities),
      contextLength: model.contextLength,
      maxOutputTokens: model.maxOutputTokens,
      releasedAt: model.releasedAt,
      enableGroups: model.enableGroups,
      mode: price.mode,
      unit: price.mode === 'per_call' ? 'per_call' : 'per_million',
      input: price.input,
      output: price.output,
      cacheRead: price.cacheRead,
      cacheWrite: price.cacheWrite,
      cacheWrite1h: price.cacheWrite1h,
      cacheWrite12h: price.cacheWrite12h,
      perCall: price.perCall,
      tiers: price.tiers,
      extras: price.extras || null,
      group: price.group,
      groupFactor: price.groupFactor,
      groupSource: price.groupSource,
      groupAlternatives: price.alternatives,
      accountAvailable: price.accountAvailable,
      apiListed,
      notReady,
      groupUnknown,
      note: noteParts.join('；'),
    });
  }

  return {
    ok: true,
    models: rows,
    apiOk,
    apiCount: apiIds.length,
    apiUrl: apiModels && apiModels.url ? apiModels.url : null,
    apiError,
    notReadyCount: rows.filter((r) => r.notReady).length,
    accountGroups,
    groupRatio,
    groupUnknown,
    knownGroupCount: knownGroups.size,
    usableGroup,
    quotaPerUnit,
    usdExchangeRate,
    pricingVersion: pricing.json.pricing_version || null,
    status: status && status.ok
      ? {
        ok: true,
        quotaPerUnit,
        usdExchangeRate,
        price: positiveNumber(status.json?.data?.price, null),
        version: status.json?.data?.version || null,
      }
      : {ok: false, error: status?.error || '未取到 /api/status'},
  };
}

/**
 * 令牌名称脱敏：只保留首字符 + 固定掩码。
 * 目的是「够确认是不是这把令牌」，同时不把用户自定义标签（往往含账号/用途线索）原样写进输出。
 */
function maskTokenName(name) {
  const chars = [...String(name || '').trim()];
  if (!chars.length) return null;
  // 固定三位掩码、不报字数：字数本身也是可识别信息。
  return `${chars[0]}***`;
}

/**
 * 令牌级累计账单。两个端点口径不同：
 *   /api/usage/token/ 的 total_used 是内部 quota 单位，÷ quota_per_unit(500000) = 人民币元；
 *   /v1/dashboard/billing/usage 的 total_usage 是美分，÷ 100 = 人民币元（含小数点后 6 位精度）。
 * 两者应相等，不等就说明有统计延迟或口径差异；逐次对账用后者（精度够到 ¥0.000001）。
 */
function assembleTokenInfo(loaded, {quotaPerUnit = 500000} = {}) {
  const usageJson = loaded.usage && loaded.usage.ok ? loaded.usage.json : null;
  const usageData = usageJson && typeof usageJson.data === 'object' ? usageJson.data : null;
  const billingJson = loaded.billing && loaded.billing.ok ? loaded.billing.json : null;
  const quotaUnit = Number(quotaPerUnit) > 0 ? Number(quotaPerUnit) : 500000;
  const numberOf = (value) => (value != null && Number.isFinite(Number(value)) ? Number(value) : null);

  const totalUsedQuota = usageData ? numberOf(usageData.total_used) : null;
  const totalAvailableQuota = usageData ? numberOf(usageData.total_available) : null;
  const cnyUsedByQuota = totalUsedQuota == null ? null : Number((totalUsedQuota / quotaUnit).toFixed(6));
  const billingCents = billingJson ? numberOf(billingJson.total_usage) : null;
  const cnyUsedByBilling = billingCents == null ? null : Number((billingCents / 100).toFixed(6));
  const expiresAt = usageData ? numberOf(usageData.expires_at) : null;

  const consistent = cnyUsedByQuota != null && cnyUsedByBilling != null
    ? Math.abs(cnyUsedByQuota - cnyUsedByBilling) <= Math.max(0.01, Math.abs(cnyUsedByQuota) * 0.001)
    : null;

  return {
    ok: Boolean(usageData || billingJson),
    name: usageData ? maskTokenName(usageData.name) : null,
    unlimitedQuota: usageData ? Boolean(usageData.unlimited_quota) : null,
    expiresAt,
    quotaPerUnit: quotaUnit,
    totalUsedQuota,
    totalAvailableQuota,
    cnyUsedByQuota,
    billingCents,
    cnyUsedByBilling,
    consistent,
    usageError: loaded.usage && !loaded.usage.ok ? (loaded.usage.error || '未取到') : null,
    billingError: loaded.billing && !loaded.billing.ok ? (loaded.billing.error || '未取到') : null,
  };
}

function assembleGrs(grs, args, mod) {
  const pageModels = grs.page && grs.page.ok ? parseGrsPricingHtml(grs.page.text) : [];
  const pageById = new Map(pageModels.map((m) => [m.id, m]));
  // 空数组或畸形结构一律当成接口异常：否则公开价格页上的模型会被整批标成「API未列」。
  const apiIds = mod.modelIdsFrom(grs.models && grs.models.ok ? grs.models.json : null);
  const apiOk = Boolean(grs.models && grs.models.ok && apiIds.length > 0);
  const apiSet = new Set(apiIds);
  const ids = unique([...apiIds, ...pageModels.map((m) => m.id)]);

  const rows = [];
  for (const id of ids) {
    const page = pageById.get(id) || null;
    const kind = page ? page.kind : mod.kindOfPriced(id);
    const family = mod.familyOfAny(id);
    if (!kindMatches(kind, args.kind) || !familyMatches(family, args.families)) continue;
    const missing = !page;
    rows.push({
      provider: 'grs',
      id,
      family,
      kind,
      generation: mod.generationOf(id),
      mode: page ? (page.perSecond != null ? 'per_second' : page.perRequest != null ? 'per_call' : 'token') : null,
      unit: page ? (page.perSecond != null ? 'per_second' : page.perRequest != null ? 'per_call' : 'per_million') : null,
      input: page ? page.input : null,
      output: page ? page.output : null,
      cacheRead: page ? page.cache : null,
      perSecond: page ? page.perSecond : null,
      perCall: page ? page.perRequest : null,
      resolutions: page ? page.resolutions : [],
      // /v1/models 没拉到 ≠ 模型不在架：apiListed 置 null（未知），由展示层标「未知（未验 API）」。
      accountAvailable: apiOk ? apiSet.has(id) : null,
      apiListed: apiOk ? apiSet.has(id) : null,
      maintenance: page ? page.maintenance : false,
      priceMissing: missing,
      priceWarnings: page ? page.priceWarnings : [],
      note: missing ? '价格未取到' : '',
    });
  }

  return {
    ok: Boolean(grs.page?.ok || (grs.models && grs.models.ok)),
    models: rows,
    apiOk,
    apiError: apiOk
      ? null
      : (grs.models && grs.models.ok ? '返回空或畸形的模型列表（视为接口异常）' : (grs.models?.error || '未拉取')),
    pageOk: Boolean(grs.page && grs.page.ok),
    pageError: grs.page && grs.page.ok ? null : (grs.page?.error || '未拉取'),
    pageCount: pageModels.length,
    apiCount: apiIds.length,
    pageUrl: grs.pageUrl,
    apiUrl: grs.modelsUrl,
  };
}

// ---------------- 探活 ----------------

async function runProbes(rows, {timeoutMs = 60000, limit = 20} = {}) {
  const {PLATFORMS} = await import('../../../tools/lib/platform.mjs');
  const {getConfig} = await import('../../../tools/lib/config.mjs');
  const {resolveProviderKey} = await import('../../../tools/lib/provider_keys.mjs');
  const ai12Base = getConfig('endpoints.ai12.base-url', {fallback: PLATFORMS.ai12.baseUrl()});
  const ai12Direct = getConfig('endpoints.ai12.direct-base-url', {fallback: PLATFORMS.ai12.directBaseUrl});
  const grsBase = getConfig('endpoints.grs.base-url', {fallback: PLATFORMS.grs.baseUrl()});
  const endpoints = {
    // 主基址网络错误（CDN 抽风）时，12AI 自动回退直连端点；HTTP 状态错误不回退，避免掩盖真实 4xx。
    ai12: {urls: unique([ai12Base, ai12Direct]).map((base) => `${base}/v1/chat/completions`), key: resolveProviderKey('twelveai')},
    grs: {urls: [`${grsBase}/v1/chat/completions`], key: resolveProviderKey('grs')},
  };

  const candidates = rows.filter((row) => row.kind === 'chat');
  const queued = candidates.filter((row) => row.accountAvailable !== false);
  const selected = queued.slice(0, limit);
  const skipped = candidates.length - selected.length;
  if (skipped > 0) console.error(`[探活] 候选 ${candidates.length} 个，本次只探活前 ${selected.length} 个（--probe-limit ${limit}，未开通/超出上限 ${skipped} 个）`);

  const results = [];
  let attempted = 0;
  for (const row of selected) {
    const target = endpoints[row.provider];
    if (!target || !target.key) {
      results.push({id: row.id, provider: row.provider, skipped: '缺少密钥'});
      console.error(`[探活] ${row.id}@${row.provider} 跳过：缺少密钥`);
      continue;
    }
    const body = {
      model: row.id,
      messages: [{role: 'user', content: 'ping'}],
      stream: false,
      // 部分 GPT 系模型要求 max_tokens >= 16，低于会被网关以 400 拒绝；探活固定用最小值。
      max_tokens: 16,
    };
    attempted += 1;
    const startedAt = Date.now();
    let status = null;
    let ok = false;
    let error = null;
    let res = null;
    let lastError = null;
    for (const [index, url] of target.urls.entries()) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        res = await fetch(url, {
          method: 'POST',
          headers: {'Content-Type': 'application/json', Authorization: `Bearer ${target.key}`},
          body: JSON.stringify(body),
          signal: controller.signal,
        });
        break;
      } catch (err) {
        lastError = err;
        res = null;
        // 仅网络层错误回退下一个基址；已经拿到 HTTP 响应的情况不重试。
        if (index < target.urls.length - 1) continue;
      } finally {
        clearTimeout(timer);
      }
    }
    if (!res) {
      error = lastError && lastError.name === 'AbortError'
        ? 'timeout'
        : String(lastError && (lastError.cause?.code || lastError.message) || lastError);
    } else {
      status = res.status;
      ok = res.ok;
      try {
        const text = await res.text();
        if (!ok) error = String(text || '').replace(/\s+/g, ' ').slice(0, 200);
      } catch (err) {
        error = String(err && err.message || err);
      }
    }
    const elapsedMs = Date.now() - startedAt;
    results.push({id: row.id, provider: row.provider, status, ok, elapsedMs, error});
    console.error(`[探活] ${row.id}@${row.provider} HTTP ${status ?? '—'} ${(elapsedMs / 1000).toFixed(1)}s ${ok ? '✓' : `✗ ${error || ''}`}`);
  }
  return {results, attempted, skipped, candidates: candidates.length, limit};
}

// ---------------- 输出 ----------------

const FAMILY_ORDER = ['gpt', 'gemini', 'claude', 'deepseek'];

function noteOf(row, {withMarkupNote = ''} = {}) {
  const parts = [];
  if (row.provider === 'ai12' && row.accountAvailable === false) parts.push('本账号未开通该分组');
  if (row.provider === 'ai12' && row.groupAlternatives && row.groupAlternatives.length) {
    parts.push(`其他可选组 ${row.groupAlternatives.join('/')}`);
  }
  if (row.note) parts.push(row.note);
  if (row.mode === 'per_call' || row.mode === 'per_second') parts.push(row.mode === 'per_call' ? '按次' : '按秒');
  if (row.cacheWrite != null) parts.push(`缓存写 ¥${rmb(row.cacheWrite)}/M`);
  for (const [key, value] of Object.entries(row.extras || {})) {
    parts.push(`${billingExtraLabels[key] || key}(${key}) ¥${rmb(value)}/M`);
  }
  if (row.resolutions && row.resolutions.length) {
    parts.push(row.resolutions.map((r) => `${r.label} ¥${rmb(r.cny)}/秒`).join('；'));
  }
  if (row.provider === 'grs') {
    if (row.apiListed === false) parts.push('不在 /v1/models');
    if (row.maintenance) parts.push('维护中');
    if (row.priceMissing) parts.push('价格未取到');
  }
  for (const warning of row.priceWarnings || []) parts.push(`价格异常：${warning}`);
  if (withMarkupNote) parts.push(withMarkupNote);
  return parts.length ? parts.join('；') : '—';
}

/**
 * 令牌信息块：零推理、零成本，只读两个对 API 密钥开放的端点。
 * 「账单差值验真法」写在这里，是因为它比任何算价公式都硬——公式可能读错字段，
 * 扣费差值是平台自己算出来的结果。
 */
function printTokenInfoBlock(info) {
  console.log('--- 当前 API 密钥（推理令牌，零推理只读） ---');
  if (!info.ok) {
    console.log(`未取到：${info.usageError || info.billingError || '两个端点都不可用'}`);
    console.log('提示：/api/usage/token/ 与 /v1/dashboard/billing/usage 只对 API 密钥开放；这类令牌访问 /api/user/self 会 401，属正常，不是密钥失效。');
    return;
  }
  const quotaText = info.unlimitedQuota == null ? '未知' : info.unlimitedQuota ? '无限额度' : '有限额度';
  const expiryText = info.expiresAt && info.expiresAt > 0
    ? new Date(info.expiresAt * 1000).toLocaleString('zh-CN', {hour12: false})
    : '永不过期/未设置';
  console.log(`令牌: ${info.name || '（未返回名称）'}　${quotaText}　有效期: ${expiryText}`);
  if (info.cnyUsedByQuota != null) {
    console.log(`累计已用: ¥${info.cnyUsedByQuota.toFixed(2)}（/api/usage/token/ total_used=${info.totalUsedQuota} ÷ quota_per_unit ${info.quotaPerUnit}）`);
  } else {
    console.log(`累计已用: 未取到 /api/usage/token/（${info.usageError || '—'}）`);
  }
  if (info.cnyUsedByBilling != null) {
    console.log(`累计已用（交叉校验）: ¥${info.cnyUsedByBilling.toFixed(6)}（/v1/dashboard/billing/usage total_usage=${info.billingCents} ÷ 100）`);
  } else {
    console.log(`累计已用（交叉校验）: 未取到 /v1/dashboard/billing/usage（${info.billingError || '—'}）`);
  }
  if (info.consistent === false) {
    console.log('警告: 两个端点的累计金额不一致（统计延迟或计费口径差异）；逐次对账以 /v1/dashboard/billing/usage 为准。');
  } else if (info.consistent === true) {
    console.log('两源一致：quota 口径（÷500000）与美分口径（÷100）换算结果相同。');
  }
  console.log('账单差值验真法: 读 before=total_usage → 发一次已知 token 数的请求 → 读 after=total_usage，(after-before)/100 就是本次真实扣费（精确到 ¥0.000001），可直接验分组折扣与缓存计费公式。');
  console.log('本段不打印任何密钥字符，令牌名称已脱敏。');
}

function printAi12Section(ai12, args, tokenInfo) {
  console.log('=== 12AI 实时目录（New-API 引擎） ===');
  console.log(`价格目录: ${ai12.pricingUrl}（${ai12.ok ? `HTTP 200，${ai12.total} 个模型` : `失败：${ai12.error}`}）`);
  if (ai12.status && ai12.status.ok) {
    console.log(`状态接口: quota_per_unit=${ai12.status.quotaPerUnit}，usd_exchange_rate=${ai12.status.usdExchangeRate}，price=${ai12.status.price ?? '—'}`);
  } else {
    console.log(`状态接口: 未取到（${ai12.status ? ai12.status.error : '—'}），默认按 quota_per_unit=500000、usd_exchange_rate=1 折算`);
  }
  if (ai12.pricingVersion) console.log(`定价版本: ${ai12.pricingVersion}`);
  console.log(`auto_groups: ${ai12.accountGroups.length ? ai12.accountGroups.join(' / ') : '（无密钥或未返回，按 --group 出参考价）'}`);
  console.log('分组语义: 控制台建 Key 不选分组 = 默认分组，服务端绑定的是 auto；调用时按上面 auto_groups 顺序命中第一个包含该模型的厂商池并按该组扣费（GPT→openai-mix ×0.6；轮询表里没有 openai-official-discount，所以命不中 ×2.5）。现行计费池全部按厂商划分，已无独立 default 池。单分组密钥不在轮询表里时，以带密钥的 /v1/models 为准，按该分组折算并在备注注明。');
  console.log('接口边界: 上面的 auto_groups 是站点全局轮询顺序，匿名与带 API 密钥请求返回完全相同，接口本身分不出单分组令牌与 auto 令牌；令牌真实可调用集合只看带 API 密钥的 /v1/models。');
  if (ai12.apiOk) {
    console.log(`令牌可调用集合: ${ai12.apiUrl || '/v1/models'}（HTTP 200，${ai12.apiCount} 个 id；已用它二次交叉过滤「目录有价但未就绪」的模型，命中 ${ai12.notReadyCount} 个）`);
  } else {
    console.log(`令牌可调用集合: 未验证（${ai12.apiError || '未取到 /v1/models'}）；状态列只能按分组交集推断，标「开通(未验API)」`);
  }
  console.log(`币种: 充 ¥1 得 $1 额度（1 元人民币兑 1 美元站内额度），所以模型页 USD / CNY / 充值价 三档 1:1 同值属正常，不是漏乘 7.3。`);
  console.log(`口径: ¥ = USD × ${ai12.usdExchangeRate}（usd_exchange_rate）；token 价 = 基础 USD/百万 × 分组倍率 × 汇率；按次 = model_price × 分组倍率 × 汇率`);
  if (args.group) console.log(`分组覆盖: --group ${args.group}`);
  if (ai12.groupUnknown) console.log(`警告: --group ${args.group} 未在顶层 group_ratio / usable_group / 模型级 group_ratio 中登记，已按 ×1 计算，结果仅供参考`);
  if (tokenInfo) printTokenInfoBlock(tokenInfo);
  if (!ai12.ok) {
    console.log('');
    return;
  }
  const groups = groupRowsByFamily(ai12.models, FAMILY_ORDER);
  if (!groups.length) {
    console.log(`\n没有匹配 kind=${args.kind}${args.families ? ` family=${args.families.join(',')}` : ''} 的模型`);
    console.log('');
    return;
  }
  for (const [family, rows] of groups) {
    console.log(`\n[${family}] ${rows.length} 个`);
    printTable(rows, {markup: args.markup, noteFor: (row) => noteOf(row)});
  }
  console.log('');
}

function printGrsSection(grs, args) {
  console.log('=== GRS 实时目录与公开价格页 ===');
  console.log(`API 目录: ${grs.apiUrl}（${grs.apiOk ? `HTTP 200，${grs.apiCount} 个 id` : `失败：${grs.apiError}`}）`);
  console.log(`公开价格页: ${grs.pageUrl}（${grs.pageOk ? `HTTP 200，${grs.pageCount} 个模型` : `失败：${grs.pageError}`}）`);
  console.log('换算: ¥ = credits / 20000（文本 ¥/百万 token、图像 ¥/次、视频 ¥/秒）');
  console.log('');
  if (!grs.models.length) {
    console.log(`没有匹配 kind=${args.kind}${args.families ? ` family=${args.families.join(',')}` : ''} 的模型`);
    console.log('');
    return;
  }
  for (const [family, rows] of groupRowsByFamily(grs.models, FAMILY_ORDER)) {
    console.log(`[${family}] ${rows.length} 个`);
    printTable(rows, {markup: args.markup, noteFor: (row) => noteOf(row)});
    console.log('');
  }
}

// ---------------- 入口 ----------------

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(USAGE);
    return;
  }

  const mod = await import('../../../tools/lib/model_catalog.mjs');
  billingExtraLabels = mod.BILLING_EXTRA_LABELS || {};
  const timeoutMs = 20000;
  const result = {generatedAt: new Date().toISOString(), filters: {
    provider: args.provider, kind: args.kind, family: args.families, group: args.group, markup: args.markup, probe: args.probe, probeLimit: args.probeLimit,
  }};

  let ai12 = null;
  let grs = null;
  let tokenInfo = null;

  if (args.provider === 'all' || args.provider === 'ai12') {
    const loaded = await loadAi12({fixtureDir: args.fixtureDir, timeoutMs});
    ai12 = assembleAi12(loaded.pricing, loaded.status, args, mod, loaded.models);
    ai12.pricingUrl = loaded.pricingUrl || ai12.pricingUrl;
    ai12.apiUrl = ai12.apiUrl || loaded.modelsUrl || null;
    ai12.total = loaded.pricing?.ok ? (loaded.pricing.json.data || []).length : 0;
    ai12.status = ai12.status || {ok: false};
    if (!ai12.ok) console.error(`[12AI] 拉取失败：${ai12.error}`);
  }

  if (args.tokenInfo && args.provider === 'grs') {
    console.error('[令牌信息] --token-info 只针对 12AI 的 API 密钥，本次 --provider grs 已跳过');
  } else if (args.tokenInfo) {
    const loaded = await loadAi12TokenInfo({fixtureDir: args.fixtureDir, timeoutMs, baseUrl: ai12?.baseUrl});
    tokenInfo = assembleTokenInfo(loaded, {quotaPerUnit: ai12?.quotaPerUnit || 500000});
    if (!tokenInfo.ok) console.error(`[令牌信息] 未取到：${tokenInfo.usageError || tokenInfo.billingError || '两个端点都不可用'}`);
  }
  if (ai12) ai12.tokenInfo = tokenInfo;

  if (args.provider === 'all' || args.provider === 'grs') {
    const loaded = await loadGrs({fixtureDir: args.fixtureDir, timeoutMs});
    grs = assembleGrs(loaded, args, mod);
    if (!grs.apiOk) console.error(`[GRS] /v1/models 拉取失败：${grs.apiError}`);
    if (!grs.pageOk) console.error(`[GRS] 公开价格页拉取失败：${grs.pageError}；在架状态保留、价格标「价格未取到」`);
  }

  const anyOk = Boolean(ai12 && ai12.ok) || Boolean(grs && grs.ok) || Boolean(tokenInfo && tokenInfo.ok);
  if (!anyOk) {
    console.error('错误：两个平台都没有拉到任何目录数据，已停止（不输出空表、不编造价格）');
    process.exit(1);
  }

  if (args.probe && args.fixtureDir) {
    console.error('[探活] --fixture-dir 是离线模式，跳过真调探活（离线测试不发起推理请求）');
  }
  const probeRun = args.probe && !args.fixtureDir
    ? await runProbes([...(ai12?.models || []), ...(grs?.models || [])], {timeoutMs: 60000, limit: args.probeLimit})
    : null;
  const probes = probeRun ? probeRun.results : [];

  if (args.json) {
    process.stdout.write(`${JSON.stringify({
      generatedAt: result.generatedAt,
      filters: result.filters,
      ai12: ai12 ? {...ai12, models: ai12.models} : {ok: false, skipped: true},
      grs: grs ? {...grs, models: grs.models} : {ok: false, skipped: true},
      probes,
      probeSummary: probeRun
        ? {attempted: probeRun.attempted, skipped: probeRun.skipped, candidates: probeRun.candidates, limit: probeRun.limit}
        : null,
    }, null, 2)}\n`);
    return;
  }

  console.log(`上游实时目录与人民币计价 · ${new Date().toLocaleString('zh-CN', {hour12: false})}`);
  console.log('');
  if (ai12) printAi12Section(ai12, args, tokenInfo);
  if (grs) printGrsSection(grs, args);
  if (args.probe && !args.fixtureDir) {
    console.log(`探活完成：实际发出 ${probeRun.attempted} 条最小 chat 请求（max_tokens=16），候选 ${probeRun.candidates} 个，未发/跳过 ${probeRun.skipped} 个（--probe-limit ${probeRun.limit}）。`);
  }
  else {
    console.log(`提示：本轮只拉目录${args.tokenInfo ? '与令牌账单' : '与价格'}，没有发起任何推理请求；要排除假在架/慢通道/维护中，追加 --probe。`);
  }
}

main().catch((error) => {
  console.error(`错误：${error && error.message ? error.message : error}`);
  process.exit(1);
});
