#!/usr/bin/env node
// 环境依赖：company（公司内网/开发主机，离职或换环境即失效；本机不依赖此项也可运行）
// image_call.mjs - 绘图子代理：型号以 --list-models 的实时目录为准；未显式 -m 时用内置兜底型号保证可执行（非推荐值），其余模型按目录决定平台；生成后下载到本地
// 接口: POST {GRS_BASE_URL}/v1/api/generate (replyType=async)
//      -> GET {GRS_BASE_URL}/v1/api/result?id=<taskId>
// 参数逻辑移植自平台生产实现（已验证）

import { readFileSync, writeFileSync, mkdirSync } from 'fs';
import { resolve, join } from 'path';
import { parseArgs } from 'util';
import { randomUUID } from 'crypto';
import { getCredential } from '../../../tools/lib/credential_store.mjs';
import { PLATFORMS, runtimeEnvPaths, readKeyFromEnvFiles } from '../../../tools/lib/platform.mjs';
import { loadCatalog } from '../../../tools/lib/model_catalog.mjs';
import { getConfig } from '../../../tools/lib/config.mjs';

const CONFIG = {
  baseUrl: PLATFORMS.grs.baseUrl(),
  timeoutSec: Number(process.env.GRS_TIMEOUT_SEC || 600),
  maxDownloadBytes: Number(getConfig('outputs.image-max-download-mb', {fallback: 50}) || 50) * 1024 * 1024,
  // 12ai 平台（备用图像模型，如 Nano Banana Pro 稳定版）
  twelveai: {
    baseUrl: PLATFORMS.ai12.baseUrl(),
    timeoutSec: Number(process.env.AI12_TIMEOUT_SEC || 900),
    maxDownloadBytes: Number(getConfig('outputs.image-max-download-mb', {fallback: 50}) || 50) * 1024 * 1024,
  },
  // 候选文件只来自配置键 runtime.env-file（规范名 APP_RUNTIME_ENV，历史名在注册表的 envAliases 里，
  // 这里不再抄一遍变量名——抄一份就多一处会漂移的私人代号）。不设则该回退整体跳过。
  get runtimeEnvKeyPaths() {
    return runtimeEnvPaths(getConfig('runtime.env-file', {fallback: null}));
  },
  // 本表是**协议适配层**（决定走哪个平台、用哪些参数字段），不是当期可用型号全表；表外型号会回查实时目录。
  //
  // Google 图片模型在产品端叫 Nano Banana、API 端混用 `gemini-*-image` 与 `gemini-nano-banana-*`，
  // 且产品世代与 API 版本号错位：`gemini-3.1-flash-image` 是 Nano Banana 2，`gemini-nano-banana-3`
  // 才是 Nano Banana 3。不要按 ID 里的数字猜世代；权威映射与各代档位/参考图上限见
  // knowledge/知识库/内容制作类/生图模型选型.md。
  //
  // tierField: 档位字段名——nano-banana 系列与 gpt-image-2-vip 均用 imageSize（GRS 生产验证）。
  // gpt-image-2-vip 的比例需像素值：按档位×比例查 VIP_PIXELS（对齐业务平台 grs.provider.js）。
  // sizes 是该型号支持的档位，只用于 --list-models 展示与 -z 预校验（未知型号不拦）。
  models: {
    'gpt-image-2':        { tierField: null },
    // GRS 档位以 GRS 官方文档为准：nano-banana 系只有 1K/2K/4K（512 仅 12AI gemini-3.1-flash-image 支持）
    'nano-banana-2':      { tierField: 'imageSize', sizes: ['1K', '2K', '4K'] },
    'nano-banana-2-lite': { tierField: 'imageSize', sizes: ['1K'] },
    'nano-banana-2.1':    { tierField: 'imageSize', sizes: ['1K', '2K', '4K'] },
    'nano-banana-pro':    { tierField: 'imageSize', sizes: ['1K', '2K', '4K'] },
    'gpt-image-2-vip':    { tierField: 'imageSize', sizes: ['1K', '2K', '4K'], vipPixelRatio: true },
    // 12AI：Nano Banana Pro 稳定版别名。apiName 用 GA 稳定版；`-preview` 是另一条独立渠道，单独保留在下面。
    'nano-banana-pro-stable': { tierField: 'imageSize', provider: 'twelveai', apiName: 'gemini-3-pro-image', type: 'gemini', sizes: ['1K', '2K', '4K'] },
    'gemini-3-pro-image': { tierField: 'imageSize', provider: 'twelveai', apiName: 'gemini-3-pro-image', type: 'gemini', sizes: ['1K', '2K', '4K'] },
    // `-preview` 渠道：官方 2026-06-25 关停，但中转平台仍可能作为独立计费渠道保留；不经用户确认不合并/删除。
    'gemini-3-pro-image-preview': { tierField: 'imageSize', provider: 'twelveai', apiName: 'gemini-3-pro-image-preview', type: 'gemini', sizes: ['1K', '2K', '4K'] },
    // Nano Banana 2（Gemini 3.1 Flash Image）：0.5K(512) / 1K / 2K / 4K
    'gemini-3.1-flash-image': { tierField: 'imageSize', provider: 'twelveai', apiName: 'gemini-3.1-flash-image', type: 'gemini', sizes: ['512', '1K', '2K', '4K'] },
    // Nano Banana 2 Lite：轻量低价 1K 档
    'gemini-3.1-flash-lite-image': { tierField: 'imageSize', provider: 'twelveai', apiName: 'gemini-3.1-flash-lite-image', type: 'gemini', sizes: ['1K'] },
    // Nano Banana 2.1：1K / 2K / 4K
    'gemini-nano-banana-2.1': { tierField: 'imageSize', provider: 'twelveai', apiName: 'gemini-nano-banana-2.1', type: 'gemini', sizes: ['1K', '2K', '4K'] },
    // Nano Banana 3：1K / 2K / 4K / 8K，支持 background:"transparent" 直出 RGBA PNG
    'gemini-nano-banana-3': { tierField: 'imageSize', provider: 'twelveai', apiName: 'gemini-nano-banana-3', type: 'gemini', sizes: ['1K', '2K', '4K', '8K'] },
  },
};

