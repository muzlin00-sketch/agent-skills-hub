#!/usr/bin/env node
/**
 * 离线回归：上游目录人民币计价（12AI + GRS）。
 *
 * 全部走 --fixture-dir，不联网、不读真实凭据、不发推理请求；断言对着真实算价口径：
 * 1) tiered_expr：gpt-5.6-sol 的 model_ratio=37.5 是陷阱，正确价是 p*5 / c*30 再乘 openai-mix 0.6
 *    → ¥3.00 / ¥18.00；只读 model_ratio 会算成 ¥75 / ¥225；
 * 2) 模型级 group_ratio 优先：gpt-6-luna 的 openai-mix=3 已内含促销，不能再乘顶层 0.6 或折扣 0.5；
 *    gemini-3.8-flash 的 google-mix=0.5 同理，不能平方成 0.25；
 * 3) 普通倍率：model_ratio × (1e6/500000) × 分组倍率；缓存读写按 ratio 派生；
 * 4) 按次计费：quota_type=1 → model_price × 分组倍率；
 * 5) 分组未开通：enable_groups 与 auto_groups 无交集 → accountAvailable=false、不出价；
 * 6) GRS 公开价格页：credits / 20000 = ¥（文本 ¥/百万、图像 ¥/次、视频 ¥/秒），维护中单独标记；
 * 7) /v1/models 二次交叉过滤：分组交集非空但管理员未定价/未挂渠道的模型必须标「未就绪」，
 *    不能因为 enable_groups ∩ auto_groups 非空就当成开通（gpt-6.1-terra 就是这种假开通）；
 * 8) --token-info：脱敏令牌名称（只留首字符、不报字数）、无限额度、累计已用人民币（quota 与美分双源一致）；
 * 9) 空/畸形 /v1/models：必须按接口异常降级（apiOk=false、apiListed=null），不能把整站标成未就绪；
 * 10) 单分组密钥：组不在 auto_groups 但接口确认可调时，按该分组折算参考价并注明来源，不判未开通；
 * 11) 内核层：modelIdsFrom 的畸形容错、effectiveGroupOf 的单分组回退、selectModel/formatCatalog 跳过未就绪条目；
 * 12) CLI 契约：--help、--bogus、缺取值、--markup、--family、--provider、--token-info 的退出码与关键输出。
 */
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import {
  computeAi12Price, effectiveGroupOf, formatCatalog, modelIdsFrom, normalizePricingRow, selectModel,
} from '../../../tools/lib/model_catalog.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const SCRIPT = join(HERE, 'fetch_upstream_pricing.mjs');
const fixture = mkdtempSync(join(tmpdir(), 'upstream-pricing-test-'));

// ---------------------------------------------------------------- fixture：12AI 目录

const pricing = {
  success: true,
  pricing_version: 'fixture-v1',
  auto_groups: ['openai-mix', 'google-mix', 'anthropic-mix', 'deepseek-official-discount'],
  group_ratio: {
    'openai-mix': 0.6,
    'openai-official-discount': 2.5,
    'google-mix': 1,
    'google-official-discount': 3,
    'anthropic-mix': 1,
    'deepseek-official-discount': 0.7,
  },
  model_discounts: {
    '*': {
      // 与 promotion.discount 同为 0.5 的镜像字段：只能乘一次
      'gemini-3.8-flash': {discount: 0.5, expired_at: 0},
      'gpt-6-luna': {discount: 0.5, expired_at: 0},
    },
    default: {'gemini-4-hydrogen-c': {discount: 0.5, expired_at: 0}},
  },
  data: [
    {
      model_name: 'gpt-5.6-sol',
      display_name: 'GPT-5.6 Sol',
      quota_type: 0,
      // 陷阱：老式倍率 37.5（×2 = 75 USD/1M），真实阶梯价是 5 / 30 USD/1M
      model_ratio: 37.5,
      completion_ratio: 6,
      model_price: 0,
      billing_mode: 'tiered_expr',
      billing_expr: 'len <= 272000\n  ? tier("base", p * 5 + c * 30 + cr * 0.5 + cc * 6.25)\n  : tier("long_context", p * 10 + c * 45 + cr * 1 + cc * 12.5)',
      enable_groups: ['openai-mix', 'openai-official-discount'],
      input_modalities: ['image', 'text'],
      output_modalities: ['text'],
      release_date: '2026-07-09',
    },
    {
      model_name: 'gpt-6-luna',
      display_name: 'GPT-6 Luna',
      quota_type: 0,
      model_ratio: 0.25,
      completion_ratio: 5,
      model_price: 0,
      billing_mode: 'tiered_expr',
      billing_expr: 'len <= 272000 ? tier("base", p * 0.1 + c * 0.5 + cr * 0.01) : tier("long_context", p * 0.2 + c * 0.75 + cr * 0.02)',
      // 模型级倍率已是最终倍率（含 group_model_ratio 与促销），不能再乘 0.6/0.5
      group_ratio: {'openai-mix': 3},
      promotion: {discount: 0.5},
      enable_groups: ['openai-official-discount', 'openai-mix'],
      input_modalities: ['text'],
      output_modalities: ['text'],
    },
    {
      model_name: 'gemini-3.8-flash',
      display_name: 'Gemini 3.8 Flash',
      quota_type: 0,
      model_ratio: 0.75,
      completion_ratio: 5,
      model_price: 0,
      cache_ratio: 0.1,
      group_ratio: {'google-mix': 0.5, 'google-official-discount': 1.5},
      promotion: {discount: 0.5},
      enable_groups: ['google-mix', 'google-official-discount'],
      input_modalities: ['image', 'text'],
      output_modalities: ['text'],
    },
    {
      model_name: 'gemini-4-neon',
      display_name: 'Gemini 4 Neon',
      quota_type: 0,
      model_ratio: 1.5,
      completion_ratio: 5,
      model_price: 0,
      cache_ratio: 0.05,
      enable_groups: ['google-mix'],
      input_modalities: ['text'],
      output_modalities: ['text'],
    },
    {
      model_name: 'deepseek-v4-pro',
      display_name: 'DeepSeek V4 Pro',
      quota_type: 0,
      model_ratio: 4.5,
      completion_ratio: 3,
      model_price: 0,
      cache_ratio: 0.1,
      enable_groups: ['deepseek-official-discount'],
      input_modalities: ['text'],
      output_modalities: ['text'],
    },
    {
      model_name: 'claude-opus-5-5-sp',
      display_name: 'Claude Opus 5.5 SP',
      quota_type: 1,
      model_ratio: 0,
      completion_ratio: 0,
      model_price: 0.2,
      enable_groups: ['anthropic-mix'],
      input_modalities: ['text'],
      output_modalities: ['text'],
    },
    {
      // 分组未开通：enable_groups 与本账号 auto_groups 无交集
      model_name: 'gemini-4-hydrogen-c',
      display_name: 'Gemini 4 Hydrogen C',
      quota_type: 1,
      model_ratio: 0,
      completion_ratio: 0,
      model_price: 0.02,
      enable_groups: ['google-official-discount'],
      input_modalities: ['text'],
      output_modalities: ['text'],
    },
    {
      model_name: 'gpt-image-2.6-flare',
      display_name: 'GPT Image 2.6 Flare',
      quota_type: 0,
      model_ratio: 2.5,
      completion_ratio: 1,
      model_price: 0,
      enable_groups: ['openai-mix'],
      input_modalities: ['text', 'image'],
      output_modalities: ['image'],
    },
    {
      // 单档表达式（无 `? :`）：model_ratio 是陷阱，真实价看 tier 系数
      model_name: 'gemini-3.1-flash-lite-preview',
      display_name: 'Gemini 3.1 Flash Lite Preview',
      quota_type: 0,
      model_ratio: 0.25,
      completion_ratio: 6,
      model_price: 0,
      billing_mode: 'tiered_expr',
      billing_expr: 'tier("base", p * 0.25 + ai * 0.5 + c * 1.5 + cr * 0.025)',
      enable_groups: ['google-mix'],
      input_modalities: ['text', 'image'],
      output_modalities: ['text'],
    },
    {
      // 单档 + 图像输出 token：忽略 img_o 会漏掉多模态成本
      model_name: 'gemini-3-pro-image-count',
      display_name: 'Gemini 3 Pro Image Count',
      quota_type: 0,
      model_ratio: 37.5,
      completion_ratio: 60,
      model_price: 0,
      billing_mode: 'tiered_expr',
      billing_expr: 'tier("base", p * 2 + c * 12 + img_o * 120)',
      enable_groups: ['google-mix'],
      input_modalities: ['text', 'image'],
      output_modalities: ['image'],
    },
    {
      // 未知 tiered_expr 语法：必须无价，不能回退 model_ratio（10×2=20）
      model_name: 'broken-tiered',
      display_name: 'Broken Tiered',
      quota_type: 0,
      model_ratio: 10,
      completion_ratio: 6,
      model_price: 0,
      billing_mode: 'tiered_expr',
      billing_expr: 'p * 2 + c * 6',
      enable_groups: ['openai-mix'],
      input_modalities: ['text'],
      output_modalities: ['text'],
    },
    {
      // 假开通陷阱：enable_groups 与 auto_groups 有交集（openai-mix），看着开通，
      // 但管理员没定价 / 没挂渠道，/v1/models 不返回它，调用回 400 model_price_error。
      model_name: 'gpt-6.1-terra',
      display_name: 'GPT-6.1 Terra',
      quota_type: 0,
      model_ratio: 37.5,
      completion_ratio: 2,
      model_price: 0,
      enable_groups: ['openai-mix'],
      input_modalities: ['text'],
      output_modalities: ['text'],
    },
  ],
};

