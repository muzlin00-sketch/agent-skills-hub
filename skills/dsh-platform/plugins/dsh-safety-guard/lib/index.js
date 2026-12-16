import os from 'node:os'
import path from 'node:path'

export const name = 'safety-guard'
export const inject = ['tools']

function pickPathImpl(sampleA, sampleB) {
  const combined = `${sampleA || ''} ${sampleB || ''}`
  return /^[A-Za-z]:[\\/]/.test(combined.trim()) || /^[A-Za-z]:[\\/]/.test(String(sampleB || '').trim())
    ? path.win32
    : path
}

function normCompare(p, pathImpl) {
  if (!p) return ''
  const normalized = pathImpl.normalize(p)
  return pathImpl === path.win32 ? normalized.toLowerCase() : normalized
}

function expandHome(rawPath, homeDir, pathImpl) {
  const s = String(rawPath || '').trim()
  if (!s) return ''
  if (
    s === '~' ||
    s === '$HOME' ||
    s === '${HOME}' ||
    /^(\$env:USERPROFILE|%USERPROFILE%)$/i.test(s)
  ) {
    return homeDir
  }
  if (s.startsWith('~/') || s.startsWith('~\\')) {
    return pathImpl.join(homeDir, s.slice(2))
  }
  const envHomePrefix = /^(?:\$HOME|\$\{HOME\}|\$env:USERPROFILE|%USERPROFILE%)[\\/](.*)$/i.exec(s)
  if (envHomePrefix) {
    return pathImpl.join(homeDir, envHomePrefix[1])
  }
  return s
}

function resolveCandidate(rawPath, cwd, homeDir, pathImpl) {
  const expanded = expandHome(rawPath, homeDir, pathImpl)
  if (!expanded) return ''
  return pathImpl.resolve(cwd, expanded)
}

function isInside(target, dir, pathImpl) {
  const t = normCompare(target, pathImpl)
  const d = normCompare(dir, pathImpl)
  if (!t || !d) return false
  const rel = pathImpl.relative(d, t)
  return rel === '' || (!rel.startsWith('..') && !pathImpl.isAbsolute(rel))
}

function isDriveOrFsRoot(resolved, pathImpl) {
  if (!resolved) return false
  const root = pathImpl.parse(resolved).root
  return Boolean(root) && normCompare(resolved, pathImpl) === normCompare(root, pathImpl)
}

function extractPatchTargets(patchText) {
  const targets = []
  const lines = String(patchText || '').split(/\r?\n/)
  for (const line of lines) {
    const m = /^\*\*\*\s+(?:Add File|Update File|Delete File|Move to):\s+(.+)$/.exec(line)
    if (m && m[1]) targets.push(m[1].trim())
  }
  return targets
}

/**
 * 轻量词法切分：只在未引号包裹的命令边界切分，避免把 grep 或 git commit -m 引号里的说明文本误判为真实命令。
 */
