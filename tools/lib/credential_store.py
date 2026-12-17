"""Local Windows DPAPI credential vault. Never log secret values. get is for program pipes only.

Windows-only by construction: vault.dpapi is current-user DPAPI ciphertext produced by crypt32, so
crypt() raises RuntimeError on macOS/Linux (the compatibility module credential_store.mjs does the
same via a clear error). There is no cross-platform encryption backend; do not claim otherwise.

check is LENIENT by default: missing/invalid env is reported in the output but does NOT fail the
exit code, because this script is shared with the team repo where older registry.json files have no
env field. Locally, use `check --strict-env` to enforce the four-value env completeness.

env semantics = expiry boundary: what event invalidates the credential, NOT where it is stored.
 local   = follows THIS machine: valid while the machine exists (machine SSH keys, local device sessions)
 private = follows the PRIVATE OWN PROJECT: 业务平台 (owned, unrelated to employment)
 company = follows employment / company environment: invalid after leaving the job or the company network, must clear
 cloud   = follows the PERSONAL account: independent of both machine, project and employment
"""
import argparse,ctypes,json,os,sys,tempfile
from pathlib import Path
from ctypes import wintypes
try: from .tool_paths import get_config as _get_config,is_blank as _is_blank
except ImportError:
 try: from tool_paths import get_config as _get_config,is_blank as _is_blank
 except ImportError:
  sys.path.insert(0,str(Path(__file__).resolve().parent));from tool_paths import get_config as _get_config,is_blank as _is_blank
def credential_root():
 """与 credential_store.mjs 的 credentialRoot() 同源：配置内核按 AGENT_CREDENTIAL_HOME（环境变量）
 → <agentsHome>/config/local.json 的 paths.credentials-home（含 AGENT_LOCAL_CONFIG / 旧配置回退）取值，
 缺失时回退 ~/.agents/local/credentials。相对路径按当前目录解析，不做 ~ 展开。"""
 root=_get_config('paths.credentials-home',fallback=None)
 if _is_blank(root): root=str(Path.home()/'.agents/local/credentials')
 return Path(os.path.abspath(os.fspath(root)))
ROOT=credential_root()
ENVS=('local','private','company','cloud')
ENV_SEMANTICS='expiry-boundary'
# The same underlying credential may appear twice: a provider alias plus a DSH/DSH-runtime copy.
# Group by normalized key name so env drift between copies is reported as a warning.
KEY_ALIASES={'API12':'AI12','TWELVE':'TWELVEAI','GH':'GITHUB'}
# Bare business words appear in unrelated credentials (company domain account vs project test account);
# they must NOT collapse into one group, or env drift between different accounts would be reported as noise.
GENERIC_STEMS={'USERNAME','PASSWORD','TOKEN','USER','PASS','SECRET'}
def key_token(identifier):
 parts=identifier.split('/')
 if identifier.startswith(('dsh/refs/','project/runtime/')): name=parts[-1]
 elif identifier=='github/token': name='github'
 elif identifier.startswith('codex/') and len(parts)>2: name=parts[1]
 elif identifier.endswith('/api-key'): name=parts[0]
 else: name=parts[-1]
 name=name.upper().replace('-','_').replace(' ','_')
 for suf in ('_API_KEY','_TOKEN','API_KEY','TOKEN'):
  if name.endswith(suf): name=name[:-len(suf)]; break
 name=KEY_ALIASES.get(name,name)
 name=name.strip('_')
 if not name or name in GENERIC_STEMS: return identifier.upper().replace('/','_').replace('-','_')
 return name
class Blob(ctypes.Structure):
 _fields_=[('size',wintypes.DWORD),('data',ctypes.POINTER(ctypes.c_ubyte))]
def crypt(data,decrypt=False):
 if os.name!='nt': raise RuntimeError(f'Windows current-user DPAPI required; credential_store.py supports Windows only (os.name={os.name})')
 buf=ctypes.create_string_buffer(data); source=Blob(len(data),ctypes.cast(buf,ctypes.POINTER(ctypes.c_ubyte))); dest=Blob()
 fn=ctypes.windll.crypt32.CryptUnprotectData if decrypt else ctypes.windll.crypt32.CryptProtectData
 if decrypt: ok=fn(ctypes.byref(source),None,None,None,None,1,ctypes.byref(dest))
 else: ok=fn(ctypes.byref(source),'Agent credentials',None,None,None,1,ctypes.byref(dest))
 if not ok: raise ctypes.WinError()
 try:return ctypes.string_at(dest.data,dest.size)
 finally:ctypes.windll.kernel32.LocalFree(dest.data)
def load():
 p=credential_root()/'vault.dpapi'
 return json.loads(crypt(p.read_bytes(),True)) if p.exists() else {'version':1,'entries':{}}
