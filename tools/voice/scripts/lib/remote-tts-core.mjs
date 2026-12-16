// Native Gradio transport only. Never starts/stops services, changes models, or retries inference.
// 环境依赖：可选远程推理节点（换环境即失效；本机不依赖此项也可运行）
// 已配置的远程推理节点：默认优先使用本文件直连该节点；
// 探活失败且允许回退时走本机（--backend local 强制本机）。地址可用 --server-url / TTS_SERVER_URL / INDEXTTS2_SERVER_URL 覆盖。
import { readFile, mkdir, open, rename, unlink } from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'

// 远端语音服务地址来自本机配置，不写死成具体 IP。
// 这是「哪台机器、哪个端口」的本机事实，由 config/registry.json 的 endpoints.compute.url
// 承载（env TTS_SERVER_URL，默认 null）。以前这里写死内网地址，导致：本机配置填了也读不到、
// 没配的机器会朝一个不存在的地址发请求。未配置时由调用方决定回退或报错。
export const DEFAULT_REMOTE_SERVER = ''
export const REMOTE_PARAMETER_NAMES = Object.freeze([
  'prompt_audio', 'text', 'emo_control', 'emo_audio', 'emo_text', 'emo_random',
  ...Array.from({ length: 8 }, (_, i) => `emo_vec_${i + 1}`),
  'top_k', 'top_p', 'temperature', 'max_text_tokens_per_segment',
])
const DIMENSIONS = ['happy', 'angry', 'sad', 'fear', 'disgust', 'depressed', 'surprise', 'calm']
const MODES = ['与音色参考音频相同', '使用情感参考音频', '使用情感向量控制', '使用情感描述文本控制']
const OPTIONS = new Set(['ref', 'text', 'out', 'vec', 'emo_ref', 'emo_alpha', 'emo_text', 'emo_random',
  'mode', 'top_k', 'top_p', 'temperature', 'max_text_tokens_per_segment',
  'timeoutMs', 'serverUrl', 'vectorTextInjection'])

function failure(message, { remoteSubmitted = false, safeToFallback = false, eventId, cause } = {}) {
  const error = new Error(message, cause ? { cause } : undefined)
  Object.assign(error, { remoteSubmitted, safeToFallback })
  if (eventId) error.eventId = eventId
  return error
}
function number(value, fallback, min, max, name, integer = false) {
  const n = value === undefined ? fallback : value
  if (typeof n !== 'number' || !Number.isFinite(n) || n < min || n > max || (integer && !Number.isInteger(n))) {
    throw failure(`${name} must be ${integer ? 'an integer' : 'a number'} in ${min}..${max}`)
  }
  return n
}
export function getRemoteConfig(options = {}) {
  if (typeof options === 'string') options = { serverUrl: options }
  let url
  try {
    const configured = options.serverUrl ?? process.env.TTS_SERVER_URL ?? process.env.INDEXTTS2_SERVER_URL ?? DEFAULT_REMOTE_SERVER
    // 拿不到地址时明确报错，不猜一个 IP 去连——连错地址的表现是超时或静默卡住，很难查。
    if (!configured) {
      throw new Error(
        '未配置远端语音服务地址：请在本机 ~/.agents/config/local.json 写 ' +
        'endpoints.compute.url，或设 TTS_SERVER_URL 环境变量；也可显式传 --server-url。'
      )
    }
    url = new URL(configured)
  } catch (cause) { throw failure('Invalid remote TTS server URL', { cause }) }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw failure('Remote TTS URL must use HTTP(S), without credentials, query or fragment')
  }
  url.pathname = `${url.pathname.replace(/\/+$/, '')}/`
  return { serverUrl: url.href, origin: url.origin,
    // Node timers overflow above signed 32-bit milliseconds; this is a runtime bound, not a service limit.
    timeoutMs: number(options.timeoutMs, 300_000, 1, 2_147_483_647, 'timeoutMs', true) }
}

