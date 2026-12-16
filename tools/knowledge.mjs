#!/usr/bin/env node
// 只读知识库 CLI：仅使用 Node 标准库，不联网、不加载凭据、不执行知识内容。
import { readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const knowledgeRoot = path.resolve(repoRoot, 'knowledge');
const indexPath = path.join(knowledgeRoot, 'index.json');
const help = `共享知识库（只读，输出 JSON）

用法：
  node tools/knowledge.mjs list
  node tools/knowledge.mjs search <查询词...>
  node tools/knowledge.mjs show <id>
  node tools/knowledge.mjs check
  node tools/knowledge.mjs --help

list / search 只输出摘要元数据，不读取正文。
search 不区分大小写；空白分隔的所有词均须命中 title、id 或 topics。
show 仅按精确 id 显式读取正文，输出元数据与 content。
 check 检查结构、唯一 id、相对路径、文件、日期及可选 skills 引用；失败退出码为 1。
 external://<root>/<相对路径> 是项目外资料指针：根取本机配置的 roots.<name> 后核对正文，
 根未映射或目标不在本机只进 warnings（索引跨机共享，指针不在本机是正常状态），不算失败。
默认索引：共享源内 knowledge/index.json（不依赖当前工作目录）。
path 相对 knowledge 根目录，或 external://<root>/<相对路径> 形式的项目外指针；skills 数组为本仓库 skills/<id>/SKILL.md 的技能 id。
updated 支持 YYYY-MM-DD 或带时区的 ISO 8601 日期时间。
不联网、不读取凭据、不执行内容，不自动创建索引或技能。`;

const output = (value) => console.log(JSON.stringify(value, null, 2));
const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = (value) => typeof value === 'string' && value.trim().length > 0;
const stringArray = (value) => Array.isArray(value) && value.every(text);

function safeRelative(value) {
  if (!text(value) || value.includes('\0') || value.includes(':')) return false;
  if (path.posix.isAbsolute(value) || path.win32.isAbsolute(value)) return false;
  return !value.split(/[\\/]/u).some((part) => part === '..');
}

// external://<root>/<相对路径>：项目外资料的指针，root 经本机配置 roots.<name> 映射后解析。
// 共享索引里只存指针文本，不存任何机器绝对路径，所以这里只校验形态；解析不到按「不在本机」处理，不算错误。
function parseExternal(value) {
  const matched = /^external:\/\/([A-Za-z0-9._-]+)\/(.+)$/u.exec(value ?? '');
  if (!matched) return null;
  return safeRelative(matched[2]) ? { root: matched[1], relative: matched[2] } : null;
}

// 根映射：只取本机配置的 roots.<name>（各机器自己的目录），仓库里不存盘符台账，
// 索引里永远不出现本机绝对路径（换机器/换盘符不用改索引）。取值的口径统一走 tools/lib/config.mjs。
function externalRoot(name) {
  const resolved = configModule()?.resolveRoot(name, {silent: true});
  return text(resolved) ? resolved : null;
}

function configModule() {
  if (!configCache) {
    try {
      // 同步加载与 getConfig 的量级相当（一个 JSON 文件），这里只在解析根映射时用到。
      const mod = createRequire(import.meta.url)(path.join(repoRoot, 'tools', 'lib', 'config.mjs'));
      configCache = mod;
    } catch {
      configCache = null;
    }
  }
  return configCache;
}
let configCache = null;

function within(root, target) {
  const relative = path.relative(root, target);
  return relative !== '' && !relative.startsWith(`..${path.sep}`)
    && relative !== '..' && !path.isAbsolute(relative);
}

async function checkedFile(root, relative) {
  if (!safeRelative(relative)) throw new Error('必须是无路径穿越的相对路径');
  const target = path.resolve(root, ...relative.split(/[\\/]/u));
  if (!within(root, target)) throw new Error('路径超出根目录');
  const [actualRoot, actualTarget] = await Promise.all([realpath(root), realpath(target)]);
  if (!within(actualRoot, actualTarget)) throw new Error('符号链接超出根目录');
  if (!(await stat(actualTarget)).isFile()) throw new Error('目标不是文件');
  return actualTarget;
}

function validDate(value) {
  if (!text(value)) return false;
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d))?$/u.exec(value);
  if (!match || !Number.isFinite(Date.parse(value))) return false;
  const [, year, month, day] = match;
  const calendar = new Date(`${year}-${month}-${day}T00:00:00Z`);
  return calendar.getUTCFullYear() === Number(year)
    && calendar.getUTCMonth() + 1 === Number(month)
    && calendar.getUTCDate() === Number(day);
}

