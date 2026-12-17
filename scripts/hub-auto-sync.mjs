#!/usr/bin/env node
/**
 * hub-auto-sync.mjs —— agent-skills-hub 的用户级定时快进同步。
 *
 * 用法：
 *   node scripts/hub-auto-sync.mjs sync [--quiet] [--repo <dir>] [--home <dir>] [--timeout <ms>]
 *   node scripts/hub-auto-sync.mjs install [--interval <分钟>] [--dry-run] [--repo <dir>] [--home <dir>]
 *   node scripts/hub-auto-sync.mjs uninstall [--dry-run] [--repo <dir>] [--home <dir>]
 *   node scripts/hub-auto-sync.mjs status [--json] [--repo <dir>] [--home <dir>]
 *
 * 安全边界：不切换分支，不 stash，不跳过 hooks，不执行 merge/rebase/reset，不自动 push。
 * 只有原始输出与复查均干净的跟踪工作区，才允许由 Git 执行快进合并。
 * 状态和日志只写 <home>/.agents/local；--dry-run 不写文件、不调用系统任务工具。
 * 退出码：0 成功或 sync 已记录非致命结果（含 network-error）；1 参数/配置错误或无法记录结果。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const SCRIPT = fileURLToPath(import.meta.url);
const NAME = 'hub-auto-sync.mjs';
const OWNER = 'com.agent-skills-hub.autosync';
const TASK = 'AgentSkillsHubAutoSync';
const CRON_BEGIN = '# BEGIN agent-skills-hub-autosync';
const CRON_END = '# END agent-skills-hub-autosync';
const DEFAULT_INTERVAL = 60;
const DEFAULT_TIMEOUT = 30_000;
const LOG_LIMIT = 500;
const LOG_KEEP = 200;
const USAGE = `用法：
  node scripts/hub-auto-sync.mjs sync [--quiet] [--repo <dir>] [--home <dir>]
       干净且仅落后时执行 git fetch（30 秒超时）与 merge --ff-only @{u}；不 push、不覆盖脏现场。
  node scripts/hub-auto-sync.mjs install [--interval <分钟>] [--dry-run] [--repo <dir>] [--home <dir>]
       注册用户级静默定时任务（默认每 60 分钟）：macOS LaunchAgent / Windows 计划任务 / Linux crontab。
  node scripts/hub-auto-sync.mjs uninstall [--dry-run] [--home <dir>]
       卸载本定时任务，归档安装器生成的文件（不修改 crontab 中其他条目）。
  node scripts/hub-auto-sync.mjs status [--json] [--home <dir>]
       查看当前平台的安装状态及最近一次同步结果。
  全局：--help；--repo 默认取本脚本所在仓库，--home 默认取用户目录（或 AGENT_ASSET_HOME）。
  --dry-run：sync 不写状态日志；install/uninstall 只输出计划，不写文件、不调用系统任务工具。`;

class UsageError extends Error {}
const quote = (s) => "'" + String(s).replace(/'/g, "'\\''") + "'";
const abs = (p) => path.resolve(p);
const stamp = () => new Date().toISOString();
function render(argv) { return argv.map(quote).join(' '); }
function reasonText(e) {
  return String(e instanceof Error ? e.message : e).replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 320);
}
function missing(e) { return e && e.code === 'ENOENT'; }

export function parseArgs(argv) {
  const cfg = {
    command: null, repo: null, home: null, interval: DEFAULT_INTERVAL,
    quiet: false, json: false, dryRun: false, help: false, timeout: DEFAULT_TIMEOUT,
  };
  const seen = new Set();
  const one = (name) => { if (seen.has(name)) throw new UsageError(`${name} 重复出现`); seen.add(name); };
  const value = (flag, i) => {
    const v = argv[i + 1];
    if (v === undefined || v.startsWith('--')) throw new UsageError(`${flag} 需要取值`);
    return v;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const split = a.match(/^--(repo|home|interval|timeout)=(.*)$/s);
    if (a === '--help' || a === '-h') { one('--help'); cfg.help = true; continue; }
    let booleanSeen = false;
    for (const flag of ['quiet', 'json', 'dry-run']) {
      const key = `--${flag}`;
      if (a === key) { one(key); cfg[flag === 'dry-run' ? 'dryRun' : flag] = true; booleanSeen = true; }
    }
    if (booleanSeen) continue;
    for (const flag of ['repo', 'home', 'interval', 'timeout']) {
      if (a === `--${flag}` || split?.[1] === flag) {
        one(`--${flag}`);
        cfg[flag] = split ? split[2] : value(a, i);
        if (!split) i++;
      }
    }
    if (a.startsWith('-')) {
      if (!['--help', '-h', '--quiet', '--json', '--dry-run', '--repo', '--home', '--interval', '--timeout'].includes(a) && !split) {
        throw new UsageError(`未知参数 ${a}（用 --help 查看用法）`);
      }
      continue;
    }
    if (cfg.command) throw new UsageError('只能指定一个子命令');
    if (!['sync', 'install', 'uninstall', 'status'].includes(a)) throw new UsageError(`未知子命令「${a}」`);
    cfg.command = a;
  }
  const allowed = {
    sync: ['--quiet', '--repo', '--home', '--timeout', '--dry-run', '--help'],
    install: ['--interval', '--repo', '--home', '--dry-run', '--help'],
    uninstall: ['--home', '--dry-run', '--help'],
    status: ['--home', '--repo', '--json', '--help'],
  };
  if (cfg.help) return cfg;
  if (!cfg.command) throw new UsageError('请指定子命令（用 --help 查看用法）');
  for (const key of seen) if (!allowed[cfg.command].includes(key)) throw new UsageError(`${key} 不能用于 ${cfg.command}`);
  if (seen.has('--home') && (typeof cfg.home !== 'string' || !cfg.home.trim())) throw new UsageError('--home 需要非空目录');
  if (seen.has('--repo') && (typeof cfg.repo !== 'string' || !cfg.repo.trim())) throw new UsageError('--repo 需要非空目录');
  if (seen.has('--interval')) {
    cfg.interval = /^[1-9][0-9]*$/.test(cfg.interval) ? Number(cfg.interval) : NaN;
    if (!Number.isSafeInteger(cfg.interval)) throw new UsageError('--interval 必须是正整数（分钟）');
  }
  if (seen.has('--timeout')) {
    cfg.timeout = /^[1-9][0-9]*$/.test(cfg.timeout) ? Number(cfg.timeout) : NaN;
    if (!Number.isSafeInteger(cfg.timeout) || cfg.timeout > 2_147_483_647) throw new UsageError('--timeout 必须是整数毫秒（至少 1）');
  }
  return cfg;
}

function git(repo, args, {timeout = DEFAULT_TIMEOUT, ...opts} = {}) {
  return spawnSync('git', ['-C', repo, ...args], {
    encoding: 'utf8', timeout, windowsHide: true,
    maxBuffer: 16 * 1024 * 1024, ...opts,
  });
}
function ok(r, extra = []) { return r.status === 0 && !r.error && extra.every((n) => r.status === n); }
function gitErr(r) {
  if (r.error?.code === 'ETIMEDOUT') return 'git 操作超时';
  return reasonText(r.stderr || r.error?.message || `git 退出码 ${r.status}`);
}
function short(r) { return ok(r) ? r.stdout.trim().slice(0, 12) : ''; }

function pathsFor(cfg) {
  const home = abs(cfg.home ?? process.env.AGENT_ASSET_HOME ?? os.homedir());
  const repo = abs(cfg.repo ?? path.resolve(path.dirname(SCRIPT), '..'));
  const base = path.join(home, '.agents', 'local');
  const platform = process.platform;
  const p = {home, repo, base, platform, state: path.join(base, 'hub-auto-sync.state.json'), log: path.join(base, 'hub-auto-sync.log')};
  if (platform === 'darwin') {
    p.servicePath = path.join(home, 'Library', 'LaunchAgents', `${OWNER}.plist`);
  } else if (platform === 'win32') {
    p.servicePath = path.join(base, 'hub-auto-sync-hidden.vbs');
    p.nodePath = path.join(path.dirname(process.execPath), 'node.exe');
  }
  p.marker = path.join(base, 'hub-auto-sync-cron.marker');
  return p;
}

function readFile(file) {
  try { return fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''); }
  catch (e) { if (missing(e)) return null; throw e; }
}
function requireRealDir(dir, label) {
  let st;
  try { st = fs.statSync(dir); } catch { throw new UsageError(`${label}不存在：${dir}`); }
  if (!st.isDirectory()) throw new UsageError(`${label}不是目录：${dir}`);
  try { return fs.realpathSync.native ? fs.realpathSync.native(dir) : fs.realpathSync(dir); }
  catch { return dir; }
}
function writeAtomic(file, text, mode = 0o600) {
  fs.mkdirSync(path.dirname(file), {recursive: true});
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmp, text, {encoding: 'utf8', mode, flag: 'wx'});
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch {}
    throw e;
  }
}
function archiveOwned({name, contents, protect, backupRoot}) {
  if (contents === null) return null;
  // 只归档安装器自己的任务或 crontab 正文；不跟随链接，也不移动用户配置。
  const target = requireRealDir(backupRoot, '归档根目录');
  const known = new Set([abs(protect), requireRealDir(protect, '受保护的配置路径')]);
  const destination = path.join(target, `${stamp().replace(/[:.]/g, '-')}-${name}`);
  if (known.has(abs(destination)) || known.has(abs(path.dirname(destination)))) throw new Error('归档路径与当前配置或仓库重合，拒绝覆盖');
  fs.mkdirSync(target, {recursive: true});
  writeAtomic(destination, contents);
  return destination;
}

function inspectService(p) {
  if (p.platform === 'darwin') {
    const contents = readFile(p.servicePath);
    const loaded = spawnSync('launchctl', ['print', `gui/${process.getuid()}/${OWNER}`], {encoding: 'utf8', timeout: 5_000, windowsHide: true});
    return {installed: contents !== null && ok(loaded), loaded: ok(loaded), contents, service: OWNER, path: p.servicePath, ...(!ok(loaded) ? {runtimeReason: loaded.error?.message || `launchd 未加载（退出码 ${loaded.status}）`} : {})};
  }
  if (p.platform === 'win32') {
    const contents = readFile(p.servicePath);
    const task = spawnSync('schtasks.exe', ['/Query', '/TN', TASK], {encoding: 'utf8', timeout: 5_000, windowsHide: true});
    return {installed: ok(task) && contents !== null, wrapper: contents !== null, service: TASK, path: p.servicePath, ...(!ok(task) ? {runtimeReason: task.error?.message || '计划任务未找到或查询失败'} : {})};
  }
  const crontab = spawnSync('crontab', ['-l'], {encoding: 'utf8', timeout: 5_000, windowsHide: true});
  const text = ok(crontab) ? crontab.stdout.replace(/^\uFEFF/, '') : '';
  const lines = text.split(/\r?\n/);
  const installed = lines.includes(CRON_BEGIN) && lines.includes(CRON_END) && lines.indexOf(CRON_BEGIN) < lines.indexOf(CRON_END);
  return {installed, service: 'user-crontab', ...(!ok(crontab) ? {runtimeReason: crontab.error?.message || '未读取到 crontab，可能尚未安装'} : {})};
}

function planService(p, {repo, interval}) {
  const sync = abs(path.join(repo, 'scripts', NAME));
  if (p.platform === 'darwin') {
    const xml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const args = [process.execPath, sync, 'sync', '--quiet', '--home', p.home].map((arg) => `      <string>${xml(arg)}</string>`).join('\n');
    const file = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
      '<plist version="1.0">', '<dict>',
      '  <key>Label</key>', `  <string>${xml(OWNER)}</string>`,
      '  <key>ProgramArguments</key>', '  <array>', args, '  </array>',
      '  <key>StartInterval</key>', `  <integer>${interval * 60}</integer>`,
      '  <key>RunAtLoad</key>', '  <true/>',
      '  <key>StandardOutPath</key>', `  <string>${xml(p.log)}</string>`,
      '  <key>StandardErrorPath</key>', `  <string>${xml(p.log)}</string>`,
      '</dict>', '</plist>', '',
    ].join('\n');
    return {path: p.servicePath, file, commands: [['launchctl', ['unload', p.servicePath]], ['launchctl', ['load', '-w', p.servicePath]]], runtimeCommands: []};
  }
  if (p.platform === 'win32') {
    const vbs = planVbs(p, repo);
    const command = `wscript.exe //B //Nologo "${p.servicePath}"`;
    const commands = [['schtasks.exe', ['/Create', '/F', '/SC', 'MINUTE', '/MO', String(interval), '/TN', TASK, '/TR', command]]];
    return {path: p.servicePath, file: vbs, contents: Buffer.from(`\uFEFF${vbs}`, 'utf16le'), commands, runtimeCommands: []};
  }
  if (p.platform !== 'linux') throw new UsageError(`不支持在此平台 ${p.platform} 注册定时任务`);
  const command = `cd ${quote(repo)} && ${quote(process.execPath)} ${quote(sync)} sync --quiet --home ${quote(p.home)}`;
  const frequency = interval < 60 ? `*/${interval} * * * *` : `0 */${interval / 60} * * * *`;
  const block = `${CRON_BEGIN}\n${frequency} ${command}\n${CRON_END}\n`;
  const old = spawnSync('crontab', ['-l'], {encoding: 'utf8', timeout: 5_000, windowsHide: true});
  if (old.error || (!ok(old) && !/no crontab/i.test(`${old.stderr}\n${old.stdout}`))) {
    throw new Error(`无法读取 crontab：${old.error?.message || reasonText(old.stderr)}`);
  }
  const existing = ok(old) ? old.stdout : '';
  const kept = unchangedCrontab(existing, {});
  return {path: 'user-crontab', file: `${kept.trimEnd() ? kept.replace(/\s*$/, '\n') : ''}${block}`, commands: [['crontab', ['-']]], runtimeCommands: []};
}

// Linux 的定时任务由安装器拥有；保留所有相邻条目，发现标记异常则拒绝重写。
function unchangedCrontab(existing, p) {
  const lines = existing.replace(/\r\n?/g, '\n').split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  const trim = (l) => l.endsWith('\r') ? l.slice(0, -1) : l;
  const begin = lines.map(trim).filter((l) => l === CRON_BEGIN);
  const end = lines.map(trim).filter((l) => l === CRON_END);
  if (begin.length !== end.length || begin.length > 1 || (p.ownsCrontab === false && begin.length)) {
    throw new Error(`crontab 的自动同步标记不成对或被其他安装器占用；请人工合并，不覆盖现有 crontab`);
  }
  const b = lines.findIndex((l) => trim(l) === CRON_BEGIN);
  const e = lines.findIndex((l) => trim(l) === CRON_END);
  if (b >= 0) {
    if (b >= e) throw new Error('crontab 的自动同步标记顺序异常；请人工检查');
    const remaining = lines.slice(0, b).concat(lines.slice(e + 1));
    return remaining.join('\n') + (remaining.length ? '\n' : '');
  }
  return existing.replace(/\r\n?/g, '\n');
}

function callRuntime(command, args, input) {
  const r = spawnSync(command, args, {encoding: 'utf8', timeout: 15_000, windowsHide: true, ...(input === undefined ? {} : {input})});
  if (r.error) throw new Error(`${command} 执行失败：${r.error.message}`);
  if (!ok(r)) throw new Error(`${command} 退出码 ${r.status}：${reasonText(r.stderr || r.stdout)}`);
}

function installOrRemove(cfg, install) {
  const p = pathsFor(cfg);
  const repo = requireRealDir(p.repo, '仓库目录');
  let plan;
  let existing;
  if (install) {
    const script = abs(path.join(repo, 'scripts', NAME));
    if (!fs.existsSync(script)) throw new UsageError(`缺少同步入口：${script}`);
    const previous = readFile(p.servicePath);
    if (p.platform !== 'linux' && previous !== null) {
      // 不覆盖用户已有的实体或手中管理的其他任务；只允许幂等重写本工具的 plist / VBS。
      const match = p.platform === 'darwin'
        ? PreviousLaunchAgent(previous, p)
        : previous === `\uFEFF${planVbs(p, repo).replace(/\n$/, '\r\n')}`;
      if (!match) throw new Error(`已有非本工具生成的任务文件，拒绝覆盖：${p.servicePath}`);
    }
    plan = planService(p, {repo, interval: cfg.interval});
  } else {
    const service = inspectService(p);
    const previous = service.contents;
    if (p.platform === 'linux') {
      const marker = readFile(p.marker);
      // 无安装记录时不猜也不改写 crontab；存在记录时才移除块并归档旧正文。
      if (marker === null) return {platform: p.platform, changed: false, state: 'not-installed', ...(cfg.dryRun ? {dryRun: true} : {})};
      const raw = spawnSync('crontab', ['-l'], {encoding: 'utf8', timeout: 5_000, windowsHide: true});
      if (!ok(raw) && !/no crontab/i.test(`${raw.stderr}\n${raw.stdout}`)) throw new Error('无法读取 crontab，未改动现有条目');
      const text = ok(raw) ? raw.stdout : '';
      const project = pathsFor({...cfg, repo: marker.trim()});
      const keep = text.replace(/\r\n?/g, '\n');
      const next = unchangedCrontab(keep, {...project, ownsCrontab: false});
      plan = {path: 'user-crontab', commands: next === keep.replace(/\r\n?/g, '\n') ? [] : [['crontab', ['-']]], input: next};
      existing = text;
    } else {
      if (previous === null) return {platform: p.platform, changed: false, state: 'not-installed', ...(cfg.dryRun ? {dryRun: true} : {})};
      if (!service.installed) throw new Error(`任务配置仍在但系统任务未注册：${p.servicePath}；请检查后重试 uninstall`);
      plan = {path: p.servicePath, commands: p.platform === 'darwin'
        ? [['launchctl', ['unload', '-w', p.servicePath]]]
        : [['schtasks.exe', ['/Delete', '/TN', TASK, '/F']]]};
      existing = previous;
    }
  }
  const changed = plan.commands.length > 0;
  if (cfg.dryRun) {
    return {platform: p.platform, dryRun: true, changed, ...(plan.path === 'user-crontab' ? {} : {path: p.path}), commands: plan.commands.map(([c, a]) => render([c, ...a]))};
  }
  // 系统任务变更与备份的失败都向上抛出；执行前先记录旧配置的归档副本。
  if (!install && existing !== null) {
    plan.archive = archiveOwned({name: 'uninstalled', contents: existing, protect: p.platform === 'linux' ? p.base : p.servicePath, backupRoot: p.base});
  }
  if (install && p.platform !== 'linux') {
    if (readFile(plan.path) !== plan.file) writeAtomic(plan.path, plan.contents ?? plan.file, 0o600);
  }
  if (install && p.platform === 'darwin') {
    // 先停自己的旧任务；未加载时返回非零，忽略后照常加载新配置。
    const prior = inspectService(p);
    if (prior.loaded) callRuntime(plan.commands[0][0], plan.commands[0][1]);
    callRuntime(...plan.commands[1]);
  } else {
    for (const [command, args] of plan.commands) callRuntime(command, args, install && p.platform === 'linux' ? plan.file : plan.input);
  }
  if (install && p.platform === 'linux') writeAtomic(p.marker, `${repo}\n`);
  if (!install && p.platform === 'linux') {
    try { fs.unlinkSync(p.servicePath); } catch (e) { if (!missing(e)) throw e; }
    try { fs.unlinkSync(p.marker); } catch (e) { if (!missing(e)) throw e; }
  }
  return {platform: p.platform, dryRun: false, changed, ...(plan.path === 'user-crontab' ? {} : {path: p.path}), service: p.platform === 'linux' ? 'user-crontab' : p.platform === 'darwin' ? OWNER : TASK, ...(plan.archive ? {archive: plan.archive} : {})};
}
function PreviousLaunchAgent(text, p) {
  // plist 是固定字段 XML；确认 Label、日志路径、脚本参数均归属本安装器，再允许更新。
  return text.includes(`<string>${OWNER}</string>`) &&
    text.includes(`<string>${p.log.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}</string>`) &&
    text.includes(`<string>${path.join(p.repo, 'scripts', NAME).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}</string>`);
}
function planVbs(p, repo) {
  return `CreateObject("WScript.Shell").Run "${process.execPath.replace(/"/g, '""')} ""${repo}/scripts/${NAME}"" sync --quiet --home ""${p.home}""", 0, False\r\n`;
}

function writeStatus(p, state, cfg) {
  if (cfg.dryRun) return;
  fs.mkdirSync(p.base, {recursive: true});
  writeAtomic(p.state, JSON.stringify(state, null, 2) + '\n');
  const line = [stamp(), state.result, state.oldSha ? `${state.oldSha.slice(0, 12)}->${state.newSha?.slice(0, 12) || state.oldSha.slice(0, 12)}` : '', state.reason || ''].filter(Boolean).join(' ');
  const old = readFile(p.log);
  let lines = [...(old ?? '').split(/\r?\n/).filter(Boolean), line];
  if (lines.length > LOG_LIMIT) lines = lines.slice(-LOG_KEEP);
  writeAtomic(p.log, `${lines.join('\n')}\n`);
}
function reportSync(state, quiet) {
  if (!quiet) process.stdout.write(`${JSON.stringify(state)}\n`);
}
function sync(cfg) {
  const p = pathsFor(cfg);
  const state = {time: stamp(), result: '', oldSha: '', newSha: '', branch: '', reason: ''};
  const done = (result, reason = '') => {
    state.result = result;
    state.reason = reason;
    try { writeStatus(p, state, cfg); } catch (e) { process.stderr.write(`${NAME}: 写入同步状态失败：${reasonText(e)}\n`); return false; }
    reportSync(state, cfg.quiet);
    return true;
  };
  let repo;
  try { repo = requireRealDir(p.repo, '仓库目录'); }
  catch (e) { return done('skipped-no-repo', e.message); }
  const probe = git(repo, ['rev-parse', '--show-toplevel'], {timeout: 5_000});
  if (!ok(probe) || path.resolve(probe.stdout.trim()).toLowerCase() !== path.resolve(repo).toLowerCase() && process.platform === 'win32') {
    return done('skipped-no-repo', '目标目录不是 git 工作树根');
  }
  if (path.resolve(probe.stdout.trim()) !== fs.realpathSync(repo)) return done('skipped-no-repo', '目标目录不是顶层工作树根');
  const head = git(repo, ['rev-parse', '--verify', 'HEAD^{commit}'], {timeout: 5_000});
  if (!ok(head)) return done('skipped-no-upstream', gitErr(head));
  state.oldSha = head.stdout.trim();
  state.newSha = state.oldSha;
  const common = git(repo, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  const own = git(repo, ['rev-parse', '--absolute-git-dir']);
  if (!ok(common) || !ok(own)) return done('skipped-no-upstream', '无法定位 Git 元数据');
  const branch = git(repo, ['symbolic-ref', '-q', 'HEAD']);
  if (!ok(branch) || !branch.stdout.startsWith('refs/heads/')) return done('skipped-no-upstream', '处于 detached HEAD');
  state.branch = branch.stdout.trim().slice('refs/heads/'.length);
  const tracked = git(repo, ['rev-parse', '--verify', '@{u}^{commit}'], {timeout: 5_000});
  if (!ok(tracked)) return done('skipped-no-upstream', '当前分支未配置上游跟踪分支');
  // 原始状态供钩子拒绝或磁盘变化时作为判定依据；仓库锁与未完成操作优先。
  const rawStatus = git(repo, ['--no-optional-locks', 'status', '--porcelain=v1', '-z', '--untracked-files=all']);
  if (!ok(rawStatus)) return done('skipped-busy', gitErr(rawStatus));
  const busyPaths = ['index.lock', 'MERGE_HEAD', 'REBASE_HEAD', 'CHERRY_PICK_HEAD', 'rebase-merge', 'rebase-apply']
    .flatMap((name) => [path.join(common.stdout.trim(), name), path.join(own.stdout.trim(), name)]);
  if (busyPaths.some((file) => fs.existsSync(file))) {
    return done('skipped-busy', '仓库有锁或进行中的 Git 操作');
  }
  if (rawStatus.stdout.length !== 0) return done('skipped-dirty', '存在未提交改动或未跟踪文件');
  // 配置的 hooksPath 被拒绝时也不拉取，避免在自己的校验未启用时合并。
  const hooks = git(repo, ['rev-parse', '--git-path', 'hooks']);
  if (!ok(hooks)) return done('skipped-busy', gitErr(hooks));
  const configuredHooks = path.resolve(repo, hooks.stdout.trim()).replace(/[\\/]+$/, '');
  const expectedHooks = path.resolve(repo, '.githooks');
  const sameHooks = process.platform === 'win32' ? configuredHooks.toLowerCase() === expectedHooks.toLowerCase() : configuredHooks === expectedHooks;
  if (!fs.existsSync(path.resolve(expectedHooks, 'post-merge')) || !sameHooks) {
    return done('skipped-hooks', '未启用本仓 .githooks；请先运行 node scripts/hub-maintenance.mjs mount');
  }
  // fetch 后再复查工作区与分支，防止用户并发编辑或切分支。
  const fetch = git(repo, ['fetch', '--quiet'], {timeout: cfg.timeout});
  if (fetch.error?.code === 'ETIMEDOUT') return done('network-error', 'git fetch 超时');
  if (!ok(fetch)) return done('network-error', gitErr(fetch));
  // Fetch 期间用户可能已切分支、开始编辑或新建提交，以下每次复查失败均停在原地。
  const recheck = () => {
    const h = git(repo, ['rev-parse', '--verify', 'HEAD^{commit}'], {timeout: 5_000});
    const b = git(repo, ['symbolic-ref', '-q', 'HEAD'], {timeout: 5_000});
    const s = git(repo, ['--no-optional-locks', 'status', '--porcelain=v1', '-z', '--untracked-files=all']);
    const u = git(repo, ['rev-parse', '--verify', '@{u}^{commit}'], {timeout: 5_000});
    return ok(h) && ok(b) && b.stdout.trim() === branch.stdout.trim() && h.stdout === head.stdout &&
      ok(s) && s.stdout === rawStatus.stdout && ok(u) && busyPaths.every((file) => !fs.existsSync(file));
  };
  if (!recheck()) return done('skipped-busy', '工作区、分支或上游在 fetch 时变化');
  const count = git(repo, ['rev-list', '--left-right', '--count', 'refs/heads/' + state.branch + '...@{u}'], {timeout: 5_000});
  const counts = count.stdout.trim().split(/\s+/).filter(Boolean);
  if (!counts.length || count.status !== 0 || counts.length !== 2 || counts.some((n) => !/^[0-9]+$/.test(n))) {
    return done('skipped-diverged', `rev-list 计数不可用：status=${count.status} out=${JSON.stringify(count.stdout)} err=${reasonText(count.stderr)}`);
  }
  const ahead = Number(counts[0]);
  const behind = Number(counts[1]);
  if (ahead > 0) return done('skipped-diverged', `本地领先 ${ahead}，落后 ${behind}`);
  const remote = git(repo, ['rev-parse', '--verify', '@{u}^{commit}'], {timeout: 5_000});
  if (!ok(remote)) return done('network-error', gitErr(remote));
  if (behind === 0 && ahead === 0) {
    const countAfterFetch = git(repo, ['rev-list', '--left-right', '--count', 'refs/heads/' + state.branch + '...@{u}'], {timeout: 5_000});
    if (!ok(countAfterFetch) || countAfterFetch.stdout.trim() !== '0\t0') return done('skipped-busy', '复查时上游又前进');
    return done('up-to-date', '');
  }
  if (!recheck()) return done('skipped-busy', '计算快进前工作区发生变化');
  const branchNow = git(repo, ['symbolic-ref', '-q', 'HEAD']);
  if (!ok(branchNow) || branchNow.stdout.trim() !== branch.stdout.trim()) return done('skipped-busy', '分支在快进校验前变更');
  const ffCheck = git(repo, ['merge-base', '--is-ancestor', state.oldSha, remote.stdout.trim()]);
  if (ffCheck.status !== 0 && ffCheck.status !== 1) return done('skipped-diverged', gitErr(ffCheck));
  if (ffCheck.status === 1) return done('skipped-diverged', `不可快进：ahead=${ahead} behind=${behind} old=${state.oldSha} head=${short(head)} u=${remote.stdout.trim()} git=${ffCheck.status}/${ffCheck.error?.message || ''} ${ffCheck.stdout.trim()} ${reasonText(ffCheck.stderr)}`);
  const merged = git(repo, ['merge', '--ff-only', remote.stdout.trim()], {timeout: cfg.timeout});
  const now = git(repo, ['rev-parse', '--verify', 'HEAD^{commit}']);
  state.newSha = short(now) ? now.stdout.trim() : state.oldSha;
  if (!ok(merged)) {
    // git 可能已推进 HEAD 后被 post-merge 钩子/输出报错；状态如实保留当前 SHA，不推动第二次合并。
    return done('merge-failed', gitErr(merged));
  }
  if (now.stdout.trim() !== remote.stdout.trim()) return done('merge-failed', '快进完成但 HEAD 与已获取的上游不一致');
  return done('updated', '');
}

function readState(p) {
  try {
    const st = readFile(p.state);
    if (st === null) return null;
    const parsed = JSON.parse(st);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {invalid: true};
  } catch (e) { return {invalid: true, error: reasonText(e)}; }
}
function status(cfg) {
  const p = pathsFor(cfg);
  const service = inspectService(p);
  const state = readState(p);
  const result = {...service, recent: state, logPath: p.log, ...(p.platform === 'linux' && readFile(p.marker) === null ? {installed: false} : {})};
  delete result.contents;
  delete result.wrapper;
  if (cfg.json) process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  else {
    process.stdout.write(`自动同步：${result.installed ? '已安装' : '未安装'}（${result.service}）\n`);
    if (result.path) process.stdout.write(`任务文件：${result.path}\n`);
    if (state) process.stdout.write(`最近同步：${state.time ?? '未知'} · ${state.result ?? '未知'}${state.reason ? ` · ${state.reason}` : ''}\n`);
    else process.stdout.write('最近同步：暂无记录\n');
  }
  return result;
}

export function main(argv) {
  let cfg;
  try {
    cfg = parseArgs(argv);
    if (cfg.help) { process.stdout.write(USAGE + '\n'); return 0; }
    if (cfg.command === 'sync') return sync(cfg) ? 0 : 1;
    const result = cfg.command === 'status' ? status(cfg) : installOrRemove(cfg, cfg.command === 'install');
    if (cfg.command !== 'status') process.stdout.write(JSON.stringify(result) + '\n');
    return 0;
  } catch (e) {
    process.stderr.write(`${NAME}: ${reasonText(e)}${e instanceof UsageError ? `\n\n${USAGE}` : ''}\n`);
    return 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(SCRIPT)) process.exitCode = main(process.argv.slice(2));
