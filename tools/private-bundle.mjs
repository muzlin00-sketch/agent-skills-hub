#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {spawnSync} from 'node:child_process';

const args = process.argv.slice(2);
const value = (flag, fallback = null) => {
  const i = args.indexOf(flag);
  return i < 0 ? fallback : args[i + 1];
};
const has = (flag) => args.includes(flag);

function homeDir() {
  return path.resolve(value('--home', os.homedir()));
}

function sha(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

// 列出归档内容：跳过系统噪音与旧备份，遇到符号链接立即拒绝打包。
function filesUnder(root) {
  if (!fs.existsSync(root)) return [];
  const out = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, {withFileTypes: true})) {
      if (entry.name === '.DS_Store' || entry.name.startsWith('.bak-')) continue;
      const p = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) throw Error(`拒绝打包符号链接：${p}`);
      if (entry.isDirectory()) walk(p);
      else if (entry.isFile()) out.push(p);
    }
  };
  walk(root);
  return out;
}

function status(home) {
  const base = path.join(home, '.agents', 'local');
  for (const p of ['skills-private', 'knowledge-private']) {
    const d = path.join(base, p);
    console.log(`${p}: ${fs.existsSync(d) ? fs.readdirSync(d).length + ' 项' : '不存在'}`);
  }
  const dev = path.join(home, '.agents', 'config', 'devices.local.json');
  console.log(`devices.local.json: ${fs.existsSync(dev) ? '存在' : '不存在'}`);
}

// 复制目录树：只接受普通目录与普通文件，逐项拒绝符号链接。
function copyTree(src, dst) {
  const rootStat = fs.lstatSync(src);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) throw Error(`拒绝非普通目录：${src}`);
  fs.mkdirSync(dst, {recursive: true});
  for (const entry of fs.readdirSync(src)) {
    if (entry === '.DS_Store' || entry.startsWith('.bak-')) continue;
    const a = path.join(src, entry);
    const b = path.join(dst, entry);
    const st = fs.lstatSync(a);
    if (st.isSymbolicLink()) throw Error(`拒绝符号链接：${a}`);
    if (st.isDirectory()) copyTree(a, b);
    else if (st.isFile()) {
      fs.mkdirSync(path.dirname(b), {recursive: true});
      fs.copyFileSync(a, b);
    }
  }
}

function run(cmd, argv, opts = {}) {
  if (cmd === 'tar' && process.platform === 'win32') {
    const sysTar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
    if (fs.existsSync(sysTar)) cmd = sysTar;
  }
  const r = spawnSync(cmd, argv, {stdio: 'inherit', windowsHide: true, ...opts});
  if (r.error || r.status !== 0) throw Error(`${cmd} 执行失败：${r.error?.message || r.status}`);
}

function exportBundle(home) {
  const outArg = value('--out');
  if (!outArg) throw Error('export 需要 --out');
  const local = path.join(home, '.agents', 'local');
  const out = path.resolve(outArg);
  for (const src of [path.join(local, 'skills-private'), path.join(local, 'knowledge-private')]) {
    if (out === src || out.startsWith(src + path.sep)) throw Error('输出不能位于待打包源目录中');
  }
  const selectedArg = value('--skills');
  const selected = selectedArg === null ? null : selectedArg.split(',').map((s) => s.trim()).filter(Boolean);
  for (const name of selected || []) {
    if (!name || name.startsWith('.') || name.includes('..') || name.includes('/') || name.includes('\\')) {
      throw Error(`非法技能名：${name}`);
    }
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'private-bundle-'));
  try {
    const stage = path.join(tmp, 'private-assets');
    fs.mkdirSync(stage);
    for (const name of ['skills-private', 'knowledge-private']) {
      const src = path.join(local, name);
      if (!fs.existsSync(src)) continue;
      if (name === 'skills-private' && selected) {
        fs.mkdirSync(path.join(stage, name), {recursive: true});
        for (const skill of selected) {
          const sp = path.join(src, skill);
          if (fs.existsSync(path.join(sp, 'SKILL.md'))) copyTree(sp, path.join(stage, name, skill));
        }
      } else {
        copyTree(src, path.join(stage, name));
      }
    }
    if (has('--include-devices')) {
      const d = path.join(home, '.agents', 'config', 'devices.local.json');
      if (fs.existsSync(d)) fs.copyFileSync(d, path.join(stage, 'devices.local.json'));
    }
    // manifest 只列载荷文件；SHA256SUMS 还会覆盖 manifest.json 本身，导入时按清单逐项校验。
    const payload = filesUnder(stage).map((f) => ({
      path: path.relative(stage, f).split(path.sep).join('/'),
      sha256: sha(f),
    }));
    fs.writeFileSync(path.join(stage, 'manifest.json'), JSON.stringify({version: 1, files: payload}, null, 2) + '\n');
    const sums = filesUnder(stage).map((f) => `${sha(f)}  ${path.relative(stage, f).split(path.sep).join('/')}`).join('\n') + '\n';
    fs.writeFileSync(path.join(stage, 'SHA256SUMS'), sums);
    let zip = out;
    if (fs.existsSync(out) && fs.statSync(out).isDirectory()) zip = path.join(out, 'private-assets.zip');
    else fs.mkdirSync(path.dirname(out), {recursive: true});
    if (process.platform === 'win32') run('tar', ['-a', '-cf', zip, '-C', tmp, 'private-assets']);
    else run('zip', ['-qr', '-X', zip, 'private-assets'], {cwd: tmp});
    fs.writeFileSync(`${zip}.sha256`, `${sha(zip)}  ${path.basename(zip)}\n`);
    console.log(`导出完成：${zip}`);
  } finally {
    fs.rmSync(tmp, {recursive: true, force: true});
  }
}

