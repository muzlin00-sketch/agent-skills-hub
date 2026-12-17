#!/usr/bin/env node
// Run from any directory: node tools/tests/test-content-profiles.mjs
// Offline only: keyshot prompt profiles are pure template data; no network or API calls.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const temp = realpathSync(mkdtempSync(path.join(tmpdir(), 'content-profiles-test-')));
const keyshot = path.join(root, 'skills/video-gen-agent/subskills/keyshot-pipeline/scripts/build_keyshot_prompts.mjs');
const stageNames = ['s1_composition.txt', 's2_cg_refine.txt', 's3_style_transfer.txt'];
// Frozen after comparison with the pre-profile implementation. No Git/HEAD dependency.
const legacyStageHashes = [
  '8e01ac2d02f78761f12202e362423012da3a7a1ae7c2ceb8a10c4f786b037fc3',
  '246721551689f8f6edf370849e6e53a587f8a4b3ccd3fe326b9d8276e0c766c2',
  '14201e5d9ea95b13afb1cea257d6e87677853e010b1223ac55b0fe9ffba472b7',
];
const hash = text => createHash('sha256').update(text).digest('hex');
let checks = 0;
function run(script, args, ok = true) {
  const result = spawnSync(process.execPath, [script, ...args], {
    cwd: temp, encoding: 'utf8', timeout: 15000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, ok ? 0 : 1, `${path.basename(script)} ${JSON.stringify(args)}\n${result.stderr}`);
  checks++;
  return result;
}
try {
  const common = ['--shot', '日光海岸', '--style', '平面水彩', '--elements', '平视海平线', '--anchors', '红色帆船', '--ref', 'boat.png'];
  const generalOut = path.join(temp, 'general');
  run(keyshot, [...common, '-o', generalOut]);
  const general = stageNames.map(n => readFileSync(path.join(generalOut, n), 'utf8')).join('\n');
  assert.doesNotMatch(general, /强透视|周围黑暗|厚涂|完整面部|萌系/);
  for (const text of ['日光海岸', '平面水彩', '平视海平线', '红色帆船', 'boat.png']) assert.ok(general.includes(text));
  const legacyOut = path.join(temp, 'legacy');
  run(keyshot, [...common, '--profile', 'legacy', '--out', legacyOut]);
  const legacyStages = JSON.parse(readFileSync(path.join(root, 'skills/video-gen-agent/subskills/keyshot-pipeline/profiles/legacy.json'), 'utf8')).stages;
  const context = { shot: '日光海岸', style: '平面水彩', elements: '平视海平线', anchors: '红色帆船', refHint: '（参考图：boat.png）' };
  stageNames.forEach((name, index) => {
    assert.equal(hash(legacyStages[name]), legacyStageHashes[index], `legacy template changed: ${name}`);
    assert.equal(readFileSync(path.join(legacyOut, name), 'utf8'), legacyStages[name].replace(/\{\{([^{}]+)\}\}/g, (_, key) => context[key]));
  });
  for (const args of [[], ['--shot', 'x'], ['--shot', ' ', '--style', 'x'], [...common, '--profile', 'missing'], [...common, '--profile', '../general'], [...common, '--oops', 'x']]) run(keyshot, args, false);
  run(keyshot, ['--help']);
  console.log(`PASS: ${checks} offline CLI cases; fixed legacy fingerprints; general/legacy separation.`);
} finally {
  // Only remove the exact mkdtemp directory created by this process.
  assert.equal(path.dirname(temp), realpathSync(tmpdir()));
  assert.ok(path.basename(temp).startsWith('content-profiles-test-'));
  rmSync(temp, { recursive: true, force: true });
}
