#!/usr/bin/env node
/**
 * 环境变量与本机配置的统一解析内核（Node 侧唯一实现；Python 侧 tools/lib/tool_paths.py 与之逐条对齐）。
 *
 * 单一真相源是仓库根的 config/registry.json：每个配置键的规范环境变量名、旧环境变量别名、
 * 旧配置键别名、类型、默认值与敏感标记都只在那里写一次。本模块只负责按固定优先级取值，
 * 派生模板（tools/gen-config-templates.mjs）与所有消费脚本都走这里，避免「同一台机器两种答案」。
 *
 * 取值优先级（getConfig 逐级下落，前面的有值就不再往下看）：
 *   1. opts.override           调用方显式给的值（CLI 参数、函数参数）
 *   2. 规范环境变量              registry 的 env 字段
 *   3. 兼容环境变量别名          registry 的 envAliases
 *   4. 本机配置文件              显式传入的 file > AGENT_LOCAL_CONFIG > AGENT_TOOL_PATHS >
 *                               <agentsHome>/config/local.json > 只读回退 <agentsHome>/config/tool-paths.json
 *                               （同时认 registry 的 configAliases，如 paths.profile）
 *   5. registry 默认值           registry 的 default
 *   6. opts.fallback            调用方兜底值
 *
 * 本机配置文件位置：AGENT_LOCAL_CONFIG > AGENT_TOOL_PATHS > <agentsHome>/config/local.json，
 * 前两者与 local.json 都不存在、而旧 <agentsHome>/config/tool-paths.json 存在时，只读回退，
 * 并在 **stderr** 打一次迁移提示（stdout 留给 --json 输出，绝不污染）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..');
const REGISTRY_FILE = path.join(REPO_ROOT, 'config', 'registry.json');
const LOCAL_SCHEMA_FILE = path.join(REPO_ROOT, 'config', 'local.schema.json');
const LEGACY_NAME = 'tool-paths.json';
const LOCAL_NAME = 'local.json';
const MIGRATE_HINT_ENV = 'AGENT_CONFIG_QUIET';

const TYPES = new Set(['string', 'path', 'path[]', 'url', 'number', 'integer', 'boolean', 'enum', 'secret', 'object', 'string[]']);
// 域清单的唯一真相源是 registry.json 的 domains 段；这里只保留「必须存在」的基线，
// 新增域（如 work）不必改代码，注册表里加上就会生效。
// 曾经这份 ID 列表与 registry.domains 各维护一份，结果新增域时两处必漂移。
const DOMAIN_IDS_BASELINE = ['host', 'paths', 'roots', 'tools', 'models', 'outputs', 'endpoints', 'deploys', 'peers', 'runtime', 'secrets', 'privacy'];
function domainIdsOf(reg) {
  const declared = Array.isArray(reg?.domains) ? reg.domains.map(d => d.id).filter(Boolean) : [];
  return new Set([...DOMAIN_IDS_BASELINE, ...declared]);
}
const PLATFORMS = ['windows', 'macos', 'linux'];

// 只用于「键值看起来像作者私货」的告警，不拦截合法取值。
const AUTHOR_PATH_PATTERNS = [
  {re: /\b[A-Za-z]:[\\/]/, why: 'Windows 盘符绝对路径'},
  {re: /\/(?:home|Users)\/[^/\\\s]+/, why: '个人目录绝对路径'},
  {re: /\b(?:10|127|192\.168|172\.(?:1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}(?:\.\d{1,3})?\b/, why: '内网或回环 IP'},
  {re: /\bDESKTOP-[A-Z0-9]+/i, why: '具体主机名'},
];

// ---------------------------------------------------------------- 基础工具

let registryCache = null;

/** 读 config/registry.json（进程内缓存）。文件缺失/坏 JSON 直接抛错——它是真相源，不能静默降级。 */
export function loadRegistry(file = REGISTRY_FILE) {
  if (file === REGISTRY_FILE && registryCache) return registryCache;
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    throw new Error(`读不到配置注册表：${file}（${e.code || e.message}）；它是环境变量与本机配置的唯一真相源，缺失时所有取值都不可信`);
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    throw new Error(`配置注册表不是合法 JSON：${file}（${e.message}）`);
  }
  const reg = normalizeRegistry(parsed);
  if (file === REGISTRY_FILE) registryCache = reg;
  return reg;
}

function normalizeRegistry(parsed) {
  const keys = Array.isArray(parsed?.keys) ? parsed.keys : [];
  const byKey = new Map();
  const byEnv = new Map();
  for (const k of keys) {
    if (!k || typeof k !== 'object' || typeof k.key !== 'string') continue;
    byKey.set(k.key, k);
    for (const env of [k.env, ...(Array.isArray(k.envAliases) ? k.envAliases : [])]) {
      if (typeof env === 'string' && env && !byEnv.has(env)) byEnv.set(env, k.key);
    }
  }
  return {...parsed, keys, byKey, byEnv};
}

/** 取单条键定义；未登记返回 null（调用方决定是报错还是放过）。 */
export function registryKey(key, opts = {}) {
  return loadRegistry(opts.registryFile || REGISTRY_FILE).byKey.get(key) || null;
}

/** 全部键定义（按注册表顺序）。 */
export function registryKeys(opts = {}) {
  return loadRegistry(opts.registryFile || REGISTRY_FILE).keys.slice();
}

export function isPlainObject(v) {
  return v != null && typeof v === 'object' && !Array.isArray(v);
}

/** 按点号路径取值（不认别名、不认环境变量，纯取值）。 */
export function getPath(obj, dotted) {
  let cur = obj;
  for (const part of String(dotted).split('.')) {
    if (!isPlainObject(cur) || !(part in cur)) return undefined;
    cur = cur[part];
  }
  return cur;
}

/** 按点号路径写值（中间层缺就建对象）。返回写入后的对象。 */
export function setPath(obj, dotted, value) {
  const parts = String(dotted).split('.');
  let cur = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    const part = parts[i];
    if (!isPlainObject(cur[part])) cur[part] = {};
    cur = cur[part];
  }
  cur[parts[parts.length - 1]] = value;
  return obj;
}

/** 空值判定：null/undefined/空字符串/空数组视为「没配」，其余（含 false、0）算有值。 */
export function isBlank(value) {
  if (value == null) return true;
  if (typeof value === 'string') return value.trim() === '';
  if (Array.isArray(value)) return value.length === 0;
  return false;
}

