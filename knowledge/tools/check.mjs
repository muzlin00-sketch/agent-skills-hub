// 资料库校验：索引 ↔ 文件 ↔ 技能引用 的一致性。退出码非 0 = 有问题。
// 用法: node ~/.agents/knowledge/tools/check.mjs [--quiet] [--private-guard]
//   --private-guard: 额外扫私有信息（私有平台身份/线上环境事实/本机绝对路径/非内网公网 IP）；
//   默认关闭——本机库本来就允许保存私有资料，仅在仓库镜像/同步前自检时开启。
import fs from 'node:fs'
import path from 'node:path'
import { homedir, hostname, userInfo } from 'node:os'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { execFileSync } from 'node:child_process'

const require = createRequire(import.meta.url)

// agent 根（逻辑根）：AGENT_HOME 优先；其次「本脚本所在的仓库根」（仓库里 knowledge/ 与 AGENTS.md
// 同级，直接 `node knowledge/tools/check.mjs` 就该按仓库校验）；都没有才回落 ~/.agents。
// 为什么要认仓库根：~/.agents 现在是符号链接集合（knowledge、tools 各自链进仓库），
// 若按 ~/.agents 解析，AGENTS.md 里的 `skills/README.md` 会变成 ~/.agents/skills/README.md 而误报失效。
const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(HERE, '..', '..')
// 本机配置（$AGENTS/config/local.json，兼容旧 tool-paths.json 只读回退）统一由 tools/lib/config.mjs 解析：
// 这里不再自己拼文件名——历史 Bug 就是各脚本各拼一遍路径，符号链接布局下读不到同一份配置。
const CONFIG = (() => {
  try {
    return fs.existsSync(path.join(REPO_ROOT, 'tools', 'lib', 'config.mjs'))
      ? require(path.join(REPO_ROOT, 'tools', 'lib', 'config.mjs'))
      : null
  } catch {
    return null
  }
})()
// 逐个变量比直接读配置键更稳：resolveAgentsHome 会把「家目录」和「.agents 本体」两种写法
// 归一成同一个答案，而 getConfig 只做原样取值——同一个键出现两个可能结果，正是要避免的。
const AGENTS = (() => {
  if (process.env.AGENT_HOME || process.env.AGENT_ASSET_HOME) {
    return CONFIG ? CONFIG.resolveAgentsHome() : (process.env.AGENT_HOME || path.join(process.env.AGENT_ASSET_HOME, '.agents'))
  }
  const inRepo = fs.existsSync(path.join(REPO_ROOT, 'knowledge')) && fs.existsSync(path.join(REPO_ROOT, 'AGENTS.md'))
  return inRepo ? REPO_ROOT : path.join(homedir(), '.agents')
})()
const KB = path.join(AGENTS, 'knowledge')
const SKILLS = path.join(AGENTS, 'skills')
const quiet = process.argv.includes('--quiet')
const privateGuard = process.argv.includes('--private-guard')

// 从本机配置读值的唯一入口。守卫里凡是需要「哪些技能/根/名字属于私人」或「本机认识哪些机器与人」
// 的地方都走这里：不要在别处再写一份读取逻辑、不要再解析一遍配置文件、也不要在代码里硬编码名单
// （硬编码清单必然越用越漏，多份读取必然漂移）。
// 数组键返回逐个清洗后的字符串；单值键按一元清单返回，调用方可以统一按清单处理。
// 空/未配一律返回 []——「没填 = 名单为空」是有意的：守卫宁可少报，也不替用户猜哪些算私人。
const cfgList = (key) => {
  try {
    const v = CONFIG && CONFIG.getConfig ? CONFIG.getConfig(key) : null
    const usable = (x) => typeof x === 'string' && x.trim()
    if (Array.isArray(v)) return v.filter(usable)
    if (usable(v)) return [v.trim()]
    return []
  } catch {
    return []
  }
}

const errors = []
const warnings = []
const ok = []
const err = (m) => errors.push(m)
const warn = (m) => warnings.push(m)

const REL = ['id', 'domain', 'category', 'kind', 'title', 'summary', 'role', 'path', 'scope', 'status', 'authority', 'updated']
const CATEGORIES = ['通用类', '运维类', '内容制作类']
const KINDS = ['method', 'spec', 'dataset', 'case', 'log']
const AUTHORITIES = ['canonical', 'implementation', 'process']
const STATUSES = ['active', 'experimental', 'superseded', 'archived']
// 知识条目 scope 的枚举：与技能 frontmatter 的 scope（personal/work/universal）正交——
// 前者管「这条知识归属谁、谁能看并按此检索隔离」，后者管「这台机器装不装这个技能」。
// 唯一口径在 knowledge/知识库/通用类/知识库维护规范.md 的「scope：归属与检索范围」一节，
// 这里只镜像取值做机械校验（private/company/cloud 已废弃，不该再出现在索引里）。
const KNOWLEDGE_SCOPES = ['shared', 'global', 'project', 'skill', 'local']

