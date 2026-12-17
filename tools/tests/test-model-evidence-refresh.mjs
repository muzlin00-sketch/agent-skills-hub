#!/usr/bin/env node
/**
 * model-evidence-refresh 离线回归（不访问外网）：
 *   - 纯函数：价格换算（缺失/0/异常字符串）、OpenRouter 动态字段健壮性、HTML→文本、possible-js-shell、sha256；
 *   - 本地 loopback HTTP 上的完整 runRefresh：部分源失败继续、榜单页重定向、JS 空壳标记、文本/原始响应截断、
 *     HN 固定查询/去重/排序；
 *   - 超时、全部源失败、重定向到非 http(s) 协议、非空 --out 拒绝；
 *   - CLI：--help、非法参数、绝对/相对 --out、默认 ~/.agents/local/model-evidence/<timestamp>/、
 *     只抓固定 allowlist、只写指定 temp、不输出凭据、全部失败非零退出。
 * 全部网络流量只到 127.0.0.1 的本地 HTTP server；CLI 通过测试自带的 --require preload 把固定公网 URL
 * 改写到该 server，不改变被测脚本的 allowlist 行为。
 */
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  RAW_MAX_BYTES, TEXT_MAX_CHARS, SCHEMA_VERSION, OPENROUTER_URL, PAGE_SOURCES, HN_BASE_URL, HN_QUERIES,
  convertPerTokenPrice, normalizeOpenRouterPayload, htmlToText, detectPossibleJsShell, sha256Hex,
  buildHnSearchUrl, safeFilename, normalizeHnHit, sortAndDedupeStories, parseArgs, defaultOutDir, runRefresh,
  sanitizeExternalUrl, isNonPublicHostLiteral,
} from '../model-evidence-refresh.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SCRIPT = path.join(ROOT, 'tools', 'model-evidence-refresh.mjs');

let pass = 0;
let fail = 0;
const ok = (label, cond, detail = '') => {
  if (cond) { pass += 1; return true; }
  fail += 1;
  console.error(`FAIL ${label}${detail ? `\n  ${String(detail).slice(0, 900)}` : ''}`);
  return false;
};

const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'model-evidence-test-'));
const FAKE_SECRETS = {
  OPENROUTER_API_KEY: 'fake-openrouter-secret-do-not-leak-9f31',
  HN_API_KEY: 'fake-hn-secret-do-not-leak-42a7',
  GITHUB_TOKEN: 'fake-github-token-do-not-leak-7c55',
  AWS_SECRET_ACCESS_KEY: 'fake-aws-secret-do-not-leak-1b28',
};
// 不把本机真实凭据环境变量传给子进程；只留运行所需并注入假值做“不读取/不输出凭据”检查。
const SAFE_ENV = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/key|token|secret|password|passwd|credential|auth/i.test(k)));

const FIXED_NOW = new Date('2026-12-17T00:00:00Z');
const FIXED_CLOCK = () => FIXED_NOW;

// ----------------------------- fixtures -----------------------------------

const OR_FIXTURE = {
  data: [
    {
      id: 'alpha/text-1', name: 'Alpha Text 1', created: 1700000000, context_length: 128000,
      architecture: { modality: 'text->text', input_modalities: ['text'], output_modalities: ['text'], tokenizer: 'Other', instruct_type: null },
      pricing: { prompt: '0.000001', completion: '0.000002' },
    },
    {
      id: 'beta/zero', name: 'Beta Zero', context_length: 32000,
      architecture: { modality: 'text+image->text' }, pricing: { prompt: '0', completion: 0 },
    },
    { id: 'gamma/missing', name: 'Gamma Missing', pricing: { prompt: '0.0000005' } },
    { id: 'delta/invalid', name: 'Delta Invalid', pricing: { prompt: 'not-a-number', completion: '-1' } },
    'not-an-object',
  ],
  total_count: 5,
};

const LMA_HTML = [
  '<!doctype html><html><head><title>LMArena Leaderboard</title>',
  '<script>window.__SECRET_ARENA__ = "should-not-appear-fake-value";</script>',
  '<style>.hidden{display:none}</style></head><body>',
  '<h1>LMArena Leaderboard</h1><p>Alpha model &amp; beta model are shown in this public snapshot text. ',
  'This paragraph is deliberately long enough that the extracted text is not mistaken for a JS shell page. ',
  'It contains no real leaderboard data and exists only for the offline test fixture. ',
  'Scores and ranks are intentionally omitted here; this is a mechanical text extraction check. ',
  'Extra words to push the extracted text well beyond the short-page heuristic threshold.</p></body></html>',
].join('');

const SHELL_HTML = '<!doctype html><html><body><div id="root"></div><script src="/static/app.bundle.js"></script></body></html>';

const AIDER_HTML = `<html><body><h1>Aider Leaderboards</h1><pre>${'aider row text '.repeat(5000)}</pre></body></html>`;

const BIG_HTML = `<html><body><h1>Big page</h1><p>${'alpha beta gamma delta '.repeat(120000)}</p></body></html>`;

const STORY_A = { objectID: '1001', title: 'Shared benchmark story', url: 'https://example.invalid/a', points: 50, num_comments: 10, created_at: '2026-12-10T00:00:00Z', created_at_i: 1796860800, author: 'alice' };
const STORY_B = { objectID: '2002', title: 'Hot model release discussion', url: null, points: 120, num_comments: 75, created_at: '2026-12-12T00:00:00Z', created_at_i: 1797033600, author: 'bob' };
const STORY_C = { objectID: '3003', title: 'Older benchmark story', url: 'https://example.invalid/c', points: 50, num_comments: 2, created_at: '2026-12-01T00:00:00Z', created_at_i: 1796083200, author: 'carol' };
const HN_HITS_BY_QUERY = {
  'LLM benchmark': [STORY_A, STORY_C],
  'AI model release': [STORY_A, STORY_B],
  'AI model pricing': [],
  '模型评测': [],
};

const serverState = { mode: 'default', requests: [], hnRequests: [] };

function send(res, status, body, headers = {}) {
  res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', ...headers });
  res.end(body);
}
function sendJson(res, payload) {
  res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(payload));
}

const server = createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  serverState.requests.push({ method: req.method, pathname: url.pathname, search: url.search, headers: req.headers });
  if (url.pathname === '/hang') {
    // 永不响应：由客户端超时中止
    return;
  }
  if (serverState.mode === 'fail-all') {
    return send(res, 500, 'simulated upstream failure');
  }
  if (url.pathname === '/openrouter') {
    return sendJson(res, OR_FIXTURE);
  }
  if (url.pathname === '/page/lmarena') {
    return send(res, 200, LMA_HTML, { 'content-type': 'text/html; charset=utf-8' });
  }
  if (url.pathname === '/page/artificial-analysis') {
    return send(res, 500, 'upstream exploded');
  }
  if (url.pathname === '/page/livebench') {
    return send(res, 200, SHELL_HTML, { 'content-type': 'text/html; charset=utf-8' });
  }
  if (url.pathname === '/page/swebench') {
    return send(res, 200, `<html><body><h1>SWE-bench Leaderboard</h1><p>${'sw ebench snapshot text '.repeat(30)}</p></body></html>`, { 'content-type': 'text/html; charset=utf-8' });
  }
  if (url.pathname === '/page/aider') {
    return send(res, 200, AIDER_HTML, { 'content-type': 'text/html; charset=utf-8' });
  }
  if (url.pathname === '/bigpage') {
    return send(res, 200, BIG_HTML, { 'content-type': 'text/html; charset=utf-8' });
  }
  if (url.pathname === '/hn/api/v1/search_by_date') {
    const query = url.searchParams.get('query') || '';
    serverState.hnRequests.push({
      query,
      tags: url.searchParams.get('tags'),
      numericFilters: url.searchParams.get('numericFilters'),
      hitsPerPage: url.searchParams.get('hitsPerPage'),
    });
    if (serverState.mode === 'empty-hn') return sendJson(res, { hits: [], nbHits: 0 });
    return sendJson(res, { hits: HN_HITS_BY_QUERY[query] || [], nbHits: (HN_HITS_BY_QUERY[query] || []).length });
  }
  return send(res, 404, 'not found');
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const BASE = `http://127.0.0.1:${server.address().port}`;

const LOCAL_PAGE_URLS = {
  'lmarena': `${BASE}/page/lmarena`,
  'artificial-analysis': `${BASE}/page/artificial-analysis`,
  'livebench': `${BASE}/page/livebench`,
  'swebench': `${BASE}/page/swebench`,
  'aider': `${BASE}/page/aider`,
};
const LOCAL_PAGES = PAGE_SOURCES.map((p) => ({ ...p, url: LOCAL_PAGE_URLS[p.id] }));
const localEndpoints = {
  openRouterUrl: `${BASE}/openrouter`,
  hnBaseUrl: `${BASE}/hn`,
  pages: LOCAL_PAGES,
};

function listFiles(dir) {
  const out = [];
  if (!existsSync(dir)) return out;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...listFiles(p));
    else out.push(p);
  }
  return out;
}
function readJson(file) { return JSON.parse(readFileSync(file, 'utf8')); }

function runtimeBaseEnv() {
  return { ...SAFE_ENV, ...FAKE_SECRETS, HOME: path.join(tempRoot, 'home'), USERPROFILE: path.join(tempRoot, 'home') };
}

