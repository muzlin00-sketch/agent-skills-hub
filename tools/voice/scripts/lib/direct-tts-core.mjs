// IndexTTS2 直调核心：文件队列 worker（跳过 Gradio）
// - worker 常驻：模型只加载一次，之后通过队列逐条生成
// - 队列目录: {BASE}/queue，就绪标记: {BASE}/ready.json
import fs from 'fs'
import path from 'path'
import os from 'os'
import net from 'net'
import { spawn, execFileSync } from 'child_process'
import { fileURLToPath } from 'url'
import { requireToolPath, toolPath } from '../../../../tools/lib/tool-paths.mjs'
import { getConfig } from '../../../../tools/lib/config.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

// 模型与 venv 目录只来自配置键（换机器改配置，不改脚本）。取值做成惰性：只 import 本模块
// ——例如主机识别、CLI 帮助——的调用方不该因为这台机器没装 IndexTTS2 就崩掉。
// venv 路径可覆盖：某些机器 venv 与代码目录分离（如新版代码 + 旧版 venv），
// 设 INDEXTTS2_PYTHON 指向实际 python.exe，未设则默认 <INDEX_DIR>/walkingwithai/python.exe
// latest 为 uv 工程无本地 venv；实际可用的 venv 在 v250911（torch 2.7.1+cu128，避 torch 2.8 显存泄漏）
export function indexDir() {
  // 取值口径全交给注册表：规范键 models.indextts2.latest（环境变量 INDEXTTS2_MODEL_DIR，
  // 未配时退回本机配置里该键的值）。旧写法在这里额外认了个 INDEXTTS2_DIR，而那个变量在注册表里
  // 属于 models.indextts2.home（安装根），一条变量名被两个含义抢着用——这里不再自己判一次。
  return requireToolPath('models.indextts2.latest')
}
export function pythonBin() {
  return process.env.INDEXTTS2_PYTHON
    || path.join(requireToolPath('models.indextts2.v250911'), 'walkingwithai', 'python.exe')
}
/** 兼容旧调用方：按值使用、但只在真正被读取时才解析配置（`--help`、主机识别不该因此崩）。 */
function lazy(getter) {
  return new Proxy({}, {get: (_t, prop) => {
    const value = getter()
    return prop in Object(value) ? value[prop] : (typeof value === 'function' ? value.bind(value) : value)
  }})
}
/**
 * 按路径取值的惰性包装：只在真正被当成路径用时才解析配置，`--help` 与主机识别不该因此崩。
 * 用 Proxy 转成基础类型而不是直接返回 `lazy` 对象——后者交给 spawn/path.join 会变成
 * "[object Object]"，看起来没报错、实际拿到一个废路径。
 */
