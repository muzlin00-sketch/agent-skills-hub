#!/usr/bin/env node
/**
 * hy3d_call.mjs - 腾讯云 TokenHub 混元 3D（Hy3D 3.6 等）异步任务子代理
 *
 * 官方依据: https://cloud.tencent.com/document/product/1823/141364/ （2026-12-11 更新版）
 * 接口（异步任务制，非 OpenAI chat/completions 对话接口）：
 *   提交: POST {TOKENHUB_BASE_URL}/v1/api/3d/submit   Authorization: Bearer <APIKEY>
 *         -> { id, request_id, object: "3d_job", created_at, status }
 *   查询: POST {TOKENHUB_BASE_URL}/v1/api/3d/query    { model, id }
 *         -> { status, request_id, object: "3d_job", created_at, completed_at,
 *              result_credit_consumed, result_credit_details, data: [{ type, url, preview_image_url }] }
 *
 * 密钥与配置统一走 config/registry.json + tools/lib/provider_keys.mjs + tools/lib/platform.mjs：
 *   - 延迟读取：--help / --list-models / 参数校验阶段绝不读取凭据；
 *   - 零明文外泄：--auth-where / --dry-run / 日志 / 错误输出只显示来源标签，绝不输出任何密钥字符或掩码片段；
 *   - 无回显录入：--auth-store <vault|keyfile> 支持从无回显终端交互或标准输入写入本机 git 外凭据仓。
 */

import { readFileSync, writeFileSync, mkdirSync, unlinkSync, statSync } from 'node:fs';
import { resolve, join, extname, dirname } from 'node:path';
import { parseArgs } from 'node:util';
import { randomUUID } from 'node:crypto';
import { setCredential } from '../../../tools/lib/credential_store.mjs';
import { PLATFORMS } from '../../../tools/lib/platform.mjs';
import { codexHome, resolveProviderCredential } from '../../../tools/lib/provider_keys.mjs';
import { getConfig } from '../../../tools/lib/config.mjs';

const VIEW_TYPES = ['back', 'left', 'right', 'top', 'bottom', 'left_front', 'right_front'];
const GENERATE_TYPES = ['Normal', 'Geometry'];
const STYLES = ['qinghuaci', 'china_style', 'sculpture', 'cartoon', 'cyberpunk'];
const TEX_RES_SET = ['2k', '4k', '8k'];
const TEX_FMT_SET = ['png', 'jpeg', 'jpg', 'webp'];
const RESULT_FMT_SET = ['stl', 'usdz', 'fbx'];
const IMAGE_EXT_SET = new Set(['.jpg', '.jpeg', '.png', '.webp']);
const MAX_PROMPT_CHARS = 1024;
const MAX_LOCAL_IMAGE_BYTES = 6 * 1024 * 1024; // 官方文档：image_base64 原图大小 <= 6MB

const KNOWN_MODELS = {
  'hy-3d-3.6': {
    label: 'Hy3D 3.6',
    concurrency: 3,
    tasks: '图生3D（单图 / 多视角 URL）/ 文生3D',
    note: '生产级主力；支持 Normal(纹理/PBR, 最高 8K 贴图, 200 万面) 与 Geometry(白模)，默认输出 obj+glb，可选 stl/usdz/fbx',
  },
  'hy-3d-3.1': {
    label: 'Hy3D 3.1',
    concurrency: 3,
    tasks: '文生3D / 图生3D / 多视图 / 白模',
    note: '上一代高精版；参数细项以 3.1 页面为准',
  },
  'hy-3d-express': {
    label: 'Hy3D Express',
    concurrency: 1,
    tasks: '极速文生3D / 图生3D',
    note: '约 90 秒快速出模，适合草模预演',
  },
};

function log(msg) {
  process.stderr.write(`[hy3d] ${msg}\n`);
}

function readHiddenLineFromTty(promptText) {
  process.stderr.write(promptText);
  const chunks = [];
  const buf = Buffer.alloc(1);
  if (process.stdin.isTTY && typeof process.stdin.setRawMode === 'function') {
    process.stdin.setRawMode(true);
  }
  try {
    while (true) {
      let bytes = 0;
      try {
        bytes = readSyncByte(buf);
      } catch (e) {
        if (e && e.code === 'EAGAIN') continue;
        throw e;
      }
      if (bytes === 0) break;
      const ch = buf[0];
      if (ch === 3) { // Ctrl+C
        process.stderr.write('\n已取消录入\n');
        process.exit(130);
      }
      if (ch === 10 || ch === 13) break; // Enter
      if (ch === 8 || ch === 127) { // Backspace
        if (chunks.length > 0) chunks.pop();
        continue;
      }
      chunks.push(ch);
    }
  } finally {
    if (process.stdin.isTTY && typeof process.stdin.setRawMode === 'function') {
      process.stdin.setRawMode(false);
    }
    process.stderr.write('\n');
  }
  return Buffer.from(chunks).toString('utf8').trim();
}

let fsReadSync = null;
function readSyncByte(buf) {
  if (!fsReadSync) {
    // 延迟取 fs.readSync
    fsReadSync = (b) => {
      const fsMod = process.getBuiltinModule ? process.getBuiltinModule('node:fs') : null;
      if (fsMod) return fsMod.readSync(0, b, 0, 1, null);
      throw new Error('当前 Node 版本不支持内置 getBuiltinModule');
    };
  }
  return fsReadSync(buf);
}