function envValue(name) {
  const raw = process.env[name];
  return isBlank(raw) ? undefined : raw;
}

/** 本机配置文件是否被环境变量显式指定（迁移提示在显式指定时不该打扰）。 */
function explicitLocalFile(opts = {}) {
  if (opts.file) return opts.file;
  return envValue('AGENT_LOCAL_CONFIG') || envValue('AGENT_TOOL_PATHS') || null;
}

// ---------------------------------------------------------------- agentsHome / 配置文件定位

/**
 * 解析 agentsHome —— 即 ~/.agents 本体（不是 $HOME）。
 *
 * 口径与 knowledge/tools/check.mjs、skills/host-detect 对齐：
 *   opts.agentsHome > `home` 传入 > AGENT_ASSET_HOME > AGENT_HOME > os.homedir()，再拼 .agents。
 * 注意 home 排在环境变量之前：测试用 `{home}` 做隔离时必须真的隔离，
 * 宿主机上残留的 AGENT_ASSET_HOME 不能把测试带偏到真实用户目录。
 */
export function resolveAgentsHome(opts = {}) {
  const looksLikeAgentsHome = (p) => path.basename(path.resolve(p)) === '.agents';
  const finish = (p) => {
    const abs = path.resolve(p);
    return looksLikeAgentsHome(abs) ? abs : path.join(abs, '.agents');
  };
  if (!isBlank(opts.agentsHome)) return finish(opts.agentsHome);
  if (!isBlank(opts.home)) return finish(opts.home);
  const assetHome = envValue('AGENT_ASSET_HOME');
  if (assetHome && looksLikeAgentsHome(assetHome)) return path.resolve(assetHome);
  const agentHome = envValue('AGENT_HOME');
  if (agentHome) return finish(agentHome);
  if (assetHome) return finish(assetHome);
  return path.join(os.homedir(), '.agents');
}

/**
 * 解析本机配置文件路径。
 * 返回 {file, exists, source, legacy}：source 说明这一行结果是怎么来的（报告与排错用），
 * legacy=true 表示命中的是旧 tool-paths.json（只读回退）。
 */
export function resolveConfigFile(opts = {}) {
  const agentsHome = resolveAgentsHome(opts);
  const primary = path.join(agentsHome, 'config', LOCAL_NAME);
  const legacy = path.join(agentsHome, 'config', LEGACY_NAME);
  const candidates = [];
  if (!isBlank(opts.file)) candidates.push({file: path.resolve(opts.file), source: 'opts.file'});
  const envLocal = envValue('AGENT_LOCAL_CONFIG');
  const envLegacy = envValue('AGENT_TOOL_PATHS');
  if (envLocal) candidates.push({file: path.resolve(envLocal), source: 'AGENT_LOCAL_CONFIG'});
  if (envLegacy && envLegacy !== envLocal) candidates.push({file: path.resolve(envLegacy), source: 'AGENT_TOOL_PATHS'});
  candidates.push({file: primary, source: 'local.json'});
  for (const c of candidates) {
    if (fs.existsSync(c.file)) return {file: c.file, exists: true, source: c.source, legacy: false, agentsHome};
  }
  // 只读回退：旧配置存在才用，且不再写回。
  if (fs.existsSync(legacy)) {
    return {file: legacy, exists: true, source: 'tool-paths.json(旧版回退)', legacy: true, agentsHome};
  }
  return {file: primary, exists: false, source: 'local.json(未创建)', legacy: false, agentsHome};
}

const warned = new Set();
function warnOnce(id, message) {
  if (warned.has(id)) return;
  warned.add(id);
  // 一律走 stderr：stdout 只留给真正的结果（--json 输出、CLI 取值），提示污染 stdout 会弄坏管道消费。
  process.stderr.write(`${message}\n`);
}

/** 迁移提示（只在回退旧配置时出现一次；AGENT_CONFIG_QUIET=1 静默）。 */
function maybeMigrationHint(file, opts = {}) {
  if (!file || !file.legacy) return;
  if (envValue(MIGRATE_HINT_ENV) === '1' || opts.quiet === true) return;
  if (envValue('AGENT_LOCAL_CONFIG') || envValue('AGENT_TOOL_PATHS')) return;
  const target = path.join(file.agentsHome, 'config', LOCAL_NAME);
  warnOnce(`migrate:${file.file}`, [
    `[config] 正在只读回退旧配置 ${file.file}`,
    `[config] 新版本用 ${target} 作为本机配置文件；运行 \`node ${path.join(REPO_ROOT, 'tools/lib/config.mjs')} migrate\` 无损迁移（会先备份旧文件）。`,
    `[config] 想关掉这条提示：设置 ${MIGRATE_HINT_ENV}=1。`
  ].join('\n'));
}

/**
 * 读本机配置（返回 {file, data, exists, source, legacy, agentsHome}）。
 * 显式指定的文件坏 JSON 抛错（静默当空配置会让人以为「没配置」）；
 * 自动回退到的旧文件坏 JSON 也抛错——那同样是配置错误，不该被吞掉。
 */
export function loadLocalConfig(opts = {}) {
  const resolved = resolveConfigFile(opts);
  if (!resolved.exists) return {...resolved, data: {}};
  let text;
  try {
    text = fs.readFileSync(resolved.file, 'utf8');
  } catch (e) {
    throw new Error(`本机配置文件读不到：${resolved.file}（${e.code || e.message}）`);
  }
  let data;
  try {
    data = JSON.parse(text);
  } catch (e) {
    const hint = resolved.legacy ? `；可用 \`node tools/lib/config.mjs migrate\` 前先修好它` : '';
    throw new Error(`本机配置文件不是合法 JSON：${resolved.file}（${e.message}）${hint}`);
  }
  if (!isPlainObject(data)) throw new Error(`本机配置文件顶层必须是对象：${resolved.file}`);
  if (!opts.silent) maybeMigrationHint(resolved, opts);
  return {...resolved, data};
}

/** 在本机配置里按「本键 + configAliases」查找，返回 {value, key} 或 null。 */
function fromLocal(data, def) {
  if (!def) return null;
  if (def.key.startsWith('secrets.')) return null; // 密钥永远不从本机配置读
  for (const k of [def.key, ...(def.configAliases || [])]) {
    const v = getPath(data, k);
    if (!isBlank(v)) return {value: v, key: k};
  }
  return null;
}

