#!/usr/bin/env node
// 语音快速调用：status / tts / bg / stop / chars / asr / analyze / refs
// TTS 默认走已配置的远程推理节点；探活失败且允许回退时用本机（--backend local 强制本机）
// 环境依赖：可选远程推理节点（换环境即失效；本机不依赖此项也可运行）
// start/stop 仅管理本机 worker
import { pathToFileURL, fileURLToPath } from 'url'
import { spawnSync, spawn } from 'child_process'
import path from 'path'

// 按入口位置定位本技能，整体可搬迁
const SKILL_BASE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const { stopWorker, enableWorker } = await import(
  pathToFileURL(path.join(SKILL_BASE, 'scripts', 'lib', 'direct-tts-core.mjs')).href
)
const { generate, ttsStatus, selectedBackend } = await import(
  pathToFileURL(path.join(SKILL_BASE, 'scripts', 'lib', 'tts-router.mjs')).href
)
const { loadRefs, resolveRef } = await import(
  pathToFileURL(path.join(SKILL_BASE, 'scripts', 'lib', 'ref-resolver.mjs')).href
)

function usage() {
  console.error(`用法:
  node voice.mjs status [--backend auto|remote|local] [--server-url URL] # 远端与本机状态
  node voice.mjs chars                           # 列出角色/情绪
  node voice.mjs stop                            # 仅停止本机 worker（并阻止本机自动拉起）
  node voice.mjs start                           # 清除本机"已停止"标记，允许本机再次生成
  node voice.mjs tts --char <角色> --emo 低落 --text "台词" [--out out.wav] [--vec happy=0.3,calm=0.2]
  node voice.mjs tts --ref C:/ref.wav --text "台词" [--out out.wav] [--vec ...]
  node voice.mjs bg --char <角色> --emo 低落 --text "台词" [--out out.wav]   # 后台生成
  node voice.mjs batch <任务json> [--skip-existing] [--force] [--watch-gpu]
  node voice.mjs asr --file <音频>
  node voice.mjs analyze --file <音频> [--text 台词]
  node voice.mjs refs --config <配置json>   # 构建参考音色
TTS/bg/batch: --remote（使用已配置的远程推理节点） --backend auto|remote|local --server-url URL --no-autostart
默认使用已配置的远程推理节点；不可达时回退本机，--backend local 强制本机。
--watch-gpu 仅允许 batch 显式 --backend local`)
}

function parseArgs(argv) {
  const a = {}
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith('--')) {
      const k = argv[i].slice(2)
      a[k] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : true
      if (a[k] !== true) i++
    }
  }
  return a
}

function parseVec(str) {
  const v = {}
  for (const pair of String(str || '').split(',')) {
    const [k, val] = pair.split('=')
    if (k && val !== undefined) v[k.trim()] = Number(val)
  }
  return v
}

const refs = loadRefs()
const [cmd, ...rest] = process.argv.slice(2)
const args = parseArgs(rest)
if (cmd === '--help' || cmd === '-h' || args.help) { usage(); process.exit(0) }
if (cmd === 'batch') {
  const r = spawnSync(process.execPath, [path.join(SKILL_BASE, 'scripts', 'batch_tts.mjs'), ...rest], { stdio: 'inherit' })
  process.exit(r.status ?? 1)
}

if (cmd === 'status') {
  console.log(JSON.stringify(await ttsStatus({ backend: args.backend, serverUrl: args['server-url'], remote: args.remote }), null, 2))
  process.exit(0)
}

if (cmd === 'stop') {
  const r = await stopWorker()
  console.log(r.alreadyStopped ? '本机 worker 本来就未运行' : r.stopped ? `本机 worker ${r.pid} 已优雅退出` : `等待超时，本机 worker ${r.pid} 仍在运行`)
  process.exit(r.stopped ? 0 : 1)
}

