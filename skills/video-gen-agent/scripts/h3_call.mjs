#!/usr/bin/env node
// MiniMax H3 快速调用脚本：向本机 ComfyUI 提交 H3 图生视频任务并等待出片。
// 用法：
//   node h3_call.mjs --status                      检查服务是否就绪
//   node h3_call.mjs -i 图片 -p "提示词" [-W 宽] [-H 高] [-L 帧数] [-s 步数] [--seed N]
//   node h3_call.mjs -i 图片 --prompt-file 提示词.txt --prefix video/xxx --json
//   node h3_call.mjs -i 图片 -p "提示词" --mem-chunks 4   # 长/大序列时前馈分块降显存（默认关）
//   node h3_call.mjs -f 完整工作流.json            完全自定义工作流（FL2VA/R2V 等）
// 注意：长提示词务必用 --prompt-file；图片默认放在 ComfyUI input 目录，传绝对路径会自动复制。

import { readFileSync, copyFileSync, existsSync, writeFileSync, mkdirSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { requireToolPath, toolPath } from '../../../tools/lib/tool-paths.mjs';

// 端口从本机配置读 tools.comfyui.port，不写死——改端口只需改配置一处。
// toolPath 在缺值时返回兜底，所以这里传 '8188' 作默认。
const DEFAULT_PORT = Number(toolPath('tools.comfyui.port', '8188')) || 8188;
const DEFAULT_MODEL = 'minimax_h3_fl2va_pruned_int8_convrot.safetensors';
const DEFAULT_ENCODER = 'qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors';
const DEFAULT_VIDEO_VAE = 'minimax_h3_video_vae_int8_convrot.safetensors';
const DEFAULT_AUDIO_VAE = 'minimax_h3_audio_vae_fp32.safetensors';

// 目录一律来自配置键，脚本里不写任何机器的盘符：换机器只改本机配置，不改这里。
// ComfyUI 的 input/output 由根目录 tools.comfyui.root 派生；缺键时 requireToolPath 会抛出带
// 配置键、环境变量名与本机配置路径的引导错，比拿一个猜的路径继续跑更快定位问题。
const comfyDir = (sub) => join(requireToolPath('tools.comfyui.root'), sub);
const outDirOf = () => requireToolPath('outputs.video');

function usage() {
  console.log(`用法:
  node h3_call.mjs --status
  node h3_call.mjs -i <图片> -p "<提示词>" [-W 宽] [-H 高] [-L 帧数] [-s 步数] [--seed N]
  node h3_call.mjs -i <图片> --prompt-file <提示词.txt> [--prefix video/out] [--json]
  node h3_call.mjs -f <完整工作流.json>
选项:
  -i, --image <路径/文件名>   首帧图；绝对路径会自动复制进 input 目录
  -p, --prompt <文本>         内联提示词（短文本用）
      --prompt-file <文件>    从文件读提示词（UTF-8，长文本用）
  -f, --workflow <json>       完整工作流文件（跳过默认构建）
  -W, --width N   -H, --height N   -L, --length N(帧)   -s, --steps N
      --seed N    --sampler <名>   --scheduler <名>
      --model <文件名>  --encoder <文件名>  --vae <文件名>  --audio-vae <文件名>
      --prefix <输出前缀>     如 video/xxx（默认 video/MiniMax_H3_i2v）
      --mem-chunks N         H3 前馈分块数，降峰值显存（默认 0=关；长/大序列建议 4）
      --out-dir <目录>        完成后复制视频到该目录（默认取配置键 outputs.video）
      --port N                默认 ${DEFAULT_PORT}
      --input-dir <目录>      默认取配置键 tools.comfyui.root 下的 input/
      --max-wait 秒           默认 1800
      --json                  结构化输出（stdout 仅 JSON）
  -o <文件>                   把结果信息保存到文件`);
}

function parseArgs(argv) {
  const a = { port: DEFAULT_PORT, width: 416, height: 544, length: 90, steps: 20, memChunks: 0,
              seed: Math.floor(Math.random() * 1e12), sampler: 'res_multistep', scheduler: 'simple',
              model: DEFAULT_MODEL, encoder: DEFAULT_ENCODER, vae: DEFAULT_VIDEO_VAE, audioVae: DEFAULT_AUDIO_VAE,
              prefix: 'video/MiniMax_H3_i2v', maxWait: 1800 };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i], v = argv[i + 1];
    const take = () => (i += 1, v);
    switch (k) {
      case '--status': a.status = true; break;
      case '--json': a.json = true; break;
      case '-i': case '--image': a.image = take(); break;
      case '-p': case '--prompt': a.prompt = take(); break;
      case '--prompt-file': a.promptFile = take(); break;
      case '-f': case '--workflow': a.workflow = take(); break;
      case '-W': case '--width': a.width = parseInt(take()); break;
      case '-H': case '--height': a.height = parseInt(take()); break;
      case '-L': case '--length': a.length = parseInt(take()); break;
      case '-s': case '--steps': a.steps = parseInt(take()); break;
      case '--seed': a.seed = parseInt(take()); break;
      case '--sampler': a.sampler = take(); break;
      case '--scheduler': a.scheduler = take(); break;
      case '--model': a.model = take(); break;
      case '--encoder': a.encoder = take(); break;
      case '--vae': a.vae = take(); break;
      case '--audio-vae': a.audioVae = take(); break;
      case '--prefix': a.prefix = take(); break;
      case '--mem-chunks': a.memChunks = parseInt(take()); break;
      case '--out-dir': a.outDir = take(); break;
      case '--port': a.port = parseInt(take()); break;
      case '--input-dir': a.inputDir = take(); break;
      case '--max-wait': a.maxWait = parseInt(take()); break;
      case '-o': a.outFile = take(); break;
      case '-h': case '--help': a.help = true; break;
      default: console.error(`未知参数: ${k}`); process.exit(1);
    }
  }
  return a;
}

