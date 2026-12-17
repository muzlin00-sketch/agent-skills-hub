import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {projectRegistryEntries} from '../lib/credential_store.mjs';

// 元数据投影必须与 tools/lib/credential_store.py 的 save() 一致：
// 不落 value；env 只在旧值属于 ENVS 枚举时保留；purpose 为空时沿用旧值。
const vault = {
  localKey: {value: 'secret-local', source: 'cli', purpose: '', kind: 'secret'},
  badEnvKey: {value: 'secret-bad', source: 'cli', purpose: '', kind: 'secret'},
  cloudKey: {value: 'secret-cloud', source: 'cli', purpose: '保留新 purpose', kind: 'secret'},
  freshKey: {value: 'secret-fresh', source: 'cli', purpose: '', kind: 'secret'},
};
const old = new Map([
  ['localKey', {id: 'localKey', env: 'local', purpose: '旧用途'}],
  ['badEnvKey', {id: 'badEnvKey', env: 'not-an-env', purpose: '依然保留'}],
  ['cloudKey', {id: 'cloudKey', env: 'cloud', purpose: '旧用途不应覆盖新值'}],
  ['removedKey', {id: 'removedKey', env: 'private', purpose: '已不在 vault'}],
]);
const rows = projectRegistryEntries(vault, old);
assert.deepEqual(rows.map((r) => r.id), ['localKey', 'badEnvKey', 'cloudKey', 'freshKey']);
const byId = Object.fromEntries(rows.map((r) => [r.id, r]));
assert.equal(byId.localKey.env, 'local');
assert.equal(byId.localKey.purpose, '旧用途');
assert.equal('env' in byId.badEnvKey, false, '非 ENVS 枚举的旧 env 必须丢弃');
assert.equal(byId.badEnvKey.purpose, '依然保留');
assert.equal(byId.cloudKey.env, 'cloud');
assert.equal(byId.cloudKey.purpose, '保留新 purpose');
assert.equal('env' in byId.freshKey, false);
assert.equal(byId.freshKey.purpose, '');
assert.deepEqual(rows.map((r) => r.id), ['localKey', 'badEnvKey', 'cloudKey', 'freshKey']);
assert.equal(JSON.stringify(rows).includes('secret-'), false, '元数据绝不能包含密钥值');
for (const env of ['local', 'private', 'company', 'cloud']) {
  const [row] = projectRegistryEntries({x: {value: 'v', purpose: ''}}, new Map([['x', {env}]]));
  assert.equal(row.env, env);
}
// 入参不被修改。
assert.equal(vault.localKey.value, 'secret-local');
assert.deepEqual(old.get('badEnvKey'), {id: 'badEnvKey', env: 'not-an-env', purpose: '依然保留'});
console.log('PASS credential_store 元数据投影：env 仅保留 ENVS 枚举、purpose 兜底、不落密钥值');

// ---------------------------------------------------------------- vault 目录解析（Node/Python 隔离对齐）
// 只在 os.tmpdir() 的 fake home、临时 local.json 上验证路径解析，不创建/读取真实凭据库。
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const STORE = path.join(REPO, 'tools', 'lib', 'credential_store.mjs');
const LEAKY = ['AGENT_CREDENTIAL_HOME', 'AGENT_LOCAL_CONFIG', 'AGENT_TOOL_PATHS', 'AGENT_HOME', 'AGENT_ASSET_HOME', 'AGENT_CONFIG_QUIET'];
const NODE_PROBE = `import {credentialRoot} from ${JSON.stringify(pathToFileURL(STORE).href)}; process.stdout.write(credentialRoot());`;
const PY_PROBE = [
  'import os, sys',
  'sys.path.insert(0, os.environ["CRED_LIB"])',
  'import credential_store as store',
  'sys.stdout.write(str(store.credential_root()))',
].join('\n');

function findPython() {
  for (const [cmd, prefix] of [['python3', []], ['python', []], ['py', ['-3']]]) {
    const r = spawnSync(cmd, [...prefix, '--version'], {encoding: 'utf8', windowsHide: true});
    if (!r.error && r.status === 0) return {cmd, prefix};
  }
  return null;
}
const python = findPython();
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'credential-store-test-'));
const realHome = (name) => fs.realpathSync(fs.mkdtempSync(path.join(tmp, `${name}-`)));
const samePath = (a, b) => process.platform === 'win32'
  ? path.resolve(String(a)).toLowerCase() === path.resolve(String(b)).toLowerCase()
  : path.resolve(String(a)) === path.resolve(String(b));