// 测试自带 preload：把固定公网 URL 改写为本地 loopback，并记录原始请求 URL（不改变被测脚本的 URL 选择）。
const PRELOAD_FILE = path.join(tempRoot, 'rewrite-preload.cjs');
writeFileSync(PRELOAD_FILE, [
  "'use strict';",
  "const fs = require('node:fs');",
  "const map = JSON.parse(fs.readFileSync(process.env.MODEL_EVIDENCE_TEST_MAP, 'utf8'));",
  'const sorted = map.slice().sort((a, b) => b.from.length - a.from.length);',
  'const realFetch = globalThis.fetch;',
  'const logPath = process.env.MODEL_EVIDENCE_TEST_LOG;',
  'globalThis.fetch = async (input, init) => {',
  "  const original = typeof input === 'string' ? input : input.url;",
  '  const hit = sorted.find((m) => original === m.from || original.startsWith(m.from + \'?\') || original.startsWith(m.from + \'/\'));',
  '  const target = hit ? hit.to + original.slice(hit.from.length) : null;',
  "  if (logPath) fs.appendFileSync(logPath, JSON.stringify({ url: original, target, method: (init && init.method) || 'GET' }) + '\\n');",
  "  if (!target) return new Response('offline test: unmapped URL blocked', { status: 502, headers: { 'content-type': 'text/plain' } });",
  '  return realFetch(target, init);',
  '};',
].join('\n'), 'utf8');

const MAP_FILE = path.join(tempRoot, 'url-map.json');
writeFileSync(MAP_FILE, JSON.stringify([
  { from: OPENROUTER_URL, to: `${BASE}/openrouter` },
  { from: PAGE_SOURCES[0].url, to: `${BASE}/page/lmarena` },
  { from: PAGE_SOURCES[1].url, to: `${BASE}/page/artificial-analysis` },
  { from: PAGE_SOURCES[2].url, to: `${BASE}/page/livebench` },
  { from: PAGE_SOURCES[3].url, to: `${BASE}/page/swebench` },
  { from: PAGE_SOURCES[4].url, to: `${BASE}/page/aider` },
  { from: HN_BASE_URL, to: `${BASE}/hn` },
]), 'utf8');

