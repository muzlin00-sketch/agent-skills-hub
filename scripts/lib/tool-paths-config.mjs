/**
 * 本机配置的读取与点号取值 —— link.mjs、link-agents.mjs、check-links.mjs、bootstrap-skills.mjs 共用。
 *
 * 抽成共享模块的原因：同一个配置键被多个工具读时，两份实现迟早漂移，
 * 而漂移的症状是「link.mjs 说这台机器没问题、check-links.mjs 说有问题」。
 *
 * 取值本身已经是单一实现（tools/lib/config.mjs 的四级优先级），本模块只做两件事：
 *   1. 把 `home` 参数翻成统一内核认识的隔离参数（脚本工具都按「某用户目录」工作）；
 *   2. 保留「**无跨调用缓存**」——脚本会在同一次运行里创造并清理临时 home，
 *      缓存会让第二次读取拿到上一个 home 的答案。
 */
import path from 'node:path';
import {explainConfig, loadLocalConfig, resolveAgentsHome} from '../../tools/lib/config.mjs';

/**
 * 读 <home>/.agents/config/local.json（AGENT_LOCAL_CONFIG / AGENT_TOOL_PATHS 可覆盖；
 * 两者都没设、local.json 也不存在而旧 tool-paths.json 存在时只读回退）。
 *
 * 返回 {file, data, source, legacy}；文件都不存在返回 {file:<默认路径>, data:{}}。
 * 文件存在但不是合法 JSON 时抛错——静默忽略会让人以为是「没配置」。
 */
export function loadToolPaths(home) {
  const local = loadLocalConfig({home, silent: true});
  return {
    file: local.exists ? local.file : null,
    data: local.data,
    source: local.source,
    legacy: local.legacy
  };
}

/** 返回实际生效的配置文件路径（没有则 null），用于报告「配置从哪读的」。 */
export function toolPathsFile(home) {
  return loadToolPaths(home).file;
}

/** 该用户目录默认的本机配置文件路径（local.json），报告与写回用。 */
export function toolPathsDefaultFile(home) {
  return path.join(resolveAgentsHome({home}), 'config', 'local.json');
}

/** 该用户目录里旧版配置文件路径（tool-paths.json），迁移与提示用。 */
export function toolPathsLegacyFile(home) {
  return path.join(resolveAgentsHome({home}), 'config', 'tool-paths.json');
}

/** 按点号路径取配置值（`paths.container-external`）。 */
export function getPath(obj, dotted) {
  let cur = obj;
  for (const part of String(dotted).split('.')) {
    if (cur == null || typeof cur !== 'object' || !(part in cur)) return undefined;
    cur = cur[part];
  }
  return cur;
}

/**
 * 按统一优先级取一个配置键的值（环境变量 > 旧环境变量 > 本机配置 > 注册表默认值）。
 * 需要出处时用 configExplain。
 */
export function configValue(home, key, fallback = undefined) {
  return explainConfig(key, {home, fallback}).value;
}

/** 取配置值并返回出处（`env:AGENT_HOST_ROLE`、`local:paths.asset-repo`、`registry-default`…）。 */
export function configExplain(home, key, fallback = undefined) {
  return explainConfig(key, {home, fallback});
}

/**
 * 容器里的外部管理条目清单 = 默认清单 ∪ 配置 paths.container-external（**合并**，不是替换）。
 *
 * 为什么必须是合并：旧版是 `custom.length ? custom : fallback` 的替换语义，用户只要写一条自定义
 * （`{"paths":{"container-external":["my-vendor-tool"]}}`），内置的 `.system` 立刻掉豁免 ——
 * 兼容机器被 check-links 报成「非仓库实体技能」，配合 `--warn-as-error` 直接判坏，
 * 且提示「登记或移走」还会诱导用户去删 `.system`。
 * 内置项是工具的**内置语义**（官方自带目录），任何配置都不应该能悄悄把它删掉；
 * 具体技能名一律不内置——写进本机配置，仓库收录同名技能时也不会互相打脸。
 *
 * fallback 参数保留（两个调用方都传自己的 DEFAULT_EXTERNAL），但语义已变为「内置但不可配置的清单」。
 * 返回值已去重（默认项优先、保持默认顺序，自定义项按写入顺序追加），空数组/非数组只回落到默认清单。
 */
export function containerExternal(home, fallback) {
  const {data} = loadToolPaths(home);
  const custom = getPath(data, 'paths.container-external');
  // 非法取值（非数组）静默忽略：报错会让「配置里多打一个字」变成工具不可用，代价大于收益。
  // 数组里的非字符串项同样丢弃 —— 它们是配置错误，不该被 String() 变成 "undefined" 混进名单。
  const extra = Array.isArray(custom) ? custom.filter(x => typeof x === 'string' && x.trim()).map(x => x.trim()) : [];
  const merged = [];
  const seen = new Set();
  for (const name of [...fallback, ...extra]) {
    if (seen.has(name)) continue;
    seen.add(name);
    merged.push(name);
  }
  return merged;
}
