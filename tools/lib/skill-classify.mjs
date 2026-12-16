/**
 * 技能分类的唯一判据内核。
 *
 * 为什么单独成文件：机器角色、技能归属、私有边界三件事原先分散在 skill-authoring 正文、
 * 知识库维护规范的两类表、check.mjs 守卫与 .gitignore 之间，每个使用方各写一份判断，
 * 任一处理解偏差就造出「两台机器各治理一遍、互不兼容」的分叉（2026-12-01 实际发生过）。
 * 这里收敛成唯一的判定实现：check-system 的守卫、skill-governance 的命令、bootstrap 的
 * 装链裁剪都从这里取结论，不再各写一份。
 *
 * 四档归属：
 *   universal  通用技能  —— 不含项目名、机器事实、凭据；进共享仓库，装所有机器
 *   work       工作项目  —— 绑定公司项目；进共享仓库（工作电脑必须装），私人电脑可选
 *   personal   本机适配  —— 本机环境适配实现，已去私密标识；留共享仓库但只装本机
 *   private    私人项目  —— 含私人项目名/域名/私有地址；物理隔离，不进共享仓库
 *
 * 「工作项目」与「私人项目」的关键区别在**能不能出现在共享仓库**：工作项目名出现在
 * 共享仓库是正常的（其他设备也要用），私人项目名出现就是泄漏。判定凭据来自两个互补的本机
 * 配置：work.project-names（允许出现）与 privacy.project-names（禁止出现）。
 *
 * 判定取样顺序固定：先看私密信号（项目名/域名/私有地址/黑名单），命中即 project；
 * 其次看 scope: personal，判 personal；否则 universal。信号只来自本机配置，不写死在代码里。
 */
import fs from 'node:fs';
import path from 'node:path';

/** 取 frontmatter 原文（含分隔线之间），没有则返回空串。 */
export function readFrontmatter(text) {
  const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(String(text).replace(/^\uFEFF/, ''));
  return fm ? fm[1].replace(/\r\n?/g, '\n') : '';
}

