// 环境依赖：可选远程推理节点（换环境即失效；本机不依赖此项也可运行）
// 平台接入共享常量与密钥解析（image-agent / video-gen-agent 共用）。
// 仅收敛重复的 Base URL 常量与「从 runtime.env 读取密钥」逻辑；
// HTTP 提交、异步轮询、下载等业务逻辑仍由各脚本自持。
import { readFileSync } from 'fs';

/** 各平台 Base URL（环境变量优先，默认值与历史实现一致）。 */
export const PLATFORMS = {
  grs: {
    baseUrl: () => process.env.GRS_BASE_URL || 'https://grsai.dakka.com.cn',
    altBaseUrl: 'https://grsaiapi.com', // 全球节点，国内节点失败时可换
  },
  ai12: {
    baseUrl: () => process.env.AI12_BASE_URL || 'https://cdn.12ai.org',
    directBaseUrl: 'https://api.12ai.org', // CDN 不稳时的直连端点
  },
};

/** runtime.env 候选：只认调用方传入的显式路径（APP_RUNTIME_ENV / GRS_ENV_FILE 等）；不内置任何真实路径。 */
export function runtimeEnvPaths(...explicit) {
  return explicit.filter(Boolean);
}

let warnedNoRuntimeEnv = false;

/**
 * 依次在候选 env 文件中按 `VAR=value` 读取密钥，返回 { key, source } 或 null。
 * 没有显式候选时不做任何回退，并提示一次如何开启（避免读到本机遗留配置）。
 */
export function readKeyFromEnvFiles(paths, varName) {
  if (!paths.length) {
    if (!warnedNoRuntimeEnv) {
      warnedNoRuntimeEnv = true;
      console.warn('[platform] 未设置 runtime.env-file（APP_RUNTIME_ENV），已跳过 runtime.env 密钥回退；需要时请显式指向配置文件。');
    }
    return null;
  }
  for (const p of paths) {
    try {
      const text = readFileSync(p, 'utf-8');
      const m = text.match(new RegExp(`^${varName}\\s*=\\s*(.+)$`, 'm'));
      if (m) {
        const source = p === process.env.GRS_ENV_FILE ? 'GRS_ENV_FILE' : 'runtime-env';
        return { key: m[1].trim().replace(/^["']|["']$/g, ''), source };
      }
    } catch {}
  }
  return null;
}