/** 类型归一：env/local 的字符串形态按声明类型转换；转换失败保持原值（由 validate 报错）。 */
export function coerce(value, type) {
  if (value == null) return value;
  switch (type) {
    case 'number':
    case 'integer': {
      if (typeof value === 'number') return value;
      const n = Number(String(value).trim());
      return Number.isFinite(n) ? (type === 'integer' ? Math.trunc(n) : n) : value;
    }
    case 'boolean': {
      if (typeof value === 'boolean') return value;
      const s = String(value).trim().toLowerCase();
      if (['1', 'true', 'yes', 'on'].includes(s)) return true;
      if (['0', 'false', 'no', 'off'].includes(s)) return false;
      return value;
    }
    case 'path[]':
    case 'string[]': {
      if (Array.isArray(value)) return value;
      return String(value).split(path.delimiter).map(s => s.trim()).filter(Boolean);
    }
    default:
      return value;
  }
}

/**
 * 取一个配置值。参数：
 *   override  调用方显式值（最高优先级）
 *   fallback  调用方兜底值（最低优先级）
 *   home / agentsHome / file  隔离与定位参数（测试与工具传参用）
 * 返回值已按 registry 声明的 type 归一。
 */
export function getConfig(key, opts = {}) {
  const def = registryKey(key, opts);
  let data = null;
  const local = () => {
    if (data === null) data = loadLocalConfig(opts).data;
    return data;
  };
  // 1. override
  if (!isBlank(opts.override)) return coerce(opts.override, def?.type);
  if (def) {
    // 2. 规范环境变量 → 3. 兼容别名
    for (const env of [def.env, ...(def.envAliases || [])]) {
      if (!env) continue;
      const v = envValue(env);
      if (v !== undefined) return coerce(v, def.type);
    }
  }
  // 4. 本机配置文件
  const hit = fromLocal(local(), def);
  if (hit) return coerce(hit.value, def.type);
  // 5. registry 默认值
  if (def && !isBlank(def.default)) return coerce(def.default, def.type);
  // 未登记键：允许直接按点号从本机配置读（兼容历史上未登记的键，不报错）
  if (!def && !isBlank(key)) {
    const v = getPath(local(), key);
    if (!isBlank(v)) return v;
  }
  // 6. fallback
  return opts.fallback;
}

/** 带出处信息的取值（排错与 list 用）：{key, value, source, sensitive}。 */
export function explainConfig(key, opts = {}) {
  const def = registryKey(key, opts);
  const out = (value, source) => ({key, def, value, source, sensitive: !!(def && (def.sensitive || def.type === 'secret'))});
  if (!isBlank(opts.override)) return out(coerce(opts.override, def?.type), 'override');
  if (def) {
    for (const env of [def.env, ...(def.envAliases || [])]) {
      if (!env) continue;
      const v = envValue(env);
      if (v !== undefined) return out(coerce(v, def.type), `env:${env}`);
    }
  }
  const local = loadLocalConfig(opts);
  const hit = fromLocal(local.data, def);
  if (hit) return out(coerce(hit.value, def?.type), `${local.legacy ? 'legacy' : 'local'}:${hit.key}`);
  if (def && !isBlank(def.default)) return out(coerce(def.default, def.type), 'registry-default');
  if (!def && !isBlank(key)) {
    const v = getPath(local.data, key);
    if (!isBlank(v)) return out(v, `${local.legacy ? 'legacy' : 'local'}:${key}`);
  }
  if (!isBlank(opts.fallback)) return out(opts.fallback, 'fallback');
  return out(undefined, def ? 'unset' : 'unregistered');
}

/**
 * 取必填配置：缺值时抛带「配置键名 + 规范环境变量名 + 本机配置文件路径」的可执行引导错。
 * 绝不吞错：这类失败会在执行到一半才炸，代价远大于一条明确的报错。
 */
export function requireConfig(key, opts = {}) {
  const r = explainConfig(key, opts);
  if (!isBlank(r.value)) return r.value;
  const def = r.def;
  const local = loadLocalConfig({...opts, silent: true});
  const lines = [`缺少必需的配置：${key}${def ? `（${def.description}）` : '（未在 config/registry.json 登记）'}`];
  if (def) {
    lines.push(`  全部环境变量名：${[def.env, ...(def.envAliases || [])].filter(Boolean).join(' / ') || '无（只支持本机配置文件）'}`);
    lines.push(`  全部配置键名：${[def.key, ...(def.configAliases || [])].filter(Boolean).join(' / ')}`);
  }
  if (key.startsWith('secrets.')) {
    lines.push('  密钥只能来自环境变量或 runtime 配置文件，不能写进本机配置：');
    lines.push(`    export ${def?.env || 'VAR'}=...`);
    lines.push(`    或把 runtime.env-file（APP_RUNTIME_ENV）指向含该键的配置文件`);
  } else {
    lines.push(`  本机配置文件：${local.file}${local.exists ? '' : '（尚未创建）'}`);
    lines.push('  三种写法任选其一：');
    const steps = [];
    if (def?.env) steps.push(`环境变量：export ${def.env}=<值>`);
    steps.push(`本机配置：在 ${local.file} 写入 ${localSnippet(key)}`);
    steps.push('查看合法键与默认值：node tools/lib/config.mjs list');
    steps.forEach((s, i) => lines.push(`    ${i + 1}) ${s}`));
  }
  throw new Error(lines.join('\n'));
}

/**
 * 项目外资料的根映射（external://<root>/<相对路径> 里的 <root>）。
 * 只取本机配置的 roots.<name>（各机器自己的盘符与目录，git 外）；缺键返回 null 让调用方报「不在本机」。
 * 不设仓库级兜底表：每台机器的资料盘本来就不同，把某一台机器的盘符登记进仓库，
 * 只会让另一台机器拿着错路径跑，也让「换机器只改配置」这件事名存实亡。
 */
export function resolveRoot(name, opts = {}) {
  // 先把调用方的兜底值摘掉：它会把「本机没配」伪装成「配了」，根映射要先看本机有没有真值。
  const {fallback: _unused, ...base} = opts;
  const direct = getConfig(`roots.${name}`, {...base, fallback: null});
  if (!isBlank(direct)) return normalizeRoot(String(direct));
  return null;
}