const USAGE = `腾讯云混元 3D 异步生成子代理（TokenHub Hy3D 3.6）

用法:
  node hy3d_call.mjs [选项]

核心输入（三选一，图与文不可同时传入）:
  -i, --image <path>           本地输入图片（jpg/jpeg/png/webp，<=6MB，边长 128~5000；自动按纯 base64 填入 image_base64）
      --image-url <url>        远端输入图 URL（<10MB，边长 128~5000；多视角时必填且作为正视图）
      --view <type=url>        附加多视角参考图 URL（可重复；type 取 ${VIEW_TYPES.join('/')}；须配合 --image-url）
  -p, --prompt <text>          文生 3D 中文正向提示词（<=1024 字符；不可与图片同时传入）
  -f, --prompt-file <path>     从 UTF-8 文件读取文生 3D 提示词
      --stdin                  从标准输入读取文生 3D 提示词

模型与网格/贴图参数（以 Hy3D 3.6 官方接口契约为准）:
  -m, --model <name>           模型名（默认 hy-3d-3.6；--list-models 查看已登记型号）
      --generate-type <type>   Normal（默认，带纹理）| Geometry（白模，忽略所有贴图参数）
      --face-count <int>       目标面数 [1000, 2000000]（默认服务端 2000000）
      --face-strict            开启 face_strict_mode（强制按目标面数生成）
      --style <style>          纹理风格（仅文本输入支持，单图/多图传入会被拒绝）：${STYLES.join(' / ')}
      --pbr                    开启 PBR 纹理（enable_pbr=true，仅 Normal 有效）
      --seamless               优先减少接缝（seam_less=true，默认 false 优先保留细节，仅 Normal 有效）
      --tex-res <2k|4k|8k>     贴图分辨率（默认 4k，仅 Normal 有效）
      --tex-fmt <fmt>          贴图格式：${TEX_FMT_SET.join(' / ')}（默认 jpeg，仅 Normal 有效）
      --bake-lighting          将输入图光影烘焙进贴图（默认 false 去光影出固有色，仅 Normal 有效）
      --ao-strength <0..1>     AO 强度 [0, 1]（仅多视角 + Normal 支持，单图/文本传入会被拒绝）
      --result-format <fmt>    单一导出格式：${RESULT_FMT_SET.join(' / ')}（不传则 Normal 默认返回 obj+glb，Geometry 默认返回 glb）

执行、续查与输出:
      --submit-only            只提交任务并落盘 <requestId>.pending.json，不阻塞轮询
      --query <taskId>         续查已有 3D 任务（任务有效期 24 小时，不重新提交、不重复扣积分）
      --dry-run                离线预检：校验全部参数与凭据来源，输出脱敏请求摘要（零网络请求、零扣费、零凭据泄露）
  -o, --out-dir <dir>          产物下载目录（默认取配置键 outputs.model-3d，未配回退 ./artifacts/hy3d）
      --no-download            只返回结果与预览图 URL，不下载到本地
      --intl                   使用 TokenHub 国际站端点（${PLATFORMS.tokenhub.intlBaseUrl}；与国内站密钥不可混用）
      --base-url <url>         显式覆盖 TokenHub API 基址（默认取配置键 endpoints.tokenhub.base-url）
  -t, --timeout <sec>          总轮询超时秒数（默认取 endpoints.tokenhub.3d-timeout-sec = 900）
      --interval <sec>         首次轮询间隔秒数（默认 10 秒，1.3 倍退避，上限 20 秒）
      --json                   输出结构化 JSON 到 stdout（日志走 stderr）
  -q, --quiet                  静默日志

凭据诊断与无回显录入（密钥存于 git 外，绝不回显明文或掩码片段）:
      --auth-where             检查 TokenHub 密钥是否已就绪及命中来源（只报来源标签，不输出密钥字符，不联网）
      --auth-store <target>    无回显录入密钥到本机 git 外存储：target 取 vault（Windows DPAPI 加密库，推荐）或 keyfile（~/.codex/tokenhub.key）
      --list-models            列出 TokenHub 混元 3D 常用型号与协议说明（纯本地，不联网、不读凭据）
  -h, --help                   显示本帮助（纯本地，不联网、不读凭据）

示例:
  node hy3d_call.mjs -i ./role_front.png --pbr --tex-res 4k --face-count 300000 --dry-run
  node hy3d_call.mjs -i ./role_front.png --pbr --tex-res 4k --json
  node hy3d_call.mjs --image-url https://example.com/front.png --view left=https://example.com/left.png --view back=https://example.com/back.png --pbr
  node hy3d_call.mjs --query 1357237233311637504 --json
  node hy3d_call.mjs --auth-where
`;

function usageError(msg) {
  log(`错误: ${msg}`);
  process.exit(1);
}

function printModels(asJson = false) {
  if (asJson) {
    process.stdout.write(JSON.stringify({
      endpoint: PLATFORMS.tokenhub.baseUrl(),
      submitPath: '/v1/api/3d/submit',
      queryPath: '/v1/api/3d/query',
      models: KNOWN_MODELS,
    }, null, 2) + '\n');
    return;
  }
  log(`TokenHub 基址: ${PLATFORMS.tokenhub.baseUrl()} （异步接口 POST /v1/api/3d/submit -> POST /v1/api/3d/query）`);
  for (const [id, info] of Object.entries(KNOWN_MODELS)) {
    log(`  ${id.padEnd(18)} 并发:${info.concurrency}  ${info.tasks} — ${info.note}`);
  }
}

