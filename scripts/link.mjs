#!/usr/bin/env node
/**
 * link.mjs —— 技能资产仓库的「消费方」唯一动作工具。
 *
 * 模型：全机只有一份实体仓库 <repo>/skills/<技能名>/；所有 agent 的入口都是指向它的链接。
 *   - 容器目录 ~/.agents/skills/ 是**团队总库**（不属于任何工具），只放一类东西：
 *       逐技能链接  <容器>/<name> -> <repo>/skills/<name>   （本工具负责维护）
 *   - ~/.codex/skills/ 是 Codex 的**视图**：除同批链接外还有工具自带的 .system 等条目，
 *     由 bootstrap-skills 的视图同步维护；本脚本不直接写它。
 *   - ~/.zcode/skills、~/.claude/skills 整目录链到总库（可选，不存在不算错）
 *
 * 设计红线（真实踩过的坑）：
 *   1. 先探测、后动作、必报告：空集也显式报告，绝不静默「全部通过」。
 *   2. 逐技能链接，不做整目录替换（否则容器内 .system 会被顶掉）。
 *   3. 不判断内容：不做私有性判断、不做关键词扫描、不核对清单、不报告「排除了什么」。
 *   4. 按 requires 决定装什么：SKILL.md frontmatter 的 metadata.requires.{bins,skills,siblings}；
 *      本机不满足就不链接。不满足是正常状态，不是错误，也不叫「差异」。
 *   5. 幂等：重复运行零变更。
 *   6. 空集守卫：仓库 skills/ 不存在或为空 -> exit 2，「仓库无技能，拒绝执行」。
 *
 * 安全边界：只 unlink 那些「明确指向 <repo>/skills/ 下、且目标已不存在」的链接；
 *          容器里的实体目录/文件一律不覆盖、不删除，遇到同名只报 conflict。
 *
 * 用法：
 *   node scripts/link.mjs status  [--json]
 *   node scripts/link.mjs apply   [--dry-run] [--force] [--json]
 *   node scripts/link.mjs --help
 *
 * 退出码：0 正常；1 用法或运行错误；2 仓库无技能（空集守卫）；3 计划已打印但执行中出错。
 *
 * 仓库路径解析顺序：AGENT_ASSET_REPO 环境变量 -> 本机配置 ~/.agents/config/local.json 的 paths.asset-repo
 *                  -> 报错退出并说明三种配置方式（绝不从既有链接反推仓库位置）。
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import {containerExternal, getPath, loadToolPaths, toolPathsFile} from './lib/tool-paths-config.mjs';
import {
  // 常量与退出码
  BLOCK_SCALAR_MARK, DEFAULT_EXTERNAL, EXIT, LINK_KIND,
  // 纯函数：路径 / 链接 / frontmatter / requires / 探测
  asStringList, flattenInto, frontmatterText, key, linkInfo, linkTargetAbs, listRepoNames,
  lstatOrNull, parseScalar, parseYamlSubset, readRequires, samePath, splitFlowList,
  stripComment, unquote, which,
  // 动作层：守卫 / 扫描 / 规划 / 执行
  buildPlan, checkContainerBasics, checkRepoContainerOverlap, countState, ensureDir,
  executePlan, isUnder, makeLink, scan, unmetGroups, unmetReasons
} from './lib/skills-core.mjs';

// WIN / LINK_KIND / DEFAULT_EXTERNAL 已抽到 lib/skills-core.mjs（与 bootstrap-skills.mjs 共用）。
// EXIT 也从那里导入；这里是本脚本独有的常量。
const NAME = 'link.mjs';

// 整目录入口：均为可选（不存在则跳过；存在于错误形态则报错，不擅自替换）。
// ~/.agents/skills 不在这里——它是**总库本身**（实体目录，逐技能链到仓库），
// 由 bootstrap-skills 维护，不需要指向别处。
const AGENT_ENTRIES = [
  { rel: '.zcode/skills', required: false },
  { rel: '.claude/skills', required: false }
];

// ---------------------------------------------------------------- 基础工具

// EXIT（0/1/2/3 口径）从 lib/skills-core.mjs 导入，bootstrap-skills.mjs 用同一套退出码。

// 基础工具（key / realOrNull / lstatOrNull / readlinkOrNull / linkTargetAbs / linkInfo /
// isUnder / samePath / mkdirp→ensureDir / listRepoNames）已抽到 lib/skills-core.mjs。

// frontmatter 切分与 requires 解析（frontmatterText / parseYamlSubset / readRequires 等）
// 已抽到 lib/skills-core.mjs：BOM 剥离与「顶层 requires 也认」的口径只此一份，不再各写一套。

// 命令探测（which / isExecutableFile）已抽到 lib/skills-core.mjs。

// ---------------------------------------------------------------- 仓库路径解析


/**
 * 由容器内已有的逐技能链接反推仓库根：
 * 链接指向 <X>/skills/<name>，且 <X>/skills 存在，则 X 就是候选仓库根。
 * 多条候选按出现次数投票，平分时取字典序最小的，保证结果确定。
 */
