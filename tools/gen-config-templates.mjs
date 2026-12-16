#!/usr/bin/env node
/**
 * 从 config/registry.json 派生两份人读模板，保证「登记即文档」、绝不漂移：
 *   - config/local.example.json  本机配置的完整结构示例（不含 secrets.*）
 *   - config/env.example         按域分组的标准 .env 清单
 *
 * 用法: node tools/gen-config-templates.mjs [--check] [--json]
 *   --check  只比对不写盘：模板与注册表不一致时退出 1（CI/回归用）
 * 生成物带「自动生成，勿手改」表头；要改内容就改 registry.json，然后重跑本脚本。
 */
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {loadRegistry, REPO_ROOT} from './lib/config.mjs';

// 仓库根可用 AGENT_CONFIG_REPO_ROOT 覆盖：回归测试在临时副本上验证「生成/比对」两侧，
// 免得为了测漂移去改真实模板（改了真文件，测试通过反而说明不了产物对）。
function resolveRepoRoot() {
  const override = process.env.AGENT_CONFIG_REPO_ROOT;
  return override && override.trim() ? path.resolve(override) : REPO_ROOT;
}

const CONFIG_DIR = path.join(resolveRepoRoot(), 'config');
const LOCAL_EXAMPLE = path.join(CONFIG_DIR, 'local.example.json');
const ENV_EXAMPLE = path.join(CONFIG_DIR, 'env.example');

const LOCAL_HEADER = '自动生成，勿手改：源为 config/registry.json（node tools/gen-config-templates.mjs 重新生成）。';
const ENV_HEADER = '自动生成，勿手改：源为 config/registry.json（node tools/gen-config-templates.mjs 重新生成）。';

const USAGE = [
  '用法: node tools/gen-config-templates.mjs [--check] [--json]',
  '',
  '  （无参数）  按 config/registry.json 重新生成 config/local.example.json 与 config/env.example',
  '  --check     只比对不写盘；模板与注册表不一致时以 1 退出（打印差异位置）',
  '  --json      以 JSON 输出本次结果',
  '  -h, --help  显示本帮助'
].join('\n');

// 示例值：只描述「这里该放什么」，不放任何真实路径、主机名或密钥。
function exampleValue(def) {
  if (def.type === 'secret') return null;
  if (def.sensitive) return null;
  if (def.default !== null && def.default !== undefined) return def.default;
  if (def.type === 'enum') return null;
  switch (def.type) {
    case 'path':
      return placeholderPath(def);
    case 'path[]':
    case 'string[]':
      return [];
    case 'url':
      return `https://<${def.key.replace(/\./g, '-')}>`;
    case 'number':
    case 'integer':
      return 0;
    case 'boolean':
      return false;
    case 'object':
      return {};
    default:
      return placeholderText(def);
  }
}

function placeholderPath(def) {
  if (def.key.startsWith('roots.')) return `</path/to/${def.key.slice('roots.'.length)}>`;
  if (def.key === 'paths.asset-repo') return '<本地克隆的 agent-skills-hub 仓库路径>';
  if (def.key === 'paths.skills-container') return '<技能容器目录>';
  if (def.key === 'runtime.env-file') return '<项目 runtime 配置文件路径>';
  return `<${def.key.replace(/\./g, '-')} 的绝对路径>`;
}

function placeholderText(def) {
  if (def.key === 'host.role') return null;
  return `<${def.key.replace(/\./g, '-')}>`;
}

function buildLocalExample(reg) {
  const out = {$schema: './local.schema.json'};
  for (const def of reg.keys) {
    // 密钥与 workspace 无关的「环境变量专属」键不进本机配置示例：
    // secrets.* 永远不进；这里其余键都可落盘，保留结构便于人看着填。
    if (def.key.startsWith('secrets.')) continue;
    const parts = def.key.split('.');
    let cur = out;
    for (let i = 0; i < parts.length - 1; i++) {
      if (cur[parts[i]] == null || typeof cur[parts[i]] !== 'object' || Array.isArray(cur[parts[i]])) cur[parts[i]] = {};
      cur = cur[parts[i]];
    }
    const value = exampleValue(def);
    if (value !== null) cur[parts[parts.length - 1]] = value;
  }
  return `${JSON.stringify(out, null, 2)}\n`;
}

function envExampleValue(def) {
  if (def.sensitive || def.type === 'secret') return '';
  if (def.default !== null && def.default !== undefined && typeof def.default !== 'object') return String(def.default);
  switch (def.type) {
    case 'path':
      return `<${def.key.replace(/\./g, '-')}>`;
    case 'url':
      return `<https://${def.key.replace(/\./g, '-')}>`;
    case 'number':
    case 'integer':
      return '0';
    case 'boolean':
      return '0';
    case 'enum':
      return `<${(def.enum || []).join('|')}>`;
    case 'path[]':
    case 'string[]':
      // 分隔符必须写死成 `:`，不能用 path.delimiter：生成出来的 env.example 是随仓库
      // 分发给所有平台的模板，用平台分隔符会让同一份注册表在 Windows 上生成 `;`、
      // 在 macOS 上生成 `:`，两边一比对就报「漂移」，实际上什么都没变。
      return '</one/path:</another/path>';
    default:
      return `<${def.key}>`;
  }
}

