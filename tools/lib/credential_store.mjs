import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import {getConfig} from './config.mjs';

// 本机凭据仓：vault.dpapi（git 外），结构为 {version, entries}。
// Windows 走当前用户 DPAPI（经 PowerShell 调 System.Security.Cryptography.ProtectedData，免 entropy，
// 与旧 Python 实现双向互读）；其他平台走 credential_store.py 的 Python 路径。
// 不再依赖 PATH 上名为 python 的命令（开发主机没有），Windows 分支因此绕开 Python。
const script=fileURLToPath(new URL('./credential_store.py',import.meta.url));

function isWindows() {
  return process.platform === 'win32';
}

function credentialRoot() {
  const root = getConfig('paths.credentials-home', {fallback: null}) || path.join(os.homedir(), '.agents', 'local', 'credentials');
  return path.resolve(root);
}
function vaultFile() { return path.join(credentialRoot(), 'vault.dpapi'); }
function metadataFile() { return path.join(credentialRoot(), 'registry.json'); }

// ---------------------------------------------------------------- Windows：原生 DPAPI

/** 优先 pwsh 7（仓库规范），没有时退回系统自带的 Windows PowerShell 5.1。 */
function resolvePowershell() {
  const configured = getConfig('tools.pwsh', {fallback: null});
  const candidates = [];
  if (configured) candidates.push(configured);
  for (const name of ['pwsh', 'powershell']) {
    for (const ext of ['exe', 'cmd']) {
      const found = lookupOnPath(`${name}.${ext}`);
      if (found) candidates.push(found);
    }
  }
  const msi = process.env.ProgramFiles ? path.join(process.env.ProgramFiles, 'PowerShell', '7', 'pwsh.exe') : '';
  if (msi && fs.existsSync(msi)) candidates.push(msi);
  const sys = process.env.SystemRoot ? path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe') : '';
  if (sys && fs.existsSync(sys)) candidates.push(sys);
  return candidates.find((p) => fs.existsSync(p)) || null;
}