const status = {data: {quota_per_unit: 500000, usd_exchange_rate: 1, price: 1, version: 'fixture'}};

// 带 API 密钥的 /v1/models 返回令牌真实可调用集合：故意不含 gpt-6.1-terra（未定价）
// 与 gemini-4-hydrogen-c（分组未开通），用来验二次交叉过滤。
const ai12Models = {
  object: 'list',
  data: pricing.data
    .map((m) => m.model_name)
    .filter((id) => id !== 'gpt-6.1-terra' && id !== 'gemini-4-hydrogen-c')
    .map((id) => ({id, object: 'model'})),
};

// 令牌账单 fixture 用合成整数：累计 50000000 quota ÷ 500000 = ¥100.00，
// 美分口径 10000 ÷ 100 = ¥100.00。真实账户额度数值不进共享库。
const tokenUsage = {
  code: true,
  data: {
    object: 'token_usage',
    name: '示例令牌',
    unlimited_quota: true,
    total_granted: 0,
    total_used: 50000000,
    total_available: -50000000,
    expires_at: 0,
    model_limits: {},
    model_limits_enabled: false,
  },
  message: 'ok',
};

const billingUsage = {object: 'list', total_usage: 10000};

const grsModels = {
  object: 'list',
  data: [
    {id: 'gpt-6.2-sol'},
    {id: 'gemini-3.8-flash'},
    {id: 'gpt-image-2.6'},
    {id: 'nano-banana-2'},
  ],
};

