#!/usr/bin/env node
/**
 * scan-existing.mjs —— 存量 AI 配置只读扫描器（零副作用）。
 *
 * 目的：改造一套「多 AI 工具各存一份提示词、技能散落各处」的旧环境之前，先看清真实分布，
 * 不靠记忆和猜测。本脚本只读：不建目录、不写文件、不建链接、不删任何东西。
 *
 * 扫描内容：
 *   1. 全局提示词入口：各工具的 AGENTS.md / CLAUDE.md / GEMINI.md / Cursor rules 等；
 *   2. 技能与命令目录：各工具的 skills/ 与 commands/（只看技能名层级，不递归进去数文件）；
 *   3. 每个发现项的判定：实体还是符号链接（symlink 解析目标、是否悬空）、字符数、内容指纹；
 *   4. 提示词内容分叉：同为实体且内容不同的候选互相标记；完全相同的标出「纯复制副本」；
 *   5. 同名技能跨工具冲突：同名实体目录且内容指纹不同；
 *   6. 疑似硬编码凭据：只报文件、行号与类型，绝不输出凭据明文。
 *
 * 用法:
 *   node scan-existing.mjs [--home <目录>] [--json] [--quiet]
 *     --home <目录>   扫描哪台机器的家目录，默认 os.homedir()；沙盒演练与排查指定目录时用
 *     --json          机器可读输出（不含任何凭据明文，可安全贴进对话）
 *     --quiet         只输出汇总数字与结论（人读格式下有效）
 *
 * 退出码：0 扫描完成；1 参数错误。扫描到「有问题」不是错误——问题是给人看的产出。
 *
 * 隐私约定：报告里出现的路径都是扫描目标本机的路径；凭据只出现类型与行号。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const HELP = `用法: node scan-existing.mjs [--home <目录>] [--json] [--quiet]
  --home <目录>   要扫描的家目录（默认 os.homedir()）
  --json          输出 JSON（不含凭据明文）
  --quiet         人读格式下只输出汇总
只读：不写文件、不建链接、不删除任何东西。`;

const argv = process.argv.slice(2);
if (argv.includes('--help') || argv.includes('-h')) {
  console.log(HELP);
  process.exit(0);
}

function parseArgs(list) {
  const out = {home: null, json: false, quiet: false};
  const known = new Set(['--home', '--json', '--quiet']);
  for (let i = 0; i < list.length; i++) {
    const a = list[i];
    const [flag, inline] = a.startsWith('--') && a.includes('=') ? [a.slice(0, a.indexOf('=')), a.slice(a.indexOf('=') + 1)] : [a, null];
    if (!known.has(flag)) throw new Error(`未知参数：${a}（用 --help 查看用法）`);
    if (flag === '--home') {
      const v = inline ?? list[++i];
      if (!v) throw new Error('--home 需要一个目录');
      out.home = v;
    } else {
      out[flag.slice(2)] = true;
    }
  }
  return out;
}

let opts;
try {
  opts = parseArgs(argv);
} catch (e) {
  console.error(`${e.message}\n\n${HELP}`);
  process.exit(1);
}

const HOME = path.resolve(opts.home || os.homedir());
if (!fs.existsSync(HOME) || !fs.statSync(HOME).isDirectory()) {
  console.error(`家目录不存在或不是目录：${HOME}`);
  process.exit(1);
}

/** 工具内置、不属于用户的条目：既不建链也不计算，扫描时直接跳过。 */
const BUILTIN = new Set(['.system', '.DS_Store', 'Thumbs.db', 'desktop.ini']);
/** 不参与内容统计的文件（系统残留）。 */
const JUNK = /(?:^|[/\\])(?:\.DS_Store|Thumbs\.db|desktop\.ini)$/i;

/**
 * 候选清单：只登记「有这个工具才出现」的位置。不存在的路径不报，避免噪音。
 * 新增一个工具只需在这里加一行。
 */
