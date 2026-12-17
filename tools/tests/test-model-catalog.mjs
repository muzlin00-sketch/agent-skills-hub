#!/usr/bin/env node
/**
 * 模型目录内核回归：Google 图片模型的产品世代换算与 image 画像选型。
 *
 * 锁住三条最容易退化的性质：
 *   1. Nano Banana 产品世代 ≠ API ID 版本号：NB3(3) > NB2.1(2.1) > NB2(`gemini-3.1-flash-image`, 2)；
 *      直接拿 3.1 和 3 比大小会把半年前的 NB2 排在最新的 NB3 前面。
 *   2. 图片世代换算只对 Google 图片产品线生效，对话模型（gemini-3.1-pro / gemini-4-carbon / gpt-6.2）
 *      与 gpt 图片模型的 ID 版本号口径不受影响。
 *   3. image 画像按「家族 → 世代降序 → 单次价升序 → id」选型，并排除 lite 廉价线。
 * 纯函数测试，不联网、不读写真实目录缓存。
 */
import {
  familyOf,
  generationOf,
  nanoBananaGenerationOf,
  kindOf,
  selectModel,
  findModel,
  assignTiers,
  refreshGenerations,
  buildCatalog,
} from '../lib/model_catalog.mjs';

let pass = 0, fail = 0;
const eq = (label, actual, expected) => {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a === e) { pass++; return; }
  fail++;
  console.error(`FAIL ${label}\n  期望 ${e}\n  实际 ${a}`);
};
const ok = (label, cond) => eq(label, !!cond, true);

// —— 1. Google 图片模型：Nano Banana 产品世代 ↔ API ID 错位映射 ——
eq('NB3：gemini-nano-banana-3 的产品世代是 3', generationOf('gemini-nano-banana-3'), 3);
eq('NB2.1：gemini-nano-banana-2.1 的产品世代是 2.1', generationOf('gemini-nano-banana-2.1'), 2.1);
eq('NB2：gemini-3.1-flash-image 的产品世代是 2（不是 API 版本 3.1）', generationOf('gemini-3.1-flash-image'), 2);
eq('NB2 的 -count 渠道变体同属产品世代 2', generationOf('gemini-3.1-flash-image-count'), 2);
eq('NB2 的 -preview 渠道与稳定版同属产品世代 2', generationOf('gemini-3.1-flash-image-preview'), 2);
eq('NB2 Lite 同属产品世代 2', generationOf('gemini-3.1-flash-lite-image'), 2);
eq('NB Pro：gemini-3-pro-image 与 NB2 同波次，是产品世代 2', generationOf('gemini-3-pro-image'), 2);
eq('NB Pro 的 -preview 渠道与稳定版同属产品世代 2', generationOf('gemini-3-pro-image-preview'), 2);
eq('NB 初代：gemini-2.5-flash-image 的产品世代是 1', generationOf('gemini-2.5-flash-image'), 1);

ok('产品世代排序：NB3 > NB2.1 > NB2 > NB1',
  generationOf('gemini-nano-banana-3') > generationOf('gemini-nano-banana-2.1')
  && generationOf('gemini-nano-banana-2.1') > generationOf('gemini-3.1-flash-image')
  && generationOf('gemini-3.1-flash-image') > generationOf('gemini-2.5-flash-image'));
ok('错位防线：NB2 的 API 版本 3.1 不得被当成产品世代压过 NB3',
  generationOf('gemini-3.1-flash-image') < generationOf('gemini-nano-banana-3'));

// —— 1.5 GRS 用产品名当 ID（nano-banana*）：必须与 12AI 的 gemini 图片线同族同世代 ——
eq('GRS ID nano-banana-2 归入 gemini 家族', familyOf('nano-banana-2'), 'gemini');
eq('GRS ID nano-banana-pro 归入 gemini 家族', familyOf('nano-banana-pro'), 'gemini');
eq('GRS ID nano-banana-2.1 归入 gemini 家族', familyOf('nano-banana-2.1'), 'gemini');
eq('无前缀的 nano-banana 也归入 gemini 家族', familyOf('nano-banana'), 'gemini');
eq('nano-banana-* 的 kindOf 是 image，不会进对话画像', kindOf('nano-banana-2'), 'image');
eq('nano-banana-pro = NB Pro 线，产品世代 2', nanoBananaGenerationOf('nano-banana-pro'), 2);
eq('nano-banana-pro-vip 渠道变体同属 NB Pro（2）', nanoBananaGenerationOf('nano-banana-pro-vip'), 2);
eq('nano-banana-2 = NB2（2）', nanoBananaGenerationOf('nano-banana-2'), 2);
eq('nano-banana-2-lite = NB2 Lite（2）', nanoBananaGenerationOf('nano-banana-2-lite'), 2);
eq('nano-banana-2.1 = NB2.1（2.1）', nanoBananaGenerationOf('nano-banana-2.1'), 2.1);
eq('nano-banana-3 = NB3（3）', nanoBananaGenerationOf('nano-banana-3'), 3);
eq('无编号的 nano-banana = 初代（1）', nanoBananaGenerationOf('nano-banana'), 1);
eq('nano-banana-fast = 初代（1）', nanoBananaGenerationOf('nano-banana-fast'), 1);
eq('gemini-nano-banana-pro 若出现同属 NB Pro（2）', nanoBananaGenerationOf('gemini-nano-banana-pro'), 2);
eq('GRS nano-banana-2.1 的 generation 与 12AI gemini-nano-banana-2.1 对齐',
  generationOf('nano-banana-2.1'), generationOf('gemini-nano-banana-2.1'));