function handleAuthWhere(asJson = false) {
  const cred = resolveProviderCredential('tokenhub');
  const baseUrl = PLATFORMS.tokenhub.baseUrl();
  if (!cred) {
    const payload = {
      ok: false,
      configured: false,
      provider: 'tokenhub',
      configKey: 'secrets.tokenhub.api-key',
      baseUrl,
      acceptedSources: [
        'env:TOKENHUB_API_KEY (或兼容别名 TENCENT_TOKENHUB_API_KEY / HY3D_API_KEY)',
        'vault:tokenhub/api-key (Windows DPAPI 本机凭据库)',
        `keyfile:${join(codexHome(), 'tokenhub.key')}`,
        'runtime-env:配置键 runtime.env-file (APP_RUNTIME_ENV) 指向的外部环境文件',
      ],
    };
    if (asJson) process.stdout.write(JSON.stringify(payload, null, 2) + '\n');
    else {
      log('凭据状态: 未配置（secrets.tokenhub.api-key）');
      log(`目标基址: ${baseUrl}`);
      log('支持以下任一 git 外方式注入（按优先级排序）：');
      for (const s of payload.acceptedSources) log(`  - ${s}`);
    }
    process.exit(1);
  }
  const payload = {
    ok: true,
    configured: true,
    provider: 'tokenhub',
    configKey: 'secrets.tokenhub.api-key',
    source: cred.source,
    baseUrl,
  };
  if (asJson) process.stdout.write(JSON.stringify(payload, null, 2) + '\n');
  else log(`凭据状态: 已就绪（来源: ${cred.source}，基址: ${baseUrl}）`);
}

function handleAuthStore(target, asJson = false) {
  if (!['vault', 'keyfile'].includes(target)) {
    usageError(`--auth-store 只支持 vault 或 keyfile，收到 "${target}"`);
  }
  let secret = '';
  if (process.stdin.isTTY) {
    secret = readHiddenLineFromTty('请输入腾讯云 TokenHub API Key（输入过程无回显，回车确认）：');
  } else {
    secret = readFileSync(0, 'utf8').trim();
  }
  if (!secret) usageError('未读到有效密钥内容，未写入任何存储');
  if (/\s/.test(secret)) usageError('密钥包含空白字符或换行，请核对后重试');

  if (target === 'vault') {
    if (process.platform !== 'win32') {
      usageError('vault 模式依赖 Windows DPAPI；非 Windows 环境请改用 --auth-store keyfile 或环境变量 TOKENHUB_API_KEY');
    }
    setCredential('tokenhub/api-key', secret, 'hy3d-auth-store');
    const out = { ok: true, target: 'vault', id: 'tokenhub/api-key' };
    if (asJson) process.stdout.write(JSON.stringify(out, null, 2) + '\n');
    else log('已无回显加密写入本机 DPAPI 凭据库（id: tokenhub/api-key）');
    return;
  }

  const keyPath = join(codexHome(), 'tokenhub.key');
  mkdirSync(dirname(keyPath), { recursive: true });
  writeFileSync(keyPath, `${secret}\n`, { encoding: 'utf8', mode: 0o600 });
  const out = { ok: true, target: 'keyfile', path: keyPath };
  if (asJson) process.stdout.write(JSON.stringify(out, null, 2) + '\n');
  else log(`已无回显写入本机私有密钥文件：${keyPath}`);
}

/**
 * 读取并校验本地图片，返回纯 base64 字符串（不带 data:image/... 前缀，对齐官方文档示例 `/9j/4QlQ...`）。
 */
function loadLocalImageBase64(filePath) {
  const abs = resolve(filePath);
  let st;
  try {
    st = statSync(abs);
  } catch {
    usageError(`输入图片不存在或不可读: "${filePath}"`);
  }
  if (!st.isFile()) usageError(`输入图片路径不是普通文件: "${filePath}"`);
  const ext = extname(abs).toLowerCase();
  if (!IMAGE_EXT_SET.has(ext)) {
    usageError(`输入图片格式不支持 "${ext || '(无扩展名)'}"，TokenHub 要求 jpg / jpeg / png / webp`);
  }
  if (st.size === 0) usageError(`输入图片为空文件: "${filePath}"`);
  if (st.size > MAX_LOCAL_IMAGE_BYTES) {
    usageError(`本地图片大小 ${(st.size / 1048576).toFixed(2)}MB 超过 TokenHub base64 原图上限 6MB（大文件请改传 --image-url，<10MB）`);
  }
  const buf = readFileSync(abs);
  return { base64: buf.toString('base64'), bytes: st.size, ext: ext.slice(1) };
}

function parseMultiViews(rawViews) {
  if (!rawViews || !rawViews.length) return [];
  const seen = new Set();
  const list = [];
  for (const item of rawViews) {
    const eq = item.indexOf('=');
    if (eq <= 0 || eq === item.length - 1) {
      usageError(`--view 格式须为 <视角>=<图片URL>（如 left=https://example.com/left.png），收到 "${item}"`);
    }
    const viewType = item.slice(0, eq).trim();
    const viewUrl = item.slice(eq + 1).trim();
    if (!VIEW_TYPES.includes(viewType)) {
      usageError(`--view 视角 "${viewType}" 非法，合法值: ${VIEW_TYPES.join(' / ')}`);
    }
    if (!/^https?:\/\//i.test(viewUrl)) {
      usageError(`--view "${viewType}" 的地址须为 http(s) URL（TokenHub multi_view_images.view_image_url 仅接收 URL）`);
    }
    if (seen.has(viewType)) {
      usageError(`--view 视角 "${viewType}" 重复：每个视角仅允许一张图片`);
    }
    seen.add(viewType);
    list.push({ view_type: viewType, view_image_url: viewUrl });
  }
  return list;
}