function lookupOnPath(exeName) {
  const dirs = String(process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    const candidate = path.join(dir, exeName);
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

/**
 * 调 PowerShell 执行 ProtectedData 加/解密。明文与密文都以 base64 通过 stdin 传入/传出，
 * 不拼进命令行，避免引号、换行与转义问题。
 * mode: 'protect' | 'unprotect'
 * 返回 Buffer（protect 为密文，unprotect 为明文）。
 */
function dpapiTransform(mode, input) {
  if (!isWindows()) throw new Error('Windows DPAPI 凭据库仅支持 Windows（当前平台：' + process.platform + '）');
  const ps = resolvePowershell();
  if (!ps) throw new Error('找不到 PowerShell（pwsh / powershell）——DPAPI 凭据库无法读写');
  const psScript = [
    `Add-Type -AssemblyName System.Security`,
    `$scope = [System.Security.Cryptography.DataProtectionScope]::CurrentUser`,
    `$b64 = [Console]::In.ReadToEnd().Trim()`,
    `if (-not $b64) { throw 'empty input' }`,
    `$bytes = [Convert]::FromBase64String($b64)`,
    mode === 'protect'
      ? `$out = [System.Security.Cryptography.ProtectedData]::Protect($bytes, $null, $scope)`
      : `$out = [System.Security.Cryptography.ProtectedData]::Unprotect($bytes, $null, $scope)`,
    `[Console]::Out.Write([Convert]::ToBase64String($out))`,
  ].join('\n');
  const encoded = Buffer.from(psScript, 'utf16le').toString('base64');
  let stdout;
  try {
    stdout = execFileSync(ps, ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
      input: `${input.toString('base64')}\n`,
      encoding: 'utf8',
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  } catch (e) {
    // 只透出错误类别/退出码，绝不把明文或密文带进错误消息。
    throw new Error(`DPAPI ${mode} 失败（${ps}）：${(e.stderr || e.message || '').toString().split(/\r?\n/)[0].trim()}`);
  }
  return Buffer.from(String(stdout).trim(), 'base64');
}

function dpapiLoadVault() {
  const file = vaultFile();
  if (!fs.existsSync(file)) return {version: 1, entries: {}};
  const raw = dpapiTransform('unprotect', fs.readFileSync(file));
  const vault = JSON.parse(raw.toString('utf8'));
  if (!vault || typeof vault !== 'object' || typeof vault.entries !== 'object' || vault.entries === null) {
    throw new Error('凭据库内容格式无效（缺少 entries）');
  }
  return vault;
}

function dpapiRegistryMeta() {
  try {
    const meta = JSON.parse(fs.readFileSync(metadataFile(), 'utf8'));
    return new Map((meta.entries || []).filter((e) => e && e.id).map((e) => [e.id, e]));
  } catch {
    return new Map();
  }
}

function dpapiSaveVault(vault) {
  const root = credentialRoot();
  fs.mkdirSync(root, {recursive: true});
  // 先写到同目录临时文件，再原子替换，避免写到一半损坏现有凭据库。
  const payload = dpapiTransform('protect', Buffer.from(JSON.stringify(vault), 'utf8'));
  const tmp = path.join(root, `vault.dpapi.${process.pid}.${Date.now()}.tmp`);
  try {
    fs.writeFileSync(tmp, payload, {mode: 0o600});
    fs.renameSync(tmp, vaultFile());
  } finally {
    if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
  }
  // 元数据（registry.json）与 Python 实现保持同一投影：不落任何密钥值。
  const old = dpapiRegistryMeta();
  const entries = [];
  for (const [id, e] of Object.entries(vault.entries)) {
    const row = {id, ...e};
    delete row.value;
    const prev = old.get(id) || {};
    if (prev.env) row.env = prev.env;
    if (!row.purpose && prev.purpose) row.purpose = prev.purpose;
    entries.push(row);
  }
  fs.writeFileSync(metadataFile(), JSON.stringify({version: 1, entries}, null, 2), 'utf8');
}

// ---------------------------------------------------------------- 非 Windows：Python 路径

export function resolveVaultPython(){
 const configured=getConfig('tools.python',{fallback:null});
 const isWin=process.platform==='win32';
 const dshHome=getConfig('paths.dsh-home',{fallback:null}) || path.join(os.homedir(),'.dsh');
 const bundled=path.join(dshHome,'dsh-runtimes','dsh-primary-runtime','dependencies','python',
   isWin?'python.exe':path.join('bin','python3'));
 return process.env.AGENT_PYTHON || configured || (fs.existsSync(bundled)?bundled:(isWin?'python':'python3'));
}

function pythonGetCredential(id) {
  const python=resolveVaultPython();
  return execFileSync(python,[script,'get',id],{encoding:'utf8',windowsHide:true,stdio:['ignore','pipe','pipe'],env:{...process.env,PYTHONIOENCODING:'utf-8'}});
}

function pythonSetCredential(id, value, source) {
  const python=resolveVaultPython();
  return execFileSync(python,[script,'set',id,'--source',source],{input:String(value).trim(),encoding:'utf8',windowsHide:true,stdio:['pipe','pipe','pipe'],env:{...process.env,PYTHONIOENCODING:'utf-8'}});
}

// ---------------------------------------------------------------- 公共 API

/** 读取单个凭据；vault 不存在或未命中时返回空串（与其他调用方约定一致）。 */
export function getCredential(id) {
  const file = vaultFile();
  if (!fs.existsSync(file)) return '';
  if (isWindows()) {
    const vault = dpapiLoadVault();
    return String(vault.entries[id]?.value ?? '');
  }
  return pythonGetCredential(id);
}

/** 写入/更新单个凭据；null、空串或纯空白内容抛出「凭据内容不能为空」。 */
export function setCredential(id, value, source = 'cli') {
  if (!value || !String(value).trim()) throw new Error('凭据内容不能为空');
  if (isWindows()) {
    const vault = fs.existsSync(vaultFile()) ? dpapiLoadVault() : {version: 1, entries: {}};
    vault.entries[id] = {value: String(value).trim(), source, purpose: '', kind: 'secret'};
    dpapiSaveVault(vault);
    return 'stored';
  }
  return pythonSetCredential(id, value, source);
}
