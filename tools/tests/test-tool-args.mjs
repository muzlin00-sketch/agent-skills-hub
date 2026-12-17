#!/usr/bin/env node
/**
 * 工具参数契约回归：保证每个入口的 --help 不误执行、未知参数报错退出 1、
 * 缺取值与坏路径给可读错误而不是抛原始堆栈。
 *
 * 起因：2026-10-21 排查发现 resolve-root.mjs --help 直接崩在 lstat 上并打印 Node 堆栈，
 * scripts/check-links.mjs --bogus 被静默忽略后照常「通过」——后者尤其危险：看起来检查过了，
 * 实际用的是默认 home。这类问题不该靠人肉发现，所以固化成断言。
 *
 * 只调用本地 Node 入口，不联网、不写文件、不读取凭据。
 */
import {spawnSync} from 'node:child_process';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

// 本文件在 tools/tests/ 下，共享根要上溯两级。
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const node = process.execPath;

function run(args) {
  // 清掉会改变「本机配置从哪读」的变量：宿主机上残留任意一个，被测工具就会读到真实用户配置，
  // 结果随机器变化，本文件就不再是可复现的契约测试。
  const env = {...process.env};
  for (const k of ['AGENT_LOCAL_CONFIG', 'AGENT_TOOL_PATHS', 'AGENT_HOME', 'AGENT_ASSET_HOME', 'AGENT_HOST_ROLE', 'AGENT_MACHINE_ROLE']) delete env[k];
  const r = spawnSync(node, args, {cwd: root, encoding: 'utf8', env});
  return {code: r.status, out: `${r.stdout || ''}${r.stderr || ''}`};
}

const cases = [];
function expect(name, args, want) {
  const {code, out} = run(args);
  const ok = want.code === undefined ? true : code === want.code;
  const hasStack = /^\s+at .*\(node:|Error: ENOENT/.test(out);
  const matched = !want.match || want.match.test(out);
  cases.push({name, ok: ok && matched && !hasStack, code, out: out.trim().split('\n')[0] || ''});
}

// --help 必须 0 退出并给出用法，不能真的执行。
expect('resolve-root --help', ['tools/resolve-root.mjs', '--help'], {code: 0, match: /用法/});
expect('config --help', ['tools/lib/config.mjs', '--help'], {code: 0, match: /用法/});
expect('tool-paths --help', ['tools/lib/tool-paths.mjs', '--help'], {code: 0, match: /用法/});
expect('gen-config-templates --help', ['tools/gen-config-templates.mjs', '--help'], {code: 0, match: /用法/});
expect('check-links --help', ['scripts/check-links.mjs', '--help'], {code: 0, match: /用法/});
expect('check-system --help', ['tools/check-system.mjs', '--help'], {code: 0, match: /用法/});
expect('knowledge --help', ['tools/knowledge.mjs', '--help'], {code: 0, match: /用法/});

// 未知参数必须拒绝，且不能静默通过。
expect('resolve-root 未知参数', ['tools/resolve-root.mjs', '--bogus'], {code: 1, match: /未知参数/});
expect('check-links 未知参数', ['scripts/check-links.mjs', '--bogus'], {code: 1, match: /未知参数/});
expect('check-system 未知参数', ['tools/check-system.mjs', '--bogus'], {code: 1, match: /未知参数/});
expect('config 未知参数', ['tools/lib/config.mjs', '--bogus'], {code: 1, match: /未知参数/});
expect('tool-paths 未知参数', ['tools/lib/tool-paths.mjs', '--bogus'], {code: 1, match: /未知参数/});
expect('gen-config-templates 未知参数', ['tools/gen-config-templates.mjs', '--bogus'], {code: 1, match: /未知参数/});
expect('knowledge 未知参数', ['tools/knowledge.mjs', '--bogus'], {code: 1, match: /--help|指定/});

// 缺取值、坏路径要给可读错误。
expect('check-links 缺 home-root 取值', ['scripts/check-links.mjs', '--home-root'], {code: 1, match: /缺少取值/});
expect('resolve-root 坏路径', ['tools/resolve-root.mjs', path.join(root, '__no_such_entry__')], {code: 1, match: /无法解析|不属于/});

// 正常路径仍然可用。
expect('resolve-root 无参', ['tools/resolve-root.mjs'], {code: 0, match: /"root"/});
expect('check-system 无参', ['tools/check-system.mjs'], {code: 0, match: /"ok": true/});
expect('knowledge check', ['tools/knowledge.mjs', 'check'], {code: 0, match: /"ok": true/});

// 技能侧脚本同样要遵守同一契约（这批曾把 --help 当成文件路径或静默忽略）。
const V = 'tools/voice/scripts';
expect('detect_host --help', ['skills/host-detect/scripts/detect_host.mjs', '--help'], {code: 0, match: /用法/});
expect('detect_host 未知参数', ['skills/host-detect/scripts/detect_host.mjs', '--bogus'], {code: 1, match: /未知参数/});
expect('detect_host --json 可用', ['skills/host-detect/scripts/detect_host.mjs', '--json'], {code: 0, match: /"hostname"/});
expect('batch_tts --help', [`${V}/batch_tts.mjs`, '--help'], {code: 0, match: /用法/});
expect('batch_tts 未知参数', [`${V}/batch_tts.mjs`, '--bogus'], {code: 1, match: /未知参数/});
expect('batch_tts 缺文件可读报错', [`${V}/batch_tts.mjs`, '__no_such_jobs__.json'], {code: 1, match: /无法读取任务 JSON/});
expect('tts --help', [`${V}/tts.mjs`, '--help'], {code: 0, match: /用法/});
expect('voice --help', [`${V}/voice.mjs`, '--help'], {code: 0, match: /用法/});
expect('build_keyshot_prompts --help', ['skills/video-gen-agent/subskills/keyshot-pipeline/scripts/build_keyshot_prompts.mjs', '--help'], {code: 0, match: /用法/});

let failed = 0;
for (const c of cases) {
  if (c.ok) console.log(`PASS ${c.name}`);
  else { failed++; console.log(`FAIL ${c.name} (exit=${c.code}) ${c.out}`); }
}
if (failed) {
  console.log(`工具参数契约失败 ${failed} 项`);
  process.exit(1);
}
console.log(`PASS 工具参数契约 ${cases.length} 项`);