const grsHtml = `<!doctype html><html><body>
<section><div class="grid">
<article class="group flex h-full flex-col">
  <div class="flex items-start gap-3"><div class="min-w-0 flex-1"><div class="flex items-start gap-2">
    <h4 class="min-w-0 flex-1 break-words text-[15px] font-semibold leading-5 text-slate-900">gpt-6.2-sol</h4>
  </div><div class="mt-2 flex flex-wrap gap-1.5">
    <span class="inline-flex items-center gap-1 rounded-full px-2 py-1 text-[10px] font-medium bg-violet-50 text-violet-700">Text</span>
    <span class="inline-flex rounded-full bg-slate-100 px-2 py-1 text-[10px] font-medium text-slate-600">Token pricing</span>
  </div></div></div>
  <div class="mt-5 grid gap-2 grid-cols-3">
    <div class="min-w-0 rounded-xl border border-slate-200 bg-slate-50 p-3 ">
      <div class="text-[11px] font-medium text-slate-500">Input price</div>
      <div class="mt-1.5"><div class="whitespace-nowrap font-semibold tracking-tight text-slate-900 text-base">¥0.9<span class="font-medium text-slate-500 ml-1 text-xs">/ M</span></div>
      <div class="mt-0.5 whitespace-nowrap text-[10px] text-slate-400">18,000 credits</div></div>
    </div>
    <div class="min-w-0 rounded-xl border border-slate-200 bg-slate-50 p-3 ">
      <div class="text-[11px] font-medium text-slate-500">Output price</div>
      <div class="mt-1.5"><div class="whitespace-nowrap font-semibold tracking-tight text-slate-900 text-base">¥4.5<span class="font-medium text-slate-500 ml-1 text-xs">/ M</span></div>
      <div class="mt-0.5 whitespace-nowrap text-[10px] text-slate-400">90,000 credits</div></div>
    </div>
    <div class="min-w-0 rounded-xl border border-slate-200 bg-slate-50 p-3 ">
      <div class="text-[11px] font-medium text-slate-500">Cache price</div>
      <div class="mt-1.5"><div class="whitespace-nowrap font-semibold tracking-tight text-slate-900 text-base">¥0.05<span class="font-medium text-slate-500 ml-1 text-xs">/ M</span></div>
      <div class="mt-0.5 whitespace-nowrap text-[10px] text-slate-400">1,000 credits</div></div>
    </div>
  </div>
  <p class="mt-4 flex-1 text-xs leading-5 text-slate-500">gpt-6.2-sol</p>
</article>
<article class="group flex h-full flex-col">
  <div class="flex items-start gap-3"><div class="min-w-0 flex-1"><div class="flex items-start gap-2">
    <h4 class="min-w-0 flex-1 break-words text-[15px] font-semibold leading-5 text-slate-900">gemini-3.8-flash</h4>
  </div><div class="mt-2 flex flex-wrap gap-1.5">
    <span class="inline-flex items-center gap-1 rounded-full px-2 py-1 text-[10px] font-medium bg-violet-50 text-violet-700">Text</span>
    <span class="inline-flex rounded-full bg-slate-100 px-2 py-1 text-[10px] font-medium text-slate-600">Token pricing</span>
  </div></div></div>
  <div class="mt-5 grid gap-2 grid-cols-2">
    <div class="min-w-0 rounded-xl border border-slate-200 bg-slate-50 p-3 ">
      <div class="text-[11px] font-medium text-slate-500">Input price</div>
      <div class="mt-1.5"><div class="whitespace-nowrap font-semibold tracking-tight text-slate-900 text-base">¥0.6<span class="font-medium text-slate-500 ml-1 text-xs">/ M</span></div>
      <div class="mt-0.5 whitespace-nowrap text-[10px] text-slate-400">12,000 credits</div></div>
    </div>
    <div class="min-w-0 rounded-xl border border-slate-200 bg-slate-50 p-3 ">
      <div class="text-[11px] font-medium text-slate-500">Output price</div>
      <div class="mt-1.5"><div class="whitespace-nowrap font-semibold tracking-tight text-slate-900 text-base">¥3.5<span class="font-medium text-slate-500 ml-1 text-xs">/ M</span></div>
      <div class="mt-0.5 whitespace-nowrap text-[10px] text-slate-400">70,000 credits</div></div>
    </div>
  </div>
</article>
<article class="group flex h-full flex-col">
  <div class="flex items-start gap-3"><div class="min-w-0 flex-1"><div class="flex items-start gap-2">
    <h4 class="min-w-0 flex-1 break-words text-[15px] font-semibold leading-5 text-slate-900">gpt-image-2.6</h4>
  </div><div class="mt-2 flex flex-wrap gap-1.5">
    <span class="inline-flex items-center gap-1 rounded-full px-2 py-1 text-[10px] font-medium bg-blue-50 text-blue-700">Image</span>
    <span class="inline-flex rounded-full bg-slate-100 px-2 py-1 text-[10px] font-medium text-slate-600">Per request</span>
  </div></div></div>
  <div class="mt-5 rounded-xl border border-blue-100 bg-gradient-to-br from-blue-50 to-indigo-50 p-4">
    <div class="flex items-center justify-between text-xs font-medium text-blue-700"><span>Per request</span></div>
    <div class="mt-2"><div class="whitespace-nowrap font-semibold tracking-tight text-slate-900 text-2xl">¥0.03<span class="font-medium text-slate-500 ml-1 text-xs">/ request</span></div>
    <div class="mt-0.5 whitespace-nowrap text-[10px] text-slate-400">600 credits</div></div>
  </div>
</article>
<article class="group flex h-full flex-col">
  <div class="flex items-start gap-3"><div class="min-w-0 flex-1"><div class="flex items-start gap-2">
    <h4 class="min-w-0 flex-1 break-words text-[15px] font-semibold leading-5 text-slate-900">nanobanana-maintenance</h4>
  </div><div class="mt-2 flex flex-wrap gap-1.5">
    <span class="inline-flex items-center gap-1 rounded-full px-2 py-1 text-[10px] font-medium bg-blue-50 text-blue-700">Image</span>
    <span class="inline-flex rounded-full bg-slate-100 px-2 py-1 text-[10px] font-medium text-slate-600">Per request</span>
    <span class="inline-flex items-center gap-1 rounded-full bg-rose-100 px-2 py-1 text-[10px] font-medium text-rose-700 ring-1 ring-inset ring-rose-200">Under Maintenance</span>
  </div></div></div>
  <div class="mt-5 rounded-xl border border-blue-100 p-4">
    <div class="flex items-center justify-between text-xs font-medium text-blue-700"><span>Per request</span></div>
    <div class="mt-2"><div class="whitespace-nowrap font-semibold tracking-tight text-slate-900 text-2xl">¥0.022<span class="font-medium text-slate-500 ml-1 text-xs">/ request</span></div>
    <div class="mt-0.5 whitespace-nowrap text-[10px] text-slate-400">440 credits</div></div>
  </div>
</article>
<article class="group flex h-full flex-col">
  <div class="flex items-start gap-3"><div class="min-w-0 flex-1"><div class="flex items-start gap-2">
    <h4 class="min-w-0 flex-1 break-words text-[15px] font-semibold leading-5 text-slate-900">wan-3.0</h4>
  </div><div class="mt-2 flex flex-wrap gap-1.5">
    <span class="inline-flex items-center gap-1 rounded-full px-2 py-1 text-[10px] font-medium bg-amber-50 text-amber-700">Video</span>
    <span class="inline-flex rounded-full bg-slate-100 px-2 py-1 text-[10px] font-medium text-slate-600">Per second</span>
  </div></div></div>
  <div class="mt-5 rounded-xl border border-amber-100 p-4">
    <div class="mb-3 flex items-center justify-between text-xs font-medium text-amber-700"><span class="flex flex-wrap items-center gap-1.5">Price by resolution</span></div>
    <div class="grid gap-2 grid-cols-3">
      <div class="min-w-0 rounded-xl border border-slate-200 bg-slate-50 p-2">
        <div class="text-[11px] font-medium text-slate-500">480p</div>
        <div class="mt-1.5"><div class="whitespace-nowrap font-semibold tracking-tight text-slate-900 text-sm">¥0.135<span class="font-medium text-slate-500 ml-0.5 text-[10px]">/ sec</span></div>
        <div class="mt-0.5 whitespace-nowrap text-[10px] text-slate-400">2,700 credits</div></div>
      </div>
      <div class="min-w-0 rounded-xl border border-slate-200 bg-slate-50 p-2">
        <div class="text-[11px] font-medium text-slate-500">720p</div>
        <div class="mt-1.5"><div class="whitespace-nowrap font-semibold tracking-tight text-slate-900 text-sm">¥0.27<span class="font-medium text-slate-500 ml-0.5 text-[10px]">/ sec</span></div>
        <div class="mt-0.5 whitespace-nowrap text-[10px] text-slate-400">5,400 credits</div></div>
      </div>
    </div>
  </div>
</article>
<article class="group flex h-full flex-col">
  <div class="flex items-start gap-3"><div class="min-w-0 flex-1"><div class="flex items-start gap-2">
    <h4 class="min-w-0 flex-1 break-words text-[15px] font-semibold leading-5 text-slate-900">price-mismatch-probe</h4>
  </div><div class="mt-2 flex flex-wrap gap-1.5">
    <span class="inline-flex items-center gap-1 rounded-full px-2 py-1 text-[10px] font-medium bg-violet-50 text-violet-700">Text</span>
    <span class="inline-flex rounded-full bg-slate-100 px-2 py-1 text-[10px] font-medium text-slate-600">Token pricing</span>
  </div></div></div>
  <div class="mt-5 grid gap-2 grid-cols-2">
    <div class="min-w-0 rounded-xl border border-slate-200 bg-slate-50 p-3 ">
      <div class="text-[11px] font-medium text-slate-500">Input price</div>
      <div class="mt-1.5"><div class="whitespace-nowrap font-semibold tracking-tight text-slate-900 text-base">¥0.5<span class="font-medium text-slate-500 ml-1 text-xs">/ M</span></div>
      <div class="mt-0.5 whitespace-nowrap text-[10px] text-slate-400">12,000 credits</div></div>
    </div>
    <div class="min-w-0 rounded-xl border border-slate-200 bg-slate-50 p-3 ">
      <div class="text-[11px] font-medium text-slate-500">Output price</div>
      <div class="mt-1.5"><div class="whitespace-nowrap font-semibold tracking-tight text-slate-900 text-base">¥1.5<span class="font-medium text-slate-500 ml-1 text-xs">/ M</span></div>
      <div class="mt-0.5 whitespace-nowrap text-[10px] text-slate-400">30,000 credits</div></div>
    </div>
  </div>
</article>
</div></section></body></html>`;

