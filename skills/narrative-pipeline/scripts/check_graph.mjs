#!/usr/bin/env node
/**
 * 章节节点图完整性校验：断链、孤儿节点、可达性、end 可达。
 * 用法: node check_graph.mjs <chapters/*.ts 或 *.generated.ts> [--start <startId>]
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const file = resolve(process.argv[2] || '');
const startArg = process.argv[process.argv.indexOf('--start') + 1];
if (!file) {
  console.error('用法: node check_graph.mjs <chapter.ts> [--start id]');
  process.exit(1);
}
const text = readFileSync(file, 'utf8');
const open = text.indexOf('{', text.indexOf('nodes: {'));
// nodes 对象以 `  }` 结束（其后是 ChapterGraph 的 `};`）
const close = text.lastIndexOf('\n  }\n};') + 3; // 偏移到 nodes 结束的 `}`
if (open < 0 || close < 0) {
  console.error('未找到 nodes 对象');
  process.exit(1);
}
let slice = text.slice(open, close + 1).replace(/,\s*}\s*$/, '}');
try {
  var nodes = JSON.parse(slice);
} catch {
  // 装配后的 chapter.ts 用无引号键（合法 TS 非 JSON），补引号后解析
  slice = slice.replace(/^(\s*)([A-Za-z_][A-Za-z0-9_]*)(: \{)/gm, '$1"$2"$3');
  nodes = JSON.parse(slice);
}
const start = startArg || (text.match(/start: '([^']+)'/) || [])[1];

const problems = [];
const refs = new Set();
const collect = (n) => {
  if (!n) return;
  if (n.next) refs.add(n.next);
  if (n.onClear) refs.add(n.onClear);
  if (n.onFail) refs.add(n.onFail);
  if (n.onDone) refs.add(n.onDone);
  for (const o of n.options || []) if (o.next) refs.add(o.next);
  for (const b of n.branches || []) if (b.next) refs.add(b.next);
  if (n.fallback) refs.add(n.fallback);
};
for (const k of Object.keys(nodes)) collect(nodes[k]);

for (const r of refs) {
  if (!nodes[r]) problems.push(`断链: 引用不存在节点 ${r}`);
}

// BFS 可达性
const reachable = new Set();
const queue = [start];
while (queue.length) {
  const id = queue.shift();
  if (!nodes[id] || reachable.has(id)) continue;
  reachable.add(id);
  const n = nodes[id];
  if (n.next) queue.push(n.next);
  if (n.onClear) queue.push(n.onClear);
  if (n.onFail) queue.push(n.onFail);
  if (n.onDone) queue.push(n.onDone);
  for (const o of n.options || []) queue.push(o.next);
  for (const b of n.branches || []) queue.push(b.next);
  if (n.fallback) queue.push(n.fallback);
}
const orphans = Object.keys(nodes).filter((k) => !reachable.has(k));
if (orphans.length) problems.push(`孤儿节点（从 ${start} 不可达）: ${orphans.join(', ')}`);
if (!reachable.has(start)) problems.push(`start ${start} 不存在`);
const ends = Object.keys(nodes).filter((k) => nodes[k].type === 'end');
if (!ends.some((e) => reachable.has(e))) problems.push('没有任何 end 节点可达');

console.log(`[校验] ${file.split(/[\\/]/).pop()} · ${Object.keys(nodes).length} 节点 · start=${start}`);
if (!problems.length) {
  console.log('[通过] 无断链、无孤儿节点、end 可达。');
  process.exit(0);
}
console.log(problems.map((p) => `- ${p}`).join('\n'));
process.exit(1);
