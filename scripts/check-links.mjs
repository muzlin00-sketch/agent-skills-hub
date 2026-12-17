#!/usr/bin/env node
/**
 * 校验「本机技能入口」是否与仓库 skills/ 目录一致。只读工具，不创建/修改/删除任何文件。
 *
 * 本机只认两种合法布局：
 *
 *   1. 真源布局（旧式；用户机遗留）
 *      - 技能真源住在 `~/.agents/skills`（实体目录，含全部技能）；
 *      - `~/.codex/skills` 只留自带 `.system`（或为空）。
 *
 *   2. 容器布局（唯一目标态）
 *      - 仓库 `<repo>/skills/` 是唯一实体目录；
 *      - `~/.codex/skills` 是**实体容器目录**（本身允许是链接，跟随解析后是目录即可），混放两类条目：
 *          a) 逐技能链接 → `<repo>/skills/<名>`（本脚本校验，必须正确）；
 *          b) 外部管理条目（内置 `.system`，本机可用 paths.container-external 追加；代码里不内置具体技能名，可被
 *             本机配置 `~/.agents/config/local.json` 的 `paths.container-external` **追加**），记入 nonManaged，不算错误；
 *      - `~/.agents/skills` 是指向 `~/.codex/skills` 的整目录链接（必需）；
 *      - `.zcode/skills`、`.claude/skills` 同样指向 `~/.codex/skills`（可选，不存在不算错）。
 *
 * 为什么只有两种：「链接布局」与「容器布局」结构上完全一样（都是 ~/.codex/skills 实体容器 +
 * 容器内技能逐链到仓库 + ~/.agents/skills 整链到 ~/.codex/skills），唯一差别是设计意图。
 * 为即将消失的过渡态保留独立判定分支，只会让判据自相矛盾（旧版把真源布局误判成容器布局、
 * 报出「合法的机器坏了」）。所以合并成一种，用同一条判据。
 *
 * 布局判据（**结构判据**，不看「已经建了几条链接」）：
 *   `~/.codex/skills` 是（或可解析到）实体目录，且 `~/.agents/skills` 不是实体技能目录 → 容器布局；
 *   `~/.agents/skills` 是含技能的实体目录 → 真源布局；
 *   两者都不成立 → 布局不符。
 *   **「容器里已经有指向本仓库的链接」不是布局前提**：新机器（零链接）、仓库搬迁后全部悬空、
 *   全部技能 requires 老机器装不上，都是容器布局的正常过程态，必须照样判成容器布局并把问题逐条报出来。
 *   这些都只是统计字段（repoLinks / begun），不是布局开关。
 *
 * 校验规则（两种布局共用，不做例外）：
 *   1. 仓库里每个技能目录必须含 SKILL.md 与 agents/openai.yaml —— 否则报错（否则 CI 里静默通过）；
 *   2. 仓库每个技能在本机都有正确入口；requires 本机不满足的记 skippedRequires（不算错误，
 *      与 link.mjs 口径一致：不满足是正常状态）；
 *   3. 同一技能不得有两处实体副本（复制会立刻造成技能集漂移）；
 *   4. 链接必须可解析、指向正确目标；指向本仓库但目标已删的悬空链接必须报出；
 *   5. 退役技能不得重新出现；
 *   6. 外部管理条目无论实体还是链接形态，一律记入 nonManaged(kind=external)，不算错误；
 *      名单外的实体技能记 nonManaged(kind=unknown) 并附 unmanaged 警告，两者语义分开。
 *
 * 不可读 ≠ 不存在：`EACCES/EPERM` 一律报「不可读」并让退出码非 0，绝不吞成「空目录/无此文件」——
 * 吞掉权限错误会让「读不到」表现为「全部一致」的假阴性，而这正是本工具最不该出的错。
 *
 * 只读：本脚本不写文件系统（不 mkdir、不写临时文件）。
 *
 * 用法：
 *   node scripts/check-links.mjs                          # 检查当前用户
 *   node scripts/check-links.mjs --home-root <dir>        # 检查指定 home（离线演练/排查；也接受 --home-root=<dir>）
 *   node scripts/check-links.mjs --repo-skills <path>     # 指定仓库技能目录（默认 <脚本所在仓库>/skills）
 *   node scripts/check-links.mjs --json                   # 机器可读输出
 *   node scripts/check-links.mjs --strict                 # 未装 / 依赖不满足未装 也算错误（审计/CI）
 *   node scripts/check-links.mjs --warn-as-error          # 有警告也返回退出码 1
 * 退出码：0 全部一致（或只有警告）；1 有需要处理的问题。同一个选项写两遍直接报错（不静默取第一个）。
 *
 * 与 bootstrap-skills / link.mjs 的退出码口径不同（易踩）：
 *   check-links.mjs         → 用退出码：0 一致 / 1 有问题；
 *   bootstrap-skills status → **永远 exit 0**，判成败只能看 `--json` 的 `.ok` 字段。
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {fileURLToPath} from 'node:url';
import {configValue, containerExternal, loadToolPaths, getPath} from './lib/tool-paths-config.mjs';
import {DEFAULT_EXTERNAL, normalizePlatformName, normalizeProfileName, readScope, SCOPE_PROFILES, SCOPES} from './lib/skills-core.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// 退役能力：不因历史来源或旧安装清单重新建入口。
const RETIRED = ['opencode-delegation'];
// 容器里由外部管理的条目（官方自带 / 手工安装）：无论实体还是链接形态都记 nonManaged，不算错误。
// 默认清单与 bootstrap 共用 skills-core 的同一常量（不在这里另抄一份）；
// `paths.container-external` 只能在其上**追加**，不能替换。

const argv = process.argv.slice(2);
// 路径比较统一：Windows 大小写不敏感。
const WIN = process.platform === 'win32';
const norm = p => (WIN ? path.resolve(p).toLowerCase() : path.resolve(p));
// 规范化真实路径：优先用系统原生实现，它会把 Windows 8.3 短路径（LINZHI~1）还原成长路径；
// 纯 JS 版会原样返回短路径，导致同一个目录两种写法比不相等。
//
// Windows 特例：对**符号链接本身**调 realpath 会 EPERM（开发主机实测，管理员身份同样失败），
// 但对它的 readlink 目标调 stat/realpath 正常。所以链接点为真时先取目标再解析一次。
const lstatOr = p => { try { return fs.lstatSync(p); } catch { return null; } };
const readlinkOr = p => {
  try { return path.resolve(path.dirname(p), fs.readlinkSync(p)); } catch { return null; }
};

const realOnce = p => (fs.realpathSync.native ? fs.realpathSync.native(p) : fs.realpathSync(p));
const real = p => {
  try {
    return realOnce(p);
  } catch (e) {
    if (!WIN || (e.code !== 'EPERM' && e.code !== 'EACCES')) throw e;
    const st = lstatOr(p);
    if (!st || !st.isSymbolicLink()) throw e;
    const target = readlinkOr(p);
    if (!target) throw e;
    return realOnce(target);
  }
};
/**
 * 生成器产出的文档（不是技能）：它们属于**仓库**，不该出现在容器里。
 *
 * 来源是 `knowledge/tools/gen-readme.mjs`：它把技能总目录写到 `<repo>/skills/README.md`。
 * 迁移前的机器上，这份 README 直接生成在**容器** `~/.codex/skills/README.md`（开发主机 B 就是这样
 * 带进来一份 31KB、写着「共 73 项」的旧产物），迁移后它既不是技能也不是链接，被报成
 * 「非仓库实体条目」——文案像是「有东西不对劲」，真实处置却是「这是仓库文件的旧副本，移出容器即可」。
 * 只认顶层文件，不改报告口径（仍是警告、不算失败）。
 */
const REPO_GENERATED_DOCS = new Set(['README.md']);
const isRepoGeneratedDoc = name => REPO_GENERATED_DOCS.has(name);

const isRealDir = p => { const st = lstatOr(p); return !!st && !st.isSymbolicLink() && st.isDirectory(); };
const isLink = p => { const st = lstatOr(p); return !!st && st.isSymbolicLink(); };
// 非链接的目录（实体目录）。Windows Junction 在 Node 的 lstat 里 isSymbolicLink()=true、
// isDirectory()=false（在开发主机上实测），所以它走链接分支，不会被误判成实体条目。
const entryIsDir = p => { const st = lstatOr(p); return !!st && st.isDirectory(); };
// 是否「跟随链接后仍是目录」：容器本身允许是链接（S2），容器语义应以解析结果为准。
const isDirVia = p => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };
// 中文显示名文件必须是普通文件（同 M4 的守卫：目录/悬空链接不算「有」）。
// P11：`denied`（存在但不可读）**不等于**缺失——必须分成三种状态，否则权限问题会被报成
// 「缺 agents/openai.yaml」，用户按提示去建文件、越修越错，真因（不可读）被盖掉。
// 返回 {ok, kind}：kind='ok' | 'missing' | 'notfile' | 'denied'。
function openaiYamlState(name) {
  const kind = fileKindOf(path.join(repoSkills, name, 'agents', 'openai.yaml'));
  return {ok: kind === 'file', kind: kind === 'file' ? 'ok' : kind};
}
const hasOpenaiYaml = name => openaiYamlState(name).ok;
// 迁移中途的待办提示：不是问题本身，但光报「两套并存」用户不知道还差哪几步。
const hints = [];
const addHint = m => hints.push(m);
// 读 SKILL.md frontmatter 的 `name`（L4：与目录名不一致时前端展示会与链接名分裂）。
const readSkillName = dirName => {
  const p = path.join(repoSkills, dirName, 'SKILL.md');
  if (fileKindOf(p) !== 'file') return null;
  let text = '';
  try { text = fs.readFileSync(p, 'utf8'); } catch { return null; }
  const m = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  if (!m) return null;
  const n = /^\s*name\s*:\s*(.+)$/m.exec(m[1]);
  return n ? unquote(stripComment(n[1]).trim()) : null;
};
// 权限类错误：EACCES/EPERM 必须与「不存在」分开（M5）。其它错误一律按「不存在」处理。
const isPermErr = e => !!e && (e.code === 'EACCES' || e.code === 'EPERM');
/**
 * 带权限判别的 stat：{ok, missing, denied, permDir, isDir, isFile, mode}。
 * denied=true 时调用方必须报「不可读」并影响退出码，不能当成「没有」。
 */