/**
 * 用户选「自动比例」时传的值。各通道口径不同：
 * - GRS `/v1/api/generate` 原生支持 `aspectRatio: "auto"`，原样透传；
 * - 12AI Gemini 异步接口不认识 `aspect_ratio: "auto"`（会静默剥掉退回 1:1），封装层要省略该字段；
 * - 12AI GPT 系用像素 `size`，收到 auto 时按默认尺寸处理。
 * 所以 isAutoRatio 只用在 12AI 两个分支，GRS 分支保持透传。
 */
const AUTO_RATIO_VALUES = new Set(['auto', 'automatic', 'default', '自动', '自动比例']);

function isAutoRatio(value) {
  return AUTO_RATIO_VALUES.has(String(value || '').trim().toLowerCase());
}

/** gpt-image-2-vip 像素表：档位 × 比例 → 像素（GRS 生产验证，源：业务平台 grs.provider.js）。 */
const VIP_PIXELS = {
  '1K': { '21:9': '1280x544', '16:9': '1280x720', '4:3': '1280x960', '1:1': '1024x1024', '3:4': '960x1280', '9:16': '720x1280' },
  '2K': { '21:9': '2048x880', '16:9': '2048x1152', '4:3': '2048x1536', '1:1': '2048x2048', '3:4': '1536x2048', '9:16': '1152x2048' },
  '4K': { '21:9': '3840x1648', '16:9': '3840x2160', '4:3': '3312x2480', '1:1': '2880x2880', '3:4': '2480x3312', '9:16': '2160x3840' },
};