function lazyPath(getter) {
  const resolve = () => String(getter())
  return new Proxy({}, {
    get: (_t, prop) => {
      if (prop === Symbol.toPrimitive || prop === 'toString' || prop === 'valueOf') return resolve
      return resolve()
    },
    has: () => true,
  })
}
export const INDEX_DIR = lazyPath(indexDir)
export const PYTHON = lazyPath(pythonBin)
export const BASE = getConfig('paths.tts-state', {fallback: null}) || path.join(os.homedir(), '.codex', 'tmp', 'tts_direct')
export const QUEUE_DIR = path.join(BASE, 'queue')
export const READY_FILE = path.join(BASE, 'ready.json')
// worker 脚本可用 TTS_WORKER_SCRIPT 覆盖（测试用假 worker 驱动同一套判定逻辑，不必加载模型）
export const WORKER = getConfig('runtime.tts-worker-script', {fallback: null}) || path.join(__dirname, '..', 'direct_tts_worker.py')
// 加载中标记（worker 在加载模型的 3-6 分钟内持续写心跳）：
// 这张标记是"客户端在加载窗口期也能看到已有 worker"的关键，缺了它就会出现第二个 worker。
export const LOADING_FILE = getConfig('runtime.tts-loading-file', {fallback: null}) || path.join(BASE, 'loading.json')
// 单例端口：**权威互斥**由 worker 独占该端口实现（进程死亡 OS 自动释放，不依赖 PID 推断）。
// 历史事故：锁文件里存的是"客户端 PID"，客户端一被杀就被判成"锁失效"，于是又拉起一个 worker，
// 两个 8GB 模型同时加载 → 12GB 卡占满、整机卡死。端口归属 worker，从根上消除这种误判。
export const SINGLETON_PORT = Number(getConfig('runtime.tts-singleton-port', {fallback: 8731}) || 8731)
// 启动单例锁：仅用于"两个客户端同时启动"这种情况下的客户端侧互斥；真正的单例由 worker 的端口保证
export const START_LOCK = path.join(BASE, 'start.lock')
// 停止标记：worker 被显式停止后保留，阻止任何残留客户端自动拉起新 worker（"自愈"只该发生在
// 用户正在生成时 worker 意外死亡，不该发生在用户主动停止之后）。显式 start / 新批次启动时清除。
export const DISABLED_FLAG = path.join(BASE, 'disabled')
// 启动前显存门槛（MB）：worker 模型 reserved≈6.1GB、峰值≈7.5GB；
// 用户口径（2026-09-19）本机允许本次运行最多占 10GB（整卡 12282MB，余约 2GB 给桌面）。
// 因此门槛取"足以容纳 worker 峰值"的值（默认 6500MB ≈ reserved + 余量），而不是偏保守的 5000MB——
// 5000MB 会放行一个注定吃不饱的启动；同时也不设成 10GB，避免要求用户先腾空桌面。
const MIN_START_FREE_MB = Number(getConfig('runtime.tts-min-start-free-mb', {fallback: 6500}) || 6500)

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function gpuFreeMB() {
  // 测试钩子：让回归测试能构造"显存不足"场景而不需要真的占用显存
  const fake = Number(process.env.TTS_FAKE_FREE_MB)
  if (Number.isFinite(fake)) return fake
  try {
    const out = execFileSync('nvidia-smi', ['--query-gpu=memory.used,memory.total', '--format=csv,noheader,nounits'], {
      timeout: 8000,
      windowsHide: true,
      encoding: 'utf-8',
    })
    const [used, total] = out.trim().split(',').map(Number)
    return total - used
  } catch {
    return null // 无 nvidia-smi 时不拦截
  }
}

/** 是否有 worker 正独占单例端口（加载中或已就绪都算）。
 *  这是判断"能不能再启动一个 worker"的**权威依据**，比任何锁文件都可靠：
 *  端口的持有者是 worker 本身，客户端被杀不会影响它，worker 死亡时 OS 立刻释放。 */
export function singletonPortHeld(port = SINGLETON_PORT, timeoutMs = 800) {
  return new Promise((resolve) => {
    const sock = net.connect({ host: '127.0.0.1', port })
    let settled = false
    const done = (v) => {
      if (settled) return
      settled = true
      try { sock.destroy() } catch { /* ignore */ }
      resolve(v)
    }
    sock.setTimeout(timeoutMs)
    sock.once('connect', () => done(true))
    sock.once('timeout', () => done(false))
    sock.once('error', () => done(false))
  })
}

/** loading.json 是否指向一个"活着的 python worker"（加载中窗口期的兜底判断，
 *  用于单例端口因环境变量不一致等原因探测不到的情况）。 */
export function loadingAlive(maxStaleMs = 600_000) {
  try {
    const info = JSON.parse(fs.readFileSync(LOADING_FILE, 'utf-8'))
    if (Date.now() - Number(info.updated_at || 0) * 1000 > maxStaleMs) return false
    process.kill(Number(info.pid), 0)
    const out = execFileSync('tasklist', ['/FI', `PID eq ${Number(info.pid)}`, '/FO', 'CSV', '/NH'], {
      encoding: 'utf-8', windowsHide: true, timeout: 8000,
    })
    const m = out.match(/"([^"]+)"/)
    const name = m ? m[1].toLowerCase() : ''
    return name === 'python.exe' || name === 'pythonw.exe'
  } catch {
    return false
  }
}

/** 清理陈旧的 worker 标记（只在确认没有活着的 worker 之后调用）。
 *  注意：**不要在这里删 START_LOCK**——它是客户端互斥锁，由 acquireClientLock 按"持有人是否存活"
 *  决定能否接管；无条件删除会把互斥拆掉，导致并发调用各自 spawn 一个进程（虽然多出来的会被
 *  worker 的单例端口挡在"加载模型之前"，但白起进程本身就是我们要避免的）。 */
