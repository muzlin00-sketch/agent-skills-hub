#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {isPrivateSkill,classifySkill,classificationProblems,isGitignored,duplicateFrontmatterKeys} from './lib/skill-classify.mjs';
import * as cfgSync from './lib/config.mjs';
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const argv=process.argv.slice(2);
if(argv.includes('--help')||argv.includes('-h')){
 console.log('用法: node tools/check-system.mjs [--json]');
 console.log('  校验技能目录发现、frontmatter scope、中文元数据三字段、修订记录残留、技能与知识索引互指、工具登记闭合、入口维护脚本存在、生成产物不含私有技能名、git 跟踪清单无代码残留物；不合格退出 1。');
 process.exit(0);
}
const unknown=argv.filter(a=>a.startsWith('-')&&a!=='--json');
if(unknown.length){console.error(`未知参数: ${unknown.join(', ')}（用 --help 查看用法）`);process.exit(1);}
const errors=[];
const warnings=[];
const BACKTICK_TERM=/`([a-z][a-z0-9]*(?:-[a-z0-9]+)+)`/g;
// 判定「这个反引号词是在说某个技能」要两个条件同时成立：不在豁免形态里，且紧邻身份限定词。
const NOT_A_SKILL=/^(?:light|medium|dark)-[a-z]+$|^h\d-h\d$|^[a-z]+-cli$/;
const REF_BEFORE=/(?:技能|加载|使用|调用|见)$/;
const REF_AFTER=/^(?:\s?技能|\s?skill)/;
// 技能名后面紧跟文件后缀，说明它指的是「本仓某个技能目录里的文件」（如 references/frontend-design.md），
// 不是跨技能调用；这类形态先摘掉，避免把文件名误判成技能名。
const PATHLIKE_REF=/(?:^|[^.\w/-])[a-z][a-z0-9-]*\/[\w./-]*\.(?:md|jsx?|tsx?|json|ya?ml|py|sh|html|css)\b/g;
// 技能正文禁止「修订记录」段落：变更缘由写 git 提交说明，不在技能文末追加修订记录
// （见 knowledge/知识库/通用类/技能编写与存放规范.md「更新检查」第 6 条）。只认**作为标题的行**
// （`## 修订记录` / `修订记录：`）；正文里提到「修订记录」这个词——规则名、文档名、指向别处的
// 记录——属于正常引用，全文 substring 匹配会误伤（技能正文里就有这种句子）。
const REVISION_HEADING=/^\s{0,3}#{1,6}\s*修订记录|^\s*修订记录\s*[:：]/;
// agents/openai.yaml 的 interface: 段：列表名、一句话简介、默认提示词三项缺一不可且都要中文化
// （见 skills/skill-authoring/SKILL.md「命名与元数据」）。
const INTERFACE_FIELDS=['display_name','short_description','default_prompt'];

