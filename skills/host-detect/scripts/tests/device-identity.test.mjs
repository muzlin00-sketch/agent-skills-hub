#!/usr/bin/env node
// 设备识别回归：复现 2026-11-30 事故（助手连续 5 次认错机器），断言机制能挡住。
// 不落任何真实改动：冲突用例走临时配置副本，用完即还原。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {execFileSync} from 'node:child_process';

const here=path.dirname(fileURLToPath(import.meta.url));
const HOSTCTL=path.join(here,'..','hostctl.mjs');
const INVENTORY=path.join(here,'..','..','..','..','knowledge','infrastructure','devices.json');
let pass=0,fail=0;
function check(name,ok,detail){
  if(ok){pass++;console.log(`  ✓ ${name}`);}
  else{fail++;console.log(`  ✗ ${name}${detail?` — ${detail}`:''}`);}
}
function run(args,env={}){
  try{
    const out=execFileSync(process.execPath,[HOSTCTL,...args,'--json'],{encoding:'utf8',stdio:['ignore','pipe','pipe'],env:{...process.env,...env}});
    return {code:0,stdout:out,stderr:''};
  }catch(e){
    return {code:e.status??1,stdout:e.stdout||'',stderr:e.stderr||''};
  }
}
function json(res){
  try{return JSON.parse(res.stdout);}catch{return null;}
}

console.log('设备识别回归');

// 1. 名册存在且结构完整
const inv=fs.existsSync(INVENTORY)?JSON.parse(fs.readFileSync(INVENTORY,'utf8')):null;
check('设备名册存在',!!inv,INVENTORY);
if(inv){
  const ids=inv.devices.map(d=>d.id);
  check('设备 id 唯一',ids.length===new Set(ids).size);
  check('每台设备有 endpoint.ip',inv.devices.every(d=>d.endpoint?.ip));
  check('每台设备有可识别规则',inv.devices.every(d=>{
    const m=d.match||{};
    return (m.ips||[]).length+(m.macs||[]).length+(m.hostnames||[]).length>0;
  }));
}

// 2. 事故复现：某个别名不能被误判为开发主机（按当前名册实际登记结果核对）
const computeAlias=json(run(['resolve','compute-alias']));
check('resolve("compute-alias") 不会误指向开发主机',
  !(computeAlias&&computeAlias.status==='resolved'&&computeAlias.device_id==='dev-host'),
  computeAlias?`得到 ${computeAlias.status}/${computeAlias.device_id||'-'}`:'解析失败');
check('resolve("compute-alias") 指向已登记的远程推理节点',
  computeAlias&&computeAlias.status==='resolved'&&computeAlias.device_id==='compute-1',
  computeAlias?`得到 ${computeAlias.status}/${computeAlias.device_id||'-'}`:'解析失败');

// 3. 开发主机能按名称解析出正确端点与账号（事故里错了两次：地址、账号）
const devhost=json(run(['resolve','开发主机']));
check('resolve("开发主机") 解析成功',devhost&&devhost.status==='resolved',devhost?.status);
if(devhost&&devhost.status==='resolved'){
  check('开发主机 SSH 用户名是 devuser（不是 admin）',
    devhost.endpoint?.ssh_user==='devuser',devhost.endpoint?.ssh_user);
  check('开发主机 IP 与名册一致',
    devhost.endpoint?.ip===inv.devices.find(d=>d.id===devhost.device_id)?.endpoint.ip);
}

// 4. 别名解析：同一设备的多个叫法都指向同一 id
for(const alias of ['音色库主机','devhost','团队共享机']){
  const r=json(run(['resolve',alias]));
  check(`别名 "${alias}" 解析到 dev-host`,r&&r.status==='resolved'&&r.device_id==='dev-host',r?.device_id);
}

// 5. 未登记名称不瞎猜
const ghost=json(run(['resolve','不存在的机器xyz']));
check('未登记名称返回 unknown 而非猜测',ghost&&ghost.status==='unknown',ghost?.status);

