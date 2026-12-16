#!/usr/bin/env node
/**
 * 项目根解析内核：把「项目名」变成「项目根绝对路径」，只有这一处实现。
 *
 * 登记表是配置键 privacy.projects（结构在各机共享仓库，取值只在本机配置 git 外），
 * 形状：{"<项目名>": {"path": "<项目根绝对路径>", "copy": [{"path": "...", "note": "谁在用"}], "note": "..."}}
 *
 * 判定原则：
 *   - 只认登记过的名字，绝不按目录名相似度猜、不跨盘扫描；
 *   - 名字解析不出（未登记 / 有歧义）时**不给候选猜测**，把该登记什么原样报出去；
 *   - 现行根的判据是「path 指向含 AGENTS.md 的目录」，副本永远不被当作现行根返回。
 * 所有消费方（技能脚本、守卫、其他项目的接入技能）都调这里，避免各写一份找根逻辑。
 */
import fs from 'node:fs';
import path from 'node:path';
import {getConfig, getPath, isPlainObject, loadLocalConfig, resolveConfigFile, setPath} from './config.mjs';

const MARKER = 'AGENTS.md';

function readMap(opts) {
  // override 优先：测试与调用方要在不碰本机真实配置的前提下验证解析口径。
  const raw = opts.override !== undefined && opts.override !== null ? opts.override : getConfig('privacy.projects', opts);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  return raw;
}

function entryPath(entry) {
  if (!entry) return null;
  if (typeof entry === 'string') return entry; // 兼容手写的「名字 → 路径」简写
  if (typeof entry === 'object' && typeof entry.path === 'string' && entry.path.trim()) return entry.path;
  return null;
}

function copiesOf(entry) {
  if (!entry || typeof entry !== 'object' || !Array.isArray(entry.copy)) return [];
  return entry.copy.filter(c => c && typeof c.path === 'string' && c.path.trim());
}

function fsState(p, opts) {
  const abs = path.resolve(p);
  const exists = (opts.exists || fs.existsSync)(abs);
  if (!exists) return {path: abs, exists: false, hasAgents: false};
  const hasAgents = (opts.exists || fs.existsSync)(path.join(abs, MARKER));
  return {path: abs, exists: true, hasAgents};
}

export function listProjects(opts = {}) {
  const map = readMap(opts);
  return Object.keys(map)
    .sort()
    .map(name => {
      const entry = map[name];
      const root = entryPath(entry);
      return {
        name,
        ...(root ? fsState(root, opts) : {path: null, exists: false, hasAgents: false}),
        copies: copiesOf(entry).map(c => ({...fsState(c.path, opts), note: c.note || null})),
        note: (entry && typeof entry === 'object' && entry.note) || null
      };
    });
}

/**
 * 解析一个项目名。
 * 返回 {status: 'ok'|'unregistered'|'misconfigured'|'missing'|'ambiguous', ...}
 *   ok            → 带 path/exists/hasAgents/copies
 *   unregistered  → 登记表里没有这个名，registry 里有多少名字一并给出
 *   misconfigured → 登记了但缺 path 字段
 *   missing       → 登记了但目录不存在（不许悄悄退化成副本）
 *   ambiguous     → 输入同时命中多个名字（含大小写/子串歧义），列候选但不替用户挑
 */
