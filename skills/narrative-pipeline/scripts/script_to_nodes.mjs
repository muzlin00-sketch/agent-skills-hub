#!/usr/bin/env node
/**
 * 游戏剧本 → 引擎节点草稿转换器（v1）
 * 用法: node script_to_nodes.mjs <剧本.md> [--prefix p|ch1] [--chapter chapter1]
 * 输出: <剧本名>.generated.ts（节点图草稿）+ 控制台汇总报告
 *
 * 剧本源格式（写作时的唯一格式，无需手工转节点）：
 *   【旁白】xxx                  → beat(channel=float)
 *   <角色>【normal】：xxx        → beat(channel=box, speaker, mood)
 *   ### 分支A · 选项A（效果）    → choice option + 分支小节
 *   ### 选项B                    → 分支小节（直接以「选项B」开头，无字母前缀）
 *   ## 选择点零 · 选项A / 选项B   → choice prompt（可选）
 *   ### 场景X · 名               → 普通小节标题（块边界）
 *   【核心玩法 · 关卡名】        → match3 锚点（level 需人工映射）
 *   【关卡成功】/【关卡失败】    → match3 的 onClear/onFail 目标块
 *   【碎片 · 名】                → 演出小节标题（保留为浮白；按角色区分时可写【<角色>碎片 · 名】）
 *   【第X章 · 完】               → end 节点
 *   效果标注（中文名映射）：亲密度/信任/线索完整度/核心数值/风险值/关系值/损耗值/完整度
 *
 * v1 局限：关卡 level id、条件分支（flag）、配音路径需人工接线；
 * 节点编号、next 链、分支自动汇流、效果解析自动完成。
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

const input = process.argv[2];
if (!input) {
  console.error('用法: node script_to_nodes.mjs <剧本.md> [--prefix p|ch1] [--chapter chapter1]');
  process.exit(1);
}
const file = resolve(input);
const args = process.argv.slice(3);
const prefixIndex = args.indexOf('--prefix');
const chapterIndex = args.indexOf('--chapter');
const prefix = (prefixIndex === -1 ? undefined : args[prefixIndex + 1]) || 'n';
const chapterId = (chapterIndex === -1 ? undefined : args[chapterIndex + 1]) || 'chapter';

const MOOD_RE = /^【旁白】\s*(.*)$/;
const TUTORIAL_RE = /^【玩法】\s*(.*)$/;
const LINE_RE = /^([^【\s][^：]{1,12})【(normal|surprised|smile|cry|big)】：\s*(.*)$/;
const EFFECT_NAMES = {
  亲密度: 'intimacy', 信任: 'trust', 线索完整度: 'clue', 线索: 'clue',
  核心数值: 'coreValue', 风险值: 'risk', 关系值: 'relation', 关系: 'relation',
  损耗值: 'damage', 完整度: 'integrity'
};
const MATCH3_RE = /^【核心玩法\s*·\s*(.+)】$/;
const RESULT_RE = /^【关卡(成功|失败)】$/;
// 碎片小节标题：【碎片 · 名】；如需按角色区分可写【<角色>碎片 · 名】——前缀任意，不写死任何角色名
const FRAGMENT_RE = /^【(?:[^】\s]{1,8})?碎片\s*·\s*[^】\s].*】$/;
const END_RE = /^【(?:序章|第[一二三四五六]章)\s*·\s*完】$/;
const SCENE_RE = /^###\s*场景/;
const STAGE_BRANCH_RE = /^【演出分支：([a-zA-Z_]+)】$/;
const STAGE_OPT_RE = /^###\s*演出分支([A-Z])\s*[·:]?\s*(.*)$/;
const STAGE_END_RE = /^【演出分支完】$/;
const CONDITION_LINE_RE = /^【条件：([a-zA-Z_]+)=(.+)】$/;
const CONSEQUENCE_RE = /^【后果：\s*([^】]+)】$/;
const COND_END_RE = /^【条件结束】$/;
const CHOICE_LINE_RE = /^(?:##\s*)?选择点[零一二]+\s*[·:]?\s*(.*)$/;
const ACTION_LINE_RE = /^行动选择\s*[·:]?\s*(.*)$/;
const BRANCH_HEADS = ['分支', '选项', '选择点'];

function parseEffects(text) {
  if (!text) return undefined;
  const effects = [];
  const re = /([^，、；]+?)([+-]\d+)/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    const key = EFFECT_NAMES[m[1].trim()];
    if (key) effects.push({ type: 'add', key, value: Number(m[2]) });
  }
  return effects.length ? effects : undefined;
}

function stripBranchTitle(line) {
  let title = line.replace(/^###\s*/, '');
  const effMatch = title.match(/（(.*)）$/);
  const effectsText = effMatch ? effMatch[1] : undefined;
  title = title.replace(/（.*）$/, '');
  title = title.replace(/^(?:分支|选项|选择点零?)\s*[A-Z零一二三四]?\s*[·:：]?\s*/, '').trim();
  return { title, effectsText };
}