function buildSubmitPayload(values) {
  const model = (values.model || 'hy-3d-3.6').trim();
  if (!model) usageError('模型名不能为空');

  const promptSources = [values.prompt, values['prompt-file'], values.stdin].filter(Boolean).length;
  if (promptSources > 1) usageError('-p / -f / --stdin 只能选择一种提示词来源');

  let prompt = '';
  if (values.prompt) prompt = values.prompt;
  else if (values['prompt-file']) {
    try { prompt = readFileSync(resolve(values['prompt-file']), 'utf8'); }
    catch (e) { usageError(`无法读取提示词文件 "${values['prompt-file']}": ${e.message}`); }
  } else if (values.stdin) {
    try { prompt = readFileSync(0, 'utf8'); }
    catch (e) { usageError(`无法读取标准输入: ${e.message}`); }
  }
  prompt = prompt.trim();

  const hasLocalImg = Boolean(values.image);
  const hasImgUrl = Boolean(values['image-url']);
  const hasPrompt = Boolean(prompt);
  const multiViews = parseMultiViews(values.view);

  // 互斥校验（官方契约：prompt、image_base64、image_url 必填其一，且两两不能共存）
  const mainInputs = [hasPrompt, hasLocalImg, hasImgUrl].filter(Boolean).length;
  if (mainInputs === 0) {
    usageError('缺少输入：必须提供 -i <本地图片>、--image-url <图片URL> 或 -p/-f/--stdin <文生3D提示词> 之一');
  }
  if (hasPrompt && (hasLocalImg || hasImgUrl)) {
    usageError('参数冲突：TokenHub 规定 prompt 与 image_base64 / image_url 不能同时存在');
  }
  if (hasLocalImg && hasImgUrl) {
    usageError('参数冲突：-i（image_base64）与 --image-url 不能同时存在');
  }
  if (multiViews.length > 0 && !hasImgUrl) {
    usageError('多视角模式（--view）必须同时提供 --image-url 作为正视图（官方接口不接受本地 image_base64 搭配 multi_view_images）');
  }
  if (hasImgUrl && !/^https?:\/\//i.test(values['image-url'].trim())) {
    usageError(`--image-url 必须是 http(s) URL，收到 "${values['image-url']}"`);
  }
  if (hasPrompt && [...prompt].length > MAX_PROMPT_CHARS) {
    usageError(`提示词长度 ${[...prompt].length} 超过官方上限 ${MAX_PROMPT_CHARS} 个 UTF-8 字符`);
  }

  const generateType = values['generate-type'] || 'Normal';
  if (!GENERATE_TYPES.includes(generateType)) {
    usageError(`--generate-type 只支持 ${GENERATE_TYPES.join(' / ')}（区分大小写），收到 "${generateType}"`);
  }

  const payload = { model };
  let imageMeta = null;
  const inputMode = hasPrompt ? 'text' : (multiViews.length > 0 ? 'multi-view' : 'single-image');

  if (hasPrompt) {
    payload.prompt = prompt;
  } else if (hasLocalImg) {
    const loaded = loadLocalImageBase64(values.image);
    payload.image_base64 = loaded.base64;
    imageMeta = { bytes: loaded.bytes, format: loaded.ext, base64Chars: loaded.base64.length };
  } else {
    payload.image_url = values['image-url'].trim();
    if (multiViews.length > 0) payload.multi_view_images = multiViews;
  }

  if (values['generate-type']) payload.generate_type = generateType;

  if (values['face-count'] !== undefined) {
    const fc = Number(values['face-count']);
    if (!Number.isInteger(fc) || fc < 1000 || fc > 2000000) {
      usageError(`--face-count 必须是 [1000, 2000000] 范围内的整数，收到 "${values['face-count']}"`);
    }
    payload.face_count = fc;
  }
  if (values['face-strict']) payload.face_strict_mode = true;

  if (values.style !== undefined) {
    if (!STYLES.includes(values.style)) {
      usageError(`--style 只支持 ${STYLES.join(' / ')}，收到 "${values.style}"`);
    }
    if (inputMode !== 'text') {
      usageError('--style 仅文本输入（文生3D）支持；单图或多图输入传入时服务端会拒绝提交');
    }
    payload.style = values.style;
  }

  const isGeometry = generateType === 'Geometry';
  const ignoredOnGeometry = [];
  if (values.pbr) {
    if (isGeometry) ignoredOnGeometry.push('--pbr');
    else payload.enable_pbr = true;
  }
  if (values.seamless) {
    if (isGeometry) ignoredOnGeometry.push('--seamless');
    else payload.seam_less = true;
  }
  if (values['tex-res'] !== undefined) {
    const tr = values['tex-res'].toLowerCase();
    if (!TEX_RES_SET.includes(tr)) {
      usageError(`--tex-res 只支持 ${TEX_RES_SET.join(' / ')}，收到 "${values['tex-res']}"`);
    }
    if (isGeometry) ignoredOnGeometry.push('--tex-res');
    else payload.tex_res = tr;
  }
  if (values['tex-fmt'] !== undefined) {
    const tf = values['tex-fmt'].toLowerCase();
    if (!TEX_FMT_SET.includes(tf)) {
      usageError(`--tex-fmt 只支持 ${TEX_FMT_SET.join(' / ')}，收到 "${values['tex-fmt']}"`);
    }
    if (isGeometry) ignoredOnGeometry.push('--tex-fmt');
    else payload.tex_fmt = tf;
  }
  if (values['bake-lighting']) {
    if (isGeometry) ignoredOnGeometry.push('--bake-lighting');
    else payload.bake_lighting = true;
  }
  if (values['ao-strength'] !== undefined) {
    const ao = Number(values['ao-strength']);
    if (!Number.isFinite(ao) || ao < 0 || ao > 1) {
      usageError(`--ao-strength 必须是 [0, 1] 范围内的数值，收到 "${values['ao-strength']}"`);
    }
    if (isGeometry) {
      ignoredOnGeometry.push('--ao-strength');
    } else if (inputMode !== 'multi-view') {
      usageError('--ao-strength 仅在「多视角输入 + Normal 模式」下支持；单图或文本输入传入时服务端会拒绝提交');
    } else {
      payload.ao_strength = ao;
    }
  }
  if (ignoredOnGeometry.length > 0) {
    log(`提示: generate_type=Geometry（白模）下贴图相关参数不生效，已省略: ${ignoredOnGeometry.join(', ')}`);
  }

  if (values['result-format'] !== undefined) {
    const rf = values['result-format'].toLowerCase();
    if (!RESULT_FMT_SET.includes(rf)) {
      usageError(`--result-format 可选值为 ${RESULT_FMT_SET.join(' / ')}（不传则默认返回 obj/glb），收到 "${values['result-format']}"`);
    }
    payload.result_format = rf;
  }

  return { payload, model, inputMode, generateType, imageMeta };
}