export function resolveProject(name, opts = {}) {
  const map = readMap(opts);
  const names = Object.keys(map);
  const want = String(name || '').trim();
  const hint = () => `登记命令：hostctl project add "${want}" <项目根绝对路径>`;

  if (!want) return {status: 'unregistered', reason: '没有给项目名', names};
  const exact = names.filter(n => n === want);
  const ci = names.filter(n => n.toLowerCase() === want.toLowerCase());
  const hits = exact.length ? exact : ci;
  if (!hits.length) {
    // 不猜：只把登记了什么摆出来，让调用方换登记名或去补登记。
    const partial = names.filter(n => n.includes(want) || want.includes(n));
    return {
      status: 'unregistered',
      reason: `没有登记名为「${want}」的项目${partial.length ? `（相近的登记名：${partial.join('、')}，请按登记名调用）` : ''}`,
      names,
      hint: hint()
    };
  }
  if (hits.length > 1) return {status: 'ambiguous', reason: `登记表里有多个同名条目：${hits.join('、')}`, names};

  const nameKey = hits[0];
  const entry = map[nameKey];
  const root = entryPath(entry);
  if (!root) return {status: 'misconfigured', name: nameKey, reason: '登记项缺少 path 字段', hint: hint()};

  const state = fsState(root, opts);
  // 目录存在但缺 AGENTS.md，不是项目根：在那上面读文档会读到别人的东西，和「路径不存在」同等处理。
  const status = !state.exists ? 'missing' : !state.hasAgents ? 'not-a-project-root' : 'ok';
  const reason = status === 'missing'
    ? `登记的项目根不存在：${state.path}（不退回副本，先核登记或补 clone）`
    : status === 'not-a-project-root'
      ? `登记的目录里没有 ${MARKER}，不是项目根：${state.path}`
      : undefined;
  return {
    status,
    name: nameKey,
    ...state,
    copies: copiesOf(entry).map(c => ({...fsState(c.path, opts), note: c.note || null})),
    note: (entry && typeof entry === 'object' && entry.note) || null,
    ...(reason ? {reason, hint: hint()} : {})
  };
}

/**
 * 结构性体检：每条登记都该有 path、且 path 指向含 AGENTS.md 的目录。
 * 返回值就是问题清单，空数组 = 健康；守卫与 doctor 都读这一份。
 */
export function auditProjects(opts = {}) {
  const problems = [];
  for (const p of listProjects(opts)) {
    if (!p.path) {
      problems.push(`${p.name}：登记项缺少 path 字段`);
      continue;
    }
    if (!p.exists) {
      problems.push(`${p.name}：登记的路径不存在（${p.path}）`);
      continue;
    }
    if (!p.hasAgents) {
      problems.push(`${p.name}：登记的目录里没有 ${MARKER}，不是项目根（${p.path}）`);
    }
  }
  return problems;
}

/** 规范化：项目名列表里的每一项都要能解析成 ok，用于「配置改完立刻能验」的守卫。 */
export function assertResolvable(opts = {}) {
  const problems = [];
  for (const p of listProjects(opts)) {
    const r = resolveProject(p.name, opts);
    if (r.status !== 'ok') problems.push(`${p.name}：${r.status}｜${r.reason || ''}`);
  }
  return problems;
}

/**
 * 声明了名字却还没有登记根的项目：`privacy.project-names` 是「这台机器上的私人项目名」清单，
 * `privacy.projects` 是「名字 → 根」。两份清单各写各的时，名字在、根不在，按名找项目就会静默落空。
 * 返回未登记的名字（已登记但登记坏掉的由 auditProjects 负责）。
 */
export function unregisteredNames(opts = {}) {
  // 与 readMap 同一条来源规则：override 给了就只认 override，不能一半读参数、一半读本机配置。
  const names = opts.overrideNames !== undefined && opts.overrideNames !== null ? opts.overrideNames : getConfig('privacy.project-names', opts);
  const declared = Array.isArray(names) ? names : [];
  const map = readMap(opts);
  return declared.filter(n => typeof n === 'string' && n.trim() && !(n in map)).map(n => n.trim());
}

// ---------------------------------------------------------------- 写入（唯一写入口）

function timestamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/**
 * 登记前先证明「这个目录真的是那个项目根」：
 *   - 目录存在且含 AGENTS.md（不是随便一个工作目录）；
 *   - 不是同表里别的项目已经登记的根（两个名字指同一个根，说明名字错了）。
 * 返回错误清单，空数组才可以写盘。
 */