// 6. 自检无错误
const doc=run(['doctor']);
check('hostctl doctor 无 error',doc.code===0,doc.stdout.match(/"level":"error"[^}]*/)?.[0]||`exit=${doc.code}`);

// 7. 本机身份可判定（未登记时降级为 warn，不算失败）
const self=run(['self']);
const selfJ=json(self);
check('self 能返回设备身份对象',!!selfJ);
if(selfJ){
  check('self 状态不是 conflict',selfJ.status!=='conflict',selfJ.status);
  console.log(`    本机: ${selfJ.display_name||'未登记'} (${selfJ.device_id||'?'}) status=${selfJ.status}`);
}

// 8. 冲突检测：host.role 被写错时必须暴露 conflict 而不是静默接受
// 前提是本机网络指纹能命中名册：冲突的定义是「指纹指向 A、配置登记 B」，没有指纹命中就构造不出这对矛盾。
// 未登记的机器（个人机、新机器）跳过而不是失败，否则同一套回归在 Mac 上绿、在 Windows 上红。
const identityMatched=selfJ&&selfJ.status==='verified';
const localCfg=path.join(os.homedir(),'.agents','config','local.json');
if(!identityMatched){
  console.log(`  - 跳过冲突用例：本机身份 status=${selfJ?selfJ.status:'null'}，网络指纹未命中名册`);
}else if(fs.existsSync(localCfg)){
  const original=fs.readFileSync(localCfg,'utf8');
  try{
    const cfg=JSON.parse(original);
    cfg.host=cfg.host||{};
    cfg.host.role='__regression_bogus_role__';
    fs.writeFileSync(localCfg,JSON.stringify(cfg,null,2));
    const detect=path.join(here,'..','detect_host.mjs');
    let conflicted=null;
    try{
      const out=execFileSync(process.execPath,[detect,'--json'],{encoding:'utf8',stdio:['ignore','pipe','pipe']});
      conflicted=JSON.parse(out).device;
    }catch(e){
      // 冲突时 stderr 有告警，stdout 仍是 JSON
      try{conflicted=JSON.parse(e.stdout||'{}').device;}catch{}
    }
    check('host.role 写错时暴露 conflict（不静默接受）',
      conflicted&&conflicted.status==='conflict',conflicted?.status);
    check('冲突时仍给出正确设备 id 作为依据',
      conflicted&&conflicted.device_id&&conflicted.device_id!=='__regression_bogus_role__',
      conflicted?.device_id);
  }finally{
    fs.writeFileSync(localCfg,original);
    check('临时配置已还原',fs.readFileSync(localCfg,'utf8')===original);
  }
}else{
  console.log('  - 跳过冲突用例：本机无 local.json');
}

// 9. 本机私有名册：只在本机存在的设备由 devices.local.json 合并进来，不进仓库
const overlay = path.join(os.tmpdir(), `devices-local-${process.pid}.json`);
fs.writeFileSync(overlay, JSON.stringify({
  version: 'fixture',
  devices: [{
    id: 'fixture-local', display_name: '夹具私有设备', aliases: ['夹具私有'],
    endpoint: { ip: '203.0.113.7' },
    match: { ips: ['203.0.113.7'] },
  }],
}));
try {
  const r = json(run(['resolve', '夹具私有'], { AGENT_DEVICES_LOCAL: overlay }));
  check('本机私有名册参与解析', r && r.status === 'resolved' && r.device_id === 'fixture-local', r?.status);
  const absent = json(run(['resolve', '夹具私有'], { AGENT_DEVICES_LOCAL: path.join(os.tmpdir(), 'devices-local-not-here.json') }));
  check('私有名册不存在时不误解析', absent && absent.status === 'unknown', absent?.status);
  check('私有条目没有进仓库名册', !JSON.stringify(inv).includes('fixture-local'));
} finally {
  fs.rmSync(overlay, { force: true });
}

console.log(`\n结果: ${pass} 通过, ${fail} 失败`);
process.exit(fail?1:0);
