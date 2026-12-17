#!/usr/bin/env node
/**
 * 配置内核回归：node tools/tests/test-config-core.mjs
 *
 * 守的是「同一台机器，Node / Python / PowerShell 三端对同一个键给出同一个答案」这件事。
 * 覆盖：注册表合法性、六级优先级、符号链接仓库布局、旧配置只读回退与提示只走 stderr、
 * secrets 拦截、模板无漂移、CLI 契约、Node 与 Python 一致、migrate 不丢数据。
 *
 * 全程不碰真实用户配置：每个用例都在临时 home 上跑，并清掉可能从宿主机泄漏的 AGENT_* 变量。
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildTemplates } from '../gen-config-templates.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CONFIG = path.join(REPO, 'tools', 'lib', 'config.mjs');
const TOOL_PATHS = path.join(REPO, 'tools', 'lib', 'tool-paths.mjs');
const PY = path.join(REPO, 'tools', 'lib', 'tool_paths.py');
const GEN = path.join(REPO, 'tools', 'gen-config-templates.mjs');
const REGISTRY = path.join(REPO, 'config', 'registry.json');

let checks = 0;
function check(name, cond, detail = '') {
  checks++;
  assert.ok(cond, `${name}${detail ? `\n  ${detail}` : ''}`);
}

// 宿主机上这些变量会改变「本机配置从哪读」，不清掉的话临时 home 就是摆设。
// 除了注册表里的规范名与别名，还手动加上了**已经从注册表摘掉的历史别名**：
// 那些名字在别人机器上可能还残留着，测试要模拟的就是「干净机器」，漏删一个就会读到宿主机的东西。
const LEAKY_ENV = ['AGENT_LOCAL_CONFIG', 'AGENT_TOOL_PATHS', 'AGENT_HOME', 'AGENT_ASSET_HOME',
  'AGENT_HOST_ROLE', 'AGENT_MACHINE_ROLE', 'AGENT_ASSET_REPO', 'AGENT_CONFIG_QUIET',
  'APP_RUNTIME_ENV', 'GRS_ENV_FILE', 'GRS_BASE_URL', 'AI12_BASE_URL', 'ES_EXE'];

function cleanEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  for (const k of LEAKY_ENV) if (!(k in extra)) delete env[k];
  return env;
}

/** 起一个隔离的临时用户目录；返回 {home, agents, configDir, write(name, obj)}。 */
function makeHome(label) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `cfg-${label}-`)));
  const agents = path.join(home, '.agents');
  const configDir = path.join(agents, 'config');
  fs.mkdirSync(configDir, { recursive: true });
  return {
    home,
    agents,
    configDir,
    write(name, obj) {
      fs.writeFileSync(path.join(configDir, name), `${JSON.stringify(obj, null, 2)}\n`, 'utf8');
      return path.join(configDir, name);
    }
  };
}

function nodeRun(args, { env = {}, cwd = REPO } = {}) {
  const r = spawnSync(process.execPath, args, { cwd, encoding: 'utf8', env: cleanEnv(env), timeout: 20000 });
  assert.ifError(r.error);
  return { code: r.status, out: r.stdout || '', err: r.stderr || '' };
}

const hasPython = (() => {
  const r = spawnSync('python3', ['--version'], { encoding: 'utf8' });
  return !r.error && r.status === 0;
})();

function pyRun(args, { env = {} } = {}) {
  const r = spawnSync('python3', [PY, ...args], { cwd: REPO, encoding: 'utf8', env: cleanEnv(env), timeout: 20000 });
  assert.ifError(r.error);
  return { code: r.status, out: r.stdout || '', err: r.stderr || '' };
}

// 断言里的 '/legacy/repo' 这类夹具值要按平台归一：Windows 上 /foo 与盘符根不是一回事，
// 直接比字符串会把「实现没变」误判成失败。比较前统一走 path.resolve。
const posixSame = (actual, expected) =>
  process.platform === 'win32'
    ? path.resolve(String(actual).trim()) === path.resolve(expected)
    : String(actual).trim() === expected;