/**
 * 根路径归一：盘符路径（`E:/…`、`E:\\…`）与已绝对的路径原样保留——在当前系统上 `path.resolve('E:/x')`
 * 会把盘符当成目录名拼到 cwd 上，变成 `/repo/E:/x`，那是个永远不存在的影子路径。
 * 只有真正的相对写法才按当前工作目录展开。
 */
function normalizeRoot(value) {
  const text = String(value).trim();
  if (/^[A-Za-z]:[\\/]/.test(text) || path.isAbsolute(text)) return text;
  return path.resolve(text);
}

/** 一次性取整张根映射表（全部来自本机配置），用于校验「索引里的根是否都认识」。 */
export function resolveRoots(opts = {}) {
  const known = new Set(loadRegistry(opts.registryFile).keys.filter(k => k.key.startsWith('roots.')).map(k => k.key.slice('roots.'.length)));
  const out = {};
  for (const name of [...known].sort()) {
    const value = resolveRoot(name, {...opts, silent: true});
    if (value) out[name] = value;
  }
  return out;
}

/** 把一个点号键渲染成可直接粘进本机配置的 JSON 片段（中间层自动展开）。 */
export function localSnippet(key, value = '<值>') {
  const parts = String(key).split('.');
  let out = value;
  for (let i = parts.length - 1; i >= 0; i--) out = {[parts[i]]: out};
  return JSON.stringify(out);
}

/** 打码：保留首尾用于辨认「是不是同一个 key」，中间不泄露。 */
export function maskSecret(value) {
  if (isBlank(value)) return null;
  const s = String(value);
  if (s.length <= 8) return `${'*'.repeat(Math.max(4, s.length))}`;
  return `${s.slice(0, 3)}${'*'.repeat(Math.max(4, s.length - 6))}${s.slice(-3)}`;
}

/** 按平台过滤：不匹配本平台的键标 enabled=false（值仍可读，只是「本机用不到」）。 */
export function platformOf(platform = process.platform) {
  if (platform === 'win32') return 'windows';
  if (platform === 'darwin') return 'macos';
  return 'linux';
}

/**
 * 列出所有键的解析结果（敏感项自动打码）。
 * 返回 {agentsHome, configFile, entries:[{key, domain, value, source, sensitive, type, enabled}]}
 */
export function listResolved(opts = {}) {
  const reg = loadRegistry(opts.registryFile || REGISTRY_FILE);
  const local = loadLocalConfig({...opts});
  const current = platformOf(opts.platform || process.platform);
  const entries = reg.keys.map(def => {
    const r = explainConfig(def.key, {...opts});
    const platforms = Array.isArray(def.platforms) && def.platforms.length ? def.platforms : PLATFORMS;
    return {
      key: def.key,
      domain: def.domain,
      type: def.type,
      env: def.env,
      source: r.source,
      sensitive: r.sensitive,
      platformSpecific: platforms.length !== PLATFORMS.length,
      enabled: platforms.includes(current),
      value: r.sensitive ? maskSecret(r.value) : r.value === undefined ? null : r.value
    };
  });
  return {agentsHome: local.agentsHome, configFile: local.file, configSource: local.source, legacy: local.legacy, entries};
}

// ---------------------------------------------------------------- 校验

function scanAuthorArtifacts(def) {
  const problems = [];
  const walk = (value, at) => {
    if (typeof value === 'string') {
      for (const p of AUTHOR_PATH_PATTERNS) {
        if (p.re.test(value)) problems.push(`${at} 的默认值像作者私货（${p.why}）：${value}`);
      }
    } else if (Array.isArray(value)) {
      value.forEach((v, i) => walk(v, `${at}[${i}]`));
    } else if (isPlainObject(value)) {
      for (const [k, v] of Object.entries(value)) walk(v, `${at}.${k}`);
    }
  };
  if (def.default !== null && def.default !== undefined) walk(def.default, `${def.key}.default`);
  return problems;
}

/**
 * 校验注册表结构完整性。返回 {errors:[], warnings:[]}。
 * 结构错一律 error（它是真相源）；类型/描述不完整也只报 error，避免「登记了但不可用」。
 */
