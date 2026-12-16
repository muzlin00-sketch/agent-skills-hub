#!/usr/bin/env node
// 环境依赖：可选远程推理节点（换环境即失效；本机不依赖此项也可运行）
// grs_h3_call.mjs - 云端视频子代理：调用 Grsai 平台的 minimax-h3 生成视频并下载到本地
// 接口: POST {GRS_BASE_URL}/v1/api/generate (replyType=async)
//      -> GET  {GRS_BASE_URL}/v1/api/result?id=<taskId>
// 文档: https://qmy27nhsd9.apifox.cn/514679297e0 (生成) / 452409577e0 (查询)
// 与脚本 h3_call.mjs 的分工：h3_call.mjs 跑本机 ComfyUI（兜底，第 4 顺位），本脚本跑云端 API。
// 通道顺位：本脚本（GRS）→ ai12_video_call.mjs（12AI）→ 远程推理节点2 → h3_call.mjs（本机）。

import { readFileSync, writeFileSync, mkdirSync, unlinkSync } from 'fs';
import { resolve, join, extname, basename } from 'path';
import { parseArgs } from 'util';
import { randomUUID } from 'crypto';
import { getCredential } from '../../../tools/lib/credential_store.mjs';
import { PLATFORMS, runtimeEnvPaths, readKeyFromEnvFiles } from '../../../tools/lib/platform.mjs';
import { getConfig } from '../../../tools/lib/config.mjs';
import { requireToolPath, toolPath } from '../../../tools/lib/tool-paths.mjs';

const CONFIG = {
  baseUrl: PLATFORMS.grs.baseUrl(),
  altBaseUrl: PLATFORMS.grs.altBaseUrl,
  timeoutSec: Number(process.env.GRS_VIDEO_TIMEOUT_SEC || 1800),
  maxDownloadBytes: Number(process.env.GRS_VIDEO_MAX_DOWNLOAD_MB || 800) * 1024 * 1024,
  // 下载目录只来自配置键 outputs.video（compat env AI12_VIDEO_OUT_DIR / 标准 env GRS_VIDEO_OUT_DIR 由内核认）。
  // 脚本里不写任何机器的盘符；未配置时到真正下载那步才报带引导的错。
  get outDir() { return requireToolPath('outputs.video'); },
  // 候选文件只来自配置键 runtime.env-file（规范名 APP_RUNTIME_ENV，历史名在注册表 envAliases 里），
  // 脚本里不再抄一遍变量名。未设置则该回退整体跳过。
  get runtimeEnvPaths() {
    return runtimeEnvPaths(getConfig('runtime.env-file', {fallback: null}));
  },
  // 2026-09 文档口径：仅 minimax-h3 一个视频模型
  models: {
    'minimax-h3': { ratios: ['portrait', 'landscape'], resolutions: ['480p', '768p', '1080p'], maxDuration: 15 },
  },
};

const MIME_BY_EXT = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
  '.gif': 'image/gif', '.bmp': 'image/bmp',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.m4a': 'audio/mp4', '.aac': 'audio/aac', '.flac': 'audio/flac',
};

const USAGE = `云端视频子代理 - Grsai minimax-h3 Caller

用法:
  node grs_h3_call.mjs [选项]

选项:
  -p, --prompt <text>      提示词（内联文本）
  -f, --prompt-file <path> 从 UTF-8 文件读取提示词（长提示词推荐）
      --stdin              从标准输入读取提示词
  -m, --model <name>       模型（默认 minimax-h3）
  -r, --ratio <ratio>      portrait (竖屏) | landscape (横屏)，默认 portrait
  -z, --resolution <res>   480p | 768p | 1080p（默认 480p）
  -L, --duration <sec>     时长 1~15 秒（1080p 最多 10 秒），默认 5
  -s, --seed <n>           随机种子
  -i, --image <path|url>   参考图（可多次，最多 9 张；本地文件自动转 base64）
  -a, --audio <path|url>   参考音频（可多次，最多 3 个；本地文件自动转 base64）
  -o, --out-dir <dir>      下载目录（默认取配置键 outputs.video）
      --no-download        只返回远程 URL，不下载
      --query <taskId>     续查已有任务并下载结果（不重新提交、不重复计费）
      --json               结构化 JSON 输出（含 taskId/耗时/进度轨迹）
  -t, --timeout <sec>      总轮询超时（默认 ${CONFIG.timeoutSec} 秒）
      --interval <sec>     首次轮询间隔（默认 3 秒，之后 1.4 倍退避，上限 10 秒）
  -q, --quiet              静默（日志走 stderr，stdout 只留结果路径/JSON）
      --list-models        列出可用模型
  -h, --help               显示帮助

示例:
  node grs_h3_call.mjs -L 1 -z 480p -r portrait -p "一只猫打了个哈欠"
  node grs_h3_call.mjs -L 10 -z 768p -f prompt.txt -i 首帧.png --json
  node grs_h3_call.mjs --query 6-f671fc51-d5d7-4eff-a1c7-26e612fe08ab   # 本地中断后接着查
`;

