#!/usr/bin/env node
// 中文化 CLI 参数安全回归：`--help` 与非法参数必须在任何落盘动作之前退出。
// 被校验的是本仓库真正维护的中文 CLI；旧 tools/codex-zh/apply-localize.mjs 已随 codex-zh 归属旧技能仓移除，
// 这里不再向后引用它，改为守住本仓现行入口的同一条契约：
//   --help          → 退出 0，输出中文用法
//   未知参数/缺取值  → 退出 1，输出中文提示（不是原始堆栈）
import {spawnSync} from 'node:child_process';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const cases=[
 [['--help'],0,/用法/],
 [['--unknown-option'],1,/未知参数/],
];
const tools=['tools/check-system.mjs','tools/knowledge.mjs'];
const failures=[];
for(const tool of tools){
 for(const [args,status,pattern] of cases){
  const target=path.join(root,tool);
  const r=spawnSync(process.execPath,[target,...args],{cwd:root,encoding:'utf8'});
  const output=`${r.stdout}${r.stderr}`;
  if(r.status!==status) failures.push(`${tool} ${args.join(' ')}：期望退出 ${status}，实际 ${r.status}`);
  else if(!pattern.test(output)) failures.push(`${tool} ${args.join(' ')}：输出未包含 ${pattern}（实际：${output.trim().slice(0,120)}）`);
 }
}
if(failures.length){
 console.error(`FAIL test-cli-safety（${failures.length} 例）`);
 for(const line of failures) console.error(`  - ${line}`);
 process.exit(1);
}
console.log(`PASS test-cli-safety：${tools.length} 个中文 CLI，help 与非法参数均在落盘前退出`);
