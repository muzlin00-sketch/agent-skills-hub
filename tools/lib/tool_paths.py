#!/usr/bin/env python3
"""环境变量与本机配置的统一解析内核（Python 侧；与 tools/lib/config.mjs 逐条对齐）。

单一真相源是仓库根的 config/registry.json。本模块只做取值，不做登记：
指到哪个配置文件、认哪些旧环境变量与旧配置键、默认值是什么，全部来自注册表。

取值优先级（与 Node 侧完全一致）：
    1. override            调用方显式给的值
    2. 规范环境变量           registry 的 env 字段
    3. 兼容环境变量别名       registry 的 envAliases
    4. 本机配置文件           显式传入的 file > AGENT_LOCAL_CONFIG > AGENT_TOOL_PATHS >
                            <agentsHome>/config/local.json > 只读回退 <agentsHome>/config/tool-paths.json
                            （同时认 configAliases，如 host.profile 的旧键 paths.profile）
    5. registry 默认值        registry 的 default
    6. fallback             调用方兜底值

用法：
    from tool_paths import tool_path
    model = os.environ.get('BIREFNET_MODEL_DIR') or tool_path('models.birefnet-matting')
    # 或者让内核自己按优先级取（推荐，环境变量与旧别名都由注册表决定）
    model = get_config('models.birefnet-matting')
命令行：
    python3 tools/lib/tool_paths.py get <配置键> [--json]
    python3 tools/lib/tool_paths.py list [--json]
    python3 tools/lib/tool_paths.py --help
"""
import json
import os
import sys
from pathlib import Path

__all__ = [
    'load_registry',
    'registry_key',
    'resolve_agents_home',
    'resolve_config_file',
    'load_local_config',
    'get_config',
    'explain_config',
    'require_config',
    'tool_paths',
    'tool_path',
    'tool_paths_file',
    'is_blank',
    'mask_secret',
    'LEGACY_NAME',
    'LOCAL_NAME',
]

_HERE = Path(__file__).resolve().parent
REPO_ROOT = _HERE.parent.parent
REGISTRY_FILE = REPO_ROOT / 'config' / 'registry.json'
LEGACY_NAME = 'tool-paths.json'
LOCAL_NAME = 'local.json'
MIGRATE_HINT_ENV = 'AGENT_CONFIG_QUIET'

_registry_cache = None
_local_cache = {}
_warned = set()


# ---------------------------------------------------------------- 基础工具

def is_blank(value):
    """空值判定：None / 空串 / 空数组算「没配」；False 与 0 算有值（与 Node 侧一致）。"""
    if value is None:
        return True
    if isinstance(value, str):
        return value.strip() == ''
    if isinstance(value, (list, tuple)):
        return len(value) == 0
    return False


def load_registry(path=None):
    """读 config/registry.json（进程内缓存）。缺失或坏 JSON 直接抛错——它是真相源，不能静默降级。"""
    global _registry_cache
    target = Path(path) if path else REGISTRY_FILE
    if path is None and _registry_cache is not None:
        return _registry_cache
    try:
        parsed = json.loads(target.read_text(encoding='utf-8'))
    except FileNotFoundError:
        raise RuntimeError(f'读不到配置注册表：{target}；它是环境变量与本机配置的唯一真相源，缺失时所有取值都不可信')
    except json.JSONDecodeError as exc:
        raise RuntimeError(f'配置注册表不是合法 JSON：{target}（{exc}）')
    by_key = {}
    by_env = {}
    for item in parsed.get('keys') or []:
        if not isinstance(item, dict) or not isinstance(item.get('key'), str):
            continue
        by_key[item['key']] = item
        envs = [item.get('env')] + list(item.get('envAliases') or [])
        for env in envs:
            if isinstance(env, str) and env and env not in by_env:
                by_env[env] = item['key']
    registry = dict(parsed)
    registry['_by_key'] = by_key
    registry['_by_env'] = by_env
    if path is None:
        _registry_cache = registry
    return registry


def registry_key(key):
    """取单条键定义；未登记返回 None。"""
    return load_registry()['_by_key'].get(key)


REGISTRY_FIELDS = ('key', 'domain', 'env', 'envAliases', 'configAliases', 'type', 'enum',
                   'default', 'sensitive', 'platforms', 'scope', 'owners', 'description')
REGISTRY_TYPES = ('string', 'path', 'path[]', 'url', 'number', 'integer', 'boolean', 'enum',
                  'secret', 'object', 'string[]')