// 全局提示词守卫阈值（判定逻辑见第 7 节）。AGENTS.md 每次会话全文注入，堆砌直接吃上下文。
//
// 单位取「字符（码点）」而不是 UTF-8 字节：中英混排下 1 个汉字占 3 字节、1 个英文字母占 1 字节，
// 字节数无法横向比较两条规则「读起来有多长」，而阅读负担本来就按字符计；字节只适合判断传输体积。
// 计数实现用 [...text].length（码点），不用 String.length 的 UTF-16 码元：中文两者相同，但 emoji
// 等增补平面字符在 .length 里算 2，按码点统一才不会被表情符号虚高。
// 不用行数：长句会绕过行数上限（真实案例：+5 行只涨 5.9%，字符却涨 13.9%）。
//
// 12288 的依据：12288 取 12 KiB 整数上限（约 8–10k token，400k 上下文下约 2%）。判据不再是 token
// 成本：全局提示词无条件生效，条目规模随「红线数量」增长、不随知识量增长，因此按红线增补的余量估
// ——当前约 6.3–6.6k 字符，留出容纳后续红线的空间。把常驻规则下沉到技能不是换位置存，而是把无条件
// 约束降级为有条件约束（技能要先识别场景再主动加载），会在最需要它的时候静默失效。
// 对冲：单条仍 ≤400 且保留 ≥90% 早期预警，防止入口变成知识库。400 的依据：现有最长顶层条目 389
// 字符，压到 260/200 会把既有合规条目判成违规；400 略高于现状上限，只拦「一条里塞多段说明」
// 的变相堆砌。
//
// 阈值只在本文保留一份：AGENTS.md 与 knowledge/知识库 文档只写判据与常量名（MAX_AGENTS_CHARS /
// MAX_RULE_CHARS），不抄数字——同一事实写三处，改一处就会留下两份互相矛盾的旧口径。
const MAX_AGENTS_CHARS = 12288
// 单条顶层规则的长度上限（含行首 "- "，按码点计）：超长条目是最常见的「变相堆砌」——
// 一条里塞进多段说明时就该下沉到 skills/ 或 knowledge/，此处只留一句指针。
const MAX_RULE_CHARS = 400

// ---------- 1) 索引本身 ----------
// 索引文件名实际是小写 index.json。此前这里写死 'INDEX.json'，只靠 Windows 文件系统大小写
// 不敏感才读得到；换到 Linux/macOS 或大小写敏感挂载会直接找不到索引，报错文案还会把人引向
// 一个不存在的文件名。这里按知识库目录里的**实际条目**匹配（忽略大小写找同名），并显式处理
// 两种拼写并存：同一目录出现 index.json 与 INDEX.json 时，不同文件系统会读到不同文件，
// 等于同一事实维护两份，必须报错而不是随手挑一个。
const INDEX_BASENAME = 'index.json'
let indexFile = path.join(KB, INDEX_BASENAME)
let index
try {
  const kbEntries = fs.existsSync(KB) ? fs.readdirSync(KB) : []
  const indexCandidates = kbEntries.filter((n) => n.toLowerCase() === INDEX_BASENAME)
  if (indexCandidates.length > 1) {
    console.error(`✗ 知识库目录同时存在多个索引文件：${indexCandidates.join('、')}（只保留 ${INDEX_BASENAME} 一份；大小写混用会让大小写敏感的文件系统读到不同的文件）`)
    process.exit(1)
  }
  if (!indexCandidates.length) {
    console.error(`✗ 缺少知识索引：${path.join(KB, INDEX_BASENAME)}`)
    process.exit(1)
  }
  indexFile = path.join(KB, indexCandidates[0])
  index = JSON.parse(fs.readFileSync(indexFile, 'utf-8'))
} catch (e) {
  console.error(`✗ ${path.basename(indexFile)} 无法解析：${e.message}`)
  process.exit(1)
}
const INDEX_NAME = path.basename(indexFile)
if (!index.version) err(`${INDEX_NAME} 缺 version`)
const items = Array.isArray(index.items) ? index.items : []
if (!items.length) err(`${INDEX_NAME} 的 items 为空`)

// 根映射：只取本机配置的 roots.<name>（各机器自己的目录，git 外）。仓库里不存任何一台机器的盘符台账。
const rootsCache = new Map()
const rootOf = (name) => {
  if (!rootsCache.has(name)) {
    rootsCache.set(name, CONFIG ? CONFIG.resolveRoot(name, {silent: true}) : null)
  }
  return rootsCache.get(name)
}

const seen = new Set()
const pathSeen = new Map()
const byId = new Map()
for (const [n, it] of items.entries()) {
  const at = `items[${n}]${it.id ? ` (${it.id})` : ''}`
  for (const f of REL) if (!it[f]) err(`${at} 缺必填字段 ${f}`)
  if (it.role && !['navigation', 'current', 'reference', 'history', 'project'].includes(it.role)) err(`${at} role 非法：${it.role}`)
  // scope 只报「有值但不在枚举内」：缺失由上面的必填字段断言报，避免同一处缺陷报两遍。
  if (it.scope && !KNOWLEDGE_SCOPES.includes(it.scope)) err(`${at} scope 非法：${it.scope}（合法值：${KNOWLEDGE_SCOPES.join(' / ')}，定义见 knowledge/知识库/通用类/知识库维护规范.md）`)
  if (it.summary && (typeof it.summary !== 'string' || it.summary.trim().length < 8)) err(`${at} summary 应为具体的中文简述`)
  if (it.category && !CATEGORIES.includes(it.category)) err(`${at} category 非法：${it.category}`)
  if (it.kind && !KINDS.includes(it.kind)) err(`${at} kind 非法：${it.kind}`)
  if (it.authority && !AUTHORITIES.includes(it.authority)) err(`${at} authority 非法：${it.authority}`)
  if (it.status && !STATUSES.includes(it.status)) err(`${at} status 非法：${it.status}`)
  if (it.id) {
    if (seen.has(it.id)) err(`${at} id 重复`)
    seen.add(it.id)
    byId.set(it.id, it)
  }
  // 同一份文件登记成两条 = 同一事实两处维护，title/scope/summary 早晚分叉，生成器还会多数条目。
  // id 唯一拦不住这种重复，必须按 path 再查一遍（superseded 条目是历史记录，允许保留）。
  if (it.path && it.status !== 'superseded') {
    const prev = pathSeen.get(it.path)
    if (prev) err(`${at} path 与 ${prev} 重复登记同一份文件：${it.path}（应合并为一条）`)
    else pathSeen.set(it.path, it.id || `items[${n}]`)
  }
  if (it.path && /^[A-Za-z]:[\\/]/.test(it.path)) err(`${at} path 不允许写本机绝对路径：${it.path}`)
  if (it.path && !it.path.startsWith('external://') && it.category && !it.path.startsWith(`knowledge/知识库/${it.category}/`) && !it.path.startsWith('skills/')) err(`${at} path 与 category 不匹配：${it.path}`)
}

