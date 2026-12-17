#!/usr/bin/env node
/**
 * 打包本技能：白名单直出，或从治理仓库反向提取纯框架。
 * --out 只接收 ZIP 与同级 .sha256；staging 在系统临时目录。
 * 已有输出需显式 --overwrite 或 --force；不递归删除、不触碰源目录。
 * 返回码 0 成功 / 1 失败；只依赖 Node 内置模块与系统 zip/tar。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const NAME = 'agent-system-bootstrap';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const TEMPLATE = path.resolve(HERE, '..');
const SKILLS = ['skill-authoring', 'project-doc-system', 'architecture-first', 'registry-first',
  'agent-decision-boundary', 'subagent-collaboration', 'feature-review', 'continuous-evolution', 'package-distribution'];
const SPECS = ['记忆分层与编写取向.md', '项目文档体系规范.md', '工程设计与同类根治指南.md', '多代理委托、异源盲审与并发纪律.md', '分发包设计与安装器规范.md'];
const sha256 = b => crypto.createHash('sha256').update(b).digest('hex');
const realOrNearest = p => {
  const tail = [];
  let current = path.resolve(p);
  while (!fs.existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) break;
    tail.unshift(path.basename(current));
    current = parent;
  }
  let real = current;
  try { real = fs.realpathSync(current); } catch {}
  return path.join(real, ...tail);
};
const inside = (p, root) => {
  const rel = path.relative(realOrNearest(root), realOrNearest(p));
  return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel));
};
const stamp = () => new Date().toISOString().replace(/[-:T]/g, '').replace(/\.\d+Z$/, '');
const text = p => fs.readFileSync(p, 'utf8');
const isFile = p => fs.existsSync(p) && fs.statSync(p).isFile();
function usage() {
  return '用法: node scripts/package-release.mjs [--out <目录>] [--overwrite|--force] [--dry-run]';
}
function parseArgs(list) {
  const a = {out: null, overwrite: false, dry: false, help: false};
  for (let i = 0; i < list.length; i++) {
    const v = list[i];
    if (v === '--version') throw new Error('--version 已移除：版本号以 SKILL.md 或 package.json 为唯一真源');
    if (v === '--out' || v.startsWith('--out=')) {
      const dir = v === '--out' ? list[++i] : v.slice(6);
      if (!dir || dir.startsWith('--')) throw new Error('--out 需要一个目录');
      a.out = dir;
    } else if (v === '--overwrite' || v === '--force') a.overwrite = true;
    else if (v === '--dry-run') a.dry = true;
    else if (v === '--help' || v === '-h') a.help = true;
    else if (v.startsWith('--')) throw new Error(`未知参数：${v}`);
    else throw new Error(`多余参数：${v}`);
  }
  if (a.out != null && !a.out.trim()) throw new Error('--out 需要一个目录');
  return a;
}
function walk(root, rel) {
  const out = [];
  for (const e of fs.readdirSync(path.join(root, rel), {withFileTypes: true}).sort((a, b) => a.name.localeCompare(b.name))) {
    if (['.DS_Store', 'Thumbs.db', '.git'].includes(e.name)) continue;
    const child = rel ? `${rel}/${e.name}` : e.name;
    const p = path.join(root, ...child.split('/'));
    const s = fs.lstatSync(p);
    if (s.isSymbolicLink()) throw new Error(`不打包符号链接：${child}`);
    if (s.isDirectory()) out.push(...walk(root, child));
    else if (s.isFile()) out.push(child);
  }
  return out;
}
function versionFrom(root) {
  const p = path.join(root, 'package.json');
  if (isFile(p)) {
    const v = JSON.parse(text(p)).version;
    if (v) return String(v);
  }
  const skill = path.join(root, 'SKILL.md');
  if (!isFile(skill)) return null;
  const m = /^version\s*:\s*([^\n#]+)/m.exec(text(skill));
  return m ? m[1].trim().replace(/^['"]|['"]$/g, '') : null;
}
function collectTemplate() {
  const files = [], missing = [];
  const add = (rel, body) => { if (body == null) missing.push(rel); else files.push({rel: `${NAME}/${rel}`, body}); };
  add('SKILL.md', isFile(path.join(TEMPLATE, 'SKILL.md')) ? fs.readFileSync(path.join(TEMPLATE, 'SKILL.md')) : null);
  for (const rel of ['agents', 'references', 'scripts', 'templates', '.claude-plugin', '.codex-plugin', '.cursor-plugin']) {
    const p = path.join(TEMPLATE, rel);
    if (!fs.existsSync(p) || !fs.statSync(p).isDirectory()) { missing.push(`${rel}/`); continue; }
    for (const f of walk(TEMPLATE, rel)) add(f, fs.readFileSync(path.join(TEMPLATE, ...f.split('/'))));
  }
  // Shared skill installs may contain only these runtime resources. A normal installation also
  // exposes the full package plus release manifests when those optional files are available.
  for (const f of ['package.json', 'LICENSE', 'README.md', 'README.en.md', 'llms.txt', 'CITATION.cff', 'CONTRIBUTING.md', 'SECURITY.md', 'gemini-extension.json']) {
    const p = path.join(TEMPLATE, f);
    if (isFile(p)) add(f, fs.readFileSync(p));
  }
  return {files, missing};
}
function readManifest() {
  const p = path.join(HERE, '..', 'framework.json');
  return isFile(p) ? JSON.parse(text(p)) : null;
}
function wrapManifest(manifest) {
  if (!manifest || typeof manifest.templateFiles !== 'object' || typeof manifest.files !== 'object') {
    throw new Error('自举壳记录无效：缺少框架文件指纹');
  }
  return manifest;
}
function collectReverse(manifest) {
  const repo = path.resolve(process.env.AGENT_FRAMEWORK_REPO || path.resolve(TEMPLATE, '..', '..'));
  const shell = path.resolve(HERE, '..');
  const files = [];
  const changed = [];
  const check = (body, expected, rel) => {
    if (expected == null || sha256(body) !== expected) changed.push(rel);
    return body;
  };
  const add = (rel, body) => {
    const target = `${NAME}/${rel}`;
    if (!files.some(f => f.rel === target)) files.push({rel: target, body});
  };
  for (const rel of ['tools/skill-ctl.mjs', 'tools/check-all.mjs', 'tools/gen-readme.mjs',
    'config/categories.json', 'config/governance.json', 'config/governance.example.json', '.githooks/pre-push',
    ...SKILLS.flatMap(s => [`skills/${s}/SKILL.md`, `skills/${s}/agents/openai.yaml`])]) {
    const p = path.join(repo, ...rel.split('/'));
    if (!isFile(p)) throw new Error(`反向提取缺少底座文件：${rel}`);
    add(rel, check(fs.readFileSync(p), manifest.files[rel], rel));
  }
  for (const doc of SPECS) {
    const dirs = fs.readdirSync(path.join(repo, 'knowledge'), {withFileTypes: true})
      .filter(e => e.isDirectory() && !e.name.startsWith('.'))
      .map(e => `knowledge/${e.name}/${doc}`)
      .filter(rel => isFile(path.join(repo, ...rel.split('/'))));
    if (dirs.length !== 1) throw new Error(`内置规范无法唯一确定：${doc}`);
    const p = path.join(repo, ...dirs[0].split('/'));
    add(dirs[0], check(fs.readFileSync(p), manifest.files[dirs[0]], dirs[0]));
  }
  for (const rel of ['scripts/scan-existing.mjs', 'scripts/init-scaffold.mjs', 'scripts/package-release.mjs', 'SKILL.md', 'agents/openai.yaml', 'LICENSE']) {
    const p = path.join(shell, rel);
    if (!isFile(p)) throw new Error(`自举壳缺少文件：${rel}`);
    add(rel, check(fs.readFileSync(p), manifest.bootstrap[rel], rel));
  }
  // 二次分发的包必须保留治理仓库的打包入口，而不是只保留自举壳内部的打包器。
  const packEntry = path.join(shell, 'tools', 'pack-framework.mjs');
  const packSource = isFile(packEntry) ? packEntry : path.join(repo, 'tools', 'pack-framework.mjs');
  const packHash = manifest.files?.['tools/pack-framework.mjs'] ?? manifest.bootstrap?.['tools/pack-framework.mjs'];
  if (!isFile(packSource)) throw new Error('反向提取缺少打包入口：tools/pack-framework.mjs');
  add('tools/pack-framework.mjs', check(fs.readFileSync(packSource), packHash, 'tools/pack-framework.mjs'));
  const templates = path.join(shell, 'templates');
  for (const rel of walk(templates, '')) {
    add(`templates/${rel}`, check(fs.readFileSync(path.join(templates, ...rel.split('/'))), manifest.templateFiles[rel], `templates/${rel}`));
  }
  if (changed.length) throw new Error(`禁止分发：以下文件与原始框架不同，可能含本地定制：\n${changed.map(rel => `  - ${rel}`).join('\n')}`);
  return files;
}
function createArchive(cwd, zipPath, name) {
  const z = spawnSync('zip', ['-q', '-r', '-X', zipPath, name], {cwd, encoding: 'utf8', windowsHide: true});
  if (z.status === 0 && isFile(zipPath) && fs.statSync(zipPath).size > 0) return;
  const t = spawnSync('tar', ['-a', '-c', '-f', zipPath, name], {cwd, encoding: 'utf8', windowsHide: true});
  if (t.status !== 0 || !isFile(zipPath) || !fs.statSync(zipPath).size) {
    throw new Error(`压缩失败：${t.error?.message || t.stderr || `zip/tar 退出码 ${z.status}/${t.status}`}`);
  }
}
function main() {
  let args;
  try { args = parseArgs(process.argv.slice(2)); } catch (e) { console.error(`${e.message}\n${usage()}`); return 1; }
  if (args.help) { console.log(usage()); return 0; }
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'asb-stage-'));
  try {
    const manifest = readManifest();
    const files = manifest ? collectReverse(wrapManifest(manifest)) : (() => {
      const c = collectTemplate();
      if (c.missing.length) throw new Error(`打包清单缺项：${c.missing.join('、')}`);
      return c.files;
    })();
    const version = versionFrom(TEMPLATE);
    const outDir = args.out ? path.resolve(args.out) : os.tmpdir();
    const zipPath = path.join(outDir, `${NAME}.zip`);
    const sumPath = `${zipPath}.sha256`;
    if (inside(outDir, TEMPLATE)) throw new Error('--out 不能位于源目录内部');
    for (const f of files) {
      if (f.rel !== `${NAME}/SKILL.md` || !version) continue;
      if (!/^---\s*\n[\s\S]*?^---\s*$/m.test(f.body.toString('utf8'))) continue;
      f.body = Buffer.from(f.body.toString('utf8').replace(/^version\s*:.*$/m, `version: ${version}`));
    }
    const root = path.join(stage, NAME);
    fs.mkdirSync(root, {recursive: true});
    for (const f of files) {
      const dest = path.join(stage, ...f.rel.split('/'));
      if (!inside(dest, root)) throw new Error(`非法包内路径：${f.rel}`);
      fs.mkdirSync(path.dirname(dest), {recursive: true});
      fs.writeFileSync(dest, f.body);
    }
    const sums = files.map(f => `${sha256(f.body)}  ${f.rel.slice(NAME.length + 1)}`);
    fs.writeFileSync(path.join(root, 'SHA256SUMS'), `${sums.join('\n')}\n`, 'utf8');
    if (args.dry) { console.log(`将打包 ${files.length} 个文件 + SHA256SUMS → ${zipPath}`); return 0; }
    for (const p of [zipPath, sumPath]) {
      let st = null;
      try { st = fs.lstatSync(p); } catch {}
      if (!st) continue;
      if (st.isDirectory()) throw new Error(`目标路径是目录，拒绝覆盖：${p}`);
      if (!args.overwrite) throw new Error(`输出已存在：${p}；请传 --overwrite 或 --force`);
    }
    fs.mkdirSync(outDir, {recursive: true});
    if (args.overwrite) for (const p of [zipPath, sumPath]) {
      let st = null;
      try { st = fs.lstatSync(p); } catch {}
      if (st) fs.renameSync(p, `${p}.bak-${stamp()}`);
    }
    const built = path.join(stage, `${NAME}.zip`);
    createArchive(stage, built, NAME);
    fs.copyFileSync(built, zipPath);
    const digest = sha256(fs.readFileSync(zipPath));
    fs.writeFileSync(sumPath, `${digest}  ${NAME}.zip\n`, 'utf8');
    console.log(`版本：${version || '未知'}\n文件：${files.length} 个 + SHA256SUMS\n压缩包：${zipPath}\n校验和：${sumPath}（${digest}）`);
    return 0;
  } catch (e) {
    console.error(e.message);
    return 1;
  } finally {
    fs.rmSync(stage, {recursive: true, force: true});
  }
}
process.exitCode = main();
