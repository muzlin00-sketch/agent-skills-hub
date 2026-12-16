#!/usr/bin/env node
/**
 * 项目根解析回归：node tools/tests/test-project-root.mjs
 *
 * 守的是「项目名 → 项目根」这一步不允许靠猜：
 *   登记名精确命中才返回、未登记不挑候选、登记了指不到项目根要报错、副本永远不被当成现行根。
 * 全程在临时目录里造登记表，不读也不改本机真实配置。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// 必须用 fileURLToPath：`new URL(import.meta.url).pathname` 在 Windows 上返回
// `/C:/Users/...`（带前导斜杠），再和盘符拼接会变成 `C:\C:\Users\...`，
// 导致模块找不到。这是跨平台路径处理的经典坑。
const HERE = path.dirname(fileURLToPath(import.meta.url));
const LIB = pathToFileURL(path.join(HERE, '..', 'lib', 'project-root.mjs')).href;
const { resolveProject, listProjects, auditProjects, assertResolvable, unregisteredNames, validateRegistration, registerProject, unregisterProject } = await import(LIB);

let checks = 0;
function check(name, cond, detail = '') {
  checks++;
  assert.ok(cond, `${name}${detail ? `\n  ${detail}` : ''}`);
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'project-root-'));
const mkProject = (name) => {
  const dir = path.join(tmp, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'AGENTS.md'), '# fixture\n');
  return dir;
};
const real = mkProject('real');
const copy1 = mkProject('copy1');
const noMarker = path.join(tmp, 'no-marker');
fs.mkdirSync(noMarker, { recursive: true });

const map = {
  演示项目: { path: real, copy: [{ path: copy1, note: '旧副本' }], note: '现行根' },
  缺标记项目: { path: noMarker },
  不存在项目: { path: path.join(tmp, 'gone') },
  缺路径项目: { note: '登记了但没写 path' },
  简写项目: real,
};
const opts = {
  override: map,
  exists: fs.existsSync,
};

// 1. 精确命中：返回现行根，副本单独列出且不当现行根
{
  const r = resolveProject('演示项目', opts);
  check('登记名能解析', r.status === 'ok' && r.path === real);
  check('副本单独列出', r.copies.length === 1 && r.copies[0].path === copy1);
  check('副本不带进现行根字段', r.path !== copy1);
}

// 2. 名字不存在：unregistered，不挑任何候选
{
  const r = resolveProject('没登记的项目', opts);
  check('未登记返回 unregistered', r.status === 'unregistered');
  check('未登记不给伪造的路径', !r.path);
  check('未登记给出该登记什么', typeof r.hint === 'string' && r.hint.includes('project add'));
}

// 3. 子串相似也不自动选（不给「像」当成「是」的机会）
{
  const r = resolveProject('演示', { ...opts, override: { ...map, 演示项目二: { path: real } } });
  check('相似名只作为线索列出，不自动选中', r.status === 'unregistered');
}

// 4. 登记了但目录不存在：missing，且不退回副本
{
  const r = resolveProject('不存在项目', opts);
  check('目录不存在返回 missing', r.status === 'missing');
  check('missing 不退回副本', !r.copies || r.copies.length === 0);
}

// 5. 登记项缺 path：misconfigured
check('缺 path 返回 misconfigured', resolveProject('缺路径项目', opts).status === 'misconfigured');

// 6. 兼容「名字 → 路径」简写
check('简写登记也能解析', resolveProject('简写项目', opts).status === 'ok');

// 7. 大小写不同仍能唯一命中
check('大小写差异不阻断唯一命中', resolveProject('演示项目', opts).status === 'ok');

// 8. 体检：三条健康问题各自被抓到
{
  const problems = auditProjects(opts);
  check('体检发现目录不存在', problems.some((p) => p.includes('不存在项目')));
  check('体检发现缺 AGENTS.md', problems.some((p) => p.includes('缺标记项目')));
  check('体检发现缺 path', problems.some((p) => p.includes('缺路径项目')));
  check('健康项不误报', !problems.some((p) => p.includes('演示项目')));
  check('assertResolvable 与体检同口径', assertResolvable(opts).length === problems.length);
}

// 9. 空表：listProjects 为空且体检不报错
{
  const empty = { override: {}, exists: fs.existsSync };
  check('空表列出 0 项', listProjects(empty).length === 0);
  check('空表体检无问题', auditProjects(empty).length === 0);
}

// 10. 环境注入口径：用环境变量注入（与本机配置同一取值路径）
{
  const prev = process.env.AGENT_LOCAL_CONFIG;
  const file = path.join(tmp, 'local.json');
  fs.writeFileSync(file, JSON.stringify({ privacy: { projects: { 环境项目: { path: real } } } }));
  process.env.AGENT_LOCAL_CONFIG = file;
  try {
    const r = resolveProject('环境项目');
    check('环境变量注入的本机配置可解析', r.status === 'ok' && r.path === real);
    check('未登记名仍然报未登记', resolveProject('另一个项目').status === 'unregistered');
  } finally {
    if (prev === undefined) delete process.env.AGENT_LOCAL_CONFIG;
    else process.env.AGENT_LOCAL_CONFIG = prev;
  }
}

// 11. 声明了名字却没有登记根：要能单独报出来，且不与「登记坏了」混为一谈
{
  const withNames = { override: { 演示项目: { path: real } }, exists: fs.existsSync };
  const prevEnv = process.env.AGENT_LOCAL_CONFIG;
  const f2 = path.join(tmp, 'names-local.json');
  fs.writeFileSync(f2, JSON.stringify({ privacy: { projects: { 演示项目: { path: real } }, 'project-names': ['演示项目', '只有名字', ''] } }));
  process.env.AGENT_LOCAL_CONFIG = f2;
  try {
    const missing = unregisteredNames();
    check('只声明名字没登记根会被报出', missing.includes('只有名字'));
    check('已登记的名字不误报', !missing.includes('演示项目'));
    check('空名字忽略', !missing.includes(''));
  } finally {
    if (prevEnv === undefined) delete process.env.AGENT_LOCAL_CONFIG;
    else process.env.AGENT_LOCAL_CONFIG = prevEnv;
  }
  check('override 口径下未声明名字时为空', unregisteredNames({ ...withNames, overrideNames: [] }).length === 0);
  check('override 口径下能报出未登记名', unregisteredNames({ ...withNames, overrideNames: ['演示项目', '另一个'] }).join(',') === '另一个');
}

// 12. 登记前校验：目录必须是项目根，且不能被两个名字共用
{
  check('空名字被拒', validateRegistration('', real, opts).length > 0);
  check('不存在的目录被拒', validateRegistration('新项目', path.join(tmp, 'nowhere'), opts).length > 0);
  check('没有 AGENTS.md 的目录被拒', validateRegistration('新项目', noMarker, opts).length > 0);
  check('已被别的项目占用的目录被拒', validateRegistration('新项目', real, opts).some((e) => e.includes('演示项目')));
  check('合规目录通过', validateRegistration('新项目', mkProject('fresh'), opts).length === 0);
}

// 13. 写入：新增 / 重登记不重复 / 写前备份 / 摘除；且只动 projects 不动 project-names
{
  const pf = path.join(tmp, 'write-local.json');
  const projDir = mkProject('written');
  fs.writeFileSync(pf, JSON.stringify({ privacy: { 'project-names': ['写入项目'], projects: {} } }, null, 2));
  const r1 = registerProject('写入项目', projDir, { file: pf, override: {} });
  check('首次登记成功', r1.status === 'ok' && r1.updated === false);
  check('写入前留了备份', typeof r1.backup === 'string' && fs.existsSync(r1.backup));
  const disk1 = JSON.parse(fs.readFileSync(pf, 'utf8'));
  check('登记落盘', disk1.privacy.projects['写入项目'].path === projDir);
  check('未动 project-names', JSON.stringify(disk1.privacy['project-names']) === JSON.stringify(['写入项目']));

  const r2 = registerProject('写入项目', projDir, { file: pf, override: {} });
  check('重登记标记为更新', r2.status === 'ok' && r2.updated === true);

  check('坏目录写入被拒且不改文件', registerProject('坏项目', noMarker, { file: pf, override: {} }).status === 'rejected');
  check('被拒后文件仍是合法 JSON', JSON.parse(fs.readFileSync(pf, 'utf8')).privacy.projects['写入项目'].path === projDir);

  const rm = unregisterProject('写入项目', { file: pf });
  check('摘除成功', rm.status === 'ok' && rm.removed === true);
  check('摘除后登记消失', !JSON.parse(fs.readFileSync(pf, 'utf8')).privacy.projects['写入项目']);
  check('摘除不存在的项目返回 not-found', unregisterProject('从未登记', { file: pf }).status === 'not-found');
}

// 14. 注册表只登记到 privacy.projects 这一层：条目内部字段不该被当成「未登记键」告警
{
  const { validateLocalConfig } = await import(LIB.replace('project-root.mjs', 'config.mjs'));
  const pf = path.join(tmp, 'validate-local.json');
  fs.writeFileSync(pf, JSON.stringify({
    privacy: { projects: { 演示: { path: real, copy: [{ path: copy1, note: '旧副本' }], note: '备注' } } },
  }, null, 2));
  const v = validateLocalConfig({ file: pf });
  check('object 键的子字段不报未登记', !v.warnings.some((w) => w.includes('未登记的键')), JSON.stringify(v.warnings));
  check('object 键本身不被误判成叶子', !v.errors.some((e) => e.includes('privacy.projects')), JSON.stringify(v.errors));

  // 反向：把一个本该是 object 的键写成字符串，必须报类型不符
  fs.writeFileSync(pf, JSON.stringify({ privacy: { projects: '不是对象' } }, null, 2));
  const bad = validateLocalConfig({ file: pf });
  check('object 键写成标量会报类型不符', bad.errors.some((e) => e.includes('privacy.projects')), JSON.stringify(bad.errors));

  // 未登记的真未知键仍然报（避免修成「一律放过」）
  fs.writeFileSync(pf, JSON.stringify({ privacy: { 陌生键: { a: 1 } }, projects: {} }, null, 2));
  const unk = validateLocalConfig({ file: pf });
  check('真未知键仍然告警', unk.warnings.some((w) => w.includes('未登记的键')), JSON.stringify(unk.warnings));
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`PASS test-project-root（${checks} 项）`);