function entryErrors(entry) {
  if (!object(entry)) return ['条目必须是对象'];
  const errors = [];
  for (const field of ['id', 'title', 'path', 'kind', 'scope', 'updated']) {
    if (!text(entry[field])) errors.push(`${field} 必须是非空字符串`);
  }
  // 索引有两代条目：items（现行，用 tags/related_skills）与 entries（旧表，用 topics/skills）。
  const modern = entry.topics === undefined && entry.related_skills !== undefined || entry.domain !== undefined;
  if (modern) {
    if (!stringArray(entry.tags)) errors.push('tags 必须是非空字符串组成的数组（可为空）');
  } else if (!stringArray(entry.topics)) {
    errors.push('topics 必须是非空字符串组成的数组（可为空）');
  }
  // 现行 items 用 source 字符串；旧 entries 用 {type, reference} 对象。
  if (typeof entry.source === 'string') {
    if (!entry.source.trim()) errors.push('source 必须是非空字符串');
  } else if (!object(entry.source) || !text(entry.source.type) || !text(entry.source.reference)) {
    errors.push('source 必须是非空字符串，或包含非空 type 和 reference 的对象');
  }
  // path 允许两种形态：仓库内相对路径，或项目外指针 external://<root>/<相对路径>（root 见本机配置的 roots.<name>）。
  if (!safeRelative(entry.path) && !parseExternal(entry.path)) {
    errors.push('path 必须是仓库内相对路径，或 external://<root>/<相对路径> 形态的指针');
  }
  if (!validDate(entry.updated)) errors.push('updated 必须是有效的 ISO 日期或带时区的日期时间');
  for (const field of ['skills', 'related_skills']) {
    if (entry[field] !== undefined && (!stringArray(entry[field])
      || entry[field].some((id) => !/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/u.test(id)))) {
      errors.push(`${field} 必须是技能 id 字符串数组`);
    }
  }
  return errors;
}

function summary(entry) {
  const value = Object.fromEntries(['id', 'title', 'path', 'kind', 'scope', 'updated']
    .map((key) => [key, entry[key]]));
  // 现行 items 的关键词在 tags，旧 entries 在 topics；统一输出成 topics，调用方不必区分两代格式。
  value.topics = entry.topics ?? entry.tags ?? [];
  value.source = typeof entry.source === 'string' ? entry.source : entry.source;
  if (entry.skills !== undefined) value.skills = entry.skills;
  if (entry.related_skills !== undefined) value.related_skills = entry.related_skills;
  return value;
}

