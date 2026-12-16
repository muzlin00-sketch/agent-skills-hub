#!/usr/bin/env node
// 环境依赖：可选远程推理节点（换环境即失效；本机不依赖此项也可运行）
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
  // 白名单为 2026-08-06 实测可用模型；nano-banana / nano-banana-fast
  // 平台侧提交后 failed，未列入。gpt-image-2 最便宜（约 0.03/张）。
// tierField: 档位字段名——nano-banana 系列与 gpt-image-2-vip 均用 imageSize（GRS 生产验证）。
// gpt-image-2-vip 的比例需像素值：按档位×比例查 VIP_PIXELS（对齐业务平台 grs.provider.js）。
  models: {
    'gpt-image-2':        { tierField: null },
    'nano-banana-2':      { tierField: 'imageSize' },
    'nano-banana-pro':    { tierField: 'imageSize' },
    'gpt-image-2-vip':    { tierField: 'imageSize', vipPixelRatio: true },
    // 12ai 平台备用：Nano Banana Pro 稳定版（apiName 对齐业务平台 model-config）
    'nano-banana-pro-stable': { tierField: 'imageSize', provider: 'twelveai', apiName: 'gemini-3-pro-image-preview', type: 'gemini' },
    'gemini-3-pro-image-preview': { tierField: 'imageSize', provider: 'twelveai', apiName: 'gemini-3-pro-image-preview', type: 'gemini' },
    'gemini-3-pro-image': { tierField: 'imageSize', provider: 'twelveai', apiName: 'gemini-3-pro-image', type: 'gemini' },
  },
};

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
  -r, --ratio <ratio>   宽高比: 1:1 / 16:9 / 9:16 / 4:3 / 3:4 / 21:9 / 2:3 / 3:2，或像素值（如 1024x1024，gpt-image-2）
  -z, --size <tier>     档位: 1K / 2K / 4K（vip / nano-banana 发送 imageSize；12AI 用 image_size）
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
  node image_call.mjs -m gpt-image-2-vip -p "产品主图" -r 16:9 -z 4K --json
  Get-Content -Raw prompt.txt | node image_call.mjs --stdin -m nano-banana-pro
`;

function log(msg) {
  process.stderr.write(`[img] ${msg}\n`);
}

async function submitTask(apiKey, params) {
  const { model, prompt, images, aspectRatio, imageSize } = params;
  const cfg = CONFIG.models[model];
  if (cfg.provider === 'twelveai') {
    // 12ai：POST /v1/task/submit，input 内用 aspect_ratio + image_size（Gemini 类模型）
    // 12AI：Gemini 系用 image_size(1K/2K/4K)；GPT 系用 quality(low/medium/high/xhigh/max)
    const isGpt = /^gpt-image/i.test(cfg.apiName || model);
    const input = { prompt };
    if (isGpt) {
      // GPT 系要像素尺寸 + quality 档位，不接受比例串与 image_size
      // 12AI 侧要求宽、高都能被 16 整除；3:4 / 4:3 必须用精确比例尺寸，
      // 原 1024x1365、1365x1024 的 1365 不合法，提交即报 Invalid size。
      const px = {
        '1:1': '1024x1024', '16:9': '1824x1024', '9:16': '1024x1824',
        '4:3': '1536x1152', '3:4': '1152x1536', '3:2': '1536x1024',
        '2:3': '1024x1536', '21:9': '2048x880',
      };
      const map = { '1K': 'medium', '2K': 'high', '4K': 'xhigh' };
      input.size = px[aspectRatio] || '1824x1024';
      input.quality = map[imageSize] || 'high';
    } else {
      input.aspect_ratio = aspectRatio || '1:1';
      input.image_size = imageSize || '1K';
    }
    if (images.length) input.images = images;
    const resp = await fetch(`${CONFIG.twelveai.baseUrl}/v1/task/submit`, {
      method: 'POST',
      headers: { Authorization: 'Bearer' + ' ' + apiKey, 'Content-Type': 'application/json' },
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
  let ar = aspectRatio || '1:1';
  if (cfg.vipPixelRatio && !/x/.test(ar)) {
    ar = (VIP_PIXELS[imageSize || '1K'] || VIP_PIXELS['1K'])[ar] || ar;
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
      headers: { Authorization: 'Bearer' + ' ' + apiKey, 'Content-Type': 'application/json' },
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
      headers: { Authorization: 'Bearer' + ' ' + apiKey },
          })
        : await fetch(`${CONFIG.baseUrl}/v1/api/result?id=${encodeURIComponent(taskId)}`, {
      headers: { Authorization: 'Bearer' + ' ' + apiKey },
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
      const tierDesc = cfg.tierField ? `${cfg.tierField}=1K/2K/4K` : '无档位';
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
    log(`模型: ${model} | 比例: ${values.ratio || '默认'} | 档位: ${tierShown} | 密钥: ${cred.source}`);
    log('提交任务...');
  }

  const t0 = Date.now();
  try {
    const sub = await submitTask(cred.key, {
      model, prompt, images: refImages, aspectRatio: values.ratio, imageSize,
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
