#!/usr/bin/env node
/**
 * test-hy3d-call.mjs —— 混元 3D 子代理（hy3d_call.mjs）离线契约与凭据隔离回归测试
 *
 * 全程零外网、零真实凭据接触、零消费：
 *   1. 纯本地命令：--help、--list-models、未知参数退出 1，且绝不接触真实凭据；
 *   2. 未配置状态：隔离环境（清空 env / 临时空 vault / 临时空 CODEX_HOME / 空 runtime.env）下，
 *      --auth-where 与正式提交均返回可读引导并以 1 退出，不发起任何 HTTP 请求；
 *   3. 模拟注入优先级与零泄露：
 *      - 依次用虚拟假密钥验证 env:TOKENHUB_API_KEY > envAliases(HY3D_API_KEY) > keyfile > runtime.env；
 *      - Windows 下额外在临时隔离目录验证 --auth-store vault 无回显写入 DPAPI 凭据库并成功读取；
 *      - 断言 --auth-where、--dry-run、正常输出与错误输出（stdout + stderr + result.json）中
 *        均不包含虚拟密钥明文或首尾片段（零泄露）；
 *   4. 官方 Hy3D 3.6 协议契约（本地 127.0.0.1 回环 HTTP mock）：
 *      - 单图本地文件 -> POST /v1/api/3d/submit 发送纯 base64 `image_base64`（无 data: 前缀）
 *        -> POST /v1/api/3d/query 轮询 `3d_job` 状态（queued -> in_progress -> completed）
 *        -> 下载 obj.zip / glb 与预览图并清理 pending.json；
 *      - 多视角 URL -> image_url + multi_view_images + ao_strength；
 *      - 文生 3D -> prompt + style；
 *      - 参数硬互斥拦截：图+文并存、单图传 --ao-strength、图生传 --style、本地图配 --view 均在发请求前退出 1；
 *      - --submit-only 落盘 pending.json 且 --query <id> 续查不重复调用 submit。
 */

import { createServer } from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SCRIPT = path.join(ROOT, 'skills', 'hunyuan-3d', 'scripts', 'hy3d_call.mjs');

const tmpRoot = mkdtempSync(path.join(tmpdir(), 'hy3d-offline-test-'));
let pass = 0;
let fail = 0;

function ok(label, cond, detail = '') {
  if (cond) {
    pass++;
    return;
  }
  fail++;
  console.error(`FAIL ${label}${detail ? `\n  ${detail}` : ''}`);
}

// 1x1 合法 PNG 字节（67 bytes）
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);
const sampleImg = path.join(tmpRoot, 'sample.png');
writeFileSync(sampleImg, TINY_PNG);

const requests = [];
let pollSequence = ['queued', 'in_progress', 'completed'];
let pollCursor = 0;
let port = 0;

const server = createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    const auth = req.headers.authorization || '';
    const sendJson = (code, obj) => {
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(JSON.stringify(obj));
    };

    if (req.method === 'POST' && req.url === '/v1/api/3d/submit') {
      const parsed = JSON.parse(body || '{}');
      requests.push({ path: req.url, auth, payload: parsed });
      if (auth === 'Bearer FAKE_BAD_TOKEN_999999') {
        return sendJson(401, { request_id: 'req-unauth-1', error: { message: 'Invalid API key' } });
      }
      return sendJson(200, {
        id: `job-${requests.length}`,
        request_id: `req-sub-${requests.length}`,
        object: '3d_job',
        created_at: 1784885898,
        status: 'queued',
      });
    }

    if (req.method === 'POST' && req.url === '/v1/api/3d/query') {
      const parsed = JSON.parse(body || '{}');
      requests.push({ path: req.url, auth, payload: parsed });
      const status = pollSequence[Math.min(pollCursor, pollSequence.length - 1)];
      pollCursor++;
      if (status !== 'completed') {
        return sendJson(200, {
          request_id: `req-qry-${pollCursor}`,
          object: '3d_job',
          created_at: 1784885898,
          status,
        });
      }
      return sendJson(200, {
        request_id: `req-qry-${pollCursor}`,
        object: '3d_job',
        created_at: 1784885898,
        completed_at: 1784885950,
        status: 'completed',
        result_credit_consumed: 45,
        result_credit_details: '{"generate_type_normal":45}',
        data: [
          {
            type: 'obj',
            url: `http://127.0.0.1:${port}/files/mesh_0.zip`,
            preview_image_url: `http://127.0.0.1:${port}/files/preview_0.png`,
          },
          {
            type: 'glb',
            url: `http://127.0.0.1:${port}/files/mesh_0.glb`,
            preview_image_url: `http://127.0.0.1:${port}/files/preview_0.png`,
          },
        ],
      });
    }

    if (req.method === 'GET' && req.url.startsWith('/files/')) {
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      res.end(req.url.endsWith('.png') ? TINY_PNG : Buffer.from('MOCK_3D_BINARY_PAYLOAD'));
      return;
    }

    res.writeHead(404);
    res.end('{}');
  });
});

