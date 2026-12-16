#!/usr/bin/env node
// GPU 显存监视器：轮询 nvidia-smi，记录 CSV，接近占满时告警
// 用法: node watch_gpu.mjs [--interval 3] [--warn-mb 11000] [--log C:/path/gpu.csv]
import fs from 'fs'
import path from 'path'
import os from 'os'
import { execFileSync } from 'child_process'
import { fileURLToPath } from 'url'
import { getConfig } from '../../../tools/lib/config.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const BASE = getConfig('paths.tts-state', {fallback: null}) || path.join(os.homedir(), '.codex', 'tmp', 'tts_direct')
const DEFAULT_LOG = path.join(BASE, 'gpu_monitor.csv')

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

const args = parseArgs(process.argv.slice(2))
if (args.help || args.h) {
  console.log('用法: node watch_gpu.mjs [--interval 3] [--warnMb 11000] [--hardWarnMb 11700] [--log gpu.csv]')
  process.exit(0)
}
const interval = Math.max(1, Number(args.interval) || 3)
const warnMb = Number(args.warnMb) || 11000
const hardWarnMb = Number(args.hardWarnMb) || 11700
const logPath = args.log || DEFAULT_LOG

fs.mkdirSync(path.dirname(logPath), { recursive: true })
if (!fs.existsSync(logPath)) {
  fs.writeFileSync(logPath, 'time,used_mb,free_mb,util_pct,status\n', 'utf-8')
}

function sample() {
  try {
    // windowsHide 避免轮询时每次闪现控制台窗口
    const out = execFileSync('nvidia-smi', [
      '--query-gpu=memory.used,memory.total,utilization.gpu',
      '--format=csv,noheader,nounits',
    ], { encoding: 'utf-8', timeout: 5000, windowsHide: true })
    const [used, total, util] = out.trim().split(',').map((s) => Number(s.trim()))
    const free = total - used
    let status = 'ok'
    if (used >= hardWarnMb) status = 'CRITICAL'
    else if (used >= warnMb) status = 'WARN'
    const ts = new Date().toISOString().replace('T', ' ').slice(0, 19)
    fs.appendFileSync(logPath, `${ts},${used},${free},${util},${status}\n`, 'utf-8')
    if (status !== 'ok') {
      console.log(`[${ts}] ${status}: 显存已用 ${used}MB / ${total}MB，剩余 ${free}MB，GPU ${util}%`)
    }
    return { used, total, free, util, status }
  } catch (e) {
    console.error('nvidia-smi 读取失败:', e.message)
    return null
  }
}

console.log(`GPU 监视启动：每 ${interval}s 采样一次，>${warnMb}MB 告警，>${hardWarnMb}MB 红色告警`)
console.log(`日志: ${logPath}（Ctrl+C 停止）`)

let criticalStreak = 0
const timer = setInterval(() => {
  const s = sample()
  if (!s) return
  if (s.status === 'CRITICAL') {
    criticalStreak++
    if (criticalStreak >= 3) {
      console.log('[告警] 显存持续接近占满！建议暂停配音，关闭其它 GPU 程序或减小参考音频时长')
    }
  } else {
    criticalStreak = 0
  }
}, interval * 1000)

sample()
process.on('SIGINT', () => {
  clearInterval(timer)
  console.log('GPU 监视已停止')
  process.exit(0)
})