def validate_registry():
    """校验注册表结构，返回问题列表（空列表 = 通过）。

    与 Node 侧 validateRegistry 的口径一致：字段齐全、类型合法、环境变量不撞名、
    secret 必须 sensitive 且无默认值。JSON Schema 的落地校验仍以 Node 侧为准，
    这里只保证「Python 消费方能安全读」这一条底线。
    """
    registry = load_registry()
    problems = []
    domains = [d.get('id') for d in registry.get('domains') or [] if isinstance(d, dict)]
    if not domains:
        problems.append('没有声明任何域（domains 为空）')
    owners = {}
    for item in registry['keys']:
        key = item.get('key')
        for field in REGISTRY_FIELDS:
            if field not in item:
                problems.append(f'{key} 缺少字段 {field}')
        if item.get('domain') not in domains:
            problems.append(f'{key} 的域 {item.get("domain")} 未在 domains 中声明')
        if item.get('type') not in REGISTRY_TYPES:
            problems.append(f'{key} 的类型 {item.get("type")} 不受支持')
        if item.get('type') == 'enum' and not item.get('enum'):
            problems.append(f'{key} 是 enum 但没给取值表')
        for env in [item.get('env')] + list(item.get('envAliases') or []):
            if not isinstance(env, str) or not env:
                continue
            if env in owners and owners[env] != key:
                problems.append(f'环境变量 {env} 同时属于 {owners[env]} 与 {key}')
            owners.setdefault(env, key)
    for item in registry['keys']:
        if str(item.get('key', '')).startswith('secrets.') or item.get('type') == 'secret':
            if item.get('sensitive') is not True or item.get('default') is not None:
                problems.append(f'{item.get("key")} 是密钥，必须 sensitive=true 且 default=null')
    for item in registry['keys']:
        for alias in item.get('configAliases') or []:
            if alias not in registry['_by_key']:
                problems.append(f'{item.get("key")} 的配置别名 {alias} 未登记')
    return problems


def _env_value(name):
    raw = os.environ.get(name)
    return None if is_blank(raw) else raw


def _split_dotted(dotted):
    """把点号路径切段；`tools.comfyui.port` 这类键里若含点号的真实字段名，按最长前缀回退匹配。"""
    return str(dotted).split('.')


def _dig(obj, dotted):
    """按点号取嵌套值（配置里字段名可能自带点号，如 {'topaz.home': ...}）。"""
    parts = _split_dotted(dotted)
    cur = obj
    for part in parts:
        if not isinstance(cur, dict) or part not in cur:
            return None
        cur = cur[part]
    return cur


def _dig_flexible(obj, dotted):
    """先按整段嵌套找，找不到再按「逐段拼回字段名」找：兼容 {'tools': {'topaz.home': v}} 与 {'tools': {'topaz': {'home': v}}}。"""
    direct = _dig(obj, dotted)
    if direct is not None:
        return direct
    parts = _split_dotted(dotted)
    for split_at in range(len(parts) - 1, 0, -1):
        head = '.'.join(parts[:split_at])
        tail = '.'.join(parts[split_at:])
        node = _dig(obj, head)
        if isinstance(node, dict) and tail in node:
            return node[tail]
    return None


def coerce(value, type_name):
    """按声明类型归一；转换失败保持原值（交由 validate 报错）。"""
    if value is None:
        return value
    if type_name in ('number', 'integer'):
        if isinstance(value, bool):
            return value
        if isinstance(value, (int, float)):
            return int(value) if type_name == 'integer' else value
        try:
            number = float(str(value).strip())
        except (TypeError, ValueError):
            return value
        return int(number) if type_name == 'integer' else number
    if type_name == 'boolean':
        if isinstance(value, bool):
            return value
        text = str(value).strip().lower()
        if text in ('1', 'true', 'yes', 'on'):
            return True
        if text in ('0', 'false', 'no', 'off'):
            return False
        return value
    if type_name in ('path[]', 'string[]'):
        if isinstance(value, list):
            return value
        return [x.strip() for x in str(value).split(os.pathsep) if x.strip()]
    return value


# ---------------------------------------------------------------- agentsHome / 配置文件定位

def _looks_like_agents_home(value):
    return Path(value).expanduser().resolve().name == '.agents'


def _finish(value):
    path = Path(value).expanduser().resolve()
    return path if _looks_like_agents_home(path) else path / '.agents'


