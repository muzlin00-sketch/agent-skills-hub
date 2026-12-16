// 角色/情绪 -> 参考音频 解析（共享 tts.mjs / voice.mjs）
import fs from 'fs'
import os from 'os'
import path from 'path'
import { fileURLToPath } from 'url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REFS_FILE = path.join(__dirname, '..', 'refs.json')
// refs.json 是本机私有注册表（不进共享仓库）；共享副本只带同结构的占位模板 refs.example.json。
const REFS_EXAMPLE = path.join(__dirname, '..', 'refs.example.json')
const EMPTY_REFS = () => ({ refs_dir: '', emo_alias: {}, chars: {} })
let refsHintShown = false

function hintOnce(message) {
  if (refsHintShown) return
  refsHintShown = true
  console.error(message)
}

// Allow machine-independent refs paths such as `~/.codex/tmp/tts_refs`.
export function expandHome(p) {
  if (typeof p !== 'string' || !p) return p
  if (p === '~') return os.homedir()
  if (/^~[\\/]/.test(p)) return path.join(os.homedir(), p.slice(2))
  return p
}

// 三级兜底：本机 refs.json → 占位模板 refs.example.json → 空表（附提示）。
// 任何一级缺失都不能让调用方崩掉：--ref 显式路径、chars、asr/analyze 等命令无需注册表也能用。
export function loadRefs() {
  if (fs.existsSync(REFS_FILE)) return JSON.parse(fs.readFileSync(REFS_FILE, 'utf-8'))
  if (fs.existsSync(REFS_EXAMPLE)) {
    hintOnce(
      `提示：未找到本机参考音注册表 ${REFS_FILE}，已改用占位模板 ${REFS_EXAMPLE}（其中角色与路径均为示例值，按角色取参考音会失败）。` +
        `需要按角色取参考音时，把 refs.example.json 复制为 refs.json 并填本机真实值；只有显式 --ref 的用法不受影响。`
    )
    return JSON.parse(fs.readFileSync(REFS_EXAMPLE, 'utf-8'))
  }
  hintOnce(
    `提示：未找到本机参考音注册表 ${REFS_FILE}，也没有模板 ${REFS_EXAMPLE}，参考音注册表按空表处理（显式 --ref 的用法不受影响）。` +
      `需要按角色取参考音时，按 refs.example.json 的结构建立 refs.json 并填本机真实值。`
  )
  return EMPTY_REFS()
}

export function findChar(refs, name) {
  const n = String(name || '').trim()
  if (!n) return null
  if (refs.chars[n]) return { key: n, ...refs.chars[n] }
  const lower = n.toLowerCase()
  for (const [key, c] of Object.entries(refs.chars)) {
    if ((c.aliases || []).includes(lower)) return { key, ...c }
  }
  return null
}

export function resolveEmotionLabel(refs, emo) {
  const e = String(emo || '默认').trim()
  const alias = refs.emo_alias?.[e.toLowerCase()]
  return alias || e
}

export function resolveRef(refs, { char, emo, ref }) {
  if (ref) return path.resolve(expandHome(ref))
  const c = findChar(refs, char)
  if (!c) throw new Error(`未知角色「${char}」，可用角色：${Object.keys(refs.chars).join(' / ')}`)
  const label = resolveEmotionLabel(refs, emo)
  const file = c.refs[label]
  if (!file) {
    throw new Error(
      `角色「${c.key}」没有情绪「${emo}」，可用：${Object.keys(c.refs).join(' / ')}`
    )
  }
  // 允许按角色覆盖参考音目录（c.dir）：跨项目音色（如某挂件项目的角色）参考音不在
  // 技能全局 refs_dir 里，用 c.dir 指向该项目自己的 refs/ 即可，未设则沿用全局 refs_dir。
  const base = expandHome(c.dir || refs.refs_dir)
  if (!base) throw new Error(`角色「${c.key}」缺少参考音目录（refs_dir 或 dir）`)
  return path.resolve(base, file)
}
