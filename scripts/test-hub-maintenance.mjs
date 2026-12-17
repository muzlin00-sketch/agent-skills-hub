#!/usr/bin/env node
/**
 * test-hub-maintenance.mjs —— hub-maintenance.mjs 的隔离回归。
 *
 * 所有 fixture 建在 os.tmpdir() 下，通过 AGENT_ASSET_HOME / AGENT_ASSET_REPO 隔离，
 * 不触碰真实 home、真实技能容器或真实仓库状态；跑完清理临时目录。
 *
 * 用法：node scripts/test-hub-maintenance.mjs
 * 退出码：0 全部通过；1 有用例失败。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const REAL_REPO = path.resolve(here, '..');
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-maintenance-test-'));
const results = [];
let passed = 0;
let failed = 0;

function check(name, cond, detail = '') {
  if (cond) {
    passed++;
    results.push({name, ok: true});
    process.stdout.write(`PASS  ${name}\n`);
  } else {
    failed++;
    results.push({name, ok: false, detail});
    process.stdout.write(`FAIL  ${name}${detail ? `\n        ${detail}` : ''}\n`);
  }
}

function writeFileEnsured(file, content) {
  fs.mkdirSync(path.dirname(file), {recursive: true});
  fs.writeFileSync(file, content);
}

function copyRepoFile(repo, rel) {
  const src = path.join(REAL_REPO, rel);
  const dst = path.join(repo, rel);
  fs.mkdirSync(path.dirname(dst), {recursive: true});
  fs.copyFileSync(src, dst);
}

function makeSkill(dir, name, description = `测试技能 ${name} 的描述。`) {
  writeFileEnsured(
    path.join(dir, name, 'SKILL.md'),
    `---\nname: ${name}\ndescription: ${description}\nscope: universal\n---\n\n# ${name}\n`
  );
  writeFileEnsured(
    path.join(dir, name, 'agents', 'openai.yaml'),
    `interface:\n  display_name: "测试${name}"\n  short_description: "测试技能"\n  default_prompt: "使用 $${name} 做测试"\n`
  );
}

function makeFixture(prefix = 'fixture-') {
  const dir = fs.mkdtempSync(path.join(tmpRoot, prefix));
  const repo = path.join(dir, 'repo');
  const home = path.join(dir, 'home');
  for (const rel of [
    'scripts/hub-maintenance.mjs',
    'scripts/link-agents.mjs',
    'scripts/bootstrap-skills.mjs',
    'scripts/lib/skills-core.mjs',
    'scripts/lib/tool-paths-config.mjs',
    'tools/lib/config.mjs',
    'tools/gen-config-templates.mjs',
    'knowledge/tools/gen-readme.mjs',
    'config/registry.json',
    '.gitattributes',
    '.githooks/pre-push',
    '.githooks/post-merge',
    '.githooks/post-checkout',
    '.githooks/post-rewrite',
  ]) copyRepoFile(repo, rel);
  writeFileEnsured(path.join(repo, 'AGENTS.md'), '# 测试用全局准则\n');
  writeFileEnsured(path.join(repo, 'knowledge', 'index.json'), JSON.stringify({items: []}) + '\n');
  makeSkill(path.join(repo, 'skills'), 'alpha');
  makeSkill(path.join(repo, 'skills'), 'beta');
  fs.mkdirSync(path.join(home, '.agents', 'skills'), {recursive: true});
  fs.mkdirSync(path.join(home, '.codex', 'skills'), {recursive: true});
  writeFileEnsured(
    path.join(home, '.agents', 'config', 'local.json'),
    JSON.stringify({paths: {'asset-repo': repo}}, null, 2) + '\n'
  );
  const gitInit = spawnSync('git', ['init', '-q'], {cwd: repo, encoding: 'utf8', windowsHide: true});
  return {dir, repo, home, gitOk: gitInit.status === 0};
}

function cleanEnv(fx, extra = {}) {
  const env = {...process.env};
  for (const key of [
    'AGENT_ASSET_REPO',
    'AGENT_ASSET_HOME',
    'AGENT_SKILLS_CONTAINER',
    'AGENT_TOOL_PATHS',
    'AGENT_LOCAL_CONFIG',
    'AGENT_HOME',
    'AGENT_CONFIG_REPO_ROOT',
  ]) delete env[key];
  env.HOME = fx.home;
  env.USERPROFILE = fx.home;
  env.AGENT_ASSET_HOME = fx.home;
  env.AGENT_ASSET_REPO = fx.repo;
  return {...env, ...extra};
}

function run(fx, args, opts = {}) {
  const r = spawnSync(process.execPath, [path.join(fx.repo, 'scripts', 'hub-maintenance.mjs'), ...args], {
    cwd: opts.cwd || fx.repo,
    env: cleanEnv(fx, opts.env),
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
  });
  return {code: r.status, out: r.stdout || '', err: r.stderr || ''};
}

function git(fx, args) {
  // git 会执行 fixture 里的 post-checkout 钩子；必须带隔离 home/repo 环境，
  // 否则钩子里的 hub-maintenance 会读到真实 home（曾把测试夹具挂到真实容器）。
  const r = spawnSync('git', ['-C', fx.repo, ...args], {
    encoding: 'utf8',
    env: cleanEnv(fx),
    windowsHide: true,
  });
  return {code: r.status, out: (r.stdout || '').trim(), err: (r.stderr || '').trim()};
}

function isLinkTo(entry, target) {
  try {
    // 目录链接在 Windows 上可能是 junction；lstat 的 isSymbolicLink() 在部分
    // Node/runner 组合上并不为 junction 返回 true。这里改用解析后的真实路径判定：
    // 只有链接/junction 才能让 entry 解析到另一个目录 target，实体副本不会通过。
    const actual = path.resolve(fs.realpathSync(entry)).toLowerCase();
    const expected = path.resolve(fs.realpathSync(target)).toLowerCase();
    if (actual !== expected && process.env.DEBUG_LINK) {
      let lstat = '';
      try { const st = fs.lstatSync(entry); lstat = `isSymlink=${st.isSymbolicLink()} isDir=${st.isDirectory()}`; } catch (e) { lstat = `lstat_error=${e.code || e.message}`; }
      let readlink = '';
      try { readlink = fs.readlinkSync(entry); } catch (e) { readlink = `readlink_error=${e.code || e.message}`; }
      process.stdout.write(`[isLinkTo] mismatch entry=${entry} target=${target} actual=${actual} expected=${expected} ${lstat} readlink=${readlink}\n`);
    }
    return actual === expected;
  } catch (e) {
    if (process.env.DEBUG_LINK) process.stdout.write(`[isLinkTo] error entry=${entry} target=${target} error=${e.code || e.message}\n`);
    return false;
  }
}

function listExists(p) {
  try {
    fs.lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

function test(id, name, fn) {
  try {
    fn();
  } catch (e) {
    check(`${id} ${name}`, false, e.stack || e.message);
  }
}

try {
  const fxHelp = makeFixture('help-');
  test('01', 'CLI 帮助与参数错误处理', () => {
    const help = run(fxHelp, ['--help']);
    check('01.1 --help 退出 0 并列出全部子命令', help.code === 0 && help.out.includes('mount') && help.out.includes('register-external'));
    const unknown = run(fxHelp, ['bogus']);
    check('01.2 未知子命令退出 1 且提示用法', unknown.code === 1 && unknown.err.includes('未知子命令'));
    const missingPath = run(fxHelp, ['register-external', 'foo']);
    check('01.3 register-external 缺 --path 退出 1', missingPath.code === 1 && missingPath.err.includes('--path'));
    const extra = run(fxHelp, ['reconcile', 'extra']);
    check('01.4 多余位置参数退出 1', extra.code === 1);
    const badFlag = run(fxHelp, ['reconcile', '--bogus']);
    check('01.5 未知参数退出 1', badFlag.code === 1 && badFlag.err.includes('未知参数'));
    const pathOnMount = run(fxHelp, ['mount', '--path', 'x']);
    check('01.6 --path 仅允许 register-external', pathOnMount.code === 1 && pathOnMount.err.includes('只用于 register-external'));
  });

  const fxReconcile = makeFixture('reconcile-');
  test('02', 'reconcile 首次收敛与幂等', () => {
    const master = path.join(fxReconcile.home, '.agents', 'skills');
    const view = path.join(fxReconcile.home, '.codex', 'skills');
    const first = run(fxReconcile, ['reconcile', '--quiet', '--no-verify']);
    check('02.1 reconcile --quiet --no-verify 退出 0', first.code === 0, `code=${first.code} err=${first.err}`);
    check('02.2 技能总库与 Codex 视图均建链',
      isLinkTo(path.join(master, 'alpha'), path.join(fxReconcile.repo, 'skills', 'alpha')) &&
      isLinkTo(path.join(view, 'beta'), path.join(fxReconcile.repo, 'skills', 'beta')));
    const readmePath = path.join(fxReconcile.repo, 'skills', 'README.md');
    const readme = fs.existsSync(readmePath) ? fs.readFileSync(readmePath, 'utf8') : '';
    check('02.3 技能 README 已生成并含 2 个技能', readme.includes('共 2 项') && readme.includes('alpha') && readme.includes('beta'));
    check('02.4 知识 README 与配置模板已生成',
      fs.existsSync(path.join(fxReconcile.repo, 'knowledge', 'README.md')) &&
      fs.existsSync(path.join(fxReconcile.repo, 'config', 'local.example.json')) &&
      fs.existsSync(path.join(fxReconcile.repo, 'config', 'env.example')));
    const second = run(fxReconcile, ['reconcile', '--quiet', '--no-verify']);
    check('02.5 重复 reconcile 仍退出 0', second.code === 0, `code=${second.code} err=${second.err}`);
    check('02.6 重复 reconcile 不改写生成物', fs.readFileSync(readmePath, 'utf8') === readme);
  });

  test('03', '新增/修改/删除技能与描述后自动同步链接和 README', () => {
    const skillsDir = path.join(fxReconcile.repo, 'skills');
    const master = path.join(fxReconcile.home, '.agents', 'skills');
    const view = path.join(fxReconcile.home, '.codex', 'skills');
    const readmePath = path.join(skillsDir, 'README.md');
    makeSkill(skillsDir, 'gamma', '新增技能 gamma 的初始描述。');
    const add = run(fxReconcile, ['reconcile', '--quiet', '--no-verify']);
    check('03.1 新增技能后 reconcile 退出 0', add.code === 0, `code=${add.code} err=${add.err}`);
    check('03.2 新技能自动建链到总库与 Codex 视图',
      isLinkTo(path.join(master, 'gamma'), path.join(skillsDir, 'gamma')) &&
      isLinkTo(path.join(view, 'gamma'), path.join(skillsDir, 'gamma')));
    let readme = fs.readFileSync(readmePath, 'utf8');
    check('03.3 README 自动收录新技能并更新计数', readme.includes('gamma') && readme.includes('共 3 项'));

    makeSkill(skillsDir, 'gamma', '更新后的 gamma 描述。');
    const mod = run(fxReconcile, ['reconcile', '--quiet', '--no-verify']);
    check('03.4 修改技能描述后 reconcile 退出 0', mod.code === 0, `code=${mod.code} err=${mod.err}`);
    readme = fs.readFileSync(readmePath, 'utf8');
    check('03.5 README 自动反映描述修改', readme.includes('更新后的 gamma 描述。') && !readme.includes('新增技能 gamma 的初始描述。'));

    fs.rmSync(path.join(skillsDir, 'beta'), {recursive: true, force: true});
    const del = run(fxReconcile, ['reconcile', '--quiet', '--no-verify']);
    check('03.6 删除技能后 reconcile 退出 0', del.code === 0, `code=${del.code} err=${del.err}`);
    const masterBeta = listExists(path.join(master, 'beta'));
    const viewBeta = listExists(path.join(view, 'beta'));
    check('03.7 删除技能后悬空链接被自动摘除', !masterBeta && !viewBeta, `master=${masterBeta} view=${viewBeta}`);
    readme = fs.readFileSync(readmePath, 'utf8');
    check('03.8 README 自动移除已删除技能并更新计数', !readme.includes('beta') && readme.includes('共 2 项'));
  });

  const fxMount = makeFixture('mount-');
  test('04', 'mount 安装 hooks、拒绝覆盖自定义 hooksPath 且幂等', () => {
    if (!fxMount.gitOk) {
      check('04.0 需要 git 初始化 fixture', false, 'git init 失败');
      return;
    }
    check('04.1 .githooks 三个自动钩子文件存在',
      ['post-merge', 'post-checkout', 'post-rewrite'].every((h) => fs.existsSync(path.join(fxMount.repo, '.githooks', h))));
    const hookText = fs.readFileSync(path.join(fxMount.repo, '.githooks', 'post-merge'), 'utf8');
    check('04.2 钩子调用 hub-maintenance reconcile', hookText.includes('hub-maintenance.mjs reconcile --quiet --no-verify'));

    git(fxMount, ['config', '--local', 'core.hooksPath', '.custom-hooks']);
    const conflict = run(fxMount, ['mount', '--quiet', '--no-verify']);
    check('04.3 自定义 hooksPath 时 mount 退出 1 且不覆盖',
      conflict.code === 1 && conflict.err.includes('core.hooksPath') && git(fxMount, ['config', '--get', 'core.hooksPath']).out === '.custom-hooks');
    git(fxMount, ['config', '--local', '--unset', 'core.hooksPath']);
    const mounted = run(fxMount, ['mount', '--quiet', '--no-verify']);
    check('04.4 mount 退出 0 并写入 core.hooksPath=.githooks',
      mounted.code === 0 && git(fxMount, ['config', '--get', 'core.hooksPath']).out === '.githooks', `code=${mounted.code} err=${mounted.err}`);
    const again = run(fxMount, ['mount', '--quiet', '--no-verify']);
    check('04.5 重复 mount 幂等退出 0', again.code === 0 && git(fxMount, ['config', '--get', 'core.hooksPath']).out === '.githooks', `code=${again.code} err=${again.err}`);
    const linked = isLinkTo(path.join(fxMount.home, '.agents', 'skills', 'alpha'), path.join(fxMount.repo, 'skills', 'alpha'));
    check('04.6 mount 同时完成对账装配', linked);
  });

  test('06', 'git checkout 钩子端到端：切走自动摘链、切回自动挂载新技能', () => {
    if (!fxMount.gitOk) {
      check('06.0 需要 git 初始化 fixture', false, 'git init 失败');
      return;
    }
    const skillsDir = path.join(fxMount.repo, 'skills');
    const master = path.join(fxMount.home, '.agents', 'skills');
    const view = path.join(fxMount.home, '.codex', 'skills');
    git(fxMount, ['config', 'user.email', 'test@example.invalid']);
    git(fxMount, ['config', 'user.name', 'Hub Maintenance Test']);
    let r = git(fxMount, ['add', '.']);
    check('06.1 git add 临时基线成功', r.code === 0, r.err);
    r = git(fxMount, ['commit', '-q', '-m', 'fixture baseline']);
    check('06.2 git commit 临时基线成功', r.code === 0, r.err);
    const baseBranch = git(fxMount, ['rev-parse', '--abbrev-ref', 'HEAD']).out;
    r = git(fxMount, ['checkout', '-q', '-b', 'with-gamma']);
    check('06.3 git checkout -b 触发钩子后成功', r.code === 0, r.err);
    makeSkill(skillsDir, 'gamma', '钩子端到端测试技能。');
    const prepared = run(fxMount, ['reconcile', '--quiet', '--no-verify']);
    check('06.4 提交前对账成功', prepared.code === 0, `code=${prepared.code} err=${prepared.err}`);
    git(fxMount, ['add', '.']);
    r = git(fxMount, ['commit', '-q', '-m', 'add gamma']);
    check('06.5 提交新技能分支成功', r.code === 0, r.err);
    const gammaTarget = path.join(skillsDir, 'gamma');
    r = git(fxMount, ['checkout', '-q', baseBranch]);
    check('06.6 切回初始分支触发 post-checkout 钩子', r.code === 0 && r.err === '', `code=${r.code} err=${r.err}`);
    check('06.7 切走后钩子自动摘除总库与视图的 gamma 链接',
      !listExists(path.join(master, 'gamma')) && !listExists(path.join(view, 'gamma')),
      `master=${listExists(path.join(master, 'gamma'))} view=${listExists(path.join(view, 'gamma'))} targetDir=${fs.existsSync(gammaTarget)} skillFile=${fs.existsSync(path.join(gammaTarget, 'SKILL.md'))} branch=${git(fxMount, ['rev-parse', '--abbrev-ref', 'HEAD']).out} hooks=${git(fxMount, ['config', '--get', 'core.hooksPath']).out}`);
    r = git(fxMount, ['checkout', '-q', 'with-gamma']);
    check('06.8 切回 with-gamma 触发 post-checkout 钩子', r.code === 0 && r.err === '', `code=${r.code} err=${r.err}`);
    check('06.9 切回后钩子自动重新挂载 gamma 链接',
      isLinkTo(path.join(master, 'gamma'), gammaTarget) && isLinkTo(path.join(view, 'gamma'), gammaTarget),
      `master=${isLinkTo(path.join(master, 'gamma'), gammaTarget)} view=${isLinkTo(path.join(view, 'gamma'), gammaTarget)}`);
  });

  const fxExt = makeFixture('external-');
  test('05', 'register-external 登记、建链、幂等与冲突保护', () => {
    const pre = run(fxExt, ['reconcile', '--quiet', '--no-verify']);
    check('05.1 前置 reconcile 成功', pre.code === 0, `code=${pre.code} err=${pre.err}`);
    const extRoot = path.join(fxExt.dir, 'vendor-src');
    const demo = path.join(extRoot, 'demo-ext');
    makeSkill(extRoot, 'demo-ext');
    const reg = run(fxExt, ['register-external', 'demo-ext', '--path', demo, '--quiet', '--no-verify']);
    check('05.2 register-external 退出 0', reg.code === 0, `code=${reg.code} err=${reg.err}`);
    const cfgPath = path.join(fxExt.home, '.agents', 'config', 'local.json');
    const cfgBytes = fs.readFileSync(cfgPath);
    const cfg = JSON.parse(cfgBytes.toString('utf8'));
    const list = cfg.paths && cfg.paths['container-external'];
    check('05.3 写入 paths.container-external 且保持无 BOM', Array.isArray(list) && list.includes('demo-ext') &&
      !(cfgBytes[0] === 0xEF && cfgBytes[1] === 0xBB && cfgBytes[2] === 0xBF));
    const master = path.join(fxExt.home, '.agents', 'skills');
    const view = path.join(fxExt.home, '.codex', 'skills');
    check('05.4 总库与 Codex 视图均建链到外置源',
      isLinkTo(path.join(master, 'demo-ext'), demo) && isLinkTo(path.join(view, 'demo-ext'), demo));
    const reg2 = run(fxExt, ['register-external', 'demo-ext', '--path', demo, '--quiet', '--no-verify']);
    const list2 = JSON.parse(fs.readFileSync(cfgPath, 'utf8')).paths['container-external'];
    check('05.5 重复登记幂等且不重复写入', reg2.code === 0 && list2.filter((x) => x === 'demo-ext').length === 1, `code=${reg2.code} err=${reg2.err}`);

    const collision = run(fxExt, ['register-external', 'alpha', '--path', path.join(fxExt.repo, 'skills', 'alpha'), '--quiet', '--no-verify']);
    const listAfterCollision = JSON.parse(fs.readFileSync(cfgPath, 'utf8')).paths['container-external'];
    check('05.6 与仓库技能同名时拒绝登记且不改配置', collision.code === 1 && !listAfterCollision.includes('alpha'));

    const conflictSrc = path.join(extRoot, 'conflict-ext');
    makeSkill(extRoot, 'conflict-ext');
    const occupied = path.join(view, 'conflict-ext');
    fs.mkdirSync(occupied, {recursive: true});
    writeFileEnsured(path.join(occupied, 'keep.txt'), 'keep');
    const conflict = run(fxExt, ['register-external', 'conflict-ext', '--path', conflictSrc, '--quiet', '--no-verify']);
    const listAfterConflict = JSON.parse(fs.readFileSync(cfgPath, 'utf8')).paths['container-external'];
    check('05.7 容器同名实体被拒绝且不覆盖/不登记',
      conflict.code === 1 && conflict.err.includes('同名条目已存在') && !listAfterConflict.includes('conflict-ext') &&
      fs.readFileSync(path.join(occupied, 'keep.txt'), 'utf8') === 'keep');
  });

  process.stdout.write(`\n结果：${passed} 通过 / ${failed} 失败\n`);
  process.exitCode = failed ? 1 : 0;
} finally {
  try {
    fs.rmSync(tmpRoot, {recursive: true, force: true});
  } catch { /* 临时清理失败不改变测试结论 */ }
}
