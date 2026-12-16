#!/usr/bin/env node
/** Anonymous low-frequency fallback search; prefer session-native tools when available.
 * Node 18+. External content is untrusted. No client/provider configuration mutations.
 */
'use strict'

const DDG_LITE = 'https://lite.duckduckgo.com/lite/'
const GITHUB_API = 'https://api.github.com/search/'
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36'

function parseArgs(argv) {
  const out = { query: '', n: 8, json: false, github: null, timeout: 20000, help: false }
  const rest = []
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--n') out.n = Number(argv[++i])
    else if (a === '--timeout') out.timeout = Number(argv[++i])
    else if (a === '--help' || a === '-h') out.help = true
    else if (a.startsWith('--') && !['--json','--github'].includes(a)) throw new Error(`未知参数：${a}`)
    else if (a === '--json') out.json = true
    else if (a === '--github') out.github = String(argv[++i] || 'repos')
    else rest.push(a)
  }
  if (!Number.isInteger(out.n) || out.n < 1 || out.n > 20) throw new Error('--n 应为 1–20');
  if (!Number.isFinite(out.timeout) || out.timeout < 1 || out.timeout > 60000) throw new Error('--timeout 应为 1–60000 毫秒');
  out.query = rest.join(' ').trim()
  return out
}

/** GitHub 的搜索类型 → API 路径与结果整形（注册表驱动：加一类只加一行） */
const GITHUB_KINDS = {
  repos: {
    path: 'repositories',
    shape: (it) => ({ title: it.full_name, url: it.html_url, snippet: `${it.stargazers_count}★ ${it.language || ''} — ${it.description || ''}` })
  },
  issues: {
    path: 'issues',
    shape: (it) => ({ title: `#${it.number} ${it.title}`, url: it.html_url, snippet: `${it.state} · ${(it.repository_url || '').split('/').slice(-2).join('/')} — ${String(it.body || '').replace(/\s+/g, ' ').slice(0, 160)}` })
  },
  users: {
    path: 'users',
    shape: (it) => ({ title: it.login, url: it.html_url, snippet: `${it.type} — ${it.public_repos ?? ''} repos` })
  }
}

async function searchGitHub(kind, query, n, timeout) {
  const spec = GITHUB_KINDS[kind]
  if (!spec) throw new Error(`未知的 GitHub 搜索类型：${kind}（可选：${Object.keys(GITHUB_KINDS).join(' / ')}）`)
  const url = `${GITHUB_API}${spec.path}?q=${encodeURIComponent(query)}&per_page=${Math.min(n, 20)}`
  const res = await fetch(url, { signal: AbortSignal.timeout(timeout), headers: { Accept: 'application/vnd.github+json', 'User-Agent': UA } })
  if (!res.ok) {
    // 代码搜索匿名必然 401：说清楚怎么解，而不是抛一句 http 状态码
    throw new Error(`GitHub API ${res.status}（仓库/issue/用户搜索匿名可用；代码搜索需要 token：装 gh 后 gh auth login，或带 Authorization 头）`)
  }
  const data = await res.json()
  return { status: data.total_count ? 'ok' : 'no-results', total: data.total_count, items: (data.items || []).slice(0, n).map(spec.shape) }
}

/** DDG Lite 的 HTML 是极简表格：result-link 给标题+跳转、result-snippet 给摘要 */
function parseDdgLite(html, n) {
  const items = []
  // 注意：DDG Lite 的锚点是**先 href 后 class**（`<a rel href=... class='result-link'>`），
  // 所以不能写成"class 在前"的单一正则 —— 那样一条都匹配不到（实测踩过）。
  const anchorRe = /<a\s[^>]*result-link[^>]*>([\s\S]*?)<\/a>/gi
  const snippetRe = /class=['"]result-snippet['"][^>]*>([\s\S]*?)<\/td>/gi
  const links = [...html.matchAll(anchorRe)].map((m) => {
    const tag = m[0].slice(0, m[0].indexOf('>') + 1)
    const href = /href=['"]([^'"]+)['"]/.exec(tag)
    return { href: href ? href[1] : '', title: clean(m[1]) }
  })
  const snippets = [...html.matchAll(snippetRe)].map((m) => clean(m[1]))
  links.slice(0, n).forEach((m, i) => {
    items.push({ title: m.title, url: realUrl(clean(m.href)), snippet: snippets[i] || '' })
  })
  return items
}

/** DDG 的链接是 //duckduckgo.com/l/?uddg=<encoded> 跳转，取出真实地址 */
function realUrl(href) {
  const m = /[?&]uddg=([^&]+)/.exec(href)
  if (m) {
    try { return decodeURIComponent(m[1]) } catch { /* 解不开就退回原链接 */ }
  }
  return href.startsWith('//') ? `https:${href}` : href
}

function clean(text) {
  return String(text)
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#x27;|&#39;/g, "'").replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

async function searchDdg(query, n, timeout) {
  const res = await fetch(`${DDG_LITE}?q=${encodeURIComponent(query)}`, {
    signal: AbortSignal.timeout(timeout), headers: { 'User-Agent': UA, 'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8' }
  })
  if (!res.ok) throw new Error(`DuckDuckGo Lite ${res.status}（429 说明被限流了，隔一会儿再试）`)
  const html = await res.text()
  const items = parseDdgLite(html, n);
  const challenge = /anomaly\.js|captcha|challenge-form|bots use DuckDuckGo/i.test(html);
  const empty = /no results found|no more results|没有找到/i.test(html);
  return { status: items.length ? 'ok' : challenge ? 'challenge' : empty ? 'no-results' : 'unrecognized-page', total: null, items }
}

function print(result, query, meta) {
  if (!result.items.length) {
    console.log(`没有解析到结果（${meta}, ${result.status}）：${query}`)
    console.log('如果页面结构变了或被限流，改用兜底：现有浏览器工具打开 https://lite.duckduckgo.com/lite/?q=... 再取 DOM（见 SKILL.md）')
    return
  }
  console.log(`【${meta}】${query}${result.total != null ? `（命中 ${result.total}）` : ''}`)
  result.items.forEach((it, i) => {
    console.log(`\n${i + 1}. ${it.title}`)
    console.log(`   ${it.url}`)
    if (it.snippet) console.log(`   ${it.snippet.slice(0, 200)}`)
  })
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help || !args.query) {
    console.log('用法：node search.mjs "查询词" [--n 8] [--json]')
    console.log('      node search.mjs --github repos|issues|users "查询词"')
    console.log('      --n 1..20 --timeout <milliseconds; default 20000> --json --help');
    process.exit(args.help ? 0 : 2)
  }
  const result = args.github
    ? await searchGitHub(args.github, args.query, args.n, args.timeout)
    : await searchDdg(args.query, args.n, args.timeout)
  if (['challenge','unrecognized-page'].includes(result.status)) process.exitCode = 1;
  if (args.json) {
    console.log(JSON.stringify({ query: args.query, engine: args.github ? `github:${args.github}` : 'ddg-lite', ...result }, null, 2))
    return
  }
  print(result, args.query, args.github ? `GitHub ${args.github}` : 'DDG Lite')
}

export { parseArgs, parseDdgLite, realUrl, searchDdg, searchGitHub };
import {pathToFileURL} from 'node:url';
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().catch((err) => { console.error(`检索失败：${err.message}`); process.exit(1) })
