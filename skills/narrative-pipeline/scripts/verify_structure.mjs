#!/usr/bin/env node
/**
 * 叙事项目结构一致性校验
 * 用法: node verify_structure.mjs <项目根> [--fix]
 * 检查:
 *   1. 文档体系 00-07 与 正文/ 目录完整
 *   2. 正文与章节代码中的口径冻结违规（口径清单来自项目 docs/剧情/canon.json，技能保持通用）
 *   3. 章节代码使用的 stats/flags 是否已在 05_变量注册表 声明
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

const root = resolve(process.argv[2] || process.cwd());
const fix = process.argv.includes('--fix');
const docs = join(root, 'docs', '剧情');

const REQUIRED = [
  '00_创作总览与工作流.md',
  '01_全本大纲.md',
  '02_设定集.md',
  '03_角色设定卡.md',
  '04_伏笔与证据表.md',
  '05_变量注册表.md',
  '06_章节规格.md',
  '07_一致性校验与修订记录.md'
];

const problems = [];

// 口径冻结清单：从项目 docs/剧情/canon.json 读取（项目针对性数据，技能保持通用）
let CANON = [];
const canonPath = join(docs, 'canon.json');
if (existsSync(canonPath)) {
  try {
    const canonData = JSON.parse(readFileSync(canonPath, 'utf8').replace(/^\uFEFF/, ''));
    CANON = (canonData.rules ?? []).map((r) => ({ re: new RegExp(r.re, 'g'), msg: r.msg, fixTo: r.fixTo ?? '', voiced: !!r.voiced }));
  } catch (e) {
    problems.push(`canon.json 解析失败: ${e.message}`);
  }
} else {
  console.log(`[提示] 未找到项目口径清单 ${relative(root, canonPath)}，跳过口径扫描（在项目 docs/剧情/canon.json 登记口径后启用）`);
}

function walk(dir, exts, out = []) {
  if (!existsSync(dir)) return out;
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, ent.name);
    if (ent.isDirectory()) walk(p, exts, out);
    else if (exts.some((e) => ent.name.endsWith(e))) out.push(p);
  }
  return out;
}

let fileCount = 0;

// 1. 文档体系完整性
if (!existsSync(docs)) {
  console.log(`[错误] 未找到叙事文档目录: ${docs}`);
  process.exit(1);
}
for (const f of REQUIRED) {
  if (!existsSync(join(docs, f))) problems.push(`缺失文档: 剧情/${f}`);
}
if (!existsSync(join(docs, '正文'))) problems.push('缺失目录: 剧情/正文/');

// 2. 口径扫描：正文文档（排除修订记录与历史版本，它们本就是违规样例的留痕）+ 游戏章节代码
const targets = [
  ...walk(docs, ['.md']).filter(
    (f) => !f.includes('历史版本') && !f.endsWith('07_一致性校验与修订记录.md')
  ),
  ...walk(join(root, 'src'), ['.ts'])
];
for (const file of targets) {
  const text = readFileSync(file, 'utf8');
  let fixedText = text;
  let changed = false;
  for (const c of CANON) {
    c.re.lastIndex = 0;
    if (c.re.test(text)) {
      problems.push(`${relative(root, file)}: ${c.msg}`);
      if (fix && c.fixTo && !c.voiced) {
        const next = fixedText.replace(c.re, c.fixTo);
        if (next !== fixedText) {
          fixedText = next;
          changed = true;
        }
      }
    }
  }
  if (changed) {
    writeFileSync(file, fixedText, 'utf8');
    problems.push(`  -> 已自动修正: ${relative(root, file)}`);
  }
  fileCount++;
}

// 3. 变量注册表声明检查
const varDoc = join(docs, '05_变量注册表.md');
if (existsSync(varDoc)) {
  const declared = new Set();
  for (const m of readFileSync(varDoc, 'utf8').matchAll(/`([a-zA-Z_][a-zA-Z0-9_]*)`/g)) {
    declared.add(m[1]);
  }
  // 表格首列（`| 变量key | ...`）也是声明
  for (const m of readFileSync(varDoc, 'utf8').matchAll(/^\|\s*([a-zA-Z_][a-zA-Z0-9_]*)\s*\|/gm)) {
    declared.add(m[1]);
  }
  const builtin = new Set([
    'version', 'chapterId', 'nodeId', 'updatedAt',
    'readNodes', 'completedChapters', 'endings', 'completedLevels'
  ]);
  const used = new Set();
  for (const file of walk(join(root, 'src', 'games'), ['.ts'])) {
    const t = readFileSync(file, 'utf8');
    for (const m of t.matchAll(/stats\.([a-zA-Z_][a-zA-Z0-9_]*)/g)) used.add(m[1]);
    for (const m of t.matchAll(/flags\[['"]([a-zA-Z_][a-zA-Z0-9_]*)['"]\]/g)) used.add(m[1]);
    for (const m of t.matchAll(/\bkey:\s*['"]([a-zA-Z_][a-zA-Z0-9_]*)['"]/g)) used.add(m[1]);
  }
  for (const u of [...used].sort()) {
    if (!builtin.has(u) && !declared.has(u)) {
      problems.push(`代码使用未登记变量: ${u}（请登记到 05_变量注册表）`);
    }
  }
}

console.log(`扫描 ${fileCount} 个文件，项目根: ${root}`);
if (problems.length === 0) {
  console.log('[通过] 文档体系完整，口径一致，变量已登记。');
  process.exit(0);
}
console.log(problems.map((p) => `- ${p}`).join('\n'));
console.log(
  fix
    ? '[提醒] 已执行 --fix 自动修正；请将结果登记到 07_一致性校验与修订记录.md'
    : `[未通过] ${problems.length} 项问题；可加 --fix 自动修正可安全项`
);
process.exit(1);