writeFileSync(join(fixture, 'ai12-pricing.json'), JSON.stringify(pricing, null, 2));
writeFileSync(join(fixture, 'ai12-status.json'), JSON.stringify(status, null, 2));
writeFileSync(join(fixture, 'ai12-models.json'), JSON.stringify(ai12Models, null, 2));
writeFileSync(join(fixture, 'ai12-token-usage.json'), JSON.stringify(tokenUsage, null, 2));
writeFileSync(join(fixture, 'ai12-billing-usage.json'), JSON.stringify(billingUsage, null, 2));
writeFileSync(join(fixture, 'grs-models.json'), JSON.stringify(grsModels, null, 2));
writeFileSync(join(fixture, 'grs-models.html'), grsHtml);

// 只有 GRS 目录、没有公开价格页：在架状态保留，价格标「价格未取到」，不得崩溃
const partialFixture = join(fixture, 'partial');
mkdirSync(partialFixture, {recursive: true});
writeFileSync(join(partialFixture, 'ai12-pricing.json'), JSON.stringify(pricing, null, 2));
writeFileSync(join(partialFixture, 'ai12-status.json'), JSON.stringify(status, null, 2));
writeFileSync(join(partialFixture, 'grs-models.json'), JSON.stringify(grsModels, null, 2));

// 只有 GRS 公开价格页、没有 /v1/models（或未配密钥）：在架状态必须是「未知」，不能误标 API未列
const noApiFixture = join(fixture, 'no-api');
mkdirSync(noApiFixture, {recursive: true});
writeFileSync(join(noApiFixture, 'ai12-pricing.json'), JSON.stringify(pricing, null, 2));
writeFileSync(join(noApiFixture, 'ai12-status.json'), JSON.stringify(status, null, 2));
writeFileSync(join(noApiFixture, 'grs-models.html'), grsHtml);

// HTTP 200 但 /v1/models 返回 {"data": null}：必须当成接口异常（未知），
// 绝不能当成空集合把整站模型标成「未就绪」。
const emptyApiFixture = join(fixture, 'empty-api');
mkdirSync(emptyApiFixture, {recursive: true});
writeFileSync(join(emptyApiFixture, 'ai12-pricing.json'), JSON.stringify(pricing, null, 2));
writeFileSync(join(emptyApiFixture, 'ai12-status.json'), JSON.stringify(status, null, 2));
writeFileSync(join(emptyApiFixture, 'ai12-models.json'), JSON.stringify({object: 'list', data: null}, null, 2));

// 绑死单一分组（ClaudeCode-CC）的密钥：该组不在站点 auto_groups 里，但 /v1/models 确认能调，
// 不能被误判成「未开通」，要按该分组折算参考价。
const singleGroupPricing = {
  success: true,
  pricing_version: 'fixture-single-group',
  auto_groups: ['openai-mix'],
  group_ratio: {'openai-mix': 0.6, 'ClaudeCode-CC': 1.5},
  model_discounts: {},
  usable_group: {'openai-mix': 'OpenAI 混合', 'ClaudeCode-CC': 'Claude Code 号池（可外接）'},
  data: [
    {
      model_name: 'claude-fable-5-2',
      display_name: 'Claude Fable 5.2',
      quota_type: 0,
      model_ratio: 4,
      completion_ratio: 2,
      model_price: 0,
      enable_groups: ['ClaudeCode-CC'],
      input_modalities: ['text'],
      output_modalities: ['text'],
    },
  ],
};
const singleGroupFixture = join(fixture, 'single-group');
mkdirSync(singleGroupFixture, {recursive: true});
writeFileSync(join(singleGroupFixture, 'ai12-pricing.json'), JSON.stringify(singleGroupPricing, null, 2));
writeFileSync(join(singleGroupFixture, 'ai12-status.json'), JSON.stringify(status, null, 2));
writeFileSync(join(singleGroupFixture, 'ai12-models.json'), JSON.stringify({object: 'list', data: [{id: 'claude-fable-5-2'}]}, null, 2));

// GRS /v1/models 返回空数组：同样按接口异常处理，公开价格页的模型不能被整批标「API未列」
const grsEmptyFixture = join(fixture, 'grs-empty');
mkdirSync(grsEmptyFixture, {recursive: true});
writeFileSync(join(grsEmptyFixture, 'ai12-pricing.json'), JSON.stringify(pricing, null, 2));
writeFileSync(join(grsEmptyFixture, 'ai12-status.json'), JSON.stringify(status, null, 2));
writeFileSync(join(grsEmptyFixture, 'grs-models.json'), JSON.stringify({object: 'list', data: []}, null, 2));
writeFileSync(join(grsEmptyFixture, 'grs-models.html'), grsHtml);

const baseEnv = {...process.env};
for (const key of ['AI12_BASE_URL', 'GRS_BASE_URL', 'TWELVEAI_API_KEY', 'AI12_API_KEY', 'GRS_API_KEY', 'APP_RUNTIME_ENV', 'AGENT_CREDENTIAL_HOME']) {
  delete baseEnv[key];
}

function run(args) {
  const r = spawnSync(process.execPath, [SCRIPT, ...args], {encoding: 'utf8', env: baseEnv, timeout: 20000});
  return {status: r.status, stdout: r.stdout || '', stderr: r.stderr || '', combined: `${r.stdout || ''}\n${r.stderr || ''}`};
}

let passed = 0;
function assert(condition, message) {
  if (!condition) throw new Error(message);
  passed += 1;
}

function jsonOf(result, label) {
  assert(result.status === 0, `${label} 退出码应为 0，实际 ${result.status}：${result.stderr.slice(0, 300)}`);
  try {
    return JSON.parse(result.stdout);
  } catch {
    throw new Error(`${label} 的 stdout 不是 JSON：${result.stdout.slice(0, 300)}`);
  }
}

const find = (rows, id, provider) => rows.find((r) => r.id === id && (!provider || r.provider === provider));