// ------------------------------------------------------------
// 密钥与 Base URL：GRS_API_KEY / GRS_BASE_URL 环境变量优先，
// 其次读取统一 vault，再读取配置键 runtime.env-file 显式指定的 runtime.env（仅密钥；未设置即跳过）。
// ------------------------------------------------------------
function resolveCredential(platform = 'grs') {
  const envName = platform === 'twelveai' ? 'AI12_API_KEY' : 'GRS_API_KEY';
  if (process.env[envName]) return { key: process.env[envName], source: 'env' };
  if (platform === 'twelveai' && process.env.TWELVEAI_API_KEY) {
    return { key: process.env.TWELVEAI_API_KEY, source: 'env:TWELVEAI_API_KEY' };
  }
  const credentialId = platform === 'twelveai' ? 'ai12/api-key' : 'grs/api-key';
  const vaultKey = getCredential(credentialId);
  if (vaultKey) return { key: vaultKey, source: `vault:${credentialId}` };
  const fromFile = readKeyFromEnvFiles(CONFIG.runtimeEnvKeyPaths, envName);
  if (fromFile) return fromFile;
  return null;
}

const USAGE = `绘图子代理 - Grsai Image Caller

用法:
  node image_call.mjs [选项]

选项:
  -m, --model <name>    模型: 用 --list-models 查当期目录后指定；不给则用内置兜底型号（仅保证可跑，非推荐）
                         （12AI 型号走 12AI 协议，其余走 GRS）
  -p, --prompt <text>   提示词（内联文本）
  -f, --file <path>     从文件读取提示词
      --stdin           从标准输入读取提示词（与 -p/-f 二选一）
  -r, --ratio <ratio>   宽高比: 1:1 / 16:9 / 9:16 / 4:3 / 3:4 / 21:9 / 2:3 / 3:2，或像素值（如 1024x1024，gpt-image-2）；
                        auto = 自动比例（GRS 原样透传；12AI Gemini 省略该字段由上游默认，GPT 系按默认尺寸）
  -b, --background <m>  背景: auto（默认，不传字段）/ transparent（12AI 异步接口实测支持，直出 RGBA 透明 PNG；文档站暂未收录）
  -z, --size <tier>     档位: 按型号能力传 512 / 1K / 2K / 4K / 8K（vip / nano-banana 发送 imageSize；12AI 用 image_size）
  -i, --image <path>    参考图路径（可多次，图生图；本地文件自动转 base64 data URL，也支持 data URL / http URL）
  -o, --output-dir <p>  下载目录（默认 ./artifacts/images）
      --no-download     只返回远程 URL，不下载到本地
      --json            结构化 JSON 输出（含 taskId/本地路径/耗时）
  -t, --timeout <sec>   总轮询超时（默认 600 秒）
  -q, --quiet           静默（日志走 stderr，stdout 只留结果路径/JSON）
      --list-models     列出可用模型
  -h, --help            显示帮助

示例:
  node image_call.mjs -p "一只戴帽子的柴犬，水彩风格"
  node image_call.mjs -m gpt-image-2 -p "赛博朋克城市夜景" -r 16:9
  node image_call.mjs -m nano-banana-pro -p "产品概念图" -z 2K --json
  node image_call.mjs -m gemini-nano-banana-3 -p "透明背景的游戏道具图标" -r auto -z 2K --json
  node image_call.mjs -m gpt-image-2-vip -p "产品主图" -r 16:9 -z 4K --json
  Get-Content -Raw prompt.txt | node image_call.mjs --stdin -m nano-banana-pro
`;

function log(msg) {
  process.stderr.write(`[img] ${msg}\n`);
}