// ---------- 2) 路径可达 ----------
const resolveTarget = (p) => {
  if (!p.startsWith('external://')) return path.join(AGENTS, p)
  const rest = p.slice('external://'.length)
  const i = rest.indexOf('/')
  const root = rest.slice(0, i)
  const rel = rest.slice(i + 1)
  const base = rootOf(root)
  if (!base) return null
  return path.join(base, rel)
}
// 非私有机器（公司电脑）上，external 指向的都是本机私有项目，本来就不存在。
// 这类条目整条跳过——它们不该同步到这台机器，报「路径不存在」只是噪音。
const hostRole = (() => {
  if (CONFIG) {
    const r = CONFIG.explainConfig('host.role', {agentsHome: AGENTS, silent: true})
    if (r.source !== 'unset' && r.source !== 'unregistered') return r.value
  }
  return process.env.AGENT_HOST_ROLE || null
})()
// 未设角色时不跳过：宁可对本机缺项目报「不存在」，也不要因为没配角色就静默放过整类条目。
const isPrivateHost = hostRole === 'personal'

for (const it of items) {
  if (!isPrivateHost && String(it.path || '').startsWith('external://')) continue
  const t = resolveTarget(it.path)
  if (t === null) {
    err(`external 根未映射：${it.path}（在本机配置 ${path.join(AGENTS, 'config', 'local.json')} 写 roots.${it.path.split('/')[2]}）`)
    continue
  }
  const exists = fs.existsSync(t)
  if (it.status === 'superseded') {
    if (exists) warn(`${it.id} 标为 superseded 但文件仍存在：${it.path}（确认是否该删除或改回 active）`)
    else ok.push(`${it.id} 正常（superseded，文件已不存在）`)
    continue
  }
  // external:// 指向本机私有项目（第三方仓库、设计稿、视频盘）：
  // 根映射齐全但目标不在本机，只说明「这台机器没有那份资料」，不是共享库的缺陷。
  // 根本来就存在，仓库里也不可能为了消掉它去补一份对方私有文件——所以这里报警告不报错误，
  // 否则任何一台没有那些项目盘的机器（含开发主机、生产机）check 都恒红，红久了就没人看了。
  if (!exists) {
    const external = String(it.path || '').startsWith('external://')
    if (external) warn(`外部资料不在本机（根已映射，非缺陷）：${it.id} → ${it.path}`)
    else err(`路径不存在：${it.id} → ${it.path}`)
  } else ok.push(`${it.id} 路径可达`)
}

// ---------- 3) supersedes / supersededBy 完整性 + 互指 + 无环 ----------
// 新版用 supersedes 回指旧版，归档的旧版用 supersededBy 回指新版；两个字段成对使用，
// 只写一边时新旧两代互不可达，追溯链就断在写入者脑子里（口径见知识库维护规范「过时知识的更新与归档」）。
for (const it of items) {
  // supersededBy 是可选字段，只在写了它时校验：指向的条目必须存在且仍是当前版本，
  // 否则「归档的旧版」会被指回另一条归档条目，读者顺着链路找不到可执行的那一份。
  if (it.supersededBy) {
    const next = byId.get(it.supersededBy)
    if (!next) err(`${it.id} 的 supersededBy 指向不存在的 id：${it.supersededBy}`)
    else if (next.status !== 'active') err(`${it.id} 的 supersededBy 应指向 status=active 的条目，实际指向 ${next.id}（${next.status}）`)
  }
  if (!it.supersedes) continue
  if (!byId.has(it.supersedes)) {
    err(`${it.id} 的 supersedes 指向不存在的 id：${it.supersedes}`)
    continue
  }
  // 找环
  const chain = [it.id]
  let cur = byId.get(it.supersedes)
  while (cur && cur.supersedes) {
    if (chain.includes(cur.id)) {
      err(`supersedes 形成环：${[...chain, cur.id].join(' → ')}`)
      break
    }
    chain.push(cur.id)
    cur = byId.get(cur.supersedes)
  }
  // 互指：写 supersedes 的一方，被取代的那条必须用 supersededBy 指回来；
  // 只有一边能连上时，从旧版出发（或从新版出发）的读者会走到断头路。
  if (!byId.get(it.supersedes).supersededBy) {
    warn(`${it.id} 用 supersedes 指向 ${it.supersedes}，但对方没有 supersededBy 回指（文件仍在时旧条目应标 status=archived 并写 supersededBy）`)
  } else {
    ok.push(`取代链互指：${it.supersedes} ↔ ${it.id}`)
  }
}
for (const it of items) {
  if (!it.supersededBy) continue
  const next = byId.get(it.supersededBy)
  if (!next || next.supersedes !== it.id) {
    warn(`${it.id} 的 supersededBy 指向 ${it.supersededBy}，但对方没有用 supersedes 回指本条`)
  }
  if (!['archived', 'superseded'].includes(it.status)) {
    warn(`${it.id} 写了 supersededBy 但 status 是 ${it.status}（被取代的旧版应为 archived；文件已删才用 superseded）`)
  }
}

