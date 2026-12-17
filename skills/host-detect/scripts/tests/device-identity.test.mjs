#!/usr/bin/env node
// 设备识别回归：复现 2026-11-30 事故（助手连续 5 次认错机器），断言机制能挡住。
// 完全使用测试内临时隔离的合成夹具名册（不依赖仓库里是否存在 knowledge/infrastructure/devices.json，
// 也不读本机 ~/.agents 下的任何真实名册或 local.json），因此可在任意机器、无私有数据时全绿。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {execFileSync} from 'node:child_process';

const here=path.dirname(fileURLToPath(import.meta.url));

let pass=0,fail=0;
function check(name,ok,detail){
  if(ok){pass++;console.log(`  ✓ ${name}`);}
  else{fail++;console.log(`  ✗ ${name}${detail?` — ${detail}`:''}`);}
}
function readJson(f){try{return JSON.parse(fs.readFileSync(f,'utf8'));}catch{return null;}}

// ── 临时隔离夹具：<box>/repo/knowledge/infrastructure/devices.json 是合成名册，
//    <box>/repo/skills/host-detect/scripts 下是脚本副本（按同样四级上溯能读到夹具名册），
//    <box>/home 充当隔离 HOME，私有名册由 AGENT_DEVICES_LOCAL 指向夹具文件。 ──
const box=fs.mkdtempSync(path.join(os.tmpdir(),'device-identity-test-'));
const HUB_ROOT=path.resolve(here,'..','..','..','..');

const FIXTURE_DEVICES={
  version:'fixture-1',
  known_not:[],
  devices:[
    {
      id:'dev-host',
      display_name:'开发主机',
      aliases:['devhost','团队共享机','音色库主机'],
      os:'Windows',
      endpoint:{ip:'198.51.100.10',ssh_user:'devuser',ssh_alias:'devhost',ssh_port:22},
      match:{ips:['198.51.100.10'],macs:[],hostnames:[]},
      description:'夹具开发主机',
    },
    {
      id:'compute-1',
      display_name:'远程推理节点1',
      aliases:['compute-alias'],
      os:'Linux',
      endpoint:{ip:'198.51.100.20',ssh_user:'compute',ssh_alias:'compute1',ssh_port:22},
      match:{ips:['198.51.100.20'],macs:[],hostnames:[]},
      description:'夹具远程推理节点',
    },
  ],
};
const FIXTURE_LOCAL_INVENTORY=path.join(box,'devices.local.json');
fs.writeFileSync(FIXTURE_LOCAL_INVENTORY,JSON.stringify({
  version:'fixture',
  devices:[{
    id:'fixture-local',display_name:'夹具私有设备',aliases:['夹具私有'],
    endpoint:{ip:'203.0.113.7'},
    match:{ips:['203.0.113.7']},
  }],
},null,2));

function makeRepo(root,devices){
  const kb=path.join(root,'knowledge','infrastructure');
  fs.mkdirSync(kb,{recursive:true});
  fs.writeFileSync(path.join(kb,'devices.json'),JSON.stringify(devices,null,2));
  const scripts=path.join(root,'skills','host-detect','scripts');
  fs.mkdirSync(scripts,{recursive:true});
  for(const f of ['hostctl.mjs','detect_host.mjs']) fs.copyFileSync(path.join(here,'..',f),path.join(scripts,f));
  // hostctl 的项目内核候选会找仓库根 tools/lib；有就拷过去，没有也不影响设备名册用例
  const lib=path.join(root,'tools','lib');
  fs.mkdirSync(lib,{recursive:true});
  for(const f of ['config.mjs','project-root.mjs','tool-paths.mjs']){
    const src=path.join(HUB_ROOT,'tools','lib',f);
    if(fs.existsSync(src)) fs.copyFileSync(src,path.join(lib,f));
  }
  return path.join(scripts,'hostctl.mjs');
}

const fakeHome=path.join(box,'home');
fs.mkdirSync(path.join(fakeHome,'.agents','config'),{recursive:true});
const REPO=path.join(box,'repo');
const HOSTCTL=makeRepo(REPO,FIXTURE_DEVICES);
const BASE_ENV={HOME:fakeHome,USERPROFILE:fakeHome,AGENT_DEVICES_LOCAL:FIXTURE_LOCAL_INVENTORY};

