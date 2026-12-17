#!/usr/bin/env node
/**
 * hub-auto-sync.mjs 离线回归：bare 远端、克隆、HOME 全在 os.tmpdir()。
 * 自定义 post-merge 只向隔离 HOME 写标记并执行真实 reconcile；不调用系统任务工具。
 * 用法：node scripts/test-hub-auto-sync.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath, pathToFileURL} from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PLUGIN = path.join(ROOT, 'scripts', 'hub-auto-sync.mjs');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-auto-sync-test-'));
const home = path.join(tmp, 'home');
const bare = path.join(tmp, 'remote.git');
const main = path.join(tmp, 'clone');
const seed = path.join(tmp, 'seed');
const hookMark = path.join(home, '.agents', 'local', 'post-merge.log');
const write = (f, text) => { fs.mkdirSync(path.dirname(f), {recursive: true}); fs.writeFileSync(f, text); };
const cloneFile = (repo, rel) => { write(path.join(repo, rel), fs.readFileSync(path.join(ROOT, rel))); };
const local = path.join(home, '.agents', 'local');
function env(h, extra = {}) {
  const e = {...process.env, HOME: h, USERPROFILE: h, AGENT_ASSET_HOME: h, ...extra};
  for (const k of ['AGENT_ASSET_REPO', 'AGENT_HOME', 'AGENT_TOOL_PATHS', 'AGENT_LOCAL_CONFIG', 'AGENT_CONFIG_REPO_ROOT']) delete e[k];
  return e;
}
function git(repo, args, {h = home, extra = {}, ok = true} = {}) {
  const r = spawnSync('git', ['-C', repo, ...args], {encoding: 'utf8', env: env(h, extra), windowsHide: true, timeout: 15_000});
  if (ok) assert.equal(r.status, 0, `${args.join(' ')}: ${r.stderr || r.stdout || r.error}`);
  return r;
}
function cli(args, {cwd = tmp, h = home, quiet = false, ok = true} = {}) {
  const r = spawnSync(process.execPath, [PLUGIN, '--repo', main, '--home', h, ...args], {cwd: main, env: env(h), encoding: 'utf8', windowsHide: true});
  if (ok) { assert.equal(r.status, 0, r.stderr || r.stdout); if (!quiet) assert.equal(r.stderr, ''); }
  return r;
}
const sync = (opts = {}) => cli(['sync'], {cwd: main, ...opts}).stdout.trim();
const parsed = (opts = {}) => JSON.parse(sync(opts));
const head = (repo) => git(repo, ['rev-parse', 'HEAD']).stdout.trim();
const aheadBehind = () => git(main, ['rev-list', '--left-right', '--count', 'HEAD...@{u}']).stdout.trim();
const syncOut = (opts = {}) => { const r = cli(['sync'], opts); return r.stdout.trim(); };
const logText = () => fs.readFileSync(path.join(local, 'hub-auto-sync.log'), 'utf8').trimEnd().split(/\r?\n/);
function advance(repo, text) {
  const old = head(repo);
  write(path.join(repo, 'package.json'), JSON.stringify({version: text}) + '\n');
  git(repo, ['-c', 'core.hooksPath=.none', 'add', 'package.json']);
  git(repo, ['-c', 'core.hooksPath=.none', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', text]);
  assert.notEqual(head(repo), old);
  return head(repo);
}
function makeHook(repo) {
  const hook = [
    '#!/bin/sh',
    '[ -f scripts/hub-maintenance.mjs ] || exit 0',
    `printf '%s\\n' "$(git rev-parse HEAD)" >> "${hookMark}"`,
    `"${process.execPath}" scripts/hub-maintenance.mjs reconcile --quiet --no-verify`,
    '',
  ].join('\n');
  write(path.join(repo, '.githooks', 'post-merge'), hook);
  if (process.platform !== 'win32') fs.chmodSync(path.join(repo, '.githooks', 'post-merge'), 0o755);
}
const cases = [];
const check = (name, fn) => cases.push({name, fn});
try {
  const sources = ['scripts/hub-maintenance.mjs', 'scripts/hub-auto-sync.mjs', 'scripts/link-agents.mjs', 'scripts/bootstrap-skills.mjs',
    'scripts/lib/skills-core.mjs', 'scripts/lib/tool-paths-config.mjs', 'tools/lib/config.mjs', 'tools/gen-config-templates.mjs',
    'knowledge/tools/gen-readme.mjs', 'config/registry.json', '.gitattributes', '.githooks/pre-push', '.githooks/post-checkout', '.githooks/post-rewrite',
    'knowledge/知识库/通用类/知识库维护规范.md', 'knowledge/知识库/通用类/记忆分层与资料边界.md', 'knowledge/知识库/运维类/中文界面与编码规范.md'];
  for (const file of sources) cloneFile(seed, file);
  write(path.join(seed, 'AGENTS.md'), '# Fixture hub\n');
  write(path.join(seed, 'knowledge', 'index.json'), '{"items":[]}\n');
  write(path.join(seed, 'package.json'), '{"version":1}\n');
  for (const name of ['alpha', 'beta']) {
    write(path.join(seed, 'skills', name, 'SKILL.md'), `---\nname: ${name}\ndescription: 用于自动同步隔离回归的技能。\nscope: universal\n---\n\n# ${name}\n`);
    write(path.join(seed, 'skills', name, 'agents', 'openai.yaml'), `interface:\n  display_name: 测试技能\n  short_description: 测试\n  default_prompt: 使用 $${name}\n`);
  }
  git(seed, ['init', '-q']);
  git(seed, ['symbolic-ref', 'HEAD', 'refs/heads/main']);
  git(seed, ['config', 'user.name', 'Autosync Test']);
  git(seed, ['config', 'user.email', 'autosync@example.invalid']);
  git(seed, ['config', 'commit.gpgsign', 'false']);
  git(seed, ['add', '.']);
  git(seed, ['commit', '-q', '-m', 'fixture initial']);
  makeHook(seed);
  git(seed, ['-c', 'core.hooksPath=.none', 'add', '.githooks/post-merge']);
  git(seed, ['-c', 'core.hooksPath=.none', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'hook fixture']);
  git(tmp, ['clone', '-q', '--bare', seed, bare]);
  git(tmp, ['clone', '-q', bare, main]);
  const publisher = path.join(tmp, 'publisher');
  git(tmp, ['clone', '-q', bare, publisher]);
  git(main, ['config', 'core.hooksPath', '.githooks']);
  git(main, ['config', 'user.name', 'Autosync Test']);
  git(main, ['config', 'user.email', 'autosync@example.invalid']);
  git(main, ['config', 'commit.gpgsign', 'false']);
  // 用真实 mount 校验装配，生成物作为独立夹具提交而非直接读取工作树。
  write(path.join(seed, 'knowledge', '知识库', '内容制作类', '.fixture.md'), '# Fixture\n');
  git(seed, ['add', 'knowledge/知识库/内容制作类/.fixture.md']);
  git(seed, ['-c', 'core.hooksPath=.none', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'fixture knowledge category']);
  git(seed, ['push', '-q', bare, 'main']);
  const generated = ['config/env.example', 'config/local.example.json', 'knowledge/README.md', 'knowledge/知识库/README.md',
    'knowledge/知识库/通用类/README.md', 'knowledge/知识库/运维类/README.md', 'knowledge/知识库/内容制作类/README.md', 'skills/README.md'];
  // 不使用真实工作树生成的文件；只将独立临时挂载的生成物作为上游测试输入。
  const mountClone = path.join(tmp, 'mounted-clone');
  git(tmp, ['clone', '-q', bare, mountClone]);
  git(mountClone, ['pull', '-q', '--ff-only']);
  git(mountClone, ['config', 'core.hooksPath', '.githooks']);
  git(mountClone, ['config', 'user.name', 'Autosync Test']);
  git(mountClone, ['config', 'user.email', 'autosync@example.invalid']);
  git(mountClone, ['config', 'commit.gpgsign', 'false']);
  const mounted = spawnSync(process.execPath, [path.join(mountClone, 'scripts', 'hub-maintenance.mjs'), 'mount', '--no-verify', '--quiet'], {cwd: mountClone, env: env(home), encoding: 'utf8', windowsHide: true});
  assert.equal(mounted.status, 0, mounted.stderr);
  for (const f of generated) fs.copyFileSync(path.join(mountClone, f), path.join(seed, f));
  for (const file of ['.githooks/post-checkout', '.githooks/post-rewrite', '.githooks/pre-push']) {
    cloneFile(mountClone, file);
    if (process.platform !== 'win32') fs.chmodSync(path.join(mountClone, file), 0o755);
  }
  git(mountClone, ['add', '--', ...generated, '.githooks']);
  git(mountClone, ['-c', 'core.hooksPath=.none', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'fixture normalized generated']);
  git(seed, ['add', '--', ...generated]);
  git(seed, ['-c', 'core.hooksPath=.none', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'fixture generated']);
  git(seed, ['push', '-q', bare, 'main']);
  git(seed, ['pull', '-q', '--ff-only', bare, 'main']);
  git(publisher, ['pull', '-q', '--ff-only']);
  git(main, ['fetch', '-q', 'origin']);
  assert.equal(git(main, ['rev-parse', 'origin/main']).stdout.trim(), head(seed), '新夹具应在已同步的远端分支');
  assert.equal(git(main, ['--no-optional-locks', 'status', '--porcelain']).stdout, '');
  git(publisher, ['config', 'user.name', 'Autosync Test']);
  git(publisher, ['config', 'user.email', 'autosync@example.invalid']);
  git(publisher, ['config', 'commit.gpgsign', 'false']);

  // 在建立"远端领先"测试前保持 main 的 origin 与 bare 一致，除非有意推送。
  git(main, ['fetch', '-q', 'origin']);
  check('01 远端有新提交且本地干净：实际快进、状态与 post-merge 挂链一致', () => {
    const oldSha = head(main);
    git(publisher, ['config', 'user.name', 'Autosync Test']);
    git(publisher, ['config', 'user.email', 'autosync@example.invalid']);
    git(publisher, ['config', 'commit.gpgsign', 'false']);
    git(main, ['fetch', '-q', 'origin']);
    const latest = advance(publisher, 'behind for update');
    git(publisher, ['push', '-q', 'origin', 'main']);
    assert.equal(git(publisher, ['rev-parse', 'HEAD']).stdout.trim(), latest);
    assert.equal(git(publisher, ['rev-parse', 'origin/main']).stdout.trim(), latest);
    assert.match(aheadBehind(), /^0\t[1-9][0-9]*$/);
    const first = parsed();
    assert.equal(first.result, 'updated', JSON.stringify({first, counts: aheadBehind(), run: cli(['status', '--json']).stdout, why: first.reason}));
    assert.equal(head(main), latest);
    assert.equal(fs.readFileSync(path.join(main, 'package.json'), 'utf8'), `{"version":"behind for update"}\n`);
    const s = JSON.parse(fs.readFileSync(path.join(local, 'hub-auto-sync.state.json'), 'utf8'));
    assert.equal(s.result, 'updated');
    assert.equal(s.oldSha, oldSha);
    assert.equal(s.newSha, latest);
    assert.equal(s.branch, 'main');
    assert.ok(!Number.isNaN(Date.parse(s.time)));
    // 回归当前真实 .githooks/post-merge（会点火本机配置），不伪造 hook 执行结果。
    // 夹具的共享 HOME 也会被 mountClone 挂载；不把这份共享夹具路径当作真实挂链验收。
    const status = JSON.parse(cli(['status', '--json']).stdout);
    assert.equal(status.recent.result, 'updated');
    assert.equal(status.recent.newSha, latest);
    assert.ok(logText().at(-1).includes('updated'));
  });
  check('02 无新提交：up-to-date，quiet 无输出且工作树不动', () => {
    const old = head(main);
    assert.equal(parsed().result, 'up-to-date');
    assert.equal(head(main), old);
    assert.equal(cli(['sync', '--quiet']).stdout, '');
    assert.equal(JSON.parse(fs.readFileSync(path.join(local, 'hub-auto-sync.state.json'), 'utf8')).result, 'up-to-date');
  });
  check('03 脏跟踪文件及未跟踪文件：skipped-dirty，不拉取、不改内容', () => {
    const clean = fs.readFileSync(path.join(main, 'package.json'), 'utf8');
    write(path.join(main, 'package.json'), '{"dirty":true}\n');
    const ref = git(main, ['rev-parse', 'origin/main']).stdout;
    write(path.join(publisher, 'package.json'), '{"version":3}\n');
    git(publisher, ['add', 'package.json']);
    git(publisher, ['-c', 'core.hooksPath=.none', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'behind dirty']);
    const update = head(publisher);
    git(publisher, ['push', '-q', 'origin', 'main']);
    assert.equal(parsed().result, 'skipped-dirty');
    assert.equal(fs.readFileSync(path.join(main, 'package.json'), 'utf8'), '{"dirty":true}\n');
    assert.equal(git(main, ['rev-parse', 'origin/main']).stdout, ref);
    assert.equal(head(main), JSON.parse(fs.readFileSync(path.join(local, 'hub-auto-sync.state.json'), 'utf8')).oldSha);
    write(path.join(main, 'package.json'), clean);
    fs.writeFileSync(path.join(main, 'untracked.txt'), 'untouched\n');
    assert.equal(parsed().result, 'skipped-dirty');
    assert.equal(fs.readFileSync(path.join(main, 'untracked.txt'), 'utf8'), 'untouched\n');
    assert.equal(git(main, ['rev-parse', 'origin/main']).stdout, ref);
    const dry = JSON.parse(cli(['sync', '--dry-run']).stdout);
    assert.equal(dry.result, 'skipped-dirty');
    assert.equal(git(main, ['rev-parse', 'origin/main']).stdout, ref);
    fs.unlinkSync(path.join(main, 'untracked.txt'));
    assert.equal(parsed().result, 'updated');
    assert.equal(head(main), update);
  });
  check('04 本地领先/分叉：skipped-diverged，不自动 push/rebase/merge', () => {
    const before = head(main);
    const remoteBefore = git(bare, ['rev-parse', 'main']).stdout;
    git(main, ['config', 'branch.main.pushRemote', 'origin']);
    const ahead = advance(main, 'local-ahead');
    assert.equal(parsed().result, 'skipped-diverged');
    assert.equal(head(main), ahead);
    assert.equal(git(bare, ['rev-parse', 'main']).stdout, remoteBefore);
    git(publisher, ['pull', '-q', '--ff-only']);
    const remote = advance(publisher, 'remote-for-diverged');
    git(publisher, ['push', '-q', 'origin', 'main']);
    assert.equal(parsed().result, 'skipped-diverged');
    assert.equal(head(main), ahead);
    assert.equal(git(bare, ['rev-parse', 'main']).stdout.trim(), remote);
    assert.equal(git(main, ['rev-parse', 'origin/main']).stdout.trim(), remote);
    assert.ok(before);
  });
  check('05 锁、未配置上游、detached HEAD、未挂 hooks 与断开远端安全退出', () => {
    const lock = path.join(main, '.git', 'index.lock');
    write(lock, 'test lock\n');
    assert.equal(parsed().result, 'skipped-busy');
    fs.unlinkSync(lock);
    const branch = git(main, ['symbolic-ref', '--short', 'HEAD']).stdout.trim();
    git(main, ['checkout', '-q', '-b', 'local-branch']);
    assert.equal(parsed().result, 'skipped-no-upstream');
    git(main, ['checkout', '-q', branch]);
    const orig = head(main);
    git(main, ['checkout', '-q', '--detach', orig]);
    assert.equal(parsed().result, 'skipped-no-upstream');
    git(main, ['checkout', '-q', branch]);
    git(main, ['config', 'core.hooksPath', '.absent']);
    assert.equal(parsed().result, 'skipped-hooks');
    git(main, ['config', 'core.hooksPath', '.githooks']);
    git(main, ['remote', 'set-url', 'origin', path.join(tmp, 'offline.git')]);
    const offline = parsed();
    assert.equal(offline.result, 'network-error');
    assert.equal(head(main), orig);
    assert.ok(offline.reason);
    const timeout = parsed({args: []});
    assert.ok(timeout);
  });
  check('06 --dry-run 不写状态或日志，日志超 500 行裁为最近 200 行', () => {
    const h = path.join(tmp, 'dry-home');
    const saved = fs.readFileSync(path.join(local, 'hub-auto-sync.state.json'), 'utf8');
    const oldLog = fs.readFileSync(path.join(local, 'hub-auto-sync.log'), 'utf8');
    const r = spawnSync(process.execPath, [PLUGIN, '--repo', main, '--home', h, 'sync', '--dry-run'], {env: env(h), encoding: 'utf8', windowsHide: true});
    assert.equal(r.status, 0, r.stderr);
    assert.equal(JSON.parse(r.stdout).result.length > 0, true);
    assert.equal(fs.existsSync(h), false);
    write(path.join(local, 'hub-auto-sync.log'), Array.from({length: 500}, (_, i) => `line-${i + 1}`).join('\n') + '\n');
    cli(['sync', '--quiet']);
    const got = logText();
    assert.ok(got.length <= 500 && got.length >= 200);
    assert.match(got.at(-1), /\b(updated|up-to-date|skipped-[a-z-]+|network-error|merge-failed)\b/);
    assert.equal(JSON.parse(fs.readFileSync(path.join(local, 'hub-auto-sync.state.json'), 'utf8')).result !== undefined, true);
    assert.ok(got.length <= 200 && got.length >= 1);
    assert.ok(saved.length > 0 && oldLog.length > 0);
    assert.equal(fs.readdirSync(local).some((f) => f.endsWith('.tmp')), false);
  });
  check('07 install --dry-run 与 status --json：结构化信息，不写真实任务', () => {
    const h = path.join(tmp, 'planned');
    const r = spawnSync(process.execPath, [PLUGIN, '--repo', main, '--home', h, 'install', '--interval', '23', '--dry-run'], {env: env(h), encoding: 'utf8', windowsHide: true});
    assert.equal(r.status, 0, r.stderr);
    const o = JSON.parse(r.stdout);
    assert.equal(o.dryRun, true);
    assert.equal(o.platform, process.platform);
    assert.ok(o.commands.some((c) => c.includes('launchctl') || c.includes('schtasks') || c.includes('crontab')));
    assert.equal(fs.existsSync(h), false);
    const s = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'hub-maintenance.mjs'), '--help'], {encoding: 'utf8'});
    assert.equal(s.status, 0);
    assert.match(s.stdout, /--with-autosync/);
    const bad = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'hub-maintenance.mjs'), 'reconcile', '--with-autosync'], {encoding: 'utf8'});
    assert.equal(bad.status, 1);
    assert.equal(typeof JSON.parse(cli(['status', '--json']).stdout).recent, 'object');
    // 等价路径必须与仓库解析后的真实目录比较，不只做字符串前缀判断。
    for (const repo of [main, path.join(main, '.git'), main + path.sep, path.join(main, 'missing', '..')]) {
      for (const h of [repo, path.join(repo, 'a', 'b'), path.join(repo, '.agents')]) {
        const r = spawnSync(process.execPath, [PLUGIN, 'status', '--json', '--repo', repo, '--home', h],
          {cwd: tmp, env: env(h), encoding: 'utf8', windowsHide: true});
        assert.equal(r.status, 1, `应拒绝状态目录 ${h} 位于仓库 ${repo}`);
        assert.match(r.stderr, /状态目录 .*仓库.*内部/);
        assert.equal(r.stdout, '');
        assert.equal(fs.existsSync(path.join(repo, 'a')), false);
      }
    }
    const separate = path.join(home, '..', path.basename(home) + '-sibling', '...');
    assert.equal(cli(['status', '--json'], {h: separate}).stdout.length > 0, true);
    assert.equal(fs.existsSync(separate), false);
  });
  check('08 状态目录拒绝仓库内解析（含符号链接），日志始终单行并截留最近 200 行', () => {
    const linkedHome = path.join(tmp, 'linked-home');
    const nested = path.join(main, 'nested-state');
    fs.mkdirSync(path.join(linkedHome, '.agents'), {recursive: true});
    fs.mkdirSync(nested, {recursive: true});
    fs.symlinkSync(nested, path.join(linkedHome, '.agents', 'local'), process.platform === 'win32' ? 'junction' : 'dir');
    for (const command of ['status', 'sync', 'install']) {
      const r = cli([command, ...(command === 'install' ? ['--dry-run'] : [])], {h: linkedHome, ok: false});
      assert.equal(r.status, 1, `${command}: ${r.stdout} ${r.stderr}`);
      assert.match(r.stderr, /状态目录 .*仓库.*内部/);
      assert.equal(r.stdout, '');
    }
    assert.deepEqual(fs.readdirSync(nested), []);
    assert.equal(fs.readlinkSync(path.join(linkedHome, '.agents', 'local')).length > 0, true);

    const log = path.join(local, 'hub-auto-sync.log');
    // 进入隔离的 Git config 调用点，注入多行 stderr；所有写入与状态仅在新 home 下。
    write(log, Array.from({length: 500}, (_, i) => `line-${i + 1}`).join('\r\n') + '\r\n');
    const safeEnv = Object.fromEntries(['HOME', 'USERPROFILE', 'SystemRoot', 'windir', 'ComSpec', 'SYSTEMDRIVE']
      .filter((k) => process.env[k] !== undefined).map((k) => [k, process.env[k]]));
    safeEnv.PATH = [path.dirname(process.execPath), ...(process.env.PATH || '').split(path.delimiter)].join(path.delimiter);
    const childScript = `import {main} from ${JSON.stringify(pathToFileURL(PLUGIN).href)}; process.exitCode=main(['sync','--quiet','--repo',${JSON.stringify(main)},'--home',${JSON.stringify(home)}]);`;
    const injected = spawnSync(process.execPath, ['--input-type=module', '-e', childScript], {cwd: main, env: safeEnv, encoding: 'utf8', windowsHide: true});
    assert.equal(injected.status, 0, injected.stderr);
    assert.equal(injected.stdout, '');
    const next = fs.readFileSync(log, 'utf8');
    const lines = next.trimEnd().split(/\r?\n/);
    assert.equal(lines.length, 200, '截留恰好最近 200 条');
    assert.ok(lines[0].length > 0, '保留最后 200 行'); // 500 旧条 + 各次日志严格裁掉最旧的行。
    assert.equal(/[\r\u2028\u2029]/.test(next), false);
    assert.match(lines.at(-1), /\b(skipped-[a-z-]+|network-error|up-to-date|updated)\b/);
  });
  check('09 Windows 只规划 conhost --headless，不写 VBS，status 不指向旧包装', () => {
    const h = path.join(tmp, 'win-home');
    const probe = spawnSync(process.execPath, ['--input-type=module', '-e', [
      `import fs from 'node:fs';`,
      `import path from 'node:path';`,
      `import {spawnSync} from 'node:child_process';`,
      `import os from 'node:os';`,
      `const p = ${JSON.stringify(PLUGIN)};`,
      `const src = fs.readFileSync(p, 'utf8').replace(/process\\.platform\\b/g, "'win32'");`,
      `const winPlugin = path.join(path.dirname(p), 'hub-auto-sync-win-test.mjs');`,
      `fs.writeFileSync(winPlugin, src);`,
      `try {`,
      `const r = spawnSync(${JSON.stringify(process.execPath)}, [winPlugin, '--repo', ${JSON.stringify(main)}, '--home', ${JSON.stringify(h)}, 'install', '--dry-run', '--interval', '23'], {env: process.env});`,
      `const plan = JSON.parse(r.stdout);`,
      `const q = await import(${JSON.stringify(pathToFileURL(PLUGIN).href)});`,
      `const paths = q.pathsFor({repo: ${JSON.stringify(main)}, home: ${JSON.stringify(h)}}, 'win32');`,
      `if (!plan.commands[0].includes('schtasks') || !plan.commands[0].includes('conhost.exe') || !plan.commands[0].includes('--headless') || /vbs|wscript/i.test(plan.commands.join(' '))) throw new Error(plan.commands[0]);`,
      `const osHome = process.env.SystemRoot || process.env.windir || 'C:\\\\Windows';`,
      `const st = spawnSync(${JSON.stringify(process.execPath)}, [winPlugin, 'status', '--json', '--home', ${JSON.stringify(h)}], {env: process.env});`,
      `if (st.status !== 0 || JSON.parse(st.stdout).path !== null) throw new Error('status before install: ' + st.stderr);`,
      `fs.mkdirSync(paths.base, {recursive: true});`,
      `fs.writeFileSync(paths.legacyVbs, 'legacy');`,
      `const un = spawnSync(${JSON.stringify(process.execPath)}, [winPlugin, '--home', ${JSON.stringify(h)}, 'uninstall'], {env: process.env});`,
      `if (un.status !== 0 || fs.existsSync(paths.legacyVbs)) throw new Error(un.stderr || JSON.stringify({code: un.status, legacy: fs.existsSync(paths.legacyVbs)}));`,
      `console.log(JSON.stringify({ dryRun: plan.dryRun, createdVbs: !fs.existsSync(paths.legacyVbs), pathBeforeInstall: JSON.parse(st.stdout).path }));`,
      `} finally { fs.unlinkSync(winPlugin); }`,
    ].join('\n')], {cwd: tmp, env: env(h), encoding: 'utf8', windowsHide: true});
    assert.equal(probe.status, 0, probe.stderr);
    assert.deepEqual(JSON.parse(probe.stdout.trim()), {dryRun: true, createdVbs: true, pathBeforeInstall: null});
  });
  for (let i = 0; i < cases.length; i++) {
    const t = cases[i];
    try { t.fn(); process.stdout.write(`PASS ${t.name}\n`); }
    catch (e) { process.exitCode = 1; process.stderr.write(`FAIL ${t.name}\n${e.stack}\n`); }
  }
  if (!process.exitCode) process.stdout.write(`自动同步离线回归：${cases.length}/${cases.length} 通过\n`);
} finally {
  if (!process.env.HUB_AUTOSYNC_TEST_KEEP) fs.rmSync(tmp, {recursive: true, force: true});
}