// ---------- 4) 未登记文件扫描 ----------
const registered = new Set(items.filter((i) => !i.path.startsWith('external://')).map((i) => path.normalize(i.path)))
const scanDir = (dir, prefix) => {
  if (!fs.existsSync(dir)) return
  for (const f of fs.readdirSync(dir, { recursive: true })) {
    const full = path.join(dir, f)
    if (!fs.statSync(full).isFile()) continue
    if (!/\.(md|json)$/i.test(f)) continue
    if (/README\.md$/i.test(f)) continue
    const rel = (prefix ? path.join(prefix, f) : f).split(path.sep).join('/')
    // 技能目录内的 references/ 与 scripts/ 是技能的运行时配套，跟着技能走，
  // 不进知识库索引——它们是制品的一部分，不是共享资料。
  const isSkillOwned = /^skills\/[^/]+\/(?:references|scripts|agents)\//.test(rel)
  if (!isSkillOwned && !registered.has(path.normalize(rel))) warn(`未登记资料：${rel}（是资料就登记；不是资料可忽略）`)
  }
}
scanDir(path.join(KB, 'schemas'), 'knowledge/schemas')
scanDir(path.join(KB, '知识库'), 'knowledge/知识库')
if (fs.existsSync(SKILLS)) {
  for (const s of fs.readdirSync(SKILLS)) {
    const refDir = path.join(SKILLS, s, 'references')
    if (fs.existsSync(refDir)) scanDir(refDir, `skills/${s}/references`)
  }
}

// ---------- 4.5) 私有边界 ----------
// 2026-11-24：白名单/黑名单那套（config/allowed-skills.json + tools/sync/check-private-boundary.mjs）
// 随「两台开发机都是生产侧、没有筛选环节」的口径一并移除。这里刻意**不重新实现**一个
// 「按机器角色判私有内容」的检查：那等于把「清单即泄漏面」的老问题再建一遍。
// 真正的守边方式是写的时候就不放进仓库；需要自检时用 --private-guard（见第 6 节）。
if (privateGuard) ok.push('私有边界：由 --private-guard 扫描（第 6 节）');

// 私人项目的 external:// 根：这些资料只属于用户私人主机，不许可进共享索引（进了就是指针泄漏，
// 其他机器还会一直显示「资料缺失」）。
//
// 名单走顶层 cfgList 从本机配置读（privacy.project-roots），脚本里不含任何项目名：
//   - 新增私人项目只改本机 local.json，不用改守卫代码（硬编码清单必然越用越漏）
//   - 脚本本身不含任何项目名，可以安全同步进共享仓库
//   - 曾经用 base64 装载名单，那只是混淆不是加密，反解码就能看到，属于假装安全
const PRIVATE_EXTERNAL_ROOTS = new Set(cfgList('privacy.project-roots'));

// ---------- 6b) 私人项目的 external 指针不得进共享索引（始终生效，不依赖 --private-guard）----------
// 判据：这条资料离开用户私人主机还有没有意义。私人项目的路径/进度/内部结构离开那台机器就是零信息，
// 留在共享索引里只会让每台机器都显示「资料缺失」——假故障，还会把私人项目的名字与目录结构暴露进共享经验仓。
// 从私人项目里提炼出的通用方法应当**去掉项目专名**后以普通条目存在，而不是直接登记 external 指针。
// 名单见第 6 节 PRIVATE_EXTERNAL_ROOTS（从本机配置 privacy.project-roots 读；新增私人项目只改本机配置）。
{
  const extRe = /^external:\/\/([^/]+)\//
  let privateHits = 0
  for (const it of items) {
    const m = extRe.exec(it.path || '')
    if (!m) continue
    if (!PRIVATE_EXTERNAL_ROOTS.has(m[1])) continue
    privateHits++
    err(`${it.id} 登记了私人项目的外部指针：${it.path}（根 ${m[1]} 属私人主机，不进共享索引；通用方法请去掉项目专名后另建条目）`)
  }
  if (!privateHits) ok.push('私人项目指针：0 条（共享索引只登记通用资料）')
}