function cleanupStaleWorkerMarkers(reason) {
  for (const f of [LOADING_FILE, READY_FILE]) {
    try {
      fs.unlinkSync(f)
      console.log(`[tts] 清理陈旧标记 ${path.basename(f)}（${reason}）`)
    } catch { /* 不存在 */ }
  }
}

/** 客户端互斥：原子占锁；锁里 PID 已死才允许接管。返回是否成功持有。 */
function acquireClientLock() {
  try {
    fs.writeFileSync(START_LOCK, String(process.pid), { flag: 'wx' })
    return true
  } catch { /* 已有锁 */ }
  if (lockPidAlive()) return false
  try { fs.unlinkSync(START_LOCK) } catch { /* 已消失 */ }
  try {
    fs.writeFileSync(START_LOCK, String(process.pid), { flag: 'wx' })
    return true
  } catch {
    return false
  }
}

/** 只释放自己持有的锁（避免删掉别人的）。 */
function releaseClientLock() {
  try {
    if (fs.readFileSync(START_LOCK, 'utf-8').trim() === String(process.pid)) fs.unlinkSync(START_LOCK)
  } catch { /* 无锁 */ }
}

/** 把"谁在请求启动 worker"写进 worker.log，便于事后定位并发来源。 */
function logSpawnRequest(pid, freeMB) {
  try {
    fs.appendFileSync(
      path.join(BASE, 'worker.log'),
      `[${new Date().toLocaleTimeString('zh-CN', { hour12: false })}] 客户端 PID ${process.pid} 请求启动 worker -> PID ${pid}（空闲显存 ${freeMB === null ? '未知' : Math.round(freeMB) + 'MB'}）\n`,
      'utf-8'
    )
  } catch { /* 日志写不了不影响生成 */ }
}

/** 锁文件里的 PID 是否仍是"活着的 TTS 客户端/worker 进程"。
 *  只查 PID 存活不可靠：Windows 会复用 PID，残留锁里的旧 PID 可能指向无关进程，
 *  导致单例锁误判"有进程在拉起"而干等超时（2026-08-11 实测 start.lock 残留 PID 6072
 *  被复用后 batch 等待 360s 报锁占用）。因此额外校验进程名是 node.exe/python.exe。 */
export function lockPidAlive(lockFile = START_LOCK) {
  try {
    const pid = Number(fs.readFileSync(lockFile, 'utf-8').trim())
    process.kill(pid, 0)
    const out = execFileSync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], {
      encoding: 'utf-8',
      windowsHide: true,
      timeout: 8000,
    })
    const m = out.match(/"([^"]+)"/)
    const name = m ? m[1].toLowerCase() : ''
    return name === 'node.exe' || name === 'python.exe'
  } catch {
    return false
  }
}

export function workerReady() {
  try {
    const st = fs.statSync(READY_FILE)
    if (Date.now() - st.mtimeMs >= 6 * 60 * 60 * 1000) return false
    const info = JSON.parse(fs.readFileSync(READY_FILE, 'utf-8'))
    try {
      process.kill(info.pid, 0)
      return true
    } catch {
      return false
    }
  } catch {
    return false
  }
}

/** worker 是否处于"显式停止"状态（停止标记存在）。 */
export function workerDisabled() {
  return fs.existsSync(DISABLED_FLAG)
}

/** 显式启用：清除停止标记，允许后续 ensureWorker 拉起 worker。 */
export function enableWorker() {
  try { fs.unlinkSync(DISABLED_FLAG) } catch { /* 无标记 */ }
}

export function startWorker() {
  fs.mkdirSync(QUEUE_DIR, { recursive: true })
  try { fs.unlinkSync(path.join(QUEUE_DIR, 'stop')) } catch {}
  enableWorker()
  const child = spawn(String(PYTHON), [WORKER], {
    cwd: String(INDEX_DIR),
    detached: true,
    windowsHide: true,
    stdio: 'ignore',
    env: {
      ...process.env,
      // 只传「开头在哪」：运行目录是机器事实（注册表 paths.tts-state / TTS_DIRECT_DIR），
      // 队列与 ready 文件由 worker 自己从该目录派生，不再单独传——它们不是可配置项。
      TTS_DIRECT_DIR: BASE,
      // 模型目录同理：注册表 models.indextts2.latest（环境变量名 INDEXTTS2_MODEL_DIR）。
      // 这里不传旧名 INDEXTTS2_DIR，免得同一件事出现两套变量名。
      INDEXTTS2_MODEL_DIR: String(INDEX_DIR),
      PYTORCH_CUDA_ALLOC_CONF: 'expandable_segments:True',
      NO_PROXY: 'localhost,127.0.0.1,::1',
      no_proxy: 'localhost,127.0.0.1,::1',
    },
  })
  child.unref()
  return child.pid
}