function spawnCli(args, options = {}) {
  return new Promise((resolve) => {
    const nodeArgs = [...(options.preload ? ['--require', PRELOAD_FILE] : []), SCRIPT, ...args];
    const child = spawn(process.execPath, nodeArgs, { cwd: options.cwd ?? tempRoot, env: { ...runtimeBaseEnv(), ...(options.env || {}) } });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    const timer = setTimeout(() => child.kill('SIGKILL'), 60000);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

const REPO_NAMES_BEFORE = { root: readdirSync(ROOT).sort(), tools: readdirSync(path.join(ROOT, 'tools')).sort() };
const cliOutputs = [];

try {
  // ===================== 1. 纯函数：价格换算 =====================
  {
    const one = convertPerTokenPrice('0.000001');
    ok('价格换算：per-token 字符串 0.000001 → USD 1 / 1M', one.status === 'ok' && one.usdPerMillion === 1 && one.raw === '0.000001', JSON.stringify(one));
    const half = convertPerTokenPrice('0.0000005');
    ok('价格换算：per-token 字符串 0.0000005 → USD 0.5 / 1M', half.status === 'ok' && half.usdPerMillion === 0.5, JSON.stringify(half));
    const two = convertPerTokenPrice('0.000002');
    ok('价格换算：per-token 字符串 0.000002 → USD 2 / 1M', two.status === 'ok' && two.usdPerMillion === 2, JSON.stringify(two));
    const zeroStr = convertPerTokenPrice('0');
    const zeroNum = convertPerTokenPrice(0);
    ok('价格换算：字符串 "0" 标为 zero，不编造非零价', zeroStr.status === 'zero' && zeroStr.usdPerMillion === 0 && zeroStr.raw === '0', JSON.stringify(zeroStr));
    ok('价格换算：数字 0 标为 zero', zeroNum.status === 'zero' && zeroNum.usdPerMillion === 0, JSON.stringify(zeroNum));
    for (const [label, raw] of [['undefined', undefined], ['null', null], ['空字符串', ''], ['空白字符串', '   ']]) {
      const p = convertPerTokenPrice(raw);
      ok(`价格换算：缺失（${label}）→ missing，值为 null`, p.status === 'missing' && p.usdPerMillion === null, JSON.stringify(p));
    }
    for (const [label, raw] of [['非数字字符串', 'abc'], ['负数字符串', '-1'], ['对象', {}], ['布尔', true], ['NaN 字符串', 'NaN'], ['Infinity 字符串', 'Infinity']]) {
      const p = convertPerTokenPrice(raw);
      ok(`价格换算：异常（${label}）→ invalid，值为 null，原始值保留`, p.status === 'invalid' && p.usdPerMillion === null && p.raw === raw, JSON.stringify(p));
    }
  }

  // ===================== 2. 纯函数：OpenRouter 规范化健壮性 =====================
  {
    let threw = false;
    try { normalizeOpenRouterPayload({ data: 'nope' }); } catch { threw = true; }
    ok('OpenRouter 规范化：data 非数组时抛错（由抓取层记为 failed）', threw);
    threw = false;
    try { normalizeOpenRouterPayload(null); } catch { threw = true; }
    ok('OpenRouter 规范化：payload 非对象时抛错', threw);

    const normalized = normalizeOpenRouterPayload(OR_FIXTURE);
    const { counts } = normalized;
    ok('OpenRouter 规范化：总对象数 4，非对象条目跳过 1', counts.total === 4 && counts.nonObjectEntriesSkipped === 1, JSON.stringify(counts));
    ok('OpenRouter 规范化：输入价格 ok/zero/missing/invalid = 2/1/0/1', JSON.stringify(counts.priceStatus.input) === JSON.stringify({ ok: 2, zero: 1, missing: 0, invalid: 1 }), JSON.stringify(counts.priceStatus.input));
    ok('OpenRouter 规范化：输出价格 ok/zero/missing/invalid = 1/1/1/1', JSON.stringify(counts.priceStatus.output) === JSON.stringify({ ok: 1, zero: 1, missing: 1, invalid: 1 }), JSON.stringify(counts.priceStatus.output));
    ok('OpenRouter 规范化：缺失字段计数如实', counts.missingContextLength === 2 && counts.missingArchitecture === 2 && counts.missingModality === 2 && counts.missingPricing === 0, JSON.stringify(counts));
    const byId = Object.fromEntries(normalized.models.map((m) => [m.id, m]));
    ok('OpenRouter 规范化：alpha 输入 1 USD/1M、输出 2 USD/1M，保留原始字符串',
      byId['alpha/text-1'].pricing.input.usdPerMillion === 1 && byId['alpha/text-1'].pricing.output.usdPerMillion === 2 &&
      byId['alpha/text-1'].pricing.input.raw === '0.000001' && byId['alpha/text-1'].pricing.output.raw === '0.000002');
    ok('OpenRouter 规范化：alpha created 转 ISO、contextLength 与模态保留',
      byId['alpha/text-1'].createdIso === '2023-11-14T22:13:20.000Z' && byId['alpha/text-1'].contextLength === 128000 && byId['alpha/text-1'].modality === 'text->text');
    ok('OpenRouter 规范化：beta 价格 0 标为 zero', byId['beta/zero'].pricing.input.status === 'zero' && byId['beta/zero'].pricing.output.status === 'zero');
    ok('OpenRouter 规范化：gamma prompt 0.0000005 → 0.5，completion 缺失', byId['gamma/missing'].pricing.input.usdPerMillion === 0.5 && byId['gamma/missing'].pricing.output.status === 'missing');
    ok('OpenRouter 规范化：gamma 缺失 context/architecture 不崩溃，值 null 且有备注',
      byId['gamma/missing'].contextLength === null && byId['gamma/missing'].architecture === null && byId['gamma/missing'].notes.includes('缺少 context_length') && byId['gamma/missing'].notes.includes('缺少 architecture.modality'));
    ok('OpenRouter 规范化：delta 异常字符串与负值标为 invalid', byId['delta/invalid'].pricing.input.status === 'invalid' && byId['delta/invalid'].pricing.output.status === 'invalid');
    ok('OpenRouter 规范化：筛选口径写明“全量保留”', /全量/.test(normalized.filter.criterion));
    const keys = Object.keys(normalized.schemaObservations.modelKeys);
    ok('OpenRouter 规范化：动态观测字段包含本次实际出现的字段', keys.includes('pricing') && keys.includes('context_length') && keys.includes('architecture') && normalized.schemaObservations.pricingKeys.prompt === 4, JSON.stringify(normalized.schemaObservations.pricingKeys));
    ok('OpenRouter 规范化：空 data[] → total 0（由抓取层记为 empty）', normalizeOpenRouterPayload({ data: [] }).counts.total === 0);
  }

  // ===================== 3. 纯函数：HTML→文本 / sha256 / JS 空壳 / 其它 =====================
  {
    ok('sha256：已知向量 "abc"', sha256Hex('abc') === 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    ok('sha256：Uint8Array 与字符串结果一致', sha256Hex(new TextEncoder().encode('abc')) === sha256Hex('abc'));

    const text = htmlToText('<html><head><title>T &amp; T</title><style>.x{color:red}</style><script>alert("x")</script></head><body><!-- c --><h1>Hello &lt;World&gt;</h1><p>Line one</p><p>Line two&nbsp;!</p><noscript>no js</noscript></body></html>');
    ok('HTML→文本：解码实体并保留可见文本', text.includes('Hello <World>') && text.includes('T & T') && text.includes('Line two !'), text);
    ok('HTML→文本：块级标签转换行', /Line one\nLine two/.test(text), JSON.stringify(text));
    ok('HTML→文本：移除 script/style/noscript/注释内容', !text.includes('alert') && !text.includes('.x{') && !text.includes('no js') && !text.includes('<!--'), text);
    ok('HTML→文本：空输入返回空串', htmlToText('') === '' && htmlToText(null) === '');

    const longNormal = `<html><body><h1>Real content</h1><p>${'visible leaderboard text '.repeat(40)}</p></body></html>`;
    ok('JS 空壳判定：正常长文本为 false', detectPossibleJsShell(htmlToText(longNormal), longNormal) === false);
    ok('JS 空壳判定：空文本 + app 根节点 + script 为 true', detectPossibleJsShell(htmlToText(SHELL_HTML), SHELL_HTML) === true);
    ok('JS 空壳判定：短文本 <120 字符为 true', detectPossibleJsShell('Loading...', '<html><body>Loading...</body></html>') === true);
    ok('JS 空壳判定：命中人机验证提示为 true', detectPossibleJsShell(`${'x'.repeat(300)} Just a moment... checking your browser`, '') === true);
    ok('JS 空壳判定：命中 enable javascript 提示为 true', detectPossibleJsShell(`${'x'.repeat(300)} Please enable JavaScript to continue`, '') === true);

    ok('safeFilename：去掉路径分隔符与危险字符', safeFilename('../../evil/<script>/..') === 'evil-script', safeFilename('../../evil/<script>/..'));
    ok('safeFilename：空值有兜底', safeFilename('') === 'page' && safeFilename(null) === 'page');

    const parsed = parseArgs(['--out', 'rel/out', '--timeout', '1500']);
    ok('parseArgs：合法参数解析', parsed.ok && parsed.out === 'rel/out' && parsed.timeoutMs === 1500 && !parsed.help, JSON.stringify(parsed));
    ok('parseArgs：--help 生效', parseArgs(['--help']).help === true);
    ok('parseArgs：未知参数/缺值/非法 timeout 被拒绝',
      !parseArgs(['--url', 'https://evil.example']).ok && !parseArgs(['--out']).ok && !parseArgs(['--timeout', 'abc']).ok && !parseArgs(['--timeout', '0']).ok && !parseArgs(['--timeout', '-1']).ok);

    const hnUrl = buildHnSearchUrl('https://hn.algolia.com/', 'LLM benchmark', 1797000000, 50);
    ok('HN URL：固定路径、tags=story、数字时间过滤与编码', hnUrl.startsWith('https://hn.algolia.com/api/v1/search_by_date?') && hnUrl.includes('tags=story') && hnUrl.includes(encodeURIComponent('created_at_i>1797000000')) && hnUrl.includes('hitsPerPage=50') && hnUrl.includes('query=LLM+benchmark'), hnUrl);

    const normHit = normalizeHnHit({ objectID: 42, title: ' t ', points: '7', num_comments: '3', created_at: '2026-01-01T00:00:00Z', created_at_i: '1767225600', url: '' }, 'q');
    ok('HN hit 规范化：objectID 字符串化、数值字段、空 url 保留 null、HN 链接生成',
      normHit.objectID === '42' && normHit.title === 't' && normHit.points === 7 && normHit.num_comments === 3 && normHit.url === null && normHit.hnUrl === 'https://news.ycombinator.com/item?id=42' && normHit.matchedQueries[0] === 'q', JSON.stringify(normHit));
    ok('HN hit 规范化：缺 objectID 返回 null', normalizeHnHit({ title: 'x' }, 'q') === null);

    // URL 净化：HN hit.url 只保留可解析的绝对 http/https，控制字符/尖括号/危险协议/凭据一律置 null
    for (const bad of [
      'javascript:alert(1)', 'data:text/html,<script>alert(1)</script>', 'file:///etc/passwd', 'ftp://example.invalid/x',
      'https://example.invalid/a\n[click](javascript:alert(1))', 'https://example.invalid/a\r\nb', 'https://example.invalid/a\tb',
      'https://example.invalid/"><script>alert(1)</script>', 'https://user:pass@example.invalid/x', '/relative/path', 'not a url', '',
    ]) {
      ok(`URL 净化：恶意/不安全 URL 置 null（${JSON.stringify(bad).slice(0, 48)}）`, sanitizeExternalUrl(bad) === null, String(sanitizeExternalUrl(bad)));
    }
    ok('URL 净化：合法 http/https 保留；空格/表格分隔符百分号编码',
      sanitizeExternalUrl('https://example.invalid/a?x=1&y=2') === 'https://example.invalid/a?x=1&y=2' &&
      sanitizeExternalUrl('http://example.invalid/a b') === 'http://example.invalid/a%20b' &&
      sanitizeExternalUrl('https://example.invalid/a|b') === 'https://example.invalid/a%7Cb' &&
      sanitizeExternalUrl('https://example.invalid/ok_(x)?a=1') === 'https://example.invalid/ok_(x)?a=1' &&
      sanitizeExternalUrl('https://[2606:4700:4700::1111]/x') === 'https://[2606:4700:4700::1111]/x');
    const evilHit = normalizeHnHit({ objectID: '9001', title: 'Evil multiline URL', points: 5, url: 'https://example.invalid/a\n[click](javascript:alert(1))' }, 'q');
    ok('HN hit URL 净化：多行 URL 置 null，仍生成安全 HN 讨论链接', evilHit.url === null && evilHit.hnUrl === 'https://news.ycombinator.com/item?id=9001', JSON.stringify(evilHit));
    const jsHit = normalizeHnHit({ objectID: '9002', title: 'Evil protocol', points: 5, url: 'javascript:alert(1)' }, 'q');
    const safeHit = normalizeHnHit({ objectID: '9003', title: 'Safe URL', points: 5, url: 'https://example.invalid/ok_(x)?a=1' }, 'q');
    ok('HN hit URL 净化：javascript: 置 null，合法 https URL 保留', jsHit.url === null && safeHit.url === 'https://example.invalid/ok_(x)?a=1', JSON.stringify({ js: jsHit.url, safe: safeHit.url }));

    // 非公网目标字面量（不做 DNS 解析）
    for (const h of [
      'localhost', 'sub.localhost', 'localhost.localdomain', 'ip6-localhost', 'printer.local', 'metadata.google.internal',
      '127.0.0.1', '127.1.2.3', '0.0.0.0', '10.0.0.1', '100.64.0.1', '100.127.255.255', '169.254.169.254', // 示例：私有/保留网段说明
      '172.16.0.1', '172.31.255.255', '192.168.1.1', '192.0.2.1', '198.18.0.1', '224.0.0.1', '255.255.255.255', // 示例：私有/保留网段说明
      '[::1]', '::', '::1', 'fe80::1', 'fc00::1', 'fd12:3456::1', 'ff02::1', '::ffff:127.0.0.1', '::ffff:10.0.0.1',
    ]) {
      ok(`非公网字面量：${h} 被识别`, isNonPublicHostLiteral(h) === true, String(isNonPublicHostLiteral(h)));
    }
    for (const h of ['example.com', 'openrouter.ai', '8.8.8.8', '1.1.1.1', '172.32.0.1', '100.128.0.1', '2606:4700:4700::1111', '::ffff:8.8.8.8']) {
      ok(`公网字面量/域名不误伤：${h}`, isNonPublicHostLiteral(h) === false, String(isNonPublicHostLiteral(h)));
    }
    ok('非公网字面量：WHATWG URL 归一化后的 0x7f000001/2130706433 → 127.0.0.1 会被识别',
      isNonPublicHostLiteral(new URL('https://0x7f000001/').hostname) === true && isNonPublicHostLiteral(new URL('https://2130706433/').hostname) === true);

    const sorted = sortAndDedupeStories([
      normalizeHnHit(STORY_C, 'q1'), normalizeHnHit(STORY_A, 'q1'), normalizeHnHit(STORY_A, 'q2'), normalizeHnHit(STORY_B, 'q2'),
    ]);
    ok('HN 去重排序：按 objectID 去重合并 matchedQueries，points 降序、同分按时间新→旧',
      sorted.map((s) => s.objectID).join(',') === '2002,1001,3003' && sorted[1].matchedQueries.length === 2, JSON.stringify(sorted.map((s) => [s.objectID, s.points, s.matchedQueries])));

    const defDir = defaultOutDir(new Date(2026, 0, 2, 3, 4, 5), path.join(tempRoot, 'fakehome'));
    ok('defaultOutDir：~/.agents/local/model-evidence/<YYYYMMDD-HHmmss> 形式',
      defDir === path.join(tempRoot, 'fakehome', '.agents', 'local', 'model-evidence', '20260102-030405'), defDir);
  }

  // ===================== 4. 本地 loopback 上的完整 runRefresh（部分失败继续） =====================
  const outMain = path.join(tempRoot, 'main-out');
  {
    const expectedSince = Math.floor(FIXED_NOW.getTime() / 1000) - 90 * 86400;
    const result = await runRefresh({ ...localEndpoints, outDir: outMain, timeoutMs: 5000, clock: FIXED_CLOCK });
    ok('完整流程：至少一个可用源 → ok true / exitCode 0', result.ok === true && result.exitCode === 0, JSON.stringify({ ok: result.ok, exitCode: result.exitCode }));
    ok('完整流程：总体状态 partial（1 failed + 1 empty + 5 ok）', result.overallStatus === 'partial' && result.counts.ok === 5 && result.counts.failed === 1 && result.counts.empty === 1 && result.counts.skipped === 0, JSON.stringify(result.counts));

    for (const rel of ['index.md', 'meta.json', 'openrouter-prices.json', 'openrouter-prices.md', 'community-hn.json', 'community-hn.md',
      ...PAGE_SOURCES.map((p) => `pages/${p.id}.json`), ...PAGE_SOURCES.map((p) => `pages/${p.id}.md`)]) {
      ok(`完整流程：产出文件存在 ${rel}`, existsSync(path.join(outMain, rel)));
    }
    const meta = readJson(path.join(outMain, 'meta.json'));
    ok('meta.json：schema 版本、生成时间、总状态、耗时与超时', meta.schemaVersion === SCHEMA_VERSION && meta.generatedAt === FIXED_NOW.toISOString() && meta.overallStatus === 'partial' && meta.ok === true && typeof meta.durationMs === 'number' && meta.timeoutMs === 5000, JSON.stringify({ v: meta.schemaVersion, at: meta.generatedAt, st: meta.overallStatus }));
    ok('meta.json：记录全部 7 个源的状态与耗时/错误', meta.sources.length === 7 && meta.sources.every((s) => typeof s.status === 'string' && typeof s.durationMs === 'number') && meta.sources.find((s) => s.id === 'artificial-analysis').status === 'failed' && /HTTP 500/.test(meta.sources.find((s) => s.id === 'artificial-analysis').error), JSON.stringify(meta.sources.map((s) => [s.id, s.status, s.error])));
    ok('meta.json：allowlist 记录 5 个固定页面 URL 与 4 个 HN 查询', meta.allowlist.pages.length === 5 && meta.allowlist.community[0].queries.length === 4 && meta.allowlist.openRouter.length === 1);
    ok('meta.json：免责/不自动修改/不读凭据说明存在', /未验证的原始证据/.test(JSON.stringify(meta.notes)) && /不自动修改/.test(meta.notes.noAutoApply) && /凭据/.test(meta.notes.credentials));
    ok('meta.json：安全说明覆盖重定向 https/允许主机/非公网字面量/不做 DNS 解析',
      /重定向/.test(meta.notes.security) && /https/.test(meta.notes.security) && /允许集合/.test(meta.notes.security) && /非公网字面量/.test(meta.notes.security) && /不做 DNS 解析/.test(meta.notes.security) && /重定向/.test(meta.limits.redirectPolicy) && /允许集合/.test(meta.allowlist.note));
    ok('meta.json：outputFiles 列全产物', Array.isArray(meta.outputFiles) && meta.outputFiles.includes('index.md') && meta.outputFiles.includes('meta.json') && meta.outputFiles.filter((f) => f.startsWith('pages/')).length === 10);

    // 价格源
    const or = readJson(path.join(outMain, 'openrouter-prices.json'));
    ok('价格源 JSON：status ok、source URL、4 个模型、动态字段统计', or.source.status === 'ok' && or.source.requestUrl === `${BASE}/openrouter` && or.source.httpStatus === 200 && or.models.length === 4 && or.counts.total === 4);
    const orAlpha = or.models.find((m) => m.id === 'alpha/text-1');
    ok('价格源 JSON：alpha 换算值与原始 pricing 保留', orAlpha.pricing.input.usdPerMillion === 1 && orAlpha.pricing.output.usdPerMillion === 2 && orAlpha.pricing.raw.prompt === '0.000001' && orAlpha.pricing.input.raw === '0.000001');
    const orGamma = or.models.find((m) => m.id === 'gamma/missing');
    ok('价格源 JSON：gamma 缺字段/缺输出价如实标注', orGamma.pricing.output.status === 'missing' && orGamma.contextLength === null && orGamma.architecture === null);
    const orMd = readFileSync(path.join(outMain, 'openrouter-prices.md'), 'utf8');
    ok('价格源 md：可读表格含换算/缺失/0/异常标注', orMd.includes('USD/1M') && orMd.includes('缺失') && orMd.includes('0（原始 0）') && orMd.includes('异常') && orMd.includes('全量保留') && orMd.includes('alpha/text-1'));

    // 页面源
    const lma = readJson(path.join(outMain, 'pages/lmarena.json'));
    ok('页面 lmarena：ok、HTTP 200、提取文本、非 JS 空壳、hash/元数据齐全',
      lma.status === 'ok' && lma.httpStatus === 200 && lma.possibleJsShell === false && lma.textChars > 200 && lma.rawBytes === Buffer.byteLength(LMA_HTML) &&
      lma.rawSha256 === sha256Hex(Buffer.from(LMA_HTML)) && /^[0-9a-f]{64}$/.test(lma.textSha256) && lma.requestUrl === `${BASE}/page/lmarena` && lma.finalUrl === `${BASE}/page/lmarena` && typeof lma.contentType === 'string' && lma.contentType.includes('text/html') && lma.fetchedAt === FIXED_NOW.toISOString(), JSON.stringify({ s: lma.status, js: lma.possibleJsShell, ch: lma.textChars }));
    const lmaMd = readFileSync(path.join(outMain, 'pages/lmarena.md'), 'utf8');
    ok('页面 lmarena md：包含提取文本与未信任提示，不含 script 内容', lmaMd.includes('LMArena Leaderboard') && lmaMd.includes('未信任数据') && !lmaMd.includes('should-not-appear-fake-value') && !lmaMd.includes('window.__SECRET_ARENA__'));
    const lmaRawText = lmaMd.slice(lmaMd.indexOf('---\n') + 4).trim();
    ok('页面 lmarena：textSha256 与 md 正文一致', lma.textSha256 === sha256Hex(lmaRawText), `${lma.textSha256} vs ${sha256Hex(lmaRawText)}`);

    const aa = readJson(path.join(outMain, 'pages/artificial-analysis.json'));
    ok('页面 artificial-analysis：HTTP 500 记为 failed 并保留错误与元数据', aa.status === 'failed' && aa.httpStatus === 500 && /HTTP 500/.test(aa.error) && aa.rawSha256 && aa.possibleJsShell === false, JSON.stringify({ s: aa.status, e: aa.error }));
    ok('页面 artificial-analysis md：失败说明，不编造内容', readFileSync(path.join(outMain, 'pages/artificial-analysis.md'), 'utf8').includes('抓取失败'));

    const livebench = readJson(path.join(outMain, 'pages/livebench.json'));
    ok('页面 livebench：JS 空壳 → status empty + possible-js-shell true，无文本不编造', livebench.status === 'empty' && livebench.possibleJsShell === true && livebench.textChars === 0 && livebench.httpStatus === 200, JSON.stringify({ s: livebench.status, js: livebench.possibleJsShell, ch: livebench.textChars }));
    ok('页面 livebench md：标记 possible-js-shell 且注明未编造', /possible-js-shell/.test(readFileSync(path.join(outMain, 'pages/livebench.md'), 'utf8')) && /未编造/.test(readFileSync(path.join(outMain, 'pages/livebench.md'), 'utf8')));

    const swe = readJson(path.join(outMain, 'pages/swebench.json'));
    ok('页面 swebench：直接 200 → ok，请求 URL / 最终 URL / HTTP 状态一致',
      swe.status === 'ok' && swe.requestUrl === `${BASE}/page/swebench` && swe.finalUrl === `${BASE}/page/swebench` && swe.httpStatus === 200 && swe.textChars > 0, JSON.stringify({ s: swe.status, f: swe.finalUrl }));

    const aider = readJson(path.join(outMain, 'pages/aider.json'));
    ok('页面 aider：提取文本超过 60k 字符 → 截断并注明；原始响应未截断',
      aider.status === 'ok' && aider.textTruncated === true && aider.textStoredChars === TEXT_MAX_CHARS && aider.textChars > TEXT_MAX_CHARS && aider.rawTruncated === false, JSON.stringify({ t: aider.textTruncated, stored: aider.textStoredChars, chars: aider.textChars }));
    const aiderMd = readFileSync(path.join(outMain, 'pages/aider.md'), 'utf8');
    ok('页面 aider md：注明超 60000 字符已截断且含文本 sha256', aiderMd.includes(`超过 ${TEXT_MAX_CHARS} 字符上限，下文已截断`) && aiderMd.includes('提取文本 sha256'));

    // HN 社区源
    const hn = readJson(path.join(outMain, 'community-hn.json'));
    ok('HN JSON：ok、90 天窗口、4 个查询全部成功、故事去重后 3 条', hn.source.status === 'ok' && hn.windowDays === 90 && hn.counts.queriesTotal === 4 && hn.counts.queriesOk === 4 && hn.counts.storiesAfterDedupe === 3 && hn.counts.storiesBeforeDedupe === 4 && hn.stories.length === 3, JSON.stringify(hn.counts));
    ok('HN JSON：按热度排序 2002 → 1001 → 3003（同分按时间较新优先）', hn.stories.map((s) => s.objectID).join(',') === '2002,1001,3003', JSON.stringify(hn.stories.map((s) => [s.objectID, s.points, s.created_at_i])));
    const story1001 = hn.stories.find((s) => s.objectID === '1001');
    ok('HN JSON：重复故事按 objectID 合并 matchedQueries', story1001.matchedQueries.length === 2 && story1001.matchedQueries.includes('LLM benchmark') && story1001.matchedQueries.includes('AI model release'), JSON.stringify(story1001.matchedQueries));
    ok('HN JSON：规范化字段 title/url/points/num_comments/created_at/objectID/HN 链接',
      story1001.title === STORY_A.title && story1001.url === STORY_A.url && story1001.points === 50 && story1001.num_comments === 10 && story1001.created_at === STORY_A.created_at && story1001.objectID === '1001' && story1001.hnUrl === 'https://news.ycombinator.com/item?id=1001');
    const story2002 = hn.stories.find((s) => s.objectID === '2002');
    ok('HN JSON：无 url 的 Ask HN 帖子保留 url:null 且仍有 HN 链接', story2002.url === null && story2002.hnUrl === 'https://news.ycombinator.com/item?id=2002');
    const zeroHitQuery = hn.queries.find((q) => q.query === 'AI model pricing');
    ok('HN JSON：空结果查询如实记录 hitsReturned 0（不伪造故事）', zeroHitQuery.status === 'ok' && zeroHitQuery.hitsReturned === 0, JSON.stringify(zeroHitQuery));
    const hnMd = readFileSync(path.join(outMain, 'community-hn.md'), 'utf8');
    ok('HN md：含未信任提示、前 3 条标题与 HN 链接', hnMd.includes('未信任') && hnMd.includes('Shared benchmark story') && hnMd.includes('Hot model release discussion') && hnMd.includes('https://news.ycombinator.com/item?id=1001') && hnMd.includes('Older benchmark story'));

    const hnReqs = serverState.hnRequests.filter((r) => ['LLM benchmark', 'AI model release', 'AI model pricing', '模型评测'].includes(r.query));
    ok('HN 请求：固定 4 组查询、tags=story、numericFilters=created_at_i>90天前、hitsPerPage=50',
      HN_QUERIES.every((q) => hnReqs.some((r) => r.query === q)) && hnReqs.every((r) => r.tags === 'story' && r.numericFilters === `created_at_i>${expectedSince}` && r.hitsPerPage === '50'),
      JSON.stringify(hnReqs.slice(0, 4)));

    // index.md
    const indexMd = readFileSync(path.join(outMain, 'index.md'), 'utf8');
    ok('index.md：未信任声明 / 不自动修改 / 回看原始来源与日期 / 各源状态表',
      indexMd.includes('未验证的原始证据') && indexMd.includes('不自动修改') && indexMd.includes('原始来源') && indexMd.includes('日期') && indexMd.includes('未信任') && indexMd.includes('possible-js-shell'));
    ok('index.md：重定向限制说明与对外部 URL 净化说明存在',
      indexMd.includes('重定向限制') && indexMd.includes('只允许重定向到 https') && indexMd.includes('非公网字面量') && indexMd.includes('不做 DNS 解析') && indexMd.includes('外链只保留可解析的 http/https URL'));
    ok('index.md：列出 openrouter / 5 个页面 / HN 与相对链接', ['openrouter-prices.md', 'pages/lmarena.md', 'pages/artificial-analysis.md', 'pages/livebench.md', 'pages/swebench.md', 'pages/aider.md', 'community-hn.md', 'meta.json'].every((f) => indexMd.includes(`./${f}`)));
    ok('index.md：不泄露被剥离的 script 文本', !indexMd.includes('should-not-appear-fake-value'));
    cliOutputs.push(indexMd);
  }

  // ===================== 5. 原始响应 >2MB 截断 + 文本 60k 截断 =====================
  {
    const outBig = path.join(tempRoot, 'big-out');
    const result = await runRefresh({
      outDir: outBig, timeoutMs: 5000, clock: FIXED_CLOCK,
      openRouterUrl: `${BASE}/openrouter`, hnBaseUrl: `${BASE}/hn`,
      pages: [{ id: 'bigpage', title: 'Big page', url: `${BASE}/bigpage` }],
    });
    ok('大页面：单页 ok 且整体 ok', result.ok === true && result.pages[0].status === 'ok', JSON.stringify({ ok: result.ok, st: result.pages[0].status }));
    const big = readJson(path.join(outBig, 'pages/bigpage.json'));
    ok('大页面：原始响应截断到 2MB 上限并注明', big.rawTruncated === true && big.rawBytes === RAW_MAX_BYTES && /超过/.test(big.notes.join(' ')) && /^[0-9a-f]{64}$/.test(big.rawSha256), JSON.stringify({ bytes: big.rawBytes, rawTrunc: big.rawTruncated, notes: big.notes }));
    ok('大页面：文本超过 60k 字符截断，保存 60000 字符', big.textTruncated === true && big.textStoredChars === TEXT_MAX_CHARS && big.textChars > TEXT_MAX_CHARS && big.textChars < Buffer.byteLength(BIG_HTML) + 100, JSON.stringify({ chars: big.textChars, stored: big.textStoredChars }));
    const bigMd = readFileSync(path.join(outBig, 'pages/bigpage.md'), 'utf8');
    ok('大页面 md：注明原始与文本截断', bigMd.includes(`超过 ${RAW_MAX_BYTES} 字节上限`) && bigMd.includes(`超过 ${TEXT_MAX_CHARS} 字符上限`) && bigMd.includes('原始响应 sha256'));
    ok('大页面：sha256 对已保存内容可复算（raw 为原始响应前缀）', big.rawTruncated && big.rawSha256.length === 64 && big.textSha256.length === 64);
  }

  // ===================== 6. 超时 + HN 空结果（empty）继续 =====================
  {
    const outTimeout = path.join(tempRoot, 'timeout-out');
    serverState.mode = 'empty-hn';
    const t0 = Date.now();
    const result = await runRefresh({
      outDir: outTimeout, timeoutMs: 200, clock: FIXED_CLOCK,
      openRouterUrl: `${BASE}/openrouter`, hnBaseUrl: `${BASE}/hn`,
      pages: [{ id: 'hang', title: 'Hang page', url: `${BASE}/hang` }],
    });
    const elapsed = Date.now() - t0;
    serverState.mode = 'default';
    ok('超时：挂起页面在 timeout 后失败并继续，其它源仍产出 → ok true', result.ok === true && result.pages[0].status === 'failed' && /超时/.test(result.pages[0].error), JSON.stringify({ ok: result.ok, page: result.pages[0].status, err: result.pages[0].error }));
    ok('超时：整体在合理时间内返回（<4s）', elapsed < 4000, `elapsed=${elapsed}ms`);
    ok('空结果：HN 查询成功但无故事 → status empty，不伪造结果', result.hn.status === 'empty' && result.hn.storyCount === 0 && result.counts.empty === 1 && result.counts.ok === 1 && result.counts.failed === 1, JSON.stringify({ hn: result.hn.status, counts: result.counts }));
    ok('空结果：总体状态 partial 且 exitCode 0', result.overallStatus === 'partial' && result.exitCode === 0, JSON.stringify({ overall: result.overallStatus, exit: result.exitCode }));
    const hnJson = readJson(path.join(outTimeout, 'community-hn.json'));
    ok('空结果：community-hn.json 记录 4 个查询成功、0 条故事', hnJson.counts.queriesOk === 4 && hnJson.stories.length === 0 && hnJson.source.status === 'empty');
    ok('空结果：community-hn.md 明确说明窗口内无故事', readFileSync(path.join(outTimeout, 'community-hn.md'), 'utf8').includes('没有返回故事'));
  }

  // ===================== 7. 全部源失败：exitCode 1 且仍写失败记录 =====================
  {
    const outFail = path.join(tempRoot, 'all-fail-out');
    serverState.mode = 'fail-all';
    const result = await runRefresh({ ...localEndpoints, outDir: outFail, timeoutMs: 3000, clock: FIXED_CLOCK });
    serverState.mode = 'default';
    ok('全部失败：ok false / exitCode 1 / overallStatus failed', result.ok === false && result.exitCode === 1 && result.overallStatus === 'failed', JSON.stringify({ ok: result.ok, exit: result.exitCode, overall: result.overallStatus }));
    ok('全部失败：7 个源全部 failed，计数正确', result.counts.failed === 7 && result.counts.ok === 0 && result.sources.every((s) => s.status === 'failed'), JSON.stringify(result.counts));
    const meta = readJson(path.join(outFail, 'meta.json'));
    ok('全部失败：meta.json 仍写出并记录失败原因', meta.ok === false && meta.overallStatus === 'failed' && meta.sources.every((s) => s.error) && existsSync(path.join(outFail, 'index.md')));
    const or = readJson(path.join(outFail, 'openrouter-prices.json'));
    ok('全部失败：价格源不编造模型/价格（models 为空，status failed）', or.source.status === 'failed' && Array.isArray(or.models) && or.models.length === 0);
  }

  // ===================== 8. 安全：重定向目标校验（协议 / 主机 allowlist / 非公网字面量） =====================
  {
    const outProto = path.join(tempRoot, 'proto-out');
    let calls = 0;
    const fakeFetch = async () => {
      calls += 1;
      return new Response(null, { status: 302, headers: { location: 'ftp://evil.invalid/payload' } });
    };
    const result = await runRefresh({
      outDir: outProto, timeoutMs: 1000, clock: FIXED_CLOCK, fetchImpl: fakeFetch,
      openRouterUrl: 'https://allowed.invalid/models', hnBaseUrl: 'https://allowed.invalid',
      pages: [{ id: 'p', title: 'P', url: 'https://allowed.invalid/p' }],
    });
    ok('协议安全：重定向到 ftp:// 被拒绝，所有源 failed 且无可用产出',
      result.ok === false && result.exitCode === 1 && result.sources.every((s) => s.status === 'failed' && /重定向被拒绝/.test(s.error) && /https/.test(s.error)), JSON.stringify(result.sources.map((s) => s.error)));
    ok('协议安全：每个逻辑请求只调用一次 fetch（OpenRouter 1 + 页面 1 + HN 4 查询 = 6，未跟到 ftp）', calls === 6, `calls=${calls}`);
    const protoJson = readJson(path.join(outProto, 'pages/p.json'));
    ok('协议安全：被拒页面的产物记为 failed 且无正文/hash', protoJson.status === 'failed' && protoJson.rawBytes === 0 && protoJson.rawSha256 === null && protoJson.textChars === 0);
  }

  {
    const runRedirectCase = async ({ name, pageUrl, pageExtra = {}, makeResponse }) => {
      const outDir = path.join(tempRoot, `redir-${name}`);
      const callsTo = [];
      const fakeFetch = async (input) => {
        const u = typeof input === 'string' ? input : input.url;
        callsTo.push(u);
        return makeResponse(u);
      };
      const result = await runRefresh({
        outDir, timeoutMs: 1000, clock: FIXED_CLOCK, fetchImpl: fakeFetch,
        openRouterUrl: 'https://allowed.invalid/models', hnBaseUrl: 'https://allowed.invalid',
        pages: [{ id: 'p', title: 'P', url: pageUrl, ...pageExtra }],
      });
      return { result, callsTo, page: result.pages[0], json: readJson(path.join(outDir, 'pages/p.json')), md: readFileSync(path.join(outDir, 'pages/p.md'), 'utf8') };
    };
    const failsWith500 = () => new Response('fail', { status: 500, headers: { 'content-type': 'text/plain' } });
    const htmlOk = (title) => new Response(`<html><body><h1>${title}</h1><p>${'visible snapshot text '.repeat(40)}</p></body></html>`, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
    const redirect = (location) => new Response(null, { status: 302, headers: { location } });
    const loopbackTarget = 'https://127.0.0.1/admin';

    // 8a 跨主机重定向到 127.0.0.1：拒绝且只发生一次 GET
    const adminBefore = serverState.requests.filter((r) => r.pathname === '/admin').length;
    let c = await runRedirectCase({
      name: 'cross-host-loopback', pageUrl: 'https://allowed.invalid/p',
      makeResponse: (u) => (u === 'https://allowed.invalid/p' ? redirect(loopbackTarget) : failsWith500()),
    });
    ok('重定向安全：跨主机重定向到 127.0.0.1 被拒（failed，不继续 GET）',
      c.page.status === 'failed' && /重定向被拒绝/.test(c.page.error) && /127\.0\.0\.1/.test(c.page.error) && /非公网/.test(c.page.error), c.page.error);
    ok('重定向安全：跨主机回环目标只发生一次 GET，未请求 /admin，未写响应正文',
      c.callsTo.filter((u) => u === 'https://allowed.invalid/p').length === 1 && !c.callsTo.includes(loopbackTarget) &&
      serverState.requests.filter((r) => r.pathname === '/admin').length === adminBefore &&
      c.json.rawBytes === 0 && c.json.rawSha256 === null && c.json.textChars === 0 && c.md.includes('抓取失败'), JSON.stringify(c.callsTo));
    ok('重定向安全：被拒后 OpenRouter/HN 也失败 → 全部失败非零', c.result.ok === false && c.result.exitCode === 1 && c.result.sources.every((s) => s.status === 'failed'));

    // 私网字面量即使被显式写进 allowedRedirectHosts 也拒绝
    c = await runRedirectCase({
      name: 'private-allowlisted', pageUrl: 'https://allowed.invalid/p', pageExtra: { allowedRedirectHosts: ['127.0.0.1'] },
      makeResponse: (u) => (u === 'https://allowed.invalid/p' ? redirect(loopbackTarget) : failsWith500()),
    });
    ok('重定向安全：私网/回环字面量即使显式列入 allowedRedirectHosts 仍被拒',
      c.page.status === 'failed' && /重定向被拒绝/.test(c.page.error) && /非公网/.test(c.page.error) && c.callsTo.filter((u) => u === 'https://allowed.invalid/p').length === 1 && !c.callsTo.includes(loopbackTarget), c.page.error);

    // 公网但不属于该源允许集合的主机
    c = await runRedirectCase({
      name: 'cross-host-public', pageUrl: 'https://allowed.invalid/p',
      makeResponse: (u) => (u === 'https://allowed.invalid/p' ? redirect('https://evil.example.test/steal') : failsWith500()),
    });
    ok('重定向安全：https 公网但不在 allowlist 的跨主机目标被拒，且只 GET 一次',
      c.page.status === 'failed' && /重定向被拒绝/.test(c.page.error) && /不在允许集合/.test(c.page.error) && /evil\.example\.test/.test(c.page.error) && c.callsTo.filter((u) => u === 'https://allowed.invalid/p').length === 1 && !c.callsTo.includes('https://evil.example.test/steal'), c.page.error);

    // 8b http 降级 / 非默认端口 / 带凭据
    c = await runRedirectCase({
      name: 'downgrade-http', pageUrl: 'https://allowed.invalid/p',
      makeResponse: (u) => (u === 'https://allowed.invalid/p' ? redirect('http://allowed.invalid/final') : failsWith500()),
    });
    ok('重定向安全：https → http 降级被拒，不跟到 http 目标',
      c.page.status === 'failed' && /重定向被拒绝/.test(c.page.error) && /必须是 https/.test(c.page.error) && c.callsTo.filter((u) => u === 'https://allowed.invalid/p').length === 1 && !c.callsTo.includes('http://allowed.invalid/final'), c.page.error);
    c = await runRedirectCase({
      name: 'non-default-port', pageUrl: 'https://allowed.invalid/p',
      makeResponse: (u) => (u === 'https://allowed.invalid/p' ? redirect('https://allowed.invalid:8443/final') : failsWith500()),
    });
    ok('重定向安全：同主机非 443 端口被拒', c.page.status === 'failed' && /重定向被拒绝/.test(c.page.error) && /默认 https 端口/.test(c.page.error) && c.callsTo.filter((u) => u === 'https://allowed.invalid/p').length === 1, c.page.error);
    c = await runRedirectCase({
      name: 'embedded-credentials', pageUrl: 'https://allowed.invalid/p',
      makeResponse: (u) => (u === 'https://allowed.invalid/p' ? redirect('https://user:pass@allowed.invalid/final') : failsWith500()),
    });
    ok('重定向安全：同主机但带凭据的 URL 被拒', c.page.status === 'failed' && /重定向被拒绝/.test(c.page.error) && /凭据/.test(c.page.error) && c.callsTo.filter((u) => u === 'https://allowed.invalid/p').length === 1, c.page.error);

    // 8c 允许的同主机 https 重定向仍正常工作
    c = await runRedirectCase({
      name: 'same-host-https', pageUrl: 'https://allowed.invalid/start',
      makeResponse: (u) => {
        if (u === 'https://allowed.invalid/start') return redirect('/final');
        if (u === 'https://allowed.invalid/final') return htmlOk('Allowed same-host redirect');
        return failsWith500();
      },
    });
    ok('重定向安全：同主机 https 重定向正常跟随（最终 URL/状态/文本）',
      c.page.status === 'ok' && c.result.ok === true && c.page.requestUrl === 'https://allowed.invalid/start' && c.page.finalUrl === 'https://allowed.invalid/final' && c.page.httpStatus === 200 && c.page.textChars > 120 && c.page.possibleJsShell === false && c.md.includes('Allowed same-host redirect'), JSON.stringify({ s: c.page.status, f: c.page.finalUrl, e: c.page.error }));
    ok('重定向安全：同主机合法重定向恰好两次 GET（start → final，各一次）',
      c.callsTo.filter((u) => u === 'https://allowed.invalid/start').length === 1 && c.callsTo.filter((u) => u === 'https://allowed.invalid/final').length === 1 && c.callsTo.filter((u) => u === 'https://allowed.invalid/start' || u === 'https://allowed.invalid/final').length === 2, JSON.stringify(c.callsTo));

    // 8d 明确列出的同站变体：默认拒绝，显式配置后允许
    const variantMake = (u) => {
      if (u === 'https://allowed.invalid/variant-start') return redirect('https://www.allowed.invalid/variant-final');
      if (u === 'https://www.allowed.invalid/variant-final') return htmlOk('Allowed same-site variant');
      return failsWith500();
    };
    c = await runRedirectCase({ name: 'variant-default-denied', pageUrl: 'https://allowed.invalid/variant-start', makeResponse: variantMake });
    ok('重定向安全：未显式配置的同站变体（www.）默认被拒',
      c.page.status === 'failed' && /重定向被拒绝/.test(c.page.error) && /不在允许集合/.test(c.page.error) && !c.callsTo.includes('https://www.allowed.invalid/variant-final'), c.page.error);
    c = await runRedirectCase({ name: 'variant-explicit-allowed', pageUrl: 'https://allowed.invalid/variant-start', pageExtra: { allowedRedirectHosts: ['www.allowed.invalid'] }, makeResponse: variantMake });
    ok('重定向安全：显式列入 allowedRedirectHosts 的同站 https 变体正常跟随',
      c.page.status === 'ok' && c.result.ok === true && c.page.finalUrl === 'https://www.allowed.invalid/variant-final' && c.page.httpStatus === 200 && c.md.includes('Allowed same-site variant'), JSON.stringify({ s: c.page.status, f: c.page.finalUrl, e: c.page.error }));
  }

  // ===================== 8e. HN 外链净化在 JSON 与 Markdown 渲染中的表现 =====================
  {
    const outHn = path.join(tempRoot, 'hn-url-out');
    const evilStories = [
      { objectID: 'evil-1', title: 'Evil multiline URL', points: 10, num_comments: 3, created_at: '2026-12-10T00:00:00Z', created_at_i: 1796860800, url: 'https://example.invalid/ok\n[click](javascript:alert(1))' },
      { objectID: 'evil-2', title: 'Evil protocol URL', points: 9, num_comments: 2, created_at: '2026-12-10T00:00:00Z', created_at_i: 1796860800, url: 'javascript:alert(1)' },
      { objectID: 'evil-3', title: 'Evil angle URL', points: 8, num_comments: 1, created_at: '2026-12-10T00:00:00Z', created_at_i: 1796860800, url: 'https://example.invalid/"><script>alert(1)</script>' },
      { objectID: 'evil-4', title: 'Evil pipe URL', points: 7, num_comments: 0, created_at: '2026-12-10T00:00:00Z', created_at_i: 1796860800, url: 'https://example.invalid/a|b\r\n[c](javascript:alert(1))' },
      { objectID: 'safe-1', title: 'Safe link story', points: 6, num_comments: 4, created_at: '2026-12-10T00:00:00Z', created_at_i: 1796860800, url: 'https://example.invalid/ok_(x)?a=1&b=2' },
    ];
    const fakeFetch = async (input) => {
      const u = typeof input === 'string' ? input : input.url;
      if (u.startsWith('https://hn.test/api/v1/search_by_date?')) return new Response(JSON.stringify({ hits: evilStories }), { status: 200, headers: { 'content-type': 'application/json' } });
      if (u === 'https://pages.test/p') return new Response(`<html><body><h1>Page</h1><p>${'visible page text '.repeat(40)}</p></body></html>`, { status: 200, headers: { 'content-type': 'text/html' } });
      return new Response('fail', { status: 500, headers: { 'content-type': 'text/plain' } });
    };
    const res = await runRefresh({
      outDir: outHn, timeoutMs: 1000, clock: FIXED_CLOCK, fetchImpl: fakeFetch,
      openRouterUrl: 'https://api.test/models', hnBaseUrl: 'https://hn.test',
      pages: [{ id: 'p', title: 'P', url: 'https://pages.test/p' }],
    });
    ok('HN 外链渲染：页面与 HN 源 ok，整体成功', res.ok === true && res.hn.status === 'ok' && res.pages[0].status === 'ok', JSON.stringify(res.counts));
    const hnJson = readJson(path.join(outHn, 'community-hn.json'));
    const byId = Object.fromEntries(hnJson.stories.map((s) => [s.objectID, s]));
    ok('HN 外链 JSON：恶意/多行/协议/尖括号/管道 URL 全部置 null，合法 https 保留',
      ['evil-1', 'evil-2', 'evil-3', 'evil-4'].every((id) => byId[id].url === null) && byId['safe-1'].url === 'https://example.invalid/ok_(x)?a=1&b=2', JSON.stringify(hnJson.stories.map((s) => [s.objectID, s.url])));
    ok('HN 外链 JSON：url/hnUrl 不含原始控制字符或尖括号',
      hnJson.stories.every((s) => !/[\u0000-\u001f\u007f-\u009f<>]/.test(`${s.url ?? ''}${s.hnUrl ?? ''}`)));
    const hnMd = readFileSync(path.join(outHn, 'community-hn.md'), 'utf8');
    const indexMd = readFileSync(path.join(outHn, 'index.md'), 'utf8');
    ok('HN 外链 Markdown：不出现 javascript:/[click]/尖括号注入片段或管道 URL',
      !hnMd.includes('javascript:') && !hnMd.includes('[click]') && !hnMd.includes('<script>') && !hnMd.includes('example.invalid/a|b') &&
      !indexMd.includes('javascript:') && !indexMd.includes('[click]') && !indexMd.includes('<script>'), hnMd.split('\n').filter((l) => /javascript:|\[click\]|<script>/.test(l)).join('\n').slice(0, 500));
    ok('HN 外链 Markdown：合法外链以 <...> 目标渲染，恶意条目仅保留 HN 链接',
      hnMd.includes('[原文](<https://example.invalid/ok_(x)?a=1&b=2>)') && hnMd.includes('[HN](<https://news.ycombinator.com/item?id=evil-1>)') &&
      !hnMd.includes('[原文](<https://example.invalid/ok\n') && indexMd.includes('[原文](<https://example.invalid/ok_(x)?a=1&b=2>)'));
    ok('HN 外链 Markdown：每条故事行仍保持表格列数（管道 URL 不破坏表格）',
      hnMd.split('\n').filter((l) => /\[HN\]\(</.test(l)).length === 5 && hnMd.split('\n').filter((l) => /\[HN\]\(</.test(l)).every((l) => l.split('|').length === 9), hnMd.split('\n').filter((l) => /\[HN\]\(</.test(l)).map((l) => l.split('|').length).join(','));
  }

  // ===================== 9. 输出目录保护：非空目录拒绝覆盖且不发请求 =====================
  {
    const nonEmpty = path.join(tempRoot, 'nonempty-out');
    mkdirSync(nonEmpty, { recursive: true });
    writeFileSync(path.join(nonEmpty, 'keep.txt'), 'user data', 'utf8');
    const reqBefore = serverState.requests.length;
    let err = null;
    try {
      await runRefresh({ ...localEndpoints, outDir: nonEmpty, timeoutMs: 1000, clock: FIXED_CLOCK });
    } catch (e) { err = e; }
    ok('输出目录保护：非空 --out 报错拒绝覆盖', !!err && /非空/.test(err.message), err && err.message);
    ok('输出目录保护：原有文件未被改动、未写 index/meta、未发起网络请求',
      readFileSync(path.join(nonEmpty, 'keep.txt'), 'utf8') === 'user data' && !existsSync(path.join(nonEmpty, 'index.md')) && !existsSync(path.join(nonEmpty, 'meta.json')) && serverState.requests.length === reqBefore);
  }

  // ===================== 10. CLI：--help 与非法参数 =====================
  {
    const help = await spawnCli(['--help']);
    ok('CLI --help：退出码 0', help.code === 0, help.stderr);
    ok('CLI --help：说明用途、固定源、输出与未信任/不自动修改/原始来源日期提示',
      help.stdout.includes('model-evidence-refresh') && help.stdout.includes(OPENROUTER_URL) && PAGE_SOURCES.every((p) => help.stdout.includes(p.url)) && help.stdout.includes('hn.algolia.com') &&
      help.stdout.includes('~/.agents/local/model-evidence/<YYYYMMDD-HHmmss>/') && help.stdout.includes('未信任') && help.stdout.includes('不自动修改') && help.stdout.includes('原始来源') && help.stdout.includes('日期'), help.stdout.slice(0, 500));
    ok('CLI --help：安全边界说明重定向仅 https + 允许主机集合 + 拒绝非公网字面量 + 不做 DNS 解析',
      help.stdout.includes('重定向同样受限') && help.stdout.includes('允许集合') && help.stdout.includes('非公网字面量') && help.stdout.includes('不做 DNS 解析') && help.stdout.includes('https'), help.stdout.slice(0, 800));
    ok('CLI --help：不泄露假凭据', !Object.values(FAKE_SECRETS).some((s) => help.stdout.includes(s) || help.stderr.includes(s)));

    for (const [label, args] of [['未知参数', ['--bogus']], ['缺 --out 值', ['--out']], ['非法 --timeout', ['--timeout', 'abc']], ['--timeout 0', ['--timeout', '0']], ['不支持的 URL 参数', ['--url', 'https://evil.example/x']]]) {
      const r = await spawnCli(args);
      ok(`CLI 非法参数（${label}）：非零退出且有可读错误`, r.code !== 0 && /错误/.test(r.stderr) && r.stdout === '', JSON.stringify({ code: r.code, stderr: r.stderr.slice(0, 200) }));
    }

    const fileAsOut = path.join(tempRoot, 'not-a-dir.txt');
    writeFileSync(fileAsOut, 'x', 'utf8');
    const r = await spawnCli(['--out', fileAsOut]);
    ok('CLI --out 指向已存在文件：可读错误且非零退出', r.code === 1 && /不是目录/.test(r.stderr), JSON.stringify({ code: r.code, stderr: r.stderr.slice(0, 200) }));
  }

  // ===================== 11. CLI：绝对路径 --out 端到端（preload 改写固定 URL 到 loopback） =====================
  const cliLogFile = path.join(tempRoot, 'cli-requests.jsonl');
  {
    const absOut = path.join(tempRoot, 'cli-abs-out');
    const r = await spawnCli(['--out', absOut, '--timeout', '5000'], { preload: true, env: { MODEL_EVIDENCE_TEST_MAP: MAP_FILE, MODEL_EVIDENCE_TEST_LOG: cliLogFile } });
    cliOutputs.push(r.stdout, r.stderr);
    ok('CLI 绝对 --out：退出码 0（部分源失败仍成功）', r.code === 0, `code=${r.code}\n${r.stderr}\n${r.stdout}`.slice(0, 600));
    ok('CLI 绝对 --out：stdout 含简洁摘要、各源状态与 index.md 完整路径', r.stdout.includes('模型外部证据刷新') && r.stdout.includes('index.md：') && r.stdout.includes(path.join(absOut, 'index.md')) && r.stdout.includes('openrouter-prices: ok') && r.stdout.includes('community-hn: ok') && r.stdout.includes('artificial-analysis: failed') && r.stdout.includes('livebench: empty'), r.stdout.slice(0, 600));
    ok('CLI 绝对 --out：index.md/meta.json 等写到指定绝对目录', existsSync(path.join(absOut, 'index.md')) && existsSync(path.join(absOut, 'meta.json')) && existsSync(path.join(absOut, 'pages/lmarena.md')));
    const meta = readJson(path.join(absOut, 'meta.json'));
    ok('CLI 绝对 --out：meta 中 outDir 为绝对路径，timeoutMs 参数生效', meta.outDir === absOut && meta.timeoutMs === 5000 && meta.overallStatus === 'partial', JSON.stringify({ out: meta.outDir, t: meta.timeoutMs, st: meta.overallStatus }));
    ok('CLI 绝对 --out：stdout 不泄露假凭据', !Object.values(FAKE_SECRETS).some((s) => r.stdout.includes(s) || r.stderr.includes(s)));
  }

  // ===================== 12. CLI：相对路径 --out（相对 cwd 解析） =====================
  {
    const workDir = path.join(tempRoot, 'relative-work');
    mkdirSync(workDir, { recursive: true });
    const r = await spawnCli(['--out', path.join('nested', 'rel-out')], { preload: true, cwd: workDir, env: { MODEL_EVIDENCE_TEST_MAP: MAP_FILE, MODEL_EVIDENCE_TEST_LOG: cliLogFile } });
    cliOutputs.push(r.stdout, r.stderr);
    const expectedOut = path.join(workDir, 'nested', 'rel-out');
    ok('CLI 相对 --out：退出码 0，按 cwd 解析并写到指定相对目录', r.code === 0 && existsSync(path.join(expectedOut, 'index.md')) && existsSync(path.join(expectedOut, 'meta.json')), `code=${r.code}\n${r.stderr.slice(0, 400)}`);
    ok('CLI 相对 --out：stdout 打印绝对 index.md 路径', r.stdout.includes(path.join(expectedOut, 'index.md')), r.stdout.slice(0, 300));
    const meta = readJson(path.join(expectedOut, 'meta.json'));
    ok('CLI 相对 --out：meta.outDir 为解析后的绝对路径', meta.outDir === expectedOut, meta.outDir);
    const repoAbs = path.join(ROOT, path.join('nested', 'rel-out'));
    ok('CLI 相对 --out：没有写到仓库 cwd 下', !existsSync(repoAbs));
  }

  // ===================== 13. CLI：默认无 --out → $HOME/.agents/local/model-evidence/<timestamp>/ =====================
  {
    const fakeHome = path.join(tempRoot, 'cli-home');
    const workDir = path.join(tempRoot, 'default-work');
    mkdirSync(workDir, { recursive: true });
    const r = await spawnCli([], { preload: true, cwd: workDir, env: { MODEL_EVIDENCE_TEST_MAP: MAP_FILE, MODEL_EVIDENCE_TEST_LOG: cliLogFile, HOME: fakeHome, USERPROFILE: fakeHome } });
    cliOutputs.push(r.stdout, r.stderr);
    const idxMatch = r.stdout.match(/index\.md：(.+index\.md)/);
    const idxPath = idxMatch ? idxMatch[1].trim() : '';
    const relFromHome = idxPath ? path.relative(fakeHome, idxPath).split(path.sep) : [];
    ok('CLI 默认输出：退出码 0，stdout 含 index.md 完整路径', r.code === 0 && idxPath && path.isAbsolute(idxPath), `code=${r.code}\n${r.stdout.slice(0, 400)}\n${r.stderr.slice(0, 300)}`);
    ok('CLI 默认输出：路径为 <home>/.agents/local/model-evidence/<YYYYMMDD-HHmmss>/index.md',
      relFromHome.length === 5 && relFromHome[0] === '.agents' && relFromHome[1] === 'local' && relFromHome[2] === 'model-evidence' && /^\d{8}-\d{6}$/.test(relFromHome[3]) && relFromHome[4] === 'index.md', JSON.stringify(relFromHome));
    ok('CLI 默认输出：证据包确实落在临时 home 下，cwd 与仓库均无产物',
      idxPath && existsSync(idxPath) && existsSync(path.join(path.dirname(idxPath), 'meta.json')) && readdirSync(workDir).length === 0 && !existsSync(path.join(ROOT, '.agents', 'local', 'model-evidence')));
  }

  // ===================== 14. CLI：全部源失败 → 非零退出，仍写失败记录 =====================
  {
    serverState.mode = 'fail-all';
    const failOut = path.join(tempRoot, 'cli-all-fail-out');
    const r = await spawnCli(['--out', failOut, '--timeout', '3000'], { preload: true, env: { MODEL_EVIDENCE_TEST_MAP: MAP_FILE, MODEL_EVIDENCE_TEST_LOG: cliLogFile } });
    serverState.mode = 'default';
    cliOutputs.push(r.stdout, r.stderr);
    ok('CLI 全部失败：非零退出（1）', r.code === 1, `code=${r.code}\n${r.stdout.slice(0, 300)}`);
    ok('CLI 全部失败：stdout 仍给出摘要与 index 路径；meta 记录 failed', r.stdout.includes(path.join(failOut, 'index.md')) && r.stdout.includes('无可用源') && existsSync(path.join(failOut, 'meta.json')) && readJson(path.join(failOut, 'meta.json')).overallStatus === 'failed', r.stdout.slice(0, 500));
    ok('CLI 全部失败：不泄露假凭据', !Object.values(FAKE_SECRETS).some((s) => r.stdout.includes(s) || r.stderr.includes(s)));
  }

  // ===================== 15. 安全：固定 allowlist、只有公开 GET、无凭据请求头、输出无凭据、仓库无产物 =====================
  {
    ok('allowlist：CLI 日志存在', existsSync(cliLogFile));
    const logLines = existsSync(cliLogFile) ? readFileSync(cliLogFile, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
    const allowedExact = new Set([OPENROUTER_URL, ...PAGE_SOURCES.map((p) => p.url)]);
    ok('allowlist：所有原始请求 URL 都来自固定允许列表或 HN 固定搜索端点',
      logLines.length > 0 && logLines.every((l) => allowedExact.has(l.url) || l.url.startsWith(`${HN_BASE_URL}/api/v1/search_by_date?`)), JSON.stringify(logLines.filter((l) => !(allowedExact.has(l.url) || l.url.startsWith(`${HN_BASE_URL}/api/v1/search_by_date?`))).slice(0, 3)));
    ok('allowlist：每次运行都请求了 OpenRouter、5 个页面与 HN 固定端点', allowedExact.size === 6 && [...allowedExact].every((u) => logLines.some((l) => l.url === u)) && logLines.some((l) => l.url.startsWith(`${HN_BASE_URL}/api/v1/search_by_date?`)));
    ok('allowlist：原始请求全部是 https 公开 GET', logLines.every((l) => l.method === 'GET' && l.url.startsWith('https://')));
    const badHeaderRequests = serverState.requests.filter((req) => {
      const keys = Object.keys(req.headers || {}).map((k) => k.toLowerCase());
      return keys.includes('authorization') || keys.includes('cookie') || keys.includes('x-api-key') || keys.includes('proxy-authorization');
    });
    ok('请求安全：发往本机 server 的所有请求均为 GET，无 Authorization/Cookie/x-api-key 头', serverState.requests.length > 0 && serverState.requests.every((req) => req.method === 'GET') && badHeaderRequests.length === 0, JSON.stringify(badHeaderRequests.slice(0, 2)));
    ok('请求安全：请求头中不含任何假凭据', !serverState.requests.some((req) => Object.values(FAKE_SECRETS).some((s) => JSON.stringify(req.headers).includes(s))));

    const cliOutDirs = [path.join(tempRoot, 'cli-abs-out'), path.join(tempRoot, 'cli-all-fail-out')];
    const allCliFiles = cliOutDirs.flatMap(listFiles);
    const leaked = [];
    for (const f of allCliFiles) {
      const content = readFileSync(f, 'utf8');
      for (const [name, secret] of Object.entries(FAKE_SECRETS)) if (content.includes(secret)) leaked.push(`${path.basename(f)}:${name}`);
    }
    ok('输出安全：CLI 产物（含 index/meta/JSON/md）不含任何假凭据值', cliOutputs.length > 0 && allCliFiles.length > 0 && leaked.length === 0, JSON.stringify(leaked));
    ok('输出安全：CLI stdout/stderr 不含任何假凭据值', !cliOutputs.some((s) => Object.values(FAKE_SECRETS).some((v) => s.includes(v))));

    const repoRootNamesAfter = readdirSync(ROOT).sort();
    const repoToolsNamesAfter = readdirSync(path.join(ROOT, 'tools')).sort();
    ok('仓库无产物：测试前后仓库根目录与 tools/ 条目名不变', JSON.stringify(repoRootNamesAfter) === JSON.stringify(REPO_NAMES_BEFORE.root) && JSON.stringify(repoToolsNamesAfter) === JSON.stringify(REPO_NAMES_BEFORE.tools));
    ok('仓库无产物：仓库内没有生成 index.md/meta.json/openrouter-prices.json/community-hn.json/pages 目录',
      !existsSync(path.join(ROOT, 'index.md')) && !existsSync(path.join(ROOT, 'meta.json')) && !existsSync(path.join(ROOT, 'openrouter-prices.json')) && !existsSync(path.join(ROOT, 'community-hn.json')) && !existsSync(path.join(ROOT, 'pages')) &&
      !existsSync(path.join(ROOT, 'tools', 'index.md')) && !existsSync(path.join(ROOT, 'tools', 'meta.json')) && !existsSync(path.join(ROOT, 'tools', 'pages')));
    ok('测试产物：全部临时产物位于系统 temp 的测试专用目录下', allCliFiles.length > 0 && allCliFiles.every((f) => f.startsWith(tempRoot + path.sep)));
  }
} catch (error) {
  fail += 1;
  console.error(`FAIL 测试执行异常：${error && error.stack ? error.stack : error}`);
} finally {
  try {
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  } catch { /* 忽略关闭异常 */ }
  rmSync(tempRoot, { recursive: true, force: true });
  if (existsSync(tempRoot)) {
    fail += 1;
    console.error(`FAIL 测试临时目录未能清理：${tempRoot}`);
  }
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