async function submitTask(apiKey, params) {
  const { model, prompt, images, aspectRatio, imageSize, background } = params;
  const cfg = CONFIG.models[model];
  if (cfg.provider === 'twelveai') {
    // 12ai：POST /v1/task/submit，input 内用 aspect_ratio + image_size（Gemini 类模型）
    // 12AI：Gemini 系用 image_size(1K/2K/4K)；GPT 系用 quality(low/medium/high/xhigh/max)
    const isGpt = /^gpt-image/i.test(cfg.apiName || model);
    const input = { prompt };
    // 2026-12-09 实测：12AI 异步接口的 Nano Banana 3 与 GPT Image 系接受 background:"transparent"，
    // 直出 RGBA 透明 PNG（details 原样回显），但文档站暂未收录。
    if (background === 'transparent') input.background = 'transparent';
    if (isGpt) {
      // GPT 系要像素尺寸 + quality 档位，不接受比例串与 image_size
      // 12AI 要求宽、高都能被 16 整除；4:3 / 3:4 必须用精确比例尺寸，
      // 原 1024x1365、1365x1024 的 1365 不合法，提交即报 Invalid size。
      const px = {
        '1:1': '1024x1024', '16:9': '1824x1024', '9:16': '1024x1824',
        '4:3': '1536x1152', '3:4': '1152x1536', '3:2': '1536x1024',
        '2:3': '1024x1536', '21:9': '2048x880',
      };
      const map = { '1K': 'medium', '2K': 'high', '4K': 'xhigh' };
      // 自动比例按 1:1 取像素尺寸（GPT 系不接受 auto 这类枚举值）
      input.size = px[isAutoRatio(aspectRatio) ? '1:1' : aspectRatio] || '1824x1024';
      input.quality = map[imageSize] || 'high';
    } else {
      // 「自动比例」不传字段：12AI 会把 aspect_ratio:"auto" 静默剥掉退回 1:1，
      // 省略后才能保留「跟随参考图比例 / 文生图默认 1:1」的语义。
      if (!isAutoRatio(aspectRatio)) input.aspect_ratio = aspectRatio || '1:1';
      input.image_size = imageSize || '1K';
    }
    if (images.length) input.images = images;
    const resp = await fetch(`${CONFIG.twelveai.baseUrl}/v1/task/submit`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: cfg.apiName || model, input }),
    });
    if (!resp.ok) {
      const text = await resp.text();
      throw new Error(`12ai 提交失败 HTTP ${resp.status}: ${text.slice(0, 500)}`);
    }
    const data = await resp.json();
    if (!data?.id) throw new Error(`12ai 提交失败（无 task id）: ${JSON.stringify(data)}`);
    return data;
  }
  // gpt-image-2-vip：比例字符串（16:9 等）按档位查像素表；像素值原样透传
  // GRS 原生支持 aspectRatio:"auto"，原样透传，不要替换成固定比例。
  let ar = aspectRatio || '1:1';
  if (cfg.vipPixelRatio && !/x/.test(ar)) {
    ar = (VIP_PIXELS[imageSize || '1K'] || VIP_PIXELS['1K'])[ar] || ar;
  }
  if (background === 'transparent') {
    log('警告: GRS 通道未验证 background 参数，忽略 --background transparent');
  }
  const payload = {
    model,
    prompt,
    images,
    aspectRatio: ar,
    replyType: 'async',
  };
  if (cfg.tierField) payload[cfg.tierField] = imageSize || '1K';

  const resp = await fetch(`${CONFIG.baseUrl}/v1/api/generate`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!resp.ok) {
    const text = await resp.text();
    throw new Error(`提交失败 HTTP ${resp.status}: ${text.slice(0, 500)}`);
  }
  const data = await resp.json();
  if (!data?.id) throw new Error(`提交失败（无 task id）: ${JSON.stringify(data)}`);
  return data;
}

