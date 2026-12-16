#!/usr/bin/env node
/**
 * 章节装配：把 script_to_nodes.mjs 生成的节点草稿 + 引擎特殊节点（voice/title/wipe/offer/教学关）
 * 装配成可运行的 chapters/*.ts。
 * 用法: node assemble_chapter.mjs <generated.ts> --chapter prologue|chapter1 --out <output.ts>
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const args = process.argv.slice(2);
const src = resolve(args[0]);
const chapter = args[args.indexOf('--chapter') + 1];
const out = resolve(args[args.indexOf('--out') + 1]);

const text = readFileSync(src, 'utf8');
const open = text.indexOf('{', text.indexOf('export const nodes'));
const close = text.lastIndexOf('};');
const nodes = JSON.parse(text.slice(open, close + 1).replace(/,\s*}\s*$/, '}'));
let order = Object.keys(nodes);
const report = { inserted: [], mapped: [], flags: [], skipped: [] };

function findNode(pred) {
  return order.find((k) => nodes[k] && pred(nodes[k], k));
}
function prevOf(id) {
  return order.find((k) => nodes[k] && nodes[k].next === id);
}

if (chapter === 'prologue') {
  // 1. 语音冷开场 + 标题
  const v1 = {
    id: 'v1', type: 'voice', sender: '角色A', senderInitial: 'A', time: '21:47', duration: 9,
    audio: 'audio/voice/voice_01.wav',
    text: '（示例台词：语音留言）',
    next: 't1'
  };
  const t1 = {
    id: 't1', type: 'title', chapter: 'prologue', label: '序章 · 关键道具A',
    date: '七月初十 · 夜 · 雨', moon: '上弦', crack: 0,
    quote: '这一夜，旧物沾了生人的气——于是它终于显出不寻常的征兆。',
    next: order[0]
  };
  nodes.v1 = v1; nodes.t1 = t1;
  report.inserted.push('v1(voice)', 't1(title)');

  // 2. 教学三连（擦拭→呈物→3×3 教学→三选一呈物）插在「重要提示」警告前
  const warn = findNode((n) => n.type === 'dialogue' && n.text && n.text.includes('重要提示'));
  const prev = warn ? prevOf(warn) : null;
  const w1 = { id: 'w1', type: 'wipe', title: '拭去尘封', hint: '按住屏幕，擦去积尘', threshold: 0.5, next: 'o1' };
  const o1 = {
    id: 'o1', type: 'offer', speaker: '角色B',
    prompt: '（示例台词：请把台面上的关键道具递给我。）',
    voice: 'audio/voices/char_b_o1.wav', required: 'item_a',
    items: [
      {
        id: 'item_a', name: '关键道具A', glyph: '物', mood: 'smile',
        reaction: '（示例反应台词）',
        voice: 'audio/voices/char_b_o1_item1.wav',
        pres: [{ type: 'sfx', id: 'guqin' }],
        effects: [{ type: 'add', key: 'intimacy', value: 1 }]
      }
    ],
    onDone: 'm0'
  };
  const m0 = { id: 'm0', type: 'match3', level: 'prologue_teach', onClear: 'o2', onFail: 'o2' };
  const o2 = {
    id: 'o2', type: 'offer', speaker: '角色B',
    prompt: '……台面上还有几样东西。你想递给我哪一样？',
    voice: 'audio/voices/char_b_o2.wav',
    items: [
      {
        id: 'item_b1', name: '物品A', glyph: '甲', mood: 'smile',
        reaction: '（示例反应台词）',
        voice: 'audio/voices/char_b_o2_item1.wav',
        pres: [{ type: 'sfx', id: 'guqin' }],
        effects: [{ type: 'add', key: 'intimacy', value: 1 }]
      },
      {
        id: 'item_b2', name: '物品B', glyph: '乙', mood: 'surprised',
        reaction: '（示例反应台词）',
        voice: 'audio/voices/char_b_o2_item2.wav',
        pres: [{ type: 'sfx', id: 'chime' }],
        effects: [{ type: 'add', key: 'trust', value: 1 }]
      },
      {
        id: 'item_c1', name: '物品C', glyph: '丙', mood: 'normal',
        reaction: '（示例反应台词）',
        voice: 'audio/voices/char_b_o2_item3.wav',
        effects: [{ type: 'add', key: 'trust', value: 1 }]
      }
    ],
    onDone: warn
  };
  if (prev) nodes[prev].next = 'w1';
  nodes.w1 = w1; nodes.o1 = o1; nodes.m0 = m0; nodes.o2 = o2;
  report.inserted.push('w1(wipe)', 'o1(offer)', 'm0(teach)', 'o2(offer)');

  // 3. 分支内教学关锚点 → 四层封关；onClear/onFail 指向其后内容
  for (const k of order) {
    if (nodes[k] && nodes[k].type === 'match3' && nodes[k].level && nodes[k].level.startsWith('TODO_MAP_')) {
      nodes[k].level = 'prologue_clear';
      const nextDialogue = order.find((j) => j > k && nodes[j] && nodes[j].type === 'dialogue');
      nodes[k].onClear = nextDialogue || null;
      nodes[k].onFail = nextDialogue || null;
      report.mapped.push(`${k} → prologue_clear (onClear=${nodes[k].onClear})`);
    }
  }
} else if (chapter === 'chapter1') {
  // 1. 标题
  const t1 = {
    id: 'c1_title', type: 'title', chapter: 'chapter1', label: '第一章 · 关键道具B',
    date: '七月十三 · 晨 · 雨歇', moon: '下弦',
    quote: '旧物在抽屉里搁了三天。该来的人，终于还是来了。',
    next: order[0]
  };
  nodes.c1_title = t1;
  report.inserted.push('c1_title(title)');

  // 1b. 场景二 · 擦拭旧物 wipe（强化 A/B 显影差异，Gemini 设计）
  const bellNode = findNode((n) => n.type === 'dialogue' && n.text && n.text.includes('关键道具B'));
  if (bellNode) {
    const prev = prevOf(bellNode);
    const wipe = {
      id: 'c2_wipe', type: 'wipe', title: '拭去旧物的尘',
      hint: '按住屏幕，擦去积尘', threshold: 0.5, next: bellNode
    };
    if (prev) nodes[prev].next = 'c2_wipe';
    nodes.c2_wipe = wipe;
    report.inserted.push('c2_wipe(场景二擦拭)');
  }

  // 1c. 场景三 · 呈物 offer（前一段剧情消隐后的试探，Gemini 设计）
  const keyNode = findNode((n) => n.type === 'dialogue' && n.text && n.text.includes('最后的线索'));
  if (keyNode) {
    const prev = prevOf(keyNode);
    const offer = {
      id: 'c3_offer', type: 'offer', speaker: '角色B',
      prompt: '（示例台词：把关键道具举到面前——）',
      items: [
        {
          id: 'item_b', name: '关键道具B', glyph: '物', mood: 'cry',
          reaction: '角色B的声音绷紧：（示例反应台词）',
          effects: [{ type: 'add', key: 'clue', value: 1 }]
        }
      ],
      onDone: keyNode
    };
    if (prev) nodes[prev].next = 'c3_offer';
    nodes.c3_offer = offer;
    report.inserted.push('c3_offer(呈关键道具B)');
  }

  // 2. 关卡锚点 → chapter1_lock（onClear/onFail 已由转换器生成）
  for (const k of order) {
    if (nodes[k] && nodes[k].type === 'match3' && nodes[k].level && nodes[k].level.startsWith('TODO_MAP_')) {
      nodes[k].level = 'chapter1_lock';
      report.mapped.push(`${k} → chapter1_lock (onClear=${nodes[k].onClear}, onFail=${nodes[k].onFail})`);
    }
  }

  // 3. 选择分支 flag 落地（按 option 文本匹配）
  for (const k of order) {
    const n = nodes[k];
    if (!n || n.type !== 'choice') continue;
    for (const opt of n.options || []) {
      const effs = opt.effects || (opt.effects = []);
      const push = (key, value) => {
        if (!effs.some((e) => e.type === 'flag' && e.key === key)) {
          effs.push({ type: 'flag', key, value });
          report.flags.push(`${k}.${opt.id}: ${key}=${value}`);
        }
      };
      if (opt.text.includes('带关键道具去现场')) push('carry_item', true);
      if (opt.text.includes('留在原处')) push('carry_item', false);
      if (opt.text.includes('追问')) push('asked', true);
      if (opt.text.includes('体谅')) push('kind', true);
      if (opt.text.includes('选项A')) { push('action', 'a'); push('item_state', 'a'); }
      if (opt.text.includes('选项B')) { push('action', 'b'); push('item_state', 'b'); }
      if (opt.text.includes('选项C')) { push('action', 'c'); push('item_state', 'c'); }
    }
  }
}

// 4. 首演出节点 pres（背景/环境/BGM）
const firstD = order.find((k) => nodes[k] && nodes[k].type === 'dialogue');
if (firstD && nodes[firstD] && !nodes[firstD].pres) {
  nodes[firstD].pres = chapter === 'prologue'
    ? [
        { type: 'bg', id: 'room' },
        { type: 'ambient', track: 'rain' },
        { type: 'bgm', track: 'prologue_waltz' }
      ]
    : [{ type: 'bg', id: 'studio' }];
  report.inserted.push(`pres@${firstD}`);
}

// 5. 输出 ChapterGraph TS
order = Object.keys(nodes); // 变换后重新取序，确保插入的特殊节点进入输出
const start = chapter === 'prologue' ? 'v1' : 'c1_title';
const lines = [
  `import type { ChapterGraph } from '../../../core/types.ts';`,
  ``,
  `/** ${chapter === 'prologue' ? '序章 · 示例（v0.7 审阅修订稿装配）' : '第一章 · 示例（v0.6 审阅修订稿装配）'} */`,
  `export const ${chapter}: ChapterGraph = {`,
  `  id: '${chapter}',`,
  `  start: '${start}',`,
  `  nodes: {`,
  ...order.map((k) => {
    if (!nodes[k]) return '';
    const body = JSON.stringify(nodes[k], null, 2).replace(/^\{|\}$/g, '').trim();
    return `    ${JSON.stringify(k)}: {\n${body.split('\n').map((l) => '      ' + l).join('\n')}\n    },`;
  }),
  `  }`,
  `};`,
  ``
];
writeFileSync(out, lines.join('\n'), 'utf8');

console.log(`[装配完成] ${chapter} · ${order.length} 节点 → ${out}`);
if (report.mapped.length) console.log('  关卡映射:', report.mapped.join('; '));
if (report.flags.length) console.log('  flag 落地:', report.flags.join('; '));
console.log('  特殊节点:', report.inserted.join(', '));