def resolve_agents_home(home=None, agents_home=None):
    """解析 agentsHome —— 即 ~/.agents 本体（不是 $HOME）。口径与 Node 侧 resolveAgentsHome 一致。

    home 参数排在环境变量之前：测试用 home 做隔离时必须真的隔离。
    """
    if not is_blank(agents_home):
        return _finish(agents_home)
    if not is_blank(home):
        return _finish(home)
    asset_home = _env_value('AGENT_ASSET_HOME')
    if asset_home and _looks_like_agents_home(asset_home):
        return Path(asset_home).expanduser().resolve()
    agent_home = _env_value('AGENT_HOME')
    if agent_home:
        return _finish(agent_home)
    if asset_home:
        return _finish(asset_home)
    return Path.home() / '.agents'


def resolve_config_file(home=None, agents_home=None, file=None):
    """解析本机配置文件路径，返回 (path, source, legacy, agents_home)。"""
    base = resolve_agents_home(home=home, agents_home=agents_home)
    primary = base / 'config' / LOCAL_NAME
    legacy = base / 'config' / LEGACY_NAME
    candidates = []
    if not is_blank(file):
        candidates.append((Path(file).expanduser().resolve(), 'file'))
    env_local = _env_value('AGENT_LOCAL_CONFIG')
    env_legacy = _env_value('AGENT_TOOL_PATHS')
    if env_local:
        candidates.append((Path(env_local).expanduser().resolve(), 'AGENT_LOCAL_CONFIG'))
    if env_legacy and env_legacy != env_local:
        candidates.append((Path(env_legacy).expanduser().resolve(), 'AGENT_TOOL_PATHS'))
    candidates.append((primary, 'local.json'))
    for path, source in candidates:
        if path.exists():
            return path, source, False, base
    if legacy.exists():
        return legacy, 'tool-paths.json(旧版回退)', True, base
    return primary, 'local.json(未创建)', False, base


def _warn_once(ident, message):
    if ident in _warned:
        return
    _warned.add(ident)
    # 一律走 stderr：stdout 留给真正的结果，提示污染 stdout 会弄坏管道消费。
    sys.stderr.write(message + '\n')


def _maybe_migration_hint(path, legacy, agents_home, quiet=False):
    if not legacy or quiet:
        return
    if _env_value(MIGRATE_HINT_ENV) == '1':
        return
    if _env_value('AGENT_LOCAL_CONFIG') or _env_value('AGENT_TOOL_PATHS'):
        return
    target = Path(agents_home) / 'config' / LOCAL_NAME
    _warn_once(
        f'migrate:{path}',
        '\n'.join([
            f'[config] 正在只读回退旧配置 {path}',
            f'[config] 新版本用 {target} 作为本机配置文件；运行 `node {REPO_ROOT}/tools/lib/config.mjs migrate` 无损迁移（会先备份旧文件）。',
            f'[config] 想关掉这条提示：设置 {MIGRATE_HINT_ENV}=1。',
        ]),
    )


def load_local_config(home=None, agents_home=None, file=None, quiet=False):
    """读本机配置，返回 dict：{file, data, exists, source, legacy, agents_home}。"""
    key = (str(home), str(agents_home), str(file), bool(quiet))
    if key in _local_cache:
        return _local_cache[key]
    path, source, legacy, base = resolve_config_file(home=home, agents_home=agents_home, file=file)
    if not path.exists():
        result = {'file': path, 'data': {}, 'exists': False, 'source': source, 'legacy': False, 'agents_home': base}
        _local_cache[key] = result
        return result
    try:
        data = json.loads(path.read_text(encoding='utf-8'))
    except json.JSONDecodeError as exc:
        raise RuntimeError(f'本机配置文件不是合法 JSON：{path}（{exc}）')
    if not isinstance(data, dict):
        raise RuntimeError(f'本机配置文件顶层必须是对象：{path}')
    _maybe_migration_hint(path, legacy, base, quiet=quiet)
    result = {'file': path, 'data': data, 'exists': True, 'source': source, 'legacy': legacy, 'agents_home': base}
    _local_cache[key] = result
    return result


def _from_local(data, definition):
    """按「本键 + configAliases」在本机配置里找值；密钥永不从本机配置读。"""
    if not definition:
        return None
    if definition['key'].startswith('secrets.'):
        return None
    for candidate in [definition['key']] + list(definition.get('configAliases') or []):
        value = _dig_flexible(data, candidate)
        if not is_blank(value):
            return value, candidate
    return None


