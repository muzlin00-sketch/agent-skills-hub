import assert from 'node:assert/strict';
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