eq('GRS nano-banana-2-lite 的 generation 与 12AI gemini-3.1-flash-lite-image 对齐',
  generationOf('nano-banana-2-lite'), generationOf('gemini-3.1-flash-lite-image'));

// GRS /v1/models 只给 ID：目录构建曾因 familyOf('nano-banana*') === null 把整批条目丢弃
const grsCatalog = buildCatalog([], ['nano-banana-2', 'nano-banana-pro', 'nano-banana-2.1']);
eq('buildCatalog 纳管 GRS nano-banana 三款（不再被整批丢弃）', grsCatalog.length, 3);
eq('目录里的 GRS 条目家族是 gemini', grsCatalog.every((m) => m.family === 'gemini'), true);
eq('目录里的 GRS 条目用途是 image', grsCatalog.every((m) => m.kind === 'image'), true);
eq('目录里的 GRS 条目世代按产品世代换算',
  grsCatalog.map((m) => m.generation).sort((a, b) => a - b), [2, 2, 2.1]);

// —— 2. 对话模型与非 Google 图片模型的世代口径不受影响 ——
eq('对话模型 gemini-3.1-pro 仍是 3.1', generationOf('gemini-3.1-pro'), 3.1);
eq('对话模型 gemini-4-carbon 仍是 4', generationOf('gemini-4-carbon'), 4);
eq('对话模型 gpt-6.2-sol 仍是 6.2', generationOf('gpt-6.2-sol'), 6.2);
eq('对话模型 claude-opus-5-5 仍是 5.5', generationOf('claude-opus-5-5'), 5.5);
eq('gpt 图片模型 gpt-image-2.6 仍按 ID 版本号 2.6', generationOf('gpt-image-2.6'), 2.6);
eq('nanoBananaGenerationOf 不接管对话模型', nanoBananaGenerationOf('gemini-3.1-pro'), null);
eq('nanoBananaGenerationOf 不接管非 Google 模型', nanoBananaGenerationOf('gpt-image-2.6'), null);
eq('未覆盖的新版本号体系不猜，回退 ID 版本号', generationOf('gemini-4-flash-image'), 4);
eq('图片模型仍归类为 image', kindOf('gemini-nano-banana-3'), 'image');

// —— 2.5 缓存载入时按当前规则重算 generation（旧缓存 gen 0 不能拖住选型） ——
const refreshed = refreshGenerations([
  { id: 'gemini-nano-banana-3', generation: 0, tier: null },
  { id: 'nano-banana-2.1', generation: 0, kind: 'image' },
  { id: 'gemini-3.1-flash-image', generation: 3.1 },
  { id: 'gemini-3.1-pro', generation: 3.1 },
  null,
]);
eq('缓存刷新：gemini-nano-banana-3 旧 gen 0 → 3', refreshed[0].generation, 3);
eq('缓存刷新：GRS nano-banana-2.1 旧 gen 0 → 2.1', refreshed[1].generation, 2.1);
eq('缓存刷新：gemini-3.1-flash-image 旧 gen 3.1 → 产品世代 2', refreshed[2].generation, 2);
eq('缓存刷新：对话模型 gemini-3.1-pro 保持 3.1', refreshed[3].generation, 3.1);
eq('缓存刷新：保留条目其他字段', refreshed[1].kind, 'image');
eq('缓存刷新：空条目原样返回', refreshed[4], null);

// —— 3. image 画像选型 ——
const mkImage = (id, pricePerCall, extra = {}) => ({
  id,
  provider: 'twelveai',
  family: id.startsWith('gpt') ? 'gpt' : 'gemini',
  generation: generationOf(id),
  quotaType: 1,
  kind: 'image',
  inPrice: null,
  outPrice: null,
  pricePerCall,
  accountAvailable: true,
  apiListed: true,
  enableGroups: [],
  vision: true,
  releasedAt: null,
  protocols: [],
  ...extra,
});