try {
  // ---------------------------------------------------------------- 1) CLI 契约
  const help = run(['--help']);
  assert(help.status === 0, `--help 应退出 0，实际 ${help.status}`);
  for (const flag of ['--provider', '--kind', '--family', '--group', '--markup', '--token-info', '--probe', '--probe-limit', '--json', '--fixture-dir']) {
    assert(help.combined.includes(flag), `--help 缺少参数 ${flag}`);
  }
  assert(/用法/.test(help.combined), '--help 缺少「用法」');
  assert(help.combined.includes('¥ = credits / 20000'), '--help 未写明 GRS 换算恒等式');
  assert(help.combined.includes('默认分组 = auto'), '--help 未写明「默认分组 = auto」的路由语义');
  assert(help.combined.includes('充 ¥1 得 $1 额度'), '--help 未写明「充 ¥1 得 $1 额度」的 1:1 币种口径');
  assert(help.combined.includes('/v1/models'), '--help 未说明 /v1/models 是令牌真实可调用集合');

  const bogus = run(['--bogus']);
  assert(bogus.status === 1, `未知参数应退出 1，实际 ${bogus.status}`);
  assert(/未知参数/.test(bogus.combined), '未知参数未打印「未知参数」');

  const missing = run(['--provider']);
  assert(missing.status === 1, `缺少取值应退出 1，实际 ${missing.status}`);
  assert(/缺少取值/.test(missing.combined), '缺少取值未打印「缺少取值」');

  const badKind = run(['--kind', 'nope']);
  assert(badKind.status === 1 && /--kind/.test(badKind.combined), '--kind 非法值未报可读错误');
  const badDir = run(['--fixture-dir', join(fixture, 'no-such-dir')]);
  assert(badDir.status === 1 && /目录不存在/.test(badDir.combined), '--fixture-dir 缺目录未报可读错误');
  const badProbeLimit = run(['--probe-limit', '0']);
  assert(badProbeLimit.status === 1 && /--probe-limit/.test(badProbeLimit.combined), '--probe-limit 非法值未报可读错误');

  // ---------------------------------------------------------------- 2) 12AI 人民币算价
  const chat = jsonOf(run(['--provider', 'ai12', '--kind', 'chat', '--fixture-dir', fixture, '--json']), '12AI chat');
  const ai12 = chat.ai12;
  assert(ai12.ok === true, `12AI fixture 应加载成功：${JSON.stringify(ai12).slice(0, 200)}`);
  assert(ai12.quotaPerUnit === 500000, `quota_per_unit 未从 status 读取：${ai12.quotaPerUnit}`);
  assert(ai12.usdExchangeRate === 1, `usd_exchange_rate 未从 status 读取：${ai12.usdExchangeRate}`);

  const sol = find(ai12.models, 'gpt-5.6-sol');
  assert(sol && sol.mode === 'tiered', 'gpt-5.6-sol 应按 tiered_expr 计价');
  assert(sol.input === 3 && sol.output === 18, `gpt-5.6-sol 应为 ¥3/¥18，实际 ${sol.input}/${sol.output}`);
  assert(sol.input !== 75 && sol.output !== 225, 'gpt-5.6-sol 误用了 model_ratio 37.5（×2=75）');
  assert(sol.cacheRead === 0.3 && sol.cacheWrite === 3.75, `gpt-5.6-sol 缓存价不符：${sol.cacheRead}/${sol.cacheWrite}`);
  const solLong = sol.tiers.find((t) => t.name === 'long_context');
  assert(solLong && solLong.input === 6 && solLong.output === 27, `长上下文档不符：${JSON.stringify(solLong)}`);

  const luna = find(ai12.models, 'gpt-6-luna');
  assert(luna.input === 0.3 && luna.output === 1.5, `gpt-6-luna 模型级 group_ratio=3 应为 ¥0.3/¥1.5，实际 ${luna.input}/${luna.output}`);
  assert(luna.input !== 0.09 && luna.input !== 0.18, 'gpt-6-luna 重复叠乘了顶层 group_ratio/promotion');

  const flash = find(ai12.models, 'gemini-3.8-flash');
  assert(flash.input === 0.75 && flash.output === 3.75, `gemini-3.8-flash 应为 ¥0.75/¥3.75，实际 ${flash.input}/${flash.output}`);
  assert(flash.input !== 0.1875, 'gemini-3.8-flash 把 promotion 折扣平方了');
  assert(flash.cacheRead === 0.075, `gemini-3.8-flash 缓存读应按 0.1 派生，实际 ${flash.cacheRead}`);

  const deepseek = find(ai12.models, 'deepseek-v4-pro');
  assert(deepseek && deepseek.family === 'deepseek', '--family deepseek 依赖的家族识别缺失');
  assert(deepseek.input === 6.3 && deepseek.output === 18.9, `deepseek 普通倍率应为 ¥6.3/¥18.9，实际 ${deepseek.input}/${deepseek.output}`);

  const neon = find(ai12.models, 'gemini-4-neon');
  assert(neon.input === 3 && neon.output === 15, `普通 model_ratio 分支应为 ¥3/¥15，实际 ${neon.input}/${neon.output}`);

  const perCall = find(ai12.models, 'claude-opus-5-5-sp');
  assert(perCall.mode === 'per_call' && perCall.perCall === 0.2, `按次模型应为 ¥0.2/次，实际 ${perCall.perCall}`);

  const blocked = find(ai12.models, 'gemini-4-hydrogen-c');
  assert(blocked.accountAvailable === false, 'enable_groups 与 auto_groups 无交集时未标记未开通');
  assert(blocked.input == null && blocked.perCall == null, '未开通的模型不应给出任何价格');

  // /v1/models 二次交叉过滤：分组交集非空 ≠ 真能调
  assert(ai12.apiOk === true, '/v1/models fixture 未生效（apiOk 应为 true）');
  const listed = find(ai12.models, 'gpt-5.6-sol');
  assert(listed.apiListed === true && listed.notReady === false, 'gpt-5.6-sol 在 /v1/models 里，应标 apiListed=true');
  const notReady = find(ai12.models, 'gpt-6.1-terra');
  assert(notReady.accountAvailable === true, 'gpt-6.1-terra 的分组交集非空，accountAvailable 应为 true（假开通陷阱的前提）');
  assert(notReady.apiListed === false, `gpt-6.1-terra 不在 /v1/models，apiListed 应为 false：${notReady.apiListed}`);
  assert(notReady.notReady === true, 'gpt-6.1-terra 应标 notReady=true');
  assert(/\/v1\/models 未列出/.test(notReady.note), `未就绪原因未写进备注：${notReady.note}`);
  assert(ai12.notReadyCount === 1, `notReadyCount 应为 1，实际 ${ai12.notReadyCount}`);

  // 空 / 畸形 /v1/models：HTTP 200 但没有合法非空数组时，必须按「接口异常」降级，
  // 否则整站模型都会被误标成「未就绪」。
  assert(modelIdsFrom({data: null}).length === 0, 'modelIdsFrom 对 data:null 应返回空数组');
  assert(modelIdsFrom({data: []}).length === 0, 'modelIdsFrom 对空数组应返回空数组');
  assert(modelIdsFrom({models: 'oops'}).length === 0, 'modelIdsFrom 对畸形字段应返回空数组');
  assert(modelIdsFrom({data: [{id: 'a'}, 'b']}).join(',') === 'a,b', 'modelIdsFrom 未正确提取 id');
  const emptyApi = jsonOf(run(['--provider', 'ai12', '--fixture-dir', emptyApiFixture, '--json']), '空 /v1/models');
  assert(emptyApi.ai12.apiOk === false, `空 /v1/models 必须判 apiOk=false，实际 ${emptyApi.ai12.apiOk}`);
  assert(emptyApi.ai12.notReadyCount === 0, `空 /v1/models 不应产生未就绪条目，实际 ${emptyApi.ai12.notReadyCount}`);
  assert(emptyApi.ai12.models.every((m) => m.apiListed === null), '空 /v1/models 时 apiListed 应为 null（未验证）');
  const emptyApiText = run(['--provider', 'ai12', '--fixture-dir', emptyApiFixture]).combined;
  assert(emptyApiText.includes('开通(未验API)'), '空 /v1/models 时状态列应退化到「开通(未验API)」');
  assert(!emptyApiText.includes('未就绪'), '空 /v1/models 时不能把模型标成「未就绪」');

  // GRS 侧同理：空 /v1/models 时公开价格页的模型不能被整批标「API未列」
  const grsEmpty = jsonOf(run(['--provider', 'grs', '--fixture-dir', grsEmptyFixture, '--json']), 'GRS 空 /v1/models');
  assert(grsEmpty.grs.apiOk === false, 'GRS 空 /v1/models 必须判 apiOk=false');
  assert(grsEmpty.grs.models.every((m) => m.apiListed === null), 'GRS 空 /v1/models 时 apiListed 应为 null');
  const grsEmptyText = run(['--provider', 'grs', '--fixture-dir', grsEmptyFixture]).combined;
  assert(grsEmptyText.includes('未知(未验API)'), 'GRS 空 /v1/models 时状态列应显示「未知(未验API)」');
  assert(!grsEmptyText.includes('API未列'), 'GRS 空 /v1/models 时不能把价格页模型标「API未列」');

  // 单分组密钥：它的组不在站点 auto_groups 里，但带密钥的 /v1/models 确认能调，
  // 必须按该分组折算参考价并标「开通」，不能误判「未开通」。
  const singleModel = normalizePricingRow(singleGroupPricing.data[0]);
  const noEvidence = effectiveGroupOf(singleModel, {accountGroups: ['openai-mix']});
  assert(noEvidence.accountAvailable === false, '没有 /v1/models 证据时，组外模型应仍判为未开通');
  const withEvidence = effectiveGroupOf(singleModel, {accountGroups: ['openai-mix'], apiListed: true});
  assert(withEvidence.accountAvailable === true && withEvidence.group === 'ClaudeCode-CC' && withEvidence.source === 'single-group',
    `接口确认可调时应回退到单分组，实际 ${JSON.stringify(withEvidence)}`);
  const singlePrice = computeAi12Price(singleModel, {
    accountGroups: ['openai-mix'], apiListed: true, groupRatio: singleGroupPricing.group_ratio, modelDiscounts: {},
  });
  assert(singlePrice.input === 12 && singlePrice.output === 24,
    `单分组参考价应为 ¥12/¥24（4×2×1.5），实际 ${singlePrice.input}/${singlePrice.output}`);
  assert(/按单分组 ClaudeCode-CC 折算/.test(singlePrice.note), `单分组价格未注明来源：${singlePrice.note}`);

  const singleGroup = jsonOf(run(['--provider', 'ai12', '--kind', 'chat', '--fixture-dir', singleGroupFixture, '--json']), '单分组密钥');
  const sf = find(singleGroup.ai12.models, 'claude-fable-5-2');
  assert(sf.accountAvailable === true && sf.apiListed === true, '单分组密钥下接口确认可调的模型应为可用');
  assert(sf.group === 'ClaudeCode-CC' && sf.input === 12 && sf.output === 24,
    `单分组模型应按 ClaudeCode-CC ×1.5 折算出 ¥12/¥24，实际 ${sf.group} ${sf.input}/${sf.output}`);
  const singleGroupText = run(['--provider', 'ai12', '--fixture-dir', singleGroupFixture]).combined;
  assert(singleGroupText.includes('按单分组 ClaudeCode-CC 折算'), '文本输出未注明单分组折算来源');
  assert(!singleGroupText.includes('未开通'), '单分组密钥下不应出现「未开通」');

  // 显式 --group 与单分组密钥交叉：组名不在账号轮询表里，但接口确认可调时同样应判可用
  const explicitGeo = effectiveGroupOf(singleModel, {accountGroups: ['openai-mix'], group: 'ClaudeCode-CC', apiListed: true});
  assert(explicitGeo.accountAvailable === true && explicitGeo.group === 'ClaudeCode-CC' && explicitGeo.source === 'explicit',
    `单分组密钥显式 --group 时应判可用，实际 ${JSON.stringify(explicitGeo)}`);
  const explicitNoEvidence = effectiveGroupOf(singleModel, {accountGroups: ['openai-mix'], group: 'ClaudeCode-CC'});
  assert(explicitNoEvidence.accountAvailable === false, '没有 /v1/models 证据时，显式 --group 也不应凭空判可用');
  const explicitRun = jsonOf(run(['--provider', 'ai12', '--kind', 'chat', '--group', 'ClaudeCode-CC', '--fixture-dir', singleGroupFixture, '--json']), '单分组 + --group');
  const sfExplicit = find(explicitRun.ai12.models, 'claude-fable-5-2');
  assert(sfExplicit.accountAvailable === true && sfExplicit.group === 'ClaudeCode-CC' && sfExplicit.input === 12 && sfExplicit.output === 24,
    `单分组密钥 + --group ClaudeCode-CC 应为开通且 ¥12/¥24，实际 ${JSON.stringify({a: sfExplicit.accountAvailable, g: sfExplicit.group, i: sfExplicit.input, o: sfExplicit.output})}`);

  // 内核层：目录有价但 /v1/models 不返回的条目，自动选型必须跳过
  const notReadyEntry = {
    id: 'gpt-6.1-terra', provider: 'twelveai', family: 'gpt', generation: 6.1, quotaType: 0, kind: 'chat',
    inPrice: 45, outPrice: 90, pricePerCall: null, tier: 'T0', vision: false,
    enableGroups: ['openai-mix'], accountAvailable: true, apiListed: false,
  };
  const skipped = selectModel([notReadyEntry], {profile: 'review', accountGroups: ['openai-mix']});
  assert(skipped.entry === null && /未定价|未挂渠道/.test(skipped.reason), `未就绪条目未被自动选型跳过：${skipped.reason}`);
  assert(formatCatalog([notReadyEntry], {accountGroups: ['openai-mix']}).includes('未就绪(不在/v1/models)'),
    '--list-models 输出未标记「未就绪(不在/v1/models)」');
  const readyEntry = {...notReadyEntry, id: 'gpt-6.2-sol', generation: 6.2, inPrice: 1, outPrice: 5, tier: 'T2', apiListed: true};
  const picked = selectModel([readyEntry], {profile: 'review', accountGroups: ['openai-mix']});
  assert(picked.entry && picked.entry.id === 'gpt-6.2-sol', `已确认可调的条目应被选中：${picked.reason}`);

  // 两个原因同时成立时，状态优先级必须与 CLI 一致：分组没开通 > 接口不返回（未就绪）
  const blockedBoth = {...notReadyEntry, accountAvailable: false};
  const blockedPick = selectModel([blockedBoth], {profile: 'review', accountGroups: ['openai-mix']});
  assert(blockedPick.entry === null && /未开通/.test(blockedPick.reason) && !/未定价|未挂渠道/.test(blockedPick.reason),
    `两种原因并存时应报「未开通」，实际：${blockedPick.reason}`);
  const blockedCatalog = formatCatalog([blockedBoth], {accountGroups: ['openai-mix']});
  const blockedLine = blockedCatalog.split('\n').find((line) => line.trim().startsWith('gpt-6.1-terra ')) || '';
  assert(blockedLine.includes('本账号未开通') && !blockedLine.includes('未就绪'),
    `--list-models 在两种原因并存时应显示「本账号未开通」而不是「未就绪」，实际行：${blockedLine}`);
  const cliBlocked = jsonOf(run(['--provider', 'ai12', '--fixture-dir', fixture, '--json']), '优先级对齐');
  const cliBlockedRow = find(cliBlocked.ai12.models, 'gemini-4-hydrogen-c');
  assert(cliBlockedRow.accountAvailable === false && cliBlockedRow.apiListed === false && cliBlockedRow.notReady === false,
    '两种原因并存时 CLI 也应优先记「未开通」（notReady 不得为 true）');

  // 单档 tier("base", …)：没有 `? :` 也要按系数出价，且扩展模态系数不能丢
  const single = find(ai12.models, 'gemini-3.1-flash-lite-preview');
  assert(single && single.mode === 'tiered' && single.input === 0.25 && single.output === 1.5 && single.cacheRead === 0.025,
    `单档表达式应为 ¥0.25/¥1.50/缓存 ¥0.025，实际 ${single && single.input}/${single && single.output}/${single && single.cacheRead}`);
  assert(single.extras && single.extras.ai === 0.5, `单档表达式的 ai 扩展项未折算：${JSON.stringify(single.extras)}`);
  assert(single.input !== 0.5, '单档表达式回退到了 model_ratio（0.25×2=0.5）');

  // 图像模型不参与 --kind chat 的筛选，单独用 --kind all 取
  const allKinds = jsonOf(run(['--provider', 'ai12', '--kind', 'all', '--fixture-dir', fixture, '--json']), '12AI all');
  const imageCount = find(allKinds.ai12.models, 'gemini-3-pro-image-count');
  assert(imageCount && imageCount.input === 2 && imageCount.output === 12 && imageCount.extras.img_o === 120,
    `img_o 单档表达式应为 ¥2/¥12 + img_o ¥120，实际 ${imageCount && imageCount.input}/${imageCount && imageCount.output}/${JSON.stringify(imageCount && imageCount.extras)}`);
  assert(imageCount.input !== 75, 'img_o 单档表达式回退到了 model_ratio 37.5（×2=75）');

  const broken = find(ai12.models, 'broken-tiered');
  assert(broken && broken.mode === 'unknown' && broken.input == null && broken.output == null && broken.perCall == null,
    `未知阶梯语法必须无价，实际 mode=${broken && broken.mode} input=${broken && broken.input}`);
  assert(broken.input !== 20, '未知阶梯语法回退到了 model_ratio（10×2=20）');

  for (const row of ai12.models) {
    for (const key of ['input', 'output', 'cacheRead', 'perCall']) {
      if (row[key] != null) assert(Number.isFinite(row[key]), `${row.id} 的 ${key} 不是有限数字：${row[key]}`);
    }
  }

  // 显式分组覆盖：openai-official-discount 的顶层倍率 2.5 → 5×2.5=12.5 / 30×2.5=75
  const grouped = jsonOf(run(['--provider', 'ai12', '--group', 'openai-official-discount', '--family', 'gpt', '--fixture-dir', fixture, '--json']), '--group');
  const solGrouped = find(grouped.ai12.models, 'gpt-5.6-sol');
  assert(solGrouped.input === 12.5 && solGrouped.output === 75, `--group 覆盖未生效：${solGrouped.input}/${solGrouped.output}`);
  assert(grouped.ai12.models.every((m) => m.family === 'gpt'), '--family gpt 未过滤掉其他家族');

  // 显式 --group 但分组不存在：必须告警，不能静默按 ×1 假装算对
  const unknownGroup = jsonOf(run(['--provider', 'ai12', '--group', 'no-such-group', '--fixture-dir', fixture, '--json']), '未知分组');
  assert(unknownGroup.ai12.groupUnknown === true, '--group 未知分组时 groupUnknown 未置 true');
  const unknownRow = unknownGroup.ai12.models.find((m) => m.input != null);
  assert(unknownRow && /未知分组/.test(unknownRow.note), `未知分组行未注明：${unknownRow && unknownRow.note}`);

  // ---------------------------------------------------------------- 2b) --token-info 零成本账单查询
  const tokenOut = jsonOf(run(['--provider', 'ai12', '--kind', 'chat', '--token-info', '--fixture-dir', fixture, '--json']), '--token-info');
  const info = tokenOut.ai12.tokenInfo;
  assert(info && info.ok === true, `令牌信息应加载成功：${JSON.stringify(info).slice(0, 200)}`);
  assert(info.unlimitedQuota === true, 'unlimited_quota 未读到');
  assert(info.totalUsedQuota === 50000000, `total_used 未读到：${info.totalUsedQuota}`);
  assert(info.cnyUsedByQuota === 100, `quota 口径应为 ¥100，实际 ${info.cnyUsedByQuota}`);
  assert(info.billingCents === 10000, `total_usage 未读到：${info.billingCents}`);
  assert(info.cnyUsedByBilling === 100, `美分口径应为 ¥100，实际 ${info.cnyUsedByBilling}`);
  assert(info.consistent === true, '两源换算结果应一致');
  assert(info.name && !info.name.includes('示例令牌'), `令牌名称未脱敏：${info.name}`);
  assert(!info.name.includes('字'), `脱敏结果不应暴露字数：${info.name}`);
  assert(/\*/.test(info.name), `脱敏结果应含掩码：${info.name}`);

  const tokenText = run(['--provider', 'ai12', '--kind', 'chat', '--token-info', '--fixture-dir', fixture]);
  assert(tokenText.status === 0, `--token-info 文本模式失败：${tokenText.stderr.slice(0, 200)}`);
  assert(tokenText.combined.includes('¥100.00'), '--token-info 未输出累计已用人民币金额');
  assert(tokenText.combined.includes('账单差值验真法'), '--token-info 未说明账单差值验真法');
  assert(tokenText.combined.includes('无限额度'), '--token-info 未输出额度状态');
  assert(!tokenText.combined.includes('示例令牌'), '--token-info 文本输出泄露了未脱敏的令牌名称');
  assert(!tokenText.combined.includes('\t'), '--token-info 输出含制表符，跨端显示会错位');

  // 缺 token fixture 时优雅降级，不能崩、不能编数字
  const noToken = run(['--provider', 'ai12', '--token-info', '--fixture-dir', partialFixture]);
  assert(noToken.status === 0, '缺令牌 fixture 时应优雅降级而不是退出非 0');
  assert(/未取到/.test(noToken.combined), '缺令牌 fixture 时未提示「未取到」');

  // ---------------------------------------------------------------- 3) GRS 公开价格页
  const grsChat = jsonOf(run(['--provider', 'grs', '--kind', 'chat', '--fixture-dir', fixture, '--json']), 'GRS chat');
  assert(grsChat.grs.pageOk === true, `GRS 价格页应解析成功：${JSON.stringify(grsChat.grs).slice(0, 200)}`);
  const g62 = find(grsChat.grs.models, 'gpt-6.2-sol', 'grs');
  assert(g62 && g62.input === 0.9 && g62.output === 4.5 && g62.cacheRead === 0.05,
    `GRS gpt-6.2-sol 应按 credits/20000 得 ¥0.9/¥4.5，实际 ${g62 && g62.input}/${g62 && g62.output}/${g62 && g62.cacheRead}`);
  const g38 = find(grsChat.grs.models, 'gemini-3.8-flash', 'grs');
  assert(g38 && g38.input === 0.6 && g38.output === 3.5, `GRS gemini-3.8-flash 价格不符：${g38 && g38.input}/${g38 && g38.output}`);

  // 页面 ¥ 与 credits/20000 偏差 > 1% 时必须给出异常提示，且以 credits 换算为准
  const mismatch = find(grsChat.grs.models, 'price-mismatch-probe', 'grs');
  assert(mismatch && mismatch.input === 0.6, `页面¥与credits不一致时应以 credits 换算（12,000/20,000=0.6），实际 ${mismatch && mismatch.input}`);
  assert(mismatch.priceWarnings && mismatch.priceWarnings.some((w) => /偏差/.test(w)),
    `页面¥与credits偏差未告警：${JSON.stringify(mismatch && mismatch.priceWarnings)}`);

  const grsImage = jsonOf(run(['--provider', 'grs', '--kind', 'image', '--fixture-dir', fixture, '--json']), 'GRS image');
  const image = find(grsImage.grs.models, 'gpt-image-2.6', 'grs');
  assert(image && image.perCall === 0.03 && image.mode === 'per_call', `GRS 图像应按 ¥0.03/次，实际 ${image && image.perCall}`);
  const maintenance = find(grsImage.grs.models, 'nanobanana-maintenance', 'grs');
  assert(maintenance && maintenance.maintenance === true, 'GRS 维护中标记未解析');

  const grsVideo = jsonOf(run(['--provider', 'grs', '--kind', 'video', '--fixture-dir', fixture, '--json']), 'GRS video');
  const video = find(grsVideo.grs.models, 'wan-3.0', 'grs');
  assert(video && video.perSecond === 0.135 && video.mode === 'per_second', `GRS 视频应按 ¥0.135/秒，实际 ${video && video.perSecond}`);
  assert(video.resolutions.length === 2 && video.resolutions[1].cny === 0.27, `GRS 视频分辨率档未解析：${JSON.stringify(video.resolutions)}`);
  assert(video.apiListed === false, 'GRS 价格页独有的视频模型应标「不在 /v1/models」');

  // ---------------------------------------------------------------- 4) 文本输出与加成列
  const text = run(['--kind', 'all', '--fixture-dir', fixture, '--markup', '1.2']);
  assert(text.status === 0, `--markup 文本模式失败：${text.stderr.slice(0, 200)}`);
  assert(text.combined.includes('×1.2'), '--markup 未输出加成列');
  assert(text.combined.includes('¥3.60/21.60'), '--markup 未按 1.2 倍计算 gpt-5.6-sol（应 ¥3.60/21.60）');
  assert(text.combined.includes('图像输出token(img_o) ¥120.00/M'), '文本输出未展示 img_o 扩展系数');
  assert(text.combined.includes('音频输入token(ai) ¥0.5/M'), '文本输出未展示 ai 扩展系数');
  assert(text.combined.includes('未开通'), '文本输出未标记未开通模型');
  assert(text.combined.includes('价格目录:') && text.combined.includes('换算:'), '文本输出缺少平台口径说明');
  assert(text.combined.includes('未就绪(不在/v1/models)'), '文本输出未标记「目录有价但 /v1/models 不返回」的假开通模型');
  assert(text.combined.includes('默认分组'), '文本表头未解释「默认分组 = auto」的路由语义');
  assert(text.combined.includes('充 ¥1 得 $1 额度'), '文本表头未解释 USD/CNY/充值价 1:1 口径');
  assert(text.combined.includes('auto_groups:'), '文本表头未列出 auto_groups');
  assert(!text.combined.includes('开通(未验API)'), '已有 /v1/models 清单时不应退化成「未验API」');

  // ---------------------------------------------------------------- 5) 价格页缺失的优雅降级
  const partial = jsonOf(run(['--provider', 'grs', '--fixture-dir', partialFixture, '--json']), 'GRS 价格页缺失');
  assert(partial.grs.pageOk === false, '价格页缺失时应标 pageOk=false');
  assert(partial.grs.models.length > 0, '价格页缺失时不应丢掉 /v1/models 的在架状态');
  const noPrice = find(partial.grs.models, 'gpt-6.2-sol', 'grs');
  assert(noPrice && noPrice.input == null && noPrice.priceMissing === true, '缺价格时应标「价格未取到」而不是编造数字');
  assert(/价格未取到/.test(run(['--provider', 'grs', '--fixture-dir', partialFixture]).combined), '文本输出未提示「价格未取到」');

  // 缺 /v1/models（或未配密钥）时不能把模型误标成「API未列」
  const noApi = jsonOf(run(['--provider', 'grs', '--fixture-dir', noApiFixture, '--json']), 'GRS 无 API 目录');
  assert(noApi.grs.apiOk === false, '缺 /v1/models 时 apiOk 应为 false');
  const noApiRow = find(noApi.grs.models, 'gpt-6.2-sol', 'grs');
  assert(noApiRow && noApiRow.apiListed === null, `缺 /v1/models 时 apiListed 应为 null（未知），实际 ${noApiRow && noApiRow.apiListed}`);
  const noApiText = run(['--provider', 'grs', '--fixture-dir', noApiFixture]).combined;
  assert(noApiText.includes('未知(未验API)'), '缺少 /v1/models 时状态列应显示「未知(未验API)」');
  assert(!noApiText.includes('不在 /v1/models'), '缺少 /v1/models 时不应误标「不在 /v1/models」');

  // 12AI 侧同理：没有 /v1/models 清单时只能标「未验API」，不能反过来把所有模型当成未就绪
  const noApiAi12 = run(['--provider', 'ai12', '--fixture-dir', partialFixture]);
  assert(noApiAi12.combined.includes('开通(未验API)'), '12AI 缺 /v1/models 清单时应标「开通(未验API)」');
  assert(!noApiAi12.combined.includes('未就绪'), '12AI 缺 /v1/models 清单时不应把模型误标「未就绪」');

  console.log(`PASS 上游人民币计价离线回归 ${passed} 条断言（tiered_expr / group_ratio / 按次 / 分组未开通 / GRS credits / CLI 契约）`);
} finally {
  rmSync(fixture, {recursive: true, force: true});
}