export function validateRegistry(opts = {}) {
  const errors = [];
  const warnings = [];
  let reg;
  try {
    reg = loadRegistry(opts.registryFile || REGISTRY_FILE);
  } catch (e) {
    return {errors: [e.message], warnings};
  }
  if (!Number.isInteger(reg.version) || reg.version < 1) errors.push('registry.version 必须是正整数');
  const domainIds = new Set();
  for (const d of Array.isArray(reg.domains) ? reg.domains : []) {
    if (!d || typeof d.id !== 'string' || !d.id) errors.push('registry.domains 存在缺少 id 的项');
    else if (domainIds.has(d.id)) errors.push(`registry.domains 重复定义域：${d.id}`);
    else domainIds.add(d.id);
    if (d && (!d.title || !d.description)) errors.push(`registry.domains.${d.id} 缺少 title 或 description`);
  }
  for (const id of DOMAIN_IDS_BASELINE) if (!domainIds.has(id)) errors.push(`registry.domains 缺少必需域：${id}`);
  if (!Array.isArray(reg.keys) || !reg.keys.length) errors.push('registry.keys 不能为空');

  const seenKey = new Map();
  const seenEnv = new Map();
  const aliases = new Map(); // env 名 -> 键名列表（用于检测跨键冲突）
  for (const def of reg.keys) {
    const at = def?.key || '(无 key)';
    if (!def || typeof def !== 'object') {
      errors.push('registry.keys 存在非对象项');
      continue;
    }
    for (const field of ['key', 'domain', 'env', 'envAliases', 'configAliases', 'type', 'enum', 'default', 'sensitive', 'platforms', 'scope', 'owners', 'description']) {
      if (!(field in def)) errors.push(`${at} 缺少字段 ${field}`);
    }
    if (!/^[a-z][a-z0-9-]*(\.[a-z0-9][a-z0-9-]*)+$/.test(String(def.key || ''))) errors.push(`${at} 的键名必须是 域.名称 的点号形式`);
    if (seenKey.has(def.key)) errors.push(`重复的配置键：${def.key}`);
    seenKey.set(def.key, true);
    if (!domainIdsOf(reg).has(def.domain)) errors.push(`${at} 的 domain 未在 registry.domains 声明：${def.domain}`);
    if (def.key && !String(def.key).startsWith(`${def.domain}.`)) errors.push(`${at} 的键名第一段必须等于其 domain（${def.domain}）`);
    if (def.env !== null && !/^[A-Z][A-Z0-9_]*$/.test(String(def.env))) errors.push(`${at} 的 env 必须是全大写下划线命名或 null`);
    if (!Array.isArray(def.envAliases)) errors.push(`${at} 的 envAliases 必须是数组`);
    if (!Array.isArray(def.configAliases)) errors.push(`${at} 的 configAliases 必须是数组`);
    for (const a of def.envAliases || []) if (!/^[A-Z][A-Z0-9_]*$/.test(String(a))) errors.push(`${at} 的环境变量别名非法：${a}`);
    if (!TYPES.has(def.type)) errors.push(`${at} 的 type 非法：${def.type}`);
    if (def.type === 'enum') {
      if (!Array.isArray(def.enum) || !def.enum.length) errors.push(`${at} 是 enum 类型，必须给出非空 enum`);
      else if (isBlank(def.default) === false && !def.enum.includes(def.default)) errors.push(`${at} 的默认值不在 enum 取值内：${def.default}`);
    }
    if (!Array.isArray(def.platforms) || !def.platforms.length) errors.push(`${at} 的 platforms 不能为空`);
    for (const p of def.platforms || []) if (!PLATFORMS.includes(p)) errors.push(`${at} 的 platforms 含非法平台：${p}`);
    if (!['universal', 'work', 'personal'].includes(def.scope)) errors.push(`${at} 的 scope 非法：${def.scope}`);
    if (!Array.isArray(def.owners) || !def.owners.length) errors.push(`${at} 的 owners 不能为空`);
    if (!def.description || String(def.description).trim() === '') errors.push(`${at} 缺少 description`);

    // 环境变量全局唯一：规范名之间、规范名与别名之间都不能撞
    const envs = [def.env, ...(def.envAliases || [])].filter(Boolean);
    for (const env of envs) {
      if (seenEnv.has(env) && seenEnv.get(env) !== def.key) errors.push(`环境变量 ${env} 同时被 ${seenEnv.get(env)} 与 ${def.key} 使用`);
      else seenEnv.set(env, def.key);
      if (!aliases.has(env)) aliases.set(env, []);
      aliases.get(env).push(def.key);
    }

    // 密钥：必须 sensitive 且无默认值
    if (def.type === 'secret' || String(def.key).startsWith('secrets.')) {
      if (!String(def.key).startsWith('secrets.')) errors.push(`${at} 是 secret 类型，键名必须在 secrets 域下`);
      if (def.sensitive !== true) errors.push(`${at} 是密钥，必须 sensitive: true`);
      if (def.default !== null) errors.push(`${at} 是密钥，default 必须为 null（严禁默认值）`);
    }
    if (def.type !== 'secret' && def.sensitive === true) warnings.push(`${at} 标了 sensitive 但 type 不是 secret`);

    errors.push(...scanAuthorArtifacts(def));
  }
  // configAliases 指向的键必须真实存在，且别名不能被两个键同时认领
  const aliasOwner = new Map();
  for (const def of reg.keys) {
    for (const a of def.configAliases || []) {
      if (!reg.byKey.has(a)) errors.push(`${def.key} 的 configAliases 指向未登记的键：${a}`);
      if (aliasOwner.has(a) && aliasOwner.get(a) !== def.key) errors.push(`配置键别名 ${a} 同时被 ${aliasOwner.get(a)} 与 ${def.key} 认领`);
      else aliasOwner.set(a, def.key);
      if (reg.byKey.has(a) && reg.byKey.get(a).type !== def.type) warnings.push(`${def.key} 与别名 ${a} 的 type 不一致`);
    }
  }
  return {errors, warnings};
}

/**
 * 校验本机配置文件：
 *   - 必须是对象、键必须已登记、取值类型（以及 enum）必须匹配；
 *   - 拦截 secrets.*（禁止把密钥写进本机配置）；
 *   - 旧键名（configAliases）只告警不报错。
 */
export function validateLocalConfig(opts = {}) {
  const errors = [];
  const warnings = [];
  let local;
  try {
    local = loadLocalConfig({...opts, silent: true});
  } catch (e) {
    return {file: opts.file || null, exists: false, errors: [e.message], warnings};
  }
  if (!local.exists) {
    warnings.push(`本机配置文件尚未创建：${local.file}（未配置时全部取默认值或环境变量）`);
    return {file: local.file, exists: false, errors, warnings};
  }
  const reg = loadRegistry(opts.registryFile || REGISTRY_FILE);
  const walk = (obj, prefix) => {
    for (const [k, v] of Object.entries(obj)) {
      const dotted = prefix ? `${prefix}.${k}` : k;
      // 注释键：JSON 没有注释语法，本机配置用 $comment 记「这台机器为什么这样配」。
      // 它是给人看的，不是配置项，既不该登记成键，也不该被当成漏配报警。
      if (k === '$comment') continue;
      if (isPlainObject(v)) {
        // type: object 的键（如 privacy.projects 的「项目名 → 条目」）在注册表里只登记到这一层，
        // 条目内部的字段是这条键自己的结构，不是漏登记的配置项——只校验外层类型，不再往里钻。
        const holder = reg.byKey.get(dotted);
        if (holder) {
          if (holder.type !== 'object') errors.push(`${dotted}：应为 ${holder.type}，实际是对象`);
          continue;
        }
        walk(v, dotted);
        continue;
      }
      if (dotted.startsWith('secrets.') || dotted === 'secrets') {
        errors.push(`本机配置里出现密钥 ${dotted}：密钥只从环境变量或 runtime 配置文件读取，请从这里删除`);
        continue;
      }
      const def = reg.byKey.get(dotted);
      if (!def) {
        const aliasTarget = reg.keys.find(d => (d.configAliases || []).includes(dotted));
        if (aliasTarget) {
          warnings.push(`${dotted} 是 ${aliasTarget.key} 的旧键名，仍可用但建议改名`);
          continue;
        }
        warnings.push(`本机配置里出现未登记的键：${dotted}（先在 config/registry.json 登记，否则别的脚本读不到它）`);
        continue;
      }
      const typeErrors = checkValueType(v, def);
      errors.push(...typeErrors.map(m => `${dotted}：${m}`));
    }
  };
  walk(local.data, '');
  return {file: local.file, exists: true, errors, warnings};
}

