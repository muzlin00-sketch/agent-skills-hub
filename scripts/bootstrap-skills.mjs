#!/usr/bin/env node
/**
 * bootstrap-skills.mjs —— 「新机器接入」并成一条命令：clone -> status -> apply。
 *
 * 模型：全机只有一份实体仓库 <repo>/skills/<技能名>/；所有 agent 的入口都是指向它的链接。
 *   - 容器目录 ~/.agents/skills/ 是团队统一技能库，只放逐技能链接：
 *       <容器>/<name> -> <repo>/skills/<name>   （本工具负责维护）
 *     它不属于任何单一工具，卸掉某个 agent 不影响其他 agent。
 *   - 各工具的私有目录（如 ~/.codex/skills）是该工具的**视图**，不是总库：
 *       *.system 等工具自带的实体条目原样保留；其余同批技能逐个建链到仓库。
 *
 * 与 link.mjs 的关系：扫描 / 规划 / 守卫 / 执行全部来自 scripts/lib/skills-core.mjs，
 * 本文件只是「入口」——参数解析、仓库与容器定位、报告渲染、以及多出来的 clone 子命令。
 * 结构照搬 link.mjs，措辞保持一致，避免两个工具对同一台机器给出互相矛盾的说法。
 *
 * 设计红线（真实踩过的坑）：
 *   1. 先探测、后动作、必报告：空集也显式报告，绝不静默「全部通过」。
 *   2. 不判断内容：不做私有性判断、不做关键词扫描、不核对清单、不报告「排除了什么」。
 *   3. 按 requires 决定装什么：SKILL.md frontmatter 的 metadata.requires.{bins,skills,siblings}；
 *      本机不满足就不链接。不满足是正常状态，不是错误，也不叫「差异」。
 *   4. 幂等：重复运行零变更。
 *   5. 空集守卫：仓库 skills/ 不存在或为空 -> exit 2，「仓库无技能，拒绝执行」。
 *
 * 安全边界：只 unlink 那些「是链接 + 明确指向 <repo>/skills/ 下 + 目标已不存在」三重同时成立的条目；
 *          容器里的实体目录/文件一律不覆盖、不删除，遇到同名只报 conflict。
 *
 * 用法：
 *   node scripts/bootstrap-skills.mjs clone --remote <url> [--dir <path>] [--dry-run] [--json]
 *   node scripts/bootstrap-skills.mjs status [--profile <角色>] [--json]
 *   node scripts/bootstrap-skills.mjs apply  [--dry-run] [--force] [--profile <角色>] [--prune-out-of-scope] [--json]
 *   node scripts/bootstrap-skills.mjs --help
 *
 * 退出码：0 正常；1 用法或运行错误；2 仓库无技能（空集守卫）；3 计划已打印但执行中出错。
 *         status 永远 exit 0（与 link.mjs 一致），判成败看 --json 的 .ok 字段。
 *
 * 仓库路径解析顺序：AGENT_ASSET_REPO -> 本机配置（~/.agents/config/local.json，缺失回退旧 tool-paths.json）的
 * paths.asset-repo -> 报错退出。
 *   **不从容器已有链接反推**：链接近指向旧仓库时，反推会把已经不存在的路径当成真源（本机真实踩过：
 *   反推出 /private/tmp/old-repo-path/... 空壳，工具在空壳上「成功」了，真实仓库一条链接都没建）。
 *   新机器接入请用 `clone --remote <url>`，它会把 paths.asset-repo 写进配置，后续命令自然找到仓库。
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { configValue, containerExternal, getPath, loadToolPaths, toolPathsDefaultFile, toolPathsFile } from './lib/tool-paths-config.mjs';
import {
  // 常量与退出码
  DEFAULT_EXTERNAL, EXIT,
  // 动作层：守卫 / 扫描 / 规划 / 执行
  buildPlan, checkContainerBasics, checkRepoContainerOverlap, countState, ensureDir,
  executePlan, linkInfo, listRepoNames, lstatOrNull, makeLink, normalizeProfileName, outOfScopeGroups, samePath, scan, SCOPES, SCOPE_PROFILES, scopeGroups, syncToolView, unmetGroups
} from './lib/skills-core.mjs';

const NAME = 'bootstrap-skills.mjs';

/** 路径是不是（跟随链接后的）目录；权限不足按「不是」处理，错误留给后续报。 */
function isDirViaSafe(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** clone 的默认落点：仓库不该落在容器里，也不该散落在家目录根上。 */
const DEFAULT_CLONE_DIR = '~/.agents/repo/agent-assets';

/**
 * 仓库自身的版本状态。**只在 status 里报，apply 绝不自动 pull**：
 * 「改完」不等于「可以更新别人的机器」，什么时候同步由人决定（AGENTS.md 的远端红线）。
 * 这不属于「判断内容」，只是把 git 自己说过的话转述一遍，让每台机器都能看出自己落后多少。
 */
function readRepoVersion(repo) {
  if (!repo || !fs.existsSync(path.join(repo, '.git'))) return {isGit: false, head: null, branch: null, behind: null, reason: '不是 git 仓库'};
  const git = (...args) => {
    const r = spawnSync('git', ['-C', repo, ...args], {encoding: 'utf8', timeout: 5000, windowsHide: true});
    if (r.error || r.status !== 0) return null;
    return String(r.stdout || '').trim();
  };
  const head = git('rev-parse', '--short', 'HEAD');
  const branch = git('rev-parse', '--abbrev-ref', 'HEAD');
  if (!head) return {isGit: true, head: null, branch: null, behind: null, checkedAt: null, reason: 'git 命令不可用或仓库状态异常'};
  // 只看本地已有的远端跟踪引用，不联网：behind>0 说明「你落后已知的远端 N 个提交」。
  const behindRaw = branch && branch !== 'HEAD' ? git('rev-list', '--count', `HEAD..origin/${branch}`) : null;
  const n = behindRaw === null ? NaN : Number(behindRaw);
  // 远端引用最后一次是什么时候更新的：没有它，「未落后」只说明上一次 fetch 之后没变，
  // 不代表远端此刻也没变。用户看到「未落后」时最该知道的正是这个时间戳。
  const checkedAt = branch && branch !== 'HEAD' && Number.isInteger(n) ? git('log', '-1', '--format=%cI', '--date=iso-strict', `origin/${branch}`) : null;
  return {
    isGit: true,
    head,
    branch: branch || null,
    behind: Number.isInteger(n) ? n : null,
    checkedAt: checkedAt || null,
    reason: Number.isInteger(n)
      ? (n > 0 ? `落后 origin/${branch} ${n} 个提交（本工具不自动拉取，按需自行 git pull）` : `未落后于本地已知的远端引用${checkedAt ? `（该引用更新于 ${checkedAt}，更早的变动需先 git fetch）` : ''}`)
      : '没有远端跟踪引用'
  };
}

/** 退出码 -> --json 里的 error 短标识（整份工具统一这套词，人类可读原因放 message）。 */
const ERROR_SLUG = {
  [EXIT.error]: 'clone-failed',
  [EXIT.emptyRepo]: 'empty-repo',
  [EXIT.applyFailed]: 'apply-failed'
};

// ---------------------------------------------------------------- 仓库 / 容器定位

/** 把配置里的路径写法（~/xxx、相对配置文件的相对路径、绝对路径）解析成绝对路径。 */
function expandConfiguredPath(raw, home, cfgFile) {
  let p = String(raw).trim();
  if (p === '~') p = home;
  else if (p.startsWith('~/') || p.startsWith('~\\')) p = path.join(home, p.slice(2));
  else if (!path.isAbsolute(p) && cfgFile) p = path.resolve(path.dirname(cfgFile), p);
  else p = path.resolve(p);
  return p;
}

/**
 * 仓库根解析：AGENT_ASSET_REPO -> paths.asset-repo -> 失败（由调用方报错）。
 * 刻意**不做**「从容器链接反推」：那会把只存在于历史链接里的旧路径当成真源。
 * 这里只认「有 skills/ 子目录」的候选；环境变量给了但无效时会继续尝试配置，并把原因记进 steps。
 */
function resolveRepo(home) {
  const steps = [];

  // 1. 环境变量
  // 定位口径：仓库目录存在即可定位（能说出具体路径才有诊断价值）；
  // 「有没有 skills/、里面有没有技能」交给后面的空集守卫去分档报错——
  // 定位阶段就返回 repo-not-found，会把「空仓库」误报成「找不到仓库」，退出码也跟着错。
  const envRepo = process.env.AGENT_ASSET_REPO;
  if (envRepo && envRepo.trim()) {
    const p = path.resolve(envRepo.trim());
    const ok = fs.existsSync(p) && isDirViaSafe(p);
    steps.push({ source: 'env', detail: 'AGENT_ASSET_REPO', path: p, ok });
    if (ok) return { repo: p, source: 'env', steps, configFile: null };
  } else {
    steps.push({ source: 'env', detail: 'AGENT_ASSET_REPO（未设置）', path: null, ok: false });
  }
  // AGENT_ASSET_REPO 一旦设置就不再回落到配置：显式指定却失效，应当说清楚而不是悄悄换一个仓库。
  if (envRepo && envRepo.trim()) {
    steps.push({ source: 'config', detail: '跳过 paths.asset-repo（AGENT_ASSET_REPO 已设置）', path: null, ok: false });
    return { repo: null, source: null, steps, configFile: null };
  }

  // 2. 本机配置（统一内核：local.json 优先，旧 tool-paths.json 只读回退；两者都没有时看注册表默认值）
  const cfg = loadToolPaths(home);
  const cfgRepo = configValue(home, 'paths.asset-repo');
  if (typeof cfgRepo === 'string' && cfgRepo.trim()) {
    const p = expandConfiguredPath(cfgRepo, home, cfg.file);
    const ok = fs.existsSync(p) && isDirViaSafe(p);
    steps.push({
      source: 'config',
      detail: `${cfg.file || '(未找到配置文件)'} 的 paths.asset-repo`,
      path: p,
      ok
    });
    if (ok) return { repo: p, source: 'config', steps, configFile: cfg.file };
  } else if (cfg.file) {
    steps.push({ source: 'config', detail: `${cfg.file} 中没有 paths.asset-repo`, path: null, ok: false });
  } else {
    steps.push({ source: 'config', detail: `未找到本机配置 ${toolPathsDefaultFile(home)}`, path: null, ok: false });
  }

  return { repo: null, source: null, steps, configFile: cfg.file };
}

function describeSource(source) {
  switch (source) {
    case 'env':
      return '环境变量 AGENT_ASSET_REPO';
    case 'config':
      return '本机配置（~/.agents/config/local.json）的 paths.asset-repo';
    case 'clone':
      return '本次 clone 指定';
    default:
      return '未知';
  }
}

/** 报错文案：仓库找不到时把试过的路径和三种配置方式都列出来，不让人猜。 */
function repoNotFoundMessage(repoInfo, home) {
  return [
    '无法定位技能资产仓库。已尝试：',
    ...repoInfo.steps.map(
      s => `  - ${describeSource(s.source)}：${s.detail}${s.path ? ` -> ${s.path}` : ''}${s.ok ? '' : s.path ? '（该路径不是已存在的目录）' : '（未配置）'}`
    ),
    '',
    '本工具不从容器已有链接反推仓库路径（旧链接可能指向已经不存在的路径）。请用以下任意一种方式配置：',
    '  1) 新机器接入：node scripts/bootstrap-skills.mjs clone --remote <仓库地址>',
    `  2) 常规做法：在 ${toolPathsDefaultFile(home)} 写入对象 {"paths": {"asset-repo": "<仓库路径>"}}（本机事实归本机配置，换机器只改这一份）`,
    '  3) 临时覆盖：只在本次命令或本会话用环境变量 AGENT_ASSET_REPO=<仓库路径>，别固化进 shell 配置'
  ].join('\n');
}

/**
 * 容器路径：AGENT_SKILLS_CONTAINER -> paths.skills-container -> <home>/.agents/skills。
 *
 * 默认放在 ~/.agents/skills 而不是某个工具自己的目录：这是团队的统一技能库，
 * 不属于任何单一工具。各 agent（codex / claude / zcode）的技能入口都链接到这里，
 * 卸掉任何一个工具都不会影响其他工具。
 *
 * 早先默认是 ~/.codex/skills，导致所有工具都依赖 Codex 的目录——把工具的私有路径
 * 当成了总库位置，既是命名误导也是耦合。
 */
/**
 * 需要跟随总库同步的技能视图目录。
 *
 * 这些是**工具自己的**技能目录，里面可能混着工具自带的内置条目（Codex 的 .system）。
 * 总库（~/.agents/skills）建好之后，把同一批技能链接同步过来，让工具看到的内容一致。
 * 目录不存在就跳过——没装那个工具。
 */
function toolViewDirs(home, container) {
  const containerKey = path.resolve(container);
  // 只维护 Codex：它有自带的 .system 内置技能，需要混合视图。
  // DSH / Claude / ZCode 没有这种私有内置目录，它们的入口是整目录链接到总库（见 link-agents.mjs），
  // 不需要逐技能同步——早先这里凭空列了 ~/.dsh/skills，那个目录并不存在。
  return [path.join(home, '.codex', 'skills')]
    .map(p => path.resolve(p))
    .filter(p => p !== containerKey);
}

function resolveContainer({ home, data }) {
  if (process.env.AGENT_SKILLS_CONTAINER && process.env.AGENT_SKILLS_CONTAINER.trim()) {
    return { container: path.resolve(process.env.AGENT_SKILLS_CONTAINER.trim()), source: 'env' };
  }
  const cfgContainer = getPath(data, 'paths.skills-container');
  if (typeof cfgContainer === 'string' && cfgContainer.trim()) {
    return { container: expandConfiguredPath(cfgContainer, home, null), source: 'config' };
  }
  return { container: path.join(home, '.agents', 'skills'), source: 'default' };
}

function describeContainerSource(source) {
  switch (source) {
    case 'env':
      return '环境变量 AGENT_SKILLS_CONTAINER';
    case 'config':
      return '本机配置（~/.agents/config/local.json）的 paths.skills-container';
    default:
      return '默认 <home>/.agents/skills（团队统一技能库）';
  }
}

// ---------------------------------------------------------------- 机器角色

/**
 * 决定本机装哪些 scope 的技能。
 * 顺序：--profile 参数 > 本机配置的 host.role > 旧键 host.profile / paths.profile > 不裁剪。
 * 不设就不裁剪，这是刻意的：角色是**本机事实**，不该由仓库替某台机器猜；
 * 猜错会让技能在别的机器上静默消失，比多装几个难查得多。
 *
 * host.role 排在最前：它是「这台机器是什么角色」的唯一权威键（`host.role` 另有 `unknown`，
 * 视同未设）。以前这里只读 host.profile，于是只写了 host.role 的机器会静默地完全不裁剪——
 * 同一台机器在文档里是 personal、在链接裁剪里是「未设」，没人看得出来。
 */
/**
 * 只读本机 local.json 里**实际写过**的键，不落注册表默认值。
 *
 * 为什么要单独一个函数：configValue() 在键没配置时返回注册表默认值，而 host.role 的
 * 默认是 work。若直接用它判断「用户显式选了什么」，旧键 host.profile 永远轮不到——
 * 显式写了 host.profile: personal 的机器会被静默按 work 裁剪。
 */
function readExplicitLocalValue(home, keys) {
  try {
    const file = path.join(home, '.agents', 'config', 'local.json');
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (const key of keys) {
      const parts = key.split('.');
      let cur = raw;
      for (const p of parts) {
        if (cur == null || typeof cur !== 'object') { cur = null; break; }
        cur = cur[p];
      }
      if (cur != null && String(cur).trim() !== '') return String(cur).trim();
    }
    return '';
  } catch {
    return '';
  }
}

function resolveProfile(home, flagProfile) {
  if (flagProfile) return normalizeProfileName(flagProfile);
  try {
    // 先读本机配置里**显式写过**的值，两个键都写过时 host.role 权威。
    // 不能直接用 configValue()——它在没配置时会返回注册表默认值，
    // 而 host.role 的默认是 work，那样旧键 host.profile 就永远轮不到，
    // 显式写了 host.profile: personal 的机器会被静默按 work 裁剪。
    const explicit = readExplicitLocalValue(home, ['host.role', 'host.profile']);
    if (explicit) {
      const name = normalizeProfileName(explicit);
      // unknown 是「还没认出来」，不是一种角色；当成未设。
      if (name && name !== 'unknown') return name;
    }
    // 没有显式配置就用默认值（注册表里 host.role 缺省 work）。
    // 工作电脑是普遍情况，私人机是例外且必须显式声明。
    const fallback = normalizeProfileName(configValue(home, 'host.role'));
    return fallback && fallback !== 'unknown' ? fallback : '';
  } catch {
    return '';
  }
}

// ---------------------------------------------------------------- 报告格式化

function summarize({ scan: st, repoInfo, container, home, force }) {
  const counts = {
    repoSkills: st.names.length,
    linked: 0,
    pending: 0,
    pendingActive: 0,
    skippedRequires: 0,
    skippedScope: 0,
    outOfScopeLinked: 0,
    dangling: st.dangling.length,
    nonManaged: st.external.length,
    conflicts: st.conflicts.length,
    wrongLinks: st.wrongLinks.length
  };
  for (const s of st.skills.values()) {
    if (s.state === 'linked') counts.linked++;
    else if (s.state === 'missing') {
      counts.pending++;
      if (!s.skippedByRequires && !s.skippedByScope) counts.pendingActive++;
    } else if (s.state === 'conflict' || s.state === 'wrongLink') {
      counts.pending++;
    }
  }
  for (const s of st.skills.values()) {
    if (s.skippedByRequires) counts.skippedRequires++;
    if (s.skippedByScope) counts.skippedScope++;
    if (s.outOfScopeLinked) counts.outOfScopeLinked++;
  }

  return {
    // ok 只反映「本工具该做/能做的事是否做完」：requires 不满足是正常状态，不计入未就绪。
    // outOfScopeLinked 计入：只有设了 profile 才会出现，说明「本机角色与容器现状不符」，
    // 不报出来就等于设了 profile 也看不出任何变化（默认只报不动，清理走 --prune-out-of-scope）。
    ok:
      counts.pendingActive === 0 &&
      counts.dangling === 0 &&
      counts.conflicts === 0 &&
      counts.wrongLinks === 0 &&
      counts.outOfScopeLinked === 0 &&
      !st.unreadable,
    repo: repoInfo.repo,
    repoSource: repoInfo.source,
    container,
    home,
    force: !!force,
    counts
  };
}

/**
 * 工具视图里不属于仓库的条目（如手工装到 ~/.codex/skills 的第三方技能）。
 *
 * 为什么状态里要报它：视图（~/.codex/skills）与总库（~/.agents/skills）内容一致才对，
 * 但第三方技能只可能出现在视图里。总库扫描看不到它们，状态就少报一块，
 * 排查时看到「外部管理 0」会以为没有，实际有一个。
 */
function viewExternalEntries(ctx) {
  // 注意：report.counts.repoSkills 是**数量**（数字），仓库技能的路径是 ctx.repoSkills。
  const { container, repoSkills } = ctx;
  const repoNames = new Set();
  try {
    for (const n of fs.readdirSync(repoSkills)) {
      if (n === 'README.md') continue;
      repoNames.add(n);
    }
  } catch { /* 读不到就当空集，宁可少报也不要把仓库技能误报成外部 */ }
  const external = new Set(['.system']);
  try {
    for (const e of containerExternal(ctx.home, ['.system'])) external.add(e);
  } catch { /* 配置读不到就只认 .system */ }
  const out = [];
  for (const dir of toolViewDirs(ctx.home, container)) {
    let names = [];
    try { names = fs.readdirSync(dir); } catch { continue; }
    for (const n of names) {
      if (n.startsWith('.')) continue;
      if (repoNames.has(n)) continue;
      // 已登记为 external 的照样要报——它们正是「工具自带/手工装的技能」，
      // 总库扫描看不到，只有视图里才有。跳过的只是「仓库技能与无关文件」。
      const at = path.join(dir, n);
      let st = null;
      try { st = fs.lstatSync(at); } catch { continue; }
      out.push({ name: n, dir, link: st.isSymbolicLink() });
    }
  }
  return out;
}

function printStatusText(ctx) {
  const { report, scan: st, containerSource, repoSkills } = ctx;
  const c = report.counts;
  const out = [];
  out.push(`仓库：${report.repo}`);
  out.push(`  路径来源：${describeSource(report.repoSource)}`);
  out.push(`  技能目录：${repoSkills}`);
  out.push(`  技能数：${c.repoSkills}`);
  if (ctx.repoVersion) out.push(`  版本：${ctx.repoVersion.head || '-'}${ctx.repoVersion.branch ? ` (${ctx.repoVersion.branch})` : ''} — ${ctx.repoVersion.reason}`);
  out.push(`容器：${report.container}`);
  out.push(`  路径来源：${describeContainerSource(containerSource)}`);
  {
    // 让报告自己说清「有没有按角色裁剪」：未设与「三样全装」在行为上一样，
    // 但一个是没配、一个是明确声明，排障时区别很大。
    const scopes = SCOPE_PROFILES[normalizeProfileName(ctx.profile)] || [];
    const all = SCOPES.every(x => scopes.includes(x));
    out.push(
      ctx.profile
        ? `本机角色：${ctx.profile}（装 ${scopes.join(' / ')}${all ? '，三样全装＝等于不裁剪' : ''}；写在本机配置的 host.role，未设时读 host.profile）`
        : '本机角色：未设（不按 scope 裁剪；要裁剪就写本机配置的 host.role）'
    );
  }
  out.push('');
  out.push('分类：');
  out.push(`  已正确链接：${c.linked}`);
  out.push(
    `  待建链接：${c.pendingActive}` +
      (c.skippedRequires ? `（另有 ${c.skippedRequires} 个因 requires 不满足暂不链接）` : '') +
      (c.skippedScope ? `（另有 ${c.skippedScope} 个不属于本机角色，见下）` : '')
  );
  if (c.conflicts) out.push(`  冲突（容器里同名实体，未覆盖）：${c.conflicts}`);
  if (c.wrongLinks) out.push(`  指向别处（需人工确认，不自动改）：${c.wrongLinks}`);
  out.push(`  悬空链接（指向仓库但目标已删）：${c.dangling}`);
  const viewExt = viewExternalEntries(ctx);
  // 同一个外部条目会同时出现在总库与 Codex 视图里（私人技能、.system 都如此），
  // 按名字去重再报，否则显示成「8 个」实际只有 4 个，会让人以为装重了。
  const names = [...new Set([...st.external.map(e => e.name), ...viewExt.map(e => e.name)])];
  const totalExternal = names.length;
  out.push(`  外部管理技能：${totalExternal}${totalExternal ? `（${names.join(', ')}）` : ''}`);
  for (const e of viewExt) {
    const where = e.dir.replace(ctx.home, '~');
    out.push(`    · ${e.name}：${where}${e.link ? '（链接）' : '（实体）'}，不在仓库里，属该工具自带/手工安装，本工具不碰`);
  }
  out.push('');

  const scopes = scopeGroups(st);
  if (scopes.length) {
    out.push('按 scope 跳过（不属于本机角色，属正常状态；--profile 决定装哪些）：');
    for (const g of scopes) out.push(`  ${g.scope}: ${g.skills.length} 个（${g.skills.join(', ')}）`);
    out.push('');
  }

  const outOfScope = outOfScopeGroups(st);
  if (outOfScope.length) {
    out.push('已装但已越界（本机角色与容器现状不符，本工具默认不动）：');
    for (const g of outOfScope) out.push(`  ${g.scope}: ${g.skills.length} 个（${g.skills.join(', ')}）`);
    out.push('  处置：确认不再需要就跑 `node scripts/bootstrap-skills.mjs apply --prune-out-of-scope`（只摘链接，仓库内容不动）；');
    out.push('  若这些技能本机确实要用，改回 `paths.profile`（写 personal 即不裁剪）或去掉该键。');
    out.push('');
  }

  const groups = unmetGroups(st);
  if (groups.length) {
    out.push('按 requires 跳过（本机不满足，属正常状态）：');
    for (const g of groups) out.push(`  ${g.label}: ${g.skills.length} 个（${g.skills.join(', ')}）`);
    out.push('');
  }
  if (st.conflicts.length) {
    out.push('冲突明细（原样保留，不做任何修改）：');
    for (const x of st.conflicts) out.push(`  ${x.name}: ${x.path}`);
  }
  if (st.wrongLinks.length) {
    out.push('指向别处的链接（原样保留，需人工确认）：');
    for (const x of st.wrongLinks) out.push(`  ${x.name}: ${x.path} -> ${x.target || '(无法解析)'}`);
  }
  if (st.dangling.length) {
    out.push('悬空链接明细（apply 会逐个清理）：');
    for (const x of st.dangling) out.push(`  ${x.name}: ${x.path} -> ${x.target}`);
  }
  if (st.unreadable) {
    out.push(`容器不可读：${st.unreadable.path}（${st.unreadable.error}）`);
  }

  out.push('');
  if (report.ok) {
    out.push('结论：全部就绪 ✅（未做任何修改，status 只读）');
    if (c.skippedRequires) out.push(`说明：${c.skippedRequires} 个技能因 requires 不满足未链接，属正常状态，不算问题。`);
  } else {
    out.push(`结论：有需要处理的项目（见上）；运行 \`node scripts/${NAME} apply\` 处理可安全处理的部分。`);
    if (c.pendingActive === 0 && c.dangling === 0 && !st.unreadable) {
      out.push('注意：剩余项目本工具不会自动改（冲突/指向别处），需人工确认。');
    }
  }
  return out.join('\n');
}

function printPlanText(plan) {
  const out = [];
  // 「指向别处」不在计划里（不自动改），但必须出现在计划行里：否则 49 个悬空/错位链接
  // 会让「建了 10 个、就绪 10/87」看起来像正常裁剪，用户不会想到还有 49 条要人工处理。
  const wrong = (plan.wrongLinks || []).length;
  // 「跳过」里混着两种正常裁剪（requires 不满足 / scope 不属于本机角色），
  // 分开写：混成一个数会让人以为技能丢了，也会掩盖真正该关注的依赖缺失。
  const byScope = plan.skipped.filter(x => x.scope).length;
  const byReq = plan.skipped.length - byScope;
  const skipLine = `跳过 ${plan.skipped.length} 个（${[byReq ? `requires 不满足 ${byReq}` : '', byScope ? `不属于本机角色 ${byScope}` : ''].filter(Boolean).join(' / ') || '无'}）`;
  const scopePrune = (plan.pruneOutOfScope || []).length;
  out.push(
    `计划：将建 ${plan.create.length + plan.recreate.length} 个 / 将删 ${plan.prune.length} 个悬空 / ${scopePrune ? `摘越界 ${scopePrune} 个 / ` : ''}${skipLine} / 冲突 ${plan.conflicts.length} 个（不处理）/ 指向别处 ${wrong} 个（需人工确认，见 status）`
  );
  for (const x of plan.create) out.push(`  + ${x.path} -> ${x.target}`);
  for (const x of plan.recreate) out.push(`  + ${x.path} -> ${x.target}（重建：原链接已悬空）`);
  for (const x of plan.prune) out.push(`  - ${x.path}（悬空 -> ${x.target}）`);
  for (const x of plan.pruneOutOfScope || []) out.push(`  - ${x.path}（越界 ${x.scope} -> 摘掉链接，仓库内容不动）`);
  for (const x of plan.skipped) out.push(`  · 跳过 ${x.name}（${x.reasons.join('；')}）`);
  for (const x of plan.conflicts) out.push(`  ! 冲突 ${x.path}（容器里是实体，保留不动）`);
  if (wrong) out.push(`  ? 指向别处 ${wrong} 条不自动改：这是另一套部署留下的链接，本工具不判断该保留哪份，请人工决定后重跑`);
  return out.join('\n');
}

// ---------------------------------------------------------------- 结构校验（仓库 + 容器）

/**
 * 仓库与容器都定位到之后、任何扫描之前的结构校验。返回 { error, payload } 或 { repo, repoSkills, container, ... }。
 * 顺序：容器自身形态 -> 容器与仓库重叠，两道缺一不可（容器是唯一允许写链接的位置）。
 */
function validateStructure({ home, repo, repoSkills, container }) {
  const containerBad = checkContainerBasics(container, home);
  if (containerBad) {
    return {
      error: {
        code: EXIT.error,
        message: `容器路径不可用：${containerBad}；请通过 AGENT_SKILLS_CONTAINER 指向形如 <home>/.agents/skills 的目录`
      }
    };
  }
  const overlapBad = checkRepoContainerOverlap({ repo, repoSkills, container });
  if (overlapBad) {
    return { error: { code: EXIT.error, message: `容器路径不可用：${overlapBad}` } };
  }
  return null;
}

/** 空集守卫：仓库 skills/ 不存在或没有含 SKILL.md 的目录 -> EXIT.emptyRepo。 */
function emptyRepoPayload({ command, repo, repoInfo, container, repoSkills }) {
  const why = fs.existsSync(repoSkills) ? `${repoSkills} 下没有任何含 SKILL.md 的技能目录` : `${repoSkills} 不存在`;
  return {
    ok: false,
    command,
    error: 'empty-repo',
    message: `仓库无技能，拒绝执行（${why}）`,
    repo,
    repoSource: repoInfo ? repoInfo.source : null,
    container,
    repoSkills
  };
}

// ---------------------------------------------------------------- 配置写回（clone 用）

/**
 * 把 clone 到的仓库写进本机配置的 paths.asset-repo（~/.agents/config/local.json；已有旧 tool-paths.json 时沿用原文件，避免两份配置并存）。
 * 只动这一个键，其余键原样保留；已有配置文件时先备份再写（改关键配置前先备份）。
 * 冲突（该键已存在且指向别处）时不覆盖，报出来让人决定。
 * 返回 { ok, path, backup, error, conflict }。
 */
function writeAssetRepoConfig(home, repo) {
  // 已有配置（local.json 或只读回退命中的旧 tool-paths.json）就沿用原文件，否则新建 local.json。
  const existing = loadToolPaths(home).file;
  const file = existing || toolPathsDefaultFile(home);
  let data = {};
  let existed = false;
  if (fs.existsSync(file)) {
    existed = true;
    let text;
    try {
      text = fs.readFileSync(file, 'utf-8');
    } catch (e) {
      return { ok: false, error: `读取配置文件失败：${e.message}` };
    }
    try {
      data = JSON.parse(text);
    } catch (e) {
      // 坏 JSON 不覆盖：覆盖等于把用户写的其它配置一起弄丢。
      return { ok: false, error: `配置文件不是合法 JSON，拒绝覆盖：${file}（${e.message}）` };
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      return { ok: false, error: `配置文件顶层不是对象，拒绝覆盖：${file}` };
    }
  }
  if (!data.paths || typeof data.paths !== 'object' || Array.isArray(data.paths)) data.paths = {};
  const current = data.paths['asset-repo'];
  if (typeof current === 'string' && current.trim() && !samePath(expandConfiguredPath(current, home, existed ? file : null), repo)) {
    return {
      ok: false,
      conflict: true,
      path: file,
      error: `配置里 paths.asset-repo 已指向 ${current}，与本次 clone 的 ${repo} 不同；未覆盖，请人工确认`
    };
  }
  data.paths['asset-repo'] = repo;
  let backup = null;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (existed) {
      backup = `${file}.bak-${Date.now()}`;
      fs.copyFileSync(file, backup);
    }
    fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n', 'utf-8');
  } catch (e) {
    return { ok: false, path: file, error: `写入配置文件失败：${e.message}` };
  }
  return { ok: true, path: file, backup };
}