// 去掉 YAML 标量的引号与行尾注释；`>`/`|` 块标量的续行由调用方拼接后同样走这里。
function cleanYamlScalar(raw){
 const s=String(raw??'').trim();
 if(!s)return '';
 const q=s[0];
 if(q==='"'||q==="'"){
  const end=s.indexOf(q,1);
  return end>0?s.slice(1,end):s.slice(1);
 }
 const ci=s.indexOf(' #');
 return (ci<0?s:s.slice(0,ci)).trim();
}
// 读 agents/openai.yaml 的 interface: 段顶层字段。只认该段：正文里同名串不会被当成元数据。
function readInterfaceFields(text){
 const out={};
 const lines=String(text).replace(/^\uFEFF/,'').replace(/\r\n?/g,'\n').split('\n');
 const start=lines.findIndex(l=>/^interface:\s*(?:#.*)?$/.test(l));
 if(start<0)return out;
 for(let i=start+1;i<lines.length;i++){
  const l=lines[i];
  if(l.trim()&&!/^\s/.test(l))break; // 回到顶格 = interface 段结束
  const m=/^\s+([A-Za-z0-9_-]+):\s*(.*)$/.exec(l);
  if(!m)continue;
  const key=m[1],inline=m[2].trim();
  if(/^[>|][+-]?$/.test(inline)||inline===''){
   const body=[];
   for(const n of lines.slice(i+1)){
    if(!/^\s{3,}\S/.test(n))break; // 更深缩进的续行
    body.push(n.trim());
   }
   out[key]=body.join(' ');
   continue;
  }
  out[key]=cleanYamlScalar(inline);
 }
 return out;
}
// 只读遍历工作区（跳过 .git 与 node_modules），返回仓库相对路径（正斜杠），用来找代码残留物。
function walkFiles(dir){
 const out=[];
 const walk=(d)=>{
  for(const e of fs.readdirSync(d,{withFileTypes:true})){
   if(e.name==='.git'||e.name==='node_modules')continue;
   const p=path.join(d,e.name);
   if(e.isDirectory())walk(p);
   else if(e.isFile())out.push(path.relative(root,p).split(path.sep).join('/'));
  }
 };
 walk(dir);
 return out;
}
// gen-readme.mjs 的产物：技能总目录、知识库入口与各级分类目录 README。
// 只认这些生成文件（tools/README.md 与仓库根 README.md 是手工维护，不在此列）。
function generatedReadmes(){
 const out=[path.join(root,'skills','README.md'),path.join(root,'knowledge','README.md')];
 const kbDocs=path.join(root,'knowledge','知识库');
 if(fs.existsSync(kbDocs)){
  const walk=(d)=>{for(const e of fs.readdirSync(d,{withFileTypes:true})){const p=path.join(d,e.name);if(e.isDirectory())walk(p);else if(/^README\.md$/i.test(e.name))out.push(p);}};
  walk(kbDocs);
 }
 return out.filter(p=>fs.existsSync(p));
}
// 缺文件/坏 JSON 都要给出可读错误，不能抛原始堆栈（否则 CI 只看到 Node 崩溃，看不到哪一项不合格）。
let registry=null;
const registryFile=path.join(root,'registry.json');
// 2026-11-24：白名单/黑名单那套「外部来源策略」（registry.json 的 skills 名单）
// 随「两台开发机都是生产侧、没有筛选环节」的口径一并取消，本文件不再要求它存在；
// 若仓库里仍留着这份文件，则照样做格式校验（保留旧约束，不静默放过坏 JSON）。
if(fs.existsSync(registryFile)){
 try{registry=JSON.parse(fs.readFileSync(registryFile,'utf8'));}
 catch(e){errors.push(`registry.json 不是合法 JSON：${e.message}`);}
}
// 技能是否属于【共享仓库】：未跟踪 = 本机私有技能（在 .gitignore 里），不参与共享资产校验。
//
// 这里刻意不维护「私人技能名清单」：清单会随私人项目增加而漏，而且每加一个就要改一次守卫代码
// （同 privacy.project-* 的教训——base64 藏名字既不可扩展也不是真安全）。git 的跟踪状态就是
// 权威来源：进了仓库才算共享资产，没进仓库的技能不该被要求出现在别人机器上。
// git 不可用时退回「全当共享」——宁可多报，不可漏报。
const trackedSkillDirs=(()=>{
  try{
    const r=spawnSync('git',['-C',root,'ls-files','-z','--','skills/'],{encoding:'utf8',maxBuffer:64*1024*1024});
    if(r.status!==0)return null;
    return new Set(r.stdout.split('\0').filter(Boolean).map(p=>p.split('/')[1]));
  }catch{return null;}
})();
const isSharedSkill=(name)=>trackedSkillDirs===null||trackedSkillDirs.has(name);
const skillsDir=path.join(root,'skills');
if(!fs.existsSync(skillsDir))errors.push('缺少 skills 目录');
const names=fs.existsSync(skillsDir)
 ?fs.readdirSync(skillsDir,{withFileTypes:true}).filter(e=>e.isDirectory()&&fs.existsSync(path.join(skillsDir,e.name,'SKILL.md'))).map(e=>e.name).sort()
 :[];
if(registry&&registry.skills)errors.push('禁止平行手维护技能名单，使用skills目录发现');
if(names.includes('opencode-delegation'))errors.push('退役技能被复活');
if(new Set(names).size!==names.length)errors.push('技能名重复');
// 技能 scope 的合法取值只在 scripts/lib/skills-core.mjs 定义一份（SCOPES），这里读它而不是
// 抄第二份枚举：两处各写一份，改口径时必然漂移——这正是本轮要消除的「规范改了守卫没跟上」。
let SCOPES=null,readScope=null;
try{
 const core=await import(pathToFileURL(path.join(root,'scripts','lib','skills-core.mjs')).href);
 SCOPES=core.SCOPES;readScope=core.readScope;
}catch(e){errors.push(`无法加载技能 scope 单一真源 scripts/lib/skills-core.mjs：${e.message}`);}
const privateNames=[];
for(const name of names){
 if(!/^[a-z0-9][a-z0-9-]*$/.test(name)){errors.push(`非法技能名 ${name}`);continue;}
 const p=path.join(root,'skills',name,'SKILL.md');
 if(!fs.existsSync(p)){errors.push(`缺少技能 ${name}`);continue;}
 const text=fs.readFileSync(p,'utf8');
 const declared=text.match(/^name:\s*["']?([^\s"']+)/m)?.[1];
 if(declared!==name)errors.push(`技能标识不一致 ${name}`);
 if(!/description:[\s\S]*?[\u3400-\u9fff]/.test(text.split('---')[1]||''))errors.push(`技能缺中文描述 ${name}`);
 // frontmatter 重复键：不同解析器给出不同答案（覆盖/报错/取首个），同一技能的归属会随工具而变。
 for(const dup of duplicateFrontmatterKeys(text))errors.push(`技能 ${name} 的 frontmatter 重复键 ${dup}（同一键写了两次，解析结果取决于工具）`);
 // frontmatter scope 必填且取值合法：bootstrap-skills.mjs 按它决定装到哪类机器，
 // 未标或写错不会当场报错，只会让技能在某一类机器上静默多装/漏装。
 if(SCOPES&&readScope){
  const scope=readScope(path.join(root,'skills',name));
  if(!scope)errors.push(`技能缺 scope ${name}（frontmatter 必须标 scope: ${SCOPES.join(' / ')}，判据见 knowledge/知识库/通用类/技能编写与存放规范.md）`);
  else if(!SCOPES.includes(scope))errors.push(`技能 scope 非法 ${name} -> ${scope}（合法值：${SCOPES.join(' / ')}）`);
 }
 // 正文不得有「修订记录」段落标题（变更缘由写 git 提交说明）。
 // 围栏代码块里的同名行是示例（可能正在演示「禁止的写法」），不是真实段落标题，跳过。
 let inFence=false;
 for(const [i,line] of text.split(/\r?\n/).entries()){
  if(/^\s{0,3}(?:```|~~~)/.test(line)){inFence=!inFence;continue;}
  if(!inFence&&REVISION_HEADING.test(line))errors.push(`技能正文出现修订记录段落 ${name}/SKILL.md:${i+1}：${line.trim()}（变更缘由写 git 提交说明，不在技能文末留修订记录）`);
 }
 // 分类信号的唯一来源是本机配置；读不到就当没有（不硬编码任何项目名）。
 const CLASSIFY_SIGNALS=(()=>{const g=(k)=>{try{return cfgSync.getConfig(k,{silent:true})}catch{return null}};
  const L=(k)=>Array.isArray(g(k))?g(k).filter(x=>typeof x==='string'&&x.trim()):[];
  return {projectNames:L('privacy.project-names'),projectDomains:L('privacy.project-domains'),
   privateHosts:L('privacy.online-hosts'),privateSkills:L('privacy.private-skills'),
   workProjectNames:L('work.project-names'),workSkills:L('work.private-skills')};})();
 // 私有标记决定该技能进不进生成产物（gen-readme.mjs 按它过滤）；这里动态收集，
 // 不维护敏感技能名单——名单本身就是泄漏面，且必然与 SKILL.md 漂移。
 if(isPrivateSkill(text))privateNames.push(name);
 // 分类一致性：判据与 skill-governance audit 共用 tools/lib/skill-classify.mjs，
 // 不再各写一份。项目专属技能必须同时满足「正文含项目信号 / 标 private / 被 .gitignore 排除」，
 // 三缺一就是分叉的来源（2026-12-01 两台机器各治理一遍正是栽在这里）。
 {
  const cls=classifySkill({text,name,signals:CLASSIFY_SIGNALS});
  const ignored=isGitignored(root,name);
  const ownScope=readScope?readScope(path.join(root,'skills',name)):'';
  for(const p of classificationProblems({category:cls.category,scope:ownScope,visibility:isPrivateSkill(text)?'private':'shared',ignored,name})){
   errors.push(p);
  }
 }
 // agents/openai.yaml 决定各 agent 列表里的显示名、一句话简介与默认提示词；
 // SKILL.md 有中文描述不代表元数据里也有。三项缺一不可且都含中文。
 const yaml=path.join(root,'skills',name,'agents','openai.yaml');
 if(!fs.existsSync(yaml))errors.push(`缺少技能元数据 ${name}/agents/openai.yaml`);
 else{
  const iface=readInterfaceFields(fs.readFileSync(yaml,'utf8'));
  for(const key of INTERFACE_FIELDS){
   const v=iface[key];
   if(!v)errors.push(`技能元数据缺 ${key} ${name}`);
   else if(!/[\u3400-\u9fff]/.test(v))errors.push(`技能 ${key} 未中文化 ${name} -> ${v}`);
  }
 }
}
// 代码残留物（__pycache__、*.pyc、*.bak 等）可以留在工作区（.gitignore 已忽略），但绝不能被
// git 跟踪——否则会随仓库同步到所有机器。做法是遍历工作区找出残留物，再逐个确认跟踪状态：
// 没有残留物时完全不调用 git（干净的仓库不依赖 git 可执行文件），有残留时才问 git。
const RESIDUE_RULES=[
 {re:/(^|\/)__pycache__(\/|$)/,label:'__pycache__/'},
 {re:/\.py[co]$/i,label:'*.pyc / *.pyo'},
 {re:/\.bak$/i,label:'*.bak'},
 {re:/\.bak[-._][^/]*$/i,label:'*.bak-<日期> 备份（带时间戳的同类残留）'},
 {re:/\.orig$/i,label:'*.orig'},
 {re:/\.tmp$/i,label:'*.tmp'},
 {re:/(^|\/)\.DS_Store$/,label:'.DS_Store'},
 {re:/(^|\/)Thumbs\.db$/i,label:'Thumbs.db'},
 {re:/(^|\/)~\$[^/]*$/,label:'~$*'},
];
const residue=[];
for(const rel of walkFiles(root)){
 const hit=RESIDUE_RULES.find(r=>r.re.test(rel));
 if(hit)residue.push({rel,label:hit.label});
}
if(residue.length){
 let tracked=null;
 try{
  const r=spawnSync('git',['-C',root,'ls-files','-z'],{encoding:'utf8',windowsHide:true});
  if(r.status===0&&typeof r.stdout==='string')tracked=new Set(r.stdout.split('\0').filter(Boolean));
 }catch{/* 下面按「无法确认」处理 */ }
 // 花括号不能省：`if (A) for (...) if (B) push(); else warn();` 里 else 绑定的是内层 if (B)，
 // 于是「清单读到了、但该残留物没被跟踪」这种正常情况会掉进 else，报出「无法读取清单」的假警告。
 // 两种情况必须分开报：读不到清单是环境问题，读到了且没跟踪才是正常静默。
 if(tracked===null){
  warnings.push(`工作区有代码残留物（${residue.map(x=>x.rel).join('、')}），但无法读取 git 跟踪清单确认是否已入库：请在本机 Git 仓库内运行以便校验`);
 }else{
  for(const x of residue)if(tracked.has(x.rel))errors.push(`代码残留物被 git 跟踪：${x.rel}（${x.label} 只应留在工作区并被 .gitignore 忽略；已跟踪的用 git rm --cached 移出版本库）`);
 }
}
// 生成产物不得出现私有技能名：gen-readme.mjs 会按 metadata.visibility: private 过滤，但手改
// README 或生成器回归都可能把名字写回去，而生成 README 是要同步给其他机器的产物——写回去
// 等于告诉读目录的人「本机私有技能是共享技能」。
for(const priv of privateNames){
 const wordRe=new RegExp(`(^|[^a-z0-9-])${priv}([^a-z0-9-]|$)`);
 for(const f of generatedReadmes()){
  if(wordRe.test(fs.readFileSync(f,'utf8')))errors.push(`生成产物含私有技能 ${priv}：${path.relative(root,f).split(path.sep).join('/')}（该技能标了 metadata.visibility: private，只在本机存在；重跑 gen-readme.mjs，不要手改 README）`);
 }
}
// 入口维护脚本：2026-11-24 起由 scripts/link-agents.mjs（提示词入口）
// 与 scripts/bootstrap-skills.mjs（技能链接）承担，refresh-agent-links.* 已退役。
// 这里只查「入口脚本存在且是跨平台的 Node 实现」——它是唯一的，不再有 ps1/sh 两份。
for(const file of ['scripts/link-agents.mjs','scripts/bootstrap-skills.mjs','scripts/hub-maintenance.mjs']){
 const p=path.join(root,file);
 if(!fs.existsSync(p)){errors.push(`缺少入口维护脚本 ${file}`);continue;}
 const t=fs.readFileSync(p,'utf8');
 if(!t.includes('node:'))errors.push(`${file}看起来不是 Node 脚本（入口维护脚本应跨平台一份）`);
}
// 自动挂载依赖版本库内的钩子；缺文件或没接维护入口都应报错，不能静默失效。
const autoHooks=['post-merge','post-checkout','post-rewrite'];
for(const hook of ['pre-push',...autoHooks]){
 const hp=path.join(root,'.githooks',hook);
 if(!fs.existsSync(hp)){errors.push(`缺少 git 钩子 .githooks/${hook}`);continue;}
 if(autoHooks.includes(hook)){
  const t=fs.readFileSync(hp,'utf8');
  if(!t.includes('hub-maintenance.mjs reconcile'))errors.push(`自动钩子 .githooks/${hook} 未调用 hub-maintenance reconcile`);
 }
}
// PowerShell 脚本的三条硬约束。
//
// 背景：这个仓库的 Windows 机器都装了 PowerShell 7，规范是「一律 pwsh 7，不用
// powershell.exe 5.1」。5.1 读无 BOM 的文件会按系统 ANSI 代码页解释，中文乱码后
// 吞掉引号，整份脚本解析失败（实测同一批文件在 5.1 下 220+ 语法错误、pwsh 7 下 0）。
// 但「加 BOM」不该变成编码政策——它是给无法摆脱 5.1 的那几个入口兜底的，不是常态。
// 所以守卫查的是真正会导致故障的三件事：
{
  const walkPs1 = (dir, out = []) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.name === 'node_modules' || e.name === '.git') continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walkPs1(p, out);
      else if (e.name.endsWith('.ps1')) out.push(p);
    }
    return out;
  };
  const ps1Files = [];
  for (const dir of ['tools', 'skills', 'scripts']) {
    const abs = path.join(root, dir);
    if (fs.existsSync(abs)) walkPs1(abs, ps1Files);
  }
  // 允许显式降级到 5.1 的例外（提权宿主等），在文件里写 `# allow-powershell51` 即可豁免
  for (const file of ps1Files) {
    const rel = path.relative(root, file);
    const buf = fs.readFileSync(file);
    const text = buf.toString('utf8');
    const hasBom = buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;
    const exempt51 = text.includes('allow-powershell51');

    // 1) 主动用 powershell(.exe) 当解释器——这是最直接的故障源
    if (!exempt51 && /(^|\s)(powershell(\.exe)?)\s+(-NoProfile|-File|-Command|-ExecutionPolicy)/i.test(text)) {
      errors.push(`PowerShell 脚本在调用 5.1（${rel}）：Windows 一律用 pwsh 7；确需 5.1 兜底请在文件里注明 # allow-powershell51`);
    }

    // 2) 全角引号：撞上 5.1 时会把字符串的结束引号吃掉，从「显示乱码」升级成「整份解析失败」
    const fullWidthQuotes = [...text.matchAll(/[\u201c\u201d\u2018\u2019]/g)];
    if (fullWidthQuotes.length) {
      errors.push(`${rel} 含全角引号 ${fullWidthQuotes.length} 处：PowerShell 里一律用 ASCII 引号，全角引号在 5.1 下会吞掉结束引号`);
    }

    // 3) 含非 ASCII 却无 BOM 且可能被 5.1 读到
    if (!hasBom && /[^\x00-\x7f]/.test(text)) {
      errors.push(`${rel} 含非 ASCII 却无 UTF-8 BOM：若被 PowerShell 5.1 读到会解析失败（当前规范是 pwsh 7，加 BOM 或保证不被 5.1 调用）`);
    }
  }
}
const toolRegistry=path.join(root,'tools','registry.json');
let tools=0;
if(!fs.existsSync(toolRegistry))errors.push('缺少 tools/registry.json');
else{
 let r=null;
 try{r=JSON.parse(fs.readFileSync(toolRegistry,'utf8'));}
 catch(e){errors.push(`tools/registry.json 不是合法 JSON：${e.message}`);}
 if(r&&!Array.isArray(r.tools))errors.push('tools/registry.json 缺少 tools 数组');
 const ids=new Set();
 for(const tool of (r?.tools||[])){tools++;if(ids.has(tool.id))errors.push(`工具重复 ${tool.id}`);ids.add(tool.id);
 const p=path.resolve(root,tool.path);const rel=path.relative(root,p);
 if(rel.startsWith('..')||path.isAbsolute(rel)||!fs.existsSync(p))errors.push(`工具路径无效 ${tool.id}`);
 for(const s of tool.skills||[])if(!names.includes(s))errors.push(`工具引用未知技能 ${s}`);
 }
 // 反向闭合：tools/ 下每个可执行入口都必须显式登记为工具或测试骨架，
 // 否则新增文件会静默游离在注册表之外（本轮 check-links/run-checks 就曾这样漏登记）。
 // 递归包含 tools/tests/，让新增测试也不会被漏掉。
 //
 // 只扫【被 git 跟踪的文件】：.gitignore 里的本机私有工具（如 tools/ops/ 下的运维脚本）
 // 不进共享仓库，也就不该被要求登记进共享注册表。判据同 isSharedSkill——看跟踪状态，
 // 不维护「私有工具清单」。
 const trackedFiles=(()=>{
  try{
   const r=spawnSync('git',['-C',root,'ls-files','-z','--'],{encoding:'utf8',maxBuffer:64*1024*1024});
   if(r.status!==0)return null;
   return new Set(r.stdout.split('\0').filter(Boolean));
  }catch{return null;}
 })();
 const declared=new Set([...(r?.tools||[]).map(t=>t.path),...(r?.harnesses||[]).map(h=>h.path)]);
 const scan=(dir)=>{
  for(const f of fs.readdirSync(dir,{withFileTypes:true})){
   const p=path.join(dir,f.name);
   if(f.isDirectory()){scan(p);continue;}
   if(!f.isFile()||!f.name.endsWith('.mjs'))continue;
   const rel=path.relative(root,p).split(path.sep).join('/');
   if(trackedFiles&&!trackedFiles.has(rel))continue;
   if(!declared.has(rel))errors.push(`工具未登记 ${rel}（应加入 tools 或 harnesses）`);
  }
 };
 scan(path.join(root,'tools'));
 for(const h of (r?.harnesses||[])){
  const hp=path.resolve(root,h.path);
  if(!fs.existsSync(hp))errors.push(`测试骨架路径无效 ${h.id}`);
 }
 // 正向闭合：登记为测试骨架还不够，必须**真的被执行**。只有反向闭合时，
 // 「登记了但没人跑」的测试会一直显示完好——subagent-caller 的离线测试就这样断了很久，
 // run-checks 却一直 PASS，假绿比没有守卫更糟。
 // 判据取 run-checks.mjs 源码里出现过的 .mjs 路径字面量（不解析数组结构，改写法也不会误判）：
 // 只要求「跑一次」，不要求以什么形式跑。
 {
  const runner=path.join(root,'tools','run-checks.mjs');
  let runnerSrc='';
  try{runnerSrc=fs.readFileSync(runner,'utf8');}
  catch(e){errors.push(`读不到离线套件入口 tools/run-checks.mjs：${e.message}`);}
  if(runnerSrc){
   const invoked=new Set(runnerSrc.match(/[A-Za-z0-9_./-]+\.mjs/g)||[]);
   const normalized=new Set([...invoked].map(x=>x.replace(/^\.\//,'').split(path.sep).join('/')));
   for(const h of (r?.harnesses||[])){
    if(!h.path||h.path===path.relative(root,runner).split(path.sep).join('/'))continue;
    // 显式豁免：需要真实网络、GPU 或本机特定环境、不适合放进离线套件的测试，
    // 在注册表条目里写 `offline: false` 并说明原因，而不是让它们静默不被执行。
    if(h.offline===false)continue;
    if(!normalized.has(h.path))errors.push(`测试骨架未纳入离线套件：${h.path}（在 tools/run-checks.mjs 里没有被执行；不适合离线的请在 tools/registry.json 里标 offline: false 并写明原因）`);
   }
  }
 }
}
// 知识索引与技能目录必须互相可解析：索引指向的技能要存在，条目文件要存在。
const knowledgeIndex=path.join(root,'knowledge','index.json');
if(!fs.existsSync(knowledgeIndex))errors.push('缺少 knowledge/index.json');
else{
 let idx=null;
 try{idx=JSON.parse(fs.readFileSync(knowledgeIndex,'utf8'));}
 catch(e){errors.push(`knowledge/index.json 不是合法 JSON：${e.message}`);}
 // 条目表已并入 items（2026-11-12）；保留对旧 entries 的兼容校验，但不再要求它存在。
 if(idx&&!Array.isArray(idx.items))errors.push('knowledge/index.json 缺少 items 数组');
 for(const entry of (idx?.items||[])){
  for(const s of entry.related_skills||[]){
   if(names.includes(s)||!isSharedSkill(s))continue;
   errors.push(`知识条目引用未知技能 ${entry.id} -> ${s}`);
  }
  // 本地条目路径相对 agent 根；任务期该根是 ~/.agents（skills/knowledge/tools 都是指向本仓的链接），
  // 核对期按本仓根解析。external:// 是随索引备份的指针文本，落到别的盘上，本仓校验不追目标。
  if(String(entry.path||'').startsWith('external://'))continue;
  const kp=path.join(root,entry.path||'');
  // status=superseded 的条目是历史登记（正文已并入别处），文件本就不该在；继续要求文件存在
  // 只会逼人删条目，反而丢掉「这个入口曾经存在、由谁承接」的记录。
  const superseded=entry.status==='superseded';
  if(!superseded&&(!entry.path||!fs.existsSync(kp)))errors.push(`知识条目文件缺失 ${entry.id}`);
 }
 for(const entry of (idx?.entries||[])){
  for(const s of entry.skills||[]){
   if(names.includes(s)||!isSharedSkill(s))continue;
   errors.push(`知识条目引用未知技能 ${entry.id} -> ${s}`);
  }
  const kp=path.join(root,'knowledge',entry.path||'');
  if(!entry.path||!fs.existsSync(kp))errors.push(`知识条目文件缺失 ${entry.id}`);
 }
}
// 只检查技能与知识层中的显式本地Markdown链接；不读取配置或跟随网络链接。
function checkLinks(dir){
 if(!fs.existsSync(dir))return;
 for(const item of fs.readdirSync(dir,{withFileTypes:true})){
  if(['scripts','node_modules','.git'].includes(item.name))continue;
  const p=path.join(dir,item.name);
  if(item.isDirectory()){checkLinks(p);continue;}
  if(!item.name.endsWith('.md'))continue;
  // 只在「没有反引号的散文段」里找链接：反引号是代码/名字的引用记号，里面的 ](...) 多是 CLI 举例
  // 或前端属性写法，不是本地文件链接；不过滤会把它们全判成失效链接。
  const raw=fs.readFileSync(p,'utf8').replace(/```[\s\S]*?```/g,'');
  const text=raw.split(/`[^`\n]*`/).join(' ');
  for(const m of text.matchAll(/\]\((?:<([^>]+)>|([^\s)]+))\)/g)){
   const ref=(m[1]||m[2]).split('#')[0];
   if(!ref||/^[a-z][a-z0-9+.-]*:/i.test(ref)||ref.startsWith('/'))continue;
   const target=path.resolve(path.dirname(p),ref);
   if(!fs.existsSync(target))errors.push(`链接失效 ${path.relative(root,p)} -> ${ref}`);
  }
  // 反引号里的技能名：只有带「技能/加载/见/使用/调用/并入/退役」等身份限定词才当作技能引用校验，
  // 避免把模型名、CSS 类名、主机名等普通标识符误判成技能。
  // 反引号里的短横线词先过白名单：本仓技能名、已退役技能、以及「明显不是技能名」的三类形态
  // （CLI 名 `x-cli`、设计 token `light-gray`/`fill-container`、标签 `h1-h6`）。
  // 白名单之外才看身份限定词：限定词只能紧贴反引号（中间没有中文或标点），像
  // 「建议只使用 `h1-h6`」这种句子里的「使用」不算调用技能。
  const refText=raw.replace(PATHLIKE_REF,' ');
  for(const m of refText.matchAll(BACKTICK_TERM)){
   const name=m[1];
   if(names.includes(name)||!isSharedSkill(name))continue;
   if(NOT_A_SKILL.test(name))continue;
   const before=refText.slice(Math.max(0,m.index-4),m.index);
   const after=refText.slice(m.index+m[0].length,m.index+m[0].length+4);
   if(!REF_BEFORE.test(before)&&!REF_AFTER.test(after))continue;
   errors.push(`引用不存在的技能 ${path.relative(root,p)} -> ${name}`);
  }
 }
}
checkLinks(path.join(root,'knowledge'));
checkLinks(path.join(root,'skills'));

// 接入完整性：一台机器「装上了」不等于「接对了」。这几项漏了不会报错，只会在某个更远的
// 地方悄悄出错（裁剪不生效、外部资料全变成「不在本机」、提示词入口还指着旧文件），
// 所以在这里一次报出来。都是 warnings：仓库本身没问题，是这台机器还没配全。
let cfg = null;
try { cfg = await import(pathToFileURL(path.join(root, 'tools', 'lib', 'config.mjs')).href); } catch { /* 配置内核不可用时不阻塞 */ }
if (cfg) {
  const get = (key) => { try { return cfg.getConfig(key, {silent: true}); } catch { return null; } };
  const role = get('host.role');
  if (!role) {
    warnings.push('本机未设 host.role：技能按 scope 的裁剪不会生效（不是错，但换机器时容易多装或漏装）');
  } else if (String(role).toLowerCase() === 'unknown') {
    warnings.push(`host.role 仍是 ${role}：等于没认出来，技能裁剪不会生效`);
  }
  // roots.* 不再写死三个键名：注册表里 roots 域有几个键就查几个，
  // 新增存档根时这里不用跟进（否则又是一份会漂移的清单）。
  const missingRoots = [];
  try {
    const reg = cfg.loadRegistry();
    for (const def of reg.keys) {
      if (def.domain !== 'roots') continue;
      if (!get(def.key)) missingRoots.push(def.key.split('.').slice(1).join('.'));
    }
  } catch { /* 注册表读不到时由 validateRegistry 那条路报，这里不重复 */ }
  if (missingRoots.length) {
    warnings.push(`本机未配 roots.*：${missingRoots.join('、')}（对应的 external:// 资料都会显示「不在本机」，属于正常状态，但要看那些资料就得配上）`);
  }
  // 配了值不等于配对了：从别的机器抄来的盘符路径在本机根本不存在，
  // 而「有值就算已配置」会让它一路绿灯。判据与「为什么不查环境变量」见 config.mjs 的 validateLocalPaths。
  try {
    const localPaths = cfg.validateLocalPaths({silent: true});
    errors.push(...localPaths.errors);
    warnings.push(...localPaths.warnings);
  } catch (e) {
    warnings.push(`本机配置路径存在性检查没跑成：${e.message}`);
  }
  if (!get('paths.asset-repo')) {
    warnings.push('本机未配 paths.asset-repo：脚本只能靠 AGENT_ASSET_REPO 环境变量找仓库');
  }
}

console.log(JSON.stringify({ok:!errors.length,skills:names.length,tools,errors,warnings},null,2));
process.exitCode=errors.length?1:0;