export async function waitWorkerReady(maxMs = 360_000) {
  const t0 = Date.now()
  while (Date.now() - t0 < maxMs) {
    if (workerReady()) return true
    await sleep(5000)
  }
  return false
}

export async function ensureWorker() {
  // 显式停止后禁止自动拉起：防止孤儿/残留客户端把刚停掉的 worker 又拉起来（挤占显存）。
  // 想重新启用请先运行 tts.mjs start / voice.mjs start，或直接启动新的批量任务。
  if (workerDisabled()) {
    throw new Error(
      'TTS worker 已被显式停止（disabled 标记存在）。如需重新启用：node tts.mjs start 或 node voice.mjs start，' +
      '再发起生成；不要并发运行多个客户端。'
    )
  }
  if (workerReady()) return

  // —— 判定顺序（2026-09-18 根治）——
  // 关键：**只要有任何证据表明"已有 worker 存在（哪怕还在加载模型）"，就一律只等待、绝不启动。**
  // 曾经的写法是"读锁文件里的客户端 PID，死了就删锁再启动"——客户端一被强杀就被判成"无 worker"，
  // 于是第二个 worker 被拉起，两个 8GB 模型同时加载把卡占满、整机卡死。
  // 现在权威依据是 worker 独占的单例端口（+ 加载中标记兜底），与客户端生死无关。
  const held = await singletonPortHeld()
  if (!held && loadingAlive()) {
    console.log('[tts] 检测到 worker 正在加载模型（loading.json 心跳有效），只等待、不重复启动')
  }
  if (held || loadingAlive()) {
    const ok = await waitWorkerReady()
    if (!ok) {
      throw new Error(
        '已有 worker 正在加载或忙碌，等待就绪超时。**不会重复启动**（避免两个模型同时占满显存）；' +
        `稍后重试，或查看日志: ${path.join(BASE, 'worker.log')}`
      )
    }
    return
  }

  // 走到这里可确认：既没有就绪 worker，也没有在加载的 worker（端口/心跳都查过了）→ 清理陈旧标记后启动
  cleanupStaleWorkerMarkers('确认无存活 worker')

  // 客户端侧互斥（只防"两个客户端同时启动"；单例的最终保证在 worker 的端口上）
  if (!acquireClientLock()) {
    const ok = await waitWorkerReady()
    if (!ok) throw new Error(`另一个客户端正在启动 worker 且等待超时（日志: ${path.join(BASE, 'worker.log')}）`)
    return
  }
  try {
    const free = gpuFreeMB()
    if (free !== null && free < MIN_START_FREE_MB) {
      throw new Error(
        `GPU 空闲显存不足（${Math.round(free)}MB < ${MIN_START_FREE_MB}MB），拒绝启动 TTS worker。` +
          '请关闭占用显存的应用后重试，或设 TTS_MIN_START_FREE_MB 降低门槛'
      )
    }
    // 双保险：显存门槛通过后再确认一次端口（防"两个客户端几乎同时通过门槛"的窗口）
    if (await singletonPortHeld()) {
      const ok = await waitWorkerReady()
      if (!ok) throw new Error('已有 worker 正在加载，等待就绪超时（未重复启动）')
      return
    }
    const pid = startWorker()
    logSpawnRequest(pid, free)
    console.log(`IndexTTS2 直调 worker 已拉起 (PID ${pid})，等待模型加载...`)
    const ok = await waitWorkerReady()
    if (!ok) {
      // 超时不代表失败：worker 可能仍在加载（3-6 分钟）。此时**绝不能再启动一个**，直接报"还在加载"。
      throw new Error(
        `worker 还在加载模型（约需 3-6 分钟），稍后重试；日志: ${path.join(BASE, 'worker.log')}`
      )
    }
  } finally {
    releaseClientLock()
  }
}

