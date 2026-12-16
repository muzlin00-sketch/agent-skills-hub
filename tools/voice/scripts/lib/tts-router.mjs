// Shared TTS routing: 已配置的远程推理节点优先；探活失败且允许回退时走本机。
// 环境依赖：可选远程推理节点（换环境即失效；本机不依赖此项也可运行）
import fs from 'node:fs';
import path from 'node:path';
import * as local from './direct-tts-core.mjs';
import {remoteStatus,generateRemote} from './remote-tts-core.mjs';
import {getConfig} from '../../../../tools/lib/config.mjs';

export function selectedBackend(options={}) {
  const backend=options.backend||getConfig('runtime.tts-backend',{fallback:'auto'})||'auto';
  if(!['auto','remote','local'].includes(backend))throw new Error('TTS backend must be auto, remote or local');
  return backend;
}
// 已配置的远程推理节点：默认优先使用；探活失败且允许回退时走本机。
export function remoteEnabled(options={}) {
  const value=options.remote ?? getConfig('runtime.tts-remote-enabled',{fallback:null});
  return value===true||['1','true','yes','remote'].includes(String(value).toLowerCase());
}
export function createRouter(localCore=local,remoteCore={remoteStatus,generateRemote}) {
  async function choose(options={}) {
    const backend=selectedBackend(options);
    if(backend==='local')return 'local';
    // auto = 远程推理节点优先；不可达且允许回退时走本机（--backend local 可强制本机）。
    const status=await remoteCore.remoteStatus(options);
    if(status.ok)return 'remote';
    if(backend==='remote'||!status.safeToFallback){
      const error=new Error(`远端 TTS 不可用：${status.error||'unknown'}；可用 --backend local 显式选择本机`);
      error.remoteSubmitted=false;throw error;
    }
    console.error(`远端 TTS 探活失败，尚未提交任务；回退本机：${status.error||'unreachable'}`);
    return 'local';
  }
  async function prepareLocal(options={}) {
    if(options.noAutoStart){
      if(!localCore.workerStatus().ready)throw new Error('本机 worker 未就绪，--no-autostart 禁止自动启动');
    } else await localCore.ensureWorker();
  }
  async function ensureTts(options={}) {
    const backend=await choose(options);
    if(backend==='local')await prepareLocal(options);
    return {backend};
  }
  async function generate(job) {
    if(!job||typeof job.out!=='string'||!job.out||typeof job.text!=='string'||!job.text.trim())throw new Error('TTS job requires out and nonempty text');
    const out=path.resolve(job.out);
    if(!job.force&&fs.existsSync(out))return {outPath:out,bytes:fs.statSync(out).size,wallMs:0,skipped:true,backend:'existing'};
    const backend=await choose(job);
    if(backend==='remote'){
      const {backend:requested,force,noAutoStart,remote,...remoteJob}=job;
      return {...await remoteCore.generateRemote({...remoteJob,out}),backend:'remote'};
    }
    await prepareLocal(job);
    return {...await localCore.generate({...job,out}),backend:'local'};
  }
  async function ttsStatus(options={}) {
    const backend=selectedBackend(options);
    const probeRemote=backend!=='local';
    return {backend,
      remote:probeRemote?await remoteCore.remoteStatus(options):{skipped:true,reason:'--backend local 强制本机；auto/remote 会探测远程推理节点'},
      local:localCore.workerStatus()};
  }
  return {ensureTts,generate,ttsStatus};
}
export const {ensureTts,generate,ttsStatus}=createRouter();