function checkValueType(value, def) {
  if (def.type === 'boolean') {
    if (typeof value !== 'boolean') return ['应为布尔值 true/false'];
  } else if (def.type === 'number' || def.type === 'integer') {
    if (typeof value !== 'number' || !Number.isFinite(value)) return ['应为数字'];
    if (def.type === 'integer' && !Number.isInteger(value)) return ['应为整数'];
  } else if (def.type === 'string[]' || def.type === 'path[]') {
    if (!Array.isArray(value) && !(def.type === 'path[]' && typeof value === 'string')) return ['应为字符串数组'];
    if (Array.isArray(value) && value.some(x => typeof x !== 'string')) return ['数组元素必须都是字符串'];
  } else if (def.type === 'object') {
    if (!isPlainObject(value)) return ['应为对象'];
  } else if (typeof value !== 'string' && def.type !== 'enum') {
    return ['应为字符串'];
  }
  if (def.type === 'enum' && Array.isArray(def.enum) && !def.enum.includes(value)) {
    return [`取值必须是 ${def.enum.join(' / ')} 之一，当前是 ${JSON.stringify(value)}`];
  }
  if (def.type === 'url' && typeof value === 'string' && !/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
    return ['应为带协议的 URL（如 https://host）'];
  }
  return [];
}

// ---------------------------------------------------------------- 本机配置里的路径存在性

/**
 * 校验「本机配置里写下的路径」在本机是否真实存在。
 *
 * 判据（顺序即语义，别调换）：
 *   1. 只看 **type 为 path / path[]** 的键，键名一律从注册表读，不维护任何「要检查哪几个键」的清单；
 *   2. 只看**本机配置文件里给出且非空**的值——没配不报，缺键由调用方按「这台机器可以不配」处理，
 *      这里再报一遍就是重复告警；
 *   3. 注册表里声明不支持当前平台的键跳过：`tools.everything.es` 只在 Windows 有意义，
 *      在 macOS 上报「路径不存在」是噪音而不是问题；
 *   4. 其余「配了值但 fs.existsSync 为假」一律报 **warning**：存在性本身分不出「这台机器本该有却没有」
 *      与「这台机器本来就没有这个存档根」——分辨率不够就别假装够，用文案把两条出路写清。
 *
 * **为什么不查环境变量来源的值**：环境变量是按进程给的临时覆盖（临时切仓库、给子进程指一次产物目录、
 * CI 里指临时目录），不属于本机长期事实。把它们算进存在性检查，`AGENT_ASSET_REPO=/tmp/x` 这类一次性
 * 用法会每次刷警告；警告一多就被无视，真正「从别的机器抄来的死路径」反而被淹掉。换机器抄错的本机事实
 * 只可能落在本机配置文件里，所以检查范围与问题范围是对齐的。
 *
 * 敏感键（secrets.* 或 sensitive:true）只查「看起来就是路径」的值：API key、token 这类串天然不在文件系统里，
 * 逐条查会稳定误报，把真问题淹掉。判据见「是否为本地路径形态」那两行。
 *
 * `peers.*` 整体豁免：它存的是对端主机与网络共享（UNC / SMB），`fs.existsSync` 遇到暂时不可达的共享会返回假，
 * 「今天没连 VPN」不该被报成「配置抄错了」。
 *
 * @returns {{file:string|null, exists:boolean, errors:string[], warnings:string[], entries:object[]}}
 *   entries 是逐键的机器可读结果（键名、命中写法、是否存在、是否敏感），供 check-system 与测试直接消费。
 */