const imageModels = [
  mkImage('gemini-3.1-flash-image', 0.12),
  mkImage('gemini-3.1-flash-lite-image', 0.05),
  mkImage('gemini-3-pro-image', 0.25),
  mkImage('gemini-nano-banana-2.1', 0.12),
  mkImage('gemini-nano-banana-3', 0.12),
  mkImage('gpt-image-2.6-flare', 2.5),
];

eq('image 画像取产品世代最新的 NB3',
  selectModel(imageModels, { profile: 'image' }).entry.id, 'gemini-nano-banana-3');
eq('去掉 NB3 后取 NB2.1',
  selectModel(imageModels.filter((m) => m.id !== 'gemini-nano-banana-3'), { profile: 'image' }).entry.id,
  'gemini-nano-banana-2.1');
eq('同属 NB2 代时按单次价升序：flash-image 胜 pro',
  selectModel(imageModels.filter((m) => !/nano-banana-(2\.1|3)$/.test(m.id)), { profile: 'image' }).entry.id,
  'gemini-3.1-flash-image');
eq('image 画像排除 lite（即使 lite 最便宜）',
  selectModel(imageModels.filter((m) => m.id !== 'gemini-nano-banana-3' && m.id !== 'gemini-nano-banana-2.1' && m.id !== 'gemini-3.1-flash-image'), { profile: 'image' }).entry.id,
  'gemini-3-pro-image');
eq('候选只剩 lite 时宁可不选',
  selectModel([mkImage('gemini-3.1-flash-lite-image', 0.01)], { profile: 'image' }).entry, null);
eq('image 画像不跨家族抢 gemini（gpt 图片模型只在没有 gemini 候选时兜底）',
  selectModel([mkImage('gpt-image-2.6-flare', 0.01)], { profile: 'image' }).entry.id, 'gpt-image-2.6-flare');
ok('NB Pro 仍在目录中、可按 id 显式点名', !!findModel(imageModels, 'gemini-3-pro-image'));
eq('无价的同代图像条目排在有价条目之后（价格不是 Infinity 相减）',
  selectModel([mkImage('gemini-3-pro-image', null), mkImage('gemini-3-pro-image-count', 0.2)], { profile: 'image' }).entry.id,
  'gemini-3-pro-image-count');
eq('按次计价比价：priceRef 继承价也参与排名（有价者胜无价者）',
  selectModel([
    mkImage('gemini-3-pro-image', null),
    { ...mkImage('gemini-3-pro-image-count', null), priceRef: { provider: 'twelveai', inPrice: 0.01, outPrice: null } },
  ], { profile: 'image' }).entry.id,
  'gemini-3-pro-image-count');
// GRS 产品名 ID 与 12AI 同代时按平台顺序优先 12AI，但 GRS 条目必须仍在候选里
const mixedPlatform = [
  { ...mkImage('nano-banana-2.1', 0.12), provider: 'grs', priceRef: null },
  mkImage('gemini-nano-banana-2.1', 0.12),
];
eq('同代同价时 GRS 条目与 12AI 条目同台候选，12AI 优先',
  selectModel(mixedPlatform, { profile: 'image' }).entry.id, 'gemini-nano-banana-2.1');
const grsOnly = [{ ...mkImage('nano-banana-3', 0.12), provider: 'grs', priceRef: null }];
eq('只有 GRS 条目时产品名 ID 可被 image 画像选中',
  selectModel(grsOnly, { profile: 'image' }).entry.id, 'nano-banana-3');

// —— 4. 对话选型不受图片世代改动影响（用真实档位重算路径） ——
const mkChat = (id, inPrice) => ({
  id,
  provider: 'twelveai',
  family: id.startsWith('gemini') ? 'gemini' : 'gpt',
  generation: generationOf(id),
  quotaType: 0,
  kind: 'chat',
  inPrice,
  outPrice: inPrice * 5,
  pricePerCall: null,
  accountAvailable: true,
  apiListed: true,
  enableGroups: [],
  vision: true,
});
const chatModels = assignTiers([
  mkChat('gpt-6.2-astra', 4),
  mkChat('gpt-6.2-sol', 1),
  mkChat('gemini-4-carbon', 2),
  mkChat('gemini-4-neon', 1.5),
  mkChat('gemini-4-argon', 1),
  mkChat('gemini-4-hydrogen', 0.75),
]);
eq('premium 画像仍选对话旗舰 gpt-6.2-astra',
  selectModel(chatModels, { profile: 'premium' }).entry.id, 'gpt-6.2-astra');
eq('review 画像仍选 GPT 当代中端 gpt-6.2-sol',
  selectModel(chatModels, { profile: 'review' }).entry.id, 'gpt-6.2-sol');

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