function log(msg) {
  process.stderr.write(`[h3] ${msg}\n`);
}

// ------------------------------------------------------------
// 密钥：GRS_API_KEY 环境变量 > 统一 vault > 平台 runtime.env
// ------------------------------------------------------------
function resolveCredential() {
  if (process.env.GRS_API_KEY) return { key: process.env.GRS_API_KEY, source: 'env' };
  const vaultKey = getCredential('grs/api-key');
  if (vaultKey) return { key: vaultKey, source: 'vault:grs/api-key' };
  const fromFile = readKeyFromEnvFiles(CONFIG.runtimeEnvPaths, 'GRS_API_KEY');
  if (fromFile) return fromFile;
  return null;
}

function toDataUrl(p) {
  const abs = resolve(p);
  const buf = readFileSync(abs);
  const ext = extname(abs).toLowerCase();
  const mime = MIME_BY_EXT[ext] || 'application/octet-stream';
  return `data:${mime};base64,${buf.toString('base64')}`;
}

const asRef = (list) => (list || []).map((v) => {
  if (v.startsWith('data:') || /^https?:\/\//i.test(v)) return v;
  try {
    return toDataUrl(v);
  } catch {
    log(`错误: 参考文件不存在 "${v}"`);
    process.exit(1);
  }
});

async function submitTask(apiKey, payload, baseUrl) {
  const resp = await fetch(`${baseUrl}/v1/api/generate`, {
    method: 'POST',
    headers: { Authorization: 'Bearer' + ' ' + apiKey, 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const text = await resp.text();
  if (!resp.ok) throw new Error(`提交失败 HTTP ${resp.status}: ${text.slice(0, 500)}`);
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`提交返回非 JSON: ${text.slice(0, 300)}`);
  }
  if (!data?.id) throw new Error(`提交失败（无 task id）: ${text.slice(0, 500)}`);
  return data;
}

/** 轮询到终态，记录每次进度快照用于耗时归因。 */
async function pollTask(apiKey, taskId, timeoutSec, baseUrl, firstIntervalMs) {
  const t0 = Date.now();
  const deadline = t0 + timeoutSec * 1000;
  let intervalMs = firstIntervalMs;
  let transientRetries = 0;
  const trace = [];
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, intervalMs));
    try {
      const resp = await fetch(`${baseUrl}/v1/api/result?id=${encodeURIComponent(taskId)}`, {
    headers: { Authorization: 'Bearer' + ' ' + apiKey },
      });
      if (!resp.ok) {
        const err = new Error(`查询失败 HTTP ${resp.status}`);
        err.status = resp.status;
        throw err;
      }
      const data = await resp.json();
      const atMs = Date.now() - t0;
      const prog = typeof data.progress === 'number' ? data.progress : null;
      const last = trace[trace.length - 1];
      if (!last || last.progress !== prog || data.status !== last.status) {
        trace.push({ atMs, status: data.status, progress: prog });
        if (!process.env.GRS_VIDEO_QUIET) log(`  ${(atMs / 1000).toFixed(1)}s  ${data.status}${prog === null ? '' : ` ${prog}%`}`);
      }
      if (data.status === 'succeeded') {
        const urls = (data.results || []).map((r) => r.url).filter(Boolean);
        return { status: 'succeeded', urls, taskId, trace, pollMs: atMs };
      }
      if (data.status === 'failed' || data.status === 'violation') {
        const err = new Error(data.error || `任务${data.status === 'violation' ? '违规' : '失败'}`);
        err.taskStatus = data.status;
        err.trace = trace;
        throw err;
      }
      intervalMs = Math.min(Math.round(intervalMs * 1.4), 10000);
      transientRetries = 0;
    } catch (e) {
      const transient = (e.status >= 500 || e.status === 429) ||
        (e.cause && ['ECONNRESET', 'ETIMEDOUT', 'ECONNREFUSED', 'UND_ERR_SOCKET'].includes(e.cause.code));
      if (transient && transientRetries < 3) {
        transientRetries++;
        intervalMs = Math.min(intervalMs * 2, 10000);
        continue;
      }
      throw e;
    }
  }
  return { status: 'timeout', urls: [], taskId, trace, pollMs: Date.now() - t0 };
}