async function loadIndex() {
  // 索引本身同样不能通过符号链接跳到知识库根目录之外。
  const target = await checkedFile(knowledgeRoot, 'index.json');
  const index = JSON.parse((await readFile(target, 'utf8')).replace(/^\uFEFF/u, ''));
  if (!object(index) || index.version !== 1 || !Array.isArray(index.items)) {
    throw new Error('索引必须为 {version:1, items:[]}');
  }
  return index;
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (command === '--help' || command === '-h') {
    if (args.length) throw new Error('--help 不接受额外参数');
    console.log(help);
    return;
  }
  if (!['list', 'search', 'show', 'check'].includes(command)) throw new Error(`未知参数或未知子命令：${command}（请指定 list/search/show/check，或用 --help 查看用法）`);
  if ((['list', 'check'].includes(command) && args.length)
    || (command === 'show' && args.length !== 1)
    || (command === 'search' && !args.join(' ').trim())) throw new Error('参数不正确，请使用 --help');

  // 条目表已并入 items（2026-11-12）：旧 entries 表看不到 71 条 items，list/search/show 因此长期只覆盖 22 条。
  const { items: entries } = await loadIndex();
  const errors = [];
  const warnings = [];
  const ids = new Set();
  for (const [position, entry] of entries.entries()) {
    const label = text(entry?.id) ? entry.id : `#${position + 1}`;
    for (const message of entryErrors(entry)) errors.push({ entry: label, message });
    if (text(entry?.id)) {
      if (ids.has(entry.id)) errors.push({ entry: label, message: 'id 重复' });
      ids.add(entry.id);
    }
    if (command === 'check' && object(entry)) {
      const external = parseExternal(entry.path);
      if (external) {
        // 项目外资料：本机按根映射可达就核对正文，映射缺失或目标不在本机时只提示、不算错误
        // （索引随仓库跨机共享，指针不在本机是正常状态，见 AGENTS.md「记忆分层与共享库维护」）。
        const mapped = await externalRoot(external.root);
        if (!mapped) {
          warnings.push({ entry: label, message: `外部资料根未映射，跳过正文核对：external://${external.root}` });
        } else {
          try { await checkedFile(mapped, external.relative); }
          catch (error) {
            const missing = /ENOENT|不可用|不存在/u.test(error.message);
            (missing ? warnings : errors).push({ entry: label, message: `外部资料不在本机：${entry.path}` });
          }
        }
      } else if (!safeRelative(entry.path)) {
        errors.push({ entry: label, message: `路径不合法：${entry.path}` });
      } else {
        // items 的 path 有两种根：knowledge/...（知识页）与 skills/...（技能条目，正文即 SKILL.md）。
        const base = entry.path.startsWith('skills/') ? path.join(repoRoot, 'skills') : knowledgeRoot;
        const relPath = entry.path.replace(/^(knowledge|skills)\//u, '');
        try { await checkedFile(base, relPath); }
        catch (error) { errors.push({ entry: label, message: `正文文件不可用：${error.message}` }); }
      }
      for (const skill of [...(entry.skills || []), ...(entry.related_skills || [])].filter(Boolean)) {
          if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/u.test(skill)) continue;
          try { await checkedFile(path.join(repoRoot, 'skills'), `${skill}/SKILL.md`); }
        catch (error) { errors.push({ entry: label, message: `技能 ${skill} 不可用：${error.message}` }); }
      }
    }
  }
  if (command === 'check') {
    output({ ok: errors.length === 0, index: indexPath, count: entries.length, errors, warnings });
    if (errors.length) process.exitCode = 1;
    return;
  }
  if (errors.length) {
    output({ ok: false, errors });
    process.exitCode = 1;
    return;
  }
  if (command === 'list') output(entries.map(summary));
  if (command === 'search') {
    const terms = args.join(' ').toLowerCase().trim().split(/\s+/u);
    output(entries.filter((entry) => {
      // 两代条目都能搜：旧 entries 用 topics，现行 items 用 tags + summary。
      const fields = [entry.id, entry.title, entry.summary, ...(entry.topics ?? entry.tags ?? [])]
        .filter((field) => typeof field === 'string').map((field) => field.toLowerCase());
      return terms.every((term) => fields.some((field) => field.includes(term)));
    }).map(summary));
  }
  if (command === 'show') {
    const entry = entries.find((item) => item.id === args[0]);
    if (!entry) throw new Error(`未找到 id：${args[0]}`);
    const base = entry.path.startsWith('skills/') ? path.join(repoRoot, 'skills') : knowledgeRoot;
    const target = await checkedFile(base, entry.path.replace(/^(knowledge|skills)\//u, ''));
    output({ ...summary(entry), content: await readFile(target, 'utf8') });
  }
}

main().catch((error) => {
  output({ ok: false, error: error.message });
  process.exitCode = 1;
});