export function workerStatus() {
  try {
    const info = JSON.parse(fs.readFileSync(READY_FILE, 'utf-8'))
    let alive = false
    try {
      process.kill(info.pid, 0)
      alive = true
    } catch {
      alive = false
    }
    const pending = fs.existsSync(QUEUE_DIR)
      ? fs.readdirSync(QUEUE_DIR).filter((f) => f.endsWith('.job')).length
      : 0
    let loading = null
    try {
      const li = JSON.parse(fs.readFileSync(LOADING_FILE, 'utf-8'))
      loading = { pid: li.pid, phase: li.phase, updatedAt: li.updated_at }
    } catch { /* 无加载标记 */ }
    return {
      ready: alive,
      pid: info.pid,
      readyAt: info.ready_at,
      pending,
      loading,
      singletonPort: SINGLETON_PORT,
      queueDir: QUEUE_DIR,
      log: path.join(BASE, 'worker.log'),
      errLog: path.join(BASE, 'worker.err.log'),
    }
  } catch {
    let loading = null
    try {
      const li = JSON.parse(fs.readFileSync(LOADING_FILE, 'utf-8'))
      loading = { pid: li.pid, phase: li.phase, updatedAt: li.updated_at }
    } catch { /* 无加载标记 */ }
    return { ready: false, pid: null, pending: 0, loading, singletonPort: SINGLETON_PORT, queueDir: QUEUE_DIR }
  }
}

export async function stopWorker(waitMs = 30_000) {
  const st = workerStatus()
  if (!st.ready) {
    try { fs.unlinkSync(READY_FILE) } catch {}
    fs.writeFileSync(DISABLED_FLAG, String(Date.now()), 'utf-8')
    return { stopped: true, alreadyStopped: true }
  }
  fs.writeFileSync(path.join(QUEUE_DIR, 'stop'), 'stop')
  const t0 = Date.now()
  while (Date.now() - t0 < waitMs) {
    try {
      process.kill(st.pid, 0)
    } catch {
      try { fs.unlinkSync(READY_FILE) } catch {}
      try { fs.unlinkSync(path.join(QUEUE_DIR, 'stop')) } catch {}
      fs.writeFileSync(DISABLED_FLAG, String(Date.now()), 'utf-8')
      return { stopped: true, pid: st.pid }
    }
    await sleep(1000)
  }
  return { stopped: false, pid: st.pid }
}

const VEC_ORDER = ['happy', 'angry', 'sad', 'fear', 'disgust', 'depressed', 'surprise', 'calm']

function toVecArray(vec) {
  if (Array.isArray(vec)) return vec.map(Number)
  if (!vec) return undefined
  return VEC_ORDER.map((k) => Number(vec[k]) || 0)
}

export async function generate(job, timeoutMs = 300_000) {
  await ensureWorker()
  const id = `job_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
  const out = path.resolve(job.out)
  const ref = path.resolve(job.ref)
  if (!fs.existsSync(ref)) throw new Error(`参考音频不存在: ${ref}`)
  if (job.force && fs.existsSync(out)) {
    try { fs.unlinkSync(out) } catch {}
  }
  if (!job.force && fs.existsSync(out)) {
    return { outPath: out, bytes: fs.statSync(out).size, wallMs: 0, skipped: true }
  }
  const payload = {
    id,
    ref,
    text: job.text,
    vec: toVecArray(job.vec),
    emo_ref: job.emo_ref ? path.resolve(job.emo_ref) : undefined,
    emo_alpha: job.emo_alpha,
    top_k: job.top_k,
    top_p: job.top_p,
    temperature: job.temperature,
    max_text_tokens_per_segment: job.max_text_tokens_per_segment,
    out,
  }
  const jobPath = path.join(QUEUE_DIR, `${id}.job`)
  fs.writeFileSync(jobPath, JSON.stringify(payload, null, 2), 'utf-8')

  const t0 = Date.now()
  while (Date.now() - t0 < timeoutMs) {
    if (fs.existsSync(out)) {
      return { outPath: out, bytes: fs.statSync(out).size, wallMs: Date.now() - t0, skipped: false }
    }
    // worker 的锁是 <id>.job.lock，错误文件是 <id>.job.err（保留 .job 后缀）
    const errPath = jobPath + '.err'
    if (fs.existsSync(errPath)) {
      const err = JSON.parse(fs.readFileSync(errPath, 'utf-8'))
      throw new Error(err.error || 'TTS 生成失败')
    }
    await sleep(2000)
  }
  throw new Error(`生成超时（${Math.round(timeoutMs / 1000)}s）: ${String(job.text).slice(0, 24)}...`)
}