function describeType(def) {
  const bits = [def.type];
  if (def.enum) bits.push(`取值 ${def.enum.join(' / ')}`);
  if (def.platforms.length && def.platforms.length < 3) bits.push(`仅 ${def.platforms.join('/')}`);
  if (def.scope !== 'universal') bits.push(`scope ${def.scope}`);
  return bits.join('，');
}

function buildEnvExample(reg) {
  const lines = [
    `# ${ENV_HEADER}`,
    '# 标准环境变量清单：按域分组，每项含用途、类型与默认值；标「敏感」的只放环境变量或 runtime 配置文件，不要提交。',
    '# 用法：把需要的行取消注释填值，或用 `set -a; source config/env.example; set +a`（不推荐把真实密钥放进仓库副本）。',
    ''
  ];
  const byDomain = new Map();
  for (const def of reg.keys) {
    if (!def.env) continue;
    if (!byDomain.has(def.domain)) byDomain.set(def.domain, []);
    byDomain.get(def.domain).push(def);
  }
  const titleOf = (id) => (reg.domains || []).find(d => d.id === id)?.title || id;
  for (const domain of (reg.domains || [])) {
    const items = byDomain.get(domain.id) || [];
    if (!items.length) continue;
    lines.push(`# ---------------------------------------------------------------- ${domain.title}（${domain.id}）`);
    for (const def of items) {
      const sensitive = def.sensitive || def.type === 'secret';
      const dflt = def.default === null || def.default === undefined ? (sensitive ? '无（必须显式提供）' : '无默认值') : JSON.stringify(def.default);
      lines.push(`# ${def.description}`);
      lines.push(`# 取值：${describeType(def)}；默认：${dflt}${sensitive ? '；敏感：只走环境变量或 runtime 配置文件' : ''}；对应配置键 ${def.key}`);
      for (const alias of def.envAliases || []) lines.push(`# 兼容旧名：${alias}（优先级低于 ${def.env}）`);
      lines.push(`${sensitive ? '#' : ''}${def.env}=${envExampleValue(def)}`);
    }
    lines.push('');
  }
  const localOnly = reg.keys.filter(d => !d.env && !d.key.startsWith('secrets.'));
  if (localOnly.length) {
    lines.push('# ---------------------------------------------------------------- 仅配置键（无标准环境变量）');
    lines.push('# 下面这些键只在本机配置文件里设置（config/local.example.json 有完整结构）：');
    for (const def of localOnly) lines.push(`#   ${def.key}  —— ${def.description}`);
    lines.push('');
  }
  return `${lines.join('\n').replace(/\n+$/, '')}\n`;
}

export function buildTemplates(opts = {}) {
  const reg = loadRegistry(opts.registryFile);
  return {
    [LOCAL_EXAMPLE]: buildLocalExample(reg),
    [ENV_EXAMPLE]: buildEnvExample(reg)
  };
}

function firstDiff(a, b) {
  const la = a.split('\n');
  const lb = b.split('\n');
  for (let i = 0; i < Math.max(la.length, lb.length); i++) {
    if (la[i] !== lb[i]) return {line: i + 1, expected: lb[i], actual: la[i]};
  }
  return null;
}

function main(argv) {
  const check = argv.includes('--check');
  const json = argv.includes('--json');
  const known = new Set(['--check', '--json', '-h', '--help']);
  for (const a of argv) {
    if (!known.has(a)) {
      process.stderr.write(`未知参数: ${a}（可用 --check / --json / --help）\n`);
      return 1;
    }
  }
  if (argv.includes('-h') || argv.includes('--help')) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  let templates;
  try {
    templates = buildTemplates();
  } catch (e) {
    process.stderr.write(`${e.message}\n`);
    return 1;
  }
  const report = {check, written: [], upToDate: [], drift: []};
  for (const [file, content] of Object.entries(templates)) {
    const current = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
    if (check) {
      if (current === content) report.upToDate.push(path.relative(REPO_ROOT, file));
      else {
        const d = current === null ? {line: 1, expected: '(文件不存在)', actual: '(空)'} : firstDiff(current, content);
        report.drift.push({file: path.relative(REPO_ROOT, file), ...d});
      }
      continue;
    }
    if (current === content) {
      report.upToDate.push(path.relative(REPO_ROOT, file));
      continue;
    }
    fs.mkdirSync(path.dirname(file), {recursive: true});
    fs.writeFileSync(file, content, 'utf8');
    report.written.push(path.relative(REPO_ROOT, file));
  }
  if (json) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  else {
    for (const f of report.written) process.stdout.write(`生成 ${f}\n`);
    for (const f of report.upToDate) process.stdout.write(`未变 ${f}\n`);
    for (const d of report.drift) {
      process.stderr.write(`漂移 ${d.file}:${d.line}\n  期望 ${d.expected}\n  实际 ${d.actual}\n`);
    }
    if (check) process.stdout.write(report.drift.length ? '模板与 config/registry.json 不一致，请重跑 node tools/gen-config-templates.mjs\n' : '模板与 config/registry.json 一致\n');
  }
  return report.drift.length ? 1 : 0;
}

const invokedDirectly = (() => {
  try {
    return process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (invokedDirectly) {
  process.exitCode = main(process.argv.slice(2));
}

export {LOCAL_EXAMPLE, ENV_EXAMPLE};