async function api(base, path, opts) {
  const r = await fetch(base + path, opts);
  if (!r.ok) throw new Error(`HTTP ${r.status} ${path}: ${(await r.text()).slice(0, 400)}`);
  return r.json();
}

async function checkStatus(base) {
  try {
    const s = await api(base, '/system_stats');
    const sys = s.system || {};
    const devs = sys.devices || [];
    return {
      ok: true,
      version: sys.comfyui_version || 'unknown',
      devices: devs.length,
      ramFreeGB: sys.ram_free ? Math.round(sys.ram_free / 1024 / 1024 / 1024) : null,
    };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

function buildWorkflow(a, clientId) {
  const n = (id, class_type, inputs) => ({ [id]: { class_type, inputs } });
  // 可选：H3 前馈分块降显存（sol-attn 的 MiniMaxH3ChunkFeedForward，无 Triton 依赖）。
  // 仅在 --mem-chunks>1 时注入；否则 modelSrc 直接指向加载模型，默认链路完全不变。
  const useMemChunks = a.memChunks && a.memChunks > 1;
  const memChunkNode = useMemChunks ? { ...n('66', 'MiniMaxH3ChunkFeedForward', { model: ['6', 0], enabled: true, chunks: a.memChunks, min_tokens: 8192 }) } : {};
  const modelSrc = useMemChunks ? ['66', 0] : ['6', 0];
  return {
    prompt: {
      ...n('1', 'LoadImage', { image: basename(a.image) }),
      ...n('6', 'UNETLoader', { unet_name: a.model, weight_dtype: 'default' }),
      ...memChunkNode,
      ...n('9', 'BasicScheduler', { scheduler: a.scheduler, steps: a.steps, denoise: 1.0, model: modelSrc }),
      ...n('11', 'VAELoader', { vae_name: a.vae }),
      ...n('13', 'CLIPLoader', { clip_name: a.encoder, type: 'minimax', device: 'default' }),
      ...n('15', 'RandomNoise', { noise_seed: a.seed }),
      ...n('16', 'BasicGuider', { model: modelSrc, conditioning: ['104', 0] }),
      ...n('17', 'KSamplerSelect', { sampler_name: a.sampler }),
      ...n('24', 'VAELoader', { vae_name: a.audioVae }),
      ...n('104', 'MiniMaxH3ImageToVideo', {
        clip: ['13', 0], vae: ['11', 0], first_frame: ['1', 0], prompt: a.prompt,
        width: a.width, height: a.height, length: a.length,
      }),
      ...n('14', 'SamplerCustomAdvanced', { noise: ['15', 0], guider: ['16', 0], sampler: ['17', 0], sigmas: ['9', 0], latent_image: ['104', 1] }),
      ...n('10', 'VAEDecode', { samples: ['14', 0], vae: ['11', 0] }),
      ...n('23', 'VAEDecodeAudio', { samples: ['14', 0], vae: ['24', 0] }),
      ...n('91', 'CreateVideo', { images: ['10', 0], audio: ['23', 0], fps: 24 }),
      ...n('92', 'SaveVideo', { video: ['91', 0], filename_prefix: a.prefix, format: 'auto', codec: 'auto' }),
    },
    client_id: clientId,
  };
}

const NODE_LABELS = {
  '104': '条件/潜空间构建', '14': '采样 (DiT)', '10': '视频解码', '23': '音频解码',
  '91': '合成封装', '92': '保存输出', '1': '读图', '6': '加载模型', '13': '文本编码',
};

let activePid = null;
function attachProgress(port, clientId, json) {
  if (typeof WebSocket === 'undefined') return null;
  let ws = null;
  try { ws = new WebSocket(`ws://127.0.0.1:${port}/ws?clientId=${clientId}`); } catch { return null; }
  let lastLine = '';
  ws.onmessage = (ev) => {
    try {
      const msg = JSON.parse(ev.data);
      if (json) return;
      if (msg.data?.prompt_id) activePid = msg.data.prompt_id;
      if (msg.type === 'progress' && activePid) {
        const { value, max } = msg.data;
        const pct = max ? Math.round(value / max * 100) : value;
        const line = `[h3] ${value}/${max} (${pct}%)`;
        if (line !== lastLine) { lastLine = line; process.stderr.write(`\r${line}   `); }
      } else if (msg.type === 'executing' && activePid) {
        const node = msg.data.node;
        if (node) {
          const label = NODE_LABELS[node] || `节点 ${node}`;
          process.stderr.write(`\r[h3] 阶段: ${label}   \n`);
        }
      }
    } catch { /* ignore malformed frames */ }
  };
  ws.onerror = () => {};
  ws.onclose = () => { if (!json && lastLine) process.stderr.write('\n'); };
  return ws;
}

async function main() {
  const a = parseArgs(process.argv.slice(2));
  if (a.help) return usage();
  const base = `http://127.0.0.1:${a.port}`;
  const clientId = `h3-call-${Date.now()}`;

  if (a.status) {
    const st = await checkStatus(base);
    if (a.json) { console.log(JSON.stringify(st)); return; }
    const mem = st.ramFreeGB != null ? `，空闲内存 ${st.ramFreeGB}GB` : '';
    console.log(st.ok ? `ComfyUI 就绪 (${base}) v${st.version}，设备数 ${st.devices}${mem}` : `ComfyUI 未运行：${st.error}\n启动：${toolPath('tools.comfyui.launcher', '(未配置 tools.comfyui.launcher，启动脚本路径写进本机配置)')}`);
    process.exit(st.ok ? 0 : 1);
  }

  let workflow;
  if (a.workflow) {
    workflow = JSON.parse(readFileSync(a.workflow, 'utf8'));
  } else {
    if (!a.image) { console.error('缺少 -i 图片参数'); usage(); process.exit(1); }
    if (!a.prompt && !a.promptFile) { console.error('缺少提示词（-p 或 --prompt-file）'); usage(); process.exit(1); }
    if (a.promptFile) a.prompt = readFileSync(a.promptFile, 'utf8').trim();
    if (!existsSync(a.image)) { console.error(`图片不存在: ${a.image}`); process.exit(1); }
    const inDir = resolve(a.inputDir || comfyDir('input'));
    const abs = resolve(a.image);
    if (!abs.toLowerCase().startsWith(inDir.toLowerCase())) {
      copyFileSync(abs, resolve(inDir, basename(abs)));
      console.error(`[h3] 已复制图片到 input: ${basename(abs)}`);
    }
    workflow = buildWorkflow(a, clientId);
  }

  const t0 = Date.now();
  const ws = attachProgress(a.port, clientId, a.json);
  const submit = await api(base, '/prompt', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(workflow),
  });
  const pid = submit.prompt_id;
  if (!pid) { console.error('提交失败: ' + JSON.stringify(submit).slice(0, 500)); process.exit(1); }
  activePid = pid;
  if (!a.json) console.log(`[h3] 任务已提交: ${pid}（seed=${a.seed ?? 'n/a'} ${a.width}x${a.height} ${a.length}帧 ${a.steps}步）`);

  const deadline = Date.now() + a.maxWait * 1000;
  let last = '';
  while (Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 5000));
    let h;
    try { h = await api(base, `/history/${pid}`); } catch { continue; }
    const entry = h[pid];
    if (!entry) continue;
    const st = entry.status;
    if (st.status_str === 'error') {
      const msgs = (st.messages || []).map(m => Array.isArray(m) ? JSON.stringify(m[1]) : String(m)).join(' | ');
      if (ws) ws.close();
      if (a.json) console.log(JSON.stringify({ status: 'error', prompt_id: pid, error: msgs }));
      else console.error(`[h3] 任务失败: ${msgs}`);
      process.exit(1);
    }
    if (st.completed || st.status_str === 'success') {
      const outputs = [];
      const saved = [];
      const o = entry.outputs || {};
      for (const node of Object.values(o)) for (const arr of Object.values(node)) {
        if (Array.isArray(arr)) for (const f of arr) if (f && f.filename) {
          outputs.push(f.subfolder ? `${f.subfolder}/${f.filename}` : f.filename);
        }
      }
      // ComfyUI 的产物目录只在真的要去复制时读配置：--status / --help 不生成视频，不该因为没配路径而报错。
      const comfyOutputDir = comfyDir('output');
      for (const rel of outputs) {
        const src = resolve(comfyOutputDir, rel);
        if (!existsSync(src)) continue;
        const dstDir = resolve(a.outDir || outDirOf());
        if (!existsSync(dstDir)) mkdirSync(dstDir, { recursive: true });
        const dst = resolve(dstDir, basename(src));
        copyFileSync(src, dst);
        saved.push(dst);
      }
      const elapsed = Math.round((Date.now() - t0) / 1000);
      const result = { status: 'success', prompt_id: pid, outputs, saved, elapsed_s: elapsed };
      if (a.outFile) writeFileSync(a.outFile, JSON.stringify(result, null, 2), 'utf8');
      if (ws) ws.close();
      if (a.json) console.log(JSON.stringify(result));
      else {
        process.stderr.write('\n');
        console.log(`[h3] 完成，耗时 ${elapsed}s`);
        for (const f of saved) console.log(`  ${f}`);
        for (const f of outputs) console.log(`  (源) ${comfyOutputDir}\\${f}`);
      }
      return;
    }
    const line = last && (st.progress ? ` ${st.progress}%` : '');
    if (line && line !== last) { last = line; if (!a.json) process.stderr.write(`\r[h3]${line}   `); }
  }
  if (ws) ws.close();
  console.error('[h3] 等待超时，任务仍在运行（用 /history 查询）。');
  process.exit(2);
}

main().catch(e => { console.error('[h3] 出错: ' + e.message); process.exit(1); });