function importBundle(home) {
  const input = value('--in');
  if (!input) throw Error('import 需要 --in');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'private-import-'));
  try {
    if (process.platform === 'win32') run('tar', ['-xf', path.resolve(input), '-C', tmp]);
    else run('unzip', ['-q', path.resolve(input), '-d', tmp]);
    const root = path.resolve(tmp, 'private-assets');
    // 解包后、读取清单前先拒绝任何符号链接，避免后续读取被引到归档之外。
    const assertNoLinks = (d) => {
      for (const name of fs.readdirSync(d)) {
        const p = path.join(d, name);
        const st = fs.lstatSync(p);
        if (st.isSymbolicLink()) throw Error(`归档含符号链接，拒绝导入：${p}`);
        if (st.isDirectory()) assertNoLinks(p);
      }
    };
    assertNoLinks(root);
    const sums = fs.readFileSync(path.join(root, 'SHA256SUMS'), 'utf8').trim().split(/\r?\n/);
    for (const line of sums) {
      const m = /^([a-f0-9]{64})  (.+)$/.exec(line);
      if (!m) throw Error('SHA256SUMS 格式无效');
      const rel = m[2];
      if (path.isAbsolute(rel) || rel.split(/[\\/]/).includes('..')) throw Error('SHA256SUMS 路径无效');
      const f = path.resolve(root, rel);
      const relative = path.relative(root, f);
      if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
        throw Error('SHA256SUMS 路径越界');
      }
      const st = fs.lstatSync(f);
      if (st.isSymbolicLink() || !st.isFile()) throw Error(`SHA256SUMS 目标不是普通文件：${rel}`);
      if (sha(f) !== m[1]) throw Error(`哈希校验失败：${rel}`);
    }
    const local = path.join(home, '.agents', 'local');
    for (const name of ['skills-private', 'knowledge-private']) {
      const src = path.join(root, name);
      if (fs.existsSync(src)) install(src, path.join(local, name));
    }
    const dev = path.join(root, 'devices.local.json');
    if (fs.existsSync(dev)) install(dev, path.join(home, '.agents', 'config', 'devices.local.json'));
    if (!has('--dry-run')) console.log('导入完成；执行 node scripts/bootstrap-skills.mjs apply 挂载私有技能。');
  } finally {
    fs.rmSync(tmp, {recursive: true, force: true});
  }
}

function install(src, dst) {
  if (has('--dry-run')) {
    console.log(`将导入 ${src} -> ${dst}`);
    return;
  }
  if (fs.existsSync(dst)) {
    if (!has('--force')) {
      console.log(`跳过已存在：${dst}`);
      return;
    }
    const backup = `${dst}.bak-${Date.now()}`;
    fs.renameSync(dst, backup);
    console.log(`备份原件：${backup}`);
  }
  fs.mkdirSync(path.dirname(dst), {recursive: true});
  if (fs.statSync(src).isDirectory()) copyTree(src, dst);
  else fs.copyFileSync(src, dst);
}

try {
  const cmd = args[0];
  const home = homeDir();
  if (cmd === 'status') status(home);
  else if (cmd === 'export') exportBundle(home);
  else if (cmd === 'import') importBundle(home);
  else throw Error('用法：private-bundle.mjs status [--home dir] | export --out path [--include-devices] [--skills names] | import --in zip [--dry-run] [--force]');
} catch (e) {
  console.error(`private-bundle: ${e.message}`);
  process.exitCode = 1;
}