const PROMPT_CANDIDATES = [
  {tool: 'agents', path: '.agents/AGENTS.md'},
  {tool: 'codex', path: '.codex/AGENTS.md'},
  {tool: 'codex', path: 'AGENTS.md'},
  {tool: 'claude', path: '.claude/CLAUDE.md'},
  {tool: 'dsh', path: '.dsh/AGENTS.md'},
  {tool: 'zcode', path: '.zcode/AGENTS.md'},
  {tool: 'gemini', path: '.gemini/GEMINI.md'},
  {tool: 'opencode', path: '.config/opencode/AGENTS.md'},
];
const RULE_DIR_CANDIDATES = [
  {tool: 'cursor', path: '.cursor/rules'},
  {tool: 'windsurf', path: '.windsurf/rules'},
  {tool: 'cursor', path: '.cursor/memories'},
];
const SKILL_DIR_CANDIDATES = [
  {tool: 'agents', path: '.agents/skills'},
  {tool: 'codex', path: '.codex/skills'},
  {tool: 'claude', path: '.claude/skills'},
  {tool: 'dsh', path: '.dsh/skills'},
  {tool: 'zcode', path: '.zcode/skills'},
  {tool: 'cursor', path: '.cursor/skills'},
  {tool: 'opencode', path: '.config/opencode/skills'},
  {tool: 'windsurf', path: '.windsurf/skills'},
  {tool: 'gemini', path: '.gemini/skills'},
  {tool: 'claude', path: '.claude/commands', command: true},
];

// ---------------------------------------------------------------- 文件系统判定

function lstatAbs(p) {
  try {
    return fs.lstatSync(p);
  } catch {
    return null;
  }
}

function realpathOrNull(p) {
  try {
    return fs.realpathSync.native ? fs.realpathSync.native(p) : fs.realpathSync(p);
  } catch {
    return null;
  }
}

function readlinkOrNull(p) {
  try {
    return fs.readlinkSync(p);
  } catch {
    return null;
  }
}