def registry_meta():
 p=credential_root()/'registry.json'
 try: meta=json.loads(p.read_text(encoding='utf-8'))
 except Exception: return {}
 return {e.get('id'):e for e in meta.get('entries',[]) if e.get('id')}
def registry_envs(): return {i:e.get('env') for i,e in registry_meta().items()}
def save(vault):
 root=credential_root();root.mkdir(parents=True,exist_ok=True)
 payload=crypt(json.dumps(vault,ensure_ascii=False).encode())
 fd,name=tempfile.mkstemp(dir=root,suffix='.tmp')
 try:
  with os.fdopen(fd,'wb') as f:f.write(payload)
  os.replace(name,root/'vault.dpapi')
 finally:
  if Path(name).exists():Path(name).unlink()
 envs=registry_envs(); old=registry_meta(); entries=[]
 for i,e in vault['entries'].items():
  m={k:v for k,v in dict(id=i,**e).items() if k!='value'}
  o=old.get(i) or {}
  if o.get('env') in ENVS: m['env']=o['env']
  if not m.get('purpose') and o.get('purpose'): m['purpose']=o['purpose']
  entries.append(m)
 (root/'registry.json').write_text(json.dumps({'version':1,'entries':entries},ensure_ascii=False,indent=2),encoding='utf-8')
def get_credential(identifier):return load()['entries'].get(identifier,{}).get('value','')
def put(vault,identifier,value,source,purpose='',kind='secret'):
 if value is not None and str(value).strip():vault['entries'][identifier]={'value':str(value),'source':source,'purpose':purpose,'kind':kind}
def meta_rows():
 envs=registry_envs(); meta=registry_meta(); rows=[]
 for i,e in load()['entries'].items():
  r={k:v for k,v in dict(id=i,**e).items() if k!='value'}
  note=(meta.get(i) or {}).get('purpose')
  if note and not r.get('purpose'): r['purpose']=note
  r['env']=envs.get(i); rows.append(r)
 return rows
def env_check():
 ids=list(load()['entries']); envs=registry_envs()
 missing=[i for i in ids if not envs.get(i)]
 invalid=[(i,envs[i]) for i in ids if envs.get(i) and envs[i] not in ENVS]
 counts={x:sum(1 for i in ids if envs.get(i)==x) for x in ENVS}
 return {'complete':not missing and not invalid,'counts':counts,'missing':missing,'invalid':invalid}
def cross_registry_warnings():
 envs=registry_envs(); groups={}
 for i in load()['entries']: groups.setdefault(key_token(i),[]).append([i,envs.get(i)])
 return [{'key':k,'entries':v} for k,v in groups.items() if len(v)>1 and len({e for _,e in v})>1]
def main():
 p=argparse.ArgumentParser(description=__doc__);p.add_argument('action',choices=['list','get','set','check']);p.add_argument('id',nargs='?');p.add_argument('--source',default='stdin');p.add_argument('--env',choices=ENVS,help='list: only entries with this expiry boundary (local=machine, private=own project, company=employment, cloud=personal account)');p.add_argument('--group',action='store_true',help='list: group ids by expiry-boundary environment');p.add_argument('--strict-env',action='store_true',help='check: missing/invalid env fails with exit 1 (default is lenient for the shared team repo; recommended locally)');a=p.parse_args()
 if a.action=='list':
  rows=meta_rows()
  if a.env: rows=[r for r in rows if r['env']==a.env]
  if a.group:
   groups={x:[r['id'] for r in rows if r['env']==x] for x in ENVS}; missing=[r['id'] for r in rows if r['env'] not in ENVS]
   print(json.dumps({'semantics':ENV_SEMANTICS,'counts':{x:len(groups[x]) for x in ENVS},'total':len(rows),'missing':missing,'envs':groups},ensure_ascii=False))
  else:
   for r in rows: print(json.dumps(r,ensure_ascii=False))
  return 0
 elif a.action=='get':
  if not a.id: p.error('id required')
  value=get_credential(a.id)
  if sys.stdout.isatty():raise RuntimeError('Refusing to print a secret to a terminal')
  sys.stdout.write(value)
  return 0
 elif a.action=='set':
  if not a.id:p.error('id required')
  v=load();put(v,a.id,sys.stdin.read().rstrip('\r\n'),a.source);save(v);print('stored')
  return 0
 else:
  env=env_check(); print(json.dumps({'readable':True,'entries':len(load()['entries']),'encryption':'Windows DPAPI CurrentUser','env':env,'strict_env':a.strict_env,'cross_registry':{'semantics':ENV_SEMANTICS,'warnings':cross_registry_warnings()}},ensure_ascii=False))
  return 1 if (a.strict_env and not env['complete']) else 0
if __name__=='__main__':sys.exit(main())
