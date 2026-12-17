#!/usr/bin/env node
/**
 * image_call.mjs 参数契约回归（本地 mock 上游，不联网）：
 *   1. 12AI Gemini 系：`-r auto` 省略 aspect_ratio（该接口会静默剥离 "auto"），显式比例照旧透传；
 *   2. GRS 原生支持 `aspectRatio:"auto"`，必须原样透传，不得退回固定比例；
 *   3. `-b transparent` 在 12AI 请求 input 中写 `background:"transparent"`；
 *   4. `nano-banana-pro-stable` 别名提交 GA 稳定版 `gemini-3-pro-image`；
 *   5. 非法 `--background` 取值在提交前退出 1；
 *   6. 12AI GPT 系 `size` 像素表必须两边均为 16 的倍数（3:4 = 1152x1536、4:3 = 1536x1152），
 *      不得回退到 1024x1365 / 1365x1024 这类报 Invalid size 的尺寸。
 * 只连本机回环 HTTP，不发真实请求。
 */
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SCRIPT = path.join(ROOT, 'skills', 'image-agent', 'scripts', 'image_call.mjs');

// 12AI GPT 系只在实时/缓存目录里出现，不在脚本静态白名单中。
// 注入一份隔离的目录缓存，避免用例依赖本机缓存时效或外网。
const fixtureDir = mkdtempSync(path.join(tmpdir(), 'image-call-test-'));
const fixtureCache = path.join(fixtureDir, 'subagent-models.json');
writeFileSync(fixtureCache, JSON.stringify({
  version: 5,
  fetchedAt: new Date().toISOString(),
  ttlHours: 24,
  models: [
    { id: 'gpt-image-2.6-flare', provider: 'twelveai', kind: 'image' },
  ],
}));

let pass = 0, fail = 0;
const ok = (label, cond, detail = '') => {
  if (cond) { pass++; return; }
  fail++;
  console.error(`FAIL ${label}${detail ? `\n  ${detail}` : ''}`);
};

const submissions = [];
const server = createServer((req, res) => {
  let body = '';
  req.on('data', (chunk) => { body += chunk; });
  req.on('end', () => {
    const json = (payload) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(payload));
    };
    if (req.method === 'POST' && req.url === '/v1/task/submit') {
      submissions.push({ channel: 'twelveai', payload: JSON.parse(body) });
      return json({ id: `task-${submissions.length}` });
    }
    if (req.method === 'GET' && req.url.startsWith('/v1/task/')) {
      return json({ status: 'completed', outputs: ['https://example.invalid/x.png'] });
    }
    if (req.method === 'POST' && req.url === '/v1/api/generate') {
      submissions.push({ channel: 'grs', payload: JSON.parse(body) });
      return json({ id: `grs-${submissions.length}` });
    }
    if (req.method === 'GET' && req.url.startsWith('/v1/api/result')) {
      return json({ status: 'succeeded', results: [{ url: 'https://example.invalid/y.png' }] });
    }
    res.writeHead(404);
    res.end('{}');
  });
});

function run(args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [SCRIPT, ...args], {
      cwd: ROOT,
      env: {
        ...process.env,
        AI12_BASE_URL: `http://127.0.0.1:${server.address().port}`,
        AI12_API_KEY: 'contract-test-key',
        AI12_TIMEOUT_SEC: '60',
        GRS_BASE_URL: `http://127.0.0.1:${server.address().port}`,
        GRS_API_KEY: 'contract-test-key',
        GRS_TIMEOUT_SEC: '60',
        SUBAGENT_MODEL_CACHE: fixtureCache,
      },
    });
    let stdout = '', stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    const timer = setTimeout(() => child.kill('SIGKILL'), 60000);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = ['-p', '契约测试', '--no-download', '--json'];

// 1) 12AI Gemini：auto 比例省略字段 + 8K + 透明背景
let r = await run(['-m', 'gemini-nano-banana-3', '-r', 'auto', '-z', '8K', '-b', 'transparent', ...base]);
let sub = submissions[0];
ok('12AI Gemini auto：提交成功', r.code === 0, r.stderr.slice(0, 300));
ok('12AI Gemini auto：请求走 12AI 且型号正确',
  sub && sub.channel === 'twelveai' && sub.payload.model === 'gemini-nano-banana-3',
  JSON.stringify(sub && sub.payload));
