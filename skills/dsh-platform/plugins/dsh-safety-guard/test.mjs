import assert from 'node:assert/strict'
import { createSafetyGuard } from './lib/index.js'

const posixGuard = createSafetyGuard({
  homeDir: '/mock/home/dev',
  getCwd: () => '/mock/home/dev/repos/demo'
})

// 1. POSIX 敏感凭据拦截
assert.match(posixGuard({ name: 'read', arguments: { file_path: '~/.ssh/id_ed25519' } }), /safety-guard/)
assert.match(posixGuard({ name: 'read', arguments: { file_path: '/mock/home/dev/.dsh/.credentials.yaml' } }), /safety-guard/)
assert.match(posixGuard({ name: 'read', arguments: { file_path: '~/.agents/local/credentials/vault.enc' } }), /safety-guard/)
assert.match(posixGuard({ name: 'write', arguments: { file_path: '~/.ssh/authorized_keys', content: 'x' } }), /safety-guard/)
assert.match(posixGuard({ name: 'edit', arguments: { file_path: '.git/hooks/pre-commit', old_string: 'a', new_string: 'b' } }), /safety-guard/)
assert.match(
  posixGuard({
    name: 'apply_patch',
    arguments: { input: '*** Begin Patch\n*** Update File: ~/.aws/config\n@@\n-a\n+b\n*** End Patch' }
  }),
  /safety-guard/
)

// 2. 正常文件读写放行
assert.equal(posixGuard({ name: 'read', arguments: { file_path: 'src/index.ts' } }), undefined)
assert.equal(posixGuard({ name: 'read', arguments: { file_path: '.git/config' } }), undefined)
assert.equal(posixGuard({ name: 'write', arguments: { file_path: 'src/app.ts', content: 'ok' } }), undefined)

// 3. 破坏性 Git / rm 拦截
assert.match(posixGuard({ name: 'bash', arguments: { command: 'git reset --hard HEAD~1' } }), /git reset --hard/)
assert.match(posixGuard({ name: 'bash', arguments: { command: 'cd /tmp && git -C /mock/home/dev/repos/demo clean -xfd' } }), /git clean/)
assert.match(posixGuard({ name: 'bash', arguments: { command: 'git checkout -- .' } }), /git checkout/)
assert.match(posixGuard({ name: 'bash', arguments: { command: 'git restore .' } }), /git restore/)
assert.match(posixGuard({ name: 'bash', arguments: { command: 'bash -lc "rm -rf /mock/home/dev"' } }), /递归删除/)

// 4. 引号中的文档文本、dry-run、暂存区操作正常放行（零误伤）
assert.equal(posixGuard({ name: 'bash', arguments: { command: 'grep "git reset --hard" AGENTS.md' } }), undefined)
assert.equal(posixGuard({ name: 'bash', arguments: { command: 'git commit -m "ban git reset --hard and git clean -fd"' } }), undefined)
assert.equal(posixGuard({ name: 'bash', arguments: { command: 'git clean -nd' } }), undefined)
assert.equal(posixGuard({ name: 'bash', arguments: { command: 'git restore --staged .' } }), undefined)
assert.equal(posixGuard({ name: 'bash', arguments: { command: 'rm -rf /tmp/dsh-guard-test-dir' } }), undefined)

// 5. Windows 盘符、凭据与 pwsh 高危命令拦截
const winGuard = createSafetyGuard({
  homeDir: 'D:\\Users\\dev',
  getCwd: () => 'D:\\Work\\demo'
})
assert.match(winGuard({ name: 'read', arguments: { file_path: 'D:\\Users\\dev\\.dsh\\.credentials.yaml' } }), /safety-guard/)
assert.match(winGuard({ name: 'pwsh', arguments: { command: 'git.exe reset --hard' } }), /git reset --hard/)
assert.match(winGuard({ name: 'pwsh', arguments: { command: 'Remove-Item -LiteralPath D:\\Work\\demo -Recurse -Force' } }), /递归删除/)
assert.match(winGuard({ name: 'pwsh', arguments: { command: 'Remove-Item D:\\ -Recurse -Force' } }), /高危递归删除|递归删除/)
assert.equal(winGuard({ name: 'pwsh', arguments: { command: 'Remove-Item -LiteralPath D:\\Work\\demo\\dist -Recurse -Force' } }), undefined)
assert.equal(winGuard({ name: 'pwsh', arguments: { command: 'Remove-Item -LiteralPath D:\\Work\\demo -Recurse -WhatIf' } }), undefined)

console.log('dsh-safety-guard: ALL 25 ASSERTIONS PASSED')
