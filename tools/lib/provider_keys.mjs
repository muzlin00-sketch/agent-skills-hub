// 环境依赖：company（公司内网/开发主机，离职或换环境即失效；本机不依赖此项也可运行）
/**
 * 平台密钥解析（唯一真源）
 *
 * 供 sub_call.mjs 与 model_catalog.mjs 共用，避免两处各写一份解析顺序。
 * 解析顺序（各平台一致）：环境变量 > 统一 vault > 用户目录专用 keyfile > runtime.env > config.toml
 */
import { readFileSync } from 'fs';
import os from 'node:os';
import { join } from 'path';
import { getCredential } from './credential_store.mjs';
import { getConfig, registryKey } from './config.mjs';

let warnedNoRuntimeEnv = false;

/** Codex 配置目录（CODEX_HOME 优先，否则用户目录下的 .codex） */
export function codexHome() {
  const home = os.homedir();
  return getConfig('runtime.codex-home', {fallback: join(home, '.codex')});
}

export function readConfigToml() {
  try {
    return readFileSync(join(codexHome(), 'config.toml'), 'utf-8');
  } catch {
    return null;
  }
}

/** 截取 config.toml 中某个 [section] 的正文 */
export function configSection(cfg, header) {
  if (!cfg) return '';
  const start = cfg.indexOf(header);
  if (start === -1) return '';
  const end = cfg.indexOf('\n[', start + 1);
  return end === -1 ? cfg.slice(start) : cfg.slice(start, end);
}

function readLocalKeyFile(fileName) {
  try {
    const key = readFileSync(join(codexHome(), fileName), 'utf-8').trim();
    return key || null;
  } catch {
    return null;
  }
}

/**
 * 从 runtime 配置文件（键 runtime.env-file）里取第一个存在的变量值。
 * 文件名与兼容旧名由 config/registry.json 决定（规范名 APP_RUNTIME_ENV，历史名见该键的 envAliases），
 * 这里只做「读哪个文件」的取值，不再自己抄一遍环境变量名。
 * 不设默认路径：各机器该文件位置不同，猜一个默认值会把「读不到」伪装成「没配置」。
 */