async function pollTask(apiKey, taskId, timeoutSec, provider = 'grs') {
  const deadline = Date.now() + timeoutSec * 1000;
  let intervalMs = 2000;
  let transientRetries = 0;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, intervalMs));
    try {
      const resp = provider === 'twelveai'
        ? await fetch(`${CONFIG.twelveai.baseUrl}/v1/task/${encodeURIComponent(taskId)}`, {
            headers: { Authorization: `Bearer ${apiKey}` },
          })
        : await fetch(`${CONFIG.baseUrl}/v1/api/result?id=${encodeURIComponent(taskId)}`, {
            headers: { Authorization: `Bearer ${apiKey}` },
          });
      if (!resp.ok) {
        const err = new Error(`HTTP ${resp.status}`);
        err.status = resp.status;
        throw err;
      }
      const data = await resp.json();
      if (provider === 'twelveai' && (data.status === 'completed' || data.status === 'partial_completed')) {
        const urls = (data.outputs || []).filter(Boolean);
        return { status: 'succeeded', urls, taskId };
      }
      if (provider === 'twelveai' && data.status === 'failed') {
        const err = new Error(data.error || '12ai 生成失败');
        err.taskStatus = data.status;
        throw err;
      }
      if (data.status === 'succeeded') {
        const urls = (data.results || []).map((r) => r.url).filter(Boolean);
        return { status: 'succeeded', urls, taskId };
      }
      if (data.status === 'failed' || data.status === 'violation') {
        const err = new Error(data.error || '生成失败');
        err.taskStatus = data.status;
        throw err;
      }
      intervalMs = Math.min(Math.round(intervalMs * 1.5), 10000);
      transientRetries = 0;
    } catch (e) {
      const transient = (e.status >= 500 || e.status === 429) ||
        (e.cause && ['ECONNRESET', 'ETIMEDOUT', 'ECONNREFUSED'].includes(e.cause.code));
      if (transient && transientRetries < 3) {
        transientRetries++;
        intervalMs = Math.min(intervalMs * 2, 10000);
        continue;
      }
      throw e;
    }
  }
  return { status: 'timeout', urls: [], taskId };
}

async function downloadImage(url, outputDir, requestId, maxBytes) {
  if (!url.startsWith('https://')) {
    throw new Error(`拒绝非 HTTPS 下载: ${url}`);
  }
  const resp = await fetch(url);
  if (!resp.ok) throw new Error(`下载失败 HTTP ${resp.status}: ${url}`);
  const buf = Buffer.from(await resp.arrayBuffer());
  if (buf.length === 0) throw new Error('下载内容为空');
  if (buf.length > maxBytes) {
    throw new Error(`图片超过大小限制 (${(buf.length / 1024 / 1024).toFixed(1)}MB > ${Math.round(maxBytes / 1024 / 1024)}MB)`);
  }
  const ct = resp.headers.get('content-type') || 'image/png';
  let ext = (ct.split('/')[1] || 'png').replace(/[^\w]/g, '');
  if (ext === 'jpeg') ext = 'jpg';
  const dir = join(outputDir, requestId);
  mkdirSync(dir, { recursive: true });
  const localPath = join(dir, `image-1.${ext}`);
  writeFileSync(localPath, buf);
  return { url, localPath, mimeType: ct, size: buf.length };
}