try {
  const cfg = await import(pathToFileURL(CONFIG).href);

  // ---------------------------------------------------------------- 1. 注册表合法性
  const reg = cfg.loadRegistry();
  check('R1 registry.version 为正整数', Number.isInteger(reg.version) && reg.version >= 1);
  const essential = ['host', 'paths', 'roots', 'tools', 'models', 'outputs', 'endpoints', 'deploys', 'peers', 'runtime', 'secrets'];
  check('R2 十一个域齐全', essential.every(d => reg.domains.some(x => x.id === d)), JSON.stringify(reg.domains.map(d => d.id)));
  check('R3 每个域都有键', essential.every(d => reg.keys.some(k => k.domain === d)),
    JSON.stringify(Object.fromEntries(essential.map(d => [d, reg.keys.filter(k => k.domain === d).length]))));

  const FIELDS = ['key', 'domain', 'env', 'envAliases', 'configAliases', 'type', 'enum', 'default', 'sensitive', 'platforms', 'scope', 'owners', 'description'];
  const missing = reg.keys.filter(k => FIELDS.some(f => !(f in k)));
  check('R4 每个键都写全 13 个字段', missing.length === 0, missing.map(k => k.key).join(','));
  check('R5 字段齐全是检查出来的而不是靠运气', FIELDS.length === 13 && reg.keys.length > 50, `keys=${reg.keys.length}`);

  const regValidate = cfg.validateRegistry();
  check('R6 registry 结构校验零错误', regValidate.errors.length === 0, regValidate.errors.join(' | '));

  // 环境变量全局唯一（规范名之间、与别名之间都不能撞）
  const envOwners = new Map();
  let envConflict = null;
  for (const k of reg.keys) {
    for (const e of [k.env, ...(k.envAliases || [])].filter(Boolean)) {
      if (envOwners.has(e) && envOwners.get(e) !== k.key) envConflict = `${e}: ${envOwners.get(e)} / ${k.key}`;
      envOwners.set(e, k.key);
    }
  }
  check('R7 环境变量（含别名）全局无冲突', envConflict === null, envConflict || '');

  // 密钥：sensitive + 无默认值 + 键名在 secrets 域
  const secrets = reg.keys.filter(k => k.type === 'secret' || k.key.startsWith('secrets.'));
  check('R8 secrets 全部 sensitive:true 且 default:null', secrets.length > 0
    && secrets.every(k => k.sensitive === true && k.default === null && k.key.startsWith('secrets.')),
  secrets.filter(k => !(k.sensitive === true && k.default === null)).map(k => k.key).join(','));

  // 共享文件里不得出现作者私货（盘符、个人目录、内网 IP、疑似密钥）
  const raw = JSON.stringify(reg);
  check('R9 registry 不含 Windows 盘符路径', !/\b[A-Za-z]:[\\/]/.test(raw), (raw.match(/\b[A-Za-z]:[\\/][^"]*/) || [])[0] || '');
  check('R10 registry 不含个人目录绝对路径', !/\/(?:home|Users)\/[A-Za-z0-9._-]+/i.test(raw), (raw.match(/\/(?:home|Users)\/[^"]*/i) || [])[0] || '');
  check('R11 registry 不含内网/回环 IP', !/\b(?:10|127|192\.168|172\.(?:1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}/.test(raw),
    (raw.match(/\b(?:10|127|192\.168|172\.(?:1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}[^"]*/) || [])[0] || '');

  // configAliases 必须指向已登记的键（否则 validate 与 reader 会给出两套答案）
  const danglingAlias = reg.keys.flatMap(k => (k.configAliases || []).map(a => ({ k: k.key, a }))).filter(x => !reg.byKey.has(x.a));
  check('R12 configAliases 全部指向已登记键', danglingAlias.length === 0, JSON.stringify(danglingAlias));

  // ---------------------------------------------------------------- 2. 优先级：override > 规范 env > 别名 env > local > default > fallback
  const h1 = makeHome('priority');
  h1.write('local.json', {
    host: { role: 'work', profile: 'personal' },
    paths: { 'asset-repo': '/from/local.json' },
    endpoints: { grs: { 'base-url': 'https://local.example' } },
    runtime: { 'model-ttl-hours': 12 }
  });
  const base = { home: h1.home };
  const priorityEnv = { AGENT_HOST_ROLE: 'personal', AGENT_MACHINE_ROLE: 'work' };

  const lvl1 = cfg.explainConfig('host.role', { ...base, override: 'work' });
  check('P1 override 最高', lvl1.value === 'work' && lvl1.source === 'override', JSON.stringify(lvl1));

  // 环境变量优先级用子进程验证：进程内的 process.env 不便逐例隔离
  const probe = (key, env) => nodeRun(['-e',
    `const m=await import(${JSON.stringify(`file://${CONFIG.replace(/\\/g, '/')}`)});`
    + `const i=m.explainConfig(${JSON.stringify(key)},{home:${JSON.stringify(h1.home)}});`
    + 'process.stdout.write(JSON.stringify({value:i.value,source:i.source}));'
  ], { env });

  const p2 = JSON.parse(probe('host.role', priorityEnv).out);
  check('P2 规范环境变量优先于本机配置', p2.value === 'personal' && p2.source === 'env:AGENT_HOST_ROLE', JSON.stringify(p2));
  const p3 = JSON.parse(probe('host.role', { AGENT_MACHINE_ROLE: 'personal' }).out);
  check('P3 兼容别名在规范名缺席时生效', p3.value === 'personal' && p3.source === 'env:AGENT_MACHINE_ROLE', JSON.stringify(p3));
  const p4 = JSON.parse(probe('host.role', {}).out);
  check('P4 无环境变量时读本机配置', p4.value === 'work' && p4.source === 'local:host.role', JSON.stringify(p4));
  const p5 = JSON.parse(probe('endpoints.grs.base-url', { GRS_BASE_URL: 'https://env.example' }).out);
  check('P5 url 类型的规范环境变量生效', p5.value === 'https://env.example' && p5.source === 'env:GRS_BASE_URL', JSON.stringify(p5));

  // configAliases：规范键缺席时认旧键（host.profile ↔ paths.profile）
  const aliasHome = makeHome('alias');
  aliasHome.write('local.json', { paths: { profile: 'work' } });
  const alias = cfg.explainConfig('host.profile', { home: aliasHome.home, silent: true });
  check('P7 host.profile 认旧键 paths.profile', alias.value === 'work' && alias.source === 'local:paths.profile', JSON.stringify(alias));
  const aliasReverse = cfg.explainConfig('paths.profile', { home: aliasHome.home, silent: true });
  check('P7b paths.profile 也能读到', aliasReverse.value === 'work', JSON.stringify(aliasReverse));

  // registry 默认值
  const defHome = makeHome('default');
  const dflt = cfg.explainConfig('endpoints.grs.base-url', { home: defHome.home, silent: true });
  check('P8 无配置时取注册表默认值', dflt.value === 'https://grsai.dakka.com.cn' && dflt.source === 'registry-default', JSON.stringify(dflt));
  const ttl = cfg.explainConfig('runtime.model-ttl-hours', { home: h1.home, silent: true });
  check('P8b 本机配置里的数字按 number 归一', ttl.value === 12 && ttl.source === 'local:runtime.model-ttl-hours', JSON.stringify(ttl));

  // fallback 垫底
  const fbHome = makeHome('fallback');
  const fb = cfg.explainConfig('paths.asset-repo', { home: fbHome.home, fallback: '/fallback/repo', silent: true });
  check('P9 fallback 垫底', fb.value === '/fallback/repo' && fb.source === 'fallback', JSON.stringify(fb));
  check('P9b getConfig 与 explainConfig 同口径',
    cfg.getConfig('paths.asset-repo', { home: fbHome.home, fallback: '/fallback/repo' }) === '/fallback/repo');
  check('P10 未配置且无兜底时给出 unset', cfg.explainConfig('paths.asset-repo', { home: fbHome.home, silent: true }).source === 'unset');

  // requireConfig：缺值时报出键名、环境变量名与配置文件位置
  let requireErr = null;
  try {
    cfg.requireConfig('paths.asset-repo', { home: fbHome.home });
  } catch (e) {
    requireErr = e;
  }
  check('P11 requireConfig 缺值时抛错', requireErr !== null);
  check('P11a 报错含配置键', /paths\.asset-repo/.test(requireErr.message), requireErr.message);
  check('P11b 报错含环境变量名', /AGENT_ASSET_REPO/.test(requireErr.message), requireErr.message);
  check('P11c 报错含本机配置文件路径', requireErr.message.includes(path.join(fbHome.home, '.agents', 'config', 'local.json')), requireErr.message);
  check('P12 requireConfig 有值时正常返回', cfg.requireConfig('host.role', { home: h1.home, silent: true }) === 'work');

  // ---------------------------------------------------------------- 3. 配置文件定位与符号链接仓库布局
  const layout = makeHome('layout');
  // 模拟真机：~/.agents 下的 tools/skills 是指向仓库的符号链接，仓库不在 ~/.agents 里面。
  fs.mkdirSync(path.join(layout.agents, 'repo'), { recursive: true });
  // Windows 默认不允许普通用户创建符号链接（需开发者模式或管理员）。
  // 真实机器上用的是目录联接（junction），两者对路径解析等价，故按平台择优；
  // 这里复用与 scripts/link-agents.mjs 相同的降级策略，避免本机测试因权限假失败。
  const makeDirLink = (target, linkPath) => {
    try {
      fs.symlinkSync(target, linkPath, 'dir');
    } catch (err) {
      if (process.platform === 'win32' && (err.code === 'EPERM' || err.code === 'EACCES')) {
        fs.symlinkSync(target, linkPath, 'junction');
        return;
      }
      throw err;
    }
  };
  makeDirLink(path.join(REPO, 'tools'), path.join(layout.agents, 'tools'));
  makeDirLink(path.join(REPO, 'skills'), path.join(layout.agents, 'skills'));
  layout.write('local.json', { paths: { 'asset-repo': '/layout/asset-repo' } });
  const symlinked = path.join(layout.agents, 'tools', 'lib', 'tool-paths.mjs');
  check('L1 符号链接布局下 tool-paths.mjs 通道存在', fs.existsSync(symlinked));
  const viaLink = nodeRun([symlinked, 'get', 'paths.asset-repo'], { env: { HOME: layout.home, USERPROFILE: layout.home } });
  check('L2 经符号链接调用也能读到本机配置（历史 Bug：曾指向 <repo>/config/tool-paths.json）',
    viaLink.code === 0 && posixSame(viaLink.out, '/layout/asset-repo'), `code=${viaLink.code} out=${viaLink.out} err=${viaLink.err}`);
  check('L2b 经符号链接调用不把提示写进 stdout', posixSame(viaLink.out, '/layout/asset-repo'), viaLink.out);

  // Python 侧同样要走符号链接路径（~/.agents/tools/lib/tool_paths.py），验证它也不再拼 <repo>/config。
  if (hasPython) {
    const pyLink = path.join(layout.agents, 'tools', 'lib', 'tool_paths.py');
    const pyViaLink = spawnSync('python3', [pyLink, 'get', 'paths.asset-repo'], {
      encoding: 'utf8', timeout: 20000, env: cleanEnv({ HOME: layout.home, USERPROFILE: layout.home })
    });
    assert.ifError(pyViaLink.error);
    check('L3 经符号链接调用 Python 也读到本机配置', pyViaLink.status === 0 && (pyViaLink.stdout || '').trim() === '/layout/asset-repo',
      `code=${pyViaLink.status} out=${pyViaLink.stdout} err=${pyViaLink.stderr}`);
    check('L3b Python 经符号链接调用不把提示写进 stdout', !(pyViaLink.stdout || '').includes('只读回退'), pyViaLink.stdout);
  }

  // ---------------------------------------------------------------- 4. 旧配置只读回退 + 提示只走 stderr
  const legacy = makeHome('legacy');
  legacy.write('tool-paths.json', { paths: { 'asset-repo': '/legacy/repo', profile: 'work' } });
  const legacyEnv = { HOME: legacy.home, USERPROFILE: legacy.home };
  const legacyJson = nodeRun([CONFIG, 'get', 'paths.asset-repo', '--json'], { env: legacyEnv });
  check('B1 只有旧文件时仍能读到值', legacyJson.code === 0 && JSON.parse(legacyJson.out).value === '/legacy/repo',
    `code=${legacyJson.code} out=${legacyJson.out} err=${legacyJson.err}`);
  check('B2 旧文件回退被标成 legacy', JSON.parse(legacyJson.out).source.startsWith('legacy:'), legacyJson.out);
  check('B3 迁移提示只走 stderr', legacyJson.err.includes('只读回退') && !legacyJson.out.includes('只读回退'),
    `stdout=${JSON.stringify(legacyJson.out)} stderr=${JSON.stringify(legacyJson.err)}`);
  check('B4 提示给了可执行的 migrate 命令', /config\.mjs migrate/.test(legacyJson.err), legacyJson.err);
  check('B5 --json 输出仍可被解析（提示没混进 stdout）', (() => {
    try { JSON.parse(legacyJson.out); return true; } catch { return false; }
  })());
  const quiet = nodeRun([CONFIG, 'get', 'paths.asset-repo'], { env: { ...legacyEnv, AGENT_CONFIG_QUIET: '1' } });
  check('B6 AGENT_CONFIG_QUIET=1 静默提示', !quiet.err.includes('只读回退') && posixSame(quiet.out, '/legacy/repo'),
    `out=${quiet.out} err=${quiet.err}`);
  const legacyProfile = cfg.explainConfig('host.profile', { home: legacy.home, silent: true });
  check('B7 旧文件里的 paths.profile 仍被识别', legacyProfile.value === 'work', JSON.stringify(legacyProfile));

  // local.json 出现后不再回退旧文件（"当且仅当 local.json 不存在"）
  legacy.write('local.json', { paths: { 'asset-repo': '/new/repo' } });
  const both = nodeRun([CONFIG, 'get', 'paths.asset-repo'], { env: legacyEnv });
  check('B8 local.json 存在时不再读旧文件', posixSame(both.out, '/new/repo') && !both.err.includes('只读回退'), `out=${both.out} err=${both.err}`);

  // 显式指定优先且不打扰
  const explicit = makeHome('explicit');
  explicit.write('tool-paths.json', { paths: { 'asset-repo': '/fallback/x' } });
  const pinned = path.join(explicit.home, 'pinned.json');
  fs.writeFileSync(pinned, JSON.stringify({ paths: { 'asset-repo': '/pinned/repo' } }));
  const explicitEnv = { HOME: explicit.home, USERPROFILE: explicit.home, AGENT_LOCAL_CONFIG: pinned };
  const explicitRun = nodeRun([CONFIG, 'get', 'paths.asset-repo'], { env: explicitEnv });
  check('B9 AGENT_LOCAL_CONFIG 优于回退', posixSame(explicitRun.out, '/pinned/repo') && explicitRun.err === '',
    `out=${explicitRun.out} err=${explicitRun.err}`);
  const flagRun = nodeRun([CONFIG, 'get', 'paths.asset-repo', '--config', pinned],
    { env: { HOME: explicit.home, USERPROFILE: explicit.home } });
  check('B10 --config 优于 AGENT_LOCAL_CONFIG', posixSame(flagRun.out, '/pinned/repo'), `out=${flagRun.out} err=${flagRun.err}`);
  // --home 必须真的隔离：legacy.home 里只有旧文件，宿主机上则有真实配置，两者答案不能一样。
  const agentsHomeRun = nodeRun([CONFIG, 'get', 'paths.asset-repo', '--home', legacy.home]);
  check('B11 --home 让结果与宿主机无关', posixSame(agentsHomeRun.out, '/new/repo'), `out=${agentsHomeRun.out} err=${agentsHomeRun.err}`);

  // ---------------------------------------------------------------- 5. 解析精度：agentsHome 不会出现双层 .agents
  check('H1 agentsHome 参数优先于环境变量', cfg.resolveAgentsHome({ agentsHome: path.join(os.tmpdir(), 'x', '.agents') }) === path.join(os.tmpdir(), 'x', '.agents'));
  // 这里必须用跨平台路径：写死 /tmp/x 在 Windows 上会被 path.resolve 补成当前盘符，
  // 断言比的是两个不同的东西，测出来的失败跟实现无关。
  const probeHome = path.join(os.tmpdir(), 'agents-home-probe');
  check('H2 传 HOME 时补成 HOME/.agents', cfg.resolveAgentsHome({ home: probeHome }) === path.join(probeHome, '.agents'));
  check('H3 历史 Bug：不再拼成 <home>/.agents/.agents',
    !cfg.resolveAgentsHome({ home: probeHome }).includes(`.agents${path.sep}.agents`), cfg.resolveAgentsHome({ home: probeHome }));
  const probeAgents = path.join(probeHome, '.agents');
  check('H4 已带 .agents 的路径不会被再加一层',
    cfg.resolveAgentsHome({ agentsHome: probeAgents }) === probeAgents, cfg.resolveAgentsHome({ agentsHome: probeAgents }));

  // ---------------------------------------------------------------- 6. secrets：拒绝从本机配置读，validate 拦截
  const secHome = makeHome('secrets');
  secHome.write('local.json', { secrets: { grs: { 'api-key': 'fixture-local-leak' } }, paths: { 'asset-repo': '/sec/repo' } });
  const secVal = cfg.explainConfig('secrets.grs.api-key', { home: secHome.home, silent: true });
  check('S1 secrets 永不从本机配置读', secVal.value === undefined && secVal.source !== 'local:secrets.grs.api-key', JSON.stringify(secVal));
  check('S1b secrets 被标记为敏感', secVal.sensitive === true);
  const secValidate = cfg.validateLocalConfig({ home: secHome.home });
  check('S2 validate 拦截本机配置里的 secrets.*', secValidate.errors.some(e => e.includes('secrets.grs.api-key')),
    JSON.stringify(secValidate.errors));
  const regValidateSec = cfg.validateRegistry();
  check('S3 registry 侧 secrets 规则零错误', regValidateSec.errors.length === 0, regValidateSec.errors.join(' | '));

  // listResolved 打码
  const listed = cfg.listResolved({ home: secHome.home });
  check('S4 list 输出会打码敏感项', listed.entries.every(e => !e.sensitive || e.value === null || /\*/.test(String(e.value))),
    JSON.stringify(listed.entries.filter(e => e.sensitive).slice(0, 2)));
  check('S4b list 覆盖全部登记键', listed.entries.length === reg.keys.length, `${listed.entries.length} vs ${reg.keys.length}`);

  // env 提供的密钥在 list 里必须打码
  const masked = cfg.maskSecret('key-abcdef1234567890');
  check('S5 maskSecret 保留首尾、中间打码', masked.startsWith('key') && masked.endsWith('890') && masked.includes('*'), masked);
  check('S5b maskSecret 对短串全打码不泄长度外信息', cfg.maskSecret('abc') === '****', cfg.maskSecret('abc'));

  // ---------------------------------------------------------------- 7. 本机配置类型校验
  const typeHome = makeHome('types');
  typeHome.write('local.json', {
    runtime: { 'model-ttl-hours': '不是数字', 'model-timeout-ms': 1.5 },
    host: { platform: 'beos' },
    paths: { 'container-external': [1, 'ok'] }
  });
  const typeErrors = cfg.validateLocalConfig({ home: typeHome.home }).errors.join(' | ');
  check('T1 number 键给字符串要报错', /runtime\.model-ttl-hours/.test(typeErrors), typeErrors);
  check('T2 integer 键给小数要报错', /runtime\.model-timeout-ms/.test(typeErrors), typeErrors);
  check('T3 enum 越界要报错', /host\.platform/.test(typeErrors), typeErrors);
  check('T4 数组元素类型要报错', /paths\.container-external/.test(typeErrors), typeErrors);

  // ---------------------------------------------------------------- 7b. 本机配置写的路径必须在本机真实存在
  // 起因：从开发主机同步来的 local.json 里留着一批 E:/、F:/ 盘符路径，本机（macOS）没有这些盘，
  // 但「有值就算已配置」让它们一路绿灯——假通过。这里守的就是「配了值就要验存在」。
  const pathHome = makeHome('paths-exist');
  pathHome.write('local.json', {
    paths: { 'asset-repo': path.join(pathHome.home, '不存在的仓库') },
    roots: { 'image-archive': pathHome.home },           // 真实存在：不该报
    tools: { 'idm.exe': path.join(pathHome.home, '不存在.exe') } // 仅 Windows 键：本机不报
  });
  const pathVal = cfg.validateLocalPaths({ home: pathHome.home });
  const pathWarn = pathVal.warnings.join(' | ');
  check('E1 配了 path 键但本机不存在要报出来', /paths\.asset-repo/.test(pathWarn), pathWarn);
  check('E2 真实存在的路径不报', !/roots\.image-archive/.test(pathWarn), pathWarn);
  check('E3 声明不支持本平台的键跳过（Windows 专用键在 macOS 不报）',
    process.platform === 'win32' || !/tools\.idm\.exe/.test(pathWarn), pathWarn);
  // 这条断言不能只认两种键名：Windows 上 tools.idm.exe 本来就该被查（它正是给那台机器的），
  // 漏掉它会把「平台相关的键正确生效」判成失败——本机 macOS 跑绿、开发主机一拉就红，就是这么来的。
  const expectKeys = process.platform === 'win32'
    ? ['paths.asset-repo', 'roots.image-archive', 'tools.idm.exe']
    : ['paths.asset-repo', 'roots.image-archive'];
  check('E4 存在性检查只收「配了值」的键，没配的 path 键不进结果',
    pathVal.entries.length === expectKeys.length && expectKeys.every(k => pathVal.entries.some(e => e.key === k)),
    JSON.stringify(pathVal.entries.map(e => e.key)));
  check('E5 逐键结果标出 exists 真假', pathVal.entries.some(e => e.key === 'paths.asset-repo' && e.exists === false), 
    JSON.stringify(pathVal.entries));
  check('E6 类型不符的路径值由类型校验负责、存在性检查不跟着报', 
    cfg.validateLocalPaths({ home: typeHome.home }).warnings.every(w => !/container-external/.test(w)),
    JSON.stringify(cfg.validateLocalPaths({ home: typeHome.home }).warnings));

  // 环境变量来源的临时覆盖不参与存在性检查（否则每次 AGENT_ASSET_REPO=/tmp/x 都会刷警告）
  const envPathRun = nodeRun([CONFIG, 'get', 'paths.asset-repo', '--json'],
    { env: { HOME: pathHome.home, USERPROFILE: pathHome.home, AGENT_ASSET_REPO: '/dev/null/不存在的仓库' } });
  check('E7 环境变量覆盖生效（上面的「不查环境变量」正是要绕开这种临时值）',
    envPathRun.code === 0 && JSON.parse(envPathRun.out).source === 'env:AGENT_ASSET_REPO', envPathRun.out);

  // 没有本机配置文件时安静返回，不凭空报错
  const noCfgHome = makeHome('paths-nocfg');
  const noCfgVal = cfg.validateLocalPaths({ home: noCfgHome.home });
  check('E8 本机配置不存在时不报任何路径问题', noCfgVal.exists === false && noCfgVal.warnings.length === 0 && noCfgVal.errors.length === 0,
    JSON.stringify(noCfgVal));

  // 敏感键里的路径：要报，但文案里不能出现原值
  const secPathHome = makeHome('paths-secret');
  const secretDir = path.join(secPathHome.home, '凭证目录-不该出现在文案里');
  secPathHome.write('local.json', { secrets: { grs: { 'api-key': secretDir } } });
  const secPathWarn = cfg.validateLocalPaths({ home: secPathHome.home }).warnings.join(' | ');
  check('E9 敏感键的失效路径要报', /secrets\.grs\.api-key/.test(secPathWarn), secPathWarn);
  check('E10 敏感键报错文案不含原值', !secPathWarn.includes('凭证目录-不该出现在文案里'), secPathWarn);
  check('E11 敏感键不掩盖它仍是「类型不符」（join 到 validateLocalConfig 才报类型）',
    cfg.validateLocalConfig({ home: secPathHome.home }).errors.some(e => /secrets\.grs\.api-key/.test(e)),
    JSON.stringify(cfg.validateLocalConfig({ home: secPathHome.home }).errors));

  // 敏感键收窄：API key 这类串不是路径，逐条查会稳定误报，把真问题淹掉；只有路径形态才查。
  const secKeyHome = makeHome('paths-secret-token');
  secKeyHome.write('local.json', { secrets: { gemini: { 'api-key': 'fixture-key-not-a-path' } } });
  check('E12 敏感键里的普通密钥串不做存在性检查',
    cfg.validateLocalPaths({ home: secKeyHome.home }).warnings.length === 0,
    JSON.stringify(cfg.validateLocalPaths({ home: secKeyHome.home }).warnings));

  // peers.* 是对端主机与网络共享：今天没连 VPN 不该被报成配置抄错
  const peerHome = makeHome('paths-peers');
  peerHome.write('local.json', { peers: { mailbox: { share: '\\\\SERVER\\share\\today-offline' } } });
  check('E13 peers.* 的共享路径豁免存在性检查',
    cfg.validateLocalPaths({ home: peerHome.home }).warnings.length === 0,
    JSON.stringify(cfg.validateLocalPaths({ home: peerHome.home }).warnings));

  // ---------------------------------------------------------------- 8. migrate 无损且不搬密钥
  const migHome = makeHome('migrate');
  const migFrom = migHome.write('tool-paths.json', {
    host: { role: 'personal' },
    paths: { profile: 'personal', 'asset-repo': '/mig/repo', 'container-external': ['vendor-a'] },
    secrets: { grs: { 'api-key': 'fixture-must-not-migrate' } }
  });
  const migTo = path.join(migHome.configDir, 'local.json');
  const mig = cfg.migrateLocalConfig({ home: migHome.home });
  check('M1 migrate 落盘成功', mig.status === 'migrated' && fs.existsSync(migTo), JSON.stringify(mig.status));
  const migData = JSON.parse(fs.readFileSync(migTo, 'utf8'));
  check('M2 原键值逐一保留', migData.paths['asset-repo'] === '/mig/repo' && migData.host.role === 'personal', JSON.stringify(migData));
  check('M3 数组原样保留', JSON.stringify(migData.paths['container-external']) === '["vendor-a"]');
  check('M4 paths.profile 规范化到 host.profile 且旧键保留',
    migData.host.profile === 'personal' && migData.paths.profile === 'personal', JSON.stringify(migData));
  check('M5 密钥不迁移', !JSON.stringify(migData).includes('fixture-must-not-migrate'), JSON.stringify(migData));
  check('M6 旧文件有备份', mig.backup !== null && fs.existsSync(mig.backup), String(mig.backup));
  check('M6b 旧文件本身没被删改', JSON.parse(fs.readFileSync(migFrom, 'utf8')).secrets.grs['api-key'] === 'fixture-must-not-migrate');
  const again = cfg.migrateLocalConfig({ home: migHome.home });
  check('M7 目标已存在时不覆盖', again.status === 'target-exists', again.status);
  const forced = cfg.migrateLocalConfig({ home: migHome.home, force: true });
  check('M8 --force 才覆盖且先备份', forced.status === 'migrated' && forced.backup !== null, JSON.stringify(forced.status));
  const dryHome = makeHome('migrate-dry');
  dryHome.write('tool-paths.json', { paths: { 'asset-repo': '/dry/repo' } });
  const dry = cfg.migrateLocalConfig({ home: dryHome.home, dryRun: true });
  check('M9 --dry-run 不落盘', dry.status === 'dry-run' && !fs.existsSync(path.join(dryHome.configDir, 'local.json')), dry.status);

  // ---------------------------------------------------------------- 9. CLI 契约
  const help = nodeRun([CONFIG, '--help'], { env: { HOME: null } });
  check('C1 config.mjs --help exit 0 且含「用法」', help.code === 0 && help.out.includes('用法'), `code=${help.code} out=${help.out.slice(0, 120)}`);
  const unknown = nodeRun([CONFIG, '--bogus']);
  check('C2 未知参数 exit 1 且含「未知参数」', unknown.code === 1 && unknown.err.includes('未知参数'), `code=${unknown.code} err=${unknown.err}`);
  check('C3 未知参数不打印 Node 堆栈', !/^\s+at .*\(node:/m.test(unknown.err), unknown.err);
  const missingKey = nodeRun([CONFIG, 'get']);
  check('C4 get 缺键名给出可执行提示', missingKey.code === 1 && missingKey.err.includes('get'), `code=${missingKey.code} err=${missingKey.err}`);
  // Windows 上 os.homedir() 读 USERPROFILE 而不是 HOME，只设 HOME 等于没隔离——
  // 宿主机上真实存在的旧配置会被读到，这条断言就变成在测宿主机而不是测代码。
  const unsetHome = makeHome('cli-unset').home;
  const unsetGet = nodeRun([CONFIG, 'get', 'paths.asset-repo'], { env: { HOME: unsetHome, USERPROFILE: unsetHome } });
  check('C5 未配置的键 get 时以 1 退出并给出片段', unsetGet.code === 1 && unsetGet.err.includes('paths.asset-repo'), `code=${unsetGet.code} err=${unsetGet.err}`);

  const tpHelp = nodeRun([TOOL_PATHS, '--help']);
  check('C6 tool-paths.mjs --help exit 0 且含「用法」', tpHelp.code === 0 && tpHelp.out.includes('用法'), tpHelp.out.slice(0, 120));
  const tpUnknown = nodeRun([TOOL_PATHS, '--bogus']);
  check('C7 tool-paths.mjs 未知参数 exit 1 且含「未知参数」', tpUnknown.code === 1 && tpUnknown.err.includes('未知参数'), tpUnknown.err);
  check('C8 tool-paths.mjs 未知参数无堆栈', !/^\s+at .*\(node:/m.test(tpUnknown.err), tpUnknown.err);
  const tpList = nodeRun([TOOL_PATHS, 'list', '--home', h1.home, '--json']);
  check('C9 tool-paths.mjs list --json 可解析', (() => {
    try { return Array.isArray(JSON.parse(tpList.out).entries); } catch { return false; }
  })(), tpList.out.slice(0, 200) + tpList.err);

  const genHelp = nodeRun([GEN, '--help']);
  check('C10 gen-config-templates --help exit 0 且含「用法」', genHelp.code === 0 && genHelp.out.includes('用法'), genHelp.out.slice(0, 120));
  const genUnknown = nodeRun([GEN, '--bogus']);
  check('C11 gen-config-templates 未知参数 exit 1 且含「未知参数」', genUnknown.code === 1 && genUnknown.err.includes('未知参数'), genUnknown.err);

  // 最常见的调用形态：不加任何参数（MCP / 管道直接调），必须 exit 0 不炸
  const noArgs = nodeRun([CONFIG]);
  check('C12 无参数打印用法并 exit 0', noArgs.code === 0 && noArgs.out.includes('用法'), `code=${noArgs.code}`);

  // ---------------------------------------------------------------- 10. 模板无漂移
  const drift = nodeRun([GEN, '--check']);
  check('G1 模板与注册表一致（--check exit 0）', drift.code === 0, `code=${drift.code}\n${drift.out}\n${drift.err}`);

  // 在临时副本上验证生成器两侧：缺文件 -> 漂移；生成后 -> 一致；删掉 secrets -> 立刻漂移
  const tmpRepo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cfg-repo-')));
  fs.mkdirSync(path.join(tmpRepo, 'config'), { recursive: true });
  fs.copyFileSync(REGISTRY, path.join(tmpRepo, 'config', 'registry.json'));
  const genEnv = { AGENT_CONFIG_REPO_ROOT: tmpRepo };
  const genMissing = nodeRun([GEN, '--check'], { env: genEnv });
  check('G2 副本缺模板时 --check 报漂移', genMissing.code === 1 && genMissing.err.includes('漂移'), `code=${genMissing.code} err=${genMissing.err}`);
  const genWrite = nodeRun([GEN], { env: genEnv });
  check('G3 副本上生成成功', genWrite.code === 0, genWrite.err);
  const genCheck = nodeRun([GEN, '--check'], { env: genEnv });
  check('G4 生成后 --check 通过', genCheck.code === 0, genCheck.out + genCheck.err);
  const localText = fs.readFileSync(path.join(tmpRepo, 'config', 'local.example.json'), 'utf8');
  const envText = fs.readFileSync(path.join(tmpRepo, 'config', 'env.example'), 'utf8');
  check('G5 local.example.json 不含任何 secrets 键', !/"secrets"|secrets\./.test(localText), localText.slice(0, 200));
  check('G6 local.example.json 是合法 JSON', (() => {
    try { JSON.parse(localText); return true; } catch { return false; }
  })());
  check('G7 env.example 覆盖全部标准环境变量', reg.keys.filter(k => k.env).every(k => new RegExp(`^#?${k.env}=`, 'm').test(envText)),
    reg.keys.filter(k => k.env && !new RegExp(`^#?${k.env}=`, 'm').test(envText)).map(k => k.env).join(','));
  check('G8 env.example 的敏感行默认注释掉', secrets.filter(k => k.env).every(k => new RegExp(`^#${k.env}=`, 'm').test(envText)),
    secrets.filter(k => k.env && !new RegExp(`^#${k.env}=`, 'm').test(envText)).map(k => k.env).join(','));
  check('G9 env.example 标出让位给本机配置的键', envText.includes('仅配置键') && envText.includes('paths.handoff-root'));
  check('G10 模板生成器输出可重现（连跑两次内容一致）', (() => {
    const before = fs.readFileSync(path.join(tmpRepo, 'config', 'local.example.json'), 'utf8');
    nodeRun([GEN], { env: genEnv });
    return fs.readFileSync(path.join(tmpRepo, 'config', 'local.example.json'), 'utf8') === before;
  })());
  check('G11 内存里的模板与磁盘一致（buildTemplates 无副作用差异）', (() => {
    const built = buildTemplates();
    return fs.readFileSync(path.join(REPO, 'config', 'local.example.json'), 'utf8') === built[path.join(REPO, 'config', 'local.example.json')]
      && fs.readFileSync(path.join(REPO, 'config', 'env.example'), 'utf8') === built[path.join(REPO, 'config', 'env.example')];
  })());
  fs.rmSync(tmpRepo, { recursive: true, force: true });

  // ---------------------------------------------------------------- 11. Node 与 Python 结果一致
  if (hasPython) {
    const crossHome = makeHome('cross');
    crossHome.write('local.json', {
      host: { role: 'personal', profile: 'work' },
      paths: { 'asset-repo': '/cross/repo', profile: 'work' },
      runtime: { 'model-ttl-hours': 24, 'config-quiet': true }
    });
    const keys = ['host.role', 'host.profile', 'paths.asset-repo', 'runtime.model-ttl-hours',
      'runtime.config-quiet', 'endpoints.grs.base-url', 'paths.handoff-root'];
    const nodeVals = {};
    for (const k of keys) nodeVals[k] = cfg.explainConfig(k, { home: crossHome.home, silent: true });
    const mismatches = [];
    for (const k of keys) {
      const r = nodeRun(['-e',
        `const m=await import(${JSON.stringify(`file://${CONFIG.replace(/\\/g, '/')}`)});`
        + `const i=m.explainConfig(${JSON.stringify(k)},{home:${JSON.stringify(crossHome.home)},silent:true});`
        + 'process.stdout.write(JSON.stringify({value:i.value===undefined?null:i.value,source:i.source}));'
      ], { env: { HOME: crossHome.home, USERPROFILE: crossHome.home } });
      const rr = pyRun(['get', k, '--json'], { env: { HOME: crossHome.home, USERPROFILE: crossHome.home } });
      const pyVal = rr.code === 0 ? JSON.parse(rr.out).value : null;
      const pySource = rr.code === 0 ? JSON.parse(rr.out).source : null;
      const nodeVal = JSON.parse(r.out).value;
      const nodeSource = JSON.parse(r.out).source;
      if (JSON.stringify(pyVal) !== JSON.stringify(nodeVal)) mismatches.push(`${k}: node=${JSON.stringify(nodeVal)} py=${JSON.stringify(pyVal)}`);
      // 出处口径：Python 的 legacy:/local:/env:/registry-default/fallback 与 Node 同名
      if (pySource !== nodeSource && !(nodeVal === null)) mismatches.push(`${k}: source node=${nodeSource} py=${pySource}`);
    }
    check('X1 Node 与 Python 取值与出处一致', mismatches.length === 0, mismatches.join(' | '));

    // 直接执行 .py 依赖 POSIX 的 shebang/执行位；Windows 上 CreateProcess 不按 shebang 执行 .py（EFTYPE）。
    // Windows 走 pyRun（python3 <script>）验证 CLI，shebang 执行位只在 POSIX 上验证。
    if (process.platform !== 'win32') {
      const pyDirect = spawnSync(PY, ['--help'], { cwd: REPO, encoding: 'utf8', env: cleanEnv() });
      assert.ifError(pyDirect.error);
      check('X1a .py 可直接执行（有 shebang 与执行位）', pyDirect.status === 0 && (pyDirect.stdout || '').includes('用法'),
        `code=${pyDirect.status} out=${(pyDirect.stdout || '').slice(0, 120)} err=${(pyDirect.stderr || '').slice(0, 200)}`);
    }

    const pyHelp = pyRun(['--help']);
    check('X2 Python CLI --help exit 0 且含「用法」', pyHelp.code === 0 && pyHelp.out.includes('用法'), pyHelp.out.slice(0, 120));
    const pyUnknown = pyRun(['--bogus']);
    check('X3 Python CLI 未知参数 exit 1 且含「未知参数」', pyUnknown.code === 1 && pyUnknown.err.includes('未知参数'), pyUnknown.err);
    check('X3b Python 未知参数无堆栈', !/Traceback/.test(pyUnknown.err), pyUnknown.err);

    const pyLegacy = makeHome('py-legacy');
    pyLegacy.write('tool-paths.json', { paths: { 'asset-repo': '/py-legacy/repo' } });
    const pyLegacyRun = pyRun(['get', 'paths.asset-repo', '--json'],
      { env: { HOME: pyLegacy.home, USERPROFILE: pyLegacy.home } });
    check('X4 Python 也认旧配置回退', pyLegacyRun.code === 0 && JSON.parse(pyLegacyRun.out).value === '/py-legacy/repo',
      pyLegacyRun.out + pyLegacyRun.err);
    check('X5 Python 迁移提示也只走 stderr', pyLegacyRun.err.includes('只读回退') && !pyLegacyRun.out.includes('只读回退'),
      `out=${pyLegacyRun.out} err=${pyLegacyRun.err}`);
    const pyQuiet = pyRun(['get', 'paths.asset-repo'],
      { env: { HOME: pyLegacy.home, USERPROFILE: pyLegacy.home, AGENT_CONFIG_QUIET: '1' } });
    check('X6 Python 遵守 AGENT_CONFIG_QUIET=1', pyQuiet.err === '' && posixSame(pyQuiet.out, '/py-legacy/repo'),
      `out=${pyQuiet.out} err=${pyQuiet.err}`);
  } else {
    check('X0 未找到 python3', true);
    process.stdout.write('跳过 Python 一致性用例：本机没有 python3\n');
  }

  process.stdout.write(`配置内核回归：${checks} 项全部通过${hasPython ? '' : '（Python 用例已跳过）'}\n`);
} catch (e) {
  process.stderr.write(`配置内核回归失败（已执行 ${checks} 项检查）\n${e && e.stack ? e.stack : e}\n`);
  process.exitCode = 1;
}
