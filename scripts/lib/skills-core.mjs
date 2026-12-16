/**
 * skills-core.mjs —— 技能仓库「纯函数公共层」，由 scripts/link.mjs 与
 * scripts/bootstrap-skills.mjs 共用。
 *
 * 抽出来的原因：同一份「扫描 / 规划 / 守卫 / 执行」逻辑若各写一份，两个工具迟早
 * 口径漂移，而漂移的症状恰恰是最危险的那种 —— 一个说「全部就绪 ✅」，另一个说「有悬空」，
 * 或者更糟：一个用宽松的删除条件 prune 掉了另一个认为不该删的链接。
 *
 * 本模块的职责边界：
 *   - 纯计算：路径规范化、链接探测、requires 解析、容器/仓库一致性校验、扫描、规划。
 *   - 唯一允许写文件系统的是 executePlan / makeLink / ensureDir，且写之前逐条前置校验。
 *
 * 设计红线（与 link.mjs 头注释同一套，这里是执行层）：
 *   1. 绝不删实体：只 unlink「是链接 + 指向 <repo>/skills/ 下 + 目标已不存在」三重同时成立的条目。
 *   2. 绝不碰外部条目：externalSet 里的名字（内置 .system + 本机配置 paths.container-external）
 *      永不创建、覆盖、删除。外部清单不能内置具体技能名，否则仓库收录同名技能后永远建不了链。
 *   3. 空集（仓库没有技能）由调用方拦成 exit 2；本模块只提供 listRepoNames 供判定。
 *   4. 不判断内容：不扫关键词、不核对清单、不报告「排除了什么」。
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

export const WIN = process.platform === 'win32';
/** 建目录链接的类型：Windows 用 junction，其余用 dir 符号链接。 */
export const LINK_KIND = WIN ? 'junction' : 'dir';

/**
 * 容器里的外部管理条目默认清单（可被 paths.container-external 合并扩展）。
 *
 * 只放**工具内置语义**的条目（官方 `.system` 目录）。**具体技能名不要写进这里**：
 * 仓库一旦收录同名技能，这份清单会让它永远不建链——bootstrap 报「全部就绪」，
 * check-links 却报「未建链」，两边互相打脸（2026-11-30 实测：dreamina-canvas-cli 进仓库后
 * 名字仍在清单里，链接永远建不起来）。机器上真有手工安装的技能，写进本机配置
 * `paths.container-external`；仓库技能一旦收录，同名的本机外部条目应先清掉。
 */
export const DEFAULT_EXTERNAL = ['.system'];

/** 退出码口径：两个工具共用，避免下游脚本对不上。 */
export const EXIT = { ok: 0, error: 1, emptyRepo: 2, applyFailed: 3 };

// ================================================================ 路径与链接探测

/** 路径比较统一的规范化键：Windows 大小写不敏感，POSIX 无此问题。 */
export function pathKey(p) {
  return WIN ? path.resolve(p).toLowerCase() : path.resolve(p);
}

/** 真实路径：优先 native（Windows 8.3 短路径会被还原成长路径）。失败返回 null。 */
/** 旧名兼容：link.mjs 里历史调用的是 key()，语义与 pathKey 完全相同。 */
export const key = pathKey;

export function realOrNull(p) {
  try {
    return fs.realpathSync.native ? fs.realpathSync.native(p) : fs.realpathSync(p);
  } catch {
    return null;
  }
}

export function lstatOrNull(p) {
  try {
    return fs.lstatSync(p);
  } catch {
    return null;
  }
}

/** 读链接的原始文本（不解析、不跟随），失败返回 null。 */
export function readlinkOrNull(p) {
  try {
    return fs.readlinkSync(p);
  } catch {
    return null;
  }
}

/** Windows junction 的 readlink 会带 \\?\ 前缀；剥掉便于展示与比较。 */
export function stripWinLongPrefix(s) {
  if (WIN && typeof s === 'string' && s.startsWith('\\\\?\\')) return s.slice(4);
  return s;
}

/** 链接的绝对目标（按链接所在目录解析相对目标）。非链接返回 null。 */
export function linkTargetAbs(p) {
  const raw = readlinkOrNull(p);
  if (raw == null) return null;
  return path.resolve(path.dirname(p), stripWinLongPrefix(raw));
}

/**
 * 判断一个路径是否是「活链接」：lstat 是 symlink 且目标可达。
 * 非链接返回 null；悬空链接（目标不存在）返回 dangling=true。
 */
export function linkInfo(p) {
  const st = lstatOrNull(p);
  if (!st || !st.isSymbolicLink()) return null;
  const target = linkTargetAbs(p);
  const resolved = realOrNull(p);
  return { target, resolved, dangling: resolved == null };
}

/**
 * childKey 是否等于或位于 dirKey 之内（两个参数都必须是 pathKey() 的结果）。
 * 注意：不是「未规范化」的路径，调用方要先 key。
 */
export function isUnder(childKey, dirKey) {
  return childKey === dirKey || childKey.startsWith(dirKey + path.sep);
}

/**
 * 目标是否指向同一位置。macOS 上 /tmp 是 /private/tmp 的链接，realpath 会改前缀，
 * 所以两侧都取「字面 key」与「realpath key」再交叉比较，任一匹配即视为同一路径。
 */
export function samePath(a, b) {
  if (a == null || b == null) return false;
  const variants = p => [pathKey(p), pathKey(realOrNull(p) || p)];
  const av = variants(a);
  const bv = variants(b);
  return av.some(x => bv.includes(x));
}

export function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

/**
 * 枚举仓库技能：<repoSkills> 下含 SKILL.md 的实体目录（不跟随符号链接）。按名字排序。
 * 只读；目录不可读时返回 []（是否「空集」由调用方判定，本函数不抛错）。
 */
export function listRepoNames(repoSkills) {
  let entries;
  try {
    entries = fs.readdirSync(repoSkills, { withFileTypes: true });
  } catch {
    return [];
  }
  const names = [];
  for (const e of entries) {
    if (!e.isDirectory() || e.isSymbolicLink()) continue; // 不跟随链接，避免把外部目录当成技能
    const dir = path.join(repoSkills, e.name);
    if (fs.existsSync(path.join(dir, 'SKILL.md'))) names.push(e.name);
  }
  return names.sort();
}

/** 分隔符归一：readlink 在 Windows 上可能给反斜杠，统一成正斜杠再比。 */
function normSlashes(s) {
  return String(s).replace(/\\/g, '/');
}

/** 容器里该技能名对应的期望链接目标：容器名 → 仓库里的真实目录名。 */
export function expectedTarget(repoSkills, containerName, repoName) {
  return path.join(repoSkills, repoName || containerName);
}

// ================================================================ frontmatter / requires

/** 从 SKILL.md 内容里截出 frontmatter 文本（首个 --- 到下一个 ---），没有则返回 null。
 *  先剥 BOM 再切行：带 BOM 的文件若不剥，首行 trim 后是 "\uFEFF---"，requires 会被完全忽略。 */
export function frontmatterText(text) {
  const normalized = String(text).replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');
  if (lines[0].trim() !== '---') return null;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].trim() === '---') return lines.slice(1, i).join('\n');
  }
  return null; // 没有闭合 -> 视作没有 frontmatter
}

