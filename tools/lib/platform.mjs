// 环境依赖：company（公司内网/开发主机，离职或换环境即失效；本机不依赖此项也可运行）
// 平台接入共享常量与密钥解析（image-agent / video-gen-agent 共用）。
// 仅收敛重复的 Base URL 常量与「从 runtime.env 读取密钥」逻辑；
// HTTP 提交、异步轮询、下载等业务逻辑仍由各脚本自持。
import { readFileSync } from 'fs';
import { getConfig } from './config.mjs';

/**
 * 各平台 Base URL 与网页入口（环境变量 > 本机配置 > 注册表默认值，口径与 config/registry.json 对齐）。
 *
 * baseUrl / altBaseUrl / directBaseUrl 是给脚本发请求用的 API 基址，默认值保持历史行为不变；
 * webUrl / consoleUrl 是人访问的网页地址（官网、控制台），脚本不发请求，只供引导用户去登录、
 * 查额度、看定价或读文档。默认值与 config/registry.json 的 endpoints.<平台>.*-url 一致，改地址先改注册表。
 */
export const PLATFORMS = {
  grs: {
    baseUrl: () => getConfig('endpoints.grs.base-url', { fallback: 'https://grsai.dakka.com.cn' }),
    altBaseUrl: 'https://grsaiapi.com', // 全球节点，国内节点失败时可换
    webUrl: () => getConfig('endpoints.grs.web-url', { fallback: 'https://grsai.com/zh' }), // 官网中文站（英文 https://grsai.com/ ，镜像 https://grsai.ai/ ）
    mirrorWebUrl: () => getConfig('endpoints.grs.mirror-web-url', { fallback: 'https://grsai.ai' }), // 镜像域名：grsai.com 需要代理时用，内容一致
    consoleUrl: () => getConfig('endpoints.grs.console-url', { fallback: 'https://grsai.com/zh/dashboard' }), // 控制台：登录、API Key、额度；站内文档在 /dashboard/documents/ 下
  },
  ai12: {
    baseUrl: () => getConfig('endpoints.ai12.base-url', { fallback: 'https://cdn.12ai.org' }),
    directBaseUrl: 'https://api.12ai.org', // CDN 不稳时的直连端点
    webUrl: () => getConfig('endpoints.ai12.web-url', { fallback: 'https://new.12ai.org/' }), // 官网总入口
    consoleUrl: () => getConfig('endpoints.ai12.console-url', { fallback: 'https://api.12ai.org/console' }), // New API 控制台：登录、API Key、额度、定价
  },
  tokenhub: {
    baseUrl: () => getConfig('endpoints.tokenhub.base-url', { fallback: 'https://tokenhub.tencentmaas.com' }),
    intlBaseUrl: 'https://tokenhub-intl.tencentcloudmaas.com', // 国际站端点（与国内站密钥不可混用）
    consoleUrl: () => getConfig('endpoints.tokenhub.console-url', { fallback: 'https://console.cloud.tencent.com/tokenhub/apikey' }),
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