function readRuntimeEnv(names) {
  const envPath = getConfig('runtime.env-file', {fallback: null});
  if (!envPath) {
    warnRuntimeEnv('未设置', '(runtime.env-file 为空：APP_RUNTIME_ENV 及其历史别名都没设)');
    return null;
  }
  let text;
  try {
    text = readFileSync(envPath, 'utf-8');
  } catch {
    warnRuntimeEnv('读不到', envPath);
    return null;
  }
  for (const name of names) {
    const m = text.match(new RegExp('^' + name + '\\s*=\\s*(.+)\\s*$', 'm'));
    if (m) {
      const value = m[1].trim().replace(/^["']|["']$/g, '');
      if (value) return value;
    }
  }
  return null;
}

/** 同一进程只提示一次，避免每次调用刷屏 */
function warnRuntimeEnv(reason, envPath) {
  if (warnedNoRuntimeEnv) return;
  warnedNoRuntimeEnv = true;
  console.warn(
    '[provider_keys] ' + reason + ' runtime.env-file=' + envPath + '，已跳过 runtime 配置回退；需要时请显式指向配置文件（APP_RUNTIME_ENV）。'
  );
}

/** 按 base_url 主机匹配 config.toml 里的 provider token（平台可能被改名） */
function providerTokenByHost(cfg, allowedHosts) {
  if (!cfg) return null;
  const parts = cfg.split(/\n(?=\[model_providers\.)/);
  for (const part of parts) {
    if (!part.startsWith('[model_providers.')) continue;
    const urlMatch = part.match(/base_url\s*=\s*"([^"]+)"/);
    if (!urlMatch) continue;
    try {
      const host = new URL(urlMatch[1]).hostname.toLowerCase();
      if (!allowedHosts.has(host)) continue;
    } catch {
      continue;
    }
    const token = part.match(/experimental_bearer_token\s*=\s*"([^"]+)"/);
    if (token) return token[1];
  }
  return null;
}

/** 把注册表里某组地址解析成主机名集合；解析不出来就返回空集，不猜默认值。 */
function hostsFrom(keys) {
  const hosts = new Set();
  for (const key of keys) {
    const raw = getConfig(key, { fallback: null });
    if (!raw) continue;
    try {
      hosts.add(new URL(String(raw)).hostname.toLowerCase());
    } catch {}
  }
  return hosts;
}

/**
 * 各服务商口径认哪些主机：直接取自注册表里的地址键，而不是写死域名。
 *
 * 关键点是「备用入口算不算同一个服务商」要看它跟主地址同不同源：
 * 主地址还是原厂时，直连/镜像当然是同一家（`--direct` 只是换个入口）；
 * 主地址一旦换成中转站，旧原厂的备用域名就不再属于这家了——继续认它，
 * 等于把密钥往一个已经不在使用中的主机上送。
 */
export function providerHosts(name) {
  if (name === 'twelveai' || name === 'ai12') {
    return hostsFrom(['endpoints.ai12.base-url']);
  }
  if (name === 'grs') {
    return hostsFrom(['endpoints.grs.base-url']);
  }
  if (name === 'tokenhub') {
    return hostsFrom(['endpoints.tokenhub.base-url']);
  }
  return new Set();
}

/** 兼容旧导出：每次访问都按当前配置重算，不要把快照存起来。 */
export const PROVIDER_HOSTS = {
  get twelveai() { return providerHosts('twelveai'); },
  get grs() { return providerHosts('grs'); },
  get tokenhub() { return providerHosts('tokenhub'); },
};

/**
 * 各平台的对话 API 端点（仅用于 OpenAI chat/completions 兼容通道；异步 3D/图片/视频走各自专用端点，勿混为对话模型）。
 * base_url 取注册表里的键（环境变量 > 本机配置 > 默认值），只拼路径。
 */
export function providerEndpoint(provider) {
  if (provider === 'grs') {
    return getConfig('endpoints.grs.base-url', {fallback: 'https://grsai.dakka.com.cn'}) + '/v1/chat/completions';
  }
  return getConfig('endpoints.ai12.base-url', {fallback: 'https://cdn.12ai.org'}) + '/v1/chat/completions';
}

/** 从 config/registry.json 读取 secret 键的规范环境变量与兼容别名清单（单一真源，不在脚本里重抄一遍）。 */
function secretEnvNames(secretKey, fallbackNames = []) {
  const def = registryKey(secretKey);
  if (!def) return fallbackNames;
  return [def.env, ...(def.envAliases || [])].filter(Boolean);
}

/**
 * 解析指定平台的密钥及来源说明（找不到返回 null）。
 * 返回 { key, source }，其中 source 仅标识来源类型，绝不包含任何密钥字符。
 * 注意：延迟读取，仅在实际发起调用或显式查询来源时调用，--help / --list-models 等纯本地命令不提前触发。
 */
export function resolveProviderCredential(provider) {
  if (provider === 'twelveai' || provider === 'ai12') {
    for (const envName of ['TWELVEAI_API_KEY', ...secretEnvNames('secrets.ai12.api-key', ['AI12_API_KEY'])]) {
      if (process.env[envName] && process.env[envName].trim()) {
        return { key: process.env[envName].trim(), source: `env:${envName}` };
      }
    }
    const vaultKey = getCredential('ai12/api-key');
    if (vaultKey && vaultKey.trim()) return { key: vaultKey.trim(), source: 'vault:ai12/api-key' };
    const localKey = readLocalKeyFile('subagent-twelveai.key');
    if (localKey) return { key: localKey, source: 'keyfile:subagent-twelveai.key' };
    const runtimeNames = ['TWELVEAI_API_KEY', ...secretEnvNames('secrets.ai12.api-key', ['AI12_API_KEY'])];
    const runtimeKey = readRuntimeEnv(runtimeNames);
    if (runtimeKey) return { key: runtimeKey, source: 'runtime-env' };
    const cfg = readConfigToml();
    for (const header of ['[model_providers.twelveai]', '[model_providers.12api]']) {
      const m = configSection(cfg, header).match(/experimental_bearer_token\s*=\s*"([^"]+)"/);
      if (m) return { key: m[1], source: `config.toml:${header}` };
    }
    const byHost = providerTokenByHost(cfg, PROVIDER_HOSTS.twelveai);
    return byHost ? { key: byHost, source: 'config.toml:host' } : null;
  }
  if (provider === 'grs') {
    for (const envName of secretEnvNames('secrets.grs.api-key', ['GRS_API_KEY'])) {
      if (process.env[envName] && process.env[envName].trim()) {
        return { key: process.env[envName].trim(), source: `env:${envName}` };
      }
    }
    const vaultKey = getCredential('grs/api-key');
    if (vaultKey && vaultKey.trim()) return { key: vaultKey.trim(), source: 'vault:grs/api-key' };
    const localKey = readLocalKeyFile('subagent-grs.key');
    if (localKey) return { key: localKey, source: 'keyfile:subagent-grs.key' };
    const runtimeKey = readRuntimeEnv(secretEnvNames('secrets.grs.api-key', ['GRS_API_KEY']));
    if (runtimeKey) return { key: runtimeKey, source: 'runtime-env' };
    const cfg = readConfigToml();
    for (const header of ['[model_providers.grs]', '[model_providers.grsai]']) {
      const m = configSection(cfg, header).match(/experimental_bearer_token\s*=\s*"([^"]+)"/);
      if (m) return { key: m[1], source: `config.toml:${header}` };
    }
    const byHost = providerTokenByHost(cfg, PROVIDER_HOSTS.grs);
    return byHost ? { key: byHost, source: 'config.toml:host' } : null;
  }
  if (provider === 'tokenhub') {
    const envNames = secretEnvNames('secrets.tokenhub.api-key', ['TOKENHUB_API_KEY', 'TENCENT_TOKENHUB_API_KEY', 'HY3D_API_KEY']);
    for (const envName of envNames) {
      if (process.env[envName] && process.env[envName].trim()) {
        return { key: process.env[envName].trim(), source: `env:${envName}` };
      }
    }
    const vaultKey = getCredential('tokenhub/api-key');
    if (vaultKey && vaultKey.trim()) return { key: vaultKey.trim(), source: 'vault:tokenhub/api-key' };
    const localKey = readLocalKeyFile('tokenhub.key');
    if (localKey) return { key: localKey, source: 'keyfile:tokenhub.key' };
    const runtimeKey = readRuntimeEnv(envNames);
    if (runtimeKey) return { key: runtimeKey, source: 'runtime-env' };
    return null;
  }
  return null;
}

/** 解析指定平台的密钥；找不到返回 null */
export function resolveProviderKey(provider) {
  const hit = resolveProviderCredential(provider);
  return hit ? hit.key : null;
}