const nodes = {};
let seq = 0;
const nextId = (tag = 'd') => `${prefix}_${String(++seq).padStart(3, '0')}_${tag}`;

let block = [];
let blockEffects;
let lastNodeId = null;
let pendingChoice = null;
let curOption = null;
let mergeTails = [];
let pendingPrompt = '';
let currentLevel = null;
let inBranch = false;
let resultMode = null; // 'clear' | 'fail'
let pendingM3 = null;   // 待重排的关卡锚点 {id, prev}
let introFirst = null;  // 关卡简介首块
let introTail = null;   // 关卡简介尾块
let pendingBranch = null;      // 演出分支组 {id, key}
let pendingStageOpt = null;    // 演出分支当前选项 {cond, filled}
let blockConditions = null;    // 条件小节（生成节点时挂 conditions）
let stageBranch = false;       // 演出分支内容上下文（防误汇流）
const report = { nodes: 0, choices: 0, match3: 0, todo: [] };

function pushNode(node, { asTail = false, linkPrev = true, merge = false } = {}) {
  // 普通线性节点作为汇流点：把等待汇流的分支尾接到本节点
  if (merge && !asTail && mergeTails.length) {
    for (const t of mergeTails) if (!nodes[t].next) nodes[t].next = node.id;
    mergeTails = [];
  }
  if (linkPrev && lastNodeId) nodes[lastNodeId].next = node.id;
  if (asTail) mergeTails.push(node.id);
  nodes[node.id] = node;
  lastNodeId = node.id;
  report.nodes++;
  return node.id;
}

function flushBlock() {
  if (!block.length) return null;
  const id = nextId('d');
  const beats = block.map((b) => {
    if (b.channel === 'box') return { channel: 'box', speaker: b.speaker, text: b.text };
    if (b.channel === 'tutorial') return { channel: 'tutorial', text: b.text };
    return { channel: 'float', text: b.text };
  });
  const node = { id, type: 'dialogue', text: beats[0].text, beats };
  const firstMood = block.find((b) => b.mood)?.mood;
  if (firstMood) node.mood = firstMood;
  if (blockEffects) node.effects = blockEffects;
  if (blockConditions) node.conditions = [{ type: 'flag', key: blockConditions.key, value: blockConditions.value }];
  // 演出分支首块回填到 branch.branches
  if (pendingStageOpt && !pendingStageOpt.filled) {
    pendingStageOpt.filled = id;
    nodes[pendingBranch.id].branches.push({
      conditions: [{ type: 'flag', key: pendingBranch.key, value: pendingStageOpt.cond }],
      next: id
    });
  }
  // 关卡锚点后的引导对话（简介）先记录，遇到结果块时重排到关卡前
  if (pendingM3 && !resultMode) {
    if (!introFirst) introFirst = id;
    introTail = id;
  }
  // 只有脱离分支/关卡结果上下文的普通块才是汇流点
  pushNode(node, { merge: !inBranch && !resultMode && !stageBranch });
  if (process.env.DBG_STAGE) console.error(`[dbg] flush ${id} inBranch=${inBranch} prev=${lastNodeId === id ? '(self)' : ''}`);
  if (curOption && !curOption.next) { curOption.next = id; curOption = null; }
  block = [];
  blockEffects = undefined;
  blockConditions = null;
  return id;
}

function endBlock() {
  flushBlock();
  // 分支/关卡结果块的尾节点登记为汇流等待
  if ((inBranch || resultMode || stageBranch) && lastNodeId && !mergeTails.includes(lastNodeId)) {
    const n = nodes[lastNodeId];
    if (n && (n.type === 'dialogue' || n.type === 'set')) mergeTails.push(lastNodeId);
  }
}

function endSection() {
  endBlock();
  if (process.env.DBG_STAGE) console.error(`[dbg] endSection inBranch=${inBranch} resultMode=${resultMode} lastNodeId=${lastNodeId} mergeTails=[${mergeTails}] line=${curLine}`);
  if (pendingBranch && nodes[pendingBranch.id].branches.length && !nodes[pendingBranch.id].fallback) {
    nodes[pendingBranch.id].fallback = nodes[pendingBranch.id].branches[nodes[pendingBranch.id].branches.length - 1].next;
  }
  pendingBranch = null;
  pendingStageOpt = null;
  stageBranch = false;
  inBranch = false;
  resultMode = null;
}

