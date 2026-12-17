#!/usr/bin/env node
/**
 * 技能治理命令行：按统一判据（tools/lib/skill-classify.mjs）分类、审计、迁移、新建。
 *
 * 职责边界：本文件只做「取文件 + 调判据 + 执行文件动作 + 打印」，判断逻辑一律在内核里，
 * 保证 check-system 的守卫与本命令对同一个技能得出同一结论。
 *
 * 用法:
 *   node tools/skill-governance.mjs audit [--json]                       审计全部技能分类一致性
 *   node tools/skill-governance.mjs classify <技能名> [--json]            判定单个技能归属
 *   node tools/skill-governance.mjs apply <技能名> --project <项目名>      切成项目专属
 *   node tools/skill-governance.mjs new <技能名> --category <通用|本机|工作项目|私人项目> [--project <项目名>]
 */
import fs from 'node:fs';
import {spawnSync} from 'node:child_process';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {getConfig} from './lib/config.mjs';
import {
  classifySkill, classificationProblems, frontmatterValue,
  isGitignored, isPrivateSkill, metadataValue,
} from './lib/skill-classify.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const SKILLS = path.join(ROOT, 'skills');
const GITIGNORE = path.join(ROOT, '.gitignore');

const CJK = {通用: 'universal', 本机: 'personal', 工作项目: 'work', 私人项目: 'private', 项目: 'private'};

/** 私密信号只来自本机配置——这里不写死任何项目名。 */
function signals() {
  const list = (k) => {
    const v = getConfig(k);
    return Array.isArray(v) ? v.filter(x => typeof x === 'string' && x.trim()) : [];
  };
  return {
    // 禁止进共享仓库的信号
    projectNames: list('privacy.project-names'),
    projectDomains: list('privacy.project-domains'),
    privateHosts: list('privacy.online-hosts'),
    privateSkills: list('privacy.private-skills'),
    // 允许进共享仓库的信号（工作项目）
    workProjectNames: list('work.project-names'),
    workSkills: list('work.private-skills'),
  };
}

function skillNames() {
  return fs.readdirSync(SKILLS, {withFileTypes: true})
    .filter(d => d.isDirectory() && fs.existsSync(path.join(SKILLS, d.name, 'SKILL.md')))
    .map(d => d.name)
    .sort();
}

function inspect(name, sig) {
  const file = path.join(SKILLS, name, 'SKILL.md');
  if (!fs.existsSync(file)) return {name, category: null, problems: [`技能不存在：skills/${name}/SKILL.md`], reasons: []};
  const text = fs.readFileSync(file, 'utf8');
  const {scope, category, reasons} = classifySkill({text, name, signals: sig});
  const visibility = isPrivateSkill(text) ? 'private' : 'shared';
  const ignored = isGitignored(ROOT, name);
  const problems = classificationProblems({category, scope, visibility, ignored, name});
  return {name, category, scope, visibility, gitignored: ignored, reasons, problems};
}

function ensurePrivate(name) {
  const file = path.join(SKILLS, name, 'SKILL.md');
  let s = fs.readFileSync(file, 'utf8');
  if (/^scope:.*$/m.test(s)) s = s.replace(/^scope:.*$/m, 'scope: personal');
  else s = s.replace(/^name:.*$/m, `$& \nscope: personal`.replace(' \n', '\n'));
  if (/^metadata:/m.test(s)) {
    if (!/^\s+visibility:\s*private/m.test(s)) s = s.replace(/^metadata:.*$/m, '$&\n  visibility: private');
  } else {
    s = s.replace(/^(scope:.*)$/m, '$1\nmetadata:\n  visibility: private');
  }
  fs.writeFileSync(file, s);
  const gi = fs.existsSync(GITIGNORE) ? fs.readFileSync(GITIGNORE, 'utf8') : '';
  if (!gi.split(/\r?\n/).some(l => l.trim() === `skills/${name}/`)) {
    fs.appendFileSync(GITIGNORE, `skills/${name}/\n`);
  }
}