async function downloadVideo(url, outDir, fileName, maxBytes) {
  if (!url.startsWith('https://')) throw new Error(`拒绝非 HTTPS 下载: ${url}`);
  const resp = await fetch(url);
  if (!resp.ok) throw new Error(`下载失败 HTTP ${resp.status}`);
  const buf = Buffer.from(await resp.arrayBuffer());
  if (buf.length === 0) throw new Error('下载内容为空');
  if (buf.length > maxBytes) throw new Error(`视频超过大小限制 (${(buf.length / 1048576).toFixed(1)}MB)`);
  mkdirSync(outDir, { recursive: true });
  const localPath = join(outDir, fileName);
  writeFileSync(localPath, buf);
  return { url, localPath, size: buf.length };
}

/** 把结果 URL 落盘（下载失败只警告，不丢生成结果）。 */
async function collectVideos(urls, outDir, requestId, tag, maxBytes) {
  const out = [];
  for (let i = 0; i < urls.length; i++) {
    const url = urls[i];
    const ext = (url.match(/\.(\w{2,4})(?:\?|$)/)?.[1] || 'mp4').toLowerCase();
    const fileName = `${requestId}_${tag}${i ? `_${i + 1}` : ''}.${ext}`;
    try {
      out.push(await downloadVideo(url, outDir, fileName, maxBytes));
    } catch (e) {
      log(`警告: 视频下载失败（生成已成功，仅返回 URL）: ${e.message}`);
      out.push({ url, localPath: null, size: null });
    }
  }
  return out;
}

/**
 * 续查已有任务：本地轮询被杀 / 超时后，用 taskId 接着查并下载，**不重新提交**（避免重复计费）。
 * 服务端任务不会因为本地进程退出而取消。
 */
async function runQuery(taskId, opts) {
  const cred = resolveCredential();
  if (!cred) {
    log('错误: 未找到 GRS_API_KEY。请设置该环境变量，或在平台 config/runtime.env 中配置。');
    process.exit(1);
  }
  const baseUrl = opts.baseUrl;
  const outDir = resolve(opts.outDir || CONFIG.outDir);
  if (!opts.quiet) log(`续查任务: ${taskId} | 节点: ${baseUrl} | 密钥: ${cred.source}`);

  const t0 = Date.now();
  const result = await pollTask(cred.key, taskId, opts.timeoutSec, baseUrl, opts.firstIntervalMs);
  const out = {
    ok: false, requestId: 'grs-query', taskId,
    credentialSource: cred.source,
    timing: { generateMs: result.pollMs ?? null, totalMs: Date.now() - t0 },
    trace: result.trace || [],
  };

  if (result.status !== 'succeeded') {
    out.error = { code: 'TASK_TIMEOUT', message: `任务在 ${opts.timeoutSec}s 内仍未完成，可再次 --query 续查`, retryable: true };
    if (opts.json) process.stdout.write(JSON.stringify(out, null, 2) + '\n');
    else log(`错误: 仍未完成（已等 ${opts.timeoutSec}s），taskId=${taskId}`);
    process.exit(1);
  }
  if (result.urls.length === 0) { log('错误: 任务成功但未返回视频 URL'); process.exit(1); }

  const videosOut = opts.noDownload
    ? result.urls.map((url) => ({ url, localPath: null, size: null }))
    : await collectVideos(result.urls, outDir, `grs-${taskId.slice(-8)}`, 'query', CONFIG.maxDownloadBytes);

  out.ok = true;
  out.videos = videosOut;
  if (opts.json) {
    process.stdout.write(JSON.stringify(out, null, 2) + '\n');
  } else {
    log(`完成: 本次轮询 ${((result.pollMs || 0) / 1000).toFixed(1)}s`);
    for (const v of videosOut) process.stdout.write((v.localPath || v.url) + '\n');
  }
}