async function main() {
  const { values, positionals } = parseArgs({
    options: {
      model:      { type: 'string', short: 'm' },
      prompt:     { type: 'string', short: 'p' },
      file:       { type: 'string', short: 'f' },
      stdin:      { type: 'boolean' },
      ratio:      { type: 'string', short: 'r' },
      background: { type: 'string', short: 'b' },
      size:       { type: 'string', short: 'z' },
      image:      { type: 'string', short: 'i', multiple: true },
      'output-dir': { type: 'string', short: 'o' },
      'no-download': { type: 'boolean' },
      json:       { type: 'boolean' },
      timeout:    { type: 'string', short: 't' },
      quiet:      { type: 'boolean', short: 'q' },
      'list-models': { type: 'boolean' },
      help:       { type: 'boolean', short: 'h' },
    },
    allowPositionals: true,
  });

  if (positionals.length > 0) {
    log(`错误: 不支持位置参数: ${positionals.join(' ')}`);
    process.exit(1);
  }
  if (values.help) {
    process.stdout.write(USAGE);
    process.exit(0);
  }
  if (values['list-models']) {
    // 实时拉取上游目录（12AI /api/pricing + GRS /v1/models，带缓存）
    let cataloged = null;
    try {
      const { models } = await loadCatalog({});
      cataloged = (models || []).filter((m) => (m.kind || '') === 'image');
    } catch (e) {
      log(`目录拉取失败，仅列本地白名单：${e.message}`);
    }
    if (cataloged && cataloged.length) {
      log(`上游图像模型 ${cataloged.length} 个（实时目录）：`);
      for (const m of cataloged) {
        const tasks = m.tasks ? Object.entries(m.tasks).map(([k, v]) => `${k}#${v}`).join(',') : '';
        log(`  ${String(m.id || '').padEnd(30)} ${String(m.provider || '').padEnd(9)} ${tasks}`);
      }
      log('');
    }
    log('本地白名单（协议已适配，可直接 -m）：');
    for (const [name, cfg] of Object.entries(CONFIG.models)) {
      const tierDesc = cfg.tierField ? `${cfg.tierField}=${(cfg.sizes || ['1K', '2K', '4K']).join('/')}` : '无档位';
      log(`  ${name}  ${tierDesc}${cfg.provider === 'twelveai' ? '  [12ai]' : ''}`);
    }
    process.exit(0);
  }

  const sources = [values.prompt, values.file, values.stdin].filter(Boolean).length;
  if (sources > 1) {
    log('错误: -p / -f / --stdin 只能使用一个提示词来源');
    process.exit(1);
  }
  let prompt = values.prompt || '';
  if (values.file) {
    try {
      prompt = readFileSync(resolve(values.file), 'utf-8');
    } catch (e) {
      log(`错误: 无法读取文件 "${values.file}": ${e.message}`);
      process.exit(1);
    }
  } else if (values.stdin) {
    try {
      prompt = readFileSync(0, 'utf-8');
    } catch (e) {
      log(`错误: 无法读取 stdin: ${e.message}`);
      process.exit(1);
    }
  }
  if (!prompt.trim()) {
    log('错误: 请提供提示词 (-p / -f / --stdin)');
    process.exit(1);
  }
  const background = String(values.background || 'auto').trim().toLowerCase();
  if (!['auto', 'transparent'].includes(background)) {
    log(`错误: --background 只支持 auto / transparent，收到 "${values.background}"`);
    process.exit(1);
  }

  const model = values.model || getConfig('runtime.ai12-image-model', { fallback: 'gemini-3-pro-image' }) || 'gemini-3-pro-image';
  let cfg = CONFIG.models[model];
  if (!cfg) {
    // 白名单外：查实时目录，按平台协议直调（12AI 走 /v1/task/submit，GRS 走 /v1/api/generate）
    try {
      const { models } = await loadCatalog({});
      const hit = (models || []).find((m) => m.id === model && m.provider === 'twelveai')
        || (models || []).find((m) => m.id === model);
      if (hit) {
        cfg = { provider: hit.provider, apiName: model, tierField: 'imageSize' };
        CONFIG.models[model] = cfg; // submitTask 内部按 CONFIG 查配置
      }
    } catch { /* 目录不可用则按未知模型处理 */ }
  }
  if (!cfg) {
    log(`错误: 未知模型 "${model}"；用 --list-models 看上游可用型号`);
    process.exit(1);
  }
  if (values.size && !cfg.tierField) {
    log(`警告: 模型 ${model} 不支持档位参数，忽略 -z ${values.size}`);
  }
  if (values.size && cfg.tierField && Array.isArray(cfg.sizes) && !cfg.sizes.includes(values.size)) {
    log(`警告: 模型 ${model} 支持的档位为 ${cfg.sizes.join(' / ')}，-z ${values.size} 可能被平台拒绝（仍按原值提交）`);
  }

  const MIME_BY_EXT = {
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.gif': 'image/gif',
  };
  const toDataUrl = (p) => {
    const abs = resolve(p);
    const buf = readFileSync(abs);
    const ext = abs.match(/\.(\w+)$/)?.[1].toLowerCase();
    const mime = MIME_BY_EXT[`.${ext}`] || 'image/png';
    return `data:${mime};base64,${buf.toString('base64')}`;
  };
  const refImages = (values.image || []).map((img) => {
    if (img.startsWith('data:') || /^https?:\/\//i.test(img)) return img;
    try {
      return toDataUrl(img);
    } catch {
      log(`错误: 参考图不存在 "${img}"`);
      process.exit(1);
    }
  });

  const platform = cfg.provider === 'twelveai' ? 'twelveai' : 'grs';
  const cred = resolveCredential(platform);
  if (!cred) {
    const envName = platform === 'twelveai' ? 'AI12_API_KEY' : 'GRS_API_KEY';
    log(`错误: 未找到 ${envName} 密钥。请设置 ${envName} 环境变量，或在配置键 runtime.env-file（APP_RUNTIME_ENV）指定的配置文件中配置。`);
    process.exit(1);
  }

  const requestId = `img-${randomUUID().slice(0, 8)}`;
  const timeoutSec = values.timeout ? parseInt(values.timeout, 10) : CONFIG.timeoutSec;
  const imageSize = values.size || '1K';

  if (!values.quiet) {
    const tierShown = cfg.tierField ? (values.size || '1K') : '无';
    log(`模型: ${model} | 比例: ${values.ratio || '默认'} | 背景: ${background} | 档位: ${tierShown} | 密钥: ${cred.source}`);
    log('提交任务...');
  }

  const t0 = Date.now();
  try {
    const sub = await submitTask(cred.key, {
      model, prompt, images: refImages, aspectRatio: values.ratio, imageSize, background,
    });
    const submitMs = Date.now() - t0;
    const taskId = sub.id;
    if (!values.quiet) log(`已提交: taskId=${taskId} | 轮询中...`);

    const result = await pollTask(cred.key, taskId, timeoutSec, platform);
    const totalMs = Date.now() - t0;

    if (result.status !== 'succeeded') {
      const out = {
        ok: false,
        requestId,
        taskId,
        model,
        error: {
          code: 'TASK_TIMEOUT',
          message: `任务在 ${timeoutSec}s 内未完成，可稍后用该 taskId 续查`,
          retryable: true,
        },
        timing: { submitMs, totalMs },
        credentialSource: cred.source,
      };
      if (values.json) {
        process.stdout.write(JSON.stringify(out, null, 2) + '\n');
      } else {
        log(`错误: 任务超时 (${timeoutSec}s)，taskId=${taskId}`);
      }
      process.exit(1);
    }

    if (result.urls.length === 0) {
      log('警告: 任务成功但未返回图片 URL');
      process.exit(1);
    }

    let images = [];
    if (values['no-download']) {
      images = result.urls.map((url) => ({ url, localPath: null, mimeType: null, size: null }));
    } else {
      const outputDir = resolve(values['output-dir'] || './artifacts/images');
      for (const url of result.urls) {
        try {
          images.push(await downloadImage(url, outputDir, requestId, CONFIG.maxDownloadBytes));
        } catch (e) {
          log(`警告: 图片下载失败（生成已成功，仅返回 URL）: ${e.message}`);
          images.push({ url, localPath: null, mimeType: null, size: null });
        }
      }
    }

    if (values.json) {
      const out = {
        ok: true,
        requestId,
        taskId,
        model,
        images,
        timing: { submitMs, totalMs },
        credentialSource: cred.source,
      };
      process.stdout.write(JSON.stringify(out, null, 2) + '\n');
    } else {
      for (const img of images) {
        if (img.localPath) {
          process.stdout.write(img.localPath + '\n');
        } else {
          process.stdout.write(img.url + '\n');
        }
      }
    }
  } catch (e) {
    const out = {
      ok: false,
      requestId,
      model,
      error: {
        code: 'REQUEST_FAILED',
        message: e.message,
        retryable: false,
      },
      timing: { submitMs: Date.now() - t0, totalMs: Date.now() - t0 },
      credentialSource: cred.source,
    };
    if (values.json) {
      process.stdout.write(JSON.stringify(out, null, 2) + '\n');
    } else {
      log(`错误: ${e.message}`);
    }
    process.exit(1);
  }
}

main().catch((e) => {
  log(`致命错误: ${e.message}`);
  process.exit(1);
});