function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const json = rest.includes('--json');
  const arg = (flag) => {
    const i = rest.indexOf(flag);
    return i >= 0 ? rest[i + 1] : null;
  };
  const positional = rest.filter((a, i) => !a.startsWith('-') && !(i > 0 && rest[i - 1].startsWith('--')));
  const sig = signals();

  const listFlag = process.argv.includes('--list');

  if (cmd === 'audit') {
    const rows = skillNames().map(n => inspect(n, sig));
    const counts = {universal: 0, personal: 0, work: 0, private: 0};
    for (const r of rows) if (r.category) counts[r.category]++;
    const problems = rows.flatMap(r => r.problems);
    if (json) console.log(JSON.stringify({total: rows.length, counts, rows, problems}, null, 2));
    else {
      console.log(`共 ${rows.length} 个技能：通用 ${counts.universal} / 本机适配 ${counts.personal} / 工作项目 ${counts.work} / 私人项目 ${counts.private}`);
      if (problems.length) {
        console.log(`\n分类不一致 ${problems.length} 处：`);
        problems.forEach(p => console.log(`  ✗ ${p}`));
      } else console.log('✓ 分类与标记全部一致');
      // 带序号的清单：给人对着看、逐条拍板归属用。序号就是本行输出的顺序，
      // 换机器/换时间都稳定（按名字排序），可以直接引用「第 12 个」这样沟通。
      if (listFlag) {
        const order = {universal: '通用', work: '工作项目', personal: '本机适配', private: '私人项目'};
        console.log('');
        rows.forEach((r, i) => {
          const label = order[r.category] || '未判定';
          const mark = r.problems.length ? ' ⚠' : '';
          console.log(`  ${String(i + 1).padStart(3)}. ${r.name}  [${label}]${mark}`);
        });
      }
    }
    process.exit(problems.length ? 1 : 0);
  }

  if (cmd === 'classify') {
    const name = positional[0];
    if (!name) { console.error('用法: skill-governance classify <技能名> [--json]'); process.exit(2); }
    const r = inspect(name, sig);
    if (json) console.log(JSON.stringify(r, null, 2));
    else {
      console.log(`${r.name} → ${r.category || '未知'}`);
      (r.reasons || []).forEach(x => console.log(`  依据: ${x}`));
      r.problems.forEach(x => console.log(`  ✗ ${x}`));
      if (!r.problems.length) console.log('  ✓ 分类与标记一致');
    }
    process.exit(r.problems.length ? 1 : 0);
  }

  if (cmd === 'apply') {
    const name = positional[0];
    const project = arg('--project');
    if (!name || !project) { console.error('用法: skill-governance apply <技能名> --project <项目名>'); process.exit(2); }
    if (!fs.existsSync(path.join(SKILLS, name, 'SKILL.md'))) { console.error(`技能不存在：${name}`); process.exit(1); }
    ensurePrivate(name);
    console.log(`已把 ${name} 归为「${project}」的项目专属：scope: personal + visibility: private + .gitignore 排除`);
    console.log(`下一步：git rm --cached -r skills/${name}（保留工作区文件），再跑 audit 复核`);
    process.exit(0);
  }

  if (cmd === 'verify') {
    // 交付前终验：把散在五处的校验串成一条命令。
    // 设计原则是「全跑、全报」——不因前一项失败就跳过后面，这样一次能看到所有问题。
    const checks = [
      ['分类一致性与元数据', ['tools/check-system.mjs']],
      ['知识库索引与外链', ['knowledge/tools/check.mjs']],
      ['私人内容守卫', ['knowledge/tools/check.mjs', '--private-guard']],
      ['技能容器链接', ['scripts/check-links.mjs']],
      ['本机配置合法性', ['tools/lib/config.mjs', 'validate']],
      ['离线回归套件', ['tools/run-checks.mjs']],
    ];
    const failed = [];
    for (const [label, args] of checks) {
      const r = spawnSync(process.execPath, args, {cwd: ROOT, encoding: 'utf8'});
      if (r.status === 0) {
        console.log(`✓ ${label}`);
      } else {
        failed.push(label);
        console.log(`✗ ${label}`);
        // 失败时保留足够的尾部输出：测试套件常在末尾列出全部失败用例与断言详情，
        // 只留 6 行会把真正的失败名/期望值截掉（CI 上尤其难排查）。stderr 与 stdout
        // 分开取尾部，避免较长的 stdout 把错误栈挤出窗口。
        const errLines = (r.stderr || '').trim().split('\n').filter(Boolean);
        const outLines = (r.stdout || '').trim().split('\n').filter(Boolean);
        const detail = [...errLines.slice(-20), ...outLines.slice(-20)];
        for (const line of detail) console.log(`    ${line}`);
      }
    }
    console.log('');
    if (failed.length) {
      console.error(`终验未通过：${failed.join('、')}（共 ${checks.length} 项，${failed.length} 项失败）`);
      process.exit(1);
    }
    console.log(`终验通过：${checks.length} 项全部为绿，可以提交与推送。`);
    process.exit(0);
  }

  if (cmd === 'new') {
    const name = positional[0];
    const raw = arg('--category');
    const category = CJK[raw] || raw;
    const project = arg('--project');
    if (!name || !['universal', 'personal', 'work', 'private'].includes(category)) {
      console.error('用法: skill-governance new <技能名> --category <通用|本机|工作项目|私人项目> [--project <项目名>]');
      process.exit(2);
    }
    if (category === 'private' && !project) { console.error('私人项目技能必须给 --project <项目名>'); process.exit(2); }
    const dir = path.join(SKILLS, name);
    if (fs.existsSync(dir)) { console.error(`已存在：skills/${name}`); process.exit(1); }
    fs.mkdirSync(path.join(dir, 'agents'), {recursive: true});
    const scope = category === 'universal' ? 'universal' : category === 'work' ? 'work' : 'personal';
    const vis = category === 'private' ? '\nmetadata:\n  visibility: private' : '';
    fs.writeFileSync(path.join(dir, 'SKILL.md'),
`---
name: ${name}
description: >
  <触发条件与适用范围：什么任务用它、什么情况不用>
scope: ${scope}${vis}
---

# <中文显示名>

## 核心思路与适用边界

<要解决的核心问题、为什么采用这条路线、什么场景不适用。本技能是当前最优流程的活基线——执行中若验证出机理清晰、可跨项目迁移的更优方案，子代理随回执上报实证，由主代理在收口时原位迭代本技能（勿写死易变型号与单次项目特例）。>

## 推荐流程与关键判据

<围绕决策点与判断依据写出主干流程；仅在特定条件下占优的经验写成条件分支；易变模型/参数写清动态探查入口（如 --list-models 或配置键）及参考起点，安全与契约红线明确钉死。>

## 验证

<可核验的完成判据与常见故障诊断征兆>
`, 'utf8');
    fs.writeFileSync(path.join(dir, 'agents', 'openai.yaml'),
`interface:
  display_name: "<中文显示名>"
  short_description: "<一句话中文简介>"
  default_prompt: "使用 $${name} <做什么>"
`, 'utf8');
    if (category === 'private') fs.appendFileSync(GITIGNORE, `skills/${name}/\n`);
    console.log(`已新建 skills/${name}（${category}${project ? ` · ${project}` : ''}）`);

    // 骨架生成后立刻把体系能自动化的部分跑完，避免「建了技能但索引/链接没跟上」。
    // 正文还只有占位符，check-system 会因缺中文描述而报错——那是预期，提示用户去写正文，
    // 但索引、模板、链接这些纯机械动作现在就做完。
    const steps = [
      ['生成索引与 README', ['knowledge/tools/gen-readme.mjs']],
      ['重建配置模板', ['tools/gen-config-templates.mjs']],
    ];
    for (const [label, args] of steps) {
      const r = spawnSync(process.execPath, args, {cwd: ROOT, encoding: 'utf8'});
      if (r.status !== 0) {
        console.error(`✗ ${label} 失败：\n${(r.stderr || r.stdout || '').trim()}`);
        process.exit(1);
      }
      console.log(`✓ ${label}`);
    }
    // 公开技能立即建链，私人技能不进容器
    if (category !== 'private') {
      const r = spawnSync(process.execPath, ['scripts/bootstrap-skills.mjs', 'apply'], {cwd: ROOT, encoding: 'utf8'});
      if (r.status !== 0) {
        console.error(`✗ 建链失败：\n${(r.stderr || r.stdout || '').trim()}`);
        process.exit(1);
      }
      console.log('✓ 已建链到本机技能总库（~/.agents/skills）');
    }
    console.log('\n接下来写正文，然后跑 `node tools/skill-governance verify` 做交付前终验。');
    process.exit(0);
  }

  console.log(`用法:
  skill-governance verify                              交付前终验（含本命令以外的全部校验）
  skill-governance audit [--json]                     审计全部技能分类一致性
  skill-governance classify <技能名> [--json]          判定单个技能归属
  skill-governance apply <技能名> --project <项目名>    切成项目专属
  skill-governance new <技能名> --category <通用|本机|工作项目|私人项目> [--project <项目名>]`);
  process.exit(cmd ? 2 : 0);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