ok('12AI Gemini auto：省略 aspect_ratio 字段，而不是传 "auto"',
  sub && !('aspect_ratio' in sub.payload.input), JSON.stringify(sub && sub.payload.input));
ok('12AI Gemini：image_size 透传 8K', sub && sub.payload.input.image_size === '8K');
ok('12AI Gemini：-b transparent 写入 background:"transparent"',
  sub && sub.payload.input.background === 'transparent', JSON.stringify(sub && sub.payload.input));

// 2) 12AI Gemini：显式比例照旧透传，不写 background
r = await run(['-m', 'gemini-3.1-flash-image', '-r', '16:9', '-z', '2K', ...base]);
sub = submissions[1];
ok('12AI Gemini 显式比例：提交成功', r.code === 0, r.stderr.slice(0, 300));
ok('12AI Gemini 显式比例：aspect_ratio 原样透传',
  sub && sub.payload.input.aspect_ratio === '16:9', JSON.stringify(sub && sub.payload.input));
ok('12AI Gemini 显式比例：默认不写 background',
  sub && !('background' in sub.payload.input), JSON.stringify(sub && sub.payload.input));

// 3) GRS 原生 auto：必须原样透传 aspectRatio:"auto"（回归：不能退回 1:1）
r = await run(['-m', 'gpt-image-2', '-r', 'auto', ...base]);
sub = submissions[2];
ok('GRS auto：提交成功', r.code === 0, r.stderr.slice(0, 300));
ok('GRS auto：aspectRatio 原样透传 "auto"（能力不得回退）',
  sub && sub.channel === 'grs' && sub.payload.aspectRatio === 'auto',
  JSON.stringify(sub && sub.payload));

// 4) nano-banana-pro-stable 别名指向 GA 稳定版
r = await run(['-m', 'nano-banana-pro-stable', ...base]);
sub = submissions[3];
ok('pro-stable 别名：提交成功', r.code === 0, r.stderr.slice(0, 300));
ok('pro-stable 别名：apiName 为稳定版 gemini-3-pro-image',
  sub && sub.payload.model === 'gemini-3-pro-image', JSON.stringify(sub && sub.payload));

// 4½) 12AI GPT 系 size：3:4 / 4:3 必须为 16 倍数的精确比例尺寸
// 用 12AI 通道的 GPT 系型号（gpt-image-2.6 *-flare/sunburst + gpt-image-2）；
// `-m gpt-image-2` 在本表默认走 GRS，所以这里显式选 12AI 专属型号覆盖该分支。
r = await run(['-m', 'gpt-image-2.6-flare', '-r', '3:4', ...base]);
sub = submissions[4];
ok('12AI GPT 3:4：提交成功', r.code === 0, r.stderr.slice(0, 300));
ok('12AI GPT 3:4：走 12AI 且 size 为 1152x1536（16 的倍数）',
  sub && sub.channel === 'twelveai' && sub.payload.input.size === '1152x1536',
  JSON.stringify(sub && sub.payload));
ok('12AI GPT 3:4：宽高均为 16 的倍数',
  sub && sub.payload.input.size.split('x').every((v) => Number(v) % 16 === 0),
  JSON.stringify(sub && sub.payload.input));

r = await run(['-m', 'gpt-image-2.6-flare', '-r', '4:3', ...base]);
sub = submissions[5];
ok('12AI GPT 4:3：提交成功', r.code === 0, r.stderr.slice(0, 300));
ok('12AI GPT 4:3：size 为 1536x1152（16 的倍数）',
  sub && sub.channel === 'twelveai' && sub.payload.input.size === '1536x1152', JSON.stringify(sub && sub.payload));

// 5) 非法背景值：提交前就退出 1
const before = submissions.length;
r = await run(['-m', 'gemini-nano-banana-3', '-p', 'x', '-b', 'bogus']);
ok('非法 --background 退出 1', r.code === 1, `exit=${r.code}`);
ok('非法 --background 不发起提交', submissions.length === before);
ok('非法 --background 有可读错误', /--background 只支持 auto \/ transparent/.test(r.stderr), r.stderr.slice(0, 300));

server.close();
rmSync(fixtureDir, { recursive: true, force: true });
console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