// ---------- 5) 技能引用一致性（SKILL.md 指向的资料库路径必须存在）----------
const skillRefRe = /(?:\.\.\/)+knowledge\/[^\s`"')\]]+\.md|knowledge\/[^\s`"')\]]+\.md/g
if (fs.existsSync(SKILLS)) {
  for (const s of fs.readdirSync(SKILLS)) {
    const p = path.join(SKILLS, s, 'SKILL.md')
    if (!fs.existsSync(p)) continue
    const text = fs.readFileSync(p, 'utf-8')
    for (const m of text.match(skillRefRe) || []) {
      // 两种写法都要认：`../../knowledge/x.md`（相对本技能）与 `knowledge/x.md`（相对池根 ~/.agents）
      const abs = m.startsWith('knowledge/') ? path.join(AGENTS, m) : path.resolve(path.join(SKILLS, s), m)
      if (!fs.existsSync(abs)) err(`技能 ${s} 的 SKILL.md 引用了不存在的资料：${m}`)
      else ok.push(`技能 ${s} 引用可达：${m}`)
    }
    // 技能迁移后按实际文件判断，不把旧目录布局写成永久规则。
    for (const m of text.match(/skills\/[a-z0-9-]+\/scripts\/[^\s`"')\]]+/g) || []) {
      const target = path.resolve(AGENTS, m)
      if (!fs.existsSync(target)) warn(`技能 ${s} 的脚本引用需核实：${m}`)
    }
    // 绝对路径口径（对齐 ~/.agents/AGENTS.md 的技能池规则）：
    // - 文档里写**本技能池内**的命令路径是允许的（池内命令统一写池内路径）；
    // - 写死池外/用户数据目录的绝对路径才有漂移风险，报警告。
    const selfPrefix = path.join(SKILLS, s).replace(/\\/g, '\\\\')
    // 私有技能（只在本机存在、不进开发主机）写本机项目路径是本职，不查池外路径。
    const POOL_PATH_EXEMPT = new Set(cfgList('privacy.private-skills'))
    // 被空格截断的已知形态：`C:\Program Files\...` 这类会被 \s 切断，剩下的残片不该报
    const TRUNCATED = /^[A-Za-z]:\\(?:Program(?: Files(?: \\(?:x86|Common Files))?)?|Internet|app)$/
    const absRe = /[A-Za-z]:\\[^\s`"')\]]+/g
    if (!POOL_PATH_EXEMPT.has(s)) {
      for (const m of text.match(absRe) || []) {
        const normalized = m.replace(/\//g, '\\')
        if (normalized.startsWith(path.join(SKILLS, s))) continue      // 本技能自身路径：允许
        // 技能池内其他技能：允许（池内引用）。用户目录按当前机器动态取，不写死用户名——
        // 写死的话换机器/换账号后这条豁免失效，会把正常的池内引用误报成池外路径。
        if (normalized.toLowerCase().startsWith(path.join(homedir(), '.agents', 'skills').toLowerCase())) continue
        if (TRUNCATED.test(normalized)) continue                       // 空格截断残片：不报
        warn(`技能 ${s} 的 SKILL.md 出现池外绝对路径：${m}`)
      }
    }
    // 机器身份口径：主机名 / 内网 IP / 账户名不写进技能正文，改走本机配置 ~/.agents/config/local.json
    // （host.* 与 peers.*）。本身就在描述双机交接或同步流程的技能除外——那是它们的主题。
    const IDENTITY_EXEMPT = new Set(['devhost-handoff', 'skill-sync', 'host-detect', 'dsh-platform', 'local-tools', ...cfgList('privacy.private-skills')])
    // 机器身份词表：本机主机名 / 本机用户名 / 各对端主机名，全部动态取。
    // 硬编码名单在换机器、改主机名、新增对端之后就会失效（漏报），而且每加一台机器都要改守卫代码——
    // 与「私人项目清单」是同一类错误。DESKTOP-XXXX 是 Windows 默认命名格式，作为格式兜底保留。
    const IDENTITY_RE = (() => {
      const words = new Set()
      try { words.add(hostname()) } catch {}
      try { words.add(userInfo().username) } catch {}
      // 对端机器与人同样从配置取：注册表里 peers.* 的字符串键就是「本机认识的其他机器与人」，
      // 逐条用 cfgList 读值（单值按一元清单）。代码里不列 peers 键名——加一台机器不该改守卫。
      try {
        for (const def of CONFIG ? CONFIG.registryKeys() : []) {
          if (def.type !== 'string' || !def.key.startsWith('peers.')) continue
          for (const w of cfgList(def.key)) words.add(w)
        }
      } catch {}
      // 太常见的词不当身份用：本机用户名若是 admin/user/root 这类通用词，正文里出现「群管理员」的
      // admin 会被判成机器身份。身份词要能指认具体机器或具体人，通用词做不到——宁可漏报也不误报，
      // 误报会把警告变成背景噪音，真泄漏反而被淹掉。主机名与对端名不受此限。
      const COMMON = new Set(['admin', 'administrator', 'root', 'user', 'test', 'guest', 'home', 'localhost'])
      const esc = (w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      const alts = [...words].filter((w) => w && !COMMON.has(w.toLowerCase())).map(esc)
      return new RegExp(`\\b(?:DESKTOP-[0-9A-Z]+${alts.length ? '|' + alts.join('|') : ''})\\b`, 'g')
    })()
    // 逆向契约校验：技能里调用了 tool-paths get <key>，本机配置里就必须有该键。
    // 正向 check 只验「已登记的键路径存在」，验不出「技能要的键本机没有」——
    // 后者同步到另一台机器后会在执行到一半时静默炸掉。
    // 登记口径：技能里出现的配置键必须在注册表里有名字——注册表是这个名字的唯一真相源，
    // 值有没有配属各机器自己的事（主机名、端点、盘符本就因机器而异），不在这里判。
    if (CONFIG) {
      for (const m of text.match(/tool-paths\.mjs\s+get\s+([A-Za-z0-9_.\-]+)/g) || []) {
        const key = m.replace(/.*\s+get\s+/, '')
        const info = CONFIG.explainConfig(key, {agentsHome: AGENTS, silent: true})
        if (info.source === 'unregistered') {
          err(`技能 ${s} 引用了未登记的键：${key}（在 config/registry.json 登记它，技能与代码才共用一套名字）`)
        }
      }
    }
    // 诱导机器分支的写法：技能正文不该出现 role / isRole 的调用示例
    if (!IDENTITY_EXEMPT.has(s)) {
      for (const m of text.match(/tool-paths\.mjs\s+role|\bisRole\s*\(|\brole\s*===\s*['"](?:personal|devhost)['"]/g) || []) {
        err(`技能 ${s} 出现按机器角色分支的写法：${m.trim()}（技能应只描述本机怎么做；该不该装由部署时决定）`)
      }
    }

    if (!IDENTITY_EXEMPT.has(s)) {
      // 逐行扫，跳过文件名（*.md/*.json 里含机器名属正常）与历史修订行
      for (const [i, line] of text.split(/\r?\n/).entries()) {
        if (/^\s*[-*]?\s*修订[:：]/.test(line) || /^\s*>\s*/.test(line)) continue
        // 历史修订条目（"- 2026-11-12 ..."）是记录，不是现行事实
        if (/^\s*[-*]\s*\d{4}-\d{2}-\d{2}/.test(line)) continue
        const noFiles = line.replace(/[`'"][^`'"]*\.(?:md|json|txt|ps1|mjs|py)[`'"]/g, '')
        // 机器身份按当前机器动态取，不写死用户名/主机名/对端名：
        // 硬编码名单换机器就失效，且新增对端时又要改守卫代码（同「私人项目清单」的教训）。
        for (const m of noFiles.match(IDENTITY_RE) || []) {
          warn(`技能 ${s} 的 SKILL.md 第 ${i + 1} 行硬编码机器身份：${m}（改走配置键 host.* 或 peers.*）`)
        }
        for (const m of noFiles.match(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g) || []) {
          if (m.startsWith('127.')) continue
          warn(`技能 ${s} 的 SKILL.md 第 ${i + 1} 行硬编码 IP：${m}（改走配置键 peers.* 或 endpoints.*）`)
        }
      }
    }
  }
}

// 资料库文档的本机路径检查按 scope 分级：
//   skill / project / local —— 技能配套手册、项目记录、本机运维记录，写真实路径是本职，不查
//   shared / global        —— 通用知识，任何机器都该成立，出现盘符路径即错误
// 这样「允许的」和「不允许的」在登记时就用 scope 声明清楚了，不靠人名判断。
const scopeByPath = new Map()
for (const it of (index.items || index.entries || [])) {
  const rel = String(it.path || '').replace(/\\/g, '/')
  if (rel) scopeByPath.set(path.normalize(rel), it.scope || 'shared')
}
const LOCAL_OK_SCOPES = new Set(['skill', 'project', 'local'])
let localPathViolations = 0
for (const f of fs.readdirSync(path.join(KB, '知识库'), { recursive: true })) {
  const full = path.join(KB, '知识库', f)
  if (!fs.existsSync(full) || !fs.statSync(full).isFile() || !/\.md$/i.test(f)) continue
  const rel = 'knowledge/知识库/' + String(f).split(path.sep).join('/')
  const scope = scopeByPath.get(path.normalize(rel)) || 'shared'
  if (LOCAL_OK_SCOPES.has(scope)) continue
  const text = fs.readFileSync(full, 'utf-8')
  for (const m of text.match(/(?<![A-Za-z])[A-Za-z]:[\\/][^\s`"')\]]+/g) || []) {
    err(`通用知识（scope=${scope}）含本机环境路径：${rel} → ${m}（改用 external:// 或用例化的相对写法；本机实况记录请标 scope=local）`)
    localPathViolations++
  }
}

// ---------- 6) 私有信息守卫（--private-guard，默认关闭；仓库镜像/同步前自检用）----------
if (privateGuard) {
  const maskText = (s) => (s.length <= 4 ? s[0] + '***' : s.slice(0, 2) + '***' + s.slice(-2));
  const isAllowedIp = (ip) => /^(?:127\.0\.0\.1$|0\.0\.0\.0$|10\.|192\.168\.)/.test(ip);
  // 规则来源分两层：
  //   1) 通用结构规则（硬编码）：与本机装了哪些项目无关，任何机器都该查
  //   2) 项目规则（从本机配置读）：项目名/域名/路径/线上主机/部署目录
  // 项目规则不写进脚本，是因为「会有越来越多私人项目」——硬编码清单每加一个项目就要改一次
  // 守卫代码，而且改了还得重新 base64，必然越用越漏。配置在 ~/.agents/config/local.json
  // （git 外，不进共享仓库），新增项目只改那一处。
  const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const genericRules = [
    { cat: 'path', id: 'user-home', src: escRe(homedir()) },
  ];
  const projectRules = [
    ...cfgList('privacy.project-names').map((n) => ({ cat: 'identity', id: 'project-name', src: escRe(n) })),
    ...cfgList('privacy.project-domains').map((d) => ({ cat: 'infra', id: 'site-domain', src: escRe(d) })),
    ...cfgList('privacy.project-paths').map((p) => ({ cat: 'path', id: 'project-path', src: escRe(p) })),
    ...cfgList('privacy.online-hosts').map((h) => ({ cat: 'infra', id: 'online-host', src: escRe(h) })),
    ...cfgList('privacy.deploy-roots').map((d) => ({ cat: 'infra', id: 'deploy-root', src: escRe(d) })),
  ];
  const PRIVATE_RULES = [...genericRules, ...projectRules].map((r) => ({ ...r, re: new RegExp(r.src, 'gi') }));
  if (!quiet) {
    console.log(`  🔒 私有规则：通用 ${genericRules.length} 条 + 本机配置 ${projectRules.length} 条`);
    if (projectRules.length === 0) {
      console.log('     ⚠ 本机未配 privacy.*：项目名/域名/路径/线上主机类泄漏查不出来。');
      console.log('       配在 ~/.agents/config/local.json（git 外，不进共享仓库），新增项目只改这里。');
    }
  }
  const publicIpRe = /(?<![\d.])(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}):\d{1,5}/g;
  const privateIpv4Re = /(?<![\d.])172\.16\.(\d{1,3})\.(\d{1,3})(?![\d.])|(?<![\d.])100\.64\.(\d{1,3})\.(\d{1,3})(?![\d.])/g;
  const guardRoots = [
    path.join(KB, '知识库'),
    path.join(KB, 'config'),
    SKILLS,
    path.join(AGENTS, 'tools'),
  ];
  const guardExt = /\.(md|json|mjs|js|py|ps1|psm1|yaml|yml)$/i;
  const skipPart = /(^|[\\/])(backup|node_modules|__pycache__|\.git)([\\/]|$)/;
  // 只扫【会被提交的文件】：未被 git 跟踪的内容（.gitignore 里的本机私有技能、本机配置）本来
  // 就不进仓库，扫它们只会把「本机私有」误报成「共享仓库泄漏」。守卫的判据是「共享仓库干净」，
  // 不是「这台机器上没有私有内容」——本机私有技能与私有资料本来就该存在。
  // git 不可用时退回全扫（宁可多报，不可漏报）。
  let trackedFiles = null;
  try {
    const out = execFileSync('git', ['-C', AGENTS, 'ls-files', '-z', '--'], {
      encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'],
    });
    trackedFiles = new Set(out.split('\0').filter(Boolean).map((p) => p.split('\\').join('/')));
  } catch { trackedFiles = null; }
  let guardHits = 0;
  const scanGuard = (dir) => {
    if (!fs.existsSync(dir)) return;
    for (const rel of fs.readdirSync(dir, { recursive: true })) {
      const full = path.join(dir, rel);
      if (skipPart.test(full)) continue;
      if (!fs.statSync(full).isFile() || !guardExt.test(full)) continue;
      const relName = path.relative(AGENTS, full).split(path.sep).join('/');
      if (trackedFiles && !trackedFiles.has(relName)) continue;
      const lines = fs.readFileSync(full, 'utf-8').split('\n');
      lines.forEach((line, idx) => {
        for (const rule of PRIVATE_RULES) {
          rule.re.lastIndex = 0;
          for (const m of line.matchAll(rule.re)) {
            guardHits++;
            err(`私有信息守卫：${relName}:${idx + 1} [${rule.cat}/${rule.id}] ${maskText(m[0])}`);
          }
        }
        publicIpRe.lastIndex = 0;
        for (const m of line.matchAll(publicIpRe)) {
          if (isAllowedIp(m[1])) continue;
          guardHits++;
          err(`私有信息守卫：${relName}:${idx + 1} [infra/public-ip] ${maskText(m[0])}`);
        }
        privateIpv4Re.lastIndex = 0;
        for (const m of line.matchAll(privateIpv4Re)) {
          const token = m[0];
          const context = line.toLowerCase();
          if (/(?:example|placeholder|示例|占位|rfc ?(?:1918|6598)|网段说明)/i.test(context)) continue;
          guardHits++;
          err(`私有信息守卫：${relName}:${idx + 1} [infra/private-ip] ${maskText(token)}`);
        }
      });
    }
  };
  for (const r of guardRoots) scanGuard(r);
  if (!quiet) console.log(`  🔒 私有信息守卫：命中 ${guardHits} 处（--private-guard 仅用于仓库镜像自检）`);
}

// ---------- 6c) 项目登记表健在性（始终生效）----------
// 项目根只登记在本机配置 privacy.projects 里；登记了却指不到含 AGENTS.md 的项目根时，
// 「按项目名找项目文档」会静默落空，而且不会有任何报错——比没登记更糟。
// 判据只读配置，不依赖私有信息守卫：任何机器上配错了都要当场变红。
{
  const projectLib = (() => {
    for (const rel of ['tools/lib/project-root.mjs', '../tools/lib/project-root.mjs']) {
      const f = path.join(AGENTS, rel)
      if (fs.existsSync(f)) return f
    }
    return null
  })()
  if (!projectLib) {
    err('缺少项目根解析内核 tools/lib/project-root.mjs：项目登记表无法校验')
  } else {
    try {
      const { auditProjects, listProjects, unregisteredNames } = await import(`file://${projectLib}`)
      const problems = auditProjects()
      for (const p of problems) err(`项目登记表：${p}`)
      // 「声明了名字但没登记根」与「登记坏了」是两件事：前者按名解析会静默落空，同样要报。
      for (const n of unregisteredNames()) {
        warn(`项目登记表：${n} 在 privacy.project-names 里声明了，但 privacy.projects 没有登记根（hostctl project add "${n}" <项目根> 补登记）`)
      }
      if (!quiet) console.log(`  📌 项目登记表：${listProjects().length} 项，问题 ${problems.length} 处`)
    } catch (e) {
      err(`项目登记表读取失败：${e.message}`)
    }
  }
}

// ---------- 7) 全局提示词守卫（AGENTS.md 链接可达 / 体积预算 / 单条长度）----------
// AGENTS.md 每次会话全文注入，因此它只该放「每次都会用到」的红线与路由。下沉本身没问题，
// 最常见的失败模式是：细节挪走了，全局里指向它的链接写错或目标被改名，规则就此失联且无人发现。
// 下面三条都按机械判据检查，不依赖人工记忆。
const AGENTS_MD = path.join(AGENTS, 'AGENTS.md')
if (!fs.existsSync(AGENTS_MD)) {
  err('全局提示词缺失：agent 根下应存在 AGENTS.md（每次会话注入的唯一真源）')
} else {
  const agentsText = fs.readFileSync(AGENTS_MD, 'utf-8')
  const agentsLines = agentsText.split(/\r?\n/)

  // 围栏代码块感知：``` / ~~~ 包住的内容是示例代码（如 powershell 片段），不是活链接，不参与判定。
  const fenced = []
  let inFence = false
  for (const line of agentsLines) {
    if (/^\s{0,3}(```|~~~)/.test(line)) { fenced.push(true); inFence = !inFence; continue }
    fenced.push(inFence)
  }

  // 最小链接解析器（不做完整 CommonMark，只覆盖本文件的实际写法，规则全部在此说明）：
  // - markdown 行内链接 [文本](目标) 与图片 ![alt](目标)；
  // - 行内反引号里的单个 token，且以 knowledge/ 或 skills/ 开头（如 `knowledge/.../x.md`）；
  // - 反引号内含空格 / 引号 / $ 的视为命令片段（如 `node "$env:USERPROFILE/..."`），不判定；
  // - 跳过外链 http(s)、其它协议（external://、mailto:、data:）、协议相对 //、锚点 #、盘符绝对路径。
  const mdLinkRe = /!?\[[^\]]*\]\(([^)\s]+)\)/g
  const tickRe = /`([^`\n]+)`/g
  let linkCount = 0
  let brokenLinks = 0
  for (const [i, line] of agentsLines.entries()) {
    if (fenced[i]) continue
    const targets = []
    for (const m of line.matchAll(mdLinkRe)) targets.push(m[1])
    for (const m of line.matchAll(tickRe)) {
      const t = m[1].trim()
      if (!/^(knowledge|skills)\//.test(t)) continue
      if (/[\s"'$]/.test(t)) continue
      targets.push(t)
    }
    for (const raw of targets) {
      const target = raw.split('#')[0].split('?')[0].trim()
      if (!target) continue
      if (/^[A-Za-z]:[\\/]/.test(target)) continue        // 盘符绝对路径：不是相对链接
      if (/^[a-z][a-z0-9+.-]*:/i.test(target)) continue   // 任意协议：http(s)、external://、mailto: …
      if (target.startsWith('//') || target.startsWith('#')) continue
      const clean = target.replace(/\/+$/, '')            // 目录链接允许写尾斜杠
      if (!clean) continue
      linkCount++
      if (!fs.existsSync(path.join(AGENTS, clean))) {
        brokenLinks++
        err(`全局提示词链接失效：AGENTS.md:${i + 1} → ${raw}（缺失目标：${clean}）`)
      }
    }
  }
  if (!brokenLinks) ok.push(`全局提示词相对链接可达（${linkCount} 条，含 markdown 链接与反引号路径）`)

  // 篇幅预算：超阈值只报警告，避免为了看绿灯去删红线；报告给出当前值、阈值与超出量。
  // 按码点计数（见文件头部常量注释），报「字符」而不是「字节」，与阈值同单位。
  // 接近上限（>90%）提前预警：等真超限才发现，往往已经被迫临时删规则或粗暴整段下沉。
  const agentsChars = [...agentsText].length
  if (agentsChars > MAX_AGENTS_CHARS) {
    warn(`全局提示词超字符预算：当前 ${agentsChars} 字符 / 阈值 ${MAX_AGENTS_CHARS} 字符 / 超出 ${agentsChars - MAX_AGENTS_CHARS} 字符；做法/案例请下沉到 skills/ 或 knowledge/ 并只留指针`)
  } else if (agentsChars > MAX_AGENTS_CHARS * 0.9) {
    warn(`全局提示词接近字符预算：当前 ${agentsChars} 字符 / 阈值 ${MAX_AGENTS_CHARS} 字符 / 剩余 ${MAX_AGENTS_CHARS - agentsChars} 字符；已用 ≥90%，下一条新增规则前先下沉到 skills/ 或 knowledge/ 并只留指针`)
  } else {
    ok.push(`全局提示词篇幅 ${agentsChars}/${MAX_AGENTS_CHARS} 字符（余 ${MAX_AGENTS_CHARS - agentsChars} 字符）`)
  }

  // 单条顶层规则长度：只判行首条目（"- "，无缩进），子条目与表格不在此列。
  let overLong = 0
  for (const [i, line] of agentsLines.entries()) {
    if (fenced[i] || !line.startsWith('- ')) continue
    const len = [...line].length
    if (len > MAX_RULE_CHARS) {
      overLong++
      warn(`全局提示词条目过长：AGENTS.md:${i + 1} ${len} 字符（上限 ${MAX_RULE_CHARS}）；先下沉再留指针`)
    }
  }
  if (!overLong) ok.push(`全局提示词单条长度均在 ${MAX_RULE_CHARS} 字符内`)
}

// ---------- 输出 ----------
if (!quiet) {
  for (const o of ok) console.log(`  ✓ ${o}`)
}
for (const w of warnings) console.log(`  ⚠️  ${w}`)
for (const e of errors) console.log(`  ✗ ${e}`)
console.log(`\n检查完成：${ok.length} 项通过 / ${warnings.length} 项警告 / ${errors.length} 项错误`)
process.exit(errors.length ? 1 : 0)