function detectRepoFromContainer(container, externalSet) {
  const votes = new Map();
  let entries = [];
  try {
    entries = fs.readdirSync(container, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const e of entries) {
    if (externalSet.has(e.name)) continue;
    const p = path.join(container, e.name);
    const target = linkTargetAbs(p);
    if (!target) continue;
    const parent = path.dirname(target);
    if (path.basename(parent) !== 'skills') continue;
    const repoRoot = path.dirname(parent);
    if (!fs.existsSync(parent)) continue;
    votes.set(repoRoot, (votes.get(repoRoot) || 0) + 1);
  }
  if (!votes.size) return null;
  const sorted = [...votes.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return { repo: sorted[0][0], votes: Object.fromEntries(sorted), fromLinks: sorted.length };
}

function resolveRepo(home, container, externalSet) {
  const steps = []; // 记录每一步尝试，便于 status 报告「仓库路径从哪来」

  // 1. 环境变量
  const envRepo = process.env.AGENT_ASSET_REPO;
  if (envRepo && envRepo.trim()) {
    const p = path.resolve(envRepo.trim());
    steps.push({ source: 'env', detail: 'AGENT_ASSET_REPO', path: p, ok: fs.existsSync(path.join(p, 'skills')) });
    if (fs.existsSync(path.join(p, 'skills'))) return { repo: p, source: 'env', steps };
  }

  // 2. 配置文件
  const cfg = loadToolPaths(home);
  const cfgRepo = getPath(cfg.data, 'paths.asset-repo');
  if (typeof cfgRepo === 'string' && cfgRepo.trim()) {
    // 支持 ~/xxx 与相对配置文件的相对路径
    let p = cfgRepo.trim();
    if (p === '~') p = home;
    else if (p.startsWith('~/') || p.startsWith('~\\')) p = path.join(home, p.slice(2));
    else if (!path.isAbsolute(p) && cfg.file) p = path.resolve(path.dirname(cfg.file), p);
    else p = path.resolve(p);
    steps.push({
      source: 'config',
      detail: `${cfg.file || '(未找到配置文件)'} 的 paths.asset-repo`,
      path: p,
      ok: fs.existsSync(path.join(p, 'skills'))
    });
    if (fs.existsSync(path.join(p, 'skills'))) return { repo: p, source: 'config', steps, configFile: cfg.file };
  } else if (cfg.file) {
    steps.push({ source: 'config', detail: `${cfg.file} 中没有 paths.asset-repo`, path: null, ok: false });
  }

  // 3. 容器链接反推 —— **只作提示，绝不采用**。
// 历史教训：本机 49 条技能链接全部指向 /private/tmp/old-repo-path 的空壳，正是这条反推被当成
  // 真源造成的——它把「某次部署留下的旧路径」认成了当前仓库。仓库位置必须显式配置
  // （环境变量或本机配置 ~/.agents/config/local.json），与 bootstrap-skills.mjs 同口径。
  const detected = detectRepoFromContainer(container, externalSet);
  steps.push({
    source: 'reverse',
    detail: detected
      ? `容器里 ${detected.fromLinks} 个链接指向 ${detected.repo}——看起来那曾是一份仓库，仅作提示，不采用`
      : `由 ${container} 已有链接反推（无可用线索）`,
    path: detected ? detected.repo : null,
    ok: false,
    hintOnly: true
  });

  return { repo: null, source: null, steps, configFile: cfg.file, hint: detected ? detected.repo : null };
}

// ---------------------------------------------------------------- 扫描（只读）

// 扫描与分类已抽到 lib/skills-core.mjs 的 scan()。本文件只负责把仓库技能映射回
// link.mjs 自己的整目录入口模型（AGENT_ENTRIES / externalSet / force），不再复制分类逻辑。
function scanContainer({ home, repo, repoSkills, container, externalSet, force }) {
  const st = scan({ home, repo, repoSkills, container, externalSet, force });
  st.agentEntries = AGENT_ENTRIES.map(({ rel, required }) => {
    const p = path.join(home, rel);
    const entrySt = lstatOrNull(p);
    if (!entrySt) return { rel, path: p, state: 'missing', required, detail: required ? '必需入口缺失' : '可选入口不存在（不算错）' };
    if (entrySt.isSymbolicLink()) {
      const info = linkInfo(p);
      if (info.resolved && samePath(info.resolved, container)) return { rel, path: p, state: 'linked', required };
      if (!info.resolved) return { rel, path: p, state: 'dangling', required, detail: `悬空链接 -> ${info.target}` };
      return { rel, path: p, state: 'wrongLink', required, detail: `指向 ${info.resolved}，应为 ${container}` };
    }
    return { rel, path: p, state: 'conflict', required, detail: '是实体目录/文件，不覆盖（如需改造请人工处理）' };
  });
  return st;
}

// ---------------------------------------------------------------- 报告格式化

// unmetGroups() 已抽到 lib/skills-core.mjs（报告措辞两工具共用）。

function summarize({ scan: st, repoInfo, container, home, force }) {
  const counts = {
    repoSkills: st.names.length,
    linked: 0,
    pending: 0,
    pendingActive: 0,
    skippedRequires: 0,
    dangling: st.dangling.length,
    nonManaged: st.external.length,
    conflicts: st.conflicts.length,
    wrongLinks: st.wrongLinks.length
  };
  for (const s of st.skills.values()) {
    if (s.state === 'linked') counts.linked++;
    else if (s.state === 'missing') {
      counts.pending++;
      if (!s.skippedByRequires) counts.pendingActive++;
    } else if (s.state === 'conflict' || s.state === 'wrongLink') {
      counts.pending++;
    }
  }
  // skippedRequires 在下面统一统计
  for (const s of st.skills.values()) if (s.skippedByRequires) counts.skippedRequires++;

  const entryCounts = {};
  for (const e of st.agentEntries) entryCounts[e.state] = (entryCounts[e.state] || 0) + 1;

  return {
    // ok 只反映「本工具该做/能做的事是否做完」：requires 不满足是正常状态，不计入未就绪。
    ok:
      counts.pendingActive === 0 &&
      counts.dangling === 0 &&
      counts.conflicts === 0 &&
      counts.wrongLinks === 0 &&
      // 整目录入口：已链接即合格；可选入口不存在不算错；其余形态都算未就绪
      st.agentEntries.every(e => e.state === 'linked' || (!e.required && e.state === 'missing')),
    repo: repoInfo.repo,
    repoSource: repoInfo.source,
    container,
    home,
    force: !!force,
    counts,
    entryCounts
  };
}

function printStatusText(ctx) {
  const { report, scan: st } = ctx;
  const c = report.counts;
  const out = [];
  out.push(`仓库：${report.repo}`);
  out.push(`  路径来源：${describeSource(report.repoSource)}`);
  out.push(`  技能数：${c.repoSkills}`);
  out.push(`容器：${report.container}`);
  out.push('');
  out.push('分类：');
  out.push(`  已正确链接：${c.linked}`);
  out.push(`  待建链接：${c.pendingActive}${c.skippedRequires ? `（另有 ${c.skippedRequires} 个因 requires 不满足暂不链接）` : ''}`);
  if (c.conflicts) out.push(`  冲突（容器里同名实体，未覆盖）：${c.conflicts}`);
  if (c.wrongLinks) out.push(`  指向别处（需人工确认，不自动改）：${c.wrongLinks}`);
  out.push(`  悬空链接（指向仓库但目标已删）：${c.dangling}`);
  out.push(`  外部管理技能：${c.nonManaged}${c.nonManaged === 0 ? '' : `（${st.external.map(e => e.name).join(', ')}）`}`);
  out.push('');

  // requires 不满足：按缺失的 bin 分组
  const groups = unmetGroups(st);
  if (groups.length) {
    out.push('按 requires 跳过（本机不满足，属正常状态）：');
    for (const g of groups) out.push(`  ${g.label}: ${g.skills.length} 个（${g.skills.join(', ')}）`);
  }
  if (st.conflicts.length) {
    out.push('冲突明细（原样保留，不做任何修改）：');
    for (const x of st.conflicts) out.push(`  ${x.name}: ${x.path}`);
  }
  if (st.wrongLinks.length) {
    out.push('指向别处的链接（原样保留）：');
    for (const x of st.wrongLinks) out.push(`  ${x.name}: ${x.path} -> ${x.target || '(无法解析)'}`);
  }
  if (st.dangling.length) {
    out.push('悬空链接明细（apply 会逐个清理）：');
    for (const x of st.dangling) out.push(`  ${x.name}: ${x.path} -> ${x.target}`);
  }

  out.push('');
  out.push('整目录入口：');
  for (const e of st.agentEntries) {
    const label = e.state === 'linked' ? '✓ 已链接' : e.state === 'missing' ? (e.required ? '✗ 缺失（必需）' : '· 不存在（可选）') : `✗ ${e.state}`;
    out.push(`  ${e.rel}: ${label}${e.detail ? `  ${e.detail}` : ''}`);
  }

  out.push('');
  if (report.ok) {
    out.push('结论：全部就绪 ✅（未做任何修改，status 只读）');
    if (c.skippedRequires) out.push(`说明：${c.skippedRequires} 个技能因 requires 不满足未链接，属正常状态，不算问题。`);
  } else {
    out.push('结论：有需要处理的项目（见上）；运行 `node scripts/link.mjs apply` 处理可安全处理的部分。');
    if (c.pendingActive === 0 && c.dangling === 0) {
      out.push('注意：剩余项目本工具不会自动改（冲突/指向别处/入口形态），需人工确认。');
    }
  }
  return out.join('\n');
}

function describeSource(source) {
  switch (source) {
    case 'env':
      return '环境变量 AGENT_ASSET_REPO';
    case 'config':
      return '~/.agents/config/local.json 的 paths.asset-repo';
    case 'reverse':
      return '容器已有链接反推';
    default:
      return '未知';
  }
}

// ---------------------------------------------------------------- 动作阶段

/**
 * 计划 = core 的技能链接计划（create / recreate / prune / skipped / conflicts）
 *      + 本文件独有的整目录入口计划（entriesToCreate / entryBlocks）。
 */
function buildEntryPlan({ scan: st, container }) {
  const entriesToCreate = [];
  const entryBlocks = [];
  for (const e of st.agentEntries) {
    if (e.state === 'missing') {
      entriesToCreate.push({ rel: e.rel, path: e.path, target: container });
    } else if (e.state === 'dangling') {
      // 悬空的整目录入口链接：重建（unlink 链接本身后重指向容器）
      entriesToCreate.push({ rel: e.rel, path: e.path, target: container, replace: true });
    } else if (e.state === 'wrongLink' || e.state === 'conflict') {
      // 指向别处或实体目录：一律保留，只报告，不擅自替换
      entryBlocks.push(e);
    }
  }
  return { entriesToCreate, entryBlocks };
}

function buildFullPlan({ scan: st, container, adoptMislinked = false }) {
  // buildPlan 是 core 的导入名；这里刻意不覆盖它，避免与按名导入的绑定冲突。
  return { ...buildPlan({ scan: st, container, adoptMislinked }), ...buildEntryPlan({ scan: st, container }) };
}

function printPlanText(plan) {
  const out = [];
  out.push(
    `计划：将建 ${plan.create.length + plan.recreate.length + plan.entriesToCreate.length} 个（含整目录入口 ${plan.entriesToCreate.length}）/ 将接管 ${(plan.relinkWrong || []).length} 个错位链接 / 将删 ${plan.prune.length} 个悬空 / 跳过 ${plan.skipped.length} 个（requires）/ 冲突 ${plan.conflicts.length} 个（不处理）/ 指向别处 ${(plan.wrongLinks || []).length} 个（不处理）`
  );
  for (const x of plan.create) out.push(`  + ${x.path} -> ${x.target}`);
  for (const x of plan.recreate) out.push(`  + ${x.path} -> ${x.target}（重建：原链接已悬空）`);
  for (const x of plan.prune) out.push(`  - ${x.path}（悬空 -> ${x.target}）`);
  for (const x of plan.skipped) out.push(`  · 跳过 ${x.name}（${x.reasons.join('；')}）`);
  for (const x of plan.conflicts) out.push(`  ! 冲突 ${x.path}（容器里是实体，保留不动）`);
  for (const x of plan.entriesToCreate) out.push(`  + ${x.path} -> ${x.target}（整目录入口${x.replace ? '，重建悬空链接' : ''}）`);
  for (const x of plan.entryBlocks) out.push(`  ! ${x.path}：${x.detail}，保留不动`);
  for (const x of plan.relinkWrong || []) out.push(`  ~ ${x.path} -> ${x.target}（接管：原指向 ${x.from}）`);
  for (const x of plan.wrongLinks || []) out.push(`  ? 指向别处 ${x.path} -> ${x.target}（保留不动）`);
  if ((plan.wrongLinks || []).length) {
    out.push(`  ? 指向别处 ${plan.wrongLinks.length} 条不自动改：这是另一套部署留下的链接，确认后加 --adopt-mislinked 重跑`);
  }
  return out.join('\n');
}

/**
 * 执行计划：容器内的逐技能动作交给 core 的 executePlan（三重校验后只 unlink 链接本身），
 * 本文件只补上「整目录入口」这一块的执行，并合并计数。
 * 返回实际动作计数。
 */
function executeEntryPlan(plan, { container, dryRun, skillResult }) {
  const { actions, errors } = skillResult;
  const count = { ...skillResult.count };

  if (dryRun) {
    for (const x of plan.entriesToCreate) {
      actions.push({ action: 'entry-link', name: x.rel, path: x.path, target: x.target, planned: true });
    }
    count.created += plan.entriesToCreate.length;
    return { actions, errors, count };
  }

  // 整目录入口
  for (const x of plan.entriesToCreate) {
    const parent = path.dirname(x.path);
    const st = lstatOrNull(x.path);
    if (st) {
      const info = st.isSymbolicLink() ? linkInfo(x.path) : null;
      if (!info || !info.dangling) {
        errors.push(`${x.path}: 已存在且不是悬空链接，跳过（不覆盖）`);
        continue;
      }
      try {
        fs.unlinkSync(x.path);
      } catch (e) {
        errors.push(`${x.path}: 清理悬空入口失败：${e.message}`);
        continue;
      }
    }
    try {
      ensureDir(parent);
    } catch (e) {
      errors.push(`无法创建目录 ${parent}：${e.message}`);
      continue;
    }
    const r = makeLink(x.path, x.target);
    if (r) errors.push(`${x.path}: ${r}`);
    else {
      actions.push({ action: 'entry-link', name: x.rel, path: x.path, target: x.target });
      count.created++;
    }
  }
  return { actions, errors, count };
}

// makeLink()（建链接 + 当场核验）已抽到 lib/skills-core.mjs。

// ---------------------------------------------------------------- 主流程

const USAGE = `用法：
  node scripts/link.mjs status [--json]                 只读报告：仓库、链接、跳过、悬空、冲突
  node scripts/link.mjs apply [--dry-run] [--force] [--adopt-mislinked] [--json]
                                                        先打印计划再执行，最后报告实际动作数
    --dry-run           只打印计划，不修改文件系统
    --force             即使 requires 不满足也建立链接
    --adopt-mislinked   把「指向本仓库之外、目标仍存在」的链接改回本仓库（默认只报不动）
    --json              输出合法 JSON 到 stdout（报告中的人类可读文本走 stderr）
  node scripts/link.mjs --help

仓库路径解析顺序（**不从容器链接反推**：旧部署的痕迹会被误当真源）：
  1) 环境变量 AGENT_ASSET_REPO
  2) 本机配置 ~/.agents/config/local.json 的 paths.asset-repo
  3) 都没有 -> 报错退出

退出码：0 全部办成；1 用法/运行错误；2 仓库无技能；3 apply 有未办成的项（冲突/指向别处/入口被拦）。
status 恒 exit 0，判成败看 --json 的 .ok；CI 门禁用 check-links.mjs 的退出码。`;

const KNOWN_FLAGS = new Set(['--json', '--dry-run', '--force', '--adopt-mislinked', '--help', '-h', '--verbose']);

function parseArgs(argv) {
  const flags = {};
  const positional = [];
  for (const a of argv) {
    if (a.startsWith('-')) {
      if (!KNOWN_FLAGS.has(a)) return { error: `未知参数：${a}（用 --help 查看用法）` };
      flags[a] = true;
    } else positional.push(a);
  }
  const command = positional[0] || null;
  if (positional.length > 1) return { error: `多余的参数：${positional.slice(1).join(' ')}` };
  return { command, flags };
}

function main() {
  const argv = process.argv.slice(2);
  const parsed = parseArgs(argv);
  const flags = parsed.flags || {};
  const wantJson = !!flags['--json'];

  if (wantJson && parsed.error) {
    process.stdout.write(JSON.stringify({ ok: false, command: null, error: parsed.error, usage: USAGE }) + '\n');
    return EXIT.error;
  }
  if (flags['--help'] || flags['-h'] || parsed.command === 'help' || (!parsed.command && !parsed.error)) {
    process.stdout.write(USAGE + '\n');
    return EXIT.ok;
  }
  if (parsed.error) {
    process.stderr.write(`${NAME}: ${parsed.error}\n\n${USAGE}\n`);
    return EXIT.error;
  }
  const command = parsed.command;
  if (command !== 'status' && command !== 'apply') {
    process.stderr.write(`${NAME}: 未知子命令「${command}」\n\n${USAGE}\n`);
    return EXIT.error;
  }
  if (command === 'status' && flags['--dry-run']) {
    process.stderr.write(`${NAME}: status 不支持 --dry-run（它本身就是只读的）\n`);
    return EXIT.error;
  }

  const home = process.env.AGENT_ASSET_HOME ? path.resolve(process.env.AGENT_ASSET_HOME) : path.resolve(os.homedir());
  // 容器解析口径必须与 bootstrap-skills.mjs 完全一致，否则同一台机器两个脚本给出不同结论：
  // 环境变量 AGENT_SKILLS_CONTAINER > 本机配置 paths.skills-container > <home>/.agents/skills。
  // 默认放 ~/.agents/skills 而不是某个工具自己的目录——总库不属于任何单一工具。
  const container = (() => {
    if (process.env.AGENT_SKILLS_CONTAINER && process.env.AGENT_SKILLS_CONTAINER.trim()) {
      return path.resolve(process.env.AGENT_SKILLS_CONTAINER.trim());
    }
    let cfg = null;
    try {
      const data = loadToolPaths(home);
      cfg = getPath(data, 'paths.skills-container');
    } catch { cfg = null; }
    if (typeof cfg === 'string' && cfg.trim()) {
      const v = cfg.trim().replace(/^~(?=$|[\\/])/, home);
      return path.resolve(v);
    }
    return path.join(home, '.agents', 'skills');
  })();
  const force = !!flags['--force'];
  const dryRun = !!flags['--dry-run'];
  const adoptMislinked = !!flags['--adopt-mislinked'];

  // 容器合理性校验：容器是唯一允许写链接的位置，一旦指歪（=HOME、=根、落在仓库内部）
  // 就会在仓库里建链接、把家目录暴露成技能目录，甚至 prune 掉仓库内的链接。
  // 这是唯一能让工具在「容器外」写东西的路径，所以必须在任何探测之前拦下。
  const containerBad = (() => {
    const ck = key(container);
    if (ck === key(home)) return `容器不能等于家目录（${home}）`;
    if (path.dirname(ck) === ck) return `容器不能是文件系统根（${container}）`;
    const leaf = path.basename(ck);
    if (!/^[A-Za-z0-9._-]+$/.test(leaf)) return `容器目录名不像技能容器：${leaf}`;
    if (!/skills$/i.test(leaf)) return `容器目录名应以 skills 结尾（实际：${leaf}）`;
    return null;
  })();
  if (containerBad) {
    const msg = `容器路径不可用：${containerBad}；请通过 AGENT_SKILLS_CONTAINER 指向形如 <home>/.agents/skills 的目录`;
    if (wantJson) process.stdout.write(JSON.stringify({ ok: false, command, error: msg }) + '\n');
    else process.stderr.write(`${NAME}: ${msg}\n`);
    return EXIT.error;
  }

  // ---- 配置 ----
  let externalSet;
  let cfgFile = null;
  try {
    externalSet = new Set(containerExternal(home, DEFAULT_EXTERNAL));
    cfgFile = toolPathsFile(home);
  } catch (e) {
    // 配置坏了：报错退出，不猜
    const msg = `配置读取失败：${e.message}`;
    if (wantJson) process.stdout.write(JSON.stringify({ ok: false, command, error: msg }) + '\n');
    else process.stderr.write(`${NAME}: ${msg}\n`);
    return EXIT.error;
  }

  // ---- 探测：仓库路径 ----
  let repoInfo;
  try {
    repoInfo = resolveRepo(home, container, externalSet);
  } catch (e) {
    const msg = `仓库路径解析失败：${e.message}`;
    if (wantJson) process.stdout.write(JSON.stringify({ ok: false, command, error: msg }) + '\n');
    else process.stderr.write(`${NAME}: ${msg}\n`);
    return EXIT.error;
  }

  if (!repoInfo.repo) {
    const msg = [
      '无法定位技能资产仓库。已尝试：',
      ...repoInfo.steps.map(s => `  - ${describeSource(s.source)}：${s.detail}${s.path ? ` -> ${s.path}（未找到 skills/）` : ''}`),
      '',
      '请用以下任意一种方式配置（本工具**不从容器链接反推**，避免把旧部署的痕迹当成真源）：',
      '  1) 环境变量：export AGENT_ASSET_REPO=/path/to/agent-skills-hub',
      '  2) 配置文件：在 ~/.agents/config/local.json 写入 {"paths": {"asset-repo": "/path/to/agent-skills-hub"}}',
      ...(repoInfo.hint
        ? ['', `提示：容器里有链接指向 ${repoInfo.hint}，看起来那曾是一份仓库；确认无误后把它配成 AGENT_ASSET_REPO 即可。`]
        : [])
    ].join('\n');
    if (wantJson) {
      process.stdout.write(JSON.stringify({ ok: false, command, error: 'repo-not-found', message: '无法定位技能资产仓库', steps: repoInfo.steps }) + '\n');
    } else process.stderr.write(`${NAME}: ${msg}\n`);
    return EXIT.error;
  }

  const repo = repoInfo.repo;
  const repoSkills = path.join(repo, 'skills');

  // 容器与仓库重叠校验：容器落在仓库内部时，扫描会把仓库条目当容器条目，
  // apply 可能把仓库里的链接当作「悬空」清掉——破坏「仓库目录零写入」的假设。
  // 容器已在前面校验过「以 skills 结尾且不是家目录」，这里补上它与仓库的关系。
  {
    const ck = key(container);
    const rk = key(repo);
    const sk = key(repoSkills);
    const overlaps =
      ck === rk || isUnder(ck, rk) || isUnder(rk, ck) || ck === sk || isUnder(ck, sk) || isUnder(sk, ck);
    if (overlaps) {
      const msg = `容器路径不可用：容器 ${container} 与仓库 ${repo} 所在目录重叠；容器必须独立于仓库之外（通常为 <home>/.agents/skills）`;
      if (wantJson) process.stdout.write(JSON.stringify({ ok: false, command, error: msg }) + '\n');
      else process.stderr.write(`${NAME}: ${msg}\n`);
      return EXIT.error;
    }
  }

  // ---- 空集守卫：探测先于一切动作 ----
  const names = listRepoNames(repoSkills);
  if (names.length === 0) {
    const why = fs.existsSync(repoSkills) ? `${repoSkills} 下没有任何含 SKILL.md 的技能目录` : `${repoSkills} 不存在`;
    const payload = {
      ok: false,
      command,
      error: 'empty-repo',
      message: `仓库无技能，拒绝执行（${why}）`,
      repo,
      repoSource: repoInfo.source,
      container,
      repoSkills
    };
    if (wantJson) process.stdout.write(JSON.stringify(payload, null, 2) + '\n');
    else {
      process.stderr.write(`仓库无技能，拒绝执行\n  仓库：${repo}（来源：${describeSource(repoInfo.source)}）\n  原因：${why}\n  未做任何修改。\n`);
    }
    return EXIT.emptyRepo;
  }

  // ---- 扫描 ----
  let st;
  try {
    st = scanContainer({ home, repo, repoSkills, container, externalSet, force });
  } catch (e) {
    const msg = `扫描失败：${e.message}`;
    if (wantJson) process.stdout.write(JSON.stringify({ ok: false, command, error: msg }) + '\n');
    else process.stderr.write(`${NAME}: ${msg}\n`);
    return EXIT.error;
  }
  const report = summarize({ scan: st, repoInfo, container, home, force });

  if (command === 'status') {
    const payload = {
      ok: report.ok,
      command,
      repo: report.repo,
      repoSource: report.repoSource,
      container,
      home,
      counts: report.counts,
      requiresSkipped: unmetGroups(st).map(g => ({ missing: { kind: g.kind, name: g.name }, label: g.label, skills: g.skills })),
      skippedSkills: [...st.skills.values()].filter(s => s.skippedByRequires).map(s => ({ name: s.name, unmet: s.unmet })),
      dangling: st.dangling.map(d => ({ name: d.name, path: d.path, target: d.target })),
      conflicts: st.conflicts.map(c => ({ name: c.name, path: c.path, kind: c.kind })),
      wrongLinks: st.wrongLinks.map(w => ({ name: w.name, path: w.path, target: w.target })),
      nonManaged: st.external.map(e => ({ name: e.name, path: e.path, kind: e.kind })),
      agentEntries: st.agentEntries.map(e => ({ rel: e.rel, state: e.state, required: e.required, detail: e.detail || null })),
      skills: st.names.map(n => {
        const s = st.skills.get(n);
        return { name: s.name, state: s.state, skippedByRequires: s.skippedByRequires, requires: s.requires, unmet: s.unmet || [], detail: s.detail || null };
      })
    };
    delete payload.repoSkills;
    payload.repoSkillsCount = report.counts.repoSkills;
    if (wantJson) process.stdout.write(JSON.stringify(payload, null, 2) + '\n');
    else process.stdout.write(printStatusText({ report, scan: st }) + '\n');
    // status 只读：有冲突/悬空/待建都算「未就绪」但不影响退出码语义（只读报告用 0）
    return EXIT.ok;
  }

  // ---- apply ----
  const plan = buildFullPlan({ scan: st, container, adoptMislinked });
  const planText = printPlanText(plan);
  if (!wantJson) process.stdout.write(planText + '\n');

  // executePlan 只做容器内逐技能动作；整目录入口（.agents/skills 等）由 executeEntryPlan 补上。
  // 此前这里漏了这一步：缺失入口的机器（新机、B、生产机）跑完 apply 报 exit 0，
  // 但 ~/.agents/skills 根本没被创建——Codex 以外的 agent 全部读不到技能（S1）。
  const result = executeEntryPlan(
    plan,
    {
      container,
      dryRun,
      skillResult: executePlan(plan, {
        container,
        containerKey: key(container),
        repoSkillsKey: st.repoSkillsKey,
        externalSet,
        dryRun
      })
    }
  );

  // 执行后再扫一遍，报告「实际」状态
  let after = null;
  if (!dryRun) {
    try {
      after = scan({ home, repo, repoSkills, container, externalSet, force });
    } catch {
      after = null;
    }
  }

  const verb = dryRun ? '（dry-run，未做任何修改）' : '';
  const actualLine =
    `${dryRun ? '将' : '实际'}：建 ${result.count.created} 个 / 删悬空 ${result.count.pruned} 个 / 跳过 ${result.count.skipped} 个（requires）/ 冲突 ${result.count.conflicts} 个（未处理）${verb}`;
  const afterLine = after
    ? `复检：已链接 ${countState(after, 'linked')}/${after.names.length}，悬空 ${after.dangling.length}，冲突 ${after.conflicts.length}，外部管理 ${after.external.length}`
    : '复检：已跳过（dry-run）';

  const payload = {
    // ok 的判据必须与 bootstrap-skills.mjs 完全一致（S2）：只按 errors 判会让 apply --json
    // 在「73 个实体技能全是冲突、一个链接都没换」时仍报 ok:true / exit 0，
    // 人和 CI 都会以为迁移完成。冲突与指向别处都是「有事没办成」。
    ok:
      result.errors.length === 0 &&
      plan.entryBlocks.length === 0 &&
      result.count.conflicts === 0 &&
      plan.wrongLinks.length === 0,
    command,
    dryRun,
    force,
    repo: report.repo,
    repoSource: report.repoSource,
    container,
    home,
    plan: {
      create: plan.create.length,
      recreate: plan.recreate.length,
      prune: plan.prune.length,
      skip: plan.skipped.length,
      conflicts: plan.conflicts.length,
      wrongLinks: plan.wrongLinks.length,
      adopt: (plan.relinkWrong || []).length,
      entryLinks: plan.entriesToCreate.length,
      entryBlocks: plan.entryBlocks.length
    },
    planned: {
      create: plan.create.map(x => ({ name: x.name, path: x.path, target: x.target })),
      recreate: plan.recreate.map(x => ({ name: x.name, path: x.path, target: x.target })),
      prune: plan.prune.map(x => ({ name: x.name, path: x.path, target: x.target })),
      skip: plan.skipped.map(x => ({ name: x.name, reasons: x.reasons })),
      conflicts: plan.conflicts.map(x => ({ name: x.name, path: x.path })),
      wrongLinks: plan.wrongLinks.map(x => ({ name: x.name, path: x.path, target: x.target })),
      adopt: (plan.relinkWrong || []).map(x => ({ name: x.name, path: x.path, target: x.target, from: x.from })),
      entryLinks: plan.entriesToCreate.map(x => ({ rel: x.rel, path: x.path, target: x.target })),
      entryBlocks: plan.entryBlocks.map(x => ({ rel: x.rel, path: x.path, detail: x.detail }))
    },
    actions: result.actions.map(a => ({ ...a })),
    count: result.count,
    errors: result.errors,
    after: after
      ? {
          linked: countState(after, 'linked'),
          pending: after.names.length - countState(after, 'linked'),
          dangling: after.dangling.length,
          conflicts: after.conflicts.length,
          nonManaged: after.external.length,
          ready: countState(after, 'linked') === after.names.length && after.dangling.length === 0
        }
      : null
  };

  if (wantJson) {
    process.stdout.write(JSON.stringify(payload, null, 2) + '\n');
    process.stderr.write(actualLine + '\n' + afterLine + '\n');
  } else {
    process.stdout.write(actualLine + '\n' + afterLine + '\n');
    if (result.errors.length) {
      process.stdout.write('执行中的问题（已跳过，未强行处理）：\n');
      for (const e of result.errors) process.stdout.write(`  ✗ ${e}\n`);
    }
    // 光报「跳过/冲突」用户不知道下一步做什么——这里按类别给可复制的指令。
    const unfinished = [];
    if (plan.conflicts.length) {
      unfinished.push(
        `  冲突 ${plan.conflicts.length} 个：容器里是实体目录，本工具不覆盖。确认内容已入库后，` +
          `用 node scripts/bootstrap-skills.mjs apply --migrate-entities 把它们整体移走再建链。`
      );
    }
    if (plan.wrongLinks.length) {
      unfinished.push(
        `  指向别处 ${plan.wrongLinks.length} 条：这些链接指向本仓库之外（多是旧部署残留），本工具不擅自改。` +
          `确认后加 --adopt-mislinked 重跑即可改回本仓库。`
      );
    }
    if (plan.entryBlocks.length) {
      for (const x of plan.entryBlocks) unfinished.push(`  入口 ${x.path}：${x.detail}`);
    }
    if (unfinished.length) {
      process.stdout.write('未完成（需要人工确认后才动）：\n' + unfinished.join('\n') + '\n');
    }
  }
  // 退出码必须与 payload.ok 逐字同源：只要有一项没办成（执行错误 / 被拦入口 / 冲突 / 指向别处）
  // 就不是 exit 0，否则脚本读退出码会以为部署成功（ok:false + exit:0 自相矛盾）。
  if (!payload.ok) return EXIT.applyFailed;
  if (!dryRun && after) {
    const ready = countState(after, 'linked') === after.names.length && after.dangling.length === 0;
    if (!ready) {
      // 计划执行完仍未就绪：说明有 requires 跳过、冲突或指向别处，需要显式说出，不装作成功
      if (!wantJson) process.stdout.write('提示：未全部链接属预期内情况（requires 不满足/冲突/指向别处），详见 status。\n');
    }
  }
  return EXIT.ok;
}

// countState() 已抽到 lib/skills-core.mjs。

process.exitCode = main();
