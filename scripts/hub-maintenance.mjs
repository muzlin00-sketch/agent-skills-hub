#!/usr/bin/env node
/**
 * hub-maintenance.mjs —— agent-skills-hub 的挂载、对账与维护唯一机械入口。
 *
 * 设计目标：让任何一台挂了这套体系的机器，在拉取/切换/变基或新增技能后，
 * 技能链接、提示词入口、生成文档与配置模板都能回到一致状态；内容仍由既有技能治理。
 *
 * 设计红线（避免把维护做成屎山）：
 *   1. 只编排既有单一真源脚本：link-agents / bootstrap-skills / gen-readme / gen-config-templates / verify。
 *      不复制它们的判定，不另存一份技能清单，不产生仓库内状态文件或日志。
 *   2. 幂等：重复运行只会把系统收敛到一致状态，不改用户内容，不自动提交/推送。
 *   3. 不覆盖冲突：core.hooksPath 已指向别处、容器里已有同名实体、外部链接指向别处时一律停下报告。
 *   4. 外置技能归本机：paths.container-external 只做登记与校验，不把第三方技能复制进公开仓。
 *
 * 用法：
 *   node scripts/hub-maintenance.mjs mount [--with-autosync] [--interval <分钟>] [--quiet] [--no-verify]
 *   node scripts/hub-maintenance.mjs reconcile [--quiet] [--no-verify]
 *   node scripts/hub-maintenance.mjs register-external <name> --path <dir> [--quiet] [--no-verify]
 *   node scripts/hub-maintenance.mjs --help
 *
 * 退出码：0 成功；1 用法/配置/步骤失败。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {makeLink} from './lib/skills-core.mjs';
import {getPath, loadToolPaths, toolPathsDefaultFile, toolPathsFile} from './lib/tool-paths-config.mjs';

const NAME = 'hub-maintenance.mjs';
const HERE = path.dirname(fileURLToPath(import.meta.url));

function realDir(p) {
  try {
    return fs.realpathSync.native ? fs.realpathSync.native(p) : fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

const ROOT = path.resolve(realDir(HERE), '..');
const HOOK_NAMES = ['pre-push', 'post-merge', 'post-checkout', 'post-rewrite'];

const USAGE = `用法：
  node scripts/hub-maintenance.mjs mount [--with-autosync] [--interval <分钟>] [--quiet] [--no-verify]
      新机器/新克隆接入：把本机 core.hooksPath 接到 .githooks，再执行对账；
      --with-autosync 同时注册用户级定时快进同步（默认每 60 分钟，绝不自动 push）；
      --interval 仅取 1–59，或 60 的整数倍且不超过 1440（保证 Linux cron 周期合法）。
  node scripts/hub-maintenance.mjs reconcile [--quiet] [--no-verify]
      自动对账：提示词入口、技能链接、README、配置模板、外置登记校验；
      默认最后运行 tools/skill-governance.mjs verify。--no-verify 供钩子与离线测试使用。
  node scripts/hub-maintenance.mjs register-external <name> --path <dir> [--quiet] [--no-verify]
      登记并挂载本机外置第三方技能：要求 <dir>/SKILL.md 存在，写入 paths.container-external，
      在技能总库与 Codex 视图建立链接（不复制、不覆盖已有实体或指向别处的链接），随后对账。
  node scripts/hub-maintenance.mjs --help

说明：
  - 日常 git pull/rebase/checkout 后由 .githooks/post-* 自动调用 reconcile --quiet --no-verify；
    自动同步与故障诊断见 scripts/hub-auto-sync.mjs。
  - 本命令不修改技能/知识正文，不自动 git add/commit/push；内容治理走 skill-authoring / knowledge-library / skill-governance。
  - 仓库路径以本脚本所在仓库为准；本机配置缺失时由既有脚本报错，不猜路径、不写死盘符。`;

function parseArgs(argv) {
  const flags = {quiet: false, noVerify: false, path: null, help: false, withAutosync: false, interval: null};
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') { if (flags.help) return {error: '--help 重复出现'}; flags.help = true; }
    else if (a === '--quiet') { if (flags.quiet) return {error: '--quiet 重复出现'}; flags.quiet = true; }
    else if (a === '--no-verify') { if (flags.noVerify) return {error: '--no-verify 重复出现'}; flags.noVerify = true; }
    else if (a === '--with-autosync') { if (flags.withAutosync) return {error: '--with-autosync 重复出现'}; flags.withAutosync = true; }
    else if (a === '--interval' || a.startsWith('--interval=')) {
      if (flags.interval !== null) return {error: '--interval 重复出现'};
      const value = a === '--interval' ? argv[++i] : a.slice('--interval='.length);
      if (!/^[1-9][0-9]*$/.test(value || '')) return {error: '--interval 需要正整数分钟'};
      const minutes = Number(value);
      if (!Number.isSafeInteger(minutes) || !(minutes < 60 || (minutes <= 1440 && minutes % 60 === 0))) {
        return {error: '--interval 仅支持 1–59 分钟，或 60 的整数倍且不超过 1440 分钟'};
      }
      flags.interval = value;
    }
    else if (a === '--path' || a.startsWith('--path=')) {
      if (flags.path !== null) return {error: '--path 重复出现'};
      const value = a === '--path' ? argv[++i] : a.slice('--path='.length);
      if (typeof value !== 'string' || !value.trim()) return {error: '--path 需要目录参数'};
      flags.path = value;
    } else if (a.startsWith('-')) {
      return {error: `未知参数 ${a}（用 --help 查看用法）`};
    } else {
      positional.push(a);
    }
  }
  return {command: positional[0] || null, positional, flags};
}

function resolveHome() {
  return process.env.AGENT_ASSET_HOME ? path.resolve(process.env.AGENT_ASSET_HOME) : path.resolve(os.homedir());
}

function samePathFs(a, b) {
  const na = path.resolve(a);
  const nb = path.resolve(b);
  return process.platform === 'win32' ? na.toLowerCase() === nb.toLowerCase() : na === nb;
}

function expandConfiguredPath(value, home) {
  const raw = String(value).trim();
  if (raw === '~') return home;
  if (raw.startsWith('~/') || raw.startsWith('~\\')) return path.join(home, raw.slice(2));
  return path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(home, raw);
}

function resolveContainerDir(home, data) {
  const envContainer = (process.env.AGENT_SKILLS_CONTAINER || '').trim();
  if (envContainer) return path.resolve(envContainer);
  const configured = getPath(data, 'paths.skills-container');
  if (typeof configured === 'string' && configured.trim()) return expandConfiguredPath(configured, home);
  return path.join(home, '.agents', 'skills');
}

function repoSkillNames() {
  const skillsDir = path.join(ROOT, 'skills');
  if (!fs.existsSync(skillsDir)) return [];
  return fs.readdirSync(skillsDir, {withFileTypes: true})
    .filter((e) => e.isDirectory() && fs.existsSync(path.join(skillsDir, e.name, 'SKILL.md')))
    .map((e) => e.name)
    .sort();
}

function runNode(relPath, args, {quiet, extraEnv, dropEnv}) {
  const file = path.join(ROOT, relPath);
  if (!fs.existsSync(file)) throw new Error(`缺少必要脚本：${relPath}`);
  const env = {...process.env};
  for (const key of dropEnv || []) delete env[key];
  Object.assign(env, extraEnv || {});
  const r = spawnSync(process.execPath, [file, ...args], {
    cwd: ROOT,
    env,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
  });
  if (r.error) throw new Error(`无法执行 ${relPath}：${r.error.message}`);
  const out = r.stdout || '';
  const err = r.stderr || '';
  if (r.status !== 0) {
    if (out) process.stdout.write(out);
    if (err) process.stderr.write(err);
    throw new Error(`${relPath} ${args.join(' ')} 失败（exit ${r.status}）`);
  }
  if (!quiet) {
    if (out) process.stdout.write(out);
    if (err) process.stderr.write(err);
  }
}

function auditExternal() {
  const home = resolveHome();
  let data;
  try {
    data = loadToolPaths(home).data || {};
  } catch (e) {
    throw new Error(`读取本机配置失败：${e.message}`);
  }
  const raw = getPath(data, 'paths.container-external');
  if (raw !== undefined && !Array.isArray(raw)) throw new Error('paths.container-external 必须是字符串数组');
  const custom = [];
  if (Array.isArray(raw)) {
    for (const value of raw) {
      if (typeof value !== 'string' || !value.trim()) throw new Error('paths.container-external 含空值或非字符串条目，请修正本机配置');
      const name = value.trim();
      if (!custom.includes(name)) custom.push(name);
    }
  }
  const names = repoSkillNames();
  const collisions = custom.filter((n) => names.includes(n));
  if (collisions.length) {
    throw new Error(`外置技能登记与仓库技能同名（请从 paths.container-external 移除）：${collisions.join('、')}`);
  }
  const container = resolveContainerDir(home, data);
  const view = path.join(home, '.codex', 'skills');
  let present = 0;
  let missing = 0;
  for (const name of custom) {
    const exists = (() => {
      try {
        return fs.existsSync(path.join(container, name)) || fs.existsSync(path.join(view, name));
      } catch {
        return false;
      }
    })();
    if (exists) present++;
    else missing++;
  }
  return {home, container, view, registered: custom.length, present, missing};
}

function reconcile(flags) {
  const quiet = flags.quiet;
  if (!quiet) process.stdout.write(`[hub-maintenance] 开始对账：${ROOT}\n`);
  const steps = [
    // 这两个装配脚本支持 AGENT_ASSET_REPO；固定到本脚本所在仓库，避免本机配置指向另一份克隆。
    ['提示词入口与工具视图', 'scripts/link-agents.mjs', ['apply'], {AGENT_ASSET_REPO: ROOT}],
    ['技能链接装配', 'scripts/bootstrap-skills.mjs', ['apply'], {AGENT_ASSET_REPO: ROOT}],
    ['刷新技能与知识 README', 'knowledge/tools/gen-readme.mjs', [], null],
    ['刷新配置模板', 'tools/gen-config-templates.mjs', [], null],
  ];
  for (const [label, rel, args, extraEnv] of steps) {
    if (!quiet) process.stdout.write(`[hub-maintenance] ▶ ${label}\n`);
    runNode(rel, args, {quiet, extraEnv});
  }
  const ext = auditExternal();
  if (!quiet) {
    process.stdout.write(
      `[hub-maintenance] 外置技能：已登记 ${ext.registered} 个，本机存在 ${ext.present} 个，未安装 ${ext.missing} 个` +
      (ext.missing ? '（未安装不计错误）' : '') + '\n'
    );
  }
  if (!flags.noVerify) {
    if (!quiet) process.stdout.write('[hub-maintenance] ▶ 全量终验\n');
    // verify 会跑离线回归；test-config-core 假定 AGENT_ASSET_REPO 未设置（验证 fallback 垫底），
    // 所以子进程显式去掉这个环境变量，不把调用方的环境泄漏成假失败。
    runNode('tools/skill-governance.mjs', ['verify'], {quiet, dropEnv: ['AGENT_ASSET_REPO']});
  }
  if (!quiet) {
    process.stdout.write(flags.noVerify
      ? '[hub-maintenance] ✓ 对账完成（已跳过 verify）\n'
      : '[hub-maintenance] ✓ 对账完成，verify 全绿\n');
  }
}

function installHooks() {
  const hooksDir = path.join(ROOT, '.githooks');
  for (const hook of HOOK_NAMES) {
    if (!fs.existsSync(path.join(hooksDir, hook))) throw new Error(`缺少钩子文件 .githooks/${hook}`);
  }
  const inside = spawnSync('git', ['-C', ROOT, 'rev-parse', '--is-inside-work-tree'], {encoding: 'utf8', windowsHide: true});
  if (inside.error || inside.status !== 0 || (inside.stdout || '').trim() !== 'true') {
    throw new Error('mount 需要在本仓库的 git 工作树中运行（无法读取 git 状态）');
  }
  const current = spawnSync('git', ['-C', ROOT, 'config', '--local', '--get', 'core.hooksPath'], {encoding: 'utf8', windowsHide: true});
  const currentValue = (current.stdout || '').trim();
  if (current.status === 0 && currentValue) {
    const actual = path.isAbsolute(currentValue) ? path.resolve(currentValue) : path.resolve(ROOT, currentValue);
    if (!samePathFs(actual, hooksDir)) {
      throw new Error(`core.hooksPath 已设置为「${currentValue}」，不覆盖自定义钩子；请合并后手动执行 git config --local core.hooksPath .githooks 再重试`);
    }
  } else {
    const set = spawnSync('git', ['-C', ROOT, 'config', '--local', 'core.hooksPath', '.githooks'], {encoding: 'utf8', windowsHide: true});
    if (set.error || set.status !== 0) {
      throw new Error(`设置 core.hooksPath 失败：${(set.stderr || set.error?.message || '').trim()}`);
    }
    const check = spawnSync('git', ['-C', ROOT, 'config', '--local', '--get', 'core.hooksPath'], {encoding: 'utf8', windowsHide: true});
    if (check.status !== 0 || (check.stdout || '').trim() !== '.githooks') {
      throw new Error('设置 core.hooksPath 后复核失败');
    }
  }
  if (process.platform !== 'win32') {
    for (const hook of HOOK_NAMES) {
      try {
        fs.chmodSync(path.join(hooksDir, hook), 0o755);
      } catch (e) {
        throw new Error(`无法设置钩子可执行权限 .githooks/${hook}：${e.message}`);
      }
    }
  }
  return hooksDir;
}

function mount(flags) {
  if (flags.withAutosync && flags.noVerify) throw new Error('mount --with-autosync 需要先完成完整终验，不能与 --no-verify 同用');
  installHooks();
  if (!flags.quiet) process.stdout.write('[hub-maintenance] ✓ git hooks 已接入 core.hooksPath=.githooks\n');
  reconcile(flags);
  if (flags.withAutosync) {
    runNode('scripts/hub-auto-sync.mjs', ['install', '--repo', ROOT, ...(flags.interval ? ['--interval', flags.interval] : [])], {quiet: flags.quiet});
  } else if (!flags.quiet) {
    const probe = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'hub-auto-sync.mjs'), 'status', '--json'], {
      cwd: ROOT, env: process.env, encoding: 'utf8', maxBuffer: 2 * 1024 * 1024, windowsHide: true,
    });
    let synced = probe.status !== 0 || probe.error;
    if (!synced) {
      try { synced = JSON.parse(probe.stdout).installed === true; } catch { synced = true; }
    }
    if (!synced) process.stdout.write('提示：如需定时自动同步上游仓库，请运行 node scripts/hub-auto-sync.mjs install\n');
  }
}

function registerExternal(name, sourceArg, flags) {
  if (!name || !/^[a-z0-9][a-z0-9-]*$/.test(name)) {
    throw new Error('外置技能名必须匹配 ^[a-z0-9][a-z0-9-]*$');
  }
  if (!sourceArg || !sourceArg.trim()) throw new Error('register-external 需要 --path <dir>');
  const home = resolveHome();
  if (repoSkillNames().includes(name)) {
    throw new Error(`仓库中已有同名技能 ${name}；不要重复登记为外置技能`);
  }
  const sourceAbs = path.resolve(process.cwd(), sourceArg);
  let st;
  try {
    st = fs.statSync(sourceAbs);
  } catch {
    throw new Error(`外置技能目录不存在：${sourceAbs}`);
  }
  if (!st.isDirectory()) throw new Error(`外置技能路径不是目录：${sourceAbs}`);
  const skillFile = path.join(sourceAbs, 'SKILL.md');
  let skillStat = null;
  try {
    skillStat = fs.statSync(skillFile);
  } catch { /* 下面统一报错 */ }
  if (!skillStat || !skillStat.isFile()) throw new Error(`外置技能目录缺少 SKILL.md：${sourceAbs}`);
  const sourceReal = realDir(sourceAbs);

  let data;
  try {
    data = loadToolPaths(home).data || {};
  } catch (e) {
    throw new Error(`读取本机配置失败：${e.message}`);
  }
  const container = resolveContainerDir(home, data);
  let cst = null;
  try {
    cst = fs.statSync(container);
  } catch { /* 下面统一报错 */ }
  if (!cst || !cst.isDirectory()) throw new Error(`技能总库不存在：${container}（请先运行 mount 或 reconcile）`);

  const targets = [container];
  const codexHome = path.join(home, '.codex');
  const codexView = path.join(codexHome, 'skills');
  if (fs.existsSync(codexHome)) {
    if (!fs.existsSync(codexView)) fs.mkdirSync(codexView, {recursive: true});
    targets.push(codexView);
  }
  const uniqueTargets = [];
  for (const dir of targets) if (!uniqueTargets.some((x) => samePathFs(x, dir))) uniqueTargets.push(dir);
  for (const dir of uniqueTargets) {
    const rel = path.relative(path.resolve(dir), path.resolve(sourceReal));
    if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) {
      throw new Error('外置技能源目录不能位于技能容器内；请放到本机独立目录（如 ~/.agents/local/skills-vendor/<name>）');
    }
  }

  const existing = [];
  const toCreate = [];
  for (const dir of uniqueTargets) {
    const entry = path.join(dir, name);
    let lst = null;
    try {
      lst = fs.lstatSync(entry);
    } catch { /* 不存在则以后创建 */ }
    if (!lst) {
      toCreate.push(entry);
      continue;
    }
    if (!lst.isSymbolicLink()) {
      throw new Error(`同名条目已存在且不是链接：${entry}；不覆盖，请人工移走或改用其他名称`);
    }
    let resolved = null;
    try {
      resolved = realDir(entry);
    } catch { /* 悬空链接下面统一报告 */ }
    if (!resolved || !samePathFs(resolved, sourceReal)) {
      throw new Error(`链接目标冲突：${entry} 已指向 ${resolved || '不可解析目标'}；不覆盖，请人工处理`);
    }
    existing.push(entry);
  }

  const configFile = toolPathsFile(home) || toolPathsDefaultFile(home);
  let originalText = null;
  let cfg = {};
  if (fs.existsSync(configFile)) {
    try {
      originalText = fs.readFileSync(configFile, 'utf8').replace(/^\uFEFF/, '');
      cfg = JSON.parse(originalText || '{}');
    } catch (e) {
      throw new Error(`本机配置不是合法 JSON：${configFile}`);
    }
    if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) throw new Error(`本机配置顶层不是对象：${configFile}`);
  }
  if (cfg.paths === undefined) cfg.paths = {};
  else if (!cfg.paths || typeof cfg.paths !== 'object' || Array.isArray(cfg.paths)) throw new Error('本机配置的 paths 字段不是对象');
  const rawList = cfg.paths['container-external'];
  if (rawList !== undefined && !Array.isArray(rawList)) throw new Error('paths.container-external 必须是字符串数组');
  if (Array.isArray(rawList) && rawList.some((x) => typeof x !== 'string' || !x.trim())) {
    throw new Error('paths.container-external 已有空值或非字符串条目，请先修正');
  }
  const list = Array.isArray(rawList) ? rawList.slice() : [];
  let configChanged = false;
  if (!list.includes(name)) {
    list.push(name);
    configChanged = true;
  }
  cfg.paths['container-external'] = list;
  if (configChanged || !fs.existsSync(configFile)) {
    const indentMatch = originalText ? originalText.match(/\n([ \t]+)"/) : null;
    const indent = indentMatch ? indentMatch[1] : '  ';
    const eol = originalText && originalText.includes('\r\n') ? '\r\n' : '\n';
    let out = JSON.stringify(cfg, null, indent);
    if (eol === '\r\n') out = out.replace(/\n/g, '\r\n');
    out += eol;
    fs.mkdirSync(path.dirname(configFile), {recursive: true});
    const tmp = `${configFile}.${NAME}.${process.pid}.tmp`;
    try {
      fs.writeFileSync(tmp, Buffer.from(out.replace(/^\uFEFF/, ''), 'utf8'));
      fs.renameSync(tmp, configFile);
    } catch (e) {
      try { fs.unlinkSync(tmp); } catch { /* 清理临时文件失败不掩盖原始错误 */ }
      throw new Error(`写本机配置失败：${e.message}`);
    }
  }

  const created = [];
  const failures = [];
  for (const entry of toCreate) {
    const err = makeLink(entry, sourceReal);
    if (err) failures.push(`${entry}: ${err}`);
    else created.push(entry);
  }
  if (failures.length) {
    throw new Error(`部分链接创建失败；已登记的外置条目保留在配置中，可重跑本命令修复：${failures.join('；')}`);
  }
  if (!flags.quiet) {
    process.stdout.write(
      `[hub-maintenance] 已登记外置技能 ${name}：配置${configChanged ? '已更新' : '未变'}，新建链接 ${created.length} 个，已就绪 ${existing.length} 个，来源 ${sourceReal}\n`
    );
  }
}

