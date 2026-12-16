#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
// Node入口先解析Junction/symlink；显式传技能入口时校验其属于本共享源。
const root = path.resolve(path.dirname(fs.realpathSync(fileURLToPath(import.meta.url))), '..');

const argv = process.argv.slice(2);
if (argv.includes('--help') || argv.includes('-h')) {
  console.log('用法: node tools/resolve-root.mjs [<技能入口路径>] [--json]');
  console.log('  不带参数：输出共享根、skills、knowledge、tools 的绝对路径（JSON）。');
  console.log('  带技能入口：额外校验该路径属于当前共享源，不属于则退出 1。');
  process.exit(0);
}
const unknown = argv.filter(a => a.startsWith('-') && a !== '--json');
if (unknown.length) {
  console.error(`未知参数: ${unknown.join(', ')}（用 --help 查看用法）`);
  process.exit(1);
}

// 位置参数只取非选项的那些，避免把 --json 误当成技能入口。
const entry = argv.find(a => !a.startsWith('-'));
if (entry) {
  // 入口可能不存在（如未建链、或路径写错）：给可读错误，不要抛原始堆栈。
  let actual;
  try {
    actual = fs.realpathSync(entry);
  } catch (e) {
    console.error(`无法解析技能入口: ${entry}（${e.code || e.message}）`);
    process.exit(1);
  }
  const expected = path.join(root, 'skills');
  const rel = path.relative(expected, actual);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    console.error('技能入口不属于当前共享源');
    process.exit(1);
  }
}
console.log(JSON.stringify({
  root,
  skills: path.join(root, 'skills'),
  knowledge: path.join(root, 'knowledge'),
  tools: path.join(root, 'tools')
}, null, 2));
