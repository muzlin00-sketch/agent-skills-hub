// 单例防护回归测试：把"两个 worker 同时加载模型把显卡占满、整机卡死"的事故场景固化成断言。
//
// 关键点：**不加载模型、不碰 GPU**——用 tests/fake_worker.py 假扮 worker，
// 驱动真实的 ensureWorker() 判定逻辑（TTS_WORKER_SCRIPT / TTS_DIRECT_DIR / TTS_SINGLETON_PORT 注入）。
//
// 用法: node scripts/tests/singleton-guard.test.mjs     （退出码非 0 = 防护失效）
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn, execFileSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SKILL = path.resolve(HERE, '..', '..')
const FAKE_WORKER = path.join(HERE, 'fake_worker.py')

// —— 隔离环境：临时 BASE + 随机空闲端口 + 假 worker 脚本，必须在 import 核心模块之前设好 ——
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tts-singleton-test-'))
process.env.TTS_DIRECT_DIR = TMP
process.env.TTS_SINGLETON_PORT = String(await freePort())
process.env.TTS_WORKER_SCRIPT = FAKE_WORKER
// 解析后的解释器路径单独留一份：core 里的 PYTHON 现在是惰性值，直接拿去 spawn 会传成对象。
// Windows 上解释器名是 python；类 Unix 是 python3（本机两者可能只装一个）
const BASE_PYTHON = process.env.INDEXTTS2_PYTHON || (process.platform === 'win32' ? 'python' : 'python3')
process.env.INDEXTTS2_PYTHON = BASE_PYTHON
process.env.TTS_MIN_START_FREE_MB = '4000'
process.env.TTS_FAKE_FREE_MB = '9000' // 默认给足显存；不足场景再按需改
process.env.TTS_IDLE_EXIT_SECONDS = '3'

const core = await import(pathToFileURL(path.join(SKILL, 'scripts', 'lib', 'direct-tts-core.mjs')).href)
const QUEUE = path.join(TMP, 'queue')
const SPAWNS = path.join(TMP, 'spawns.log')
const ATTEMPTS = path.join(TMP, 'attempts.log')
const READY = path.join(TMP, 'ready.json')
const LOADING = path.join(TMP, 'loading.json')
const LOCK = path.join(TMP, 'start.lock')
const DISABLED = path.join(TMP, 'disabled')

let pass = 0
let fail = 0
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
function t(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => { pass++; console.log(`  ✓ ${name}`) })
    .catch((e) => { fail++; console.log(`  ✗ ${name}\n      ${e.message}`) })
}
function assert(cond, msg) { if (!cond) throw new Error(msg || '断言失败') }
const spawnCount = () => (fs.existsSync(SPAWNS) ? fs.readFileSync(SPAWNS, 'utf8').trim().split('\n').filter(Boolean).length : 0)
// 「尝试启动」= 客户端 spawn 出来的进程数（含被单例端口挡回去的）。
// 断言它比只断言"成功数"更严格：客户端互斥一旦失效，这里就会暴露。
const attemptCount = () => (fs.existsSync(ATTEMPTS) ? fs.readFileSync(ATTEMPTS, 'utf8').trim().split('\n').filter(Boolean).length : 0)
const rm = (p) => { try { fs.unlinkSync(p) } catch { /* 不存在 */ } }

/** 手工拉起一个假 worker（不走 ensureWorker），用于构造"加载中"场景。 */
function spawnFakeWorker(loadSeconds) {
  const child = spawn(BASE_PYTHON, [FAKE_WORKER], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env: { ...process.env, FAKE_LOAD_SECONDS: String(loadSeconds), FAKE_RUN_SECONDS: '60' },
  })
  child.unref()
  return child.pid
}

async function waitForFile(p, ms = 20000) {
  const t0 = Date.now()
  while (Date.now() - t0 < ms) {
    if (fs.existsSync(p)) return true
    await sleep(150)
  }
  return false
}

async function stopAll() {
  try { fs.writeFileSync(path.join(QUEUE, 'stop'), 'stop') } catch { /* ignore */ }
  // 等端口释放
  for (let i = 0; i < 60; i++) {
    if (!(await core.singletonPortHeld())) return
    await sleep(250)
  }
}