function main() {
  const parsed = parseArgs(process.argv.slice(2));
  if (parsed.error) {
    process.stderr.write(`${NAME}: ${parsed.error}\n\n${USAGE}\n`);
    return 1;
  }
  const {command, positional, flags} = parsed;
  if (flags.help || !command || command === 'help') {
    process.stdout.write(USAGE + '\n');
    return 0;
  }
  if (!['mount', 'reconcile', 'register-external'].includes(command)) {
    process.stderr.write(`${NAME}: 未知子命令「${command}」\n\n${USAGE}\n`);
    return 1;
  }
  if (flags.path !== null && command !== 'register-external') {
    process.stderr.write(`${NAME}: --path 只用于 register-external\n`);
    return 1;
  }
  if ((flags.withAutosync || flags.interval !== null) && command !== 'mount') {
    process.stderr.write(`${NAME}: --with-autosync / --interval 只用于 mount\n`);
    return 1;
  }
  if (command === 'register-external') {
    if (positional.length !== 2) {
      process.stderr.write(`${NAME}: register-external 需要且仅需要一个技能名（用法：register-external <name> --path <dir>）\n`);
      return 1;
    }
    if (flags.path === null) {
      process.stderr.write(`${NAME}: register-external 缺少 --path <dir>\n`);
      return 1;
    }
    registerExternal(positional[1], flags.path, flags);
    reconcile(flags);
    return 0;
  }
  if (positional.length !== 1) {
    process.stderr.write(`${NAME}: ${command} 不接受额外位置参数\n`);
    return 1;
  }
  if (command === 'mount') mount(flags);
  else reconcile(flags);
  return 0;
}

try {
  process.exitCode = main();
} catch (e) {
  process.stderr.write(`[hub-maintenance] ✗ ${e.message}\n`);
  process.exitCode = 1;
}