// ---------------------------------------------------------------- clone

/** 目录是否像一个仓库根：有 .git 且至少有一个技能目录。 */
function looksLikeRepo(dir) {
  return fs.existsSync(path.join(dir, 'skills')) && listRepoNames(path.join(dir, 'skills')).length > 0;
}

/** 目录是否已存在且是 git 工作树。 */
function isGitWorkTree(dir) {
  const st = lstatOrNull(dir);
  if (!st || !st.isDirectory()) return false;
  return fs.existsSync(path.join(dir, '.git')) || fs.existsSync(path.join(dir, 'skills', '.git'));
}

/**
 * git clone --remote <url> --dir <path>。只做这一次外部动作，参数数组直传、不经 shell。
 * 返回 { ok, error, detail }。
 */
function gitClone(remote, dir, { dryRun }) {
  if (dryRun) return { ok: true, planned: true };
  try {
    ensureDir(path.dirname(dir));
  } catch (e) {
    return { ok: false, error: `无法创建父目录 ${path.dirname(dir)}：${e.message}` };
  }
  const r = spawnSync('git', ['clone', '--', remote, dir], { encoding: 'utf-8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  if (r.error) {
    return { ok: false, error: `无法执行 git：${r.error.message}（请确认已安装 git 并在 PATH 中）` };
  }
  if (r.status !== 0) {
    const detail = `${r.stderr || ''}${r.stdout || ''}`.trim().split('\n').slice(-3).join('\n');
    return { ok: false, error: `git clone 失败（退出码 ${r.status}）${detail ? `：\n${detail}` : ''}` };
  }
  return { ok: true };
}

/** clone 子命令：返回 { code, payload, text }。 */
function runClone({ home, flags, wantJson }) {
  const remote = flags['--remote'];
  const dirArg = flags['--dir'] || DEFAULT_CLONE_DIR;
  const dryRun = !!flags['--dry-run'];
  const dir = expandConfiguredPath(dirArg, home, null);
  const out = { ok: false, command: 'clone', dryRun, remote, dir, container: null, cloned: false, skippedClone: false, config: null, apply: null };

  // 落点不能在容器里：容器只放链接，clone 一个仓库进去会让扫描把仓库当容器条目。
  const containerGuess = resolveContainer({ home, data: safeConfig(home) }).container;

  const fail = (code, message, extra = {}) => {
    // error 字段用短标识（与 status/apply 的 'repo-not-found'/'empty-repo' 同一套），
    // 人话放 message；两者都不占 code 位，退出码才是唯一判据。
    const { payload: extraPayload, ...rest } = extra;
    Object.assign(out, { ok: false, error: ERROR_SLUG[code] || 'clone-failed', message }, rest);
    return {
      code,
      payload: wantJson ? (extraPayload ? { ...extraPayload, ...out } : { ...out }) : null,
      text: wantJson ? '' : message
    };
  };

  if (!remote || !remote.trim()) return fail(EXIT.error, 'clone 需要 --remote <url>（例：node scripts/bootstrap-skills.mjs clone --remote git@host:agent-skills-hub.git）');

  // 落点是否落在容器内（含反向：容器在落点里）
  {
    const dk = path.resolve(dir);
    const ck = path.resolve(containerGuess);
    if (dk === ck || dk.startsWith(ck + path.sep) || ck.startsWith(dk + path.sep)) {
      return fail(EXIT.error, `clone 落点 ${dir} 与容器 ${containerGuess} 重叠；仓库必须独立于容器之外（默认落点 ${DEFAULT_CLONE_DIR}）`);
    }
  }

  // 已存在的目录：是 git 仓库就跳过克隆；是别的目录就拒绝（绝不覆盖既有目录）。
  const dirSt = lstatOrNull(dir);
  if (dirSt) {
    if (isGitWorkTree(dir)) {
      out.skippedClone = true;
    } else if (dirSt.isDirectory() && fs.readdirSync(dir).length === 0) {
      // 空目录：git clone 允许落到已存在的空目录里，继续走克隆
    } else {
      return fail(EXIT.error, `目标目录已存在且不是 git 仓库：${dir}；不覆盖既有目录，请换 --dir 或先人工确认`);
    }
  }

  if (!out.skippedClone) {
    const r = gitClone(remote.trim(), dir, { dryRun });
    if (!r.ok) return fail(EXIT.error, `克隆失败：${r.error}`);
    out.cloned = true;
    if (dryRun) {
      out.ok = true;
      out.planned = { clone: { remote: remote.trim(), dir }, apply: 'follows' };
      return { code: EXIT.ok, payload: { ...out }, text: `计划：git clone ${remote.trim()} -> ${dir}，随后自动 apply（dry-run，未做任何修改）` };
    }
  }

  // 克隆结果要验内容：目录存在不代表有技能（空仓库/克隆了错的分支/克隆了个没有 skills/ 的东西）。
  // 技能数为 0 一律走空集守卫 EXIT.emptyRepo，与 apply/status 同一个口径，不另造失败语义。
  // isGitWorkTree 已确认这里是 git 工作树，所以「缺 skills/」不是路径写错，而是仓库确实是空的。
  if (!looksLikeRepo(dir)) {
    const repoSkills = path.join(dir, 'skills');
    const why = fs.existsSync(repoSkills) ? `${repoSkills} 下没有任何含 SKILL.md 的技能目录` : `${repoSkills} 不存在`;
    const payload = emptyRepoPayload({ command: 'clone', repo: dir, repoInfo: { source: 'clone' }, container: containerGuess, repoSkills });
    // 空仓库在写配置之前就返回：否则会留下一个指向空壳仓库的 paths.asset-repo，
    // 让后续 status 一直报「仓库无技能」。容器与配置都保持未修改。
    return fail(EXIT.emptyRepo, `仓库无技能，拒绝执行\n  仓库：${dir}（本次克隆）\n  原因：${why}\n  未修改容器与配置。`, {
      repo: dir,
      payload
    });
  }

  // 写回配置，让后续 status/apply/link 不用再设环境变量。
  // dry-run 只演算不落盘：否则「看一眼会做什么」会顺手改掉本机配置。
  const cfg = dryRun
    ? { ok: true, path: loadToolPaths(home).file || toolPathsDefaultFile(home), backup: null, planned: true }
    : writeAssetRepoConfig(home, dir);
  out.config = cfg;
  if (!cfg.ok) {
    return fail(EXIT.error, `仓库已克隆到 ${dir}，但${cfg.error}；可临时用 AGENT_ASSET_REPO=${dir} 继续`, { repo: dir });
  }

  // 克隆成功后自动 apply：环境变量优先级高于配置，这里显式指向刚克隆的仓库。
  const applyEnv = { AGENT_ASSET_REPO: dir };
  const applyResult = runApplyCore({ home, env: applyEnv, flags, wantJson });
  out.repo = dir;
  out.apply = {
    code: applyResult.code,
    ok: applyResult.payload ? applyResult.payload.ok : null,
    count: applyResult.payload ? applyResult.payload.count : null,
    plan: applyResult.payload ? applyResult.payload.plan : null,
    errors: applyResult.payload ? applyResult.payload.errors : null
  };
  out.ok = applyResult.code === EXIT.ok;
  const text = [
    `${out.cloned ? '已克隆' : '已存在（跳过克隆）'}：${dir}`,
    `配置已写回：${cfg.path}${cfg.backup ? `（原文件已备份为 ${cfg.backup}）` : ''}`,
    '',
    applyResult.text
  ].join('\n');
  return { code: applyResult.code, payload: { ...out }, text };
}

/** 读配置但绝不抛错（clone 只用它猜容器位置做重叠校验）。 */
function safeConfig(home) {
  try {
    return loadToolPaths(home).data || {};
  } catch {
    return {};
  }
}

// ---------------------------------------------------------------- apply / status 共用主体

/**
 * status / apply 的公共前半段：定位、校验、空集守卫、扫描。
 * 返回 { error: { code, message, payload? } } 或 { ok: true, ...ctx }。
 */
function prepare({ home, env, command, force, profile }) {
  const saved = {};
  for (const k of Object.keys(env || {})) {
    saved[k] = process.env[k];
    process.env[k] = env[k];
  }
  try {
    const cfg = loadToolPaths(home);
    const externalSet = new Set(containerExternal(home, DEFAULT_EXTERNAL));
    const repoInfo = resolveRepo(home);
    const { container, source: containerSource } = resolveContainer({ home, data: cfg.data });

    if (!repoInfo.repo) {
      return { error: { code: EXIT.error, message: '', payload: { ok: false, command, error: 'repo-not-found', repoSteps: repoInfo.steps }, text: repoNotFoundMessage(repoInfo, home) } };
    }
    const repo = repoInfo.repo;
    const repoSkills = path.join(repo, 'skills');
    const bad = validateStructure({ home, repo, repoSkills, container });
    if (bad) return { error: bad.error };

    const names = listRepoNames(repoSkills);
    if (names.length === 0) {
      const payload = emptyRepoPayload({ command, repo, repoInfo, container, repoSkills });
      return {
        error: {
          code: EXIT.emptyRepo,
          message: '',
          payload,
          text: `仓库无技能，拒绝执行\n  仓库：${repo}（来源：${describeSource(repoInfo.source)}）\n  原因：${payload.message.replace(/^.*?（/, '').replace(/）$/, '')}\n  未做任何修改。`
        }
      };
    }

    const st = scan({ home, repo, repoSkills, container, externalSet, force, profile: resolveProfile(home, profile) });
    const report = summarize({ scan: st, repoInfo, container, home, force });
    return { ok: true, repoInfo, repo, repoSkills, container, containerSource, externalSet, st, report, home, force, profile: resolveProfile(home, profile) };
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

function statusPayload({ command, ctx, wantJson }) {
  const { st, report, container, home, containerSource, repoSkills } = ctx;
  const payload = {
    ok: report.ok,
    command,
    repo: report.repo,
    repoSource: report.repoSource,
    repoSkillsCount: report.counts.repoSkills,
    repoSkills,
    container,
    containerSource,
    home,
    repoVersion: readRepoVersion(report.repo),
    profile: ctx.profile || null,
    profileScopes: SCOPE_PROFILES[normalizeProfileName(ctx.profile)] || null,
    counts: report.counts,
    requiresSkipped: unmetGroups(st).map(g => ({ missing: { kind: g.kind, name: g.name }, label: g.label, skills: g.skills })),
    skippedSkills: [...st.skills.values()].filter(s => s.skippedByRequires).map(s => ({ name: s.name, unmet: s.unmet })),
    scopeSkipped: [...st.skills.values()].filter(s => s.skippedByScope).map(s => ({ name: s.name, scope: s.scope, reason: s.scopeReason })),
    outOfScopeLinked: [...st.skills.values()].filter(s => s.outOfScopeLinked).map(s => ({ name: s.name, scope: s.scope, reason: s.outOfScopeReason })),
    dangling: st.dangling.map(d => ({ name: d.name, path: d.path, target: d.target })),
    conflicts: st.conflicts.map(c => ({ name: c.name, path: c.path, kind: c.kind })),
    wrongLinks: st.wrongLinks.map(w => ({ name: w.name, path: w.path, target: w.target })),
    nonManaged: st.external.map(e => ({ name: e.name, path: e.path, kind: e.kind })),
    unreadable: st.unreadable,
    // 按「仓库技能名」全量列出（含被判为外部管理的同名项），不遍历 st.skills，
    // 因为外部管理的同名技能已从 st.skills 里摘出，直接 get 会拿到 undefined。
    skills: listRepoNames(repoSkills).map(n => {
      const s = st.skills.get(n);
      if (!s) return { name: n, state: 'external', skippedByRequires: false, requires: null, unmet: [], detail: '外部管理条目，本工具不接管' };
      return { name: s.name, state: s.state, skippedByRequires: s.skippedByRequires, requires: s.requires, unmet: s.unmet || [], detail: s.detail || null };
    })
  };
  return payload;
}

/** apply 主体（clone 收尾也复用它）。返回 { code, payload, text }。 */
function runApplyCore({ home, env, flags }) {
  const wantJson = !!flags['--json'];
  const dryRun = !!flags['--dry-run'];
  const force = !!flags['--force'];
  const adoptMislinked = !!flags['--adopt-mislinked'];
  const pruneOutOfScope = !!flags['--prune-out-of-scope'];
  const migrateArg = flags['--migrate-entities'];

  const ctxResult = prepare({ home, env, command: 'apply', force, profile: flags['--profile'] });
  if (ctxResult.error) {
    const e = ctxResult.error;
    // e.message 对多数错误分支是空串（人类可读文本在 e.text 里），这里必须回落到 e.text，
    // 否则空仓库/结构非法等失败会变成「退出码正确但一个字的提示都没有」。
    const human = e.text || e.message || (e.payload && e.payload.message) || '未知错误';
    return { code: e.code, payload: e.payload ? { ...e.payload } : { ok: false, command: 'apply', error: human }, text: wantJson ? '' : human };
  }
  const ctx = ctxResult;
  const { st, report, container, repoSkills } = ctx;

  // 容器是符号链接时（典型：老架构里 ~/.agents/skills -> ~/.codex/skills），要先断开再建实体目录。
  // 不断开的话，建链会穿过链接写进它指向的工具目录，新架构就名存实亡——总库仍然寄生在某个工具名下。
  let containerDetach = null;
  try {
    const cst = fs.lstatSync(container);
    if (cst.isSymbolicLink()) {
      let target = null;
      try { target = fs.readlinkSync(container); } catch {}
      const resolvedTarget = (() => { try { return fs.realpathSync(container); } catch { return null; } })();
      containerDetach = { linkTarget: target, resolvedTarget };
    }
  } catch { /* 容器不存在：正常的全新机器，交给后面建 */ }

  // 容器是链接：断开并建实体目录，然后把原来指向的工具目录里属于仓库的链接搬过来。
  // 工具目录里的外部条目（.system 等）留在原处不动——它们本来就属于那个工具。
  if (containerDetach && !dryRun) {
    const oldDir = containerDetach.resolvedTarget;
    try {
      fs.unlinkSync(container);
    } catch (e) {
      return { code: EXIT.error, payload: { ok: false, command: 'apply', error: `无法断开容器链接 ${container}：${e.message}` }, text: wantJson ? '' : `无法断开容器链接：${e.message}` };
    }
    fs.mkdirSync(container, { recursive: true });
    containerDetach.oldDir = oldDir;
    // 关键：旧目录里的技能链接要先搬进新总库，否则新总库是空的，
    // 紧接着的视图同步会把旧目录里那批链接当成「总库没有」全部摘掉。
    // 只搬链接（指向仓库的），工具自带的外部条目留在原处。
    let moved = 0;
    if (oldDir && fs.existsSync(oldDir)) {
      for (const name of fs.readdirSync(oldDir)) {
        if (name.startsWith('.')) continue;
        const src = path.join(oldDir, name);
        const dst = path.join(container, name);
        let st = null;
        try { st = fs.lstatSync(src); } catch { continue; }
        if (!st.isSymbolicLink()) continue;
        if (lstatOrNull(dst)) continue;
        try {
          makeLink(dst, fs.readlinkSync(src));
          moved++;
        } catch { /* 交给后面的扫描去补 */ }
      }
    }
    containerDetach.moved = moved;
    // 其他工具的技能入口如果还指向旧容器，一并改指新总库。
    // 不做的后果：只跑 apply 的机器上 Claude/ZCode 仍挂在 Codex 私有目录，
    // 而 check-links 也不报——本次重构的目标就没达成，却显示一切正常。
    const repointed = [];
    for (const toolDir of ['.claude', '.zcode']) {
      const linkAt = path.join(home, toolDir, 'skills');
      let lst = null;
      try { lst = fs.lstatSync(linkAt); } catch { continue; }
      if (!lst.isSymbolicLink()) continue;
      let cur = null;
      try { cur = fs.realpathSync(linkAt); } catch { cur = null; }
      const wasOld = oldDir && cur && samePath(cur, oldDir);
      if (!wasOld) continue;
      try {
        fs.unlinkSync(linkAt);
        makeLink(linkAt, container);
        repointed.push(toolDir);
      } catch { /* 留给 link-agents 处理 */ }
    }
    containerDetach.repointed = repointed;
  }

  let plan = buildPlan({ scan: st, container, force, adoptMislinked, pruneOutOfScope });
  // buildPlan 只回可执行动作；「指向别处」是只报不改的，单独挂上去给计划行统计用。
  plan.wrongLinks = adoptMislinked ? st.wrongLinks.filter(w => !(plan.relinkWrong || []).some(r => r.name === w.name)) : st.wrongLinks;

  // --migrate-entities <dir>：把容器里的**实体**技能目录整体移走（rename，不删、不覆盖），
  // 腾出位置后再建链。主机 B 的 73 个实体技能正是靠这一步才能迁移（H1）——
  // 只报「冲突，保留不动」而给不出下一步，用户只能手工 rm -rf，那是最容易出事的做法。
  let migration = null;
  if (migrateArg) {
    const target = path.resolve(migrateArg);
    migration = { dir: target, planned: [], errors: [] };
    for (const c of plan.conflicts) {
      const dest = path.join(target, c.name);
      const clash = (() => { try { return fs.lstatSync(dest); } catch { return null; } })();
      if (clash) {
        migration.errors.push(`${c.path}: 备份落点已存在（${dest}），跳过，不改动`);
        continue;
      }
      migration.planned.push({ name: c.name, from: c.path, to: dest });
    }
  }
  const planText = printPlanText(plan);
  if (!wantJson) process.stdout.write(planText + '\n');

  let result;
  if (migration && migration.planned.length) {
    if (!dryRun) {
      const moved = [];
      for (const m of migration.planned) {
        try {
          fs.mkdirSync(migration.dir, { recursive: true });
          fs.renameSync(m.from, m.to);
          moved.push(m);
        } catch (e) {
          migration.errors.push(`${m.from}: 移走失败（${e.message}），未做任何删除`);
        }
      }
      migration.moved = moved;
      // 移走之后重扫一遍重建计划：原来被判 conflict 的条目现在应当可以正常建链。
      let st2 = st;
      try {
        st2 = scan({ home: ctx.home, repo: ctx.repo, repoSkills, container, externalSet: ctx.externalSet, force, profile: ctx.profile });
      } catch { /* 重扫失败就按原计划走，下面的复检会暴露不一致 */ }
      plan = buildPlan({ scan: st2, container, force, adoptMislinked, pruneOutOfScope });
      plan.wrongLinks = adoptMislinked ? st2.wrongLinks.filter(w => !(plan.relinkWrong || []).some(r => r.name === w.name)) : st2.wrongLinks;
    }
    process.stdout.write(
      `${dryRun ? '将' : '已'}移走 ${migration.planned.length} 个实体目录 -> ${migration.dir}（rename，内容原样保留）\n`
    );
    for (const e of migration.errors) process.stdout.write(`  ✗ ${e}\n`);
  }

  result = executePlan(plan, {
    container,
    repoSkillsKey: st.repoSkillsKey,
    externalSet: ctx.externalSet,
    dryRun
  });

  // 总库建完，把同一批链接同步到各工具的私有视图（如 ~/.codex/skills）。
  // 工具自带的内置条目（.system 等）原样保留——工具目录只是总库的一个视图，
  // 不是总库本身。总库里没有的技能链接会从视图摘掉，避免两边各自为政。
  const viewSync = [];
  for (const viewDir of toolViewDirs(ctx.home, container)) {
    // 判断「装了没装这个工具」看它自己的目录（~/.codex），不是看 skills 子目录——
    // 新机器上 ~/.codex 存在但 skills 还没建过很常见，早先直接 continue 会让视图一直是空的，
    // 而 status 显示「已链接 45/74」一切正常，Codex 那边却一个技能都读不到。
    const toolHome = path.dirname(viewDir);
    if (!fs.existsSync(toolHome)) continue;
    if (!fs.existsSync(viewDir)) {
      try { fs.mkdirSync(viewDir, { recursive: true }); } catch { continue; }
    }
    viewSync.push({dir: viewDir, ...syncToolView({container, viewDir, repoSkills, externalSet: ctx.externalSet, dryRun})});
  }

  let after = null;
  if (!dryRun) {
    try {
      after = scan({ home: ctx.home, repo: ctx.repo, repoSkills, container, externalSet: ctx.externalSet, force, profile: ctx.profile });
    } catch {
      after = null;
    }
  }

  const verb = dryRun ? '（dry-run，未做任何修改）' : '';
  const actualLine = `${dryRun ? '将' : '实际'}：建 ${result.count.created} 个 / 删悬空 ${result.count.pruned - (result.count.prunedScope || 0)} 个 / 摘越界 ${result.count.prunedScope || 0} 个 / 跳过 ${result.count.skipped} 个（含 requires 与角色裁剪）/ 冲突 ${result.count.conflicts} 个（未处理）${verb}`;
  if (!wantJson) for (const v of viewSync) {
    const rel = v.dir.replace(ctx.home, '~');
    const bits = [`建 ${v.created}`, `摘 ${v.removed}`, `已就绪 ${v.kept}`];
    if (v.conflicts.length) bits.push(`冲突 ${v.conflicts.length}`);
    process.stdout.write(`视图 ${rel}：${bits.join(' / ')}\n`);
    for (const c of v.conflicts) process.stdout.write(`  · ${c.name}：${c.reason}\n`);
    for (const e of v.errors) process.stdout.write(`  ✗ ${e}\n`);
  }

  const afterLine = after
    ? `复检：已链接 ${countState(after, 'linked')}/${after.names.length}，悬空 ${after.dangling.length}，冲突 ${after.conflicts.length}，外部管理 ${after.external.length}`
    : '复检：已跳过（dry-run）';

  const payload = {
    // ok 与「复检状态」同口径：执行期没报错，但容器里还有冲突/悬空/错位，
    // 说明这次 apply 没把机器修好，必须 ok=false + EXIT.applyFailed，不能 exit 0 静默放过。
    ok:
      result.errors.length === 0 &&
      !st.unreadable &&
      result.count.conflicts === 0 &&
      // 复检后仍留着越界链接 = 本机角色与容器不符，apply 没能把它修好（清理要显式 --prune-out-of-scope）
      (after ? ![...after.skills.values()].some(x => x.outOfScopeLinked) : true) &&
      (!migration || migration.errors.length === 0),
    command: 'apply',
    dryRun,
    force,
    repo: report.repo,
    repoSource: report.repoSource,
    container: report.container,
    home: ctx.home,
    plan: {
      create: plan.create.length,
      recreate: plan.recreate.length,
      prune: plan.prune.length,
      pruneOutOfScope: (plan.pruneOutOfScope || []).length,
      skip: plan.skipped.length,
      conflicts: plan.conflicts.length,
      adopt: (plan.relinkWrong || []).length,
      wrongLinks: plan.wrongLinks.length,
      migrate: migration ? migration.planned.length : 0
    },
    migration: migration
      ? {
          dir: migration.dir,
          planned: migration.planned.map(m => ({ name: m.name, from: m.from, to: m.to })),
          moved: (migration.moved || []).map(m => ({ name: m.name, from: m.from, to: m.to })),
          errors: migration.errors
        }
      : null,
    planned: {
      create: plan.create.map(x => ({ name: x.name, path: x.path, target: x.target })),
      recreate: plan.recreate.map(x => ({ name: x.name, path: x.path, target: x.target })),
      prune: plan.prune.map(x => ({ name: x.name, path: x.path, target: x.target })),
      pruneOutOfScope: (plan.pruneOutOfScope || []).map(x => ({ name: x.name, path: x.path, target: x.target, scope: x.scope })),
      skip: plan.skipped.map(x => ({ name: x.name, reasons: x.reasons, scope: x.scope || null })),
      conflicts: plan.conflicts.map(x => ({ name: x.name, path: x.path })),
      adopt: (plan.relinkWrong || []).map(x => ({ name: x.name, path: x.path, target: x.target, from: x.from }))
    },
    // 与 status 同名同形：调用方按一种形状解析即可，不必判断是 status 还是 apply。
    scopeSkipped: [...st.skills.values()].filter(s => s.skippedByScope).map(s => ({ name: s.name, scope: s.scope, reason: s.scopeReason })),
    outOfScopeLinked: [...st.skills.values()].filter(s => s.outOfScopeLinked).map(s => ({ name: s.name, scope: s.scope, reason: s.outOfScopeReason })),
    actions: result.actions.map(a => ({ ...a })),
    count: result.count,
    errors: result.errors,
    unreadable: st.unreadable,
    views: viewSync.map(v => ({
      dir: v.dir,
      created: v.created,
      removed: v.removed,
      kept: v.kept,
      conflicts: v.conflicts.map(c => ({ ...c })),
      errors: v.errors
    })),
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

  const textLines = [actualLine, afterLine];
  if (migration && migration.planned.length) {
    textLines.push(
      `${dryRun ? '将' : '已'}移走 ${(migration.moved || migration.planned).length} 个实体目录 -> ${migration.dir}` +
        `（rename，内容原样保留，确认后自行删除或归档）`
    );
  }
  if (result.errors.length) {
    textLines.push('执行中的问题（已跳过，未强行处理）：');
    for (const e of result.errors) textLines.push(`  ✗ ${e}`);
  }
  if (!dryRun && after && countState(after, 'linked') !== after.names.length) {
    textLines.push('提示：未全部链接属预期内情况（requires 不满足/冲突/指向别处），详见 status。');
  }
  const text = textLines.join('\n');

  // 视图同步出问题同样算这次 apply 没修好：总库是对的、Codex 视图里却被实体占着，
  // 工具实际拿不到那个技能。不能只看总库状态就报成功（Fail-Closed）。
  const viewBad = viewSync.some(v => v.conflicts.length > 0 || v.errors.length > 0);
  if (viewBad) payload.ok = false;

  // 退出码必须与 payload.ok 一致：ok:false + exit:0 会让下游脚本以为部署成功。
  const code = payload.ok ? EXIT.ok : EXIT.applyFailed;
  return { code, payload, text };
}

// ---------------------------------------------------------------- 参数

const USAGE = `用法：
  node scripts/${NAME} clone --remote <url> [--dir <path>] [--dry-run] [--json]
                                                        新机器接入：克隆仓库 -> 写入配置 -> 自动 apply
    --remote  仓库地址（git clone 的 <url>）
    --dir     落点，默认 ${DEFAULT_CLONE_DIR}；已存在且是 git 仓库则跳过克隆直接 apply
  node scripts/${NAME} status [--profile <角色>] [--json]
                                                        只读报告：仓库、已链接、待建、悬空、requires 跳过、
                                                        scope 裁剪、已装但越界、外部条目
  node scripts/${NAME} apply [--dry-run] [--force] [--profile <角色>]
                             [--adopt-mislinked] [--migrate-entities <dir>] [--prune-out-of-scope] [--json]
                                                        先打印计划再执行，最后报告实际动作数
    --dry-run             只打印计划，不修改文件系统
    --force               即使 requires 不满足 / 不属于本机角色也建立链接
    --profile <角色>      本机角色：personal（生产机，三样全装）/ work（只装 work+universal）；
                          优先于配置里的 host.role；都不写就不按角色裁剪
    --adopt-mislinked     把「指向别处且目标存在」的链接改回本仓库（默认只报不动）
    --migrate-entities    冲突条目（容器里是同名实体）整体 rename 到指定目录，内容原样保留
    --prune-out-of-scope  摘掉「已装但不属于本机角色」的链接（只 unlink，仓库内容与实体目录都不动）
    --json                输出合法 JSON 到 stdout（报告中的人类可读文本走 stderr）
  node scripts/${NAME} --help

仓库路径解析顺序：
  1) 环境变量 AGENT_ASSET_REPO
  2) 本机配置 ~/.agents/config/local.json 的 paths.asset-repo（clone 会写这一项；已有 tool-paths.json 时沿用原文件）
  3) 都没有 -> 报错退出（不从容器已有链接反推，旧链接可能指向已不存在的路径）

容器路径：AGENT_SKILLS_CONTAINER -> paths.skills-container -> <home>/.agents/skills
本机角色：--profile -> 本机配置的 host.role（旧键 host.profile / paths.profile 仍可读）-> 不裁剪（角色是本机事实，不猜）
家目录：AGENT_ASSET_HOME -> os.homedir()（离线演练 / CI 用前一个，绝不碰真实 ~/.codex）
退出码：0 正常；1 用法或运行错误；2 仓库无技能；3 apply 执行中出错。status 永远 exit 0，判成败看 --json 的 .ok。`;

const FLAG_TAKES_VALUE = new Set(['--remote', '--dir', '--migrate-entities', '--profile']);
const KNOWN_FLAGS = new Set(['--json', '--dry-run', '--force', '--adopt-mislinked', '--migrate-entities', '--prune-out-of-scope', '--help', '-h', '--verbose', '--remote', '--dir', '--profile']);

function parseArgs(argv) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('-')) {
      const eq = a.indexOf('=');
      const name = eq === -1 ? a : a.slice(0, eq);
      if (!KNOWN_FLAGS.has(name)) return { error: `未知参数：${a}（用 --help 查看用法）` };
      if (FLAG_TAKES_VALUE.has(name)) {
        let value;
        if (eq !== -1) value = a.slice(eq + 1);
        else value = argv[++i];
        // 缺取值时要报错，绝不能把下一个选项当成取值。
        if (value == null || value === '' || (eq === -1 && value.startsWith('-'))) {
          return { error: `${name} 缺少取值（用 --help 查看用法）` };
        }
        flags[name] = value;
      } else {
        if (eq !== -1) return { error: `${name} 不接受取值（用 --help 查看用法）` };
        if (flags[name]) return { error: `${name} 重复出现（不静默取第一个）` };
        flags[name] = true;
      }
    } else positional.push(a);
  }
  const command = positional[0] || null;
  if (positional.length > 1) return { error: `多余的参数：${positional.slice(1).join(' ')}` };
  return { command, flags };
}

// ---------------------------------------------------------------- 主流程

function main() {
  const parsed = parseArgs(process.argv.slice(2));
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
  if (!['clone', 'status', 'apply'].includes(command)) {
    process.stderr.write(`${NAME}: 未知子命令「${command}」\n\n${USAGE}\n`);
    return EXIT.error;
  }
  if (command !== 'clone' && (flags['--remote'] || flags['--dir'])) {
    process.stderr.write(`${NAME}: --remote / --dir 只用于 clone 子命令\n`);
    return EXIT.error;
  }
  if (command === 'status' && (flags['--dry-run'] || flags['--force'])) {
    process.stderr.write(`${NAME}: status 不支持 ${flags['--dry-run'] ? '--dry-run' : '--force'}（它本身就是只读的）\n`);
    return EXIT.error;
  }

  // 与 link.mjs 同口径（H4）：AGENT_ASSET_HOME 让离线演练/CI 不碰真实家目录。
  const home = process.env.AGENT_ASSET_HOME ? path.resolve(process.env.AGENT_ASSET_HOME) : path.resolve(os.homedir());

  if (command === 'clone') {
    let r;
    try {
      r = runClone({ home, flags: { ...flags }, wantJson });
    } catch (e) {
      const msg = `clone 失败：${e.message}`;
      if (wantJson) process.stdout.write(JSON.stringify({ ok: false, command, error: msg }) + '\n');
      else process.stderr.write(`${NAME}: ${msg}\n`);
      return EXIT.error;
    }
    if (wantJson) {
      process.stdout.write(JSON.stringify(r.payload, null, 2) + '\n');
      if (!wantJson && r.text) process.stderr.write(r.text + '\n');
    } else if (r.text) {
      (r.code === EXIT.ok ? process.stdout : process.stderr).write((r.code === EXIT.ok ? '' : `${NAME}: `) + r.text + '\n');
    }
    return r.code;
  }

  if (command === 'status') {
    let ctx;
    try {
      ctx = prepare({ home, env: {}, command, force: false, profile: flags['--profile'] });
    } catch (e) {
      const msg = `扫描失败：${e.message}`;
      if (wantJson) process.stdout.write(JSON.stringify({ ok: false, command, error: msg }) + '\n');
      else process.stderr.write(`${NAME}: ${msg}\n`);
      return EXIT.ok; // status 永远 exit 0
    }
    if (ctx.error) {
      const e = ctx.error;
      if (wantJson) process.stdout.write(JSON.stringify(e.payload && Object.keys(e.payload).length ? { ...e.payload, message: e.payload.message || undefined } : { ok: false, command, error: e.message }, null, 2) + '\n');
      if (!wantJson && e.text) process.stderr.write(e.text + '\n');
      return EXIT.ok;
    }
    const payload = statusPayload({ command, ctx, wantJson });
    if (wantJson) process.stdout.write(JSON.stringify(payload, null, 2) + '\n');
    else {
      // 整份 ctx 透传（只补 repoVersion、scan 别名）：逐字段手抄会把后加的 ctx 字段静默漏掉，
      // 「本机角色」就这么漏过一次——JSON 里有、人读输出说「未设」。
      process.stdout.write(printStatusText({ ...ctx, scan: ctx.st, repoVersion: payload.repoVersion }) + '\n');
    }
    return EXIT.ok;
  }

  // apply
  let r;
  try {
    r = runApplyCore({ home, env: {}, flags });
  } catch (e) {
    const msg = `apply 失败：${e.message}`;
    if (wantJson) process.stdout.write(JSON.stringify({ ok: false, command, error: msg }) + '\n');
    else process.stderr.write(`${NAME}: ${msg}\n`);
    return EXIT.applyFailed;
  }
  if (wantJson) {
    process.stdout.write(JSON.stringify(r.payload, null, 2) + '\n');
    if (!wantJson && r.text) process.stderr.write(r.text + '\n');
  } else if (r.text) {
    (r.code === EXIT.ok || r.payload.ok === false ? process.stdout : process.stderr).write(r.text + '\n');
  }
  return r.code;
}

process.exitCode = main();