/** 去掉引号与行尾注释，只留标量值。 */
export function cleanScalar(raw) {
  return String(raw ?? '').replace(/\s+#.*$/, '').trim().replace(/^["']|["']$/g, '');
}

/** 读 frontmatter 顶层键的标量值。 */
/**
 * 找出 frontmatter 里重复的顶层键。
 *
 * 为什么必须有这个检查：YAML 的重复键在不同解析器下行为不同——有的后写覆盖、
 * 有的直接报错，而本文件按「取首个」处理。三种答案意味着同一份技能在不同工具里
 * 归属不同。2026-12-01 就出现过 dreamina-canvas-cli 同时写了 scope: work 与
 * scope: personal，守卫却报「全部一致」。
 */
export function duplicateFrontmatterKeys(text) {
  const lines = readFrontmatter(text).split('\n');
  const seen = new Map();
  const dups = [];
  for (const l of lines) {
    if (!l || /^\s/.test(l)) continue;          // 跳过缩进续行
    const m = /^([A-Za-z0-9_-]+):/.exec(l);
    if (!m) continue;
    const k = m[1];
    if (seen.has(k)) dups.push(k);
    else seen.set(k, true);
  }
  return [...new Set(dups)];
}

export function frontmatterValue(text, key) {
  const lines = readFrontmatter(text).split('\n');
  for (const l of lines) {
    if (!l || /^\s/.test(l)) continue;
    const m = new RegExp(`^${key}:\\s*(.*)$`).exec(l);
    if (m) return cleanScalar(m[1]);
  }
  return '';
}

/**
 * 读 metadata 缩进块内的字段。
 * 只认 metadata 段内的同名键：正文里出现 `visibility: private` 字样不算声明。
 */
export function metadataValue(text, key) {
  const lines = readFrontmatter(text).split('\n');
  const start = lines.findIndex(l => /^metadata:\s*(?:#.*)?$/.test(l));
  if (start < 0) return '';
  for (const l of lines.slice(start + 1)) {
    if (!/^\s/.test(l)) break;
    const m = /^\s+([A-Za-z0-9_-]+):\s*(.*)$/.exec(l);
    if (m && m[1] === key) return cleanScalar(m[2]);
  }
  return '';
}

/** 是否声明为本机私有（物理隔离）技能。 */
export function isPrivateSkill(text) {
  return metadataValue(text, 'visibility') === 'private';
}

/** .gitignore 是否排除了该技能目录（整目录规则 skills/<name>/）。 */
export function isGitignored(repoRoot, name) {
  const p = path.join(repoRoot, '.gitignore');
  if (!fs.existsSync(p)) return false;
  return fs.readFileSync(p, 'utf8').split(/\r?\n/).some(l => l.trim() === `skills/${name}/`);
}

/**
 * 判定单个技能。
 * @param {object} o
 * @param {string} o.text       SKILL.md 全文
 * @param {string} [o.name]     技能名
 * @param {object} o.signals    {projectNames, projectDomains, privateHosts, privateSkills}
 * @returns {{category:'universal'|'personal'|'project', reasons:string[], hits:string[]}}
 */
export function classifySkill(o) {
  const {text, name = '', signals = {}} = o;
  const scope = frontmatterValue(text, 'scope');
  const hits = [];
  const reasons = [];

  const scan = (list, label, sink) => {
    for (const v of list || []) {
      const s = String(v ?? '').trim();
      if (s && text.includes(s)) sink.push(`正文含${label}「${s}」`);
    }
  };
  // 私密信号优先：命中即判私人项目，这是唯一「绝不能进共享仓库」的一档
  scan(signals.projectNames, '私人项目名', hits);
  scan(signals.projectDomains, '私人域名', hits);
  scan(signals.privateHosts, '私有服务器地址', hits);
  if (name && (signals.privateSkills || []).includes(name)) hits.push('本机配置 privacy.private-skills 登记为私有');

  // 工作项目信号：出现在共享仓库是允许的，只影响装到哪类机器
  const workHits = [];
  scan(signals.workProjectNames, '工作项目名', workHits);
  if (name && (signals.workSkills || []).includes(name)) workHits.push('本机配置 work.private-skills 登记为工作项目技能');

  let category;
  if (hits.length) {
    category = 'private';
    reasons.push(...hits);
  } else if (workHits.length) {
    category = 'work';
    reasons.push(...workHits);
  } else if (scope === 'personal') {
    category = 'personal';
    reasons.push('scope: personal —— 本机环境适配实现');
  } else if (scope === 'work') {
    // scope: work 表示「只在工作电脑上装」，是与 universal 并列的装机范围声明，
    // 不是「工作项目」——工作项目由 work.project-names 信号判定。
    // 曾漏掉这一支，导致 44 个 scope: work 的技能全被算成通用档。
    category = 'work';
    reasons.push('scope: work —— 只在工作电脑装');
  } else {
    category = 'universal';
    reasons.push(`scope: ${scope || '(未标注)'} —— 装所有机器`);
  }
  return {scope, category, reasons, hits, workHits};
}

/**
 * 分类与标记的一致性检查。分叉的直接来源就是这里不一致，所以逐项单独报。
 * @returns {string[]} 问题清单，空数组表示一致
 */
export function classificationProblems(o) {
  const {category, scope, visibility, ignored, name = ''} = o;
  const problems = [];
  if (!scope) problems.push(`技能缺 scope ${name}（frontmatter 必填 personal / work / universal）`);
  else if (!['personal', 'work', 'universal'].includes(scope)) problems.push(`${name} 的 scope 非法：${scope}`);

  if (category === 'private') {
    // 私人项目：必须物理隔离，三要素缺一不可
    if (!ignored) problems.push(`${name} 判为私人项目，但 .gitignore 没排除 skills/${name}/（私人内容会随仓库进入共享经验仓）`);
    if (visibility !== 'private') problems.push(`${name} 判为私人项目，但没标 metadata.visibility: private`);
    if (scope === 'universal') problems.push(`${name} 判为私人项目，却是 scope: universal（会被装到共享经验仓的其他设备）`);
  } else if (category === 'work') {
    // 工作项目：必须进共享仓库（工作电脑要用），但不能标私有
    if (ignored) problems.push(`${name} 判为工作项目，却被 .gitignore 排除——工作电脑将拿不到它。若确属私人项目，请把项目名加进 privacy.project-names 而不是 work.project-names`);
    if (visibility === 'private') problems.push(`${name} 判为工作项目，却标了 metadata.visibility: private（工作电脑会拿不到）`);
    if (scope === 'personal') problems.push(`${name} 判为工作项目，却是 scope: personal（只会装私人电脑，工作电脑装不到）`);
  } else {
    if (ignored) problems.push(`${name} 被 .gitignore 排除，但正文不含任何项目信号——要么删掉排除项，要么把项目名列进本机 privacy/work 配置`);
    if (visibility === 'private' && category === 'universal') problems.push(`${name} 标了 private 但判为通用技能，核对正文是否含未登记的项目名`);
  }
  return problems;
}