function run(args,env={},binary=HOSTCTL){
  try{
    const out=execFileSync(process.execPath,[binary,...args,'--json'],
      {encoding:'utf8',stdio:['ignore','pipe','pipe'],env:{...process.env,...BASE_ENV,...env}});
    return {code:0,stdout:out,stderr:''};
  }catch(e){
    return {code:e.status??1,stdout:e.stdout||'',stderr:e.stderr||''};
  }
}
function json(res){try{return JSON.parse(res.stdout);}catch{return null;}}

try{
  console.log('设备识别回归（临时夹具）');

  // 1. 夹具名册存在且结构完整
  const inv=readJson(path.join(REPO,'knowledge','infrastructure','devices.json'));
  check('夹具设备名册存在',!!inv);
  if(inv){
    const ids=inv.devices.map(d=>d.id);
    check('设备 id 唯一',ids.length===new Set(ids).size);
    check('每台设备有 endpoint.ip',inv.devices.every(d=>d.endpoint?.ip));
    check('每台设备有可识别规则',inv.devices.every(d=>{
      const m=d.match||{};
      return (m.ips||[]).length+(m.macs||[]).length+(m.hostnames||[]).length>0;
    }));
  }

  // 2. 事故复现：别名不能被误判为开发主机
  const computeAlias=json(run(['resolve','compute-alias']));
  check('resolve("compute-alias") 不会误指向开发主机',
    !(computeAlias&&computeAlias.status==='resolved'&&computeAlias.device_id==='dev-host'),
    computeAlias?`得到 ${computeAlias.status}/${computeAlias.device_id||'-'}`:'解析失败');
  check('resolve("compute-alias") 指向已登记的远程推理节点',
    computeAlias&&computeAlias.status==='resolved'&&computeAlias.device_id==='compute-1',
    computeAlias?`得到 ${computeAlias.status}/${computeAlias.device_id||'-'}`:'解析失败');

  // 3. 开发主机能按名称解析出正确端点与账号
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

  // 6. hostctl doctor 在干净夹具下无 error（本机身份未登记只降级为 warn）
  const doc=run(['doctor']);
  const docJ=json(doc);
  const errs=(docJ?.issues||[]).filter(i=>i.level==='error').map(i=>i.msg);
  check('hostctl doctor 无 error 级问题',!!docJ&&errs.length===0,errs.join('; ')||`exit=${doc.code}`);

  // 7. 本机身份可判定（未登记时降级，不算失败）
  const selfJ=json(run(['self']));
  check('self 能返回设备身份对象',!!selfJ);
  if(selfJ){
    check('self 状态不是 conflict',selfJ.status!=='conflict',selfJ.status);
    console.log(`    本机: ${selfJ.display_name||'未登记'} (${selfJ.device_id||'?'}) status=${selfJ.status}`);
  }

  // 8. 结构冲突：重复 id / 别名冲突必须被 doctor 报为 error，而不是静默取第一个
  const conflictRepo=path.join(box,'conflict-repo');
  const conflictHostctl=makeRepo(conflictRepo,{
    version:'fixture-conflict',
    devices:[
      {...FIXTURE_DEVICES.devices[0]},
      {...FIXTURE_DEVICES.devices[0],display_name:'开发主机2',aliases:['团队共享机']},
    ],
  });
  const conflictJ=json(run(['doctor'],{AGENT_DEVICES_LOCAL:path.join(box,'no-local.json')},conflictHostctl));
  const conflictErrs=(conflictJ?.issues||[]).filter(i=>i.level==='error').map(i=>i.msg);
  check('重复 id/别名冲突被 doctor 报为 error',conflictErrs.length>0,conflictErrs.join('; ').slice(0,200));

  // 9. 本机私有名册：只在本机存在，由 AGENT_DEVICES_LOCAL 合并，不进仓库
  const r=json(run(['resolve','夹具私有'],{AGENT_DEVICES_LOCAL:FIXTURE_LOCAL_INVENTORY}));
  check('本机私有名册参与解析',r&&r.status==='resolved'&&r.device_id==='fixture-local',r?.status);
  const absent=json(run(['resolve','夹具私有'],{AGENT_DEVICES_LOCAL:path.join(box,'not-here.json')}));
  check('私有名册不存在时不误解析',absent&&absent.status==='unknown',absent?.status);
  check('私有条目没有进夹具仓库名册',!JSON.stringify(inv).includes('fixture-local'));
}finally{
  fs.rmSync(box,{recursive:true,force:true});
}

console.log(`\n结果: ${pass} 通过, ${fail} 失败`);
process.exit(fail?1:0);
