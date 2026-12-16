export const PROVIDER_ID = 'duckduckgo'

const DEFAULT_ENDPOINT = 'https://lite.duckduckgo.com/lite/'
const DEFAULT_TIMEOUT_MS = 15000
const USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36'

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

export class DuckDuckGoSearchProvider {
  constructor(options = {}) {
    this.id = PROVIDER_ID
    this.endpoint = options.endpoint || DEFAULT_ENDPOINT
    this.timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : DEFAULT_TIMEOUT_MS
  }

  available() {
    return true
  }

  async search(request, signal) {
    const query = String((request && request.query) || '').trim()
    if (!query) throw makeWebError('DuckDuckGo search requires a non-empty query')

    const timer = new AbortController()
    const timeout = setTimeout(() => timer.abort(new Error('timeout')), this.timeoutMs)
    const onAbort = () => timer.abort(signal && signal.reason)
    if (signal) {
      if (signal.aborted) timer.abort(signal.reason)
      else signal.addEventListener('abort', onAbort, { once: true })
    }

    try {
      const response = await fetch(`${this.endpoint}?q=${encodeURIComponent(query)}`, {
        headers: { 'User-Agent': USER_AGENT, 'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8' },
        signal: timer.signal
      })
      if (!response.ok) {
        const hint = response.status === 429 ? '（被限流，稍后重试或改用更少的查询次数）' : ''
        throw makeWebError(`DuckDuckGo Lite 返回 HTTP ${response.status}${hint}`)
      }
      const html = await response.text()
      return { sources: parseDuckDuckGoLite(html), truncated: false }
    } catch (error) {
      if (signal && signal.aborted) {
        throw makeWebError('DuckDuckGo search aborted', 'WEB_ABORTED', error)
      }
      if (error && error.name === 'WebError') throw error
      throw makeWebError(
        `DuckDuckGo search failed: ${String(error && error.message ? error.message : error)}`,
        'WEB_PROVIDER_ERROR',
        error
      )
    } finally {
      clearTimeout(timeout)
      if (signal) signal.removeEventListener('abort', onAbort)
    }
  }
}

export function apply(ctx, config = {}) {
  ctx.web.registerSearchProvider(new DuckDuckGoSearchProvider(config))
}

export const name = 'web-search-duckduckgo'
export const inject = ['web']