export function extractShellCommands(script, depth = 0, shell = 'posix') {
  if (depth > 3 || typeof script !== 'string' || !script.trim()) return []
  const isPwsh = shell === 'pwsh'
  const commands = []
  let current = []
  let token = ''
  let quote = null
  const pushToken = () => {
    if (token.length > 0) {
      current.push(token)
      token = ''
    }
  }
  const flushCmd = () => {
    pushToken()
    if (current.length > 0) {
      commands.push(current)
      current = []
    }
  }

  for (let i = 0; i < script.length; i++) {
    const ch = script[i]
    if (quote === "'") {
      if (ch === "'") quote = null
      else token += ch
      continue
    }
    if (quote === '"') {
      if (isPwsh && ch === '`' && i + 1 < script.length) {
        token += script[++i]
        continue
      }
      if (!isPwsh && ch === '\\' && i + 1 < script.length) {
        const next = script[i + 1]
        if (next === '"' || next === '\\' || next === '$' || next === '`') {
          token += next
          i++
          continue
        }
      }
      if (ch === '"') {
        quote = null
        continue
      }
      if (ch === '$' && script[i + 1] === '(') {
        const subStart = i + 2
        let paren = 1
        let j = subStart
        while (j < script.length && paren > 0) {
          if (script[j] === '(') paren++
          else if (script[j] === ')') paren--
          j++
        }
        commands.push(...extractShellCommands(script.slice(subStart, Math.max(subStart, j - 1)), depth + 1, shell))
        i = j - 1
        continue
      }
      token += ch
      continue
    }

    if (isPwsh && ch === '`' && i + 1 < script.length) {
      token += script[++i]
      continue
    }
    if (!isPwsh && ch === '\\' && i + 1 < script.length) {
      const next = script[i + 1]
      if (/\s|[;'"|&()$#\\]/.test(next)) {
        token += next
        i++
        continue
      }
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      continue
    }
    if (ch === '#') {
      if (token.length === 0) {
        while (i < script.length && script[i] !== '\n') i++
        flushCmd()
        continue
      }
    }
    if (ch === '$' && script[i + 1] === '(') {
      const subStart = i + 2
      let paren = 1
      let j = subStart
      while (j < script.length && paren > 0) {
        if (script[j] === '(') paren++
        else if (script[j] === ')') paren--
        j++
      }
      commands.push(...extractShellCommands(script.slice(subStart, Math.max(subStart, j - 1)), depth + 1, shell))
      i = j - 1
      continue
    }
    if (ch === ';' || ch === '\n' || ch === '|' || ch === '&' || ch === '(' || ch === ')') {
      flushCmd()
      continue
    }
    if (/\s/.test(ch)) {
      pushToken()
      continue
    }
    token += ch
  }
  flushCmd()

  const expanded = []
  for (const rawTokens of commands) {
    let idx = 0
    while (idx < rawTokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(rawTokens[idx])) idx++
    while (idx < rawTokens.length && (rawTokens[idx] === 'sudo' || rawTokens[idx] === 'command' || rawTokens[idx] === 'env')) {
      idx++
      while (idx < rawTokens.length && (rawTokens[idx].startsWith('-') || /^[A-Za-z_][A-Za-z0-9_]*=/.test(rawTokens[idx]))) idx++
    }
    const tokens = rawTokens.slice(idx)
    if (tokens.length === 0) continue
    expanded.push(tokens)
    const bin = tokens[0].split(/[\\/]/).pop().replace(/\.exe$/i, '').toLowerCase()
    if (bin === 'sh' || bin === 'bash' || bin === 'zsh') {
      for (let k = 1; k < tokens.length - 1; k++) {
        if (tokens[k] === '-c' || (tokens[k].startsWith('-') && !tokens[k].startsWith('--') && tokens[k].includes('c'))) {
          expanded.push(...extractShellCommands(tokens[k + 1], depth + 1, 'posix'))
          break
        }
      }
    } else if (bin === 'pwsh' || bin === 'powershell') {
      for (let k = 1; k < tokens.length - 1; k++) {
        if (/^-(?:c|command)$/i.test(tokens[k])) {
          expanded.push(...extractShellCommands(tokens[k + 1], depth + 1, 'pwsh'))
          break
        }
      }
    }
  }
  return expanded
}

function checkSensitivePath(absPath, mode, homeDir, pathImpl) {
  if (!absPath) return undefined
  const sshDir = pathImpl.join(homeDir, '.ssh')
  const gnupgDir = pathImpl.join(homeDir, '.gnupg')
  const awsDir = pathImpl.join(homeDir, '.aws')
  const localCredsDir = pathImpl.join(homeDir, '.agents', 'local', 'credentials')
  const dshCreds = normCompare(pathImpl.join(homeDir, '.dsh', '.credentials.yaml'), pathImpl)
  const codexAuth = normCompare(pathImpl.join(homeDir, '.codex', 'auth.json'), pathImpl)
  const gitCreds = normCompare(pathImpl.join(homeDir, '.git-credentials'), pathImpl)
  const netrc = normCompare(pathImpl.join(homeDir, '.netrc'), pathImpl)
  const awsCreds = normCompare(pathImpl.join(awsDir, 'credentials'), pathImpl)

  const targetNorm = normCompare(absPath, pathImpl)
  const base = pathImpl.basename(absPath)
  const alwaysSecret =
    targetNorm === dshCreds ||
    targetNorm === codexAuth ||
    targetNorm === gitCreds ||
    targetNorm === netrc ||
    targetNorm === awsCreds ||
    isInside(absPath, gnupgDir, pathImpl) ||
    isInside(absPath, localCredsDir, pathImpl) ||
    (isInside(absPath, sshDir, pathImpl) && (/^id_/i.test(base) || /\.(?:pem|key)$/i.test(base)))

  if (alwaysSecret) {
    return `[safety-guard] 已拦截对高危凭据文件的访问 (${mode}): ${absPath}`
  }

  if (mode === 'write') {
    if (isInside(absPath, sshDir, pathImpl) || isInside(absPath, awsDir, pathImpl)) {
      return `[safety-guard] 已拦截对敏感安全目录的写入修改: ${absPath}`
    }
    if (/(?:^|[\\/])\.git[\\/](?:config|hooks(?:[\\/]|$))/i.test(absPath)) {
      return `[safety-guard] 已拦截直接改写 Git 元配置或 hooks (${absPath})；确需调整请向用户说明`
    }
  }
  return undefined
}

function checkGitTokens(tokens) {
  let i = 1
  while (i < tokens.length) {
    const t = tokens[i]
    if (t === '-C' || t === '-c' || t === '--git-dir' || t === '--work-tree') {
      i += 2
      continue
    }
    if (t.startsWith('-')) {
      i++
      continue
    }
    break
  }
  const sub = tokens[i]
  const rest = tokens.slice(i + 1)
  if (sub === 'reset' && rest.includes('--hard')) {
    return '[safety-guard] 已拦截 `git reset --hard`（会无条件抹掉工作区未提交改动）；请改用非破坏性方式或向用户确认'
  }
  if (sub === 'clean') {
    const hasDryRun = rest.some((a) => a === '-n' || a === '--dry-run' || (/^-[a-zA-Z]+$/.test(a) && a.includes('n')))
    const hasForce = rest.some((a) => a === '--force' || (/^-[a-zA-Z]+$/.test(a) && a.includes('f')))
    if (hasForce && !hasDryRun) {
      return '[safety-guard] 已拦截 `git clean -f`（会永久删除未跟踪文件）；请先用 `git clean -nd` 预览或显式指定已核对目标'
    }
  }
  if (sub === 'checkout') {
    const dd = rest.indexOf('--')
    if (dd !== -1 && rest.slice(dd + 1).includes('.')) {
      return '[safety-guard] 已拦截 `git checkout -- .`（会整仓丢弃工作区改动）'
    }
  }
  if (sub === 'restore') {
    const stagedOnly = rest.includes('--staged') && !rest.includes('--worktree') && !rest.some((a) => /^-[a-zA-Z]*W/.test(a))
    if (!stagedOnly && rest.includes('.')) {
      return '[safety-guard] 已拦截整仓 `git restore .`（会丢弃工作区全部未暂存修改）'
    }
  }
  return undefined
}

function isHighRiskDeleteTarget(raw, cwd, homeDir, pathImpl) {
  const trimmed = String(raw || '').trim()
  if (!trimmed) return undefined
  const stripped = trimmed.replace(/[\\/]+$/, '') || trimmed[0]
  if (
    stripped === '/' ||
    stripped === '\\' ||
    stripped === '/*' ||
    stripped === '\\*' ||
    stripped === '*' ||
    stripped === '~' ||
    stripped === '$HOME' ||
    stripped === '${HOME}' ||
    /^(\$env:USERPROFILE|%USERPROFILE%)$/i.test(stripped) ||
    stripped === '..' ||
    /^[A-Za-z]:(?:[\\/]\*)?$/.test(stripped)
  ) {
    return `[safety-guard] 已拦截高危递归删除目标: ${raw}`
  }
  const resolved = resolveCandidate(trimmed, cwd, homeDir, pathImpl)
  const usersDir = pathImpl.dirname(homeDir)
  const resNorm = normCompare(resolved, pathImpl)
  if (
    isDriveOrFsRoot(resolved, pathImpl) ||
    resNorm === normCompare(homeDir, pathImpl) ||
    resNorm === normCompare(usersDir, pathImpl) ||
    resNorm === normCompare(cwd, pathImpl)
  ) {
    return `[safety-guard] 已拦截对根目录/主目录/当前工作区根的递归删除: ${resolved}`
  }
  return undefined
}

function checkRmTokens(tokens, cwd, homeDir, pathImpl) {
  const flags = tokens.slice(1).filter((t) => t.startsWith('-') && t !== '--')
  const hasRecursive = flags.some((f) => f === '--recursive' || (/^-[a-zA-Z]+$/.test(f) && /[rR]/.test(f)))
  if (!hasRecursive) return undefined

  const dd = tokens.indexOf('--')
  const rawTargets = dd !== -1 ? tokens.slice(dd + 1) : tokens.slice(1).filter((t) => !t.startsWith('-'))
  for (const raw of rawTargets) {
    const denial = isHighRiskDeleteTarget(raw, cwd, homeDir, pathImpl)
    if (denial) return denial
  }
  return undefined
}

function checkPwshRemoveTokens(tokens, cwd, homeDir, pathImpl) {
  const hasRecurse = tokens.slice(1).some((t) => /^-(?:r|rec|recurse)(?::\$true)?$/i.test(t))
  const hasWhatIf = tokens.slice(1).some((t) => /^-whatif(?::\$true)?$/i.test(t))
  if (!hasRecurse || hasWhatIf) return undefined

  const rawTargets = []
  for (let i = 1; i < tokens.length; i++) {
    const t = tokens[i]
    if (/^-(?:path|literalpath)$/i.test(t)) {
      if (i + 1 < tokens.length) rawTargets.push(tokens[++i])
      continue
    }
    if (t.startsWith('-')) continue
    rawTargets.push(t)
  }
  for (const raw of rawTargets) {
    for (const part of String(raw).split(',')) {
      const denial = isHighRiskDeleteTarget(part, cwd, homeDir, pathImpl)
      if (denial) return denial
    }
  }
  return undefined
}

export function createSafetyGuard(options = {}) {
  const homeDir = options.homeDir || os.homedir()
  const getCwd = options.getCwd || (() => process.cwd())

  return function safetyGuard(exec) {
    if (!exec || typeof exec.name !== 'string') return undefined
    const args = exec.arguments && typeof exec.arguments === 'object' ? exec.arguments : {}
    const cwd = getCwd(exec) || process.cwd()
    const pathImpl = pickPathImpl(cwd, homeDir)

    if (exec.name === 'read' || exec.name === 'read_image') {
      const target = resolveCandidate(args.file_path ?? args.path, cwd, homeDir, pathImpl)
      return checkSensitivePath(target, 'read', homeDir, pathImpl)
    }

    if (exec.name === 'write' || exec.name === 'edit') {
      const target = resolveCandidate(args.file_path ?? args.path, cwd, homeDir, pathImpl)
      return checkSensitivePath(target, 'write', homeDir, pathImpl)
    }

    if (exec.name === 'apply_patch') {
      const patchText = args.patch ?? args.input ?? ''
      for (const rel of extractPatchTargets(patchText)) {
        const target = resolveCandidate(rel, cwd, homeDir, pathImpl)
        const denial = checkSensitivePath(target, 'write', homeDir, pathImpl)
        if (denial) return denial
      }
      return undefined
    }

    if (exec.name === 'bash' || exec.name === 'pwsh') {
      const cmdCwd = args.workdir ? resolveCandidate(args.workdir, cwd, homeDir, pathImpl) : cwd
      const shellMode = exec.name === 'pwsh' ? 'pwsh' : 'posix'
      const commands = extractShellCommands(String(args.command ?? ''), 0, shellMode)
      for (const tokens of commands) {
        const bin = tokens[0].split(/[\\/]/).pop().replace(/\.exe$/i, '').toLowerCase()
        if (bin === 'git') {
          const denial = checkGitTokens(tokens)
          if (denial) return denial
        } else if (bin === 'rm') {
          const denial = checkRmTokens(tokens, cmdCwd, homeDir, pathImpl)
          if (denial) return denial
        } else if (bin === 'remove-item' || bin === 'ri' || bin === 'rmdir' || bin === 'rd' || bin === 'del' || bin === 'erase') {
          const denial = checkPwshRemoveTokens(tokens, cmdCwd, homeDir, pathImpl)
          if (denial) return denial
        }
      }
    }
    return undefined
  }
}

export function apply(ctx) {
  const guard = createSafetyGuard({
    getCwd(exec) {
      const wd = ctx.get('workingDirectory')
      const session = exec?.agent?.session
      if (wd && session && typeof wd.get === 'function') {
        try {
          return wd.get(session)
        } catch {
          return process.cwd()
        }
      }
      return process.cwd()
    }
  })
  ctx.tools.guard(guard)
}
