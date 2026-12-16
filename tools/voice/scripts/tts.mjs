#!/usr/bin/env node
// IndexTTS2 快速配音 CLI：默认走已配置的远程推理节点，不可达回退本机（--backend local 强制本机）
// 环境依赖：可选远程推理节点（换环境即失效；本机不依赖此项也可运行）
// 用法:
//   node tts.mjs --char <角色> --emo 低落 --text "台词" [--out out.wav] [--vec happy=0.3,calm=0.2]
//   node tts.mjs --ref C:/ref.wav --text "台词" [--out out.wav] [--vec ...]
//   node tts.mjs --remote --text "台词" ...   # 显式使用已配置的远程推理节点
//   node tts.mjs status | stop | start | chars
import path from 'path'
import { stopWorker, enableWorker } from './lib/direct-tts-core.mjs'
import { generate, ttsStatus } from './lib/tts-router.mjs'
import { loadRefs, resolveRef } from './lib/ref-resolver.mjs'

function parseArgs(argv) {
  const args = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a.startsWith('--')) {
      const key = a.slice(2)
      args[key] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : true
      if (args[key] !== true) i++
    }
  }
  return args
}

function parseVec(str) {
  const v = {}
  for (const pair of String(str || '').split(',')) {
    const [k, val] = pair.split('=')
    if (k && val !== undefined) v[k.trim()] = Number(val)
  }
  return v
}

const raw = process.argv.slice(2)
const cmd = ['status', 'stop', 'start', 'chars'].includes(raw[0]) ? raw[0] : null
const args = parseArgs(cmd ? raw.slice(1) : raw)
if (args.help || args.h) {
  console.log('用法: node tts.mjs --char 角色 --emo 情绪 --text 台词 [--out out.wav] [--vec happy=0.3,calm=0.2] | --ref ref.wav --text 台词 [--remote] [--backend auto|remote|local] [--server-url URL] [--no-autostart] | status | stop (本机) | start (本机) | chars\n默认使用已配置的远程推理节点；不可达时回退本机，--backend local 强制本机。')
  process.exit(0)
}
const refs = loadRefs()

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

if (!args.text) {
  console.error(
    '用法: node tts.mjs --char <角色> --emo 低落 --text "台词" [--out out.wav] [--vec happy=0.3,calm=0.2]\n' +
    '       node tts.mjs --ref C:/ref.wav --text "台词" [--out out.wav] [--vec ...]\n' +
    '       node tts.mjs status | stop | start | chars'
  )
  process.exit(1)
}

let refPath
try {
  refPath = resolveRef(refs, { char: args.char, emo: args.emo, ref: args.ref })
} catch (e) {
  console.error(e.message)
  process.exit(1)
}

const out = path.resolve(args.out || `tts_${Date.now()}.wav`)
console.log(`参考音: ${refPath}`)
console.log(`生成: ${args.text.slice(0, 30)}...`)
const r = await generate({ backend: args.backend, serverUrl: args['server-url'], remote: args.remote, noAutoStart: !!args['no-autostart'], ref: refPath, text: args.text, out, vec: args.vec ? parseVec(args.vec) : undefined })
console.log(`完成: ${r.outPath} (${(r.bytes / 1024).toFixed(0)}KB, ${(r.wallMs / 1000).toFixed(1)}s)`)
