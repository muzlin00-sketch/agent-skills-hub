#!/usr/bin/env node
/**
 * verify.mjs —— 一条命令跑完全部守卫，避免「登记了却没人跑」。
 *
 * 覆盖：知识/技能结构（check）、文档链接（check-links）、技能安装一致性（bootstrap status）、
 *       各脚本的回归测试（device-identity / bootstrap / link-agents / regressions）。
 *
 * 用法：
 *   node scripts/verify.mjs              全量
 *   node scripts/verify.mjs --fast       跳过耗时长的测试类
 *   node scripts/verify.mjs --json       结构化结果
 *
 * 退出码：0 全部通过；1 有失败项。
 */
import path from 'node:path';
import fs from 'node:fs';
import {fileURLToPath} from 'node:url';
import {execFileSync} from 'node:child_process';

const here=path.dirname(fileURLToPath(import.meta.url));
const repo=path.resolve(here,'..');
const fast=process.argv.includes('--fast');
const json=process.argv.includes('--json');

const steps=[
  {name:'知识/技能结构', cmd:'knowledge/tools/check.mjs', slow:false},
  {name:'技能元数据', cmd:'tools/check-system.mjs', slow:false},
  {name:'文档链接', cmd:'scripts/check-links.mjs', slow:false},
  {name:'技能安装一致性', cmd:'scripts/bootstrap-skills.mjs', args:['status'], slow:false},
  {name:'设备识别回归', cmd:'skills/host-detect/scripts/tests/device-identity.test.mjs', slow:false},
  {name:'bootstrap 回归', cmd:'scripts/test-bootstrap.mjs', slow:true},
  {name:'链接回归', cmd:'scripts/test-link-agents.mjs', slow:true},
  {name:'综合回归', cmd:'scripts/test-regressions.mjs', slow:true},
];

const results=[];
for(const step of steps){
  if(fast&&step.slow){results.push({...step,skipped:true});continue;}
  const file=path.join(repo,step.cmd);
  // 不能用 Unix 的 `test -f` 探测：Windows 上没有 test 命令，会把每一步都误判成「脚本不存在」。
  if(!fs.existsSync(file)){
    results.push({...step,status:'missing',ms:0});
    continue;
  }
  const t0=Date.now();
  try{
    const out=execFileSync(process.execPath,[file,...(step.args||[])],{
      cwd:repo,encoding:'utf8',stdio:['ignore','pipe','pipe'],timeout:180000
    });
    const ms=Date.now()-t0;
    const tail=(out||'').trim().split('\n').slice(-1)[0]||'';
    results.push({...step,status:'pass',ms,tail});
  }catch(e){
    const ms=Date.now()-t0;
    const out=((e.stdout||'')+(e.stderr||'')).trim().split('\n');
    results.push({...step,status:'fail',ms,detail:out.slice(-6).join('\n')});
  }
}

const failed=results.filter(r=>r.status==='fail'||r.status==='missing');
const passed=results.filter(r=>r.status==='pass');

if(json){
  console.log(JSON.stringify({ok:failed.length===0,passed:passed.length,
    failed:failed.length,skipped:results.filter(r=>r.skipped).length,results},null,2));
}else{
  for(const r of results){
    if(r.skipped){console.log(`  – ${r.name}（--fast 跳过）`);continue;}
    if(r.status==='pass') console.log(`  ✓ ${r.name}${r.tail?` — ${r.tail.slice(0,70)}`:''} (${r.ms}ms)`);
    else if(r.status==='missing') console.log(`  ✗ ${r.name} — 脚本不存在`);
    else {console.log(`  ✗ ${r.name}`);for(const l of (r.detail||'').split('\n')) console.log(`      ${l}`);}
  }
  console.log(`\n结果：${passed.length} 通过 / ${failed.length} 失败 / ${results.filter(r=>r.skipped).length} 跳过`);
}
process.exit(failed.length?1:0);
