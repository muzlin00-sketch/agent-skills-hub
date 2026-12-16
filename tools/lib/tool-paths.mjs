#!/usr/bin/env node
/**
 * 本机工具路径集中配置读取（Node 侧兼容入口）。
 *
 * 底层统一走 tools/lib/config.mjs 的四级取值：
 *   override > 规范环境变量 > 兼容环境变量别名 > 本机配置文件（local.json，缺失只读回退 tool-paths.json） > registry 默认值。
 *
 * 历史实现按 `<模块>/../../config/tool-paths.json` 定位配置文件，在「~/.agents/tools 是指向仓库的符号链接」
 * 的布局下会解析成 `<repo>/config/tool-paths.json`（根本不存在），于是所有本机配置都读不到。
 * 现在一律以 ~/.agents/config 为准，符号链接布局与实体布局给出同一个答案。
 *
 * 用法：
 *   import { toolPath } from '../../../tools/lib/tool-paths.mjs';
 *   const exe = process.env.MY_ENV || toolPath('tools.everything.es');
 * 命令行：
 *   node ~/.agents/tools/lib/tool-paths.mjs get <配置键>   # 缺值时退出 1
 *   node ~/.agents/tools/lib/tool-paths.mjs list [--json]
 */
import fs from 'node:fs';
import {fileURLToPath} from 'node:url';
import {
  getConfig,
  explainConfig,
  listResolved,
  resolveConfigFile,
  requireConfig,
  isBlank,
  USAGE as CONFIG_USAGE
} from './config.mjs';

let cache = null;

/**
 * 读取整份本机配置（**进程内缓存**；配置缺失视为空对象）。
 * 缓存的是「同一进程反复取值不重读文件」，不影响进程间一致性；测试会为新进程重新读取。
 */
export function toolPaths(opts = {}) {
  if (!cache) cache = {data: loadAll(opts)};
  return cache.data;
}

function loadAll(opts) {
  // 走 config.mjs 的定位与解析（含旧配置只读回退提示，提示只进 stderr）。
  const file = resolveConfigFile(opts);
  if (!file.exists) return {};
  try {
    const text = fs.readFileSync(file.file, 'utf8');
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch (e) {
    if (e.code === 'ENOENT') return {};
    throw new Error(`本机配置读取失败：${file.file}（${e.message}）`);
  }
}

/** 实际生效的配置文件路径（没有则 null）——报告「配置从哪读的」用。 */
export function toolPathsFile(opts = {}) {
  const f = resolveConfigFile(opts);
  return f.exists ? f.file : null;
}

/**
 * 按点号路径取值，缺失时返回 fallback。
 * 有值判定与 config.mjs 一致：空字符串/空数组算缺失（历史实现只把 null 当缺失）。
 */
export function toolPath(dotted, fallback = undefined, opts = {}) {
  return getConfig(dotted, {...opts, fallback: fallback === undefined ? opts.fallback : fallback});
}

/** 取一个配置值并附出处（等价于 config.mjs 的 explainConfig，保留在兼容层方便脚本迁移）。 */
export function toolPathInfo(dotted, opts = {}) {
  return explainConfig(dotted, opts);
}

/** 必填取值：缺值时抛含配置键、环境变量名与本机配置路径的引导错。 */
export function requireToolPath(dotted, opts = {}) {
  return requireConfig(dotted, opts);
}

const USAGE = [
  '用法: node tools/lib/tool-paths.mjs <命令> [参数]',
  '',
  '命令:',
  '  get <配置键>   取一个本机配置值（如 tools.everything.es、outputs.video），缺失时退出 1',
  '  list           列出全部配置键的解析结果与出处（敏感项打码）',
  '',
  '选项:',
  '  --json         JSON 输出（get 输出 {key, value, source}）',
  '  --home <目录>  按该用户目录隔离定位',
  '  -h, --help     显示本帮助',
  '',
  '取值顺序: 环境变量 > 兼容旧环境变量 > 本机配置（local.json，缺失回退 tool-paths.json）> 注册表默认值。',
  '完整能力（validate / migrate / 出处解释）见 node tools/lib/config.mjs --help。'
].join('\n');

function parseCli(argv) {
  const out = {command: null, positional: [], json: false, help: false, home: null};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h' || a === '--help') out.help = true;
    else if (a === '--json') out.json = true;
    else if (a === '--home') {
      const v = argv[++i];
      if (v === undefined || v.startsWith('--')) throw new Error('参数 --home 缺少取值');
      out.home = v;
    } else if (a.startsWith('-')) throw new Error(`未知参数: ${a}（可用 --json / --home / --help）`);
    else if (!out.command) out.command = a;
    else out.positional.push(a);
  }
  return out;
}

function main(argv) {
  let args;
  try {
    args = parseCli(argv);
  } catch (e) {
    process.stderr.write(`${e.message}\n用法: node tools/lib/tool-paths.mjs <get|list> [--json] [--help]\n`);
    return 1;
  }
  if (args.help) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  if (!args.command) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  const base = {home: args.home || undefined};
  if (args.command === 'get') {
    const key = args.positional[0];
    if (!key) {
      process.stderr.write('缺少配置键：用法 node tools/lib/tool-paths.mjs get <配置键>\n');
      return 1;
    }
    const info = explainConfig(key, base);
    if (isBlank(info.value)) {
      try {
        requireConfig(key, base);
      } catch (e) {
        process.stderr.write(`${e.message}\n`);
        return 1;
      }
    }
    if (args.json) process.stdout.write(`${JSON.stringify({key, value: info.value, source: info.source}, null, 2)}\n`);
    else process.stdout.write(`${typeof info.value === 'string' ? info.value : JSON.stringify(info.value)}\n`);
    return 0;
  }
  if (args.command === 'list') {
    const out = listResolved(base);
    if (args.json) process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
    else {
      const lines = [`# 本机配置：${out.configFile}（${out.configSource}）`];
      for (const e of out.entries) {
        const v = e.value === null ? '(未设置)' : typeof e.value === 'string' ? e.value : JSON.stringify(e.value);
        lines.push(`${e.key} = ${v}  ← ${e.source}`);
      }
      process.stdout.write(`${lines.join('\n')}\n`);
    }
    return 0;
  }
  process.stderr.write(`未知命令: ${args.command}（可用 get / list；其余能力见 config.mjs）\n`);
  return 1;
}

const invokedDirectly = (() => {
  try {
    return process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (invokedDirectly) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (e) {
    process.stderr.write(`${e.message}\n`);
    process.exitCode = 1;
  }
}

export {CONFIG_USAGE, USAGE};
