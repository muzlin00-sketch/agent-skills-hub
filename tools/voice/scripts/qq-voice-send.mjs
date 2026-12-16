/**
 * QQ 语音条发送：用 DSH 已配置的 QQ 开放平台 bot 凭据，把音频作为语音消息发给指定用户。
 *
 * 前提：本机装有 dsh-im（@xmanrui/dsh-im）且已接入 QQ 开放平台 bot。
 * 路径按脚本自身位置定位；SDK 或配置不在默认位置时用环境变量覆盖。
 *
 * 用法：
 *   node qq-voice-send.mjs <wav路径> [--openid <接收者openid>] [--dry]
 *
 * 环境变量：
 *   QQ_VOICE_SDK_DIR  指定 @tencent-connect/qqbot-nodejs 的 dist 目录
 *   DSH_HOME          默认 ~/.dsh
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import url from 'node:url';

function fail(msg, code = 2) {
  console.error(`[qq-voice] ${msg}`);
  process.exit(code);
}

const args = process.argv.slice(2);
const wavPath = args.find((a, i) => !a.startsWith('--') && !args[i - 1]?.startsWith('--openid'));
const openidArg = (() => {
  const i = args.indexOf('--openid');
  return i >= 0 ? args[i + 1] : null;
})();
const dry = args.includes('--dry');

if (!wavPath) fail('用法: node qq-voice-send.mjs <wav路径> [--openid <openid>] [--dry]');
if (!fs.existsSync(wavPath)) fail(`找不到音频: ${wavPath}`);
if (!/\.(wav|mp3|silk|slk|amr)$/i.test(wavPath)) {
  fail('QQ 语音直传支持 .wav/.mp3/.silk/.amr；其他格式先转码（可参考 tools/voice 产物）。');
}

const DSH_HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
const CONFIG = path.join(DSH_HOME, 'integrations', 'dsh-qq', 'config.json');
const CREDS = path.join(DSH_HOME, '.credentials.yaml');
if (!fs.existsSync(CONFIG)) fail(`找不到 QQ 集成配置: ${CONFIG}`);
if (!fs.existsSync(CREDS)) fail(`找不到凭据文件: ${CREDS}`);

const SDK_DIR = process.env.QQ_VOICE_SDK_DIR
  || path.join(DSH_HOME, 'profiles', 'desktop', 'node_modules', '@tencent-connect', 'qqbot-nodejs', 'dist');
if (!fs.existsSync(path.join(SDK_DIR, 'index.js'))) {
  fail(`SDK 不在 ${SDK_DIR}；用 QQ_VOICE_SDK_DIR 指定 dist 目录。`);
}

/** 从简单 YAML 里按顶层键取值（不解析嵌套结构，够用即可）。 */
function loadYamlKey(file, key) {
  const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const m = lines[i].match(/^\s*([A-Za-z0-9_.-]+)\s*:\s*(.*)$/);
    if (!m || m[1] !== key) continue;
    let v = m[2].trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    if (v) return v;
    for (let j = i + 1; j < lines.length; j += 1) {
      const nxt = lines[j];
      if (!nxt.trim()) continue;
      if (!/^\s+/.test(nxt)) break;
      return nxt.trim();
    }
  }
  return null;
}

const cfg = JSON.parse(fs.readFileSync(CONFIG, 'utf8'));
const bot = cfg.bots?.[0];
if (!bot) fail('config.json 里没有 bot');
const secret = loadYamlKey(CREDS, bot.secretRef);
if (!secret) fail(`凭据里找不到 ${bot.secretRef}`);

const target = {
  scope: 'c2c',
  targetId: openidArg || bot.ownerUserOpenid,
};

const size = fs.statSync(wavPath).size;
console.log('[qq-voice] appId  =', bot.appId);
console.log('[qq-voice] target =', target.scope, `${target.targetId.slice(0, 8)}…`);
console.log('[qq-voice] audio  =', path.basename(wavPath), `${(size / 1024).toFixed(1)} KB`);

if (size > 20 * 1024 * 1024) fail('超过 QQ 语音 20MB 上限。');
if (dry) {
  console.log('[qq-voice] --dry，未发送。');
  process.exit(0);
}

const sdk = await import(url.pathToFileURL(path.join(SDK_DIR, 'index.js')).href);
const QQBotCtor = sdk.QQBot ?? sdk.default?.QQBot ?? sdk.default;
if (typeof QQBotCtor !== 'function') {
  fail(`SDK 导出里找不到 QQBot 构造函数，实际导出: ${Object.keys(sdk).join(', ')}`, 3);
}

const client = new QQBotCtor({
  appId: bot.appId,
  appSecret: secret,
  logger: { info: () => {}, warn: () => {}, error: (...a) => console.error('[sdk]', ...a) },
});

try {
  const result = await client.sendVoice(target, { buffer: fs.readFileSync(wavPath) }, {});
  console.log('[qq-voice] 已提交。messageId =', result?.message?.id ?? result?.message?.message_id ?? '(无)');
  if (!result?.message) {
    console.warn('[qq-voice] 注意：接口返回了 file_info 但没有 messageId，发送结果不确定，不要重复提交。');
  }
} catch (err) {
  console.error('[qq-voice] 发送失败:', err?.message ?? err);
  if (err?.response?.data) {
    console.error('[qq-voice] 平台返回:', JSON.stringify(err.response.data).slice(0, 500));
  }
  process.exitCode = 1;
}
