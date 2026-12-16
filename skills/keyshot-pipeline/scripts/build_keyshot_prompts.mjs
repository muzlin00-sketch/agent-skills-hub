#!/usr/bin/env node
// Zero-dependency CLI: validate inputs, load explicit profile data, render stage files.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

try {
  const { values } = parseArgs({ options: {
    shot: { type: 'string' }, ref: { type: 'string' }, style: { type: 'string' },
    elements: { type: 'string' }, anchors: { type: 'string' }, profile: { type: 'string' },
    out: { type: 'string', short: 'o' }, help: { type: 'boolean', short: 'h' },
  } });
  if (values.help) {
    console.log('用法: node build_keyshot_prompts.mjs --shot "镜头" --style "画风" [--profile general|legacy] [--ref 图片] [--elements 结构] [--anchors 特征] [--out 目录]');
    process.exit(0);
  }
  for (const key of ['shot', 'style']) {
    if (!values[key]?.trim()) throw new Error(`请提供非空 --${key}`);
  }
  for (const [key, value] of Object.entries(values)) {
    if (typeof value === 'string' && !value.trim()) throw new Error(`--${key} 不能为空`);
  }
  const profileId = values.profile || 'general';
  if (!/^[a-z][a-z0-9-]*$/.test(profileId)) throw new Error('无效 profile 名称');
  const profile = JSON.parse(readFileSync(new URL(`../profiles/${profileId}.json`, import.meta.url), 'utf8'));
  const fields = ['shot', 'style', 'elements', 'anchors', 'refHint'];
  const names = ['s1_composition.txt', 's2_cg_refine.txt', 's3_style_transfer.txt'];
  if (profile.id !== profileId || typeof profile.description !== 'string' ||
      !profile.defaults || !['elements', 'anchors'].every(k => typeof profile.defaults[k] === 'string') ||
      !profile.stages || Object.keys(profile.stages).length !== names.length ||
      !names.every(k => typeof profile.stages[k] === 'string' && profile.stages[k].trim())) {
    throw new Error('profile 数据格式无效');
  }
  const context = {
    ...profile.defaults, ...values,
    refHint: values.ref ? `（参考图：${values.ref}）` : '',
  };
  const files = names.map(name => [name, profile.stages[name].replace(/\{\{([^{}]+)\}\}/g, (_, key) => {
    if (!fields.includes(key)) throw new Error(`profile 含未知模板字段: ${key}`);
    return context[key];
  })]);
  const outDir = resolve(values.out || './keyshot_prompts');
  mkdirSync(outDir, { recursive: true });
  for (const [name, content] of files) {
    const output = join(outDir, name);
    writeFileSync(output, content, 'utf8');
    console.log(output);
  }
} catch (error) {
  console.error('错误: ' + error.message);
  process.exitCode = 1;
}