if (cmd === 'start') {
  enableWorker()
  console.log('已清除本机"已停止"标记，下次本机生成会自动拉起 worker。')
  process.exit(0)
}

if (cmd === 'chars') {
  for (const [name, c] of Object.entries(refs.chars)) {
    console.log(`${name}（${c.voice}）：${Object.keys(c.refs).join(' / ')}`)
  }
  process.exit(0)
}

if (cmd === 'tts') {
  if (!args.text) { usage(); process.exit(1) }
  let refPath
  try {
    refPath = resolveRef(refs, { char: args.char, emo: args.emo, ref: args.ref })
  } catch (e) {
    console.error(e.message)
    process.exit(1)
  }
  const out = args.out || `tts_${Date.now()}.wav`
  console.log(`参考音: ${refPath}`)
  const r = await generate({
    backend: args.backend,
    serverUrl: args['server-url'],
    remote: args.remote,
    noAutoStart: !!args['no-autostart'],
    ref: refPath,
    text: args.text,
    out,
    vec: args.vec ? parseVec(args.vec) : undefined,
  })
  console.log(`完成: ${r.outPath} (${(r.bytes / 1024).toFixed(0)}KB, ${(r.wallMs / 1000).toFixed(1)}s)`)
  process.exit(0)
}

if (cmd === 'bg') {
  if (!args.text) { usage(); process.exit(1) }
  const out = args.out || `tts_${Date.now()}.wav`
  const childArgs = [fileURLToPath(import.meta.url), 'tts', '--text', args.text, '--out', out]
  if (args.char) childArgs.push('--char', args.char)
  if (args.emo) childArgs.push('--emo', args.emo)
  if (args.ref) childArgs.push('--ref', args.ref)
  if (args.vec) childArgs.push('--vec', args.vec)
  selectedBackend({ backend: args.backend }) // 后台进程启动前验证模式
  if (args.backend) childArgs.push('--backend', args.backend)
  if (args.remote) childArgs.push('--remote')
  if (args['server-url']) childArgs.push('--server-url', args['server-url'])
  if (args['no-autostart']) childArgs.push('--no-autostart')
  const child = spawn(process.execPath, childArgs, {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  })
  child.unref()
  console.log(`后台生成已启动 PID=${child.pid}`)
  console.log(`输出: ${out}（轮询该文件出现即完成，勿中途强杀）`)
  process.exit(0)
}

function resolvePythonBin() {
  if (process.env.PYTHON_BIN) return process.env.PYTHON_BIN
  for (const bin of process.platform === 'win32' ? ['python', 'python3'] : ['python3', 'python']) {
    const probe = spawnSync(bin, ['--version'], { stdio: 'ignore' })
    if (!probe.error && probe.status === 0) return bin
  }
  return process.platform === 'win32' ? 'python' : 'python3'
}

if (cmd === 'asr') {
  if (!args.file) { usage(); process.exit(1) }
  const pyArgs = [SKILL_BASE + '/scripts/asr_transcribe.py', args.file]
  if (typeof args.json === 'string') pyArgs.push('--json', args.json)
  const r = spawnSync(resolvePythonBin(), pyArgs, { stdio: 'inherit' })
  process.exit(r.status ?? 1)
}

if (cmd === 'analyze') {
  if (!args.file) { usage(); process.exit(1) }
  const pyArgs = [SKILL_BASE + '/scripts/audio_analyze.py', args.file]
  if (args.text) pyArgs.push('--text', args.text)
  if (args.json) pyArgs.push('--json')
  const r = spawnSync(resolvePythonBin(), pyArgs, { stdio: 'inherit' })
  process.exit(r.status ?? 1)
}

if (cmd === 'refs') {
  if (!args.config) { usage(); process.exit(1) }
  const r = spawnSync(resolvePythonBin(), [SKILL_BASE + '/scripts/build_refs.py', args.config], { stdio: 'inherit' })
  process.exit(r.status ?? 1)
}

usage()
process.exit(1)