export function validateLocalPaths(opts = {}) {
  const errors = [];
  const warnings = [];
  const entries = [];
  let local;
  try {
    local = loadLocalConfig({...opts, silent: true});
  } catch (e) {
    return {file: opts.file || null, exists: false, errors: [e.message], warnings, entries};
  }
  if (!local.exists) return {file: local.file, exists: false, errors, warnings, entries};

  const reg = loadRegistry(opts.registryFile || REGISTRY_FILE);
  const platform = opts.platform || platformOf();
  const walk = (obj, prefix) => {
    for (const [k, v] of Object.entries(obj)) {
      const dotted = prefix ? `${prefix}.${k}` : k;
      // $comment 是本机配置里的说明文字，不是配置项
      if (k === '$comment') continue;
      if (isPlainObject(v)) {
        walk(v, dotted);
        continue;
      }
      // 未登记键、旧键名、类型不符都由 validateLocalConfig 负责报，这里不重复报；旧键名按目标键的类型查。
      const def = reg.byKey.get(dotted) || reg.keys.find(d => (d.configAliases || []).includes(dotted));
      // secret 类型也查：密钥写错路径同样会是「配了却不生效」，而它的失效方式最隐蔽——不会报错，
      // 只是某个服务一直连不上。类型不符已在上一行被类型校验接管，这里不重复。
      if (!def || !(def.type === 'path' || def.type === 'path[]' || def.type === 'secret')) continue;
      if (Array.isArray(def.platforms) && !def.platforms.includes(platform)) continue;
      const sensitive = def.sensitive === true || def.type === 'secret' || String(def.key).startsWith('secrets.');
      // 对端主机与网络共享：存在性取决于此刻通不通网，不取决于配置对不对。
      if (def.domain === 'peers') continue;
      for (const p of (Array.isArray(v) ? v : [v])) {
        if (isBlank(p) || typeof p !== 'string') continue;
        // 只认能落到本机文件系统上的路径；带协议的串（https://、external://）归各自的解析器管。
        if (/^[a-z][a-z0-9+.-]*:\/\//i.test(p)) continue;
        // 敏感值再收一道：密钥/令牌不是路径，只有写成盘符或根目录形态时才可能是「本该是路径却填错」。
        if (sensitive && !/^[A-Za-z]:[\\/]|^\/|^\\\\/.test(p)) continue;
        const exists = fs.existsSync(p);
        entries.push({key: def.key, seenAs: dotted, value: sensitive ? null : p, exists, sensitive});
        if (exists) continue;
        warnings.push(
          `${def.key} 配的是 ${sensitive ? `${maskSecret(p)}（敏感值已打码）` : p}，但本机不存在这个路径：` +
          '多半是从别的机器抄来的。要么改成本机真实路径，要么从本机配置文件里删掉这条（删掉只是提示「不在本机」，不算错）'
        );
      }
    }
  };
  walk(local.data, '');
  return {file: local.file, exists: true, errors, warnings, entries};
}

// ---------------------------------------------------------------- 迁移

/**
 * 把旧 tool-paths.json 无损迁移成 local.json。
 * 规则：旧文件内容原样搬过去；`paths.profile` 规范化为 `host.profile`（旧的保留一份不删，兼容其他读者）；
 * 旧文件先备份，目标已存在默认不覆盖。
 */
export function migrateLocalConfig(opts = {}) {
  const agentsHome = resolveAgentsHome(opts);
  const from = path.resolve(isBlank(opts.from) ? path.join(agentsHome, 'config', LEGACY_NAME) : opts.from);
  const to = path.resolve(isBlank(opts.to) ? path.join(agentsHome, 'config', LOCAL_NAME) : opts.to);
  const dryRun = opts.dryRun === true;
  const result = {from, to, dryRun, status: 'noop', changes: [], backup: null, forced: false};

  if (!fs.existsSync(from)) {
    result.status = 'missing-source';
    result.reason = `没有找到旧配置 ${from}，无需迁移`;
    return result;
  }
  let source;
  try {
    source = JSON.parse(fs.readFileSync(from, 'utf8'));
  } catch (e) {
    throw new Error(`旧配置不是合法 JSON：${from}（${e.message}）；请先修好它再迁移`);
  }
  if (!isPlainObject(source)) throw new Error(`旧配置顶层必须是对象：${from}`);

  const merged = opts.force && fs.existsSync(to) ? JSON.parse(fs.readFileSync(to, 'utf8')) : {};
  for (const [k, v] of Object.entries(source)) {
    if (isPlainObject(v) && isPlainObject(merged[k])) {
      merged[k] = deepMerge(v, merged[k]);
    } else if (!(k in merged) || opts.force) {
      merged[k] = v;
    }
  }
  const existingProfile = getPath(merged, 'host.profile');
  const legacyProfile = getPath(merged, 'paths.profile');
  if (!isBlank(legacyProfile) && isBlank(existingProfile)) {
    setPath(merged, 'host.profile', legacyProfile);
    result.changes.push(`paths.profile → host.profile（${legacyProfile}）`);
  }
  const secrets = collectKeys(merged).filter(k => k.startsWith('secrets.'));
  for (const s of secrets) {
    result.changes.push(`丢弃密钥 ${s}：密钥只从环境变量或 runtime 配置文件读取`);
    deletePath(merged, s);
  }

  if (fs.existsSync(to) && !opts.force) {
    result.status = 'target-exists';
    result.reason = `${to} 已存在；不会覆盖（确认要用旧文件覆盖时加 --force，会先备份）`;
    return result;
  }
  if (result.changes.length) result.changes.push('按 registry 规范键名重排');
  result.status = dryRun ? 'dry-run' : 'migrated';
  result.preview = merged;
  if (dryRun) return result;

  fs.mkdirSync(path.dirname(to), {recursive: true});
  if (fs.existsSync(to)) {
    result.backup = `${to}.bak-${timestamp()}`;
    fs.copyFileSync(to, result.backup);
  }
  const legacyBackup = `${from}.bak-${timestamp()}`;
  fs.copyFileSync(from, legacyBackup);
  result.backup = result.backup || legacyBackup;
  fs.writeFileSync(to, `${JSON.stringify(merged, null, 2)}\n`, 'utf8');
  return result;
}

function deepMerge(base, override) {
  const out = {...base};
  for (const [k, v] of Object.entries(override)) {
    out[k] = isPlainObject(v) && isPlainObject(out[k]) ? deepMerge(out[k], v) : v;
  }
  return out;
}

function collectKeys(obj, prefix = '') {
  const out = [];
  for (const [k, v] of Object.entries(obj)) {
    const dotted = prefix ? `${prefix}.${k}` : k;
    if (isPlainObject(v)) out.push(...collectKeys(v, dotted));
    else out.push(dotted);
  }
  return out;
}

function deletePath(obj, dotted) {
  const parts = dotted.split('.');
  let cur = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    if (!isPlainObject(cur[parts[i]])) return;
    cur = cur[parts[i]];
  }
  delete cur[parts[parts.length - 1]];
}

function timestamp() {
  const d = new Date();
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

// ---------------------------------------------------------------- CLI

const USAGE = [
  '用法: node tools/lib/config.mjs <命令> [参数]',
  '',
  '命令:',
  '  get <配置键>        取一个配置值（如 host.role、paths.asset-repo），缺值时以 1 退出并给出可执行引导',
  '  list                列出全部配置键的解析结果与出处（敏感项打码）',
  '  validate            校验 config/registry.json 结构 + 本机配置文件合法性 + 拦截密钥误写入',
  '  migrate [选项]      把旧 ~/.agents/config/tool-paths.json 无损迁移为 local.json',
  '',
  '选项:',
  '  --json              JSON 输出（get 只输出值本身；list/validate/migrate 输出完整结构）',
  '  --required          get 时缺值直接报错（默认就会报错，保留给脚本显式表达意图）',
  '  --home <目录>       按该用户目录隔离定位（等价于测试里的 home 参数）',
  '  --config <文件>     显式指定本机配置文件（优先于 AGENT_LOCAL_CONFIG）',
  '  --dry-run           migrate 只演算不落盘',
  '  --force             migrate 允许覆盖已存在的 local.json（先备份）',
  '  -h, --help          显示本帮助',
  '',
  '取值优先级: override > 规范环境变量 > 兼容环境变量别名 > 本机配置文件 > registry 默认值 > 调用方兜底。',
  '本机配置文件: AGENT_LOCAL_CONFIG > AGENT_TOOL_PATHS > <agentsHome>/config/local.json > 只读回退 tool-paths.json。'
].join('\n');

class UsageError extends Error {}

function parseCli(argv) {
  const opts = {command: null, positionals: [], json: false, help: false, dryRun: false, force: false, required: false, home: null, config: null};
  const takesValue = new Set(['--home', '--config']);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h' || a === '--help') {
      opts.help = true;
      continue;
    }
    if (a === '--json') { opts.json = true; continue; }
    if (a === '--dry-run') { opts.dryRun = true; continue; }
    if (a === '--force') { opts.force = true; continue; }
    if (a === '--required') { opts.required = true; continue; }
    if (takesValue.has(a)) {
      const v = argv[i + 1];
      if (v === undefined || v.startsWith('--')) throw new UsageError(`参数 ${a} 缺少取值`);
      opts[a.slice(2)] = v;
      i++;
      continue;
    }
    if (a.startsWith('-')) throw new UsageError(`未知参数: ${a}（可用 --json / --dry-run / --force / --home / --config / --help）`);
    if (opts.command === null) opts.command = a;
    else opts.positionals.push(a);
  }
  return opts;
}