const homeEnv = (h, extra = {}) => {
  const e = {...process.env, HOME: h, USERPROFILE: h, ...extra};
  for (const k of LEAKY) if (!(k in extra)) delete e[k];
  return e;
};
function probe(home, {extra = {}, cwd = tmp} = {}) {
  const env = homeEnv(home, extra);
  const node = spawnSync(process.execPath, ['--input-type=module', '-e', NODE_PROBE],
    {cwd, env, encoding: 'utf8', windowsHide: true, timeout: 30_000});
  assert.equal(node.status, 0, `Node 路径探测失败：${node.stderr}`);
  let py = null;
  if (python) {
    const r = spawnSync(python.cmd, [...python.prefix, '-c', PY_PROBE],
      {cwd, env: {...env, CRED_LIB: path.join(REPO, 'tools', 'lib'), PYTHONDONTWRITEBYTECODE: '1'}, encoding: 'utf8', windowsHide: true, timeout: 30_000});
    assert.equal(r.status, 0, `Python 路径探测失败：${r.stderr}`);
    py = r.stdout.trim();
  }
  return {node: node.stdout.trim(), py};
}
function expectPath(label, home, opts, expected) {
  const got = probe(home, opts);
  assert.ok(samePath(got.node, expected), `${label}：Node=${got.node}，期望=${expected}`);
  if (got.py !== null) assert.ok(samePath(got.py, expected), `${label}：Python=${got.py}，期望=${expected}`);
}
try {
  // 1) 只写 local.json（fake home），Node/Python 都命中同一个自定义 vault 路径，且不创建它。
  const h1 = realHome('local-json');
  const cfg1 = path.join(h1, '.agents', 'config', 'local.json');
  fs.mkdirSync(path.dirname(cfg1), {recursive: true});
  const configured = path.join(tmp, 'custom-vault dir');
  fs.writeFileSync(cfg1, JSON.stringify({paths: {'credentials-home': configured}}), 'utf8');
  expectPath('仅 local.json', h1, {}, configured);
  assert.equal(fs.existsSync(configured), false, '路径解析不得创建 vault 目录');

  // 2) 环境变量 AGENT_CREDENTIAL_HOME 优先于 local.json；空白环境变量视作未配置。
  const envVault = path.join(tmp, 'env-vault');
  expectPath('环境变量优先', h1, {extra: {AGENT_CREDENTIAL_HOME: envVault}}, envVault);
  expectPath('空白环境变量回落 local.json', h1, {extra: {AGENT_CREDENTIAL_HOME: '   '}}, configured);

  // 3) AGENT_LOCAL_CONFIG 显式配置文件优先于 fake home 的 local.json（沿用配置内核既有优先级）。
  const h2 = realHome('explicit-config');
  fs.mkdirSync(path.join(h2, '.agents', 'config'), {recursive: true});
  fs.writeFileSync(path.join(h2, '.agents', 'config', 'local.json'),
    JSON.stringify({paths: {'credentials-home': path.join(tmp, 'ignored-vault')}}), 'utf8');
  const explicitFile = path.join(tmp, 'explicit-local.json');
  const explicitVault = path.join(tmp, 'explicit-vault');
  fs.writeFileSync(explicitFile, JSON.stringify({paths: {'credentials-home': explicitVault}}), 'utf8');
  expectPath('AGENT_LOCAL_CONFIG 优先', h2, {extra: {AGENT_LOCAL_CONFIG: explicitFile}}, explicitVault);

  // 4) 相对路径按当前目录解析（与 Node path.resolve 一致）；未配置时回退 fake home 的默认目录。
  const h3 = realHome('relative');
  fs.mkdirSync(path.join(h3, '.agents', 'config'), {recursive: true});
  fs.writeFileSync(path.join(h3, '.agents', 'config', 'local.json'),
    JSON.stringify({paths: {'credentials-home': 'relative-vault'}}), 'utf8');
  expectPath('相对路径', h3, {}, path.join(tmp, 'relative-vault'));
  const h4 = realHome('default');
  expectPath('默认目录', h4, {}, path.join(h4, '.agents', 'local', 'credentials'));

  console.log(`PASS credential_store vault 路径：Node/Python 在隔离 local.json、环境变量、显式配置、相对路径、默认值下解析一致${python ? '' : '（未找到 Python，仅验证 Node）'}`);
} finally {
  fs.rmSync(tmp, {recursive: true, force: true});
}