/** 路径是不是目录（跟随链接）；读不到按「不是」处理。 */
function isDir(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function isFile(p) {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function relToHome(p) {
  const r = path.relative(HOME, p);
  return r.split(path.sep).join('/');
}

/** 展示用：把家目录缩成 ~，其余原样（含 Windows 盘符）。 */
function pretty(p) {
  const r = path.relative(HOME, p);
  if (!r.startsWith('..') && !path.isAbsolute(r)) return r === '' ? '~' : `~/${r.split(path.sep).join('/')}`;
  return p;
}

// ---------------------------------------------------------------- 内容统计

/** 只读取有大小上限的文本，避免把一个几 MB 的日志读进内存。 */
const MAX_TEXT_BYTES = 512 * 1024;

function readText(p) {
  try {
    const buf = fs.readFileSync(p);
    return buf.subarray(0, MAX_TEXT_BYTES).toString('utf8');
  } catch {
    return null;
  }
}

/** 内容指纹：优先 sha256；符号链接退化为「目标 + 类型」的指纹，便于统计重复链接。 */
function fingerprint(kind, payload) {
  return crypto.createHash('sha256').update(payload).digest('hex').slice(0, 12);
}

function sha256(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

/** 字符数按码点计（与 AGENTS.md 预算同一口径），不是 UTF-16 码元、也不是字节。 */
function charCount(text) {
  return [...text].length;
}

/**
 * 目录内容指纹：相对路径 + 每个文件的 sha256 汇总。
 * 只用于「同名技能是否分叉」的判断，不进输出统计；深度与文件数有上限，防止误扫大目录。
 */
function dirFingerprint(dir) {
  const entries = [];
  let files = 0;
  const walk = (d, depth) => {
    if (depth > 6 || files > 2000) return;
    let list;
    try {
      list = fs.readdirSync(d, {withFileTypes: true});
    } catch {
      return;
    }
    for (const e of list.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (JUNK.test(e.name)) continue;
      const p = path.join(d, e.name);
      const rel = path.relative(dir, p).split(path.sep).join('/');
      if (e.isDirectory()) walk(p, depth + 1);
      else if (e.isFile()) {
        files++;
        const text = readText(p);
        entries.push(`${rel}:${text == null ? 'unreadable' : sha256(text).slice(0, 16)}`);
      } else if (e.isSymbolicLink()) {
        const st = realpathOrNull(p);
        entries.push(`${rel}:link->${st ? 'ok' : 'dangling'}`);
      }
    }
  };
  walk(dir, 0);
  return {fingerprint: fingerprint('dir', entries.join('\n')), files};
}

// ---------------------------------------------------------------- 凭据嗅探

/**
 * 只看「像不像有人在文件里写死了凭据」。规则宁窄勿宽：误报会让真泄漏淹没在噪音里。
 * 每条规则带自己的排除条件（模板占位符、注释掉的行、明显是示例的占位串）。
 */
const SECRET_RULES = [
  {type: 'openai-style-key', re: /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}/g, exclude: /sk-(?:ant-|proj-)?(?:x{6,}|placeholder|your[-_]?key|\.\.\.)/i},
  {type: 'github-token', re: /\bgh[pousr]_[A-Za-z0-9]{30,}/g},
  {type: 'github-pat-v2', re: /\bgithub_pat_[A-Za-z0-9_]{40,}/g},
  {type: 'aws-access-key-id', re: /\bAKIA[0-9A-Z]{16}\b/g},
  {type: 'private-key-block', re: /-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----/g},
  {type: 'slack-token', re: /\bxox[abprs]-[A-Za-z0-9-]{10,}/g},
  {type: 'gitlab-token', re: /\bglpat-[A-Za-z0-9_-]{20,}/g},
  {type: 'generic-password', re: /\bpassword\s*[:=]\s*["']?([^\s"',;]{6,})/gi, exclude: /["']?(?:[<${*]|\$|请填|TODO|x{6,}|\*{3,}|your|example|changeme|placeholder)/i},
  {type: 'generic-api-key', re: /\bapi[_-]?key\s*[:=]\s*["']?([^\s"',;]{12,})/gi, exclude: /["']?(?:[<${*]|\$|请填|TODO|x{6,}|\*{3,}|your|example|placeholder)/i},
];
/** 注释掉的行不算「硬编码」——它在生效范围外，但也提示出来，便于人力复核。 */
const COMMENT_LINE = /^\s*(?:#|\/\/|<!--|;)/;

function sniffSecrets(file) {
  const text = readText(file);
  if (text == null) return [];
  const hits = [];
  const lines = text.split(/\r?\n/);
  for (const [i, line] of lines.entries()) {
    for (const rule of SECRET_RULES) {
      rule.re.lastIndex = 0;
      const m = rule.re.exec(line);
      if (!m) continue;
      if (rule.exclude && rule.exclude.test(m[0])) continue;
      hits.push({line: i + 1, type: rule.type, commented: COMMENT_LINE.test(line)});
      break; // 一行只报一次，行号才是给人核对的位置
    }
  }
  return hits;
}

function countFilesDeep(dir) {
  let n = 0;
  const walk = (d, depth) => {
    if (depth > 4) return;
    let list;
    try {
      list = fs.readdirSync(d, {withFileTypes: true});
    } catch {
      return;
    }
    for (const e of list) {
      if (JUNK.test(e.name)) continue;
      if (e.isDirectory()) walk(path.join(d, e.name), depth + 1);
      else if (e.isFile()) n++;
    }
  };
  walk(dir, 0);
  return n;
}

// ---------------------------------------------------------------- 发现项描摹

/**
 * 描摹一个路径：实体 / 链接（活 / 悬空）/ 缺失。
 * kind 只有四种，其他字段按 kind 填充，调用方不必再 lstat 一遍。
 */
function describe(p, {contentLike = 'file'} = {}) {
  const abs = path.resolve(HOME, p);
  const st = lstatAbs(abs);
  if (!st) return {exists: false, path: relToHome(abs)};
  const base = {exists: true, path: relToHome(abs), display: pretty(abs)};
  if (st.isSymbolicLink()) {
    const raw = readlinkOrNull(abs);
    const target = raw == null ? null : path.resolve(path.dirname(abs), raw.replace(/^\\\\\?\\/, ''));
    const real = realpathOrNull(abs);
    return {
      ...base,
      kind: 'symlink',
      linkTarget: target ? pretty(target) : raw,
      resolved: real ? pretty(real) : null,
      dangling: real == null,
    };
  }
  if (st.isDirectory()) {
    const fp = dirFingerprint(abs);
    return {
      ...base,
      kind: 'dir',
      files: fp.files,
      fingerprint: fp.fingerprint,
      bytes: countFilesDeep(abs) === 0 ? 0 : null,
    };
  }
  if (st.isFile()) {
    if (contentLike !== 'file') return {...base, kind: 'file'};
    const text = readText(abs);
    if (text == null) return {...base, kind: 'file', unreadable: true};
    return {
      ...base,
      kind: 'file',
      chars: charCount(text),
      sha256: sha256(text).slice(0, 12),
      secrets: sniffSecrets(abs),
    };
  }
  return {...base, kind: 'special'};
}

// ---------------------------------------------------------------- 扫描主体

const findings = {
  home: HOME,
  scannedAt: new Date().toISOString(),
  prompts: [],
  ruleDirs: [],
  skills: [],
  skillContainers: [],
  secrets: [],
};

/** 1) 全局提示词入口 */
for (const c of PROMPT_CANDIDATES) {
  const d = describe(c.path);
  if (!d.exists) continue;
  if (d.kind !== 'file' && d.kind !== 'symlink') continue;
  findings.prompts.push({tool: c.tool, ...d});
  if (d.secrets?.length) findings.secrets.push(...d.secrets.map(s => ({file: d.path, ...s})));
}

/** 2) Cursor / Windsurf 规则目录：每个 .md / .mdc 就是一个提示词候选 */
for (const c of RULE_DIR_CANDIDATES) {
  const abs = path.join(HOME, c.path);
  const st = lstatAbs(abs);
  if (!st) continue;
  if (!isDir(abs)) {
    findings.ruleDirs.push({tool: c.tool, path: c.path, kind: st.isSymbolicLink() ? 'symlink' : 'not-a-dir', skipped: true});
    continue;
  }
  const rules = [];
  for (const name of fs.readdirSync(abs).sort()) {
    if (BUILTIN.has(name) || JUNK.test(name)) continue;
    if (!/\.(?:md|mdc)$/i.test(name)) continue;
    const d = describe(path.join(c.path, name));
    if (!d.exists) continue;
    rules.push({...d});
    if (d.secrets?.length) findings.secrets.push(...d.secrets.map(s => ({file: d.path, ...s})));
  }
  findings.ruleDirs.push({tool: c.tool, path: c.path, rules});
}

/** 3) 技能容器与逐项技能 */
const skillSeen = new Map(); // 容器相对路径 -> 容器记录，供冲突与链接去重使用

for (const c of SKILL_DIR_CANDIDATES) {
  const abs = path.join(HOME, c.path);
  if (!lstatAbs(abs)) continue;
  const container = {
    tool: c.tool,
    path: c.path,
    command: Boolean(c.command),
    exists: true,
    kind: 'dir',
    linkTarget: null,
    resolved: null,
    dangling: false,
    entries: 0,
    skipped: [],
    skills: [],
  };
  const st = lstatAbs(abs);
  if (st.isSymbolicLink()) {
    const d = describe(c.path);
    container.kind = 'symlink';
    container.linkTarget = d.linkTarget;
    container.resolved = d.resolved;
    container.dangling = Boolean(d.dangling);
  }
  if (!isDir(abs)) {
    container.kind = container.dangling ? 'symlink-dangling' : container.kind === 'symlink' ? 'symlink' : 'not-a-dir';
    findings.skillContainers.push(container);
    if (container.dangling) container.warning = '技能目录是悬空链接：里面的技能在当前机器上已不可达';
    continue;
  }
  let names = [];
  try {
    names = fs.readdirSync(abs).sort();
  } catch (e) {
    container.warning = `技能目录不可读：${e.code || e.message}`;
    findings.skillContainers.push(container);
    continue;
  }
  for (const name of names) {
    if (BUILTIN.has(name) || JUNK.test(name)) {
      container.skipped.push(name);
      continue;
    }
    if (name.startsWith('.') && !isDir(path.join(abs, name))) continue;
    const d = describe(path.join(c.path, name), {contentLike: 'dir'});
    if (!d.exists) continue;
    const entry = {
      name,
      tool: c.tool,
      path: d.path,
      kind: d.kind,
      linkTarget: d.linkTarget ?? null,
      resolved: d.resolved ?? null,
      dangling: Boolean(d.dangling),
      fingerprint: d.kind === 'dir' ? d.fingerprint : d.kind === 'file' ? d.sha256 : fingerprint('link', String(d.linkTarget)),
      files: d.files ?? null,
    };
    container.skills.push(entry);
    skillSeen.set(`${c.path}/${name}`, entry);
    if (!findings.skills.some(s => s.path === entry.path)) findings.skills.push(entry);
  }
  container.entries = container.skills.length;
  findings.skillContainers.push(container);
}

// ---------------------------------------------------------------- 诊断推断

function groupBy(list, key) {
  const m = new Map();
  for (const x of list) {
    const k = key(x);
    if (!m.has(k)) m.set(k, []);
    m.get(k).push(x);
  }
  return m;
}

/** 提示词分叉分析：实体文件看内容指纹；链接看目标。 */
const promptAnalysis = [];
const realPrompts = findings.prompts.filter(p => p.kind === 'file');
const linkedPrompts = findings.prompts.filter(p => p.kind === 'symlink');

for (const [fp, group] of groupBy(realPrompts, p => p.sha256)) {
  if (group.length < 2) continue;
  promptAnalysis.push({
    verdict: 'identical-copies',
    fingerprint: fp,
    files: group.map(g => g.path),
    note: '内容完全相同的多份实体副本：合并为一份，其余改为链接',
  });
}
const distinct = groupBy(realPrompts, p => p.sha256);
if (distinct.size > 1) {
  promptAnalysis.push({
    verdict: 'diverged',
    fingerprints: [...distinct.keys()],
    files: realPrompts.map(g => `${g.path}（${g.chars} 字符 · ${g.sha256}）`),
    note: '多处实体提示词内容不同：先人工比对谁是最新，再归并为唯一真源',
  });
}
for (const p of linkedPrompts) {
  promptAnalysis.push({
    verdict: p.dangling ? 'dangling-link' : 'linked',
    file: p.path,
    target: p.linkTarget,
    resolved: p.resolved,
    note: p.dangling ? '链接悬空：目标已不存在，需要重指到新真源' : '已是链接，跟随真源',
  });
}

/** 同名技能跨工具冲突 */
const byName = groupBy(findings.skills.filter(s => !s.dangling), s => s.name);
const skillConflicts = [];
const sharedLinks = [];
for (const [name, group] of byName) {
  if (group.length < 2) continue;
  const fps = new Set(group.map(g => g.fingerprint));
  const targets = new Set(group.map(g => g.resolved || '(entity)'));
  if (fps.size === 1) {
    // 内容一致：多半是同名副本；若都不是链接，那就是多份实体副本
    const entities = group.filter(g => g.kind !== 'symlink');
    if (entities.length > 1) {
      sharedLinks.push({name, kind: 'identical-copies', where: group.map(g => g.path), note: '同名且内容一致的多份实体副本：保留一份真源，其余改链接'});
    } else {
      sharedLinks.push({name, kind: 'already-shared', where: group.map(g => g.path), note: '同名指向同一内容，已是共享形态'});
    }
  } else {
    skillConflicts.push({
      name,
      kind: 'diverged',
      where: group.map(g => ({path: g.path, kind: g.kind, fingerprint: g.fingerprint, target: g.resolved})),
      note: '同名技能在多处内容不同：谁在用哪个版本不清楚，需要合并成一份再统一建链',
    });
  }
  void targets;
}
/** 只在一处存在的旧技能：迁移时逐个决定归属 */
const lonely = [...byName.entries()].filter(([, g]) => g.length === 1).map(([name, g]) => ({name, where: g[0].path, kind: g[0].kind, fingerprint: g[0].fingerprint}));

/** 汇总 */
const summary = {
  promptsFound: findings.prompts.length,
  promptEntities: realPrompts.length,
  promptLinks: linkedPrompts.length,
  promptDanglingLinks: linkedPrompts.filter(p => p.dangling).length,
  promptDiverged: promptAnalysis.some(p => p.verdict === 'diverged'),
  promptIdenticalGroups: promptAnalysis.filter(p => p.verdict === 'identical-copies').length,
  ruleFiles: findings.ruleDirs.reduce((n, d) => n + (d.rules?.length || 0), 0),
  skillContainers: findings.skillContainers.length,
  skillEntries: findings.skills.length,
  skillEntities: findings.skills.filter(s => !s.dangling && s.kind !== 'symlink').length,
  skillLinks: findings.skills.filter(s => !s.dangling && s.kind === 'symlink').length,
  skillDanglingLinks: findings.skills.filter(s => s.dangling).length,
  builtinSkipped: findings.skillContainers.reduce((n, c) => n + c.skipped.length, 0),
  uniqueSkillNames: byName.size,
  skillConflicts: skillConflicts.length,
  identicalSkillCopies: sharedLinks.filter(s => s.kind === 'identical-copies').length,
  singleLocationSkills: lonely.length,
  secretHits: findings.secrets.length,
  secretFiles: new Set(findings.secrets.map(s => s.file)).size,
};

const report = {
  schema: 'agent-system-scan/1',
  home: HOME,
  scannedAt: findings.scannedAt,
  summary,
  prompts: findings.prompts,
  promptAnalysis,
  identicalSkillCopiesAll: sharedLinks,
  ruleDirs: findings.ruleDirs,
  skillContainers: findings.skillContainers,
  skillConflicts,
  identicalSkillCopies: sharedLinks.filter(s => s.kind !== 'already-shared'),
  singleLocationSkills: lonely,
  secrets: findings.secrets,
  notes: [
    '只读扫描：脚本没有创建、修改或删除任何文件。',
    '凭据只报文件、行号与类型，报告不含凭据明文。',
    '字符数按码点计（[...text].length），与全局提示词预算同口径。',
    '内容指纹取 sha256 前 12 位：相同即内容完全相同。',
  ],
};

// ---------------------------------------------------------------- 输出

function human(s, report) {
  const lines = [];
  const p = (x = '') => lines.push(x);
  p(`扫描家目录：${report.home}`);
  p('');
  p('一、全局提示词入口');
  if (!findings.prompts.length) p('  （没有发现任何全局提示词文件）');
  for (const x of findings.prompts) {
    const meta =
      x.kind === 'symlink'
        ? `链接 → ${x.linkTarget}${x.dangling ? '（悬空！）' : x.resolved && x.resolved !== x.linkTarget ? `，实解析 ${x.resolved}` : ''}`
        : `${x.chars ?? '?'} 字符 · ${x.sha256 ?? '-'}`;
    p(`  - ${x.tool.padEnd(9)} ${x.path}  [${x.kind}] ${meta}`);
    if (x.secrets?.length) p(`      疑似凭据 ${x.secrets.length} 处：${x.secrets.map(v => `第 ${v.line} 行 ${v.type}`).join('；')}`);
  }
  for (const d of findings.ruleDirs) {
    if (!d.rules) {
      p(`  - ${d.tool.padEnd(9)} ${d.path}（${d.kind}，未作为规则目录处理）`);
      continue;
    }
    p(`  - ${d.tool.padEnd(9)} ${d.path}（${d.rules.length} 条规则文件）`);
    for (const r of d.rules) p(`      ${r.kind === 'symlink' ? '链接 → ' + r.linkTarget : `${r.chars ?? '?'} 字符 · ${r.sha256 ?? '-'}`}  ${r.path}`);
  }
  if (report.promptAnalysis.length) {
    p('');
    p('  内容关系：');
    for (const a of report.promptAnalysis) {
      if (a.verdict === 'diverged') p(`    ✗ 分叉：${a.files.join('；')}`);
      else if (a.verdict === 'identical-copies') p(`    = 完全相同：${a.files.join('、')}`);
      else if (a.verdict === 'dangling-link') p(`    ✗ 悬空链接：${a.file} → ${a.target}`);
      else p(`    → 已链接：${a.file} → ${a.target}`);
    }
  }
  p('');
  p('二、技能与命令目录');
  if (!findings.skillContainers.length) p('  （没有发现任何工具技能目录）');
  for (const c of findings.skillContainers) {
    const kind = c.kind === 'symlink' ? `链接 → ${c.linkTarget}${c.dangling ? '（悬空！）' : ''}` : c.kind;
    p(`  - ${c.tool.padEnd(9)} ${c.path}  [${kind}] ${c.skills.length} 项${c.skipped.length ? `，跳过内置 ${c.skipped.join('、')}` : ''}`);
    for (const s of c.skills) {
      const how = s.dangling ? '悬空链接' : s.kind === 'symlink' ? `链接 → ${s.linkTarget}` : s.kind === 'dir' ? `实体目录（${s.files ?? '?'} 文件 · ${s.fingerprint}）` : `实体${s.kind}`;
      p(`      ${s.name}  [${how}]`);
    }
  }
  p('');
  p('三、结论');
  const verdict = (label, n, warn) => p(`  ${warn ? '✗' : '·'} ${label}：${n}`);
  verdict('提示词实体副本', s.promptEntities, s.promptDiverged);
  verdict('提示词链接', s.promptLinks, false);
  verdict('提示词悬空链接', s.promptDanglingLinks, s.promptDanglingLinks > 0);
  if (s.promptDiverged) p('    → 多处提示词内容不同：阶段 2 先和用户确认哪份是最新，再合并为唯一真源');
  verdict('技能目录项', s.skillEntries, false);
  verdict('同名技能跨工具冲突', s.skillConflicts, s.skillConflicts > 0);
  verdict('同名内容一致的多份实体副本', s.identicalSkillCopies, false);
  verdict('只出现在一处的旧技能', s.singleLocationSkills, false);
  verdict('工具内置条目（已跳过）', s.builtinSkipped, false);
  verdict('疑似硬编码凭据', s.secretHits, s.secretHits > 0);
  if (s.secretHits) p('    → 只报了位置与类型；密钥要移到 git 外的本机配置目录，明细不要贴进仓库或对话之外的公开处');
  if (s.skillConflicts) p('    → 同名分叉的技能必须先合并内容再建链，否则哪份生效取决于工具');
  if (!s.promptEntities && !s.promptLinks) p('  看起来是干净环境：可以直接进入阶段 3 铺设脚手架。');
  return lines.join('\n');
}

if (opts.json) {
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
} else {
  process.stdout.write(`${human(summary, report)}\n`);
}