function redactPayload(payload, imageMeta) {
  const copy = { ...payload };
  if ('image_base64' in copy) {
    copy.image_base64 = `<base64:${imageMeta ? `${imageMeta.format},${imageMeta.bytes}B,${imageMeta.base64Chars}chars` : `${copy.image_base64.length}chars`}>`;
  }
  return copy;
}

function requireTokenhubCredential() {
  const cred = resolveProviderCredential('tokenhub');
  if (!cred) {
    log('错误: 未找到腾讯云 TokenHub API 密钥（配置键 secrets.tokenhub.api-key）。');
    log('请通过以下任一 git 外方式配置（切勿写入仓库或发进聊天）：');
    log('  1) 本机无回显加密录入（Windows 推荐）：node ~/.agents/skills/hunyuan-3d/scripts/hy3d_call.mjs --auth-store vault');
    log('  2) 环境变量注入：设置 TOKENHUB_API_KEY（或兼容别名 TENCENT_TOKENHUB_API_KEY / HY3D_API_KEY）');
    log(`  3) 专用密钥文件：写入 ${join(codexHome(), 'tokenhub.key')}（单行纯密钥）`);
    log('  4) 外部环境文件：将配置键 runtime.env-file（APP_RUNTIME_ENV）指向含 TOKENHUB_API_KEY=... 的文件');
    process.exit(1);
  }
  return cred;
}

async function postJson(url, apiKey, body) {
  const resp = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });
  const text = await resp.text();
  let data = null;
  try { data = JSON.parse(text); } catch {}
  if (!resp.ok) {
    const reqId = data?.request_id || data?.error?.request_id || '';
    const detail = data?.error?.message || data?.message || text.slice(0, 400);
    const err = new Error(`HTTP ${resp.status}${reqId ? ` (request_id=${reqId})` : ''}: ${detail}`);
    err.status = resp.status;
    err.requestId = reqId || null;
    throw err;
  }
  if (!data || typeof data !== 'object') {
    throw new Error(`服务端返回非 JSON 响应: ${text.slice(0, 300)}`);
  }
  if (data.error) {
    const msg = typeof data.error === 'string' ? data.error : (data.error.message || JSON.stringify(data.error));
    const err = new Error(`服务端返回错误${data.request_id ? ` (request_id=${data.request_id})` : ''}: ${msg}`);
    err.requestId = data.request_id || null;
    throw err;
  }
  return data;
}

async function poll3dJob(apiKey, baseUrl, model, taskId, timeoutSec, firstIntervalMs, quiet) {
  const t0 = Date.now();
  const deadline = t0 + timeoutSec * 1000;
  let intervalMs = firstIntervalMs;
  let transientRetries = 0;
  const trace = [];
  let firstPoll = true;

  while (Date.now() < deadline) {
    if (!firstPoll) {
      await new Promise((r) => setTimeout(r, intervalMs));
      intervalMs = Math.min(Math.round(intervalMs * 1.3), 20000);
    }
    firstPoll = false;

    try {
      const data = await postJson(`${baseUrl}/v1/api/3d/query`, apiKey, { model, id: taskId });
      const atMs = Date.now() - t0;
      const status = data.status || 'unknown';
      const last = trace[trace.length - 1];
      if (!last || last.status !== status) {
        trace.push({ atMs, status, requestId: data.request_id || null });
        if (!quiet) log(`  ${(atMs / 1000).toFixed(1)}s  status=${status}${data.request_id ? ` (request_id=${data.request_id})` : ''}`);
      }
      if (status === 'completed') {
        return {
          done: true,
          status: 'completed',
          pollMs: atMs,
          trace,
          job: data,
        };
      }
      if (status === 'failed') {
        const reason = data.fail_reason || data.message || '服务端标记任务 status=failed';
        const err = new Error(`3D 生成失败 (taskId=${taskId}${data.request_id ? `, request_id=${data.request_id}` : ''}): ${reason}`);
        err.taskStatus = 'failed';
        err.trace = trace;
        err.requestId = data.request_id || null;
        throw err;
      }
      // queued / in_progress 或其他中间态：继续轮询
      transientRetries = 0;
    } catch (e) {
      if (e.taskStatus === 'failed') throw e;
      const transient = (e.status >= 500 || e.status === 429) ||
        (e.cause && ['ECONNRESET', 'ETIMEDOUT', 'ECONNREFUSED', 'UND_ERR_SOCKET'].includes(e.cause.code));
      if (transient && transientRetries < 3) {
        transientRetries++;
        intervalMs = Math.min(intervalMs * 2, 20000);
        continue;
      }
      throw e;
    }
  }
  return { done: false, status: 'timeout', pollMs: Date.now() - t0, trace, job: null };
}

