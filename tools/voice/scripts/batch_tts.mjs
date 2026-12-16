// IndexTTS2 批量生成：默认走已配置的远程推理节点，不可达回退本机（--backend local 强制本机）
// 环境依赖：可选远程推理节点（换环境即失效；本机不依赖此项也可运行）
// 用法: node batch_tts.mjs <任务json> [--remote] [--no-autostart] [--skip-existing] [--force] [--watch-gpu]
// 任务json: [{ out, ref, text, mode?, vec? }]
import fs from 'fs'
import path from 'path'
import { spawn } from 'child_process'
import { fileURLToPath } from 'url'
import {
  lockPidAlive,
  BASE,
} from './lib/direct-tts-core.mjs'
import { generate, selectedBackend } from './lib/tts-router.mjs'

// 客户端单例锁：同一时刻只允许一个批量客户端（防多个客户端并存、各自拉 worker 挤显存）
const CLIENT_LOCK = path.join(BASE, 'client.lock')

function acquireClientLock() {
  fs.mkdirSync(BASE, { recursive: true })
  if (lockPidAlive(CLIENT_LOCK)) {
    const pid = Number(fs.readFileSync(CLIENT_LOCK, 'utf-8').trim())
    console.error(`已有批量客户端在运行（PID ${pid}），拒绝并发启动。若确无其它客户端，删除 ${CLIENT_LOCK} 后重试。`)
    process.exit(1)
  }
  // 仅接管已确认持有人死亡的残留锁；正常无锁直接 wx 占有。
  if (fs.existsSync(CLIENT_LOCK)) {
    if (lockPidAlive(CLIENT_LOCK)) throw new Error('批量客户端锁仍被持有')
    try { fs.unlinkSync(CLIENT_LOCK) } catch { /* 已消失 */ }
  }
  try {
    fs.writeFileSync(CLIENT_LOCK, String(process.pid), { flag: 'wx' })
  } catch {
    console.error(`无法获取客户端锁: ${CLIENT_LOCK}`)
    process.exit(1)
  }
}

function releaseClientLock() {
  try {
    const pid = Number(fs.readFileSync(CLIENT_LOCK, 'utf-8').trim())
    if (pid === process.pid) fs.unlinkSync(CLIENT_LOCK)
  } catch { /* 已不存在 */ }
}

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    console.log(`收到 ${sig}，正在退出批量客户端（已生成的文件保留，断点续跑可跳过）。`)
    releaseClientLock()
    process.exit(0)
  })
}

const USAGE = '用法: node batch_tts.mjs <任务json> [--remote] [--no-autostart] [--skip-existing] [--force] [--watch-gpu --backend local] [--backend auto|remote|local] [--server-url URL]\n默认使用已配置的远程推理节点；不可达时回退本机，--backend local 强制本机。'
// 未知参数必须拒绝：否则拼错的选项会被当成任务文件路径，报成 ENOENT 堆栈。
const KNOWN_FLAGS = new Set(['--remote', '--no-autostart', '--skip-existing', '--force', '--watch-gpu', '--backend', '--server-url', '--help', '-h'])
const unknownFlags = process.argv.slice(2).filter((a) => a.startsWith('-') && !KNOWN_FLAGS.has(a))

const jobFile = process.argv[2]
const noAutoStart = process.argv.includes('--no-autostart')
const skipExisting = process.argv.includes('--skip-existing')
const force = process.argv.includes('--force')
const watchGpu = process.argv.includes('--watch-gpu')
const remote = process.argv.includes('--remote')
function option(name) {
  const index = process.argv.indexOf(name)
  if (index < 0) return undefined
  const value = process.argv[index + 1]
  if (!value || value.startsWith('--')) throw new Error(`${name} 需要参数`)
  return value
}
if (process.argv.includes('--help') || process.argv.includes('-h')) {
  console.log(USAGE)
  process.exit(0)
}
if (unknownFlags.length) {
  console.error(`未知参数: ${unknownFlags.join(', ')}\n${USAGE}`)
  process.exit(1)
}
let backend, serverUrl
try {
  backend = option('--backend')
  serverUrl = option('--server-url')
} catch (e) {
  console.error(`${e.message}\n${USAGE}`)
  process.exit(1)
}
if (!jobFile) {
  console.error(USAGE)
  process.exit(1)
}

// 读任务文件：缺文件/坏 JSON 给可读错误，不抛原始堆栈；先于加锁与 GPU 监视，避免无效输入产生副作用。
let jobs
try {
  jobs = JSON.parse(fs.readFileSync(path.resolve(jobFile), 'utf-8'))
} catch (e) {
  console.error(`无法读取任务 JSON ${jobFile}: ${e.code || e.message}`)
  process.exit(1)
}
if (!Array.isArray(jobs)) {
  console.error('任务 JSON 必须是数组')
  process.exit(1)
}

selectedBackend({ backend }) // 验证模式，不进行健康探测或启动
if (watchGpu && backend !== 'local') {
  console.error('--watch-gpu 仅允许显式 --backend local，以避免监视错误的主机。')
  process.exit(1)
}

acquireClientLock()
process.on('exit', releaseClientLock)

if (watchGpu) {
  const watch = spawn(process.execPath, [fileURLToPath(new URL('./watch_gpu.mjs', import.meta.url))], {
    detached: true,
    windowsHide: true,
    stdio: 'ignore',
  })
  watch.unref()
  console.log(`GPU 监视器已启动 PID=${watch.pid}`)
}

// 路由器逐任务选后端；本机 disabled 仅由显式 start 清除。

try {
  // jobs 已在上方读取并校验（缺文件/坏 JSON 会先给可读错误退出）
  let skipped = 0
  let failed = 0
  let completed = 0
  let stopped = false
  for (let i = 0; i < jobs.length; i++) {
    const job = jobs[i]
    const outPath = path.resolve(job.out)
    if (!force && skipExisting && fs.existsSync(outPath)) {
      console.log(`[${i + 1}/${jobs.length}] 已存在，跳过 ${outPath}`)
      skipped++
      continue
    }
    console.log(`[${i + 1}/${jobs.length}] ${outPath}`)
    try {
      const r = await generate({ ...job, force, remote, noAutoStart: noAutoStart || !!job.noAutoStart, ...(backend !== undefined ? { backend } : {}), ...(serverUrl !== undefined ? { serverUrl } : {}) })
      completed++
      console.log(`  ${r.skipped ? '已存在' : `完成 ${((r.wallMs) / 1000).toFixed(1)}s`} -> ${r.outPath}`)
    } catch (e) {
      failed++
      console.error(`  FAILED: ${e.message}`)
      if (e.eventId) console.error(`  远端 eventId: ${e.eventId}`)
      if (e.serverUrl || e.backendUrl) console.error(`  远端 URL: ${e.serverUrl || e.backendUrl}`)
      if (e.remoteSubmitted) {
        stopped = true
        console.error('远端任务已提交；停止剩余批次，避免重复提交。请先核对原任务状态。')
        break
      }
    }
  }
  console.log(`批次${stopped ? '已中止' : '结束'}（完成 ${completed}，跳过 ${skipped}，失败 ${failed}，未处理 ${jobs.length - completed - skipped - failed}）`)
  if (failed) process.exitCode = 1
} finally {
  releaseClientLock()
}