async function main() {
  const { values } = parseArgs({
    options: {
      prompt: { type: 'string', short: 'p' },
      'prompt-file': { type: 'string', short: 'f' },
      stdin: { type: 'boolean' },
      model: { type: 'string', short: 'm' },
      ratio: { type: 'string', short: 'r' },
      resolution: { type: 'string', short: 'z' },
      duration: { type: 'string', short: 'L' },
      seed: { type: 'string', short: 's' },
      image: { type: 'string', short: 'i', multiple: true },
      audio: { type: 'string', short: 'a', multiple: true },
      'out-dir': { type: 'string', short: 'o' },
      'no-download': { type: 'boolean' },
      query: { type: 'string' },
      json: { type: 'boolean' },
      timeout: { type: 'string', short: 't' },
      interval: { type: 'string' },
      quiet: { type: 'boolean', short: 'q' },
      'list-models': { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
    allowPositionals: false,
  });

  if (values.help) { process.stdout.write(USAGE); process.exit(0); }
  if (values['list-models']) {
    for (const [name, cfg] of Object.entries(CONFIG.models)) {
      log(`  ${name}  时限 1~${cfg.maxDuration}s  分辨率 ${cfg.resolutions.join('/')}  比例 ${cfg.ratios.join('/')}`);
    }
    process.exit(0);
  }
  if (values.quiet) process.env.GRS_VIDEO_QUIET = '1';

  // --query：续查已有任务，不需要提示词/模型参数，先于提示词校验返回
  if (values.query) {
    await runQuery(values.query, {
      baseUrl: CONFIG.baseUrl,
      json: values.json,
      quiet: values.quiet,
      noDownload: values['no-download'],
      outDir: values['out-dir'],
      timeoutSec: values.timeout ? parseInt(values.timeout, 10) : CONFIG.timeoutSec,
      firstIntervalMs: values.interval ? Math.round(parseFloat(values.interval) * 1000) : 3000,
    });
    return;
  }

  const sources = [values.prompt, values['prompt-file'], values.stdin].filter(Boolean).length;
  if (sources > 1) { log('错误: -p / -f / --stdin 只能用一个提示词来源'); process.exit(1); }
  let prompt = values.prompt || '';
  if (values['prompt-file']) {
    try { prompt = readFileSync(resolve(values['prompt-file']), 'utf-8'); }
    catch (e) { log(`错误: 无法读取提示词文件: ${e.message}`); process.exit(1); }
  } else if (values.stdin) {
    try { prompt = readFileSync(0, 'utf-8'); }
    catch (e) { log(`错误: 无法读取 stdin: ${e.message}`); process.exit(1); }
  }
  if (!prompt.trim()) { log('错误: 请提供提示词 (-p / -f / --stdin)'); process.exit(1); }

  const model = values.model || 'minimax-h3';
  const cfg = CONFIG.models[model];
  if (!cfg) { log(`错误: 未知模型 "${model}"，可用: ${Object.keys(CONFIG.models).join(', ')}`); process.exit(1); }

  const ratio = values.ratio || 'portrait';
  if (!cfg.ratios.includes(ratio)) { log(`错误: 比例只能是 ${cfg.ratios.join(' / ')}`); process.exit(1); }
  const resolution = values.resolution || '480p';
  if (!cfg.resolutions.includes(resolution)) { log(`错误: 分辨率只能是 ${cfg.resolutions.join(' / ')}`); process.exit(1); }
  const duration = values.duration ? parseInt(values.duration, 10) : 5;
  if (!Number.isInteger(duration) || duration < 1 || duration > cfg.maxDuration) {
    log(`错误: 时长须为 1~${cfg.maxDuration} 的整数秒`); process.exit(1);
  }
  if (resolution === '1080p' && duration > 10) { log('错误: 1080p 最多支持 10 秒'); process.exit(1); }

  const images = asRef(values.image);
  const audios = asRef(values.audio);
  if (images.length > 9) { log('错误: 参考图最多 9 张'); process.exit(1); }
  if (audios.length > 3) { log('错误: 参考音频最多 3 个'); process.exit(1); }

  const cred = resolveCredential();
  if (!cred) {
    log('错误: 未找到 GRS_API_KEY。请设置该环境变量，或在平台 config/runtime.env 中配置。');
    process.exit(1);
  }

  const payload = { model, prompt, aspectRatio: ratio, resolution, duration, replyType: 'async' };
  if (images.length) payload.images = images;
  if (audios.length) payload.audios = audios;
  if (values.seed !== undefined) payload.seed = parseInt(values.seed, 10);

  const timeoutSec = values.timeout ? parseInt(values.timeout, 10) : CONFIG.timeoutSec;
  const firstIntervalMs = values.interval ? Math.round(parseFloat(values.interval) * 1000) : 3000;
  const requestId = `h3-${randomUUID().slice(0, 8)}`;
  const outDir = resolve(values['out-dir'] || CONFIG.outDir);

  if (!values.quiet) {
    log(`模型: ${model} | 节点: ${CONFIG.baseUrl} | ${resolution} ${ratio} ${duration}s | 参考图 ${images.length} / 音频 ${audios.length} | 密钥: ${cred.source}`);
    log('提交任务...');
  }

  const t0 = Date.now();
  try {
    const sub = await submitTask(cred.key, payload, CONFIG.baseUrl);
    const submitMs = Date.now() - t0;
    const taskId = sub.id;
    // 立刻把 taskId 落盘：本地进程被杀/超时后仍能用 --query 续查，不必重新提交（重复计费）
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, `${requestId}.pending.json`), JSON.stringify({
      taskId, requestId, model, resolution, aspectRatio: ratio, durationSec: duration,
      submittedAt: new Date().toISOString(),
      resume: `node grs_h3_call.mjs --query ${taskId}`,
    }, null, 2), 'utf-8');
    if (!values.quiet) log(`已提交: taskId=${taskId} | 轮询中（间隔 ${firstIntervalMs / 1000}s 起，1.4x 退避）...`);

    const result = await pollTask(cred.key, taskId, timeoutSec, CONFIG.baseUrl, firstIntervalMs);
    const totalMs = Date.now() - t0;

    const out = {
      ok: false, requestId, taskId, model, resolution, aspectRatio: ratio, durationSec: duration,
      credentialSource: cred.source,
      timing: {
        submitMs,
        generateMs: result.pollMs ?? null,
        totalMs,
        secPerVideoSec: result.pollMs ? Number((result.pollMs / 1000 / duration).toFixed(2)) : null,
      },
      trace: result.trace || [],
    };

    if (result.status !== 'succeeded') {
      out.error = { code: 'TASK_TIMEOUT', message: `任务在 ${timeoutSec}s 内未完成，可用该 taskId 续查`, retryable: true };
      if (values.json) process.stdout.write(JSON.stringify(out, null, 2) + '\n');
      else log(`错误: 任务超时 (${timeoutSec}s)，taskId=${taskId}`);
      process.exit(1);
    }
    if (result.urls.length === 0) { log('错误: 任务成功但未返回视频 URL'); process.exit(1); }

    let videos = [];
    if (values['no-download']) {
      videos = result.urls.map((url) => ({ url, localPath: null, size: null }));
    } else {
      videos = await collectVideos(result.urls, outDir, requestId, `${resolution}_${duration}s`, CONFIG.maxDownloadBytes);
    }

    out.ok = true;
    out.videos = videos;
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, `${requestId}.json`), JSON.stringify(out, null, 2), 'utf-8');
    try { unlinkSync(join(outDir, `${requestId}.pending.json`)); } catch {}

    if (values.json) {
      process.stdout.write(JSON.stringify(out, null, 2) + '\n');
    } else {
      log(`完成: 生成 ${(result.pollMs / 1000).toFixed(1)}s | 端到端 ${(totalMs / 1000).toFixed(1)}s | ${duration}s 视频 ${(result.pollMs / 1000 / duration).toFixed(2)}s/视频秒`);
      for (const v of videos) process.stdout.write((v.localPath || v.url) + '\n');
    }
  } catch (e) {
    const out = {
      ok: false, requestId, model, resolution, aspectRatio: ratio, durationSec: duration,
      error: { code: 'REQUEST_FAILED', message: e.message, taskStatus: e.taskStatus || null, retryable: false },
      timing: { submitMs: Date.now() - t0, totalMs: Date.now() - t0 },
      trace: e.trace || [],
      credentialSource: cred.source,
    };
    if (values.json) process.stdout.write(JSON.stringify(out, null, 2) + '\n');
    else log(`错误: ${e.message}`);
    process.exit(1);
  }
}

main().catch((e) => {
  log(`致命错误: ${e.message}`);
  process.exit(1);
});