function allowDownloadUrl(url, baseUrl) {
  if (url.startsWith('https://')) return true;
  // 离线回环契约测试允许下载 http://127.0.0.1
  if (/^http:\/\/127\.0\.0\.1(?::\d+)?\//.test(url) && /^http:\/\/127\.0\.0\.1(?::\d+)?\b/.test(baseUrl)) {
    return true;
  }
  return false;
}

async function downloadAsset(url, destDir, fileName, maxBytes, baseUrl) {
  if (!allowDownloadUrl(url, baseUrl)) {
    throw new Error(`拒绝非 HTTPS 下载地址: ${url}`);
  }
  const resp = await fetch(url);
  if (!resp.ok) throw new Error(`下载失败 HTTP ${resp.status}`);
  const buf = Buffer.from(await resp.arrayBuffer());
  if (buf.length === 0) throw new Error('下载文件为空');
  if (buf.length > maxBytes) {
    throw new Error(`文件体积 ${(buf.length / 1048576).toFixed(1)}MB 超过上限 ${(maxBytes / 1048576).toFixed(0)}MB`);
  }
  mkdirSync(destDir, { recursive: true });
  const localPath = join(destDir, fileName);
  writeFileSync(localPath, buf);
  return { localPath, size: buf.length };
}

function guessExtFromUrl(url, fallbackExt) {
  try {
    const pathname = new URL(url).pathname;
    const ext = extname(pathname).toLowerCase().replace(/^\./, '');
    if (ext && /^[a-z0-9]{2,5}$/.test(ext)) return ext;
  } catch {}
  return fallbackExt;
}

async function collectJobAssets(items, taskDir, maxBytes, baseUrl, noDownload) {
  const results = [];
  const list = Array.isArray(items) ? items : [];
  for (let i = 0; i < list.length; i++) {
    const item = list[i] || {};
    const type = String(item.type || 'model').toLowerCase();
    const url = item.url || null;
    const previewUrl = item.preview_image_url || null;
    const suffix = list.length > 1 ? `_${i}` : '';
    const entry = {
      type,
      url,
      localPath: null,
      size: null,
      previewImageUrl: previewUrl,
      previewLocalPath: null,
    };
    if (!noDownload && url) {
      const ext = guessExtFromUrl(url, type === 'obj' ? 'zip' : type);
      const fname = `model${suffix}_${type}.${ext}`;
      try {
        const dl = await downloadAsset(url, taskDir, fname, maxBytes, baseUrl);
        entry.localPath = dl.localPath;
        entry.size = dl.size;
      } catch (e) {
        log(`警告: 模型文件下载失败（生成已完成，保留远端 URL）: ${e.message}`);
      }
    }
    if (!noDownload && previewUrl) {
      const pext = guessExtFromUrl(previewUrl, 'png');
      const pfname = `preview${suffix}_${type}.${pext}`;
      try {
        const pdl = await downloadAsset(previewUrl, taskDir, pfname, maxBytes, baseUrl);
        entry.previewLocalPath = pdl.localPath;
      } catch (e) {
        log(`警告: 预览图下载失败: ${e.message}`);
      }
    }
    results.push(entry);
  }
  return results;
}

