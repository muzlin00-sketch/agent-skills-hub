#!/usr/bin/env node
/**
 * 技能分类内核回归：三档判定、信号优先级、标记一致性守卫。
 *
 * 重点锁住两条最容易退化的性质：
 *   1. 私密信号优先于 scope —— 含项目名的技能即使写了 scope: universal 也必须判项目专属；
 *   2. 分类与标记三缺一必须报错 —— 这是 2026-12-01 两台机器各治理一遍的根因。
 * 纯函数测试，不碰文件系统与真实配置。
 */
import {classifySkill, classificationProblems, frontmatterValue, metadataValue, isPrivateSkill, cleanScalar} from '../lib/skill-classify.mjs';

let pass = 0, fail = 0;
const eq = (label, actual, expected) => {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a === e) { pass++; return; }
  fail++;
  console.error(`FAIL ${label}\n  期望 ${e}\n  实际 ${a}`);
};
const ok = (label, cond) => eq(label, !!cond, true);

const SIG = {
  projectNames: ['私密项目'],
  projectDomains: ['example.private'],
  privateHosts: ['10.9.9.9'],
  privateSkills: ['known-private'],
  workProjectNames: ['公司项目'],
  workSkills: ['known-work'],
};

const mk = (fm) => `---\n${fm}\n---\n\n正文`;

// —— 三档基本判定 ——
eq('通用：无信号 + universal',
  classifySkill({text: mk('name: a\nscope: universal'), name: 'a', signals: SIG}).category, 'universal');
// scope: work 是独立的装机范围声明，不是通用档。曾漏掉这一支，44 个技能被误算成通用。
eq('工作范围：scope work 判 work 档',
  classifySkill({text: mk('name: a\nscope: work'), name: 'a', signals: SIG}).category, 'work');
eq('工作范围：scope work 与工作项目名不冲突',
  classifySkill({text: mk('name: a\nscope: work') + '\n公司项目', name: 'a', signals: SIG}).category, 'work');
eq('本机适配：scope personal',
  classifySkill({text: mk('name: a\nscope: personal'), name: 'a', signals: SIG}).category, 'personal');

// —— 信号优先于 scope：这是最关键的一条 ——
eq('私人项目：正文含私人项目名，即使 scope universal 也判私人',
  classifySkill({text: mk('name: a\nscope: universal') + '\n私密项目的部署说明', name: 'a', signals: SIG}).category, 'private');
eq('私人项目：正文含私有域名',
  classifySkill({text: mk('name: a\nscope: universal') + '\nexample.private', name: 'a', signals: SIG}).category, 'private');
eq('私人项目：正文含私有服务器地址',
  classifySkill({text: mk('name: a\nscope: universal') + '\n10.9.9.9', name: 'a', signals: SIG}).category, 'private');
eq('私人项目：本机配置黑名单命中',
  classifySkill({text: mk('name: known-private\nscope: universal'), name: 'known-private', signals: SIG}).category, 'private');

// —— 工作项目：允许出现在共享仓库，但装到工作电脑 ——
eq('工作项目：正文含工作项目名',
  classifySkill({text: mk('name: a\nscope: work') + '\n公司项目的接入说明', name: 'a', signals: SIG}).category, 'work');
eq('工作项目：正文含工作项目名但 scope universal 仍判工作',
  classifySkill({text: mk('name: a\nscope: universal') + '\n公司项目', name: 'a', signals: SIG}).category, 'work');
eq('工作项目：本机配置工作名单命中',
  classifySkill({text: mk('name: known-work\nscope: work'), name: 'known-work', signals: SIG}).category, 'work');
eq('私人信号优先于工作信号',
  classifySkill({text: mk('name: a\nscope: work') + '\n私密项目 与 公司项目', name: 'a', signals: SIG}).category, 'private');

// —— 空信号不能误判（配置没读到时不该把一切当项目） ——
eq('空信号 + universal 仍是通用',
  classifySkill({text: mk('name: a\nscope: universal'), name: 'a', signals: {}}).category, 'universal');
eq('信号为空值不报错',
  classifySkill({text: mk('name: a\nscope: universal'), name: 'a', signals: {projectNames: [null, '', '  ']}}).category, 'universal');

// —— frontmatter 解析：只认 metadata 段内 ——
const withMeta = mk('name: a\nscope: personal\nmetadata:\n  visibility: private');
ok('metadata 段内 private 被识别', isPrivateSkill(withMeta));
eq('metadataValue 取到 private', metadataValue(withMeta, 'visibility'), 'private');
eq('正文提及 private 不算声明',
  metadataValue(mk('name: a\nscope: universal') + '\n正文提到 visibility: private 这个词', 'visibility'), '');
eq('cleanScalar 去引号与注释', cleanScalar('"private"  # 说明'), 'private');
eq('frontmatterValue 读 scope', frontmatterValue(mk('name: a\nscope: work'), 'scope'), 'work');

// —— 一致性守卫：项目专属三缺一必报 ——
const probs = (o) => classificationProblems(o);
ok('私人项目齐全无问题', probs({category: 'private', scope: 'personal', visibility: 'private', ignored: true, name: 'p'}).length === 0);
ok('私人项目缺 gitignore 报错',
  probs({category: 'private', scope: 'personal', visibility: 'private', ignored: false, name: 'p'}).some(x => x.includes('.gitignore')));
ok('私人项目缺 private 标记报错',
  probs({category: 'private', scope: 'personal', visibility: 'shared', ignored: true, name: 'p'}).some(x => x.includes('visibility')));
ok('私人项目却 scope universal 报错',
  probs({category: 'private', scope: 'universal', visibility: 'private', ignored: true, name: 'p'}).some(x => x.includes('universal')));

// —— 工作项目：方向相反的守卫 ——
ok('工作项目齐全无问题', probs({category: 'work', scope: 'work', visibility: 'shared', ignored: false, name: 'w'}).length === 0);
ok('工作项目被 gitignore 排除报错（工作电脑拿不到）',
  probs({category: 'work', scope: 'work', visibility: 'shared', ignored: true, name: 'w'}).some(x => x.includes('.gitignore')));
ok('工作项目标 private 报错',
  probs({category: 'work', scope: 'work', visibility: 'private', ignored: false, name: 'w'}).some(x => x.includes('visibility')));
ok('工作项目却 scope personal 报错（只装私人电脑）',
  probs({category: 'work', scope: 'personal', visibility: 'shared', ignored: false, name: 'w'}).some(x => x.includes('personal')));

// —— 一致性守卫：通用档的反向问题 ——
ok('通用档被 gitignore 排除报错',
  probs({category: 'universal', scope: 'universal', visibility: 'shared', ignored: true, name: 'u'}).some(x => x.includes('.gitignore')));
ok('通用档标 private 报错',
  probs({category: 'universal', scope: 'universal', visibility: 'private', ignored: false, name: 'u'}).some(x => x.includes('private')));
ok('通用档齐全无问题',
  probs({category: 'universal', scope: 'universal', visibility: 'shared', ignored: false, name: 'u'}).length === 0);
ok('缺 scope 报错',
  probs({category: 'universal', scope: '', visibility: 'shared', ignored: false, name: 'u'}).some(x => x.includes('scope')));
ok('scope 取值非法报错',
  probs({category: 'universal', scope: 'bogus', visibility: 'shared', ignored: false, name: 'u'}).some(x => x.includes('非法')));

// —— 本机适配档不该被要求物理隔离 ——
ok('本机适配档不需要 private 标记',
  probs({category: 'personal', scope: 'personal', visibility: 'shared', ignored: false, name: 'q'}).length === 0);

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
