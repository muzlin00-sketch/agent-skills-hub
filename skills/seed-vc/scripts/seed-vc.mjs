#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {requireToolPath} from '../../../tools/lib/tool-paths.mjs';

const MODES = {
  vc: {entry: 'inference.py', steps: 25, args: ['--fp16', 'True']},
  svc: {entry: 'inference.py', steps: 30, args: ['--fp16', 'True', '--f0-condition', 'True']},
  v2: {entry: 'inference_v2.py', steps: 25, args: []},
};
const values = new Set(['--model-dir', '--source', '--target', '--mode', '--steps', '--length', '--semitones', '--output-root']);
const flags = new Set(['--no-style', '--help']);
function fail(message) { throw new Error(message); }
function parse(argv) {
  const result = {};
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i];
    if (key in result) fail(`Duplicate argument: ${key}`);
    if (flags.has(key)) result[key] = true;
    else if (values.has(key)) {
      if (!argv[i + 1] || argv[i + 1].startsWith('--')) fail(`Missing value: ${key}`);
      result[key] = argv[++i];
    } else fail(`Unknown argument: ${key}`);
  }
  return result;
}
function run(python, args, cwd) {
  const result = spawnSync(python, args, {cwd, stdio: 'inherit', shell: false, env: {...process.env, HF_HUB_CACHE: path.join(cwd, 'checkpoints/hf_cache'), HF_HUB_DISABLE_SYMLINKS_WARNING: '1'}});
  if (result.error) fail(`Could not execute model Python: ${result.error.message}`);
  if (result.status !== 0) fail(`Model subprocess failed: status=${result.status}, signal=${result.signal ?? 'none'}`);
}
function inputFile(value, name) {
  if (!value) fail(`${name} is required`);
  const p = path.resolve(value);
  if (!fs.existsSync(p) || !fs.statSync(p).isFile()) fail(`${name} must be an existing file: ${p}`);
  return p;
}
function positive(value, name, integer = false) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0 || (integer && !Number.isInteger(n))) fail(`${name} must be a positive ${integer ? 'integer' : 'number'}`);
  return n;
}
try {
  const argv = process.argv.slice(2);
  const action = argv[0]?.startsWith('--') ? null : argv.shift();
  const opts = parse(argv);
  if (opts['--help'] || !action) {
    console.log('Seed-VC: status | convert [--model-dir PATH]');
    console.log('convert --source FILE --target FILE --mode MODE [--steps N] [--length N] [--semitones N] [--no-style] [--output-root DIR]');
    console.log(JSON.stringify({modes: MODES, environment: ['SEED_VC_HOME', 'SEED_VC_PYTHON']}, null, 2));
    process.exit(0);
  }
  if (!['status', 'convert'].includes(action)) fail(`Unknown action: ${action}`);
  // 模型目录只来自 --model-dir / SEED_VC_HOME / 本机配置 models.seed-vc，脚本里不留任何机器的路径。
  const home = opts['--model-dir'] || process.env.SEED_VC_HOME || requireToolPath('models.seed-vc');

  const root = path.resolve(home);
  const python = path.resolve(process.env.SEED_VC_PYTHON || path.join(root, process.platform === 'win32' ? '.venv/Scripts/python.exe' : '.venv/bin/python'));
  if (!fs.existsSync(python)) fail(`Model Python not found: ${python}`);
  if (action === 'status') {
    if (Object.keys(opts).some(k => k !== '--model-dir')) fail('status only accepts --model-dir');
    for (const entry of new Set(Object.values(MODES).map(m => m.entry))) inputFile(path.join(root, entry), entry);
    console.log(JSON.stringify({modelDirectory: root, python, machine: os.hostname()}));
    run(python, ['-c', "import json,shutil,torch; tools={t:shutil.which(t) for t in ('ffmpeg','ffprobe')}; cuda=torch.cuda.is_available(); print(json.dumps({'torch':torch.__version__,'cuda':cuda,'gpu':torch.cuda.get_device_name(0) if cuda else None,'tools':tools})); assert cuda, 'CUDA unavailable'; assert all(tools.values()), 'ffmpeg/ffprobe missing'"], root);
    process.exit(0);
  }
  const mode = opts['--mode'] || 'vc';
  if (!Object.hasOwn(MODES, mode)) fail(`Unknown mode: ${mode}`);
  const spec = MODES[mode];
  const source = inputFile(opts['--source'], '--source');
  const target = inputFile(opts['--target'], '--target');
  const steps = positive(opts['--steps'] ?? spec.steps, '--steps', true);
  const length = positive(opts['--length'] ?? 1, '--length');
  if (opts['--no-style'] && mode !== 'v2') fail('--no-style only applies to v2');
  if (opts['--semitones'] !== undefined && mode !== 'svc') fail('--semitones only applies to svc');
  const semi = Number(opts['--semitones'] ?? 0);
  if (!Number.isInteger(semi)) fail('--semitones must be an integer');
  inputFile(path.join(root, spec.entry), 'Inference script');
  const parent = path.resolve(opts['--output-root'] || path.join(root, 'outputs'));
  fs.mkdirSync(parent, {recursive: true});
  const output = path.join(parent, `skill-${mode}-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`);
  fs.mkdirSync(output);
  const args = [spec.entry, '--source', source, '--target', target, '--output', output, '--diffusion-steps', String(steps), '--length-adjust', String(length), ...spec.args];
  if (mode === 'svc') args.push('--semi-tone-shift', String(semi));
  if (mode === 'v2') args.push('--convert-style', opts['--no-style'] ? 'false' : 'true');
  console.log(JSON.stringify({mode, outputDirectory: output, source, target}));
  run(python, args, root);
  const outputs = fs.readdirSync(output).filter(n => n.endsWith('.wav')).map(n => path.join(output, n));
  if (!outputs.length) fail(`No WAV produced; inspect ${output}`);
  run(python, ['-c', "import sys,json,soundfile as sf,numpy as np; results=[]\nfor p in sys.argv[1:]:\n d,sr=sf.read(p); assert d.size and np.isfinite(d).all(), 'Invalid audio'; results.append({'path':p,'sampleRate':sr,'duration':len(d)/sr,'peak':float(np.max(np.abs(d)))})\nprint(json.dumps({'ok':True,'audio':results},ensure_ascii=True))", ...outputs], root);
} catch (error) {
  console.error(JSON.stringify({ok: false, error: error.message}));
  process.exitCode = 1;
}