async function main() {
  let parsed;
  try {
    parsed = parseArgs({
      options: {
        image: { type: 'string', short: 'i' },
        'image-url': { type: 'string' },
        view: { type: 'string', multiple: true },
        prompt: { type: 'string', short: 'p' },
        'prompt-file': { type: 'string', short: 'f' },
        stdin: { type: 'boolean' },
        model: { type: 'string', short: 'm' },
        'generate-type': { type: 'string' },
        'face-count': { type: 'string' },
        'face-strict': { type: 'boolean' },
        style: { type: 'string' },
        pbr: { type: 'boolean' },
        seamless: { type: 'boolean' },
        'tex-res': { type: 'string' },
        'tex-fmt': { type: 'string' },
        'bake-lighting': { type: 'boolean' },
        'ao-strength': { type: 'string' },
        'result-format': { type: 'string' },
        'submit-only': { type: 'boolean' },
        query: { type: 'string' },
        'dry-run': { type: 'boolean' },
        'out-dir': { type: 'string', short: 'o' },
        'no-download': { type: 'boolean' },
        intl: { type: 'boolean' },
        'base-url': { type: 'string' },
        timeout: { type: 'string', short: 't' },
        interval: { type: 'string' },
        json: { type: 'boolean' },
        quiet: { type: 'boolean', short: 'q' },
        'auth-where': { type: 'boolean' },
        'auth-store': { type: 'string' },
        'list-models': { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
      allowPositionals: false,
    });
  } catch (e) {
    usageError(`未知参数或缺少取值: ${e.message}（用 --help 查看用法）`);
  }

  const { values } = parsed;
  if (values.help) {
    process.stdout.write(USAGE);
    process.exit(0);
  }
  if (values['list-models']) {
    printModels(Boolean(values.json));
    process.exit(0);
  }
  if (values['auth-where']) {
    handleAuthWhere(Boolean(values.json));
    process.exit(0);
  }
  if (values['auth-store'] !== undefined) {
    handleAuthStore(values['auth-store'], Boolean(values.json));
    process.exit(0);
  }

  const baseUrl = (values['base-url']
    || (values.intl ? PLATFORMS.tokenhub.intlBaseUrl : PLATFORMS.tokenhub.baseUrl()))
    .replace(/\/+$/, '');
  const timeoutSec = values.timeout !== undefined
    ? Number(values.timeout)
    : Number(getConfig('endpoints.tokenhub.3d-timeout-sec', { fallback: 900 }) || 900);
  if (!Number.isFinite(timeoutSec) || timeoutSec <= 0) usageError('--timeout 必须是正数秒');
  const firstIntervalMs = values.interval !== undefined
    ? Math.round(Number(values.interval) * 1000)
    : 10000;
  if (!Number.isFinite(firstIntervalMs) || firstIntervalMs < 50) usageError('--interval 必须是合法秒数');

  const maxDownloadBytes = Number(getConfig('outputs.model-3d-max-download-mb', { fallback: 300 }) || 300) * 1024 * 1024;
  const configuredOutDir = getConfig('outputs.model-3d', { fallback: null });
  const outRoot = resolve(values['out-dir'] || configuredOutDir || './artifacts/hy3d');

  // 1) --query 续查模式（不重新提交）
  if (values.query !== undefined) {
    const taskId = values.query.trim();
    if (!taskId) usageError('--query 任务 ID 不能为空');
    const model = (values.model || 'hy-3d-3.6').trim();
    if (values['dry-run']) {
      const cred = resolveProviderCredential('tokenhub');
      const preview = {
        dryRun: true,
        action: 'query',
        endpoint: `${baseUrl}/v1/api/3d/query`,
        body: { model, id: taskId },
        credentialConfigured: Boolean(cred),
        credentialSource: cred ? cred.source : null,
      };
      process.stdout.write(JSON.stringify(preview, null, 2) + '\n');
      process.exit(0);
    }
    const cred = requireTokenhubCredential();
    if (!values.quiet) log(`续查 3D 任务: id=${taskId} | model=${model} | 节点=${baseUrl} | 密钥=${cred.source}`);
    const t0 = Date.now();
    try {
      const polled = await poll3dJob(cred.key, baseUrl, model, taskId, timeoutSec, firstIntervalMs, values.quiet);
      if (!polled.done) {
        const out = {
          ok: false,
          action: 'query',
          taskId,
          model,
          credentialSource: cred.source,
          error: { code: 'TASK_TIMEOUT', message: `任务在 ${timeoutSec}s 内仍未完成，可再次 --query ${taskId} 续查`, retryable: true },
          trace: polled.trace,
        };
        if (values.json) process.stdout.write(JSON.stringify(out, null, 2) + '\n');
        else log(`错误: ${out.error.message}`);
        process.exit(1);
      }
      const taskDir = join(outRoot, taskId);
      const assets = await collectJobAssets(polled.job.data, taskDir, maxDownloadBytes, baseUrl, values['no-download']);
      const out = {
        ok: true,
        action: 'query',
        taskId,
        model,
        requestId: polled.job.request_id || null,
        status: polled.job.status,
        creditConsumed: polled.job.result_credit_consumed ?? null,
        creditDetails: polled.job.result_credit_details ?? null,
        credentialSource: cred.source,
        timing: { pollMs: polled.pollMs, totalMs: Date.now() - t0 },
        assets,
      };
      if (!values['no-download']) {
        mkdirSync(taskDir, { recursive: true });
        writeFileSync(join(taskDir, 'result.json'), JSON.stringify(out, null, 2), 'utf8');
      }
      if (values.json) process.stdout.write(JSON.stringify(out, null, 2) + '\n');
      else {
        for (const a of assets) process.stdout.write(`${a.localPath || a.url}\n`);
      }
      return;
    } catch (e) {
      const out = {
        ok: false,
        action: 'query',
        taskId,
        model,
        requestId: e.requestId || null,
        credentialSource: cred.source,
        error: { code: 'QUERY_FAILED', message: e.message, taskStatus: e.taskStatus || null },
        trace: e.trace || [],
      };
      if (values.json) process.stdout.write(JSON.stringify(out, null, 2) + '\n');
      else log(`错误: ${e.message}`);
      process.exit(1);
    }
  }

  // 2) 提交任务模式：先完成全部本地参数与图片大小校验，再接触凭据或网络
  const built = buildSubmitPayload(values);

  if (values['dry-run']) {
    const cred = resolveProviderCredential('tokenhub');
    const preview = {
      dryRun: true,
      action: values['submit-only'] ? 'submit-only' : 'submit-and-poll',
      submitEndpoint: `${baseUrl}/v1/api/3d/submit`,
      queryEndpoint: `${baseUrl}/v1/api/3d/query`,
      inputMode: built.inputMode,
      generateType: built.generateType,
      outDir: outRoot,
      body: redactPayload(built.payload, built.imageMeta),
      credentialConfigured: Boolean(cred),
      credentialSource: cred ? cred.source : null,
    };
    process.stdout.write(JSON.stringify(preview, null, 2) + '\n');
    process.exit(0);
  }

  const cred = requireTokenhubCredential();
  const localReqId = `hy3d-${randomUUID().slice(0, 8)}`;

  if (!values.quiet) {
    log(`模型: ${built.model} | 模式: ${built.inputMode} (${built.generateType}) | 节点: ${baseUrl} | 密钥: ${cred.source}`);
    log('提交 3D 生成任务...');
  }

  const t0 = Date.now();
  try {
    const sub = await postJson(`${baseUrl}/v1/api/3d/submit`, cred.key, built.payload);
    const submitMs = Date.now() - t0;
    const taskId = sub.id ? String(sub.id) : '';
    if (!taskId) {
      throw new Error(`提交响应缺少任务 id${sub.request_id ? ` (request_id=${sub.request_id})` : ''}`);
    }

    mkdirSync(outRoot, { recursive: true });
    const pendingPath = join(outRoot, `${localReqId}.pending.json`);
    const pendingRecord = {
      taskId,
      localRequestId: localReqId,
      submitRequestId: sub.request_id || null,
      object: sub.object || '3d_job',
      model: built.model,
      inputMode: built.inputMode,
      generateType: built.generateType,
      status: sub.status || 'queued',
      submittedAt: new Date().toISOString(),
      expiresHint: 'TokenHub 3D 任务 ID 有效期 24 小时，超时或中断请用 resume 命令续查，勿重复提交',
      resume: `node "${resolve(process.argv[1])}" --query ${taskId} -m ${built.model}`,
    };
    writeFileSync(pendingPath, JSON.stringify(pendingRecord, null, 2), 'utf8');

    if (values['submit-only']) {
      const out = {
        ok: true,
        action: 'submit-only',
        taskId,
        requestId: sub.request_id || null,
        status: sub.status || 'queued',
        model: built.model,
        pendingFile: pendingPath,
        resume: pendingRecord.resume,
        credentialSource: cred.source,
        timing: { submitMs, totalMs: Date.now() - t0 },
      };
      if (values.json) process.stdout.write(JSON.stringify(out, null, 2) + '\n');
      else {
        log(`已提交（--submit-only）: taskId=${taskId} | pending=${pendingPath}`);
        process.stdout.write(`${taskId}\n`);
      }
      return;
    }

    if (!values.quiet) log(`已提交: taskId=${taskId} (status=${sub.status || 'queued'}) | 轮询中...`);
    const polled = await poll3dJob(cred.key, baseUrl, built.model, taskId, timeoutSec, firstIntervalMs, values.quiet);
    if (!polled.done) {
      const out = {
        ok: false,
        action: 'submit-and-poll',
        taskId,
        submitRequestId: sub.request_id || null,
        model: built.model,
        pendingFile: pendingPath,
        resume: pendingRecord.resume,
        credentialSource: cred.source,
        error: {
          code: 'TASK_TIMEOUT',
          message: `任务在 ${timeoutSec}s 内未完成，pending 已保留在 ${pendingPath}，可用 --query ${taskId} 续查（勿重复提交）`,
          retryable: true,
        },
        timing: { submitMs, pollMs: polled.pollMs, totalMs: Date.now() - t0 },
        trace: polled.trace,
      };
      if (values.json) process.stdout.write(JSON.stringify(out, null, 2) + '\n');
      else log(`错误: ${out.error.message}`);
      process.exit(1);
    }

    const taskDir = join(outRoot, taskId);
    const assets = await collectJobAssets(polled.job.data, taskDir, maxDownloadBytes, baseUrl, values['no-download']);
    const totalMs = Date.now() - t0;
    const out = {
      ok: true,
      action: 'submit-and-poll',
      taskId,
      submitRequestId: sub.request_id || null,
      queryRequestId: polled.job.request_id || null,
      model: built.model,
      inputMode: built.inputMode,
      generateType: built.generateType,
      status: polled.job.status,
      creditConsumed: polled.job.result_credit_consumed ?? null,
      creditDetails: polled.job.result_credit_details ?? null,
      credentialSource: cred.source,
      timing: { submitMs, pollMs: polled.pollMs, totalMs },
      trace: polled.trace,
      assets,
    };

    if (!values['no-download']) {
      mkdirSync(taskDir, { recursive: true });
      writeFileSync(join(taskDir, 'result.json'), JSON.stringify(out, null, 2), 'utf8');
    }
    try { unlinkSync(pendingPath); } catch {}

    if (values.json) {
      process.stdout.write(JSON.stringify(out, null, 2) + '\n');
    } else {
      if (!values.quiet) {
        const creditInfo = out.creditConsumed != null ? ` | 消耗积分: ${out.creditConsumed}` : '';
        log(`完成: taskId=${taskId} | 耗时 ${(totalMs / 1000).toFixed(1)}s${creditInfo}`);
      }
      for (const a of assets) process.stdout.write(`${a.localPath || a.url}\n`);
    }
  } catch (e) {
    const out = {
      ok: false,
      localRequestId: localReqId,
      model: built.model,
      requestId: e.requestId || null,
      credentialSource: cred.source,
      error: {
        code: 'REQUEST_FAILED',
        message: e.message,
        taskStatus: e.taskStatus || null,
      },
      timing: { totalMs: Date.now() - t0 },
      trace: e.trace || [],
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
