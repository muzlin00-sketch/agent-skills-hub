#!/usr/bin/env node
// GitHub token 解析器（供各 agent / 技能引用，密钥本身不落任何 git 仓库）
//
// 解析顺序：环境变量 GH_TOKEN > GITHUB_TOKEN > 统一 vault github/token > DSH 凭据服务 refs.GH_TOKEN > 兜底文件 <DSH_HOME>/gh-token.txt
//
// 用法:
//   node gh_token.mjs            # 打印 token（给管道/命令替换用）
//   node gh_token.mjs --mask     # 只打印掩码（写日志/汇报时用）
//   node gh_token.mjs --check    # 用 gh api user 验证并打印账号名
//   node gh_token.mjs --where    # 只告诉来源，不打印密钥
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { getCredential } from '../../../tools/lib/credential_store.mjs'
import { getConfig } from '../../../tools/lib/config.mjs'

const mode = process.argv[2] || ''
const DSH_HOME = getConfig('paths.dsh-home', { fallback: null }) || path.join(os.homedir(), '.dsh')
const CRED = path.join(DSH_HOME, '.credentials.yaml')
const FALLBACK = path.join(DSH_HOME, 'gh-token.txt')

/** 极简解析 .credentials.yaml 的 refs: 段（不引入 YAML 依赖） */
function fromCredService() {
  if (!fs.existsSync(CRED)) return null
  let inRefs = false
  const refs = {}
  for (const line of fs.readFileSync(CRED, 'utf8').split(/\r?\n/)) {
    if (/^refs:\s*$/.test(line)) { inRefs = true; continue }
    if (inRefs && /^\S/.test(line)) break            // refs 段结束
    const m = inRefs && line.match(/^\s+([A-Za-z0-9_.-]+):\s*(\S+)\s*$/)
    if (m) refs[m[1]] = m[2]
  }
  return refs.GH_TOKEN || refs.GITHUB_TOKEN || null
}

function fromFallbackFile() {
  if (!fs.existsSync(FALLBACK)) return null
  const t = fs.readFileSync(FALLBACK, 'utf8').trim()
  return t || null
}

function resolve() {
  if (process.env.GH_TOKEN) return { token: process.env.GH_TOKEN, from: '环境变量 GH_TOKEN' }
  if (process.env.GITHUB_TOKEN) return { token: process.env.GITHUB_TOKEN, from: '环境变量 GITHUB_TOKEN' }
  const vaultToken = getCredential('github/token')
  if (vaultToken) return { token: vaultToken, from: '统一 vault github/token' }
  const c = fromCredService()
  if (c) return { token: c, from: `凭据服务 ${CRED} → refs.GH_TOKEN` }
  const f = fromFallbackFile()
  if (f) return { token: f, from: `兜底文件 ${FALLBACK}` }
  return null
}

const mask = (t) => t.slice(0, 7) + '…' + t.slice(-4)

const got = resolve()
if (!got) {
  console.error('未找到 GitHub token。请任选其一：\n' +
    `  1) 写进 ${CRED} 的 refs 段（键名 GH_TOKEN）\n` +
    `  2) 写进 ${FALLBACK}（一行纯 token）\n` +
    '  3) 设置环境变量 GH_TOKEN')
  process.exit(2)
}

if (mode === '--where') {
  console.log(`来源：${got.from}`)
} else if (mode === '--mask') {
  console.log(mask(got.token))
} else if (mode === '--check') {
  const r = spawnSync('gh', ['api', 'user', '--jq', '.login'], {
    stdio: 'inherit', env: { ...process.env, GH_TOKEN: got.token, GIT_TERMINAL_PROMPT: '0' },
  })
  if (r.status !== 0) { console.error(`\ngh 校验失败（退出码 ${r.status}）：token 过期 / 权限不足 / 网络不通`); process.exit(1) }
} else {
  process.stdout.write(got.token)
}