async function freePort() {
  const net = await import('node:net')
  return await new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const p = srv.address().port
      srv.close(() => resolve(p))
    })
  })
}

console.log(`临时目录: ${TMP}`)
console.log(`单例端口: ${process.env.TTS_SINGLETON_PORT}`)
try {
  execFileSync(BASE_PYTHON, ['-c', 'print(1)'], { stdio: 'ignore' })
} catch {
  console.error(`找不到可用的 python（${process.env.INDEXTTS2_PYTHON}），无法运行本测试`)
  process.exit(2)
}

console.log('\n== 1. 无 worker → 启动且只启动一个 ==')
await t('ensureWorker 拉起 1 个 worker 并等就绪', async () => {
  const before = spawnCount()
  await core.ensureWorker()
  assert(spawnCount() === before + 1, `期望只多 1 次启动，实际 +${spawnCount() - before}`)
  assert(core.workerReady(), 'ready.json 未反映就绪')
})

console.log('\n== 2. 已有就绪 worker → 绝不重复启动 ==')
await t('第二次 ensureWorker 不再启动', async () => {
  const before = spawnCount()
  await core.ensureWorker()
  assert(spawnCount() === before, `重复启动了 ${spawnCount() - before} 次`)
})

console.log('\n== 3. 事故场景复现：worker 加载中 + 客户端被杀留下的陈旧锁 → 只能等待 ==')
await t('加载中的 worker 不会被第二个客户端重复拉起', async () => {
  await stopAll()
  rm(READY); rm(LOADING); rm(LOCK)
  process.env.TTS_FAKE_FREE_MB = '9000'
  const pid = spawnFakeWorker(6) // 加载 6s
  assert(await waitForFile(LOADING), '假 worker 没写 loading.json')
  // 模拟"客户端被强杀"：残留一个指向已死 PID 的启动锁 + ready.json 不存在
  fs.writeFileSync(LOCK, '999999', 'utf-8')
  rm(READY)
  const before = spawnCount()
  await core.ensureWorker() // 必须只等待（fake worker 6s 后就绪）
  assert(spawnCount() === before, `加载中的 worker 被重复启动（+${spawnCount() - before}），这正是把显卡占满的 bug`)
  assert(core.workerReady(), '等待结束后应已就绪')
  assert(fs.existsSync(LOADING), 'loading.json 不应被客户端删掉')
  try { process.kill(pid, 0) } catch { throw new Error('原 worker 不应该被杀掉') }
})

console.log('\n== 4. 显存不足 → 拒绝启动（不 spawn）==')
await t('空闲显存低于门槛时拒绝', async () => {
  await stopAll()
  rm(READY); rm(LOADING); rm(LOCK)
  process.env.TTS_FAKE_FREE_MB = '1000'
  const before = spawnCount()
  let err = null
  try { await core.ensureWorker() } catch (e) { err = e }
  assert(err && /显存不足/.test(err.message), `期望显存不足报错，实际: ${err && err.message}`)
  assert(spawnCount() === before, '显存不足时仍然启动了 worker')
  process.env.TTS_FAKE_FREE_MB = '9000'
})

console.log('\n== 5. 陈旧标记（进程已死）→ 允许自愈接管 ==')
await t('陈旧 loading/锁不影响正常启动', async () => {
  await stopAll()
  fs.writeFileSync(LOADING, JSON.stringify({ pid: 999999, phase: 'loading', updated_at: Date.now() / 1000 - 9999 }), 'utf-8')
  fs.writeFileSync(LOCK, '999999', 'utf-8')
  const before = spawnCount()
  await core.ensureWorker()
  assert(spawnCount() === before + 1, `陈旧标记挡住了启动（+${spawnCount() - before}）`)
  assert(core.workerReady(), '自愈后未就绪')
})

