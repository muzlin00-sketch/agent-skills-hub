import assert from 'node:assert/strict'

import { DuckDuckGoSearchProvider, parseBing, parseDuckDuckGoLite } from './lib/index.js'

const results = []
function check(label, fn) {
  try {
    fn()
    results.push(`  ok   ${label}`)
  } catch (error) {
    results.push(`  FAIL ${label}: ${error.message}`)
    process.exitCode = 1
  }
}

// ---- 解析层：DDG 正常页 ----
const ddgHtml = `
<table>
  <tr><td><a rel="nofollow" class="result-link" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fa&amp;rut=1">Example A</a></td></tr>
  <tr><td class='result-snippet'>Snippet A</td></tr>
</table>`

check('DDG 解析出标题/链接/摘要', () => {
  const r = parseDuckDuckGoLite(ddgHtml)
  assert.equal(r.length, 1)
  assert.equal(r[0].url, 'https://example.com/a')
  assert.equal(r[0].title, 'Example A')
  assert.equal(r[0].snippet, 'Snippet A')
})

check('DDG 挑战页解析为空（这正是要回落的情形）', () => {
  assert.deepEqual(parseDuckDuckGoLite('<html><title>DuckDuckGo</title><body>anomaly</body></html>'), [])
})

// ---- 解析层：Bing 结果链接必须还原成真实地址 ----
const bingHtml = `
<ol id="b_results">
  <li class="b_algo"><h2><a target="_blank" href="https://www.bing.com/ck/a?!&amp;&amp;p=xx&amp;u=a1aHR0cHM6Ly9naXRodWIuY29tL2RlZXBzZWVrLWFpL2RlZXBzZWVrLWhhcm5lc3M&amp;ntb=1">GitHub - deepseek-ai/deepseek-harness</a></h2>
    <p class="b_lineclamp2">Everything is a plugin.</p></li>
  <li class="b_algo"><h2><a href="https://example.org/x">Plain</a></h2><p>Second</p></li>
</ol>`

check('Bing 解码 u=a1 base64 回真实地址', () => {
  const r = parseBing(bingHtml)
  assert.equal(r.length, 2)
  assert.equal(r[0].url, 'https://github.com/deepseek-ai/deepseek-harness')
  assert.equal(r[0].snippet, 'Everything is a plugin.')
  assert.equal(r[1].url, 'https://example.org/x')
})

check('Bing 不解码成 &amp; 残留的跳转链接', () => {
  for (const item of parseBing(bingHtml)) {
    assert.ok(!item.url.includes('bing.com/ck'), `跳转链接未被还原: ${item.url}`)
    assert.ok(!item.url.includes('&amp;'), `HTML 实体未解码: ${item.url}`)
  }
})

// ---- 行为层：任一源返回 202 挑战页/空结果时，必须回落而不是静默返回空数组 ----
function stubFetch(routes) {
  return async (url) => {
    for (const [needle, payload] of Object.entries(routes)) {
      if (String(url).includes(needle)) {
        if (payload instanceof Error) throw payload
        return { ok: true, status: 200, text: async () => payload }
      }
    }
    throw new Error(`unexpected url: ${url}`)
  }
}

const originalFetch = globalThis.fetch

async function run() {
  // DDG 挑战页（零结果）→ 必须落到 Bing 并拿到结果
  globalThis.fetch = stubFetch({
    'lite.duckduckgo.com': '<html><title>DuckDuckGo</title><body>anomaly</body></html>',
    'bing.com': bingHtml
  })
  const provider = new DuckDuckGoSearchProvider({ timeoutMs: 2000 })
  try {
    const out = await provider.search({ query: 'deepseek' })
    results.push(`  ok   DDG 空结果时回落到 Bing（${out.sources.length} 条）`)
    if (out.sources.length !== 2) throw new Error('回落结果条数不对')
  } catch (error) {
    results.push(`  FAIL DDG 空结果时应回落 Bing: ${error.message}`)
    process.exitCode = 1
  }

  // 两个源都失败 → 必须抛错，不能静默返回空数组
  globalThis.fetch = stubFetch({
    'lite.duckduckgo.com': '<html><body>anomaly</body></html>',
    'bing.com': '<html><body>no results</body></html>'
  })
  try {
    const out = await provider.search({ query: 'deepseek' })
    results.push(`  FAIL 两源皆空时应抛错，实际静默返回 ${out.sources.length} 条`)
    process.exitCode = 1
  } catch (error) {
    results.push(`  ok   两源皆空时抛错（${error.code}）`)
  }

  globalThis.fetch = originalFetch
  console.log(results.join('\n'))
  console.log(process.exitCode ? 'dsh-web-search-duckduckgo: FAILED' : `dsh-web-search-duckduckgo: ALL ${results.length} ASSERTIONS PASSED`)
}

await run()