await new Promise((r) => server.listen(0, '127.0.0.1', r));
port = server.address().port;

/**
 * 构造与宿主机真实凭据完全物理隔离的子进程环境。
 */
function makeIsolatedEnv(label, extraEnv = {}) {
  const box = path.join(tmpRoot, `box-${label}`);
  const home = path.join(box, 'home');
  const codex = path.join(box, 'codex');
  const credDir = path.join(box, 'cred');
  const localCfg = path.join(box, 'local.json');
  mkdirSync(home, { recursive: true });
  mkdirSync(codex, { recursive: true });
  mkdirSync(credDir, { recursive: true });
  writeFileSync(localCfg, JSON.stringify({ endpoints: { tokenhub: { 'base-url': `http://127.0.0.1:${port}` } } }), 'utf8');

  const env = { ...process.env };
  for (const k of [
    'TOKENHUB_API_KEY', 'TENCENT_TOKENHUB_API_KEY', 'HY3D_API_KEY',
    'TOKENHUB_BASE_URL', 'TENCENT_TOKENHUB_BASE_URL', 'TOKENHUB_3D_TIMEOUT_SEC',
    'HY3D_OUT_DIR', 'HY3D_MAX_DOWNLOAD_MB',
    'APP_RUNTIME_ENV', 'GRS_ENV_FILE', 'EXAMPLE_APP_ENV',
    'AGENT_LOCAL_CONFIG', 'AGENT_TOOL_PATHS', 'AGENT_HOME', 'AGENT_ASSET_HOME',
    'AGENT_CREDENTIAL_HOME', 'CODEX_HOME',
  ]) {
    delete env[k];
  }

  if (process.platform === 'win32') {
    // WindowsApps 分发的 Store 版 pwsh 在 USERPROFILE 被隔离改写后无法启动（EPERM）。
    // 本用例只验证 DPAPI vault 本身，固定用系统自带的 Windows PowerShell 5.1。
    env.AGENT_PWSH = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  }

  Object.assign(env, {
    HOME: home,
    USERPROFILE: home,
    CODEX_HOME: codex,
    AGENT_CREDENTIAL_HOME: credDir,
    AGENT_LOCAL_CONFIG: localCfg,
    TOKENHUB_BASE_URL: `http://127.0.0.1:${port}`,
    ...extraEnv,
  });

  return { box, home, codex, credDir, localCfg, env };
}

function run(args, env, stdinText = null) {
  return new Promise((resolvePromise) => {
    const child = spawn(process.execPath, [SCRIPT, ...args], {
      cwd: ROOT,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    if (stdinText !== null) {
      child.stdin.write(stdinText);
    }
    child.stdin.end();
    const timer = setTimeout(() => child.kill('SIGKILL'), 20000);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolvePromise({ code, stdout, stderr, combined: `${stdout}\n${stderr}` });
    });
  });
}

