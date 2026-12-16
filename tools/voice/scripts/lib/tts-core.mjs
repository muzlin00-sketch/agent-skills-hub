// IndexTTS2 核心：服务拉起 + 单条生成，供 tts.mjs / batch_tts.mjs 共用
import fs from 'fs'
import path from 'path'
import { spawn } from 'child_process'
import { createRequire } from 'module'
import { pathToFileURL } from 'url'
import { indexDir, pythonBin } from './direct-tts-core.mjs'
import { toolPath } from '../../../../tools/lib/tool-paths.mjs'

export const DEFAULT_SERVER = 'http://127.0.0.1:7860/'

// 惰性求值：本模块会被不需要 TTS 的调用方 import（例如主机识别），不能因为没装模型就崩。
const webui = () => process.env.INDEXTTS2_WEBUI || path.join(indexDir(), 'webui.py')
// gradio 客户端从哪个工作副本解析：环境变量优先，其次本机配置 tools.tts-server
// （~/.agents/config/local.json 是本机事实，不进共享仓库；键名保持语义通用，不写具体项目）。
const GRADIO_BASE_DIR = process.env.GRADIO_CLIENT_DIR || toolPath('tools.tts-server', '')

let _gradio = null
async function getGradio() {
  if (_gradio) return _gradio
  try {
    _gradio = await import('@gradio/client')
  } catch {
    const req = createRequire(GRADIO_BASE_DIR + '/package.json')
    _gradio = await import(pathToFileURL(req.resolve('@gradio/client')).href)
  }
  return _gradio
}

export async function serviceReady(server = DEFAULT_SERVER, timeoutMs = 3000) {
  try {
    const resp = await fetch(server + 'config', { signal: AbortSignal.timeout(timeoutMs) })
    return resp.status === 200
  } catch {
    return false
  }
}

export async function startService(server = DEFAULT_SERVER) {
  if (await serviceReady(server)) return false
  const modelRoot = indexDir()
  const child = spawn(pythonBin(), [webui(), '--host', '127.0.0.1', '--port', String(new URL(server).port || 7860)], {
    cwd: modelRoot,
    detached: true,
    windowsHide: true,
    stdio: 'ignore',
    env: {
      ...process.env,
      NO_PROXY: 'localhost,127.0.0.1,::1',
      no_proxy: 'localhost,127.0.0.1,::1',
    },
  })
  child.unref()
  console.log(`IndexTTS2 后端已拉起 (PID ${child.pid})，等待模型加载...`)
  return true
}

export async function waitReady(server = DEFAULT_SERVER, maxMs = 10 * 60 * 1000) {
  const t0 = Date.now()
  while (Date.now() - t0 < maxMs) {
    if (await serviceReady(server, 5000)) {
      console.log(`服务就绪，等待 ${((Date.now() - t0) / 1000).toFixed(0)}s`)
      return true
    }
    await new Promise((r) => setTimeout(r, 15000))
  }
  return false
}

export async function ensureServer(server = DEFAULT_SERVER) {
  if (await serviceReady(server)) return
  await startService(server)
  const ok = await waitReady(server)
  if (!ok) throw new Error(`IndexTTS2 服务启动超时，请检查 ${modelRoot} 控制台输出`)
}

function clamp(v, min, max) {
  const n = Number(v) || 0
  return Math.min(max, Math.max(min, n))
}