function statOr(p, opts) {
  try {
    const st = opts && opts.lstat ? fs.lstatSync(p) : fs.statSync(p);
    return {ok: true, missing: false, denied: false, isDir: st.isDirectory(), isFile: st.isFile(), mode: st.mode};
  } catch (e) {
    if (isPermErr(e)) return {ok: false, missing: false, denied: true, isDir: false, isFile: false, mode: 0};
    // 父目录本身不可读时，子路径会得到 ENOENT —— 区分不了就别假装分得清，按缺失处理，父目录会单独报不可读。
    return {ok: false, missing: true, denied: false, isDir: false, isFile: false, mode: 0};
  }
}
/**
 * SKILL.md 必须是**普通文件**（M4）：statSync 跟符号链接，FIFO/目录/悬空链接一律不算「有 SKILL.md」。
 * 不能先去 existsSync 再 readFileSync —— FIFO 存在但读会永久阻塞，整个工具挂死。
 * 返回 'file' | 'missing' | 'denied' | 'notfile'。
 */
const fileKindOf = p => {
  const s = statOr(p);
  if (s.denied) return 'denied';
  if (s.missing) return 'missing';
  if (!s.isFile) return 'notfile';
  // stat 通过不代表**能读**：chmod 000 的文件 statSync 成功、readFileSync 才 EACCES。
  // 只判 stat 会把「读不了」当成「读到了」，后续按空内容处理 → 假阴性静默通过（M5）。
  try { fs.accessSync(p, fs.constants.R_OK); } catch (e) { return isPermErr(e) ? 'denied' : 'file'; }
  return 'file';
};
/**
 * 读目录下全部条目名。返回 {names, error}：error='denied' 表示目录不可读（M5，必须报出来），
 * error=null 且 names=[] 才是「真的空/不存在」。
 */
function readdirNames(p, opts) {
  try {
    return {names: fs.readdirSync(p, opts), error: null};
  } catch (e) {
    return {names: [], error: isPermErr(e) ? 'denied' : null};
  }
}
// 目录里的所有技能候选目录（不看 SKILL.md）：仓库完整性检查要用它，
// 否则「有目录但 SKILL.md 被删」会被 SKILL.md 过滤直接吞掉，CI 里静默通过。
const allSkillDirs = d => {
  if (!isDirVia(d)) return [];
  const {names} = readdirNames(d, {withFileTypes: true});
  return names
    .filter(e => e.isDirectory() && !e.isSymbolicLink() && !e.name.startsWith('.'))
    .map(e => e.name)
    .sort();
};
// 已安装技能：含 SKILL.md 的实体目录（容器里可能混外部条目，不能把任意子目录当技能）。
const installedSkillDirs = d => {
  if (!isDirVia(d)) return [];
  const {names} = readdirNames(d, {withFileTypes: true});
  return names
    .filter(e => e.isDirectory() && !e.name.startsWith('.') && fileKindOf(path.join(d, e.name, 'SKILL.md')) === 'file')
    .map(e => e.name)
    .sort();
};
// 目录里的**符号链接**条目：L7 —— 这些技能实体不在本机目录里，无法判断，必须显式告诉用户，不能静默排除。
const linkedSkillDirs = d => {
  if (!isDirVia(d)) return [];
  const {names} = readdirNames(d, {withFileTypes: true});
  return names.filter(e => e.isSymbolicLink() && !e.name.startsWith('.')).map(e => e.name).sort();
};

// ---------------------------------------------------------------- 参数（L1）
const KNOWN = new Set(['--home-root', '--repo-skills', '--profile', '--json', '--strict', '--warn-as-error', '--help', '-h']);
const VALUED = new Set(['--home-root', '--repo-skills', '--profile']);
const HELP_LINES = [
  '用法: node scripts/check-links.mjs [--home-root <dir>] [--repo-skills <path>] [--profile <角色>] [--json] [--strict] [--warn-as-error]',
  '',
  '  --home-root <dir>     检查指定 home 下的技能入口（默认当前用户，演练/排查用）；也接受 --home-root=<dir>',
  '  --repo-skills <path>  仓库技能目录（默认 <脚本所在仓库>/skills）；也接受 --repo-skills=<path>',
  '  --profile <角色>      本机角色（personal/work，默认取配置 host.role）；设了才检查「已装但越界」的技能',
  '  --json                输出机器可读 JSON（含 nonManaged / skippedRequires / warnings 桶）',
  '  --strict              未装仓库技能也算错误（审计/CI；对两种布局都生效）。注意：因平台或依赖不满足而',
  '                        未装的技能同样计入——装了 lark-cli 之外的环境跑它必然红，这是有意为之（强制全量装机）；',
  '                        日常校验与 pre-push 用的是不带 --strict 的口径。原文续：真源布局的「未装」与容器布局的',
  '                        「依赖不满足未装」都会从提示升级为问题、退出码变 1',
  '  --warn-as-error       有警告也返回退出码 1（对两种布局都生效）',
  '',
  '布局：真源（~/.agents/skills 实体目录）/ 容器（~/.codex/skills 实体容器 + 逐技能链接到仓库）',
  '     布局按结构判定，不看「已经建了几条链接」：新机器零链接、仓库搬迁后全部悬空同样是容器布局。',
  '退出码：0 一致（或只有警告）；1 有需要处理的问题。只读工具，不修改文件系统。',
  '     口径差异：check-links 用退出码；bootstrap-skills.mjs status 永远 exit 0，判成败看 --json 的 .ok 字段。'
];
// 先解析参数、后看 --help：`--help --typo` 必须先报参数错误，否则用户被"帮助文本"骗走、真错被吞。
const parseErrors = [];
const opts = new Map();
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  let name = a;
  let value = null;
  // L1：支持 --opt=value 等号写法。
  const eq = VALUED.has(a) ? -1 : a.indexOf('=');
  if (a.startsWith('--') && eq > 2) {
    name = a.slice(0, eq);
    value = a.slice(eq + 1);
  }
  if (!KNOWN.has(name)) { parseErrors.push(`未知参数: ${a}（用 --help 查看用法）`); continue; }
  if (name === '--help' || name === '-h') { opts.set('help', true); continue; }
  if (VALUED.has(name)) {
    if (value === null) {
      value = argv[i + 1] ?? null;
      // 取值缺失，或取值是另一个选项（`--repo-skills --json`）：必须报错，不能静默把 `--json` 当路径。
      if (value === null || value.startsWith('-')) {
        parseErrors.push(`${name} 缺少取值（不要把下一个选项当路径）`);
        continue;
      }
      i++;
    } else if (!value || value.startsWith('-')) {
      parseErrors.push(`${name}= 后面缺少取值`);
      continue;
    }
    // L1：同选项写两遍是歧义（哪个生效？），必须报错而不是静默取第一个。
    if (opts.has(name)) { parseErrors.push(`${name} 重复出现（只允许写一次，避免歧义）`); continue; }
    opts.set(name, value);
    continue;
  }
  if (opts.has(name)) { parseErrors.push(`${name} 重复出现`); continue; }
  opts.set(name, true);
}
if (parseErrors.length) {
  for (const e of parseErrors) console.error(e);
  process.exit(1);
}
if (opts.has('help')) {
  for (const line of HELP_LINES) console.log(line);
  process.exit(0);
}
const json = opts.has('--json');
// --strict：真源布局下「仓库有、本机没装」也当错误（默认只算提示，真源可裁剪）。
// 容器布局同理：「依赖不满足、按正常裁剪未装」默认只算提示，--strict 下升级为问题（P4：
// 旧帮助文案说会升级、代码却没升级；这里选「真的升级」，让 CI 能强制要求全量装机）。
const strict = opts.has('--strict');
const warnAsError = opts.has('--warn-as-error');
const home = opts.get('--home-root') || process.env.AGENT_ASSET_HOME || os.homedir();
const profileArg = opts.get('--profile') || '';
// 仓库 skills 的解析顺序与 bootstrap-skills.mjs 完全一致（H3）：
//   --repo-skills 参数 > AGENT_ASSET_REPO 环境变量 > 配置 paths.asset-repo > 脚本自身位置。
// 不认环境变量的话，三台机器上「脚本位置」与「配置位置」不一致时，校验的是另一个仓库。
const resolveRepoSkills = () => {
  if (opts.get('--repo-skills')) return path.resolve(opts.get('--repo-skills'));
  const envRepo = process.env.AGENT_ASSET_REPO;
  if (envRepo && envRepo.trim()) {
    const p = path.resolve(envRepo.trim());
    if (fs.existsSync(path.join(p, 'skills'))) return path.join(p, 'skills');
  }
  try {
    const cfgRepo = getPath(loadToolPaths(home).data, 'paths.asset-repo');
    if (typeof cfgRepo === 'string' && cfgRepo.trim()) {
      let p = cfgRepo.trim();
      if (p === '~') p = home;
      else if (p.startsWith('~/') || p.startsWith('~\\')) p = path.join(home, p.slice(2));
      else p = path.resolve(p);
      if (fs.existsSync(path.join(p, 'skills'))) return path.join(p, 'skills');
    }
  } catch { /* 配置坏了：回落到脚本位置，下面的存在性检查会报出来 */ }
  return path.join(root, 'skills');
};
const repoSkills = resolveRepoSkills();

