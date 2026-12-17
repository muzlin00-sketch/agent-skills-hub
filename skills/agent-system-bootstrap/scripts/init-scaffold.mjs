#!/usr/bin/env node
/**
 * init-scaffold.mjs —— 仓库脚手架铺设器（幂等）。
 *
 * 在目标目录一键铺出一套完整可用的「唯一真源」仓库骨架：全局提示词、技能库、索引化知识库、
 * 治理工具链与 Git 门禁钩子；再把本机配置写进 <家目录>/.agents/config/local.json。
 *
 * 安全原则（每一条都是为了让「装一次」永远不会吃掉用户已有的东西）：
 *   1. 缺则装，有则不动：目标文件已存在且没加 --force，一律跳过并打印 [skip]；
 *   2. --force 也不覆盖：先把原文件改名为 <file>.bak-<时间戳>，再写新文件；
 *   3. 家目录配置按键合并：只补缺的键，已有键一个不动；
 *   4. 不执行 git commit、不推送：只 git init（如果需要）并挂上 core.hooksPath。
 *
 * 用法:
 *   node init-scaffold.mjs --repo <目标仓库路径> [--home <家目录>]
 *     [--max-agents-chars 12288] [--categories 通用规范,工程架构,...]
 *     [--dry-run] [--force]
 *
 * 退出码：0 成功（含「全部已存在」的幂等重跑）；2 参数错误；1 执行中出错。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SKILL_DIR = path.resolve(HERE, '..');
const TEMPLATES = path.join(SKILL_DIR, 'templates');
const IS_BOOTSTRAP_TREE = isFile(path.join(SKILL_DIR, 'agents', 'openai.yaml'))
  && isFile(path.join(SKILL_DIR, 'SKILL.md'))
  && fs.readFileSync(path.join(SKILL_DIR, 'SKILL.md'), 'utf8').includes('name: agent-system-bootstrap');
const WIN = process.platform === 'win32';
const DEFAULT_CATEGORIES = ['通用规范', '工程架构', '运维环境', '领域知识'];
const DEFAULT_DESCRIPTIONS = {
  通用规范: '跨项目通用的写作、协作与维护规范',
  工程架构: '架构设计、工程实践与技术选型',
  运维环境: '环境搭建、部署、排障与本机工具',
  领域知识: '业务与行业的专门知识',
};
const GUIDE_NAME = '记忆分层与编写取向.md';
/**
 * 完整版内置的扩展技能（加上基础技能 skill-authoring 共 9 个）。
 * --minimal 时整份清单不装，AGENTS.md 里对应的路由行也不渲染——否则会留下指向不存在技能的死链。
 */