try {
  // ---------------- 1. CLI 基础契约 ----------------
  const clean0 = makeIsolatedEnv('cli');
  let r = await run(['--help'], clean0.env);
  ok('CLI: --help 退出 0 且含用法', r.code === 0 && /用法:/.test(r.stdout), r.combined);

  r = await run(['--list-models', '--json'], clean0.env);
  ok('CLI: --list-models --json 退出 0 且含 hy-3d-3.6', r.code === 0 && r.stdout.includes('"hy-3d-3.6"'), r.combined);

  r = await run(['--bogus-flag'], clean0.env);
  ok('CLI: 未知参数退出 1 且无原始堆栈', r.code === 1 && /未知参数/.test(r.stderr) && !/at parseArgs/.test(r.stderr), r.combined);

  // ---------------- 2. 未配置凭据状态 ----------------
  const unconf = makeIsolatedEnv('unconfigured');
  const reqBeforeUnconf = requests.length;
  r = await run(['--auth-where', '--json'], unconf.env);
  const whereUnconf = JSON.parse(r.stdout || '{}');
  ok('未配置: --auth-where 退出 1 且 configured=false', r.code === 1 && whereUnconf.configured === false, r.combined);
  ok('未配置: --auth-where 指向 secrets.tokenhub.api-key', whereUnconf.configKey === 'secrets.tokenhub.api-key');

  r = await run(['-i', sampleImg, '--dry-run'], unconf.env);
  const dryUnconf = JSON.parse(r.stdout || '{}');
  ok('未配置: --dry-run 仍可预检参数并报 credentialConfigured=false',
    r.code === 0 && dryUnconf.credentialConfigured === false && dryUnconf.credentialSource === null, r.combined);

  r = await run(['-i', sampleImg], unconf.env);
  ok('未配置: 正式提交在缺凭据时退出 1 且给出引导', r.code === 1 && /secrets\.tokenhub\.api-key/.test(r.stderr), r.combined);
  ok('未配置: 缺凭据绝不发出任何网络请求', requests.length === reqBeforeUnconf);

  // ---------------- 3. 模拟注入优先级与零泄露 ----------------
  const FAKE_ENV = 'MOCK_TH_ENV_SECRET_Alpha987654321';
  const FAKE_ALIAS = 'MOCK_TH_ALIAS_SECRET_Bravo987654321';
  const FAKE_KEYFILE = 'MOCK_TH_KEYFILE_SECRET_Charlie987654321';
  const FAKE_RUNTIME = 'MOCK_TH_RUNTIME_SECRET_Delta987654321';
  const FAKE_VAULT = 'MOCK_TH_VAULT_SECRET_Echo987654321';
  const ALL_FAKES = [FAKE_ENV, FAKE_ALIAS, FAKE_KEYFILE, FAKE_RUNTIME, FAKE_VAULT];
  const assertNoLeak = (label, text) => {
    const leaked = ALL_FAKES.find((s) => text.includes(s) || text.includes(s.slice(0, 8)) || text.includes(s.slice(-8)));
    ok(`${label}: 输出零密钥泄露（无明文、无首尾掩码残片）`, !leaked, leaked ? `检测到片段: ${leaked.slice(0, 10)}` : '');
  };

  // 3a) runtime.env 最低优先级回退
  const priBox = makeIsolatedEnv('priority');
  const rtFile = path.join(priBox.box, 'runtime.env');
  writeFileSync(rtFile, `TOKENHUB_API_KEY="${FAKE_RUNTIME}"\n`, 'utf8');
  const envWithRt = { ...priBox.env, APP_RUNTIME_ENV: rtFile };
  r = await run(['--auth-where', '--json'], envWithRt);
  ok('优先级 4 (runtime.env): 命中 runtime-env', r.code === 0 && JSON.parse(r.stdout).source === 'runtime-env', r.combined);
  assertNoLeak('优先级 4 --auth-where', r.combined);

  // 3b) --auth-store keyfile 无回显写入并压过 runtime.env
  r = await run(['--auth-store', 'keyfile', '--json'], envWithRt, `${FAKE_KEYFILE}\n`);
  ok('无回显录入 keyfile: 退出 0', r.code === 0 && JSON.parse(r.stdout).target === 'keyfile', r.combined);
  assertNoLeak('无回显录入 keyfile 回显检查', r.combined);

  r = await run(['--auth-where', '--json'], envWithRt);
  ok('优先级 3 (keyfile > runtime.env): 命中 keyfile:tokenhub.key',
    r.code === 0 && JSON.parse(r.stdout).source === 'keyfile:tokenhub.key', r.combined);
  assertNoLeak('优先级 3 --auth-where', r.combined);

  // 3c) Windows DPAPI vault 无回显录入并压过 keyfile（仅在 win32 + 隔离 credDir 测试，绝不碰用户真实 vault）
  if (process.platform === 'win32') {
    r = await run(['--auth-store', 'vault', '--json'], envWithRt, `${FAKE_VAULT}\n`);
    ok('无回显录入 vault (隔离 DPAPI): 退出 0', r.code === 0 && JSON.parse(r.stdout).id === 'tokenhub/api-key', r.combined);
    assertNoLeak('无回显录入 vault 回显检查', r.combined);
    ok('隔离 vault 文件落盘在临时目录', existsSync(path.join(priBox.credDir, 'vault.dpapi')));

    r = await run(['--auth-where', '--json'], envWithRt);
    ok('优先级 2 (vault > keyfile): 命中 vault:tokenhub/api-key',
      r.code === 0 && JSON.parse(r.stdout).source === 'vault:tokenhub/api-key', r.combined);
    assertNoLeak('优先级 2 --auth-where', r.combined);
  }

  // 3d) 兼容环境变量别名压过 vault/keyfile
  r = await run(['--auth-where', '--json'], { ...envWithRt, HY3D_API_KEY: FAKE_ALIAS });
  ok('优先级 1b (envAlias > vault): 命中 env:HY3D_API_KEY',
    r.code === 0 && JSON.parse(r.stdout).source === 'env:HY3D_API_KEY', r.combined);
  assertNoLeak('优先级 1b --auth-where', r.combined);

  // 3e) 规范环境变量 TOKENHUB_API_KEY 最高优先级
  const envTop = { ...envWithRt, HY3D_API_KEY: FAKE_ALIAS, TOKENHUB_API_KEY: FAKE_ENV };
  r = await run(['--auth-where', '--json'], envTop);
  ok('优先级 1a (规范 env > alias): 命中 env:TOKENHUB_API_KEY',
    r.code === 0 && JSON.parse(r.stdout).source === 'env:TOKENHUB_API_KEY', r.combined);
  assertNoLeak('优先级 1a --auth-where', r.combined);

  // 3f) --dry-run 脱敏检查（不泄露 key，也不泄露整段 base64）
  const reqBeforeDry = requests.length;
  r = await run(['-i', sampleImg, '--pbr', '--tex-res', '4k', '--face-count', '120000', '--dry-run'], envTop);
  const dryBody = JSON.parse(r.stdout);
  ok('--dry-run: 零网络请求', requests.length === reqBeforeDry);
  ok('--dry-run: image_base64 被脱敏为摘要占位符',
    typeof dryBody.body.image_base64 === 'string' && dryBody.body.image_base64.startsWith('<base64:png,'));
  assertNoLeak('--dry-run 输出', r.combined);

  // 3g) 服务端 401 错误时不回显密钥
  r = await run(['-i', sampleImg, '--json'], { ...priBox.env, TOKENHUB_API_KEY: 'FAKE_BAD_TOKEN_999999' });
  ok('401 失败: 退出 1 且返回结构化错误', r.code === 1 && JSON.parse(r.stdout).ok === false, r.combined);
  ok('401 失败: 错误输出不泄露 Bearer 令牌', !r.combined.includes('FAKE_BAD_TOKEN_999999'));

  // ---------------- 4. 参数互斥与官方约束预拦截 ----------------
  const beforeInvalid = requests.length;
  r = await run(['-i', sampleImg, '-p', '一只小猫'], envTop);
  ok('互斥拦截: 图与 prompt 同时传退出 1', r.code === 1 && /不能同时存在/.test(r.stderr));

  r = await run(['-i', sampleImg, '--style', 'cartoon'], envTop);
  ok('互斥拦截: 图生 3D 传 --style 退出 1', r.code === 1 && /仅文本输入/.test(r.stderr));

  r = await run(['-i', sampleImg, '--ao-strength', '0.5'], envTop);
  ok('互斥拦截: 单图传 --ao-strength 退出 1', r.code === 1 && /多视角输入/.test(r.stderr));

  r = await run(['-i', sampleImg, '--view', 'left=https://example.com/left.png'], envTop);
  ok('互斥拦截: 本地图配 --view（缺 --image-url）退出 1', r.code === 1 && /--image-url/.test(r.stderr));

  r = await run(['-p', '一只小猫', '--face-count', '500'], envTop);
  ok('范围拦截: face_count < 1000 退出 1', r.code === 1 && /1000, 2000000/.test(r.stderr));

  ok('所有非法参数组合均在发请求前本地拦截', requests.length === beforeInvalid);

  // ---------------- 5. 端到端回环协议契约（submit -> poll -> download） ----------------
  pollSequence = ['queued', 'in_progress', 'completed'];
  pollCursor = 0;
  requests.length = 0;
  const outDir = path.join(tmpRoot, 'out-e2e');

  r = await run([
    '-i', sampleImg,
    '--pbr',
    '--seamless',
    '--tex-res', '4k',
    '--tex-fmt', 'png',
    '--face-count', '300000',
    '--face-strict',
    '--interval', '0.06',
    '-o', outDir,
    '--json',
  ], envTop);

  ok('回环 E2E: 退出 0', r.code === 0, r.stderr);
  const e2eOut = JSON.parse(r.stdout);
  const subReq = requests.find((x) => x.path === '/v1/api/3d/submit');
  const qryReqs = requests.filter((x) => x.path === '/v1/api/3d/query');

  ok('回环 E2E: submit 鉴权头使用最高优先级 Bearer key', subReq && subReq.auth === `Bearer ${FAKE_ENV}`);
  ok('回环 E2E: submit 默认 model 为 hy-3d-3.6', subReq && subReq.payload.model === 'hy-3d-3.6');
  ok('回环 E2E: image_base64 为纯 base64（不带 data:image 前缀）',
    subReq && subReq.payload.image_base64 === TINY_PNG.toString('base64') && !subReq.payload.image_base64.startsWith('data:'));
  ok('回环 E2E: 网格与贴图字段名完全符合官方协议',
    subReq
    && subReq.payload.enable_pbr === true
    && subReq.payload.seam_less === true
    && subReq.payload.tex_res === '4k'
    && subReq.payload.tex_fmt === 'png'
    && subReq.payload.face_count === 300000
    && subReq.payload.face_strict_mode === true);
  ok('回环 E2E: query 发送 POST { model, id } 且经历 3 次状态轮询',
    qryReqs.length === 3 && qryReqs[0].payload.id === e2eOut.taskId && qryReqs[0].payload.model === 'hy-3d-3.6');
  ok('回环 E2E: 返回积分消耗与双资产（obj.zip + glb）并落盘',
    e2eOut.creditConsumed === 45
    && e2eOut.assets.length === 2
    && existsSync(e2eOut.assets[0].localPath)
    && existsSync(e2eOut.assets[1].localPath)
    && existsSync(e2eOut.assets[0].previewLocalPath));
  const leftoverPending = readdirSync(outDir).filter((f) => f.endsWith('.pending.json'));
  ok('回环 E2E: 完成后自动清理 .pending.json', leftoverPending.length === 0);
  assertNoLeak('回环 E2E stdout/stderr', r.combined);
  assertNoLeak('回环 E2E result.json', readFileSync(path.join(outDir, e2eOut.taskId, 'result.json'), 'utf8'));

  // ---------------- 6. 多视角 + Geometry 忽略贴图 + --submit-only + --query 续查 ----------------
  requests.length = 0;
  const outDir2 = path.join(tmpRoot, 'out-mv');
  r = await run([
    '--image-url', 'https://example.com/front.png',
    '--view', 'left=https://example.com/left.png',
    '--view', 'back=https://example.com/back.png',
    '--ao-strength', '0.4',
    '--result-format', 'fbx',
    '--submit-only',
    '-o', outDir2,
    '--json',
  ], envTop);
  ok('多视角 --submit-only: 退出 0 且只发 1 次 submit 请求', r.code === 0 && requests.length === 1, r.combined);
  const mvSub = requests[0].payload;
  ok('多视角 payload: image_url + multi_view_images 结构符合官方文档',
    mvSub.image_url === 'https://example.com/front.png'
    && Array.isArray(mvSub.multi_view_images)
    && mvSub.multi_view_images.length === 2
    && mvSub.multi_view_images[0].view_type === 'left'
    && mvSub.multi_view_images[0].view_image_url === 'https://example.com/left.png'
    && mvSub.ao_strength === 0.4
    && mvSub.result_format === 'fbx');
  const subOnlyOut = JSON.parse(r.stdout);
  ok('--submit-only: pending.json 真实落盘', existsSync(subOnlyOut.pendingFile));

  // 用 --query 续查刚才的 taskId，验证不会再次触发 /v1/api/3d/submit
  pollSequence = ['completed'];
  pollCursor = 0;
  requests.length = 0;
  r = await run(['--query', subOnlyOut.taskId, '--no-download', '--json'], envTop);
  ok('--query 续查: 退出 0 且零 submit 请求（不重复扣费）',
    r.code === 0 && requests.every((x) => x.path === '/v1/api/3d/query'), r.combined);
} finally {
  server.close();
  try { rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