// Pure positional builder: uploaded FileData objects are supplied by the caller.
export function buildRemoteParameters(job, files = {}) {
  if (!job || typeof job !== 'object' || Array.isArray(job)) throw failure('TTS options must be an object')
  for (const key of Object.keys(job)) if (!OPTIONS.has(key)) throw failure(`Unsupported remote TTS option: ${key}`)
  if (typeof job.text !== 'string' || !job.text.trim()) throw failure('text must be nonempty')
  if (job.emo_alpha !== undefined && job.emo_alpha !== 0.65) {
    throw failure('This 18-parameter remote API does not represent emo_alpha; only the compatibility default 0.65 is accepted')
  }
  if (job.emo_text !== undefined && typeof job.emo_text !== 'string') throw failure('emo_text must be a string')
  if (job.emo_random !== undefined && typeof job.emo_random !== 'boolean') throw failure('emo_random must be boolean')
  if (job.vectorTextInjection !== undefined && typeof job.vectorTextInjection !== 'boolean') throw failure('vectorTextInjection must be boolean')
  const hasVec = job.vec !== undefined && job.vec !== null
  if (hasVec && (typeof job.vec !== 'object' || Array.isArray(job.vec))) throw failure('vec must be a dimension object')
  for (const key of Object.keys(job.vec || {})) if (!DIMENSIONS.includes(key)) throw failure(`Unknown vec dimension: ${key}`)
  const vectors = DIMENSIONS.map(key => number(job.vec?.[key], 0, 0, 1.4, `vec.${key}`))
  if (vectors.reduce((a, b) => a + b, 0) > 1.5 + 1e-9) throw failure('vec sum must be <= 1.5')
  const controls = [hasVec, Boolean(job.emo_ref), Boolean(job.emo_text)].filter(Boolean).length
  if (controls > 1) throw failure('vec, emo_ref and emo_text are mutually exclusive')
  const inferredMode = hasVec ? MODES[2] : job.emo_ref ? MODES[1] : job.emo_text ? MODES[3] : MODES[0]
  const mode = job.mode ?? inferredMode
  if (!MODES.includes(mode) || mode !== inferredMode) throw failure('mode conflicts with the supplied emotion control')
  if (job.emo_random && mode === MODES[0]) throw failure('emo_random requires an emotion control mode')
  const text = hasVec && job.vectorTextInjection !== false ? `[VEC:${vectors.join(',')}] ${job.text}` : job.text
  return [files.ref ?? null, text, mode, files.emoRef ?? null, job.emo_text ?? '', job.emo_random ?? false,
    ...vectors, number(job.top_k, 30, 0, 100, 'top_k', true), number(job.top_p, 0.8, 0, 1, 'top_p'),
    number(job.temperature, 0.8, 0.1, 2, 'temperature'),
    number(job.max_text_tokens_per_segment, 120, 20, 600, 'max_text_tokens_per_segment', true)]
}