export function validateRegistration(name, targetPath, opts = {}) {
  const errors = [];
  const want = String(name || '').trim();
  if (!want) errors.push('项目名不能为空');
  const abs = String(targetPath || '').trim() ? path.resolve(String(targetPath).trim()) : '';
  if (!abs) errors.push('项目根路径不能为空');
  if (abs) {
    if (!fs.existsSync(abs)) errors.push(`目录不存在：${abs}`);
    else if (!fs.existsSync(path.join(abs, MARKER))) errors.push(`目录里没有 ${MARKER}，不是项目根：${abs}`);
  }
  const map = readMap(opts);
  for (const [other, entry] of Object.entries(map)) {
    if (other === want) continue;
    const p = entryPath(entry);
    if (p && abs && path.resolve(p) === abs) errors.push(`该目录已登记为「${other}」的项目根，一个目录只归一个项目`);
  }
  return errors;
}

/**
 * 写入登记表。写前备份整份本机配置（与 config.mjs 的 migrate 同一套备份命名），
 * 写后回读校验 JSON 可解析且目标项在位——写坏本机配置会让所有配置键一起失效。
 *
 * opts.file 可指定目标配置文件（测试用临时文件）；默认按 resolveConfigFile 的本机口径。
 */
export function registerProject(name, targetPath, opts = {}) {
  const want = String(name || '').trim();
  const errors = validateRegistration(want, targetPath, opts);
  if (errors.length) return {status: 'rejected', errors};

  const resolved = opts.file ? {file: path.resolve(opts.file), exists: fs.existsSync(opts.file)} : resolveConfigFile(opts);
  const file = resolved.file;
  let data = {};
  if (fs.existsSync(file)) {
    const text = fs.readFileSync(file, 'utf8');
    try {
      data = JSON.parse(text);
    } catch (e) {
      return {status: 'rejected', errors: [`本机配置不是合法 JSON，先修好再登记：${file}（${e.message}）`]};
    }
    if (!isPlainObject(data)) return {status: 'rejected', errors: [`本机配置顶层必须是对象：${file}`]};
  }

  const abs = path.resolve(String(targetPath).trim());
  const existing = getPath(data, 'privacy.projects');
  const map = isPlainObject(existing) ? existing : {};
  const prev = map[want];
  // 重登记时保留原有的副本清单与备注，只更新根。
  map[want] = isPlainObject(prev)
    ? {...prev, path: abs}
    : typeof prev === 'string'
      ? {path: abs, copy: [], note: ''}
      : {path: abs, copy: [], note: ''};
  setPath(data, 'privacy.projects', map);

  fs.mkdirSync(path.dirname(file), {recursive: true});
  let backup = null;
  if (fs.existsSync(file)) {
    backup = `${file}.bak-${timestamp()}`;
    fs.copyFileSync(file, backup);
  }
  fs.writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`, 'utf8');

  let after;
  try {
    after = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    if (backup) fs.copyFileSync(backup, file);
    return {status: 'rejected', errors: [`写后回读失败，已从备份还原：${e.message}`], backup};
  }
  if (!isPlainObject(getPath(after, 'privacy.projects')) || !getPath(after, `privacy.projects.${want}`)) {
    if (backup) fs.copyFileSync(backup, file);
    return {status: 'rejected', errors: ['写后回读校验不通过，已从备份还原'], backup};
  }
  return {status: 'ok', file, backup, name: want, path: abs, updated: prev !== undefined};
}

/** 摘除一条登记。只动 privacy.projects，不碰 project-names（那是另一份清单）。 */
export function unregisterProject(name, opts = {}) {
  const want = String(name || '').trim();
  const resolved = opts.file ? {file: path.resolve(opts.file)} : resolveConfigFile(opts);
  const file = resolved.file;
  if (!fs.existsSync(file)) return {status: 'rejected', errors: [`本机配置不存在：${file}`]};
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  const map = getPath(data, 'privacy.projects');
  if (!isPlainObject(map) || !(want in map)) return {status: 'not-found', name: want, file};
  delete map[want];
  const backup = `${file}.bak-${timestamp()}`;
  fs.copyFileSync(file, backup);
  setPath(data, 'privacy.projects', map);
  fs.writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  return {status: 'ok', file, backup, name: want, removed: true};
}