const EXTRA_SKILLS = [
  {name: 'project-doc-system', md: 'skill-project-doc-system-SKILL.md.tmpl', yaml: 'skill-project-doc-system-openai.yaml.tmpl'},
  {name: 'architecture-first', md: 'skill-architecture-first-SKILL.md.tmpl', yaml: 'skill-architecture-first-openai.yaml.tmpl'},
  {name: 'registry-first', md: 'skill-registry-first-SKILL.md.tmpl', yaml: 'skill-registry-first-openai.yaml.tmpl'},
  {name: 'agent-decision-boundary', md: 'skill-agent-decision-boundary-SKILL.md.tmpl', yaml: 'skill-agent-decision-boundary-openai.yaml.tmpl'},
  {name: 'subagent-collaboration', md: 'skill-subagent-collaboration-SKILL.md.tmpl', yaml: 'skill-subagent-collaboration-openai.yaml.tmpl'},
  {name: 'feature-review', md: 'skill-feature-review-SKILL.md.tmpl', yaml: 'skill-feature-review-openai.yaml.tmpl'},
  {name: 'continuous-evolution', md: 'skill-continuous-evolution-SKILL.md.tmpl', yaml: 'skill-continuous-evolution-openai.yaml.tmpl'},
  {name: 'package-distribution', md: 'skill-package-distribution-SKILL.md.tmpl', yaml: 'skill-package-distribution-openai.yaml.tmpl'},
];
/** 完整版内置的扩展知识文档（加上基础规范共 5 篇），与 EXTRA_SKILLS 同生同灭。 */
const EXTRA_DOCS = [
  {file: '项目文档体系规范.md', tmpl: 'doc-project-doc-system.md.tmpl', category: 'arch'},
  {file: '工程设计与同类根治指南.md', tmpl: 'doc-engineering-root-cause.md.tmpl', category: 'arch'},
  {file: '多代理委托、异源盲审与并发纪律.md', tmpl: 'doc-multi-agent-review.md.tmpl', category: 'main'},
  {file: '分发包设计与安装器规范.md', tmpl: 'doc-package-distribution.md.tmpl', category: 'main'},
];
/** AGENTS.md 的架构路由块：完整版渲染成表格行，--minimal 时整块删除。 */
const ARCH_ROUTES = [
  ['建或改业务项目的项目文档（入口表、模块文档、踩坑清单）', 'skills/project-doc-system/SKILL.md'],
  ['需求模糊、新增功能、架构调整、修重复出现的缺陷', 'skills/architecture-first/SKILL.md'],
  ['同一份清单在多处维护，或「加一个功能要改三处以上」', 'skills/registry-first/SKILL.md'],
  ['设计或调优大模型驱动的功能，提示词越写越长效果却没变好', 'skills/agent-decision-boundary/SKILL.md'],
  ['任务可拆分、要并行推进，或多窗口同时改同一仓库', 'skills/subagent-collaboration/SKILL.md'],
  ['功能板块收口，需要一个独立视角审查一遍', 'skills/feature-review/SKILL.md'],
  ['改动收尾清同步债，或被指出方法、流程有问题', 'skills/continuous-evolution/SKILL.md'],
  ['交付第三方的分发包设计、安装器、校验与重新打包', 'skills/package-distribution/SKILL.md'],
];
function archRoutesBlock(minimal) {
  if (minimal) return '';
  return `${ARCH_ROUTES.map(([when, file]) => `| ${when} | \`${file}\` |`).join('\n')}\n`;
}

const HELP = `用法: node init-scaffold.mjs --repo <目标仓库路径> [选项]
  --repo <dir>              要在哪里（或哪个已有目录）铺脚手架，必填
  --home <dir>              家目录，默认 os.homedir()；本机配置写进 <home>/.agents/config/local.json
  --max-agents-chars <n>    AGENTS.md 字符预算，默认 12288；写入本仓库的 config/governance.json
  --categories <a,b,c>      知识库分类，逗号分隔；默认 通用规范,工程架构,运维环境,领域知识
  --dry-run                 只打印将要做什么，不写任何文件
  --force                   目标文件已存在时：先备份为 <file>.bak-<时间戳> 再覆盖（默认跳过）
  --minimal                 只装最小骨架：skill-authoring 技能 + 1 篇基础规范；不装其余架构与治理技能

默认装完整底座：9 个核心技能 + 5 篇基石规范。只想要一个空壳收纳柜时加 --minimal。
只依赖 Node.js 内置模块。不执行 git commit，不推送。`;

function parseArgs(list) {
  const flags = {};
  const valued = new Set(['--repo', '--home', '--max-agents-chars', '--categories']);
  for (let i = 0; i < list.length; i++) {
    const a = list[i];
    const eq = a.indexOf('=');
    const flag = eq > 0 ? a.slice(0, eq) : a;
    if (valued.has(flag)) {
      const v = eq > 0 ? a.slice(eq + 1) : list[++i];
      if (v == null || v.startsWith('--')) throw new Error(`${flag} 需要一个值`);
      flags[flag.slice(2)] = v;
    } else if (flag.startsWith('--')) {
      flags[flag.slice(2)] = true;
    } else {
      throw new Error(`多余参数：${a}`);
    }
  }
  return flags;
}

// ---------------------------------------------------------------- 基础

const log = [];
function say(line) {
  log.push(line);
  console.log(line);
}

function stamp(d = new Date()) {
  const z = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}${z(d.getMonth() + 1)}${z(d.getDate())}-${z(d.getHours())}${z(d.getMinutes())}${z(d.getSeconds())}`;
}