function openChoice() {
  if (pendingChoice) return;
  const cid = nextId('choice');
  const node = { id: cid, type: 'choice', options: [] };
  if (pendingPrompt) node.prompt = pendingPrompt;
  nodes[cid] = node;
  if (lastNodeId) nodes[lastNodeId].next = cid;
  lastNodeId = null; // choice 是分叉点，不参与线性 next
  pendingChoice = cid;
  pendingPrompt = '';
  report.choices++;
}

const lines = readFileSync(file, 'utf8').split(/\r?\n/);
let curLine = '';

for (const raw of lines) {
  const line = raw.trim();
  curLine = line.slice(0, 26);
  if (!line || line === '---' || line === '——') {
    flushBlock();
    continue;
  }
  let m;

  if ((m = line.match(END_RE))) {
    endSection();
    pushNode({ id: nextId('end'), type: 'end' });
    continue;
  }
  if ((m = line.match(STAGE_BRANCH_RE))) {
    endSection();
    const bid = nextId('branch');
    const node = { id: bid, type: 'branch', branches: [], fallback: '' };
    if (lastNodeId) nodes[lastNodeId].next = bid;
    nodes[bid] = node;
    lastNodeId = null;
    pendingBranch = { id: bid, key: m[1] };
    stageBranch = true;
    report.branches = (report.branches || 0) + 1;
    continue;
  }
  if ((m = line.match(STAGE_OPT_RE))) {
    flushBlock();
    if (lastNodeId) mergeTails.push(lastNodeId); // 上一演出分支内容尾 → 汇流等待
    lastNodeId = null; // 选项内容平行，互不串联
    pendingStageOpt = { cond: m[1] === 'A', filled: null };
    continue;
  }
  if ((m = line.match(STAGE_END_RE))) {
    endSection(); // 收尾演出分支组：登记内容尾、填 fallback、清状态
    continue;
  }
  if ((m = line.match(CONDITION_LINE_RE))) {
    flushBlock();
    blockConditions = { key: m[1], value: /^true$|^false$/.test(m[2]) ? m[2] === 'true' : m[2] };
    continue;
  }
  if ((m = line.match(COND_END_RE))) {
    flushBlock();
    blockConditions = null;
    continue;
  }
  if ((m = line.match(CONSEQUENCE_RE))) {
    // 【后果：key=value,key2=value2】→ 条件作用域内生成 set 节点（继承当前条件）
    flushBlock();
    const effects = [];
    for (const part of m[1].split(',')) {
      const kv = part.trim().split('=');
      if (kv.length !== 2 || !kv[0].trim()) {
        console.error(`[转换错误] 【后果】格式不合法: ${m[1]}`);
        process.exit(1);
      }
      const key = kv[0].trim();
      let value = kv[1].trim();
      if (/^true$|^false$/.test(value)) value = value === 'true';
      else if (/^-?\d+$/.test(value)) value = Number(value);
      effects.push({ type: 'flag', key, value });
    }
    const id = nextId('set');
    const node = { id, type: 'set', effects };
    if (blockConditions) {
      node.conditions = [{ type: 'flag', key: blockConditions.key, value: blockConditions.value }];
    }
    if (lastNodeId) nodes[lastNodeId].next = id;
    nodes[id] = node;
    lastNodeId = id;
    report.nodes++;
    continue;
  }
  if ((m = line.match(MATCH3_RE))) {
    endBlock(); // 关卡锚点只断块，不断分支上下文（关卡可能嵌在分支内）
    const id = nextId('m3');
    const node = {
      id, type: 'match3',
      level: `TODO_MAP_${m[1].trim().replace(/\s+/g, '_')}`,
      onClear: '', onFail: ''
    };
    if (lastNodeId) nodes[lastNodeId].next = id;
    nodes[id] = node;
    pendingM3 = { id, prev: lastNodeId };
    introFirst = null;
    introTail = null;
    lastNodeId = null;
    currentLevel = node;
    report.match3++;
    report.todo.push(`关卡映射: ${m[1].trim()} → levels.ts 实际 level id`);
    continue;
  }
  if ((m = line.match(RESULT_RE))) {
    endSection();
    // 重排：关卡简介（m3 后的引导对话）插到关卡之前
    if (pendingM3 && introFirst && introTail && pendingM3.prev && nodes[pendingM3.prev]) {
      nodes[pendingM3.prev].next = introFirst;
      nodes[introTail].next = pendingM3.id;
    }
    pendingM3 = null;
    introFirst = null;
    introTail = null;
    resultMode = m[1] === '成功' ? 'clear' : 'fail';
    lastNodeId = null; // 成功/失败块平行，互不串联
    const id = nextId(resultMode === 'clear' ? 'lclear' : 'lfail');
    pushNode({ id, type: 'set' });
    if (currentLevel) {
      if (resultMode === 'clear') currentLevel.onClear = id;
      else currentLevel.onFail = id;
    }
    continue;
  }
  if (FRAGMENT_RE.test(line)) {
    endSection();
    const id = nextId('frag');
    const text = line; // 原样保留小节标题（前缀可选），不重建
    pushNode({ id, type: 'dialogue', text, beats: [{ channel: 'float', text }] }, { merge: true });
    continue;
  }
  if (SCENE_RE.test(line)) {
    endSection();
    continue;
  }
  if (line.startsWith('###') && BRANCH_HEADS.some((h) => line.replace(/^###\s*/, '').startsWith(h))) {
    endSection();
    openChoice();
    lastNodeId = null; // 分支首块由 option.next 指向，不参与线性链
    const { title, effectsText } = stripBranchTitle(line);
    const eff = parseEffects(effectsText);
    curOption = { id: nextId('opt'), text: title || '继续' };
    if (eff) curOption.effects = eff;
    nodes[pendingChoice].options.push(curOption);
    inBranch = true;
    continue;
  }
  if ((m = line.match(CHOICE_LINE_RE))) {
    flushBlock();
    pendingChoice = null; // 新选择点
    pendingPrompt = m[1];
    continue;
  }
  if ((m = line.match(ACTION_LINE_RE))) {
    flushBlock();
    pendingChoice = null; // 行动选择是新的选择点
    if (!pendingPrompt) pendingPrompt = m[1] || '行动选择';
    continue;
  }
  if ((m = line.match(MOOD_RE))) {
    block.push({ channel: 'float', text: m[1] });
    continue;
  }
  if ((m = line.match(TUTORIAL_RE))) {
    block.push({ channel: 'tutorial', text: m[1] });
    continue;
  }
  if ((m = line.match(LINE_RE))) {
    block.push({ channel: 'box', speaker: m[1], mood: m[2], text: m[3] });
    continue;
  }
  if (line.startsWith('[effects:')) {
    blockEffects = parseEffects(line.replace(/^\[effects:\s*|\]$/g, ''));
    continue;
  }
  endSection(); // 其它未知行视为块边界
}
endSection();

const endId = Object.keys(nodes).find((k) => nodes[k].type === 'end');
for (const t of mergeTails) if (!nodes[t].next) nodes[t].next = endId;
for (const k of Object.keys(nodes)) {
  if (nodes[k].type === 'choice' || nodes[k].type === 'match3' || nodes[k].type === 'end') continue;
  if (!nodes[k].next) report.todo.push(`未接线节点: ${k}（next 为空）`);
}

const outBase = basename(file).replace(/\.md$/, '');
const outFile = join(dirname(file), `${outBase}.generated.ts`);
const out = [
  `// 由 script_to_nodes.mjs 自动生成（${chapterId}）——草稿，需人工接线：`,
  `//   1. match3.level 映射到 levels.ts 实际 id；onClear/onFail 若为空需补`,
  `//   2. 条件分支（flag）与配音路径 voice 需人工补充`,
  `//   3. review 后并入 chapters/${chapterId}.ts`,
  `import type { StoryNode } from '../../../core/types.ts';`,
  ``,
  `export const nodes: Record<string, StoryNode> = {`,
  ...Object.values(nodes).map((n) => {
    const body = JSON.stringify(n, null, 2).replace(/^\{|\}$/g, '').trim();
    return `  ${JSON.stringify(n.id)}: {\n${body.split('\n').map((l) => '    ' + l).join('\n')}\n  },`;
  }),
  `};`,
  ``,
  `export const start = ${JSON.stringify(Object.keys(nodes)[0] || prefix + '_001_d')};`,
  ``
];
writeFileSync(outFile, out.join('\n'), 'utf8');

console.log(`[转换完成] ${file}`);
console.log(`  节点 ${report.nodes} · 选择点 ${report.choices} · 关卡锚点 ${report.match3}`);
console.log(`  输出: ${outFile}`);
if (report.todo.length) {
  console.log('  待人工处理:');
  for (const t of report.todo) console.log(`    - ${t}`);
}