console.log('\n== 6. 并发两个客户端 → 只启动一个 ==')
await t('并发 ensureWorker 只 spawn 一个进程（尝试次数=1）', async () => {
  await stopAll()
  rm(READY); rm(LOADING); rm(LOCK)
  const beforeA = attemptCount()
  const beforeS = spawnCount()
  await Promise.all([core.ensureWorker(), core.ensureWorker(), core.ensureWorker()])
  assert(attemptCount() === beforeA + 1, `实际 spawn 了 ${attemptCount() - beforeA} 个进程（应为 1）——客户端互斥失效`)
  assert(spawnCount() === beforeS + 1, `成功启动 ${spawnCount() - beforeS} 个（应为 1）`)
})

console.log('\n== 7. 显式停止后 → 拒绝启动 ==')
await t('disabled 存在时 ensureWorker 抛错且不 spawn', async () => {
  await stopAll()
  rm(READY); rm(LOADING); rm(LOCK)
  fs.writeFileSync(DISABLED, String(Date.now()), 'utf-8')
  const before = spawnCount()
  let err = null
  try { await core.ensureWorker() } catch (e) { err = e }
  assert(err && /显式停止/.test(err.message), `期望"显式停止"报错，实际: ${err && err.message}`)
  assert(spawnCount() === before, '停止状态下仍然启动了 worker')
  rm(DISABLED)
})

console.log('\n== 8. worker 死亡后端口必须释放（否则会永久卡死无法启动）==')
await t('杀进程后端口释放、能重新拉起', async () => {
  await stopAll()
  rm(READY); rm(LOADING); rm(LOCK)
  await core.ensureWorker()
  const info = JSON.parse(fs.readFileSync(READY, 'utf-8'))
  try { process.kill(info.pid) } catch { /* ignore */ }
  let released = false
  for (let i = 0; i < 40; i++) {
    if (!(await core.singletonPortHeld())) { released = true; break }
    await sleep(250)
  }
  assert(released, 'worker 已死但单例端口仍被占用')
  rm(READY); rm(LOADING)
  const before = spawnCount()
  await core.ensureWorker()
  assert(spawnCount() === before + 1, '端口释放后未能重新拉起')
})

console.log('\n== 9. 真 worker 本体的单例（只调 acquire_singleton，不加载模型）==')
await t('两个真 worker 进程同时抢端口 → 第二个必须拒绝退出', async () => {
  const scripts = path.join(SKILL, 'scripts')
  const port = await freePort()
  const code = (extra) =>
    `import sys,time; sys.path.insert(0, r'${scripts}'); import direct_tts_worker as w; w.acquire_singleton(); print('ACQUIRED', flush=True)${extra}`
  const env = { ...process.env, TTS_DIRECT_DIR: TMP, TTS_SINGLETON_PORT: String(port), TTS_LOG_FILE: path.join(TMP, 'worker.log') }
  // A 先抢到并持有 4 秒
  const a = spawn(BASE_PYTHON, ['-c', code('; time.sleep(4)')], { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
  let aOut = ''
  a.stdout.on('data', (d) => { aOut += String(d) })
  const t0 = Date.now()
  while (Date.now() - t0 < 15000 && !aOut.includes('ACQUIRED')) await sleep(150)
  assert(aOut.includes('ACQUIRED'), `A 没能抢到端口：${aOut}`)
  // B 在 A 持有期间抢 → 必须 exit 9（而不是也去加载模型）
  const b = spawn(BASE_PYTHON, ['-c', code('')], { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
  const bCode = await new Promise((r) => b.on('exit', (c) => r(c)))
  assert(bCode === 9, `B 的退出码应为 9（拒绝启动），实际 ${bCode}`)
  const wlog = fs.readFileSync(path.join(TMP, 'worker.log'), 'utf-8')
  assert(/单例端口 .*已被占用/.test(wlog), 'worker.log 里没有记录拒绝原因')
  try { a.kill() } catch { /* ignore */ }
  for (let i = 0; i < 40; i++) {
    if (!(await core.singletonPortHeld(port))) break
    await sleep(250)
  }
})

await stopAll()
console.log(`\n结果：${pass} 通过 / ${fail} 失败`)
console.log(`（临时目录保留供排查: ${TMP}）`)
process.exit(fail ? 1 : 0)