function today() {
  const d = new Date();
  const z = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())}`;
}

function template(name) {
  const file = path.join(TEMPLATES, name);
  if (!fs.existsSync(file)) throw new Error(`缺少模板：templates/${name}（技能目录不完整，重新拷贝整个技能文件夹）`);
  return fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
}

function fill(text, vars) {
  let out = text;
  for (const [k, v] of Object.entries(vars)) out = out.split(k).join(v);
  return out;
}

/**
 * 把索引模板里的分类表换成用户实际选的分类 —— 否则自定义分类会在 index.json 里留下过时的默认分类，
 * 生成器按过时分类建目录，守卫就会报「知识条目落在黑名单外」。只在模板仍是默认分类表时替换。
 */
function categoriesTemplate(text, categories) {
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    return text;
  }
  const defaults = Object.keys(json.categories || {});
  if (defaults.length && defaults.join(',') === DEFAULT_CATEGORIES.join(',')) {
    json.categories = Object.fromEntries(categories.map((c, i) => [c, i < DEFAULT_CATEGORIES.length ? DEFAULT_DESCRIPTIONS[DEFAULT_CATEGORIES[i]] : c]));
  }
  if (json.items) {
    for (const item of json.items) {
      if (item.category === DEFAULT_CATEGORIES[0]) item.category = categories[0];
      if (typeof item.path === 'string') item.path = item.path.split(`knowledge/${DEFAULT_CATEGORIES[0]}/`).join(`knowledge/${categories[0]}/`);
    }
  }
  return `${JSON.stringify(json, null, 2)}\n`;
}

/** 从索引文本里取「文件名 → 该文档所在分类」，保证物理目录与登记分类永不脱节。 */
function indexCategories(indexText) {
  const map = new Map();
  try {
    for (const item of JSON.parse(indexText).items || []) {
      if (!item.path || !item.category) continue;
      map.set(path.basename(item.path), item.category);
    }
  } catch {
    /* 解析失败时调用方用默认分类兜底，守卫会报索引损坏 */
  }
  return map;
}

/** --minimal：只保留第一篇文章对应的索引条目（其余扩展规范连同其条目一起不装）。 */
function dropExtraIndexItems(text) {
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    return text;
  }
  if (Array.isArray(json.items) && json.items.length > 1) json.items = json.items.slice(0, 1);
  return `${JSON.stringify(json, null, 2)}\n`;
}

/** 索引条目的分类表：与 categories.json 模板口径一致（分类名 → 一句话说明）。 */
function categoryTableOf(categories) {
  return Object.fromEntries(
    categories.map((c, i) => [c, DEFAULT_DESCRIPTIONS[c] || (i < DEFAULT_CATEGORIES.length ? DEFAULT_DESCRIPTIONS[DEFAULT_CATEGORIES[i]] : c)]),
  );
}

/**
 * 补齐时的索引合并：把缺失的内置条目按 id 追加进现有 index.json。
 * 场景是「先 --minimal，再不带 --minimal 重跑补齐全套」——此时 index.json 已存在、会被跳过，
 * 若只补文档不补条目，新文档立刻变成孤儿文档。合并规则：
 *   - 按 id 判断缺失，已有的条目（含用户自定义）一个不动；
 *   - 用户自己已登记同名文件（不同 id）时，物理文件落到那个条目的分类下，不追加重复登记；
 *   - 分类表只补缺失的分类，不覆盖用户改名或删掉的分类。
 * 返回 {text, added, placed}：placed 是「文件名 → 分类」，供后续写文档时复用。
 */
/** 全部内置文档的文件名（补齐/覆盖索引时用来区分「内置条目」与「用户自己的条目」）。 */
const BUILTIN_DOC_FILES = new Set([GUIDE_NAME, ...EXTRA_DOCS.map(d => d.file)]);

/**
 * --force 覆盖索引时的保底：模板里没有、但用户已经登记过的条目要原样带过去，已有分类也一并保留。
 * 否则「加 --force 刷新路由表」会顺手把用户的条目冲掉，留下孤儿文档。
 */
function keepUserIndexItems(templateText, existingText) {
  let fresh, old;
  try {
    fresh = JSON.parse(templateText);
    old = JSON.parse(existingText);
  } catch {
    return templateText;
  }
  const ids = new Set((fresh.items || []).map(x => x.id));
  const files = new Set((fresh.items || []).map(x => x.path && path.basename(x.path)));
  const kept = [];
  for (const it of old.items || []) {
    if (ids.has(it.id)) continue;
    if (it.path && files.has(path.basename(it.path))) continue;
    kept.push(it);
  }
  if (!kept.length) return templateText;
  const cats = fresh.categories && typeof fresh.categories === 'object' ? fresh.categories : {};
  for (const [k, v] of Object.entries(old.categories || {})) if (!(k in cats)) cats[k] = v;
  fresh.categories = cats;
  fresh.items = [...(fresh.items || []), ...kept];
  return `${JSON.stringify(fresh, null, 2)}\n`;
}

/**
 * --force 覆盖 categories.json 时保留用户自己加的分类：内置分类按新参数重排，
 * 用户不在内置清单里的分类原样保留在末尾。分类表是「唯一权威源」，覆盖时不能顺手删掉用户的数据。
 */
function keepUserCategories(templateText, existingText, builtin) {
  let fresh, old;
  try {
    fresh = JSON.parse(templateText);
    old = JSON.parse(existingText);
  } catch {
    return templateText;
  }
  const table = old.categories && typeof old.categories === 'object' ? old.categories : {};
  const target = fresh.categories && typeof fresh.categories === 'object' ? fresh.categories : (fresh.categories = {});
  const builtinSet = new Set(builtin);
  const kept = [];
  for (const [name, desc] of Object.entries(table)) {
    if (name === 'version' || name === 'note' || builtinSet.has(name) || name in target) continue;
    target[name] = desc;
    kept.push(name);
  }
  return kept.length ? `${JSON.stringify(fresh, null, 2)}\n` : templateText;
}

function mergeMissingIndexItems(text, builtinItems, categories) {
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    return {text, added: [], placed: new Map()};
  }
  const items = Array.isArray(json.items) ? json.items : [];
  const byId = new Set(items.map(x => x.id));
  const byFile = new Map();
  for (const it of items) if (it.path) byFile.set(path.basename(it.path), it.category);
  const placed = new Map();
  const added = [];
  for (const item of builtinItems) {
    const file = path.basename(item.path);
    if (byId.has(item.id)) {
      placed.set(file, byFile.get(file) || item.category);
    } else if (byFile.has(file)) {
      placed.set(file, byFile.get(file));
    } else {
      items.push(item);
      added.push(item.id);
      placed.set(file, item.category);
    }
  }
  if (!added.length) return {text, added, placed};
  json.items = items;
  const cats = json.categories && typeof json.categories === 'object' ? json.categories : null;
  if (cats) for (const [name, desc] of Object.entries(categoryTableOf(categories))) if (!(name in cats)) cats[name] = desc;
  return {text: `${JSON.stringify(json, null, 2)}\n`, added, placed};
}

function exists(p) {
  try {
    fs.lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

function lstatOrNull(p) {
  try {
    return fs.lstatSync(p);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- 写文件：缺则装、有则不动

let DRY = false;
let FORCE = false;
const stats = {created: [], skipped: [], backedUp: [], failed: []};

/**
 * 安全写入。返回 'created' | 'skip' | 'backup'。
 * - 目标不存在 → 写；
 * - 存在且 --force → 改名备份后再写；
 * - 存在且没 --force → 跳过，用户原文件一个字节都不动。
 */
function put(abs, content, {executable = false, label = null} = {}) {
  const shown = label || abs;
  const st = lstatOrNull(abs);
  if (st && st.isDirectory()) {
    stats.failed.push(`${shown}: 该路径是目录，无法写文件`);
    say(`  [fail] ${shown}（是目录）`);
    return 'failed';
  }
  if (st && !FORCE) {
    stats.skipped.push(shown);
    say(`  [skip] ${shown}（已存在，保持原样）`);
    return 'skip';
  }
  if (DRY) {
    stats.created.push(shown);
    say(`  [plan] ${st ? '备份后覆盖' : '新建'} ${shown}`);
    return 'created';
  }
  try {
    fs.mkdirSync(path.dirname(abs), {recursive: true});
    if (st) {
      const bak = `${abs}.bak-${stamp()}`;
      fs.renameSync(abs, bak);
      stats.backedUp.push(bak);
      say(`  [backup] ${bak}`);
    }
    fs.writeFileSync(abs, content, 'utf8');
    if (executable && !WIN) {
      try {
        fs.chmodSync(abs, 0o755);
      } catch {
        /* 权限位设不上不致命：钩子用 sh 判断可执行，git 也会给 .githooks 里的文件设可执行位 */
      }
    }
    stats.created.push(shown);
    say(`  [create] ${shown}`);
    return 'created';
  } catch (e) {
    stats.failed.push(`${shown}: ${e.code || e.message}`);
    say(`  [fail] ${shown}: ${e.code || e.message}`);
    return 'failed';
  }
}

/** 只补不覆盖地合并 JSON 对象：deep merge，已有键一个不动，只补缺的。 */
function mergeJson(existing, incoming) {
  if (!existing || typeof existing !== 'object' || Array.isArray(existing)) return JSON.parse(JSON.stringify(incoming));
  const out = {...existing};
  for (const [k, v] of Object.entries(incoming)) {
    if (!(k in out)) out[k] = JSON.parse(JSON.stringify(v));
    else if (out[k] && typeof out[k] === 'object' && !Array.isArray(out[k]) && v && typeof v === 'object' && !Array.isArray(v)) out[k] = mergeJson(out[k], v);
  }
  return out;
}

/** 保存自举壳的原始指纹；治理仓库里的客制正文不能随二次分发带走。 */
function saveFrameworkSnapshot(repo) {
  if (!IS_BOOTSTRAP_TREE) return;
  const shell = path.join(repo, 'tools', 'bootstrap-assets');
  const files = {};
  const templateFiles = {};
  const bootstrap = {};
  const hash = p => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
  for (const rel of ['tools/skill-ctl.mjs', 'tools/check-all.mjs', 'tools/gen-readme.mjs', 'tools/pack-framework.mjs',
    'config/categories.json', 'config/governance.json', 'config/governance.example.json', '.githooks/pre-push',
    ...EXTRA_SKILLS.flatMap(sk => [`skills/${sk.name}/SKILL.md`, `skills/${sk.name}/agents/openai.yaml`]),
    'skills/skill-authoring/SKILL.md', 'skills/skill-authoring/agents/openai.yaml']) {
    const target = path.join(repo, ...rel.split('/'));
    if (isFile(target)) files[rel] = hash(target);
  }
  const packSelf = path.join(repo, 'tools', 'bootstrap-assets', 'tools', 'pack-framework.mjs');
  if (isFile(path.join(repo, 'tools', 'pack-framework.mjs'))) {
    const source = path.join(repo, 'tools', 'pack-framework.mjs');
    fs.mkdirSync(path.dirname(packSelf), {recursive: true});
    fs.copyFileSync(source, packSelf);
    bootstrap['tools/pack-framework.mjs'] = hash(source);
  }
  for (const item of EXTRA_DOCS.map(d => d.file).concat(GUIDE_NAME)) {
    const dirs = fs.readdirSync(path.join(repo, 'knowledge'), {withFileTypes: true}).filter(e => e.isDirectory() && !e.name.startsWith('.'));
    const dir = dirs.find(e => isFile(path.join(repo, 'knowledge', e.name, item)));
    if (dir) files[`knowledge/${dir.name}/${item}`] = hash(path.join(repo, 'knowledge', dir.name, item));
  }
  for (const d of ['agents', 'references', 'scripts', 'templates', '.claude-plugin', '.codex-plugin', '.cursor-plugin']) {
    const src = path.join(SKILL_DIR, d);
    if (!fs.existsSync(src)) continue;
    for (const f of walk(SKILL_DIR, d)) {
      const target = path.join(shell, ...f.split('/'));
      fs.mkdirSync(path.dirname(target), {recursive: true});
      fs.copyFileSync(path.join(SKILL_DIR, ...f.split('/')), target);
      if (f.startsWith('templates/')) templateFiles[f.slice('templates/'.length)] = hash(target);
    }
  }
  for (const rel of ['scripts/scan-existing.mjs', 'scripts/init-scaffold.mjs', 'scripts/package-release.mjs', 'SKILL.md', 'agents/openai.yaml', 'LICENSE']) {
    if (!isFile(path.join(SKILL_DIR, rel))) continue;
    const target = path.join(shell, rel);
    fs.mkdirSync(path.dirname(target), {recursive: true});
    fs.copyFileSync(path.join(SKILL_DIR, rel), target);
    bootstrap[rel] = hash(path.join(SKILL_DIR, rel));
  }
  const packTarget = path.join(shell, 'tools', 'pack-framework.mjs');
  if (isFile(packTarget)) bootstrap['tools/pack-framework.mjs'] = hash(packTarget);
  fs.writeFileSync(path.join(shell, 'framework.json'), `${JSON.stringify({files, templateFiles, bootstrap}, null, 2)}\n`, 'utf8');
}
function isFile(p) {
  try { return fs.statSync(p).isFile(); } catch { return false; }
}
function walk(root, rel) {
  const out = [];
  for (const e of fs.readdirSync(path.join(root, rel), {withFileTypes: true}).sort((a, b) => a.name.localeCompare(b.name))) {
    if (['.DS_Store', 'Thumbs.db', '.git'].includes(e.name)) continue;
    const f = `${rel}/${e.name}`;
    if (e.isDirectory()) out.push(...walk(root, f)); else if (e.isFile()) out.push(f);
  }
  return out;
}

// ---------------------------------------------------------------- 主流程

function main() {
  let flags;
  try {
    flags = parseArgs(process.argv.slice(2));
  } catch (e) {
    console.error(`${e.message}\n\n${HELP}`);
    return 2;
  }
  if (flags.help || flags.h) {
    console.log(HELP);
    return 0;
  }
  if (!flags.repo) {
    console.error(`必须给 --repo <目标仓库路径>\n\n${HELP}`);
    return 2;
  }
  DRY = Boolean(flags['dry-run']);
  FORCE = Boolean(flags.force);
  const MINIMAL = Boolean(flags.minimal);
  const repo = path.resolve(flags.repo);
  const home = path.resolve(flags.home || os.homedir());
  const maxChars = Number(flags['max-agents-chars'] || 12288);
  if (!Number.isFinite(maxChars) || maxChars < 200) {
    console.error(`--max-agents-chars 需要一个 ≥200 的数字（收到：${flags['max-agents-chars']}）`);
    return 2;
  }
  const categories = (flags.categories ? String(flags.categories).split(',').map(s => s.trim()).filter(Boolean) : DEFAULT_CATEGORIES);
  if (!categories.length) {
    console.error('--categories 至少给一个分类');
    return 2;
  }
  if (categories.some(c => /[\\/:*?"<>|]/.test(c))) {
    console.error(`分类名不能含文件系统非法字符：${categories.join(',')}`);
    return 2;
  }
  if (new Set(categories).size !== categories.length) {
    console.error('分类名有重复');
    return 2;
  }
  const mainCategory = categories[0];
  // 工程类规范落到第二个分类；用户只给了一个分类时回退主分类，保证路径与 index.json 永远自洽。
  const archCategory = categories[1] || categories[0];
  const vars = {
    '@@DATE@@': today(),
    '@@MAIN_CATEGORY@@': mainCategory,
    '@@ARCH_CATEGORY@@': archCategory,
    '@@MAX_AGENTS_CHARS@@': String(maxChars),
    '@@ARCH_ROUTES@@': archRoutesBlock(MINIMAL).trimEnd(),
  };

  say(`脚手架目标：${repo}`);
  // 真源直驻：仓库根就是某个工具目录（如 ~/.agents）。兼容，但入口与仓库不再分离，
  // 备份、迁移、换机器时都要整目录搬；能在独立目录建就别混在工具目录里。
  const inToolDir = /[/\\]\.(agents|codex|claude|dsh|zcode|gemini|windsurf|cursor)$/.test(repo.split(path.sep).join('/'));
  if (inToolDir) {
    say(`提示：目标目录本身就是一个 AI 工具配置目录（${path.basename(repo)}）。这种「真源直驻」模式可以正常工作——`);
    say('      该工具目录下的入口会被识别为「位于真源仓库内」而不重复建链；但独立目录（如 ~/agent-assets）');
    say('      更便于整体备份、迁移和清点，路径也再分一层，推荐新环境优先选独立目录。');
  }
  say(`家目录配置：${path.join(home, '.agents', 'config', 'local.json')}`);
  say(`分类：${categories.join(' / ')}（主分类：${mainCategory}；工程规范：${archCategory}）`);
  say(MINIMAL ? '模式：--minimal（只装 skill-authoring + 1 篇基础规范）' : `模式：完整底座（${EXTRA_SKILLS.length + 1} 个技能 + ${EXTRA_DOCS.length + 1} 篇规范）`);
  if (DRY) say('（dry-run：只打印计划，不写任何文件）');
  say('');

  // 0) 目录
  if (!DRY) {
    try {
      for (const d of ['tools', 'knowledge', 'skills/skill-authoring/agents', path.join('knowledge', mainCategory), path.join('knowledge', archCategory), '.githooks', 'config']) {
        fs.mkdirSync(path.join(repo, d), {recursive: true});
      }
    } catch (e) {
      console.error(`无法创建仓库目录：${e.message}`);
      return 1;
    }
  }

  say('一、全局提示词与版本库忽略');
  const agentsFile = path.join(repo, 'AGENTS.md');
  put(path.join(repo, 'AGENTS.md'), fill(template('AGENTS.md.tmpl'), vars));
  if (!MINIMAL && exists(agentsFile)) {
    // 从 --minimal 升级上来时，AGENTS.md 已存在会被跳过，里面就没有扩展技能的路由行。
    const agentsText = DRY ? '' : fs.readFileSync(agentsFile, 'utf8');
    const missingRoutes = ARCH_ROUTES.filter(([, file]) => !agentsText.includes(file));
    if (!DRY && missingRoutes.length) {
      stats.agentsStale = true;
      say(`  [提醒] ${agentsFile} 里缺 ${missingRoutes.length} 条技能路由，技能装好了但全局路由表还没接上；`);
      say('         加 --force 重跑可刷新路由表（会把原文件备份为 .bak-<时间戳>），或手动把路由行补进「按任务找技能」表。');
    }
  }
  put(path.join(repo, '.gitignore'), fill(template('gitignore.tmpl'), vars));

  say('二、Git 推送门禁');
  put(path.join(repo, '.githooks', 'pre-push'), template('githooks-pre-push.tmpl'), {executable: true});

  say('三、配置');
  {
    const catFile = path.join(repo, 'config', 'categories.json');
    let catText = fill(categoriesTemplate(template('categories.json.tmpl'), categories), vars);
    if (FORCE && exists(catFile)) {
      const merged = keepUserCategories(catText, fs.readFileSync(catFile, 'utf8'), categories);
      if (merged !== catText) catText = merged;
    }
    put(catFile, catText);
  }
  put(path.join(repo, 'config', 'governance.json'), fill(template('governance.json.tmpl'), vars));
  put(path.join(repo, 'config', 'governance.example.json'), fill(template('governance.example.json.tmpl'), vars));

  say('四、治理工具链');
  for (const [file, tmpl] of [
    ['tools/skill-ctl.mjs', 'tool-skill-ctl.mjs.tmpl'],
    ['tools/check-all.mjs', 'tool-check-all.mjs.tmpl'],
    ['tools/gen-readme.mjs', 'tool-gen-readme.mjs.tmpl'],
  ]) put(path.join(repo, file), fill(template(tmpl), vars));
  put(path.join(repo, 'tools', 'pack-framework.mjs'), fill(template('tool-pack-framework.mjs.tmpl'), vars));

  say('五、知识库（索引 + 内置规范 + 分类目录）');
  const indexFile = path.join(repo, 'knowledge', 'index.json');
  const fullIndexText = fill(categoriesTemplate(template('index.json.tmpl'), categories), vars);
  const builtinItems = JSON.parse(fullIndexText).items || [];
  const wantedItems = MINIMAL ? builtinItems.slice(0, 1) : builtinItems;
  let placed;

  if (!exists(indexFile) || FORCE || DRY) {
    let indexText = MINIMAL ? dropExtraIndexItems(fullIndexText) : fullIndexText;
    // --force 覆盖前，把用户自己加的条目与分类带过去（内置条目不重复、孤儿条目不留）。
    if (FORCE && exists(indexFile)) indexText = keepUserIndexItems(indexText, fs.readFileSync(indexFile, 'utf8'));
    put(indexFile, indexText);
    placed = indexCategories(indexText);
  } else {
    const before = fs.readFileSync(indexFile, 'utf8');
    if (MINIMAL) {
      stats.skipped.push(indexFile);
      say(`  [skip] ${indexFile}（已存在，保持原样）`);
      placed = indexCategories(before);
    } else {
      const merged = mergeMissingIndexItems(before, wantedItems, categories);
      placed = merged.placed;
      if (merged.added.length) {
        if (DRY) {
          say(`  [plan] ${indexFile}（补登 ${merged.added.length} 条内置条目：${merged.added.join('、')}）`);
          stats.created.push(indexFile);
        } else {
          fs.writeFileSync(indexFile, merged.text, 'utf8');
          stats.created.push(indexFile);
          say(`  [merge] ${indexFile}（补登 ${merged.added.length} 条内置条目：${merged.added.join('、')}；用户已有条目全部保留）`);
          stats.indexMerged = true;
        }
      } else {
        stats.skipped.push(indexFile);
        say(`  [skip] ${indexFile}（内置条目已齐全，保持原样）`);
      }
    }
  }

  put(path.join(repo, 'knowledge', mainCategory, GUIDE_NAME), fill(template('doc-architecture-guide.md.tmpl'), vars));
  if (!MINIMAL) {
    // 物理目录必须与索引条目里的 category 一致：分类取自（合并后的）索引，而不是另定一份。
    for (const doc of EXTRA_DOCS) {
      const cat = placed.get(doc.file) || (doc.category === 'arch' ? archCategory : mainCategory);
      put(path.join(repo, 'knowledge', cat, doc.file), fill(template(doc.tmpl), vars));
    }
  }

  say('六、常驻技能');
  put(path.join(repo, 'skills', 'skill-authoring', 'SKILL.md'), fill(template('skill-authoring-SKILL.md.tmpl'), vars));
  put(path.join(repo, 'skills', 'skill-authoring', 'agents', 'openai.yaml'), fill(template('skill-authoring-openai.yaml.tmpl'), vars));
  if (!MINIMAL) {
    for (const sk of EXTRA_SKILLS) {
      put(path.join(repo, 'skills', sk.name, 'SKILL.md'), fill(template(sk.md), vars));
      put(path.join(repo, 'skills', sk.name, 'agents', 'openai.yaml'), fill(template(sk.yaml), vars));
    }
  } else {
    say('  [minimal] 跳过其余 8 个架构与治理技能');
  }
  if (!DRY && !MINIMAL && IS_BOOTSTRAP_TREE && !stats.failed.length) saveFrameworkSnapshot(repo);

  // 七、本机配置：按键合并，已有键不动
  say('七、本机配置（~/.agents/config/local.json，按键合并）');
  const configFile = path.join(home, '.agents', 'config', 'local.json');
  // 阈值权威源在仓库内 config/governance.json；本机配置只登记仓库路径与名单，不写阈值，
  // 避免「本机覆盖了、仓库再改就不生效」这种两处口径打架。
  const incoming = {
    paths: {assetRepo: repo},
    privacy: {privateProjects: [], privateDomains: [], privateHosts: [], privateSkills: []},
    work: {workProjects: []},
  };
  const prevRaw = fs.existsSync(configFile) ? fs.readFileSync(configFile, 'utf8') : null;
  let prev = null;
  if (prevRaw != null) {
    try {
      prev = JSON.parse(prevRaw.replace(/^\uFEFF/, ''));
    } catch (e) {
      stats.failed.push(`${configFile}: 已有内容不是合法 JSON（${e.message}），未改动`);
      say(`  [fail] ${configFile} 不是合法 JSON，保持原样；请手工修好后重跑`);
    }
  }
  if (prevRaw == null || prev !== null) {
    const merged = mergeJson(prev, incoming);
    const after = `${JSON.stringify(merged, null, 2)}\n`;
    const before = prevRaw == null ? '' : `${JSON.stringify(prev, null, 2)}\n`;
    if (DRY) {
      say(`  [plan] 写入 ${configFile}${prevRaw == null ? '（新建）' : '（只补缺键）'}`);
      stats.created.push(configFile);
    } else if (before === after) {
      stats.skipped.push(configFile);
      say(`  [skip] ${configFile}（已包含所需配置）`);
    } else {
      try {
        fs.mkdirSync(path.dirname(configFile), {recursive: true});
        if (prevRaw != null) fs.writeFileSync(`${configFile}.bak-${stamp()}`, prevRaw, 'utf8');
        fs.writeFileSync(configFile, after, 'utf8');
        stats.created.push(configFile);
        say(`  [merge] ${configFile}${prevRaw == null ? '' : '（原有键全部保留）'}`);
      } catch (e) {
        stats.failed.push(`${configFile}: ${e.code || e.message}`);
        say(`  [fail] ${configFile}: ${e.code || e.message}`);
      }
    }
  }

  // 八、Git：init（需要时）+ hooksPath
  say('八、Git');
  const isGitRepo = fs.existsSync(path.join(repo, '.git'));
  if (DRY) {
    say(`  [plan] ${isGitRepo ? '已是 Git 仓库：设置 core.hooksPath=.githooks' : 'git init 并设置 core.hooksPath=.githooks'}`);
  } else {
    const git = args => spawnSync('git', ['-C', repo, ...args], {encoding: 'utf8', windowsHide: true});
    const probe = git(['rev-parse', '--is-inside-work-tree']);
    if (probe.status !== 0) {
      const init = git(['init']);
      if (init.status !== 0) {
        stats.failed.push('git init 失败');
        say(`  [warn] git init 失败：${(init.stderr || '').trim()}（脚手架其余部分已就绪，可稍后手动 git init）`);
      } else say('  [git] 已 git init（未做任何提交）');
    } else say(`  [git] 已是 Git 仓库${fs.existsSync(path.join(repo, '.git')) ? '' : '（位于上层仓库内）'}`);
    const hooks = git(['config', 'core.hooksPath', '.githooks']);
    if (hooks.status === 0) say('  [git] 已设置 core.hooksPath = .githooks（推送前自动跑 verify）');
    else {
      stats.failed.push('设置 core.hooksPath 失败');
      say(`  [warn] 设置 core.hooksPath 失败：${(hooks.stderr || '').trim()}；请手动执行 git config core.hooksPath .githooks`);
    }
  }

  // 九、生成初始目录
  say('九、生成 README 目录');
  if (DRY) say('  [plan] node tools/gen-readme.mjs');
  else {
    const r = spawnSync(process.execPath, [path.join(repo, 'tools', 'gen-readme.mjs')], {cwd: repo, encoding: 'utf8'});
    if (r.status === 0) {
      for (const line of (r.stdout || '').trim().split('\n').filter(Boolean)) say(`  ${line}`);
    } else {
      stats.failed.push('gen-readme 生成失败');
      say(`  [fail] gen-readme：${(r.stderr || r.stdout || '').trim()}`);
    }
  }

  // 汇总
  say('');
  say(`完成：新建 ${stats.created.length} 项 / 跳过 ${stats.skipped.length} 项${stats.backedUp.length ? ` / 备份 ${stats.backedUp.length} 项` : ''}${stats.failed.length ? ` / 失败 ${stats.failed.length} 项` : ''}`);
  if (stats.backedUp.length) {
    say('被覆盖的原文件已备份（改名为 .bak-<时间戳>，内容完整）：');
    for (const b of stats.backedUp) say(`  ${b}`);
  }
  if (stats.failed.length) {
    say('失败项：');
    for (const f of stats.failed) say(`  ${f}`);
  }
  if (!DRY && !stats.failed.length) {
    if (stats.agentsStale) say('\n提醒：AGENTS.md 的路由表还是旧版本（见上），不影响守卫，但新装的技能在全局层找不到入口。');
    say('');
    say('下一步：');
    say(`  1. cd "${repo}"`);
    say('  2. node tools/skill-ctl.mjs link            # 预览各 AI 工具入口会怎么建链');
    say('  3. node tools/skill-ctl.mjs link --apply    # 原文件自动备份为 .bak-<时间戳> 后建链');
    say('  4. node tools/skill-ctl.mjs verify          # 全绿即交付');
  }
  return stats.failed.length ? 1 : 0;
}

process.exitCode = main();