// problems：{kind, message}，kind 用于区分「布局不符」与「真缺文件」，避免混成一锅。
const problems = [];
const add = (kind, message) => problems.push({kind, message});
// warnings：不阻断退出码（容器布局里「外部实体技能」「requires 未满足」属于可接受状态），但必须让人看见。
const warnings = [];
const warn = (kind, message) => warnings.push({kind, message});
const KIND_LABEL = {
  layout: '布局不符',
  missing: '真缺文件',
  duplicate: '实体重复',
  dangling: '悬空链接',
  mislinked: '错位链接',
  retired: '退役技能',
  requires: '依赖未满足',
  unmanaged: '非仓库实体技能',
  unreadable: '不可读',
  'skip-requires': '依赖不满足（已跳过）',
  scope: '作用域标记'
};
// 哪些 kind 走 warnings 桶（不进 problems、不影响退出码；--warn-as-error 才升级）。
const WARN_KINDS = new Set(['requires', 'unmanaged', 'scope']);
// 打印顺序：错误桶在前，警告桶在后。
const PRINT_ORDER = ['layout', 'missing', 'duplicate', 'dangling', 'mislinked', 'retired', 'unreadable', 'requires', 'unmanaged', 'scope', 'skip-requires'];

const report = {
  ok: true,
  home,
  repoSkills,
  layout: null,
  layoutLabel: null,
  skills: 0,
  // 真源布局下本机可裁剪装机集合：仓库有、本机没装的技能记在这里（--strict 时升级为错误）。
  notInstalled: [],
  // 容器布局下 requires 本机不满足、因此不链接的技能（与 link.mjs 的 skippedRequires 同口径，不算错误）。
  skippedRequires: [],
  // requires 里声明了但本机没有的技能依赖（link.mjs 同样按跳过处理）。
  skippedSkillDeps: [],
  // 容器布局下容器里的条目：{name, kind}，kind='external'（外部管理，永不触碰）/ 'unknown'（名单外的实体技能）。
  // 旧版把两者混在一个字符串数组里，消费方无法区分「合法的官方条目」与「该登记的野技能」（M2）。
  nonManaged: [],
  agentEntries: [],
  warnings: [],
  problems: [],
  // 布局的结构统计（不是布局前提，S1）：容器里指向本仓库的链接数 / 是否已开始建链。
  repoLinks: 0,
  begun: false
};

const agentsSkills = path.join(home, '.agents', 'skills');
const codexSkills = path.join(home, '.codex', 'skills');
const zcodeSkills = path.join(home, '.zcode', 'skills');
const claudeSkills = path.join(home, '.claude', 'skills');
// Codex 的视图只在它自己的工具目录（~/.codex）存在时才有意义：全新机器没有 ~/.codex，
// bootstrap 不会凭空创建它，check-links 也不能把「没有视图」当成「视图缺链接」而报错。
// 视图不存在时总库 ~/.agents/skills 仍是唯一入口，必须逐个核对（见容器布局 (b)）。
const codexViewRequired = fs.existsSync(path.join(home, '.codex'));

// 顺手收集各 agent 整目录入口的形态（真源布局下允许实体，链接/容器布局下必须是链接）。
function describeEntry(p) {
  const st = lstatOr(p);
  if (!st) return 'missing';
  if (st.isSymbolicLink()) {
    const got = (() => { try { return real(p); } catch { return null; } })();
    return got ? `link -> ${got}` : 'link(不可解析)';
  }
  return st.isDirectory() ? 'real-dir' : 'other';
}
for (const [rel, p] of [
  ['.agents/skills', agentsSkills],
  ['.codex/skills', codexSkills],
  ['.zcode/skills', zcodeSkills],
  ['.claude/skills', claudeSkills]
]) {
  const state = describeEntry(p);
  if (state !== 'missing') report.agentEntries.push({path: rel, state});
}

