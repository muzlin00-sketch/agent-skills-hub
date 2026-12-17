export const PROVIDER_ID = 'duckduckgo'

const DEFAULT_ENDPOINT = 'https://lite.duckduckgo.com/lite/'
const DEFAULT_BING_ENDPOINT = 'https://www.bing.com/search'
const DEFAULT_TIMEOUT_MS = 15000
const USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36'

/**
 * DuckDuckGo 的 Lite 端点会按 IP 风险返回 202 反爬挑战页（正文是通用首页，零条结果）。
 * 202 属于 2xx，只看 response.ok 会把挑战页误判为成功搜索并静默返回空数组，
 * 因此每次搜索都必须校验结果条数，为空即视为该源不可用并回落到下一源。
 */
const DDG_CHALLENGE_HINT = '（DuckDuckGo 返回反爬挑战页，已自动回落到备用搜索源）'

class FallbackWebError extends Error {
  constructor(message, code, options) {
    super(message, options)
    this.name = 'WebError'
    this.code = code
  }
}

let WebErrorClass = FallbackWebError
import('@deepseek-ai/dsh-web')
  .then((mod) => {
    if (mod && typeof mod.WebError === 'function') WebErrorClass = mod.WebError
  })
  .catch(() => {})

function makeWebError(message, code = 'WEB_PROVIDER_ERROR', cause) {
  return new WebErrorClass(message, code, cause === undefined ? undefined : { cause })
}

function cleanText(input) {
  return String(input == null ? '' : input)
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function realUrl(href) {
  const raw = String(href || '')
  const matched = /[?&]uddg=([^&]+)/.exec(raw)
  if (matched) {
    try {
      return decodeURIComponent(matched[1])
    } catch {
      /* fallback to raw link */
    }
  }
  return raw.startsWith('//') ? `https:${raw}` : raw
}

export function parseDuckDuckGoLite(html) {
  const source = String(html || '')
  const anchors = [...source.matchAll(/<a\s[^>]*result-link[^>]*>([\s\S]*?)<\/a>/gi)]
  const snippets = [...source.matchAll(/class=['"]result-snippet['"][^>]*>([\s\S]*?)<\/td>/gi)].map((matched) =>
    cleanText(matched[1])
  )
  return anchors
    .map((matched, index) => {
      const openTag = matched[0].slice(0, matched[0].indexOf('>') + 1)
      const href = /href=['"]([^'"]+)['"]/.exec(openTag)
      return {
        url: realUrl(href ? href[1] : ''),
        title: cleanText(matched[1]),
        snippet: snippets[index] || ''
      }
    })
    .filter((item) => item.url)
}

/** Bing 结果链接是 bing.com/ck/a 跳转，真实地址 base64 编码在 u= 参数的 a1 前缀之后。 */
function bingRealUrl(href) {
  // 属性里的查询分隔符是 HTML 实体 &amp;，不解码就拿不到完整的 u= 参数。
  const raw = String(href || '').replace(/&amp;/gi, '&')
  const matched = /[?&]u=a1([^&]+)/.exec(raw)
  if (matched) {
    try {
      const decoded = Buffer.from(matched[1], 'base64').toString('utf8')
      if (/^https?:\/\//i.test(decoded)) return decoded
    } catch {
      /* fall through to raw link */
    }
  }
  return realUrl(raw)
}

export function parseBing(html) {
  const source = String(html || '')
  const blocks = [...source.matchAll(/<li class="b_algo"[\s\S]*?(?=<li class="b_algo"|<\/ol>|$)/gi)].map((m) => m[0])
  return blocks
    .map((block) => {
      const anchor = /<h2[^>]*>\s*<a\s[^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/i.exec(block)
      if (!anchor) return undefined
      const snippet =
        /<p[^>]*class="[^"]*b_lineclamp[^"]*"[^>]*>([\s\S]*?)<\/p>/i.exec(block) ||
        /<p[^>]*>([\s\S]*?)<\/p>/i.exec(block)
      return {
        url: bingRealUrl(anchor[1]),
        title: cleanText(anchor[2]),
        snippet: snippet ? cleanText(snippet[1]) : ''
      }
    })
    .filter((item) => item && item.url && item.title)
}

async function fetchWithTimeout(url, timeoutMs, signal) {
  const timer = new AbortController()
  const timeout = setTimeout(() => timer.abort(new Error('timeout')), timeoutMs)
  const onAbort = () => timer.abort(signal && signal.reason)
  if (signal) {
    if (signal.aborted) timer.abort(signal.reason)
    else signal.addEventListener('abort', onAbort, { once: true })
  }
  try {
    return await fetch(url, {
      headers: { 'User-Agent': USER_AGENT, 'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8' },
      signal: timer.signal
    })
  } finally {
    clearTimeout(timeout)
    if (signal) signal.removeEventListener('abort', onAbort)
  }
}

export class DuckDuckGoSearchProvider {
  constructor(options = {}) {
    this.id = PROVIDER_ID
    this.title = 'DuckDuckGo 免费联网搜索'
    this.endpoint = options.endpoint || DEFAULT_ENDPOINT
    this.bingEndpoint = options.bingEndpoint || DEFAULT_BING_ENDPOINT
    this.timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : DEFAULT_TIMEOUT_MS
  }

  available() {
    return true
  }

  /** 单个搜索源：返回非空结果才算成功，空结果一律由调用方回落到下一源。 */
  async searchDuckDuckGo(query, signal) {
    const response = await fetchWithTimeout(`${this.endpoint}?q=${encodeURIComponent(query)}`, this.timeoutMs, signal)
    const html = await response.text()
    if (!response.ok) {
      const hint = response.status === 429 ? '（被限流，稍后重试或改用更少的查询次数）' : ''
      throw makeWebError(`DuckDuckGo Lite 返回 HTTP ${response.status}${hint}`)
    }
    const sources = parseDuckDuckGoLite(html)
    if (sources.length === 0) throw makeWebError(`DuckDuckGo Lite${DDG_CHALLENGE_HINT}`)
    return sources
  }

  async searchBing(query, signal) {
    const url = `${this.bingEndpoint}?q=${encodeURIComponent(query)}&setlang=zh-CN&count=20`
    const response = await fetchWithTimeout(url, this.timeoutMs, signal)
    if (!response.ok) throw makeWebError(`Bing 返回 HTTP ${response.status}`)
    const sources = parseBing(await response.text())
    if (sources.length === 0) throw makeWebError('Bing 返回的页面中没有可解析的搜索结果')
    return sources
  }

  async search(request, signal) {
    const query = String((request && request.query) || '').trim()
    if (!query) throw makeWebError('DuckDuckGo search requires a non-empty query')

    const attempts = [this.searchDuckDuckGo, this.searchBing]
    const failures = []
    for (const attempt of attempts) {
      try {
        return { sources: await attempt.call(this, query, signal), truncated: false }
      } catch (error) {
        if (signal && signal.aborted) {
          throw makeWebError('DuckDuckGo search aborted', 'WEB_ABORTED', error)
        }
        failures.push(String(error && error.message ? error.message : error))
      }
    }
    throw makeWebError(`所有搜索源均失败: ${failures.join('; ')}`, 'WEB_PROVIDER_ERROR')
  }
}

export function apply(ctx, config = {}) {
  ctx.web.registerSearchProvider(new DuckDuckGoSearchProvider(config))
}

export const name = 'web-search-duckduckgo'
export const inject = ['web']