async function request(url, init, signal) {
  const response = await fetch(url, { ...init, signal, redirect: 'error' })
  if (!response.ok) {
    await response.body?.cancel()
    throw new Error(`Remote TTS HTTP ${response.status} at ${new URL(url).pathname}`)
  }
  return response
}
function apiRoot(config, data) {
  if (typeof data.api_prefix !== 'string' || !/^\/(?:[a-zA-Z0-9_-]+\/?)*$/.test(data.api_prefix)) {
    throw failure('Remote config has an invalid api_prefix')
  }
  return new URL(`${data.api_prefix.replace(/\/$/, '')}/`, config.origin).href
}
async function health(config, signal) {
  let data
  try { data = await (await request(new URL('config', config.serverUrl), {}, signal)).json() }
  catch (cause) {
    const networkCodes = ['ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND', 'EAI_AGAIN', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET']
    const safeToFallback = ['AbortError', 'TimeoutError'].includes(cause.name) || networkCodes.includes(cause.cause?.code)
    throw failure(`Remote TTS health/config unavailable: ${cause.message}`, { safeToFallback, cause })
  }
  return { apiBase: apiRoot(config, data), version: data.version }
}
export async function remoteStatus(options = {}) {
  let config
  try {
    config = getRemoteConfig(options)
    const result = await health(config, AbortSignal.timeout(Math.min(config.timeoutMs, 5000)))
    return { ok: true, ready: true, ...config, apiPrefix: new URL(result.apiBase).pathname.replace(/\/$/, ''), version: result.version }
  } catch (error) { return { ok: false, ready: false, ...(config || {}), error: error.message,
    remoteSubmitted: false, safeToFallback: error.safeToFallback === true } }
}
async function assertContract(apiBase, signal) {
  const info = await (await request(new URL('info', apiBase), {}, signal)).json()
  const names = info.named_endpoints?.['/tts']?.parameters?.map(p => p.parameter_name)
  if (!names || names.length !== REMOTE_PARAMETER_NAMES.length || names.some((n, i) => n !== REMOTE_PARAMETER_NAMES[i])) {
    throw failure('Remote /tts parameter schema differs from the supported 18-position contract')
  }
}
async function upload(localPath, apiBase, signal) {
  const bytes = await readFile(localPath)
  if (!bytes.length) throw failure(`Reference audio is empty: ${localPath}`)
  const form = new FormData()
  form.append('files', new Blob([bytes], { type: 'application/octet-stream' }), path.basename(localPath))
  const result = await (await request(new URL('upload', apiBase), { method: 'POST', body: form }, signal)).json()
  if (!Array.isArray(result) || typeof result[0] !== 'string' || !result[0]) throw failure('Upload returned no server file path')
  return { path: result[0], orig_name: path.basename(localPath), size: bytes.length,
    is_stream: false, meta: { _type: 'gradio.FileData' } }
}

async function waitComplete(url, signal) {
  const response = await request(url, { headers: { Accept: 'text/event-stream' } }, signal)
  if (!response.body) throw new Error('Remote TTS SSE response has no body')
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let pending = '', event = '', data = []
  function line(value) {
    if (value === '') {
      const type = event, payload = data.join('\n')
      event = ''; data = []
      if (type === 'error') throw new Error(`Remote TTS SSE error: ${payload}`)
      if (type === 'complete') {
        try { return { complete: true, value: JSON.parse(payload) } }
        catch (cause) { throw new Error('Invalid complete SSE payload', { cause }) }
      }
    } else if (value.startsWith('event:')) event = value.slice(6).trim()
    else if (value.startsWith('data:')) data.push(value.slice(5).replace(/^ /, ''))
    return null
  }
  try {
    while (true) {
      const { value, done } = await reader.read()
      pending += done ? decoder.decode() : decoder.decode(value, { stream: true })
      let match
      while ((match = /\r\n|\n|\r(?!$)/.exec(pending))) {
        const result = line(pending.slice(0, match.index))
        pending = pending.slice(match.index + match[0].length)
        if (result) return result.value
      }
      if (done) {
        if (pending.endsWith('\r')) pending = pending.slice(0, -1)
        if (pending) line(pending)
        const result = line('')
        if (result) return result.value
        throw new Error('Remote TTS SSE ended without complete')
      }
    }
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock() }
}
function outputUrl(result, apiBase, origin) {
  let file = Array.isArray(result) ? result[0] : result
  if (file?.value) file = file.value
  let raw = typeof file === 'string' ? file : file?.url
  if (!raw && typeof file?.path === 'string') raw = `file=${encodeURIComponent(file.path)}`
  // A path-only string is a Gradio server path, not an arbitrary relative URL.
  if (typeof file === 'string' && !/^https?:\/\//i.test(file) && !file.startsWith('/gradio_api/')) raw = `file=${encodeURIComponent(file)}`
  if (typeof raw !== 'string' || !raw) throw new Error('Remote TTS complete returned no audio file')
  const url = new URL(raw, apiBase)
  if (!['http:', 'https:'].includes(url.protocol) || url.origin !== origin || url.username || url.password) {
    throw new Error('Remote TTS download URL must have the configured HTTP(S) origin')
  }
  return url
}
function validateWav(buffer) {
  if (buffer.length < 44 || buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 12) !== 'WAVE' ||
      buffer.readUInt32LE(4) + 8 !== buffer.length) throw new Error('Downloaded audio is not a complete RIFF/WAVE file')
  let fmt = false, audio = false, offset = 12
  while (offset + 8 <= buffer.length) {
    const tag = buffer.toString('ascii', offset, offset + 4), size = buffer.readUInt32LE(offset + 4)
    if (offset + 8 + size > buffer.length) throw new Error('Downloaded WAV chunk is truncated')
    if (tag === 'fmt ' && size >= 16) fmt = true
    if (tag === 'data' && size > 0) audio = true
    offset += 8 + size + (size % 2)
  }
  if (!fmt || !audio) throw new Error('Downloaded WAV lacks format or audio samples')
}
async function saveAudio(url, outPath, signal) {
  const response = await request(url, {}, signal)
  const bytes = Buffer.from(await response.arrayBuffer())
  const declared = response.headers.get('content-length')
  if (declared !== null && Number(declared) !== bytes.length) throw new Error('Downloaded WAV size mismatch')
  validateWav(bytes)
  await mkdir(path.dirname(outPath), { recursive: true })
  const temp = path.join(path.dirname(outPath), `.${path.basename(outPath)}.${randomUUID()}.tmp`)
  let created = false
  try {
    const file = await open(temp, 'wx'); created = true
    try { await file.writeFile(bytes); await file.sync() } finally { await file.close() }
    signal.throwIfAborted()
    await rename(temp, outPath)
    created = false
  } finally { if (created) await unlink(temp) }
  return bytes.length
}

export async function generateRemote(job, serverUrl) {
  let submitted = false, eventId
  const started = Date.now()
  try {
    // Validate every option before network access/upload.
    buildRemoteParameters(job)
    if (typeof job.ref !== 'string' || !job.ref || typeof job.out !== 'string' || !job.out) throw failure('ref and out are required local paths')
    const config = getRemoteConfig({ ...job, ...(serverUrl === undefined ? {} : { serverUrl }) })
    const signal = AbortSignal.timeout(config.timeoutMs)
    const refPath = path.resolve(job.ref), outPath = path.resolve(job.out)
    // Check local inputs before allowing a health failure to trigger local fallback.
    await readFile(refPath)
    if (job.emo_ref) await readFile(path.resolve(job.emo_ref))
    const { apiBase } = await health(config, signal)
    await assertContract(apiBase, signal)
    const ref = await upload(refPath, apiBase, signal)
    const emoRef = job.emo_ref ? await upload(path.resolve(job.emo_ref), apiBase, signal) : null
    const data = buildRemoteParameters(job, { ref, emoRef })
    signal.throwIfAborted()
    submitted = true // Conservative boundary: POST may reach the server even if fetch rejects.
    const result = await (await request(new URL('call/tts', apiBase), {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ data }),
    }, signal)).json()
    if (typeof result.event_id !== 'string' || !result.event_id) throw new Error('Remote TTS submission returned no event_id')
    eventId = result.event_id
    const output = await waitComplete(new URL(`call/tts/${encodeURIComponent(eventId)}`, apiBase), signal)
    const bytes = await saveAudio(outputUrl(output, apiBase, config.origin), outPath, signal)
    return { outPath, bytes, wallMs: Date.now() - started, eventId, remoteSubmitted: true,
      serverUrl: config.serverUrl, backend: 'remote' }
  } catch (cause) {
    throw failure(cause.message, { cause, remoteSubmitted: submitted,
      safeToFallback: !submitted && cause.safeToFallback === true, eventId })
  }
}