# ---------------------------------------------------------------- 取值

def explain_config(key, override=None, fallback=None, home=None, agents_home=None, file=None):
    """带出处的取值，返回 {key, value, source, sensitive, definition}。"""
    definition = registry_key(key)
    sensitive = bool(definition and (definition.get('sensitive') or definition.get('type') == 'secret'))

    def out(value, source):
        return {'key': key, 'value': value, 'source': source, 'sensitive': sensitive, 'definition': definition}

    if not is_blank(override):
        return out(coerce(override, definition.get('type') if definition else None), 'override')
    if definition:
        for env in [definition.get('env')] + list(definition.get('envAliases') or []):
            if not env:
                continue
            value = _env_value(env)
            if value is not None:
                return out(coerce(value, definition.get('type')), f'env:{env}')
    local = load_local_config(home=home, agents_home=agents_home, file=file)
    hit = _from_local(local['data'], definition)
    if hit:
        return out(coerce(hit[0], definition.get('type') if definition else None),
                   f'{"legacy" if local["legacy"] else "local"}:{hit[1]}')
    if definition and not is_blank(definition.get('default')):
        return out(coerce(definition.get('default'), definition.get('type')), 'registry-default')
    if not definition and not is_blank(key):
        value = _dig_flexible(local['data'], key)
        if not is_blank(value):
            return out(value, f'{"legacy" if local["legacy"] else "local"}:{key}')
    if not is_blank(fallback):
        return out(fallback, 'fallback')
    return out(None, 'unset' if definition else 'unregistered')


def get_config(key, override=None, fallback=None, home=None, agents_home=None, file=None):
    """按统一优先级取一个配置值（已按注册表声明的类型归一）。"""
    return explain_config(key, override=override, fallback=fallback, home=home, agents_home=agents_home, file=file)['value']


def require_config(key, override=None, home=None, agents_home=None, file=None):
    """必填取值：缺值时抛带「配置键名 + 环境变量名 + 本机配置路径」的可执行引导错。"""
    info = explain_config(key, override=override, home=home, agents_home=agents_home, file=file)
    if not is_blank(info['value']):
        return info['value']
    definition = info['definition']
    local = load_local_config(home=home, agents_home=agents_home, file=file, quiet=True)
    lines = [f"缺少必需的配置：{key}（{definition['description'] if definition else '未在 config/registry.json 登记'}）"]
    if definition:
        envs = [e for e in [definition.get('env')] + list(definition.get('envAliases') or []) if e]
        lines.append(f"  全部环境变量名：{' / '.join(envs) or '无（只支持本机配置文件）'}")
    if key.startswith('secrets.'):
        lines.append('  密钥只能来自环境变量或 runtime 配置文件，不能写进本机配置')
    else:
        lines.append(f"  本机配置文件：{local['file']}{'' if local['exists'] else '（尚未创建）'}")
        if definition and definition.get('env'):
            lines.append(f"    1) 环境变量：export {definition['env']}=<值>")
        lines.append(f"    2) 本机配置：在该文件写入 {local_snippet(key)}")
    raise RuntimeError('\n'.join(lines))


def local_snippet(key, value='<值>'):
    """把点号键渲染成可直接粘进本机配置的 JSON 片段（中间层自动展开）。"""
    node = value
    for part in reversed(_split_dotted(key)):
        node = {part: node}
    return json.dumps(node, ensure_ascii=False)


def mask_secret(value):
    """打码：保留首尾便于辨认是否是同一个 key，中间不泄露。"""
    if is_blank(value):
        return None
    text = str(value)
    if len(text) <= 8:
        return '*' * max(4, len(text))
    return text[:3] + '*' * max(4, len(text) - 6) + text[-3:]


def list_resolved(home=None, agents_home=None, file=None):
    """列出全部键的解析结果（敏感项打码）。"""
    local = load_local_config(home=home, agents_home=agents_home, file=file)
    entries = []
    for definition in load_registry()['keys']:
        info = explain_config(definition['key'], home=home, agents_home=agents_home, file=file)
        entries.append({
            'key': definition['key'],
            'domain': definition.get('domain'),
            'type': definition.get('type'),
            'source': info['source'],
            'sensitive': info['sensitive'],
            'value': mask_secret(info['value']) if info['sensitive'] else info['value'],
        })
    return {'config_file': str(local['file']), 'source': local['source'], 'entries': entries}


# ---------------------------------------------------------------- 兼容入口