/** 去掉行尾注释（只在值不是引号包裹时简单处理）。 */
export function stripComment(s) {
  const idx = s.indexOf(' #');
  return (idx === -1 ? s : s.slice(0, idx)).trim();
}

export function splitFlowList(inner) {
  const out = [];
  let cur = '';
  let quote = null;
  for (const ch of inner) {
    if (quote) {
      if (ch === quote) quote = null;
      cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
    } else if (ch === ',') {
      out.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur.trim() !== '') out.push(cur);
  return out;
}

export function unquote(v) {
  const s = v.trim();
  if (s.length >= 2 && ((s[0] === '"' && s.at(-1) === '"') || (s[0] === "'" && s.at(-1) === "'"))) {
    const body = s.slice(1, -1);
    if (s[0] === '"') return body.replace(/\\"/g, '"').replace(/\\\\/g, '\\');
    return body.replace(/''/g, "'");
  }
  return s;
}

/** 解析一个 YAML 标量：引号字符串 / 方括号数组 / 普通字符串。 */
export function parseScalar(raw) {
  let s = raw.trim();
  if (!s) return '';
  if (s.startsWith('[')) {
    // 流式数组 ["a", 'b'] 或 [a, b]
    const inner = s.replace(/^\[/, '').replace(/\]$/, '');
    return splitFlowList(inner).map(unquote).filter(v => v !== '');
  }
  s = unquote(s);
  return s;
}

/**
 * 极简 YAML 子集解析：只还原「缩进 + 键 + 标量/数组」的嵌套结构。
 * 支持 metadata:\n  requires:\n    bins: ["lark-cli"]  与  - item 列表两种写法。
 * 需求是取出 metadata.requires 的 bins/skills/siblings，不追求通用 YAML。
 */
export function parseYamlSubset(text) {
  const root = {};
  // 每层栈帧记录：缩进、节点、以及「该缩进下最后一个键」——后者决定后续 `- ` 是列表还是新 map。
  // 必须记 key 而不是只记节点：`bins:` 下面既可能跟 `- a`（列表）也可能跟 `x: 1`（嵌套 map）。
  const stack = [{ indent: -1, node: root, lastKey: null }];
  let pendingListKey = null; // { parent, key } 等待 `- item` 填充的列表

  for (const rawLine of text.split('\n')) {
    if (!rawLine.trim() || rawLine.trim().startsWith('#')) continue;
    const indent = rawLine.length - rawLine.trimStart().length;
    const line = rawLine.trim();

    // 列表项
    if (line === '-' || line.startsWith('- ')) {
      while (stack.length > 1 && stack.at(-1).indent >= indent) stack.pop();
      const frame = stack.at(-1);
      // 列表项属于「上一个 key」。两种 YAML 写法都要认：
      //   std：`bins:\n    - a`（列表与键同缩进）—— pop 掉了 bins 帧，父帧 lastKey 就是 bins；
      //   deep：`bins:\n      - a`（列表比键更深）—— bins 帧留在栈上，帧自己 lastKey 为空，
      //         祖先帧的 lastKey 才是 bins。所以沿栈向上找第一个 lastKey 非空且值仍是空占位符的帧。
      let ownerFrame = null;
      let key = null;
      for (let i = stack.length - 1; i >= 0; i--) {
        const f = stack[i];
        if (f.lastKey == null) continue;
        const v = f.node[f.lastKey];
        // 已经是数组：后续项继续追加（多行列表的第二项起走这里）。
        if (Array.isArray(v)) {
          ownerFrame = f;
          key = f.lastKey;
          break;
        }
        const emptyMap = v && typeof v === 'object' && Object.keys(v).length === 0;
        if (v !== undefined && !emptyMap) continue; // 已经是标量或非空 map：不是列表
        ownerFrame = f;
        key = f.lastKey;
        break;
      }
      if (ownerFrame == null) continue;
      // 占位符是 {} 时要回溯改写成数组，否则 asStringList 会得到 "[object Object]"。
      if (!Array.isArray(ownerFrame.node[key])) ownerFrame.node[key] = [];
      flattenInto(ownerFrame.node[key], parseScalar(line.slice(1)));
      continue;
    }

    const m = /^([^:#]+?)\s*:(?:\s+(.*))?$/.exec(line);
    if (!m) continue;
    const k = unquote(m[1]);
    const rawVal = m[2] == null ? '' : m[2].trim();

    while (stack.length > 1 && stack.at(-1).indent >= indent) stack.pop();
    const frame = stack.at(-1);
    const parent = frame.node;

    if (rawVal === '') {
      // 可能是嵌套 map，也可能是块列表（随后以 `- ` 给出）
      const child = {};
      parent[k] = child;
      frame.lastKey = k;
      stack.push({ indent, node: child, lastKey: null });
      pendingListKey = { parent, key: k };
      continue;
    }
    // 块标量（| 或 >）：内容是后续缩进行的文本。读不到就当「无值」，
    // 绝不能当「无要求」——保守策略见 readRequires 的 unresolved 分支。
    if (rawVal === '|' || rawVal === '>' || rawVal.startsWith('|') || rawVal.startsWith('>')) {
      parent[k] = { __blockScalar: rawVal[0] };
      frame.lastKey = k;
      pendingListKey = null;
      continue;
    }
    parent[k] = parseScalar(stripComment(rawVal));
    frame.lastKey = k;
    pendingListKey = null;
  }
  return root;
}

export function flattenInto(arr, val) {
  if (Array.isArray(val)) arr.push(...val);
  else if (val !== '' && val != null) arr.push(val);
}

/** 块标量未被求值时的哨兵：readRequires 见到它就把整条 requires 视为「不可判定」。 */
export const BLOCK_SCALAR_MARK = '\u0000block-scalar-unevaluated\u0000';

/** 平台名归一：win32/windows/win → windows，osx/mac/macos → darwin，其余原样小写。 */
export function normalizePlatformName(name) {
  const s = String(name == null ? '' : name).trim().toLowerCase();
  if (!s) return '';
  if (['win32', 'windows', 'win', 'winserver'].includes(s)) return 'windows';
  if (['darwin', 'macos', 'mac', 'osx'].includes(s)) return 'darwin';
  if (['linux', 'unix'].includes(s)) return 'linux';
  return s;
}

/** 把任意值规整成字符串数组。 */
export function asStringList(v) {
  if (v == null || v === '') return [];
  if (Array.isArray(v)) return v.flatMap(x => asStringList(x));
  if (typeof v === 'object') {
    // 块标量（`bins: >` / `bins: |`）只进了占位符、没拿到内容：
    // 必须当「有要求但读不出来」处理，由调用方按保守策略跳过，
    // 绝不能当成空数组——那会把缺依赖的技能静默链接进容器。
    if (v.__blockScalar) return [BLOCK_SCALAR_MARK];
    return [];
  }
  return [String(v).trim()].filter(Boolean);
}

/**
 * 读取一个技能声明的 requires。返回 { bins, skills, siblings, files, platforms, unresolved }
 * （前四者均为字符串数组，platforms 为空表示不限平台）。
 * 解析不到或没有 SKILL.md 都视为「无要求」，绝不因此报错——不判断内容。
 */
export function readRequires(skillDir) {
  const EMPTY = () => ({ bins: [], skills: [], siblings: [], files: [], platforms: [], unresolved: false });
  const p = path.join(skillDir, 'SKILL.md');
  let text;
  try {
    text = fs.readFileSync(p, 'utf-8');
  } catch {
    return EMPTY();
  }
  const fm = frontmatterText(text);
  if (fm == null) return EMPTY();
  let doc;
  try {
    doc = parseYamlSubset(fm);
  } catch {
    return EMPTY();
  }
  // 兼容 metadata.requires 与顶层 requires 两种写法。
  const meta = (doc && typeof doc.metadata === 'object' && doc.metadata) || {};
  const req = (meta && typeof meta.requires === 'object' && meta.requires) || doc.requires || {};
  if (typeof req !== 'object' || Array.isArray(req)) return EMPTY();
  const bins = asStringList(req.bins);
  const skills = asStringList(req.skills);
  const siblings = asStringList(req.siblings);
  // files：相对**技能目录**的必需文件（如 tools/x.exe）。
  // 用来声明「技能只在带某个产物的机器上可用」，让缺产物的机器正常裁剪而不是报错。
  const files = asStringList(req.files);
  // platforms：只在这些平台可用（"windows" / "darwin" / "linux"；"win32" 也认）。
  // 单值字符串或数组都接受，调用方按 process.platform 归一后比较。
  const platforms = asStringList(req.when_platform != null ? req.when_platform : req.platforms)
    .map(normalizePlatformName);
  // 任一项解析到块标量哨兵 = 声明了要求但读不出具体内容 → 交给调用方保守跳过，
  // 不许当成「无要求」放行（否则依赖缺失的技能会被静默链接，正是本工具要防的）。
  const unresolved = [bins, skills, siblings, files].some(list => list.includes(BLOCK_SCALAR_MARK));
  return {
    bins: bins.filter(x => x !== BLOCK_SCALAR_MARK),
    skills: skills.filter(x => x !== BLOCK_SCALAR_MARK),
    siblings: siblings.filter(x => x !== BLOCK_SCALAR_MARK),
    files: files.filter(x => x !== BLOCK_SCALAR_MARK),
    platforms: platforms.filter(Boolean),
    unresolved
  };
}

// ================================================================ 作用域（scope）

/**
 * 技能的 `scope` 声明：这份技能该出现在哪类机器上。
 *   work      公司工作相关，工作机与个人机都需要
 *   universal 通用方法论，谁都用得上
 *   personal  内容制作与个人 IP，只在作者自己的机器上
 * 判据是**用途**不是能力：机器跑得动不等于该装（keyshot-pipeline 有 Blender 也不该进公司工作机）。
 */
export const SCOPES = ['work', 'universal', 'personal'];

/**
 * 机器角色的允许集合。判据来自上面的用途定义，不是「反过来」：
 *   personal 私人机：三样全装——`work` 的定义就是「工作机与个人机都需要」。
 *   work     工作机：只装 work 与 universal，不收私人项目的内容。
 *
 * **缺省是 work**：工作电脑是普遍情况，私人机是例外。所以没写角色时代码按工作机裁剪，
 * 不会把私人内容装到共享经验仓中的其他设备上；私人机必须显式写 host.role: personal。
 * 反过来（缺省装全部）的风险更大：装错方向会把私人技能放到工作电脑上。
 */
export const SCOPE_PROFILES = {
  personal: ['personal', 'work', 'universal'],
  work: ['work', 'universal']
};

export function normalizeProfileName(name) {
  const s = String(name == null ? '' : name).trim().toLowerCase();
  if (!s) return '';
  if (['personal', 'individual', 'author', 'mine'].includes(s)) return 'personal';
  if (['work', 'company', 'devhost', 'shared'].includes(s)) return 'work';
  return s;
}

/**
 * 读技能的 scope。返回**原样**字符串（未声明返回 ''）——是否合法由校验工具判，
 * 不在这里替谁决定「没标算不算错」——那是校验工具的事，核心层只管读。
 */
export function readScope(skillDir) {
  const raw = readFrontmatterValue(skillDir, 'scope');
  return String(raw == null ? '' : raw).trim().replace(/^["']|["']$/g, '');
}

/** 读 SKILL.md frontmatter 顶层某个标量字段（读不到返回 null）。 */
export function readFrontmatterValue(skillDir, key) {
  const p = path.join(skillDir, 'SKILL.md');
  let text;
  try {
    text = fs.readFileSync(p, 'utf-8');
  } catch {
    return null;
  }
  const fm = frontmatterText(text);
  if (fm == null) return null;
  // 只认顶层键：行首无缩进的 `key: value`。块标量（>/|）这里不展开——
  // scope 是短标量，出现块标量说明写错了，当作读不出交给校验工具报。
  const m = new RegExp(`^${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*:\\s*(.+)$`, 'm').exec(fm);
  if (!m) return null;
  const v = m[1].trim();
  if (v === '>' || v === '|') return null;
  return v.replace(/\s+#.*$/, '').trim();
}

// ================================================================ 命令探测

/** 带平台可执行位判断的 stat（Windows 只看是不是普通文件）。 */
export function isExecutableFile(p) {
  try {
    const st = fs.statSync(p);
    if (!st.isFile()) return false;
    if (WIN) return true;
    fs.accessSync(p, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** 解析 PATH 里的可执行文件（不真的执行外部命令，避免注入与跨平台差异）。 */
export function which(cmd) {
  const raw = String(cmd == null ? '' : cmd).trim();
  if (!raw) return null;
  // 带路径分隔符的命令当路径处理
  if (raw.includes('/') || (WIN && raw.includes('\\'))) {
    return isExecutableFile(path.resolve(raw));
  }
  const exts = WIN ? (process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD;.PS1').split(';').filter(Boolean) : [''];
  const dirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, raw + (WIN && !raw.toLowerCase().endsWith(ext.toLowerCase()) ? ext : ''));
      const found = isExecutableFile(candidate);
      if (found) return found;
    }
  }
  // 兜底：Windows 上还是问一下 where（PATH 由环境决定，可能含 shell 层解析）
  if (WIN) {
    try {
      const r = spawnSync('where', [raw], { encoding: 'utf-8', windowsHide: true });
      if (r.status === 0 && r.stdout) {
        const first = r.stdout.split(/\r?\n/).map(s => s.trim()).find(Boolean);
        if (first) return first;
      }
    } catch {
      /* ignore */
    }
  }
  return null;
}

/** 「某技能声明需要的 things 是否在本机可用」的薄封装，便于两个工具同口径。 */
export function missingBins(bins) {
  return (bins || []).filter(b => !which(b));
}

// ================================================================ 容器 / 仓库守卫

/**
 * 容器路径自身是否可用（不依赖仓库，只读）。返回错误文案或 null。
 *   - 不能是家目录（会把家目录暴露成技能目录）
 *   - 不能是文件系统根
 *   - 叶子名须只含常见字符
 *   - 叶子名须以 skills 结尾（这是唯一能写链接的位置，名字错了等于写错地方）
 */
export function checkContainerBasics(container, home) {
  const ck = pathKey(container);
  if (ck === pathKey(home)) return `容器不能等于家目录（${home}）`;
  if (path.dirname(ck) === ck) return `容器不能是文件系统根（${container}）`;
  const leaf = path.basename(ck);
  if (!/^[A-Za-z0-9._-]+$/.test(leaf)) return `容器目录名不像技能容器：${leaf}`;
  if (!/skills$/i.test(leaf)) return `容器目录名应以 skills 结尾（实际：${leaf}）`;
  return null;
}

/**
 * 容器与仓库是否重叠（双向包含 + 同一路径，按字面与 realpath 两种口径都判）。
 * 重叠时 apply 可能把仓库内的条目当容器条目扫描，甚至 prune 掉仓库里的链接，
 * 破坏「仓库目录零写入」的假设。返回错误文案或 null。
 */
export function checkRepoContainerOverlap({ repo, repoSkills, container }) {
  const variants = p => [pathKey(p), pathKey(realOrNull(p) || p)];
  const containerKeys = new Set(variants(container));
  for (const other of [repo, repoSkills]) {
    for (const ok of variants(other)) {
      for (const ck of containerKeys) {
        if (ck === ok || isUnder(ck, ok) || isUnder(ok, ck)) {
          return `容器 ${container} 与仓库 ${other} 所在目录重叠；容器必须独立于仓库之外（通常为 <home>/.codex/skills）`;
        }
      }
    }
  }
  return null;
}

/**
 * 条目的父目录必须是容器 → 返回错误文案或 null。
 * 每次写容器前都要过这一关：容器是唯一允许写的地方，写之前先证明「确实在写容器」。
 */
export function guardInContainer(p, container) {
  if (pathKey(path.dirname(p)) !== pathKey(container)) {
    return `父目录不是容器目录：${path.dirname(p)}`;
  }
  const base = path.basename(p);
  if (base === '' || base === '.' || base === '..') return `非法条目名：${p}`;
  return null;
}

/**
 * 三重校验后才允许 unlink 的「可安全清理的悬空链接」判定：
 *   1) 条目是符号链接 / Windows junction（lstat 能确认，绝不是实体）
 *   2) 链接目标位于 <repo>/skills/ 之下
 *   3) 链接目标已不存在（悬空）
 * 另外：名字在 externalSet 里的一律不许删。返回问题原因或 null（null = 可以删）。
 */
export function denyReasonForUnlink(p, { container, repoSkillsKey, externalSet }) {
  if (externalSet && externalSet.has(path.basename(p))) return '外部管理条目，永不删除';
  if (container) {
    const inContainer = guardInContainer(p, container);
    if (inContainer) return inContainer;
  }
  const st = lstatOrNull(p);
  if (!st) return '已不存在';
  if (!st.isSymbolicLink()) return '不是链接（是实体），拒绝删除';
  const target = linkTargetAbs(p);
  if (!target) return '读不到链接目标';
  if (!isUnder(pathKey(target), repoSkillsKey)) {
    return `目标不在仓库 skills/ 下（${target}），拒绝删除`;
  }
  if (fs.existsSync(target)) return `目标已重新出现（${target}）`;
  return null;
}

/**
 * 创建一个目录链接（macOS/Linux symlink；Windows junction），并当场核验。
 * 返回错误字符串或 null。
 */
export function makeLink(linkPath, target) {
  try {
    fs.symlinkSync(target, linkPath, LINK_KIND);
  } catch (e) {
    if (e.code === 'EPERM' && WIN) {
      // Windows 无权限建 symlink 时退回 junction（仅目录）
      try {
        fs.symlinkSync(target, linkPath, 'junction');
      } catch (e2) {
        return `创建链接失败：${e2.message}`;
      }
    } else if (e.code === 'EEXIST') {
      return '目标位置已被占用（可能并发创建），跳过';
    } else {
      return `创建链接失败：${e.message}`;
    }
  }
  // 建完立即核验：必须能解析、且解析结果就是目标
  const info = linkInfo(linkPath);
  if (!info || info.dangling) return '链接建好后无法解析，请检查目标是否存在';
  if (!samePath(info.resolved, target)) return `链接校验失败：解析到 ${info.resolved}，应为 ${target}`;
  return null;
}

// ================================================================ 扫描（只读）

/**
 * 安全地读容器目录列表。区分「不存在」与「不可读」：
 * 权限不足被吞成 [] 会把「读不了」冒充成「空容器」，进而把一切都当 missing 重建。
 */
export function safeReaddir(dir) {
  try {
    return { entries: fs.readdirSync(dir, { withFileTypes: true }), missing: false, error: null };
  } catch (e) {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return { entries: [], missing: true, error: null };
    return { entries: [], missing: false, error: e.message };
  }
}

/**
 * requires 评估：算出某技能在本机缺什么。不满足是正常状态，不是错误。
 * ctx: { repoSkills, repoSkillsKey, container, home, skillsByName }
 */
export function evaluateRequires(requires, ctx) {
  const { repoSkills, repoSkillsKey, container, home, skillsByName } = ctx;
  const missBins = missingBins(requires.bins);
  const missSkills = (requires.skills || []).filter(
    n => !skillsByName.has(n) || !fs.existsSync(path.join(repoSkills, n))
  );
  // files：相对技能目录的必需产物。技能目录按技能名从仓库 skills/ 定位。
  const missFiles = [];
  for (const name of ctx.skillName ? [ctx.skillName] : []) {
    const base = path.join(repoSkills, name);
    for (const rel of requires.files || []) {
      if (!fs.existsSync(path.join(base, rel))) missFiles.push(rel);
    }
  }
  // platforms：当前平台不在声明范围内 → 按「本机不适用」裁剪，不进冲突。
  const cur = normalizePlatformName(process.platform);
  const badPlatform = (requires.platforms || []).length && !requires.platforms.includes(cur)
    ? (requires.platforms.join('/'))
    : null;
  const missSiblings = [];
  for (const sib of requires.siblings || []) {
    // siblings：同机其他技能仓库。只认「独立于本仓库」的位置——
    // path.dirname(repo)/sib 会把仓库自己算成同级（siblings: [skills] 恒满足），必须排除。
    const candidates = [path.join(container, sib), path.join(home, '.codex', 'skills', sib)];
    const ok = candidates.some(c => {
      const k = pathKey(c);
      if (k === repoSkillsKey || isUnder(k, repoSkillsKey) || isUnder(repoSkillsKey, k)) return false;
      return fs.existsSync(c);
    });
    if (!ok) missSiblings.push(sib);
  }
  const unmet = [
    ...missBins.map(b => ({ kind: 'bin', name: b })),
    ...missSkills.map(n => ({ kind: 'skill', name: n })),
    ...missSiblings.map(n => ({ kind: 'sibling', name: n })),
    ...missFiles.map(n => ({ kind: 'file', name: n })),
    ...(badPlatform ? [{ kind: 'platform', name: `仅限 ${badPlatform}（当前 ${cur}）` }] : [])
  ];
  // 块标量读不出内容（声明了 requires 但解析不了）：按「不可判定」保守跳过，
  // 不许当成无要求放行。给 --force 留口子，但报告必须写明原因。
  if (requires.unresolved) {
    unmet.push({ kind: 'unresolved', name: 'requires 用了块标量（>/|），内容未求值' });
  }
  return unmet;
}

/** 把 unmet 列表翻成人话（两个工具共用同一措辞，报告才不会自相矛盾）。 */
export function unmetReasons(unmet) {
  return (unmet || []).map(u =>
    u.kind === 'bin'
      ? `缺 ${u.name}`
      : u.kind === 'skill'
        ? `缺技能 ${u.name}`
        : u.kind === 'sibling'
          ? `缺同级目录 ${u.name}`
          : u.name
  );
}

/**
 * 扫描并分类容器内所有条目。绝不对容器做任何写操作。
 * 分类：
 *   linked    -> 已是正确链接（指向 <repo>/skills/<name> 且可达）
 *   missing   -> 仓库有，容器里没有（或容器里是本仓库的悬空链接，apply 会重建）
 *   wrongLink -> 容器里是链接但指向别处（不删！只报，需人工判断）
 *   conflict  -> 容器里是实体目录/文件，且仓库有同名（不覆盖，不删除）
 *   dangling  -> 链接指向 <repo>/skills/ 下但目标已不存在（可 prune）
 *   external  -> 外部管理条目（nonManaged），永不触碰
 *
 * options:
 *   { home, repo, repoSkills, container, externalSet, force,
 *     containerNameFor?: name => 容器里的条目名（默认同名，bootstrap 用于自定义容器布局） }
 */
export function scan({ home, repo, repoSkills, container, externalSet, force, containerNameFor, profile }) {
  const names = listRepoNames(repoSkills);
  const repoKey = pathKey(repo);
  const repoSkillsKey = pathKey(repoSkills);
  const nameOf = typeof containerNameFor === 'function' ? containerNameFor : n => n;

  const skills = new Map(); // name -> { name, state, requires, unmet, target, detail }
  const dangling = []; // { name, path, target }
  const conflicts = []; // { name, path, kind }
  const wrongLinks = []; // { name, path, target }
  const external = []; // { name, path, kind }

  // 容器内已有的条目（先收集名字全集）
  const listed = safeReaddir(container);
  const containerEntries = new Map(); // name -> Dirent
  for (const e of listed.entries) containerEntries.set(e.name, e);

  // 1) 仓库每个技能的期望状态
  for (const name of names) {
    const target = expectedTarget(repoSkills, nameOf(name), name);
    const requires = readRequires(target);
    const cPath = path.join(container, nameOf(name));
    const st = lstatOrNull(cPath);

    let state = 'missing';
    let detail = '';
    let existingTarget = null;

    if (!st) {
      state = 'missing';
    } else if (st.isSymbolicLink()) {
      const info = linkInfo(cPath);
      existingTarget = info.target;
      if (info.resolved && samePath(info.resolved, target)) {
        state = 'linked';
      } else if (!info.resolved) {
        // 悬空：指向 <repo>/skills/ 下才算「我们的」悬空，可 prune 后重建；指向别处只报。
        if (isUnder(pathKey(info.target), repoSkillsKey)) {
          state = 'missing';
          detail = '悬空链接（目标已不存在），apply 会重建';
        } else {
          state = 'wrongLink';
          detail = `悬空链接且指向本仓库之外的路径：${info.target}`;
        }
      } else if (samePath(info.resolved, target)) {
        state = 'linked';
      } else {
        state = 'wrongLink';
        detail = `指向 ${info.resolved}，应为 ${target}`;
      }
    } else if (st.isDirectory() || st.isFile()) {
      state = 'conflict';
      detail = st.isDirectory() ? '容器里是实体目录' : '容器里是实体文件';
    } else {
      state = 'conflict';
      detail = '容器里是特殊文件';
    }

    skills.set(name, {
      name,
      containerName: nameOf(name),
      target,
      state,
      detail,
      existingTarget,
      requires,
      skippedByRequires: false,
      skippedReason: null
    });
  }

  // 2) scope 评估（不属于本机角色 = 正常裁剪，与 requires 不满足同等对待）
  //    判据来自技能自己声明的 scope；未声明的不裁剪（旧技能还没标，不能默认拒装）。
  const profileName = normalizeProfileName(profile);
  const allowedScopes = profileName ? SCOPE_PROFILES[profileName] || null : null;
  for (const s of skills.values()) {
    // 按技能名定位仓库目录：部分调用方（bootstrap 的容器映射）里 target 只到容器层，
    // 拿 dirname(target) 会退化成整条路径的父目录，scope 永远读成空。
    s.scope = readScope(path.join(repoSkills, s.name));
    s.skippedByScope = false;
    s.scopeReason = null;
    s.outOfScopeLinked = false;
    s.outOfScopeReason = null;
    if (allowedScopes && s.scope && !allowedScopes.includes(s.scope)) {
      // 已链接的不回头改（同 requires 的口径）：裁剪只决定「要不要新建」，
      // 不替人拆掉已经装好的东西——那属于机器角色变了，应显式处理。
      if (s.state === 'missing' && !force) {
        s.skippedByScope = true;
        s.scopeReason = `scope=${s.scope}，当前机器角色 ${profileName} 只装 ${allowedScopes.join('/')}`;
      } else if (s.state === 'linked') {
        // 已装但已越界：绝不静默——机器角色变了必须看得见，显式清理走
        // bootstrap apply --prune-out-of-scope（只摘链接，删不动仓库内容）。
        s.outOfScopeLinked = true;
        s.outOfScopeReason = `scope=${s.scope}，当前机器角色 ${profileName} 只装 ${allowedScopes.join('/')}`;
      }
    }
  }

  // 3) requires 评估（不满足是正常状态）
  // 先摘掉「名字在 externalSet 里」的仓库技能：外部管理条目永不接管、永不建链、永不删，
  // 也不该算进冲突/未就绪——否则 apply 会永远 ok:false（外部条目与仓库同名是合法形态：
  // 比如某台机器装了手工版、仓库里有同名条目但未在该机器启用）。
  const externalNames = new Set();
  for (const [name, s] of [...skills]) {
    const cName = s.containerName;
    if (externalSet && externalSet.has(cName)) {
      externalNames.add(name);
      skills.delete(name);
    }
  }
  // names 与 skills 必须同步：下游大量 `st.names.map(n => st.skills.get(n).x)` 会崩在
  // 「仓库有同名技能但它在 externalSet 里」的机器上（实测 link.mjs status 直接 TypeError）。
  const namesManaged = names.filter(n => skills.has(n));
  for (const s of skills.values()) {
    if (s.state !== 'missing') continue; // 已链接的不回头改
    if (s.skippedByScope) continue; // scope 已裁掉，不必再算 requires（报告里只出现一次原因）
    s.unmet = evaluateRequires(s.requires, { repoSkills, repoSkillsKey, container, home, skillsByName: skills, skillName: s.name || s.containerName });
    if (s.unmet.length && !force) {
      s.skippedByRequires = true;
      s.skippedReason = unmetReasons(s.unmet);
    }
  }

  // 3) 容器内其余条目：悬空 / 冲突 / 外部管理 / 其他
  for (const [name, dirent] of containerEntries) {
    const cPath = path.join(container, name);
    const st = lstatOrNull(cPath);
    if (!st) continue;
    const isLink = st.isSymbolicLink();
    const info = isLink ? linkInfo(cPath) : null;

    // 本仓库管得到的技能（容器里使用了同名条目）已在上面处理，这里只看剩余条目
    const inRepo = [...skills.values()].some(s => s.containerName === name);

    if (st.isSymbolicLink()) {
      if (info.dangling) {
        const underRepoSkills = isUnder(pathKey(info.target), repoSkillsKey);
        if (underRepoSkills && !inRepo) {
          dangling.push({ name, path: cPath, target: info.target });
        } else if (!underRepoSkills) {
          // 指向仓库外且悬空：不归我们管，报为非管理（原样保留）
          external.push({ name, path: cPath, kind: 'dangling-link-outside-repo' });
        } else if (underRepoSkills && inRepo) {
          // 已在上面的 missing 分支里标记为「重建」，不算悬空待删
        }
        continue;
      }
      if (externalSet.has(name)) {
        external.push({ name, path: cPath, kind: 'link' });
        continue;
      }
      if (inRepo) continue; // 已在上面分类
      // 指向仓库外的有效链接：不归我们管，保留
      external.push({ name, path: cPath, kind: 'link-outside-repo' });
      continue;
    }

    // 实体条目
    if (externalSet.has(name)) {
      external.push({ name, path: cPath, kind: st.isDirectory() ? 'dir' : 'file' });
      continue;
    }
    if (inRepo) {
      // 冲突统一在下面「技能状态汇总」里收集一次，这里只跳过，避免重复计数
      continue;
    }
    // 容器里的实体条目、但仓库没有同名：外部管理（举例：手工装进来的技能）
    external.push({ name, path: cPath, kind: st.isDirectory() ? 'dir' : 'file' });
  }

  for (const s of skills.values()) {
    if (s.state === 'conflict') {
      const cPath = path.join(container, s.containerName);
      const cs = lstatOrNull(cPath);
      conflicts.push({ name: s.name, path: cPath, kind: cs && cs.isDirectory() ? 'dir' : 'file' });
    }
    if (s.state === 'wrongLink') {
      wrongLinks.push({ name: s.name, path: path.join(container, s.containerName), target: s.existingTarget });
    }
  }

  return {
    names: namesManaged,
    namesAll: names,
    externalNames,
    skills,
    dangling,
    conflicts,
    wrongLinks,
    external,
    agentEntries: [],
    repoKey,
    repoSkillsKey,
    containerNames: new Set([...skills.values()].map(s => s.containerName)),
    unreadable: listed.error ? { path: container, error: listed.error } : null
  };
}

// ================================================================ 规划 / 执行

/** 按原因分组 requires 跳过明细（报告用）。 */
export function unmetGroups(state) {
  const groups = new Map();
  for (const s of state.skills.values()) {
    if (!s.skippedByRequires) continue;
    for (const u of s.unmet || []) {
      const label =
        u.kind === 'bin' ? `缺 ${u.name}` : u.kind === 'skill' ? `缺技能 ${u.name}` : `缺同级 ${u.name}`;
      if (!groups.has(label)) groups.set(label, { label, kind: u.kind, name: u.name, skills: [] });
      groups.get(label).skills.push(s.name);
    }
  }
  return [...groups.values()].sort((a, b) => b.skills.length - a.skills.length || (a.label < b.label ? -1 : 1));
}

/** 按 scope 分组跳过明细（报告用）。 */
export function scopeGroups(state) {
  const groups = new Map();
  for (const s of state.skills.values()) {
    if (!s.skippedByScope) continue;
    if (!groups.has(s.scope)) groups.set(s.scope, { scope: s.scope, skills: [] });
    groups.get(s.scope).skills.push(s.name);
  }
  return [...groups.values()].sort((a, b) => b.skills.length - a.skills.length);
}

/**
 * 按 scope 分组「已装但已越界」明细（报告用）。
 * 机器角色改了之后，此前装上的技能会留在原地；它们既不进 create 也不进 skip，
 * 不报出来就等于设了 profile 也看不出任何变化（等于静默）。
 */
export function outOfScopeGroups(state) {
  const groups = new Map();
  for (const s of state.skills.values()) {
    if (!s.outOfScopeLinked) continue;
    if (!groups.has(s.scope)) groups.set(s.scope, { scope: s.scope, skills: [] });
    groups.get(s.scope).skills.push(s.name);
  }
  return [...groups.values()].sort((a, b) => b.skills.length - a.skills.length);
}

/**
 * 由扫描结果生成计划（纯计算，不碰文件系统）。
 *   create   -> 新建链接
 *   recreate -> 容器里是本仓库的同名悬空链接，需先 unlink 再建
 *   prune    -> 指向仓库但目标已删的悬空链接（只 unlink）
 *   skipped  -> requires 不满足
 * 冲突与指向别处的链接一律不处理，只随 conflicts 一起报出。
 */
export function buildPlan({ scan: st, container, force, adoptMislinked = false, pruneOutOfScope = false }) {
  const create = []; // { name, path, target }
  const recreate = []; // 容器里是同名悬空链接，需先 unlink 再建
  const relinkWrong = []; // 显式开关 --adopt-mislinked 时才填：指向别处的链接改回本仓库
  const prune = []; // { name, path, target }
  const pruneOutOfScopeList = []; // 显式开关 --prune-out-of-scope 时才填：摘掉越界链接
  const skipped = []; // { name, reasons }
  const conflicts = st.conflicts.map(x => ({ ...x }));

  for (const s of st.skills.values()) {
    // 越界的已装技能：默认只报不动（属于机器角色变了，不替人做决定）；
    // --prune-out-of-scope 时才进计划——只摘链接，仓库内容与实体目录都不碰。
    if (s.outOfScopeLinked) {
      if (pruneOutOfScope) {
        pruneOutOfScopeList.push({
          name: s.name,
          path: path.join(container, s.containerName),
          target: s.target,
          scope: s.scope,
          reason: s.outOfScopeReason
        });
      }
      continue;
    }
    if (s.state === 'linked') continue;
    if (s.state === 'conflict') continue; // 不覆盖
    if (s.state === 'wrongLink') {
      // 默认只报不动。加 --adopt-mislinked 时，把「指向本仓库之外、目标存在」的链接改回本仓库：
      // 这类链接此前**没有任何工具能修**（不进 create 也不进 recreate），check-links 却让人跑
      // apply——跑完 exit 0 而条目原封不动，属于给了错误解法（第三轮 S4）。
      // 条件严格：必须是 symlink、目标不在本仓库 skills/ 下、仓库确有同名技能。
      if (adoptMislinked) {
        const cPath = path.join(container, s.containerName);
        const existing = lstatOrNull(cPath);
        const info = existing && existing.isSymbolicLink() ? linkInfo(cPath) : null;
        const underRepo = info && !info.dangling && isUnder(pathKey(info.target), st.repoSkillsKey);
        if (info && !underRepo) {
          relinkWrong.push({ name: s.name, path: cPath, target: s.target, from: info.target });
        }
      }
      continue; // 不擅自改
    }
    if (s.state === 'missing') {
      const cPath = path.join(container, s.containerName);
      const existing = lstatOrNull(cPath);
      const isDanglingMine =
        existing &&
        existing.isSymbolicLink() &&
        (() => {
          const info = linkInfo(cPath);
          return info.dangling && isUnder(pathKey(info.target), st.repoSkillsKey);
        })();
      if (s.skippedByScope) {
        skipped.push({ name: s.name, reasons: [s.scopeReason], unmet: [], scope: s.scope });
        continue;
      }
      if (s.skippedByRequires) {
        skipped.push({ name: s.name, reasons: s.skippedReason, unmet: s.unmet });
        continue;
      }
      if (isDanglingMine) recreate.push({ name: s.name, path: cPath, target: s.target });
      else create.push({ name: s.name, path: cPath, target: s.target });
    }
  }

  for (const d of st.dangling) prune.push({ ...d });

  // wrongLinks 必须回传：只报不动的条目如果不进计划，调用方既数不出来也说不出口，
  // 表现为「跑完 apply 一排 0 + 一句预期内」，用户以为已经修好（第三轮 S3）。
  const adopted = new Set(relinkWrong.map(x => x.name));
  return {
    create,
    recreate,
    relinkWrong,
    prune,
    pruneOutOfScope: pruneOutOfScopeList,
    skipped,
    conflicts,
    wrongLinks: st.wrongLinks.filter(x => !adopted.has(x.name))
  };
}

/**
 * 执行计划。每条动作前置校验，任何一条的路径不符合预期就跳过并记 error，绝不盲目执行。
 * 唯一的删除动作是 prune：只 unlink 链接本身，绝不递归删除、绝不碰实体。
 * 返回 { actions, errors, count }。
 */
export function executePlan(plan, { container, repoSkillsKey, externalSet, dryRun }) {
  const actions = [];
  const errors = [];
  const guard = p => guardInContainer(p, container);

  if (dryRun) {
    for (const x of plan.recreate) actions.push({ action: 'prune+link', name: x.name, path: x.path, target: x.target, planned: true });
    for (const x of plan.create) actions.push({ action: 'link', name: x.name, path: x.path, target: x.target, planned: true });
    for (const x of plan.relinkWrong || []) actions.push({ action: 'adopt', name: x.name, path: x.path, target: x.target, from: x.from, planned: true });
    for (const x of plan.prune) actions.push({ action: 'prune', name: x.name, path: x.path, target: x.target, planned: true });
    for (const x of plan.pruneOutOfScope || []) actions.push({ action: 'unlink-scope', name: x.name, path: x.path, target: x.target, scope: x.scope, planned: true });
    for (const x of plan.skipped) actions.push({ action: 'skip', name: x.name, reasons: x.reasons, planned: true });
    for (const x of plan.conflicts) actions.push({ action: 'conflict', name: x.name, path: x.path, planned: true });
    return {
      actions,
      errors,
      count: {
        created: plan.create.length + plan.recreate.length + (plan.relinkWrong || []).length,
        pruned: plan.prune.length + (plan.pruneOutOfScope || []).length,
        prunedScope: (plan.pruneOutOfScope || []).length,
        skipped: plan.skipped.length,
        conflicts: plan.conflicts.length
      }
    };
  }

  ensureDir(container);

  // 1) 悬空链接：逐个 unlink（只删链接本身，绝不递归删除）
  for (const x of plan.prune) {
    const g = guard(x.path);
    if (g) {
      errors.push(`${x.path}: ${g}`);
      continue;
    }
    const deny = denyReasonForUnlink(x.path, { container, repoSkillsKey, externalSet });
    if (deny && deny !== '已不存在') {
      errors.push(`${x.path}: ${deny}，拒绝删除`);
      continue;
    }
    try {
      fs.unlinkSync(x.path);
      actions.push({ action: 'prune', name: x.name, path: x.path, target: x.target });
    } catch (e) {
      errors.push(`${x.path}: unlink 失败：${e.message}`);
    }
  }

  // 1b) 越界链接（--prune-out-of-scope）：只 unlink 链接本身，绝不碰实体目录、绝不碰外部条目
  for (const x of plan.pruneOutOfScope || []) {
    const g = guard(x.path);
    if (g) {
      errors.push(`${x.path}: ${g}`);
      continue;
    }
    const st = lstatOrNull(x.path);
    if (!st) {
      actions.push({ action: 'unlink-scope', name: x.name, path: x.path, already: true });
      continue;
    }
    if (!st.isSymbolicLink()) {
      errors.push(`${x.path}: 已不是链接（可能是实体目录），拒绝删除，跳过`);
      continue;
    }
    // 刻意不用 denyReasonForUnlink：那道守卫是给**悬空链接**用的，要求「目标已不存在」，
    // 而越界链接的目标恰恰是仓库里好好的技能，用它必然被拒（实测 exit 3 + 一条都摘不掉）。
    // 这里要的是另一半条件：必须是链接、必须在容器内（上面的 guard）、必须指向本仓库、
    // 且不是外部管理条目——满足即可摘，目标目录原样不动。
    if (externalSet && externalSet.has(path.basename(x.path))) {
      errors.push(`${x.path}: 外部管理条目，拒绝删除`);
      continue;
    }
    const tgt = linkTargetAbs(x.path);
    if (!tgt || !isUnder(pathKey(tgt), repoSkillsKey)) {
      errors.push(`${x.path}: 目标不在仓库 skills/ 下（${tgt || '无法解析'}），拒绝删除`);
      continue;
    }
    try {
      fs.unlinkSync(x.path);
      actions.push({ action: 'unlink-scope', name: x.name, path: x.path, target: x.target, scope: x.scope });
    } catch (e) {
      errors.push(`${x.path}: unlink 失败：${e.message}`);
    }
  }

  // 2) 重建：先删同名悬空链接，再建
  for (const x of plan.recreate) {
    const g = guard(x.path);
    if (g) {
      errors.push(`${x.path}: ${g}`);
      continue;
    }
    const st = lstatOrNull(x.path);
    if (st && st.isSymbolicLink()) {
      const deny = denyReasonForUnlink(x.path, { container, repoSkillsKey, externalSet });
      if (deny) {
        errors.push(`${x.path}: ${deny}，跳过`);
        continue;
      }
      try {
        fs.unlinkSync(x.path);
      } catch (e) {
        errors.push(`${x.path}: 清理旧悬空链接失败：${e.message}`);
        continue;
      }
    } else if (st) {
      errors.push(`${x.path}: 已被并发改为实体，跳过（不覆盖）`);
      continue;
    }
    const r = makeLink(x.path, x.target);
    if (r) errors.push(`${x.path}: ${r}`);
    else actions.push({ action: 'relink', name: x.name, path: x.path, target: x.target });
  }

  // 2b) 接管错位链接（--adopt-mislinked）：只 unlink 链接本身，目标目录原样不动
  for (const x of plan.relinkWrong || []) {
    const g = guard(x.path);
    if (g) {
      errors.push(`${x.path}: ${g}`);
      continue;
    }
    const st = lstatOrNull(x.path);
    if (!st || !st.isSymbolicLink()) {
      errors.push(`${x.path}: 已不是链接（可能被并发修改），跳过（不覆盖）`);
      continue;
    }
    if (externalSet && externalSet.has(path.basename(x.path))) {
      errors.push(`${x.path}: 外部管理条目，拒绝接管`);
      continue;
    }
    // 二次确认：目标必须仍在仓库 skills/ 之外——防止扫描与执行之间仓库被移动导致误删。
    const info = linkInfo(x.path);
    if (info && !info.dangling && isUnder(pathKey(info.target), repoSkillsKey)) {
      errors.push(`${x.path}: 目标已在仓库内，无需接管，跳过`);
      continue;
    }
    try {
      fs.unlinkSync(x.path);
    } catch (e) {
      errors.push(`${x.path}: 解除旧链接失败：${e.message}`);
      continue;
    }
    const r = makeLink(x.path, x.target);
    if (r) errors.push(`${x.path}: ${r}`);
    else actions.push({ action: 'adopt', name: x.name, path: x.path, target: x.target, from: x.from });
  }

  // 3) 新建逐技能链接
  for (const x of plan.create) {
    const g = guard(x.path);
    if (g) {
      errors.push(`${x.path}: ${g}`);
      continue;
    }
    if (lstatOrNull(x.path)) {
      errors.push(`${x.path}: 目标位置已被占用，跳过（不覆盖）`);
      continue;
    }
    const r = makeLink(x.path, x.target);
    if (r) errors.push(`${x.path}: ${r}`);
    else actions.push({ action: 'link', name: x.name, path: x.path, target: x.target });
  }

  for (const x of plan.skipped) actions.push({ action: 'skip', name: x.name, reasons: x.reasons });
  for (const x of plan.conflicts) actions.push({ action: 'conflict', name: x.name, path: x.path });

  const count = {
    created: actions.filter(a => ['link', 'relink', 'adopt'].includes(a.action)).length,
    adopted: actions.filter(a => a.action === 'adopt').length,
    pruned: actions.filter(a => a.action === 'prune').length,
    skipped: actions.filter(a => a.action === 'skip').length,
    conflicts: actions.filter(a => a.action === 'conflict').length
  };
  return { actions, errors, count };
}

/** 统计某状态的技能个数。 */
export function countState(st, state) {
  let n = 0;
  for (const s of st.skills.values()) if (s.state === state) n++;
  return n;
}

/**
 * 把「总库已建好的技能链接」同步到某个工具的私有视图目录。
 *
 * 为什么需要这一层：对象是 Codex 这类自带内置技能（`.system`）的工具。它的
 * `~/.codex/skills` 里既有官方条目又有团队技能，所以不能整目录链到总库，必须逐技能建链。
 * 但总库本身（`~/.agents/skills`）不属于任何工具，工具目录只是它的一个视图。
 *
 * 规则：
 *   - 总库里有哪些指向仓库的技能链接，视图里就建同名链接（同一批，按角色/requires 裁过）；
 *   - 视图里工具自带的实体条目（`.system` 等）原样保留，绝不触碰；
 *   - 总库没有的技能链接，从视图里摘掉（跟随总库，不各自为政）；
 *   - 同名位置被实体占用时记为冲突，不覆盖。
 *
 * @param {object} o
 * @param {string} o.container 总库容器（如 <home>/.agents/skills）
 * @param {string} o.viewDir   工具视图目录（如 <home>/.codex/skills）
 * @param {string} o.repoSkills 仓库技能根
 * @param {boolean} o.dryRun
 * @returns {{created:number, removed:number, kept:number, conflicts:Array<{name:string,reason:string}>, errors:string[]}}
 */
export function syncToolView({ container, viewDir, repoSkills, externalSet, dryRun = false }) {
  const out = { created: 0, removed: 0, kept: 0, conflicts: [], errors: [] };
  const repoSkillsKey = pathKey(repoSkills);
  let containerNames;
  try {
    containerNames = fs.readdirSync(container);
  } catch (e) {
    out.errors.push(`读不到总库容器 ${container}: ${e.message}`);
    return out;
  }
  // 总库里指向仓库的技能链接 = 该视图应有的技能集合
  const wanted = new Map();
  const external = externalSet instanceof Set ? externalSet : new Set(externalSet || []);
  for (const name of containerNames) {
    if (name.startsWith('.')) continue;
    const p = path.join(container, name);
    const li = linkInfo(p);
    if (!li || li.dangling) continue;
    // 只收指向本仓库的链接。总库里若有指向仓库外的链接（手工装的第三方技能），
    // 它是那位主人的东西，不归本工具同步，更不能在视图里被摘掉。
    if (!isUnder(pathKey(li.target), repoSkillsKey)) continue;
    wanted.set(name, li.target);
  }

  let viewNames = [];
  try {
    viewNames = fs.readdirSync(viewDir);
  } catch (e) {
    out.errors.push(`读不到视图目录 ${viewDir}: ${e.message}`);
    return out;
  }

  // 1) 缺的补上；同位置被实体占用的记冲突
  for (const [name, target] of wanted) {
    // 本机配置声明为 external 的条目归工具或手工安装所有，总库不接管、不建链、不报冲突。
    // 哪怕仓库里恰好有同名技能，也不能覆盖人家装好的版本。
    if (external.has(name)) continue;
    const at = path.join(viewDir, name);
    const li = linkInfo(at);
    if (li) {
      // 是链接：指向对就保留；指向别处或已悬空（仓库搬迁最常见）都跟随总库重建。
      if (!li.dangling && samePath(li.target, target)) { out.kept++; continue; }
      if (!dryRun) {
        try { fs.unlinkSync(at); } catch (e) { if (e.code !== 'ENOENT') { out.errors.push(`${at}: 无法移除旧链接 ${e.message}`); continue; } }
        const r = makeLink(at, target);
        if (r) { out.errors.push(`${at}: ${r}`); continue; }
      }
      out.created++;
      continue;
    }
    if (lstatOrNull(at)) {
      out.conflicts.push({name, reason: '视图里同名位置是实体条目，不覆盖'});
      continue;
    }
    if (!dryRun) {
      const r = makeLink(at, target);
      if (r) { out.errors.push(`${at}: ${r}`); continue; }
    }
    out.created++;
  }

  // 2) 总库没有的链接从视图摘掉；实体条目一律不动
  for (const name of viewNames) {
    if (name.startsWith('.')) continue;
    if (wanted.has(name)) continue;
    if (external.has(name)) continue;
    const at = path.join(viewDir, name);
    const li = linkInfo(at);
    // 是链接、且链接目标在本仓库里才摘（无论当前是否悬空）。
    // 缺最后一条就会把「手工装到视图里的第三方技能链接」当多余删掉；
    // 把悬空排除在外则会留下仓库已删技能的旧链接，让它继续出现在工具视图里。
    if (li && isUnder(pathKey(li.target), repoSkillsKey)) {
      if (!dryRun) {
        try { fs.unlinkSync(at); } catch (e) { if (e.code !== 'ENOENT') { out.errors.push(`${at}: ${e.message}`); continue; } }
      }
      out.removed++;
    }
  }

  return out;
}