function print(value) {
  if (typeof value === 'string') process.stdout.write(`${value}\n`);
  else process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function main(argv) {
  let opts;
  try {
    opts = parseCli(argv);
  } catch (e) {
    if (e instanceof UsageError) {
      process.stderr.write(`${e.message}\n用法: node tools/lib/config.mjs <get|list|validate|migrate> [--json] [--help]\n`);
      return 1;
    }
    throw e;
  }
  if (opts.help || opts.command === null) {
    print(USAGE);
    return opts.help ? 0 : 0;
  }
  const base = {home: opts.home || undefined, file: opts.config || undefined};

  if (opts.command === 'get') {
    const key = opts.positionals[0];
    if (!key) {
      process.stderr.write('缺少配置键：用法 node tools/lib/config.mjs get <配置键>\n');
      return 1;
    }
    const r = explainConfig(key, base);
    if (isBlank(r.value)) {
      try {
        requireConfig(key, base);
      } catch (e) {
        process.stderr.write(`${e.message}\n`);
        return 1;
      }
    }
    if (opts.json) {
      print({key, value: r.sensitive ? maskSecret(r.value) : r.value, source: r.source, sensitive: r.sensitive});
      return 0;
    }
    print(typeof r.value === 'string' ? r.value : JSON.stringify(r.value));
    return 0;
  }

  if (opts.command === 'list') {
    const out = listResolved(base);
    if (opts.json) {
      print(out);
      return 0;
    }
    const lines = [`# 本机配置：${out.configFile}（${out.configSource}）`, `# agentsHome：${out.agentsHome}`];
    // 按域分组打印：按域聚合后再输出，注册表里键的排列顺序变动不会把同一域切成几段。
    let domain = '';
    for (const e of [...out.entries].sort((a, b) => (a.domain === b.domain ? 0 : a.domain < b.domain ? -1 : 1))) {
      if (e.domain !== domain) {
        domain = e.domain;
        lines.push('', `[${domain}]`);
      }
      const value = e.value === null ? '(未设置)' : typeof e.value === 'string' ? e.value : JSON.stringify(e.value);
      lines.push(`  ${e.key} = ${value}  ← ${e.source}${e.enabled ? '' : '（本平台不适用）'}`);
    }
    print(lines.join('\n'));
    return 0;
  }

  if (opts.command === 'validate') {
    const reg = validateRegistry(base);
    const local = validateLocalConfig(base);
    // 路径存在性单列一段：它查的是「本机事实是否属实」，与结构/类型合法性是两回事，
    // 分开打印就不会让人以为本机配置文件本身写坏了。
    const paths = validateLocalPaths(base);
    const result = {
      ok: !reg.errors.length && !local.errors.length,
      registry: {file: REGISTRY_FILE, errors: reg.errors, warnings: reg.warnings},
      local: {file: local.file, exists: local.exists, errors: local.errors, warnings: local.warnings},
      localPaths: {file: paths.file, exists: paths.exists, checked: paths.entries.length, errors: paths.errors, warnings: paths.warnings}
    };
    if (opts.json) print(result);
    else {
      print(`注册表 ${REGISTRY_FILE}：${reg.errors.length ? `${reg.errors.length} 个错误` : '结构完整'}`);
      for (const e of reg.errors) print(`  ERROR ${e}`);
      for (const w of reg.warnings) print(`  WARN  ${w}`);
      print(`本机配置 ${local.file}：${local.exists ? (local.errors.length ? `${local.errors.length} 个错误` : '合法') : '未创建（不算错误）'}`);
      for (const e of local.errors) print(`  ERROR ${e}`);
      for (const w of local.warnings) print(`  WARN  ${w}`);
      if (paths.exists) {
        print(`本机配置里的路径：实查 ${paths.entries.length} 条，本机不存在 ${paths.warnings.length} 条`);
        for (const e of paths.errors) print(`  ERROR ${e}`);
        for (const w of paths.warnings) print(`  WARN  ${w}`);
      }
      print(result.ok ? '校验通过' : '校验失败');
    }
    return result.ok ? 0 : 1;
  }

  if (opts.command === 'migrate') {
    const r = migrateLocalConfig({...base, dryRun: opts.dryRun, force: opts.force});
    const shown = {...r};
    if (opts.json) print(shown);
    else {
      print(`源：${r.from}`);
      print(`目标：${r.to}`);
      for (const c of r.changes) print(`  变化 ${c}`);
      print(`结果：${describeMigrate(r)}`);
    }
    return r.status === 'target-exists' ? 1 : 0;
  }

  process.stderr.write(`未知命令: ${opts.command}（可用 get / list / validate / migrate）\n`);
  return 1;
}

function describeMigrate(r) {
  switch (r.status) {
    case 'migrated': return `已迁移（备份 ${r.backup}）`;
    case 'dry-run': return '演算完成，未落盘（去掉 --dry-run 才真正写入）';
    case 'target-exists': return r.reason;
    case 'missing-source': return r.reason;
    default: return '无变化';
  }
}

const invokedDirectly = (() => {
  try {
    return process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (invokedDirectly) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (e) {
    process.stderr.write(`${e.message}\n`);
    process.exitCode = 1;
  }
}

export {REPO_ROOT, REGISTRY_FILE, LOCAL_SCHEMA_FILE, LOCAL_NAME, LEGACY_NAME, USAGE};