// ---- SKILL.md frontmatter 的 metadata.requires ----
// 手写迷你 YAML：不引依赖是刻意的（任意机器裸跑 node 即用），但**认不出来时返回 null 而不是 []**：
// 把无法求值的内容当成「无要求」，会让依赖缺失的技能被当成合格——这是假阴性，比多报一条警告危险。
const stripComment = s => {
  // 剥行尾注释：引号内的 # 不算注释。
  let q = null;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (q) { if (ch === q) q = null; continue; }
    if (ch === '"' || ch === "'") { q = ch; continue; }
    if (ch === '#' && (i === 0 || /\s/.test(s[i - 1]))) return s.slice(0, i);
  }
  return s;
};
const unquote = s => s.trim().replace(/^(['"])(.*)\1$/, '$2');
// 行内取值 -> 字符串数组；无法求值（折叠块 `>`/`|`、未闭合的 `[`）返回 null。
function inlineList(rawV) {
  const t = stripComment(rawV).trim();
  if (!t) return [];
  if (t === '>' || t === '|' || /^[>|][+-]?$/.test(t)) return null;
  if (t.startsWith('[')) {
    if (!t.endsWith(']')) return null; // 多行 flow 列表：认不出，交给调用方保守处理
    return t.slice(1, -1).split(',').map(unquote).map(x => x.trim()).filter(Boolean);
  }
  if (t.startsWith('{')) return null;
  return [unquote(t)];
}
/**
 * 解析 frontmatter 的 metadata.requires（与 skills-core.readRequires 同口径）。
 * 返回 {bins: string[], skills: string[], siblings: string[], unresolved: string|null}：
 *   bins/skills/siblings 认出来的依赖名（已去重）
 *   unresolved 非 null 表示有内容认不出（块标量/多行 flow/未知键等），调用方必须按「无法判定」处理，
 *              绝不能默认「没有要求」放行——那会把依赖缺失的技能当成合格（P3 的假阴性）。
 */
function parseRequires(skillMdPath) {
  // M4/M5：先确认是普通文件且可读。FIFO 会让 readFileSync 永久阻塞，权限不足会被当成「没有要求」。
  const kind = fileKindOf(skillMdPath);
  if (kind === 'denied') return {bins: [], skills: [], siblings: [], files: [], platforms: [], unresolved: 'SKILL.md 不可读（权限不足）'};
  if (kind !== 'file') return {bins: [], skills: [], siblings: [], files: [], platforms: [], unresolved: null};
  let text = '';
  try { text = fs.readFileSync(skillMdPath, 'utf8'); } catch { return {bins: [], skills: [], siblings: [], files: [], platforms: [], unresolved: null}; }
  // M8：带 BOM 的 SKILL.md 里 `^---` 匹配不上，整段 frontmatter 会被漏读（link.mjs 已经剥 BOM，口径必须一致）。
  text = text.replace(/^\uFEFF/, '');
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  if (!m) return {bins: [], skills: [], siblings: [], files: [], platforms: [], unresolved: null};
  // tab 当缩进是 YAML 非法写法，但真实文件里出现过：统一展开成 2 空格，避免整段被抛弃。
  const lines = m[1].split(/\r?\n/).map(l => l.replace(/^\t+/, t => '  '.repeat(t.length)));
  const blocks = requiresBlocks(lines);
  if (blocks === null) return {bins: [], skills: [], siblings: [], files: [], platforms: [], unresolved: '块标量或多行列表'};
  const out = {bins: [], skills: [], siblings: [], files: [], platforms: []};
  let unresolved = null;
  for (const b of blocks) {
    if (b.unresolved && !unresolved) unresolved = b.unresolved;
    for (const k of ['bins', 'skills', 'siblings', 'files', 'platforms']) {
      for (const v of b[k]) if (v && !out[k].includes(v)) out[k].push(v);
    }
  }
  return {...out, unresolved};
}
/**
 * 从 frontmatter 行里找出**所有** requires 块（M8：顶层 `requires:` 与 `metadata.requires:` 都认，
 * link.mjs 两者都读，只认一种会让两个工具对同一技能给出相反结论）。
 * 返回 [{bins, skills, siblings, unresolved}]；行数无法安全解析时返回 null。
 *
 * P3：只认 `bins` 会把 `skills:` / `siblings:` 一律漏掉，进而把「本机缺这些依赖」误当成「无要求」→
 * 技能被判成合格、假阴性。这里与 skills-core.readRequires 同口径地认三种键；
 * 另有两类**解析不出内容**的情形必须置 unresolved（宁可多报，不可漏报）：
 *   ① 已知键用了块标量/多行 flow；② 出现了既不是 bins/skills/siblings、也不是注释的未知子键。
 */
function requiresBlocks(lines) {
  const indentOf = s => s.length - s.replace(/^ +/, '').length;
  const KEYS = ['bins', 'skills', 'siblings', 'files', 'when_platform', 'platforms'];
  // 非列表键：值是标量，收集方式与列表不同。
  const SCALAR_KEYS = ['when_platform', 'platforms'];
  const out = [];
  // 找所有 `requires:` 行（incl. 嵌在 metadata 下的），逐个解析到它自己的缩进块结束。
  for (let at = 0; at < lines.length; at++) {
    const head = stripComment(lines[at]);
    const sameLine = /^\s*requires\s*:(.*)$/.exec(head);
    if (!sameLine) continue;
    const base = indentOf(head);
    const got = {bins: [], skills: [], siblings: [], files: [], platforms: []};
    let unresolved = null;
    let listKey = null; // 当前正在收集块状列表的键
    const takeInline = (key, rawV) => {
      const vals = inlineList(rawV);
      // 认不出就报「无法判定」，绝不能默认「没有要求」放行（那会把依赖缺失的技能强行链接）。
      if (vals === null) unresolved = unresolved || `${key} 用了块标量或多行列表`;
      else got[SCALAR_KEYS.includes(key) ? 'platforms' : key].push(...vals);
    };
    const inline = sameLine[1].trim();
    if (inline) {
      // `requires: {bins: [...]}` 单行写法；认不出对象体时整条记 unresolved。
      if (!inline.startsWith('{') || !inline.endsWith('}')) {
        unresolved = unresolved || 'requires 行内写法认不出';
      } else {
        for (const key of KEYS) {
          const nested = new RegExp(`\\b${key}\\s*:\\s*("(?:[^"\\\\]|\\\\.)*"|'(?:[^'\\\\]|\\\\.)*'|\\[[^\\]]*\\]|[^,}]+)`).exec(inline);
          if (nested) takeInline(key, nested[1]);
        }
      }
    }
    for (let i = at + 1; i < lines.length; i++) {
      const noComment = stripComment(lines[i]);
      if (!noComment.trim()) continue;
      const ind = indentOf(noComment);
      if (ind <= base) break;
      const t = noComment.trim();
      const keyMatch = /^([A-Za-z_][\w-]*)\s*:(.*)$/.exec(t);
      if (keyMatch) {
        const key = keyMatch[1];
        if (!KEYS.includes(key)) {
          // skills-core 只认 bins/skills/siblings，其它键读不出内容 → 不许当「无要求」。
          unresolved = unresolved || `未知的 requires 子键 ${key}`;
          listKey = null;
          continue;
        }
        listKey = key;
        takeInline(key, keyMatch[2]);
        continue;
      }
      // 块状列表：`      - lark-cli`
      if (listKey && /^-\s+/.test(t)) {
        const v = stripComment(t.replace(/^-\s+/, ''));
        if (v === '>' || v === '|') { unresolved = unresolved || `${listKey} 用了块标量`; continue; }
        if (v) got[SCALAR_KEYS.includes(listKey) ? 'platforms' : listKey].push(unquote(v));
        continue;
      }
      // requires 块里出现既不是键也不是列表项的行：认不出。
      unresolved = unresolved || 'requires 块里有无法解析的行';
    }
    out.push({
      bins: [...new Set(got.bins)],
      skills: [...new Set(got.skills)],
      siblings: [...new Set(got.siblings)],
      files: [...new Set(got.files)],
      platforms: [...new Set(got.platforms)],
      unresolved
    });
  }
  return out;
}
// bins 检测走 PATH：Windows 还要认 .cmd/.exe/.bat（npm 全局装的 CLI 多为 .cmd）。
function hasBin(bin) {
  if (bin.includes('/') || bin.includes('\\')) return fs.existsSync(bin);
  const exts =
    process.platform === 'win32'
      ? [...(process.env.PATHEXT || '.EXE;.CMD;.BAT;.COM').split(';'), '']
      : [''];
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      try { if (fs.existsSync(path.join(dir, bin + ext))) return true; } catch { /* 权限/超长路径：跳过 */ }
    }
  }
  return false;
}
// 路径包含判定（按解析后的真实路径，避免 `~/.agents/skills -> .codex/skills` 这种镜像被当成第二份真源）。
function externalsUnder(child, parent) {
  if (!child || !parent) return false;
  const c = (() => { try { return norm(real(child)); } catch { return null; } })();
  if (!c) return false;
  // parent 也必须解析：调用方传进来的常是已解析过的 codexResolved，但 agentsSkills 侧是字面路径。
  const p = (() => { try { return norm(real(parent)); } catch { return norm(parent); } })();
  return c === p || c.startsWith(p + path.sep);
}
// 容器里的链接是否落在本仓库 skills/ 之下；是则返回技能名。
// 仓库搬迁后链接会整片悬空（目标不存在，realpath 解析不出来）——那种情况按**字面路径**再判一次，
// 否则「搬迁后全部悬空」会被误判成「容器里没有本仓库链接」，进而报「无法判定布局」（第二轮 S1）。
function repoLinkName(dir, name) {
  const p = path.join(dir, name);
  const abs = readlinkOr(p);
  if (!abs) return null;
  const repoRoot = norm(real(repoSkills));
  const candidates = [abs];
  try { candidates.unshift(path.join(real(path.dirname(abs)), path.basename(abs))); } catch { /* 父目录也没了 */ }
  for (const target of candidates) {
    if (norm(target).startsWith(repoRoot + path.sep)) return path.relative(repoRoot, target);
  }
  return null;
}

/**
 * 本机 requires 评估：与 skills-core.evaluateRequires 同一口径，返回未满足项 {kind, name}[]。
 *   kind: 'bin' | 'skill' | 'sibling' | 'unresolved'
 * 口径必须一致，否则 check-links 说「正常裁剪」、link.mjs 说「跳过」，或反过来——
 * 两个工具对同一台机器给出相反结论，用户不知道该信哪一个。
 */
function evaluateRequires(req, {name, names, siblingsBase}) {
  const unmet = [];
  for (const b of req.bins) if (!hasBin(b)) unmet.push({kind: 'bin', name: b});
  // skills：仓库里有同名技能目录且本机装得上才算满足（与 evaluateRequires 的 skillsByName + exists 一致）。
  const have = names || [];
  for (const n of req.skills) if (!have.includes(n)) unmet.push({kind: 'skill', name: n});
  // siblings：同机**带 SKILL.md 能独立加载**的技能（容器或仓库里都行）。
  // 注意本仓库自己不能算——`siblings: [voice-quick-call]` 若只在本仓库有，
  // 迁移到一半（仓库有、容器还没链）时不能算满足，正是要裁掉的情形。
  for (const sib of req.siblings) {
    const candidates = [
      siblingsBase ? path.join(siblingsBase, sib) : null,
      path.join(home, '.codex', 'skills', sib)
    ].filter(Boolean);
    const ok = candidates.some(c => fs.existsSync(path.join(c, 'SKILL.md')));
    if (!ok) unmet.push({kind: 'sibling', name: sib});
  }
  // files：相对技能目录的必需产物（与 skills-core.evaluateRequires 同口径）。
  for (const rel of req.files || []) {
    if (!fs.existsSync(path.join(repoSkills, name, rel))) unmet.push({kind: 'file', name: rel});
  }
  // platforms / when_platform：当前平台不在声明范围内 → 本机不适用，按正常裁剪处理。
  // 平台名要归一（win32/windows、darwin/macos 都是同一台机器），否则 "windows" 永远对不上 win32。
  const platforms = req.platforms || [];
  const cur = normalizePlatformName(process.platform);
  if (platforms.length && !platforms.map(normalizePlatformName).includes(cur)) {
    unmet.push({kind: 'platform', name: `仅限 ${platforms.join('/')}（当前 ${cur}）`});
  }
  // 声明了 requires 但解析不出内容：按「不可判定」处理，不许当成无要求放行（P3）。
  if (req.unresolved) unmet.push({kind: 'unresolved', name: String(req.unresolved)});
  return unmet;
}
/** unmet → 人话（与 skills-core.unmetReasons 同措辞）。 */
function unmetReasons(unmet) {
  return unmet.map(u =>
    u.kind === 'bin'
      ? `缺 ${u.name}`
      : u.kind === 'skill'
        ? `缺技能 ${u.name}`
        : u.kind === 'sibling'
          ? `缺同级目录 ${u.name}`
          : u.kind === 'file'
            ? `缺文件 ${u.name}`
            : u.name
  );
}
// 外部管理条目清单：与 link.mjs 同一默认值，允许被 paths.container-external 覆盖。
let externalList = DEFAULT_EXTERNAL;
let toolPathsData = null;
try {
  toolPathsData = loadToolPaths(home).data;
  externalList = containerExternal(home, DEFAULT_EXTERNAL);
} catch (e) {
  // 配置坏掉必须报出来：静默用默认值会让两个工具对同一台机器给出相反结论。
  add('layout', `配置读取失败：${e.message}`);
}
/** 配置对象（读失败时返回 {}，错误已在上面报过，不重复报）。 */
const safeCfg = () => toolPathsData || {};
const NON_MANAGED = externalList;

// 仓库完整性先查：SKILL.md 被删/改名的技能目录不能因为过滤而被静默忽略。
const repoAllDirs = allSkillDirs(repoSkills);
for (const name of repoAllDirs) {
  // M4：必须是**普通文件**。existsSync 会把目录/悬空链接当成「有 SKILL.md」，让空壳技能静默通过。
  const kind = fileKindOf(path.join(repoSkills, name, 'SKILL.md'));
  if (kind === 'denied') {
    add('unreadable', `仓库技能 SKILL.md 不可读：skills/${name}/SKILL.md（权限不足，无法确认技能完整性）`);
  } else if (kind !== 'file') {
    add('missing', `仓库技能缺 SKILL.md：skills/${name}（目录在，但技能不会被任何 agent 加载）`);
  }
  const nm = readSkillName(name);
  if (nm && nm !== name) {
    warn('unmanaged', `技能名与目录名不一致：skills/${name}/SKILL.md 的 name 是 "${nm}"（前端展示与链接名会分裂）`);
  }
  // scope 是**声明**不是错误：标错了（拼错/大小写/用了别名）会让裁剪静默失效——
  // 机器角色是 work 时，写错成 "Personal" 的技能会照装不误，反倒写错成别的词就永远装不上。
  // 所以只校验取值合法性，不要求每个技能都必须标（未标 = 不裁剪，属正常）。
  const sc = readScope(path.join(repoSkills, name));
  if (sc && !SCOPES.includes(sc)) {
    warn('scope', `skills/${name}/SKILL.md 的 scope 不是合法值："${sc}"（应为 ${SCOPES.join(' / ')}）`);
  }
}

if (!fs.existsSync(repoSkills)) {
  add('missing', `缺少仓库技能目录：${repoSkills}`);
} else if (allSkillDirs(repoSkills).length === 0) {
  // 防误判：把仓库根当 --repo-skills 传进来时，这里会静默变成「0 个技能全部一致」，必须显式拦下。
  add('missing', `仓库技能目录里没有技能：${repoSkills}（--repo-skills 应指向仓库的 skills 目录；只写了仓库根？）`);
} else {
  const names = allSkillDirs(repoSkills);
  report.skills = names.length;
  report.skippedRequires = [];
  report.skippedSkillDeps = {};
  // 仓库技能名 → 磁盘名（Windows 大小写不敏感，容器里的 `Foo` 与仓库的 `foo` 视为同名）。
  const repoSkillIndex = new Map(names.map(n => [process.platform === 'win32' ? n.toLowerCase() : n, n]));
  const findRepoSkill = raw => (repoSkillIndex.get(process.platform === 'win32' ? raw.toLowerCase() : raw) ?? null);
  const wantRepo = norm(real(repoSkills));

  // ---- 布局判定（只有两种：真源 / 容器） ----
  // 判据必须是**结构属性**，不能是「已经建了几条指向本仓库的链接」（第二轮 S1）：
  //   新机器建好入口还没 apply、仓库搬迁导致整片链接悬空、本机所有技能 requires 都满足不了——
  //   这三种都是正常过程态，用内容属性判会把它们全判成「无法判定布局」，和 link.mjs status 的
  //   「就绪 ✅」互相矛盾，且把用户引向已经废弃的真源布局。
  // 结构判据：~/.agents/skills 是实体技能目录 → 容器布局（总库在这里）。
  //   ~/.codex/skills 的工具视图属于容器布局的一部分，两处同名链接是**正常**的，
  //   不是「两套并存」——只有它里面出现**实体技能副本**才是漂移。
  const codexDirState = statOr(codexSkills);
  if (codexDirState.denied) {
    add('unreadable', `~/.codex/skills 不可读（权限不足），无法判定布局`);
  }
  const codexEntriesResult = readdirNames(codexSkills);
  if (codexEntriesResult.error === 'denied') {
    add('unreadable', `~/.codex/skills 不可读（权限不足），无法判定布局`);
  }
  const codexEntries = codexEntriesResult.names;
  const codexIsRealDir = isRealDir(codexSkills);
  // S2：~/.codex/skills 本身是链接时，语义以解析结果为准（容器允许是链接）。
  const codexIsDirVia = isDirVia(codexSkills);
  const codexIsContainer = !codexIsRealDir && codexIsDirVia;
  // 容器的**真实落点**：`~/.codex/skills` 本身是链时，里面的条目写在它指向的目录里（S2）。
  // P1 的根因就在这里：旧版用 readdir/lstat 只看链接字面位置，容器是链接时里面的条目整个看不见，
  // 于是「容器里有指向本仓库的链接」恒为 0，`mixed` 的判据永远凑不齐 → 走不到两套并存分支。
  const codexResolved = (() => {
    if (!codexIsDirVia) return null;
    try { return norm(real(codexSkills)); } catch { return null; }
  })();
  // 容器里指向本仓库的链接名：两个位置都数（字面 / 解析后），取并集。
  //   实体容器两种写法是同一批；链接容器只有解析位置有效。任何一种形态漏数都会让 mixed 漏判。
  const repoLinksIn = dir => {
    if (!dir) return [];
    return readdirNames(dir).names.filter(n => repoLinkName(dir, n) !== null).sort();
  };
  const repoLinkSet = new Set([...repoLinksIn(codexSkills), ...repoLinksIn(codexResolved)]);
  const codexRepoLinkCount = repoLinkSet.size;
  const hasRepoLink = codexRepoLinkCount > 0;
  // S2：~/.agents/skills 也可能是链到别处（合法的真源镜像）；同样跟随解析后再看。名字以 `.` 开头的不算技能。
  const agentsIsDirVia = isDirVia(agentsSkills);
  const agentsIsLink = isLink(agentsSkills);
  const resolvedOrNull = p => {
    try { return norm(real(p)); } catch { return null; }
  };
  // `.agents/skills` 解析后的落点下的技能名（实体目录与链接条目都算——链接条目同样是「装在那里的技能」）。
  const agentsResolved = resolvedOrNull(agentsSkills);
  const skillsAtAgents = dir => {
    if (!dir) return [];
    return readdirNames(dir, {withFileTypes: true}).names
      .filter(e => (e.isDirectory() || e.isSymbolicLink()) && !e.name.startsWith('.'))
      .filter(e => fileKindOf(path.join(dir, e.name, 'SKILL.md')) === 'file')
      .map(e => e.name)
      .sort();
  };
  const sourceRaw = skillsAtAgents(agentsIsDirVia ? agentsSkills : null);
  // **布局判据只看结构属性，不看内容**（第三轮 S1）：`.agents/skills` 是不是链接、`.codex/skills`
  // 是不是实体目录，与「容器里有没有本仓库的链接」无关——新机器零链接、仓库搬迁后整片悬空、
  // 全部技能都因 requires 被跳过，这三种都是正常过程态，不能因此报「无法判定布局」。
  const sourceDir = sourceRaw;
  // ---- 两套并存（迁移中途）的判定 ----
  // **唯一排除的是镜像形态**：`.agents/skills` 解析到容器落点本身、或干脆就在容器落点里面
  // （`.agents/skills -> ~/.codex/skills` 这种），那一批就是容器里的同一批，不是第二份真源。
  const agentsPointsAtCodex = !!agentsResolved && !!codexResolved && agentsResolved === codexResolved;
  const codexIsUnderAgents = !!codexResolved && externalsUnder(agentsSkills, codexResolved);
  const agentsIsMirror = agentsPointsAtCodex || codexIsUnderAgents;
  // `.agents` 侧真实存在的技能（镜像形态下不算第二份；悬空/空目录自然为空）。
  const agentsSideSkills = agentsIsMirror ? [] : skillsAtAgents(agentsResolved);
  // 容器落点里**实体技能**（不是指向本仓库的链接、不是外部条目）——迁移里容器侧留下的旧副本。
  const codexSideReal = (() => {
    const dir = codexResolved || null;
    if (!dir) return [];
    return readdirNames(dir).names
      .filter(n => !n.startsWith('.') && !NON_MANAGED.includes(n))
      .filter(n => repoLinkName(dir, n) === null)
      .filter(n => isRealDir(path.join(dir, n)) && fileKindOf(path.join(dir, n, 'SKILL.md')) === 'file')
      .sort();
  })();
  // 成立条件（四种形态全在内，P1）：
  //   ① 容器里真的出现了指向本仓库的链接（容器实体/容器经链解析都算，按解析落点去数）；
  //   ② 除容器入口本身之外，还有一处**实体技能**副本（`.agents` 侧，或其解析落点名下的技能）。
  // 修前 `mixed` 形如 `… && !codexLinkSitsInRepo`，而 `codexRepoLinkCount > 0` 与
  // `codexLinkSitsInRepo` 在「容器是链接」形态下互相绑死，分支永远走不到。
  // 容器布局成立：~/.agents/skills 是实体目录且装着技能链接。
  //   .codex/skills 里有同名链接属正常（它是视图）；有实体副本才判为漂移。
  // 现行架构：~/.agents/skills 是实体总库（装着指向仓库的链接），~/.codex/skills 是它的视图。
  // 「两套并存」只在**老形态**下成立：总库里装的是技能**实体副本**（不是链接），
  // 同时 Codex 侧也在用链接指向仓库——那才是「哪一套为准不确定」的迁移中途。
  // 现行架构里总库装的是链接、Codex 视图是同批链接，是正常态；
  // 视图里若混进实体副本，那是 unmanaged 警告（见下方 container 分支），不是两套并存。
  const agentsSideRealCopies = (() => {
    if (!agentsResolved) return [];
    return readdirNames(agentsResolved).names
      .filter(n => !n.startsWith('.') && agentsSideSkills.includes(n))
      .filter(n => !isLink(path.join(agentsResolved, n)))
      .filter(n => isRealDir(path.join(agentsResolved, n)))
      .sort();
  })();
  const mixed = hasRepoLink && agentsSideRealCopies.length > 0;
  let layout = null;
  if (mixed) {
    // 布局名必须与「无法判定」区分开：mixed 是**已判定**的迁移中途态，说成「无法判定」
    // 会让用户以为工具没看懂，其实它看清了并给出了二选一路径（第二轮 P1）。
    layout = 'mixed';
    const atLabel = agentsIsLink
      ? `~/.agents/skills（链接，解析到 ${agentsResolved || '(无法解析)'}）`
      : '~/.agents/skills';
    const parts = [
      `两套并存：容器（~/.codex/skills${codexIsContainer ? ` 经链接解析到 ${codexResolved || '(无法解析)'}` : ''}）里已有 ` +
        `${codexRepoLinkCount} 条指向本仓库的链接（${[...repoLinkSet].join(', ')}），`,
      `而 ${atLabel} 仍是另一份 ${agentsSideSkills.length} 个技能的实体副本（${agentsSideSkills.join(', ')}）`,
      '。现在两套都在生效，哪一套是准的并不确定，这是迁移中途状态，请在下面两条路里选一条走完：\n' +
        '      (a) 收敛到现行架构（推荐）：node scripts/bootstrap-skills.mjs apply —— ' +
        '它会把总库里的实体副本与 ~/.codex/skills 里的链接统一成「总库实体 + 逐技能链接」；\n' +
        '      (b) 若确实要保留实体副本作为真源，先删掉 ~/.codex/skills 里指向仓库的链接。\n' +
        '      注意：本工具不会替你删任何副本。'
    ];
    add('layout', parts.join(''));
    addHint(`仍在另一处实体目录里：${agentsSideSkills.join(', ')}`);
    if (repoLinkSet.size) addHint(`已链到仓库：${[...repoLinkSet].join(', ')}`);
    if (codexSideReal.length) addHint(`容器里另有实体技能副本：${codexSideReal.join(', ')}`);
  } else if (sourceDir.length > 0 && agentsIsLink) {
    // ~/.agents/skills 是链 = 镜像形态，真源永远是它指向的那个（通常是容器）。
    // 悬空链接/零链接的容器机器都会落在这里：.agents 只是容器的镜像，不能因为它里面有东西就判回真源布局。
    layout = codexIsRealDir || codexIsDirVia ? 'container' : 'source';
  } else if (sourceDir.length > 0) {
    // ~/.agents/skills 里装着技能，要看它们是**链接**还是**实体副本**：
    //   - 链接（指向仓库）= 容器布局：这里是总库，逐技能链到仓库，正是现行架构；
    //   - 实体副本 = 老的真源布局，技能内容直接躺在 .agents 里。
    // 只看「有没有技能」会把现行架构误判成老布局（真实踩过）。
    const agentsEntries = readdirNames(agentsIsDirVia ? agentsSkills : null).names
      .filter(n => !n.startsWith('.') && sourceDir.includes(n));
    const agentsRealDirs = agentsEntries.filter(n => !isLink(path.join(agentsSkills, n))).length;
    const agentsLinks = agentsEntries.length - agentsRealDirs;
    layout = agentsRealDirs > 0 && agentsLinks === 0 ? 'source' : 'container';
  } else if (codexIsRealDir || codexIsContainer) {
    layout = 'container';
  }
  report.layout = layout;
  report.layoutLabel =
    layout === 'source'
      ? '真源布局（技能真源 = ~/.agents/skills 实体目录；~/.codex/skills 只留自带条目；此布局下 check-links 只做审计，不驱动建链）'
      : layout === 'container'
        ? '容器布局（~/.agents/skills 为实体总库：逐技能链接到当前仓库；~/.codex/skills 是它的工具视图，含 .system 等内置条目；.claude/.zcode 整目录链到总库）'
        : layout === 'mixed'
          ? '两套并存（迁移中途：容器里已有一部分指向本仓库的链接，另一处仍是实体技能副本；需先选定布局再收口）'
          : null;

  if (!layout && !mixed) {
    add(
      'layout',
      `无法判定布局：~/.codex/skills 既不是实体目录（也不存在），~/.agents/skills 也不是含技能的实体目录；` +
        `这是一台还没接入的机器。接入方式：node scripts/bootstrap-skills.mjs clone --remote <url>` +
        `（已有仓库则 node scripts/bootstrap-skills.mjs apply）`
    );
  }

  // ---- 真源布局 ----
  if (layout === 'source') {
    for (const name of names) {
      const p = path.join(agentsSkills, name);
      const st = lstatOr(p);
      if (!st) {
        if (strict) add('missing', `真源布局缺技能目录：~/.agents/skills/${name}`);
        else report.notInstalled.push(name);
        continue;
      }
      if (st.isSymbolicLink()) {
        add(
          'layout',
          `布局不符：真源布局下 ~/.agents/skills/${name} 应为实体目录，实际是指向 ${readlinkOr(p) || '?'} 的链接`
        );
        continue;
      }
      if (!fs.existsSync(path.join(p, 'SKILL.md'))) {
        add('missing', `真缺文件：~/.agents/skills/${name} 缺 SKILL.md`);
      }
      // P11：权限不足（denied）与缺失必须分开报，不能让「读不到」伪装成「没有」。
      const yamlKind = fileKindOf(path.join(p, 'agents', 'openai.yaml'));
      if (yamlKind === 'denied') {
        add('unreadable', `不可读：~/.agents/skills/${name}/agents/openai.yaml（权限不足，无法确认中文显示名；不是缺文件）`);
      } else if (yamlKind === 'missing' || yamlKind === 'notfile') {
        add('missing', `真缺文件：~/.agents/skills/${name} 缺 agents/openai.yaml（中文显示名）`);
      }
    }
    // 两处实体副本 = 真错：真源布局下 ~/.codex/skills 只允许外部管理条目（如 .system）。
    const codexDup = [];
    try {
      for (const e of fs.readdirSync(codexSkills, {withFileTypes: true})) {
        if (NON_MANAGED.includes(e.name)) continue;
        const p = path.join(codexSkills, e.name);
        if (e.isDirectory() && !e.isSymbolicLink() && fs.existsSync(path.join(p, 'SKILL.md'))) {
          codexDup.push(e.name);
        }
      }
    } catch { /* 目录不存在：真源布局允许 */ }
    if (codexDup.length) {
      add('duplicate', `实体重复：以下技能在 ~/.codex/skills 也有实体副本（真源布局应只留外部条目）：${codexDup.join(', ')}`);
    }
    if (isRealDir(zcodeSkills)) {
      const zDup = allSkillDirs(zcodeSkills);
      if (zDup.length) {
        add('duplicate', `实体重复：~/.zcode/skills 是实体目录且含技能副本：${zDup.join(', ')}（应清空或改为链接）`);
      }
    }
    // 悬空链接 + 退役技能：两个目录都扫（允许存在链接残留，但要指出）。
    for (const [label, dir] of [['~/.agents/skills', agentsSkills], ['~/.codex/skills', codexSkills]]) {
      let entries = [];
      try { entries = fs.readdirSync(dir); } catch { continue; }
      for (const name of entries) {
        const p = path.join(dir, name);
        if (RETIRED.includes(name)) add('retired', `退役技能入口仍在：${label}/${name}`);
        const target = readlinkOr(p);
        if (!target) continue;
        if (!fs.existsSync(target)) add('dangling', `悬空链接：${label}/${name} -> ${target}（目标不存在）`);
      }
    }
  }

  // ---- 容器布局 ----
  if (layout === 'container') {
    // 已安装技能的入口前缀：默认看 Codex 视图；机器没有 ~/.codex 时看总库。
    const installedLabel = codexViewRequired ? '~/.codex/skills' : '~/.agents/skills';
    // (0) 总库本身：~/.agents/skills 是实体目录，里面的每条技能链接都必须指向本仓库且不悬空。
    //     总库才是裁剪与建链的落点，它有问题时 Codex 视图跟着错，所以先查它。
    //     例外：外部管理条目（内置 .system、本机 paths.container-external 登记的私有技能）
    //     本来就不来自本仓库，链接形态同样放行并记入 nonManaged——与视图分支 (a) 口径一致。
    for (const name of readdirNames(agentsSkills).names) {
      if (name.startsWith('.')) continue;
      if (NON_MANAGED.includes(name)) { report.nonManaged.push(name); continue; }
      const ap = path.join(agentsSkills, name);
      const ast = lstatOr(ap);
      if (!ast || !ast.isSymbolicLink()) continue; // 总库里的实体条目走后面的 unmanaged 判定
      if (!fs.existsSync(ap)) {
        add('dangling', `悬空链接：~/.agents/skills/${name} -> ${readlinkOr(ap) || '?'}（目标不存在）`);
        continue;
      }
      const inRepo = repoLinkName(agentsSkills, name);
      if (inRepo === null) {
        add('mislinked', `总库里的链接不指向本仓库：~/.agents/skills/${name} -> ${readlinkOr(ap) || '(无法解析)'}`);
      } else if (inRepo !== name) {
        add('layout', `链接名不符：~/.agents/skills/${name} 指向仓库 skills/${inRepo}`);
      }
    }

    // (a) 容器里逐条目检查：指向本仓库的链接必须正确，外部管理条目放行，其余一律报出。
    const linkedSkills = [];
    for (const name of codexEntries) {
      const p = path.join(codexSkills, name);
      const st = lstatOr(p);
      const isLink = !!st && st.isSymbolicLink();
      const inRepoLink = repoLinkName(codexSkills, name);
      if (RETIRED.includes(name)) add('retired', `退役技能入口仍在：~/.codex/skills/${name}`);

      // 外部管理条目：无论实体还是链接形态都记 nonManaged，不算错误。
      // （旧版只在实体分支记、链接分支静默吞掉，导致与 link.mjs status 的计数对不上。）
      if (isLink && inRepoLink === null && NON_MANAGED.includes(name) && fs.existsSync(p)) {
        report.nonManaged.push(name);
        continue;
      }
      if (isLink && inRepoLink === null) {
        // 指向容器外的链接（名单外的外部安装，或悬空）。
        if (!fs.existsSync(p)) {
          add('dangling', `悬空链接：~/.codex/skills/${name} -> ${readlinkOr(p) || '?'}（目标不存在）`);
          continue;
        }
        let got = null;
        try { got = real(p); } catch { got = null; }
        // P2：名字与仓库技能同名、但链到容器外 —— 这是「同一技能两处实体副本」唯一漏判的形态。
        // 旧版一律只报 mislinked（用户以为「改个链就行」），完全没意识到容器外那份是**漂移的独立副本**，
        // 改链只是把副本从入口摘掉，副本本身还在、还会被别的 agent 直接读到。
        // 与 link.mjs 的 link-outside-repo 口径对齐：本工具**不接管**容器外目录的链接，
        // 所以这里不自动修、也不并进 nonManaged，而是报 duplicate 并交人工决定留哪份。
        const resolved = findRepoSkill(name);
        if (resolved) {
          // P2 文案：真实目标路径写**原始链接目标**（字面），再补解析后落点。
          const raw = readlinkOr(p) || got || '(无法解析)';
          add(
            'duplicate',
            `实体重复：~/.codex/skills/${name} -> ${raw}（容器外同名技能，与仓库 skills/${resolved} 是两份独立副本，会各自漂移）。` +
              `本工具不接管容器外的链接（不删、不改链），需人工决定保留哪份：` +
              `要仓库版就手动改链到本仓库；要外部版就把它登记为外部管理条目、并移走仓库 skills/${resolved}`
          );
          continue;
        }
        add('mislinked', `错位链接：~/.codex/skills/${name} -> ${got || '(无法解析)'}，容器布局下应指向本仓库 skills/${name}`);
        continue;
      }

      if (isLink) {
        // 指向本仓库的链接：悬空 / 名字对不上都算错。
        if (!fs.existsSync(p)) {
          add('dangling', `悬空链接：~/.codex/skills/${name} -> ${readlinkOr(p) || '?'}（目标不存在，仓库里已无对应技能）`);
        } else if (inRepoLink !== name) {
          add('layout', `链接名不符：~/.codex/skills/${name} 指向仓库 skills/${inRepoLink}，名字应与仓库技能名一致`);
        } else {
          linkedSkills.push(name);
        }
        continue;
      }

      // 非链接：实体目录/文件。
      if (NON_MANAGED.includes(name)) { report.nonManaged.push(name); continue; }
      const repoName = findRepoSkill(name);
      if (repoName && entryIsDir(p)) {
        // 仓库里也有同名技能：容器里留实体副本会让两端漂移，这是真错。
        add('duplicate', `实体重复：~/.codex/skills/${name} 是实体目录，而仓库里也有 skills/${repoName}（应改为指向仓库的链接）`);
        continue;
      }
      if (entryIsDir(p)) {
        warn('unmanaged', `非仓库实体技能：~/.codex/skills/${name} 是实体目录，但仓库 skills/ 里没有同名技能（如非外部管理条目请登记或移走）`);
      } else if (!st) {
        continue;
      } else if (isRepoGeneratedDoc(name)) {
        // 生成器产出的文档不是技能条目，混进容器只会让人以为「这里还有一份技能」。
        warn('unmanaged', `非技能文件：~/.codex/skills/${name} 是仓库生成器的旧产物（当前放在仓库 skills/${name}），应移出容器`);
      } else {
        warn('unmanaged', `非仓库实体条目：~/.codex/skills/${name} 不是目录，也不是指向仓库的链接`);
      }
      report.nonManaged.push(name);
    }

    // (b) 仓库有、容器没链 / 缺显示名：每技能只报一条聚合问题（M7 去重），
    //     且 requires 本机不满足的属于**正常裁剪**而不是错误（M1，与 bootstrap/link 口径一致），
    //     否则 CI 里只要仓库有一个依赖装不上的技能就永久红。
    for (const name of names) {
      if (linkedSkills.includes(name)) continue;
      const st = lstatOr(path.join(codexSkills, name));
      // 悬空 / 错位 / 名字不符的链接已在上面按 dangling / mislinked / layout 报过，这里不重复。
      if (st) continue;
      if (!codexViewRequired) {
        // 没有 Codex 视图：不要求 .codex/skills 存在，但仍要确认总库里有这个技能。
        // 总库条目存在时，形态 / 悬空已由 (0) 核对；能加载就记为已装，供 (c')(e)(f) 继续检查。
        const masterEntry = path.join(agentsSkills, name);
        if (lstatOr(masterEntry)) {
          if (fileKindOf(path.join(masterEntry, 'SKILL.md')) === 'file') linkedSkills.push(name);
          continue;
        }
      }
      const reasons = [`未建链：${installedLabel}/${name} 不存在`];
      const req = parseRequires(path.join(repoSkills, name, 'SKILL.md'));
      const unmet = evaluateRequires(req, {name, names, siblingsBase: codexSkills});
      // P3：判据从「只认 bins」改成「任一项缺」——bins/skills/siblings 都算，
      // 且**解析不出内容**（unresolved）同样不能判成「正常裁剪」，必须继续往下报成问题。
      const declared = req.bins.length + req.skills.length + req.siblings.length + (req.files || []).length + (req.platforms || []).length;
      const hardUnmet = unmet.filter(u => u.kind !== 'unresolved');
      const onlyUnresolved = unmet.length > 0 && hardUnmet.length === 0 && !!req.unresolved;
      if (!onlyUnresolved && declared > 0 && hardUnmet.length > 0) {
        report.skippedRequires.push(name);
        report.skippedSkillDeps[name] = hardUnmet.map(u => u.name);
        if (strict) {
          // P4：--strict 下「正常裁剪」升级为问题（帮助文案承诺的就是这条，旧版只承诺不兑现）。
          add(
            'skip-requires',
            `依赖不满足未装（--strict）：${installedLabel}/${name} 未建链，因为${unmetReasons(hardUnmet).join('、')}`
          );
        }
        continue; // 非 --strict 下依赖本机不满足 = 正常不装，不算问题
      }
      if (req.unresolved) {
        // 声明了 requires 却解析不出内容：既不能当「无要求」放行，也不能当「正常裁剪」吞掉。
        reasons.push(`requires 无法解析（${req.unresolved}），无法判定该技能在本机是否该装`);
      }
      // (c) 仓库技能自身完整性：缺 agents/openai.yaml 也算缺（中文显示名会退回英文标识符）。
      const yamlState = openaiYamlState(name);
      if (yamlState.kind === 'denied') {
        // P11：不可读 ≠ 缺失，单独报 unreadable，不并进「缺 agents/openai.yaml」。
        add('unreadable', `不可读：skills/${name}/agents/openai.yaml（权限不足，无法确认中文显示名；不是缺文件）`);
      } else if (!yamlState.ok) {
        reasons.push('缺 agents/openai.yaml（中文显示名会退回英文标识符）');
      }
      add('missing', reasons.join('；'));
    }
    // (c') 已链接技能也要查显示名：链接建好了但显示名缺失，是同一类问题，不能只在未链接时查。
    //      P11：denied 走 unreadable，不能报成「缺 agents/openai.yaml」。
    for (const name of names) {
      if (!linkedSkills.includes(name)) continue;
      const {ok, kind} = openaiYamlState(name);
      if (ok) continue;
      if (kind === 'denied') {
        add('unreadable', `不可读：skills/${name}/agents/openai.yaml（权限不足，无法确认中文显示名；不是缺文件）`);
      } else {
        add('missing', `仓库技能缺 agents/openai.yaml（中文显示名）：skills/${name}`);
      }
    }

    // (d) 各 agent 整目录入口的期望目标表。
    // ~/.agents/skills 是**总库实体目录**，不是链接；其他工具整目录链到它。
    let wantMaster = null;
    try { wantMaster = real(agentsSkills); } catch { wantMaster = null; }
    const ENTRY_TARGETS = [
      {rel: '.zcode/skills', p: zcodeSkills, required: false, why: '存在时必须整目录链到总库 ~/.agents/skills'},
      {rel: '.claude/skills', p: claudeSkills, required: false, why: '存在时必须整目录链到总库 ~/.agents/skills'}
    ];
    for (const {rel, p, required, why} of ENTRY_TARGETS) {
      const st = lstatOr(p);
      if (!st) {
        if (required) add('layout', `布局不符：缺少 ${rel}（${why}）`);
        continue; // 可选目录：没装该 agent 不算错
      }
      if (!st.isSymbolicLink()) {
        add('layout', `布局不符：${rel} 应为链接，实际是实体目录（${why}）`);
        continue;
      }
      let got = null;
      try { got = real(p); } catch { got = null; }
      if (!got) add('dangling', `悬空链接：${rel} -> ${readlinkOr(p) || '?'}（目标不存在）`);
      else if (!wantMaster || norm(got) !== norm(wantMaster)) {
        add('layout', `${rel} 未指向总库 ~/.agents/skills（实际 -> ${got}；${why}）`);
      }
    }

    // (e) 已链接技能的 requires：链接了但本机缺依赖 → 警告（换机器最常见的问题，不是结构性错误）。
    //     P3：口径与 skills-core.evaluateRequires 一致——bins / skills / siblings 三项都算；
    //     任一项解析不出内容一律报「依赖无法判定」，绝不默认「没有要求」放行。
    for (const name of linkedSkills) {
      const req = parseRequires(path.join(repoSkills, name, 'SKILL.md'));
      const unmet = evaluateRequires(req, {name, names, siblingsBase: codexSkills});
      if (req.unresolved) {
        // 认不出来就说认不出来，不能默认「没有要求」放行。
        warn('requires', `依赖无法判定：${installedLabel}/${name} 的 metadata.requires 有解析不了的内容（${req.unresolved}）（bootstrap-skills.mjs 会保守跳过不链接）`);
        continue;
      }
      // 平台不符是**链接正确、但本机本就不该跑它**：既不是缺依赖（换台机器也补不上），
      // 也不该混进「依赖未满足」里吓人。单列一条，提示这是声明范围内的正常状态。
      const onlyPlatform = unmet.length > 0 && unmet.every(u => u.kind === 'platform');
      if (onlyPlatform) {
        warn('requires', `平台不适用：${installedLabel}/${name} 已链接，但技能声明 ${unmet.map(u => u.name).join('、')}；在本机属正常状态，无需处理`);
      } else if (unmet.length) {
        warn('requires', `依赖未满足：${installedLabel}/${name} 已链接，但本机缺 metadata.requires 声明的 ${unmetReasons(unmet).join('、')}`);
      }
    }

    // (f) 已装但越界的技能：只有设了角色（--profile 或配置 host.role）才有意义。
    //     机器角色变了之后此前装的技能会留在原地，不报出来就等于设了 profile 也看不出任何变化；
    //     默认只警告不动手，清理走 bootstrap-skills.mjs apply --prune-out-of-scope。
    //     取值顺序与 bootstrap-skills.mjs 的 resolveProfile 完全一致：host.role 权威，旧键 host.profile /
    //     paths.profile 只在没有 host.role 时生效，unknown 视同未设。两处口径一旦分叉，就会出现
    //     「apply 按角色建链、check 却按未设角色核对」的双标准。
    const roleOf = (key) => {
      try { return configValue(home, key) || ''; } catch { return ''; }
    };
    let profileName = normalizeProfileName(profileArg || '');
    if (!profileName) {
      for (const key of ['host.role', 'host.profile']) {
        const name = normalizeProfileName(roleOf(key));
        if (name && name !== 'unknown') { profileName = name; break; }
      }
    }
    const allowedScopes = profileName ? SCOPE_PROFILES[profileName] || null : null;
    if (allowedScopes) {
      for (const name of linkedSkills) {
        const sc = readScope(path.join(repoSkills, name));
        if (!sc || allowedScopes.includes(sc)) continue;
        // 非法值已经在别处报过「不是合法值」了，再报一条越界只是噪音，
        // 还会把真正的越界（合法值但不属于本机角色）淹没掉。
        if (!SCOPES.includes(sc)) continue;
        warn('scope', `已装但越界：${installedLabel}/${name} 的 scope=${sc}，本机角色 ${profileName} 只装 ${allowedScopes.join('/')}；确认不用就跑 bootstrap-skills.mjs apply --prune-out-of-scope（只摘链接，仓库内容不动）`);
      }
    }
  }
}

// ok 的口径必须能被 JSON 消费者复现：failedByWarnings 单独给出原因，
// 否则 --warn-as-error 下会出现「ok=false 但 problems=[]」这种自相矛盾的载荷。
// nonManaged 由总库与视图两处分别登记，同名会重复，输出前按名字去重。
report.nonManaged = [...new Set(report.nonManaged)];
const failedByWarnings = warnAsError && warnings.length > 0;
report.failedByWarnings = failedByWarnings;
report.ok = problems.length === 0 && !failedByWarnings;
report.problems = problems;
report.warnings = warnings;
if (json) {
  console.log(JSON.stringify(report, null, 2));
} else {
  console.log(`仓库技能 ${report.skills} 个；home=${home}`);
  console.log(`仓库技能目录：${report.repoSkills}`);
  console.log(`识别布局：${report.layoutLabel || '无法判定（见下方问题）'}`);
  if (report.notInstalled.length) {
    // notInstalled 只在真源布局且非 --strict 时出现（--strict 下已升级为 missing 问题）。
    console.log(`提示：本机未安装仓库技能 ${report.notInstalled.length} 个（真源布局允许按机器裁剪；加 --strict 可升级为错误）：${report.notInstalled.join(', ')}`);
  }
  if (report.nonManaged.length) console.log(`外部管理条目 ${report.nonManaged.length} 个（不算错误）：${report.nonManaged.join(', ')}`);
  for (const e of report.agentEntries) console.log(`  ${e.path}: ${e.state}`);
  if (report.layout === 'source') console.log('说明：真源布局下 bootstrap-skills.mjs 不适用（它是为容器布局收敛入口的）；本工具只做审计。');
  if (report.skippedRequires.length) {
    // P4：文案必须跟实际退出码口径一致——--strict 下这批已经升级为问题，不能再写「不算错误」。
    console.log(
      strict
        ? `依赖不满足、按正常裁剪未装 ${report.skippedRequires.length} 个（已按 --strict 升级为错误）：${report.skippedRequires.join(', ')}`
        : `依赖不满足、按正常裁剪未装 ${report.skippedRequires.length} 个（不算错误；加 --strict 可升级为错误）：${report.skippedRequires.join(', ')}`
    );
  }
  if (hints.length) for (const h of hints) console.log(`  · ${h}`);
  if (report.ok) {
    console.log(warnings.length ? `本机技能入口与仓库一致 ✅（有 ${warnings.length} 条警告，见下）` : '本机技能入口与仓库一致 ✅');
  } else {
    console.log('发现问题：');
  }
  for (const kind of PRINT_ORDER) {
    // 警告桶的名字必须在这里列全：漏一个就会「算了警告却永远不打印」，
    // 表现为 JSON 里有、人读输出里没有（scope 校验第一版就踩了这条）。
    const kindWarn = WARN_KINDS.has(kind);
    const items = kindWarn ? warnings.filter(w => w.kind === kind) : problems.filter(p => p.kind === kind);
    if (!items.length) continue;
    // 文案必须跟着实际退出码走：--warn-as-error 下写「不影响退出码」会把人引向完全错误的排查方向。
    const note = kindWarn ? (warnAsError ? '（警告，已按 --warn-as-error 升级为错误）' : '（警告，不影响退出码）') : '';
    console.log(`  【${KIND_LABEL[kind]}】${note}`);
    for (const p of items) console.log(`    - ${p.message}`);
  }
  if (!report.ok) {
    // 修复方向必须跟着布局走（M6）：真源布局的用户去跑 apply 只会得到一堆 conflict。
    if (report.layout === 'container') {
      console.log('修复：node scripts/bootstrap-skills.mjs apply 重建容器链接；容器里多余的实体副本请移走或改链');
    } else if (report.layout === 'source') {
      console.log('修复：真源布局下把技能放回 ~/.agents/skills、清掉 ~/.codex/skills 里的重复实体（容器布局的脚本在此不适用）');
    } else {
      console.log('修复：先选定布局（见上方【布局不符】的具体指引），再按该布局重建入口');
    }
  }
}
process.exitCode = report.ok ? 0 : 1;
