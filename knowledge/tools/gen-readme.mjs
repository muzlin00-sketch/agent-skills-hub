// Generated navigation reads knowledge metadata from index.json and skill frontmatter.
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
const KB=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const A=path.dirname(KB), C=path.join(KB,'知识库'), S=path.join(A,'skills');
const index=JSON.parse(fs.readFileSync(path.join(KB,'index.json'),'utf8'));
// 根映射：只取本机配置的 roots.<name>（各机器自己的目录）。仓库里不存任何一台机器的盘符台账。
const config=await (async()=>{try{return await import(require('node:url').pathToFileURL(path.join(A,'tools','lib','config.mjs')).href)}catch{return null}})();
const rootOf=name=>config?config.resolveRoot(name,{silent:true}):null;
const categories={通用类:'技能与知识维护、记忆分层、agent工具和分发方法',运维类:'工具接入、环境配置与显存预算',内容制作类:'图片、视频、语音、叙事、3D与抠像'};
// role=history 有两种来源，标签分开写：kind=log 是过程记录（当时的审查原文、交接与决策记录），
// 其余是内容已不适用于当下的历史归档。两者都不作当前指令，但混用一个标签会让过程记录被误读成「过时、不准」。
const historyLabels={general:'历史归档：不能直接当作当前操作指令',log:'过程记录：历史原文与决策依据，不作当前操作指令'};
const roles={navigation:'领域导航：先从这里选路线',current:'维护规范与当前流程',reference:'详细参考：按任务读取',project:'项目资料指针：只适用于对应项目'};
const relative=(target,base)=>path.relative(base,target).split(path.sep).join('/');
const cell=x=>String(x??'').replaceAll('|','\\|').replace(/[\r\n]+/g,' ');
export function resolveTarget(p){if(!p.startsWith('external://'))return path.join(A,p);const x=p.slice(11),i=x.indexOf('/');const base=rootOf(x.slice(0,i));return base?path.join(base,x.slice(i+1)):null;}
function rows(items,dir){return items.slice().sort((a,b)=>a.domain.localeCompare(b.domain)||a.id.localeCompare(b.id)).map(x=>{
 const target=resolveTarget(x.path), exists=target&&fs.existsSync(target);
 const name=cell(x.title), title=x.path.startsWith('external://')||!exists?name:`[${name}](<${relative(target,dir)}>)`;
 const location=x.path.startsWith('external://')?x.path:relative(target,dir);
 return `| ${title} | ${cell(x.summary)} | \`${cell(location)}\` | ${x.authority} / ${x.status} · ${x.updated} | \`${x.id}\` |`;
}).join('\n');}
for(const cat of Object.keys(categories)){
 const dir=path.join(C,cat);fs.mkdirSync(dir,{recursive:true});const all=index.items.filter(x=>x.category===cat);
 const historyItems=all.filter(x=>x.role==='history'&&!['archived','superseded'].includes(x.status));
 const historyGroups=['general','log'].map(src=>{const items=historyItems.filter(x=>((x.kind==='log')?'log':'general')===src);return items.length?`## ${historyLabels[src]}\n\n| 文档名 | 简述 / 何时读 | 位置（相对本目录） | 权威 / 状态 · 更新 | id |\n|---|---|---|---|---|\n${rows(items,dir)}`:'';});
 const groups=Object.entries(roles).map(([role,label])=>{const items=all.filter(x=>(x.role||'reference')===role&&!['archived','superseded'].includes(x.status));return items.length?`## ${label}\n\n| 文档名 | 简述 / 何时读 | 位置（相对本目录） | 权威 / 状态 · 更新 | id |\n|---|---|---|---|---|\n${rows(items,dir)}`:'';}).concat(historyGroups).filter(Boolean);
 const retired=all.filter(x=>['archived','superseded'].includes(x.status));
 if(retired.length)groups.push(`## 已替代或归档条目（仅追溯）\n\n| 文档名 | 简述 / 何时读 | 旧位置 | 权威 / 状态 · 更新 | id |\n|---|---|---|---|---|\n${rows(retired,dir)}`);
 fs.writeFileSync(path.join(dir,'README.md'),`# ${cat}\n\n${categories[cat]}。\n\n[返回总目录](../README.md) · [机器索引](../../index.json) · [技能目录](../../../skills/README.md)\n\n> 自动生成，请修改 index.json 后重新运行生成器。库内位置相对本目录；external:// 不是浏览器链接，按本机配置里的 roots.* 解析后读取（缺键即这台机器没有那份资料）。历史归档和项目资料不自动成为全局规则。\n\n${groups.join('\n\n')}\n`,'utf8');
}
const skills=[];const privateSkills=[];
for(const ent of fs.readdirSync(S,{withFileTypes:true})){
 if(!ent.isDirectory())continue;const md=path.join(S,ent.name,'SKILL.md');if(!fs.existsSync(md))continue;
 const text=fs.readFileSync(md,'utf8');const front=text.match(/^---\r?\n([\s\S]*?)\r?\n---/);if(!front)throw Error(`Missing frontmatter: ${md}`);
 // 单行 `key: 值`，或块标量 `key: >` / `key: |` 后接缩进续行（多行 YAML 描述很常见，
 // 只认单行会把 `>` 当成描述本身，目录里显示成一个箭头）。
 const value=key=>{
  const lines=front[1].split(/\r?\n/);
  const i=lines.findIndex(l=>new RegExp(`^${key}:`).test(l));
  if(i<0)return '';
  const inline=lines[i].replace(new RegExp(`^${key}:\\s*`),'').trim();
  if(!/^[>|][+-]?$/.test(inline))return inline.replace(/^['"]|['"]$/g,'');
  const body=[];
  for(const l of lines.slice(i+1)){
   if(!/^\s+\S/.test(l))break;
   body.push(l.trim());
  }
  return body.join('');
 };
 // metadata 是缩进块（`metadata:` 下一级的 requires / visibility …）：只在块内找同名字段，
 // 遇到回到顶格的行就停；正文里出现的同名字符串不会被误当成元数据。
 const metaValue=key=>{
  const lines=front[1].split(/\r?\n/);
  const start=lines.findIndex(l=>/^metadata:\s*$/.test(l));
  if(start<0)return '';
  for(const l of lines.slice(start+1)){
   if(!/^\s/.test(l))break;
   const [k,...rest]=l.trim().split(':');
   if(k===key)return rest.join(':').trim().replace(/^['"]|['"]$/g,'');
  }
  return '';
 };
 const yaml=path.join(S,ent.name,'agents/openai.yaml');const ui=fs.existsSync(yaml)?fs.readFileSync(yaml,'utf8'):'';
 const display=(ui.match(/^\s*display_name:\s*["']?([^"'\r\n]+)/m)?.[1]||ent.name).trim();
 // 过滤依据：SKILL.md frontmatter 的 `metadata.visibility: private` 是声明式私有标记
 // （环境归属口径见 knowledge/知识库/通用类/知识库维护规范.md）。
 // 私有技能只属于某台机器、不同步给其他开发机，因此不写进会同步的 skills/README.md；
 // 新增私有技能只需在自己的 SKILL.md 里标 private，不必在生成器或排除清单里加名字。
 if(metaValue('visibility')==='private'){privateSkills.push(ent.name);continue;}
 skills.push({id:ent.name,title:display,summary:value('description'),path:`${ent.name}/SKILL.md`});
}
fs.writeFileSync(path.join(S,'README.md'),`# 共享技能目录\n\n> 自动从各技能 SKILL.md 与 agents/openai.yaml 生成；名称、简介修改源文件后运行知识库生成器。\n\n技能是即时流程；详细知识查[知识库](../knowledge/知识库/README.md)。新建/更新技能先读[技能编写规范](./skill-authoring/SKILL.md)，首次使用先读[共享规则](../AGENTS.md)。共 ${skills.length} 项（只列共享技能：SKILL.md 标了 \`metadata.visibility: private\` 的本机私有技能不写入本目录）。\n\n| 技能名 | 标识符 | 用途 / 触发条件 | 入口位置 |\n|---|---|---|---|\n${skills.sort((a,b)=>a.id.localeCompare(b.id)).map(x=>`| [${cell(x.title)}](<${x.path}>) | \`${x.id}\` | ${cell(x.summary)} | \`${x.path}\` |`).join('\n')}\n`,'utf8');
const shortcuts=`## 按任务直达\n\n| 任务 | 先读 | 需要细节时 |\n|---|---|---|\n| 创建或整理技能 | [技能编写入口](../../skills/skill-authoring/SKILL.md) | [存放规范](./通用类/技能编写与存放规范.md) |\n| 找 TTS 接口参数 | [API 参数与诊断](./内容制作类/IndexTTS2-API参数与诊断.md) | [执行技能](../../skills/voice-direction/SKILL.md) |\n| 调配音情绪 | [情绪调色表](./内容制作类/情绪调色表.md) | [语境配方库](./内容制作类/语境配方库.md) |\n| 了解本机配置 | [本机配置与工具路径](./运维类/本机配置与工具路径.md) | [共享工具目录](./运维类/共享工具目录.md) |\n| 找旧项目规范 | [内容制作类项目指针](./内容制作类/README.md) | 本机配置的 \`roots.<name>\`，按 root + 相对路径定位 |\n\n`;
const start=`## 新 agent 的最短阅读路线\n\n1. 先读[共享规则](../../AGENTS.md)，确认技能、知识与项目记录的边界。\n2. 要执行任务，先选[技能目录](../../skills/README.md)；需要完整说明，再选下方知识分类。\n3. 分类内先读领域导航/当前规范，详细参考按需读；历史归档只用于追溯。\n4. 找项目规范时读取对应 external 指针，并用本机配置的 \`roots.<name>\` 解析，不扩大操作授权。\n\n| 分类 | 简述 | 目录位置 | 条目数 |\n|---|---|---|---|\n${Object.entries(categories).map(([c,desc])=>`| [${c}](./${c}/README.md) | ${desc} | \`${c}/README.md\` | ${index.items.filter(x=>x.category===c).length} |`).join('\n')}`;
fs.writeFileSync(path.join(C,'README.md'),`# 共享知识库\n\n> 由 index.json 自动生成。共 ${index.items.length} 条；名称、简述、路径、角色、状态和更新日期都在索引中维护。\n\n${shortcuts}${start}\n\n[机器索引](../index.json) · [知识库维护规范](./通用类/知识库维护规范.md) · [记忆分层](./通用类/记忆分层与资料边界.md)\n\n权威：canonical 为基准，implementation 跟版本，process 仅过程背景。status=active 表示条目保留可查，不代表历史内容已复测；role=history 明确标识历史资料。\n`,'utf8');
fs.writeFileSync(path.join(KB,'README.md'),`# 共享知识与技能入口\n\n[首次使用与中文分类总目录](./知识库/README.md) · [技能总目录](../skills/README.md) · [共享规则](../AGENTS.md)\n\n机器检索读[index.json](./index.json)：id、title、summary、category、domain、role、path、authority、status、updated。库内path相对 ~/.agents；external:// 通过本机配置的 roots.<name> 解析。\n\n新增或修改资料后，从任意工作目录执行：\n\n\`\`\`powershell\nnode "$env:USERPROFILE/.agents/knowledge/tools/gen-readme.mjs"\nnode "$env:USERPROFILE/.agents/knowledge/tools/check.mjs"\n\`\`\`\n\n共 ${index.items.length} 条资料、${skills.length} 个共享技能。项目原文仍留项目，不会被 external 指针带入共享备份。\n`,'utf8');
console.log(`Generated ${index.items.length} knowledge entries, ${skills.length} shared skills (${privateSkills.length} private skipped), ${Object.keys(categories).length} categories`);