def tool_paths(home=None):
    """读取整份本机配置（进程内缓存）。配置缺失视为空对象。"""
    return load_local_config(home=home)['data']


def tool_paths_file(home=None):
    """实际生效的配置文件路径；没有则 None。"""
    local = load_local_config(home=home)
    return str(local['file']) if local['exists'] else None


def tool_path(dotted, fallback=None, home=None):
    """按点号路径取值，缺失时返回 fallback（与历史签名兼容）。"""
    return get_config(dotted, fallback=fallback, home=home)


# ---------------------------------------------------------------- CLI

USAGE = '\n'.join([
    '用法: python3 tools/lib/tool_paths.py <命令> [参数]',
    '',
    '命令:',
    '  get <配置键>   取一个配置值（如 models.birefnet-matting），缺值时以 1 退出',
    '  list           列出全部配置键的解析结果与出处（敏感项打码）',
    '  validate       只校验 config/registry.json 的结构（不需要本机配置）',
    '',
    '选项:',
    '  --json         JSON 输出',
    '  --home <目录>  按该用户目录隔离定位',
    '  -h, --help     显示本帮助',
    '',
    '取值顺序: 环境变量 > 兼容旧环境变量 > 本机配置（local.json，缺失回退 tool-paths.json）> 注册表默认值。',
])


def main(argv):
    # Windows 管道默认用本地码页输出中文，调用方按 UTF-8 读取时会乱码或抛编码错误。
    # CLI 的 stdout/stderr 统一按 UTF-8 输出；仅作用于本进程，不改变库调用方的编码设置。
    for stream in (sys.stdout, sys.stderr):
        try:
            if hasattr(stream, 'reconfigure'):
                stream.reconfigure(encoding='utf-8')
        except (AttributeError, ValueError):
            pass
    command = None
    positional = []
    as_json = False
    home = None
    index = 0
    while index < len(argv):
        arg = argv[index]
        if arg in ('-h', '--help'):
            print(USAGE)
            return 0
        if arg == '--json':
            as_json = True
        elif arg == '--home':
            index += 1
            if index >= len(argv) or argv[index].startswith('--'):
                sys.stderr.write('参数 --home 缺少取值\n')
                return 1
            home = argv[index]
        elif arg.startswith('-'):
            sys.stderr.write(f'未知参数: {arg}（可用 --json / --home / --help）\n')
            return 1
        elif command is None:
            command = arg
        else:
            positional.append(arg)
        index += 1

    if command is None:
        print(USAGE)
        return 0
    if command == 'get':
        if not positional:
            sys.stderr.write('缺少配置键：用法 python3 tools/lib/tool_paths.py get <配置键>\n')
            return 1
        key = positional[0]
        info = explain_config(key, home=home)
        if is_blank(info['value']):
            try:
                require_config(key, home=home)
            except RuntimeError as exc:
                sys.stderr.write(str(exc) + '\n')
                return 1
        if as_json:
            print(json.dumps({'key': key, 'value': info['value'], 'source': info['source']}, ensure_ascii=False, indent=2))
        else:
            value = info['value']
            print(value if isinstance(value, str) else json.dumps(value, ensure_ascii=False))
        return 0
    if command == 'validate':
        problems = validate_registry()
        if as_json:
            print(json.dumps({'ok': not problems, 'errors': problems}, ensure_ascii=False, indent=2))
        elif problems:
            print('注册表校验失败：')
            for item in problems:
                print(f'  ERROR {item}')
        else:
            print('注册表结构完整')
        return 0 if not problems else 1
    if command == 'list':
        result = list_resolved(home=home)
        if as_json:
            print(json.dumps(result, ensure_ascii=False, indent=2, default=str))
        else:
            print(f"# 本机配置：{result['config_file']}（{result['source']}）")
            domain = None
            for entry in sorted(result['entries'], key=lambda e: e['domain']):
                if entry['domain'] != domain:
                    domain = entry['domain']
                    print(f"\n[{domain}]")
                value = entry['value']
                shown = '(未设置)' if value is None else value if isinstance(value, str) else json.dumps(value, ensure_ascii=False)
                print(f"{entry['key']} = {shown}  ← {entry['source']}")
        return 0
    sys.stderr.write(f'未知命令: {command}（可用 get / list / validate）\n')
    return 1


if __name__ == '__main__':
    try:
        sys.exit(main(sys.argv[1:]))
    except RuntimeError as exc:
        sys.stderr.write(str(exc) + '\n')
        sys.exit(1)