function buildArgs(params, endpointInfo) {
  const { refPath, text, emotionMode, emotionVectors, emoPath, emoAlpha } = params
  const v = emotionVectors || {}
  const vectorValues = [
    clamp(v.happy, 0, 1.4), clamp(v.angry, 0, 1.4),
    clamp(v.sad, 0, 1.4), clamp(v.fear, 0, 1.4),
    clamp(v.disgust, 0, 1.4), clamp(v.depressed, 0, 1.4),
    clamp(v.surprise, 0, 1.4), clamp(v.calm, 0, 1.4),
  ]
  const isVector = emotionMode === '使用情感向量控制'
  const isAudioControl = emotionMode === '使用情感参考音频'
  let injectedText = text
  if (isVector) {
    injectedText = `[VEC:${vectorValues.join(',')}] ${text}`
  } else if (isAudioControl && emoPath && fs.existsSync(emoPath)) {
    const b64 = fs.readFileSync(emoPath).toString('base64')
    const alpha = Math.min(1, Math.max(0, Number(emoAlpha ?? 0.65)))
    injectedText = `[EMOB64:${b64}:${alpha.toFixed(2)}] ${text}`
  }
  const { handle_file } = _gradio || {}
  const referenceAudioValue = handle_file(refPath)
  const emotionAudioValue = isAudioControl && emoPath && fs.existsSync(emoPath) ? handle_file(emoPath) : null

  const resolveParamValue = (name) => {
    const lowerName = String(name || '').trim().toLowerCase()
    if (['prompt_audio', 'spk_audio_prompt', 'audio_prompt', 'ref_audio', 'reference_audio', 'prompt'].includes(lowerName)) return referenceAudioValue
    if (lowerName === 'text') return injectedText
    if (['emo_control', 'emotion_control', 'emotion_mode', 'emo_control_method'].includes(lowerName)) return emotionMode
    if (['emo_audio', 'emotion_audio', 'emo_ref_path', 'emo_audio_prompt'].includes(lowerName)) return emotionAudioValue
    if (['emo_text', 'emotion_text'].includes(lowerName)) return ''
    if (['emo_random', 'emotion_random', 'use_random'].includes(lowerName)) return false
    if (['emo_weight', 'emo_alpha'].includes(lowerName)) return Math.min(1, Math.max(0, Number(emoAlpha ?? 0.65)))
    if (lowerName === 'top_k') return 30
    if (lowerName === 'top_p') return 0.8
    if (lowerName === 'temperature') return 0.8
    if (['max_tokens', 'max_text_tokens_per_segment'].includes(lowerName)) return 120
    const vecAlias = lowerName.match(/^(?:vec|emo_vec_|emotion_vec_)(\d+)$/)
    if (vecAlias) {
      const idx = Number(vecAlias[1]) - 1
      return vectorValues[idx] || 0
    }
    return undefined
  }

  const parameters = Array.isArray(endpointInfo?.parameters) ? endpointInfo.parameters : []
  if (parameters.length) {
    return parameters.map((p) => resolveParamValue(p?.parameter_name || p?.name || p?.label))
  }
  return [referenceAudioValue, injectedText, emotionMode, emotionAudioValue, '', false, ...vectorValues, 30, 0.8, 0.8, 120]
}

function extractAudioUrl(result) {
  if (!result) return ''
  const payload = result.data
  if (!payload) return ''
  const first = Array.isArray(payload) ? payload[0] : payload
  if (!first) return ''
  if (typeof first === 'string') return first
  if (typeof first.url === 'string') return first.url
  if (typeof first.path === 'string') return first.path
  if (typeof first.name === 'string' && /^https?:\/\//i.test(first.name)) return first.name
  if (first.value && typeof first.value.url === 'string') return first.value.url
  return ''
}

async function download(url, dest, origin) {
  let finalUrl = url
  if (!/^https?:\/\//i.test(finalUrl)) {
    finalUrl = new URL(finalUrl.replace(/^\//, ''), origin).href
  }
  const resp = await fetch(finalUrl)
  if (!resp.ok) throw new Error(`下载失败 ${resp.status}: ${finalUrl}`)
  const buf = Buffer.from(await resp.arrayBuffer())
  fs.mkdirSync(path.dirname(dest), { recursive: true })
  fs.writeFileSync(dest, buf)
  return buf.length
}

export async function generate(job, server = DEFAULT_SERVER) {
  const { Client } = await getGradio()
  const refPath = path.resolve(job.ref)
  if (!fs.existsSync(refPath)) throw new Error(`参考音频不存在: ${refPath}`)
  const t0 = Date.now()
  const client = await Client.connect(server, { events: ['data', 'status'] })
  try {
    const info = await client.view_api()
    const ttsEp = info.named_endpoints?.['/tts']
    const parameters = ttsEp?.parameters || info.parameters
    const args = buildArgs({
      refPath,
      text: job.text,
      emotionMode: job.mode || '与音色参考音频相同',
      emotionVectors: job.vec || {},
    }, { parameters })

    const submission = client.submit('/tts', args)
    let result = null
    for await (const msg of submission) {
      if (msg?.type === 'status' && String(msg.stage || '').toLowerCase() === 'error') {
        throw new Error(msg?.message || 'TTS 生成失败')
      }
      if (msg?.type === 'data' || msg?.type === 'status') {
        const url = extractAudioUrl(msg)
        if (url) {
          result = { data: msg.output?.data || msg.data }
          break
        }
      }
    }
    if (!result) throw new Error('未返回音频数据')
    const url = extractAudioUrl(result)
    const outPath = path.resolve(job.out)
    const bytes = await download(url, outPath, new URL(server).origin)
    const wallMs = Date.now() - t0
    return { outPath, bytes, wallMs }
  } finally {
    try { await client.close() } catch (_) {}
  }
}
