import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import {getConfig} from './config.mjs';
const script=fileURLToPath(new URL('./credential_store.py',import.meta.url));
export function getCredential(id) {
 const root=getConfig('paths.credentials-home',{fallback:null}) || path.join(os.homedir(),'.agents','local','credentials');
 if (!fs.existsSync(path.join(root,'vault.dpapi'))) return '';
 // 先看本机配置指定的解释器，再退回 DSH 内置运行时，最后用 PATH 里的 python。
 // 内置路径按平台拼后缀——写死 python.exe 在 macOS/Linux 上永远命中不了。
 const configured=getConfig('tools.python',{fallback:null});
 const isWin=process.platform==='win32';
 const bundled=path.join(os.homedir(),'.dsh','dsh-runtimes','dsh-primary-runtime','dependencies','python',
   isWin?'python.exe':path.join('bin','python3'));
 const python=process.env.AGENT_PYTHON || configured || (fs.existsSync(bundled)?bundled:(isWin?'python':'python3'));
 return execFileSync(python,[script,'get',id],{encoding:'utf8',windowsHide:true,stdio:['ignore','pipe','pipe'],env:{...process.env,PYTHONIOENCODING:'utf-8'}});
}
