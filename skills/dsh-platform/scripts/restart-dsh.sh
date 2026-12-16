#!/usr/bin/env bash
# 重启 DeepSeek Harness 桌面版，并在起不来时自动回滚配置（macOS 版，对应 restart-dsh.ps1）
#
# ZERO ARGUMENTS。所有设置写在下面的 settings 块里，不传参数。
#
# 为什么必须脱离会话执行
#   本脚本会退出 DeepSeek Harness（包括承载当前会话的进程）。在会话里前台执行，
#   脚本会把自己和目标一起收走。macOS 没有 setsid，用 python3 os.setsid() 建新会话：
#
#   python3 -c "import os,subprocess; os.setsid(); subprocess.Popen(
#       ['bash', '$HOME/.agents/skills/dsh-platform/scripts/restart-dsh.sh'],
#       stdout=open('$HOME/.dsh/restart.log','a'), stderr=subprocess.STDOUT)"
#
# 与 .ps1 一致的规则
#   1. 不用固定端口判健康：DSH Web 端口每次启动都变。macOS 判据是「应用主进程存在」，
#      且主进程旁已拉起 dsh-desktop-host（说明运行时真的起来了，而不是只剩个空壳）。
#   2. 回滚目标必须是「上一次启动成功的配置」：验证通过后刷新快照，而不是一直用老备份。
#   3. 进程退出码只说明脚本跑到哪，必须回读日志确认 RESULT 行。

set -uo pipefail

# ---------------- settings ----------------
PROF_DIR="$HOME/.dsh/profiles/desktop"
APP_PATH="/Applications/DeepSeek Harness.app"
MAIN_BIN="$APP_PATH/Contents/MacOS/DeepSeek Harness"
CONFIG="$PROF_DIR/cordis.patch.yml"
BACKUP="$PROF_DIR/cordis.patch.yml.rollback"
LOG_FILE="$HOME/.dsh/restart.log"
GRACE_SEC=45
EXPECT='alwaysLoaded'
HEALTH_TIMEOUT=120
# ------------------------------------------

mkdir -p "$(dirname "$LOG_FILE")"

log() {
  printf '[%s] %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$*" >> "$LOG_FILE"
}

# 精确匹配可执行路径，避免把 Helper / Renderer 子进程当成宿主。
main_pids() {
  # 不用 pgrep -f 的 ^...$ 锚点（ps 的进程名格式不稳定），改用内容匹配并排除子进程与自身的 awk 命令行
  ps -Ao pid=,command= | awk -v b="$MAIN_BIN" '
    index($0, " " b) && index($0, "Helper") == 0 && index($0, "desktop-host") == 0 && $0 !~ /awk -v b/ { print $1 }'
}
main_running() { [ -n "$(main_pids)" ]; }
host_pids() { ps -Ao pid=,command= | grep -F 'dsh-desktop-host/lib/index.js' | grep -v grep | awk '{ print $1 }'; }
host_running() { [ -n "$(host_pids)" ]; }
app_running() { [ -n "$(main_pids)" ]; }

test_healthy() {
  local deadline=$(( $(date +%s) + HEALTH_TIMEOUT ))
  local note='not started'
  while [ "$(date +%s)" -lt "$deadline" ]; do
    sleep 3
    if host_running; then
      log 'health: up, desktop host running'
      return 0
    fi
    if main_running; then note='main process alive, desktop host not yet'; else note='no main process'; fi
  done
  log "health: timeout, last state: $note"
  return 1
}

stop_app() {
  if ! app_running; then log 'stop: no process running'; return 0; fi
  log "stop: graceful quit of $(main_pids | tr '\n' ' ')"
  osascript -e 'tell application "DeepSeek Harness" to quit' >/dev/null 2>&1 || true
  for _ in $(seq 1 10); do
    sleep 1
    app_running || { log 'stop: exited gracefully'; return 0; }
  done
  log 'stop: force kill'
  ps -Ao pid=,command= | grep -F "$APP_PATH/Contents/" | grep -v grep | awk '{ print $1 }' | xargs -r kill -9 2>/dev/null || true
  sleep 5
  if app_running; then log 'stop: WARNING main process still alive'; else log 'stop: done'; fi
}

start_app() {
  if [ ! -x "$MAIN_BIN" ]; then
    log "start: FATAL app missing: $MAIN_BIN"
    return 1
  fi
  open -a "$APP_PATH" >/dev/null 2>&1
  log 'start: launched'
  return 0
}

log '================ restart requested ================'
log "config : $CONFIG"
log "backup : $BACKUP"

if [ ! -f "$CONFIG" ]; then
  log 'FATAL: config missing, aborting without touching anything'
  exit 1
fi
if [ ! -f "$BACKUP" ]; then
  log 'FATAL: no rollback backup at the expected path, refusing to restart'
  exit 1
fi

log "grace: waiting ${GRACE_SEC}s so the outgoing turn can be saved"
sleep "$GRACE_SEC"

log '--- attempt 1: new config ---'
stop_app
start_app || log 'attempt 1: launch failed'

if test_healthy; then
  # DSH 启动时可能重写配置文件，确认我们的改动还在
  sleep 8
  if grep -qF "$EXPECT" "$CONFIG" 2>/dev/null; then
    log "verify: expected pattern still present: $EXPECT"
    if cp -f "$CONFIG" "$BACKUP" 2>/dev/null; then
      log 'snapshot: rollback target refreshed from the booted config'
    else
      log 'snapshot: WARNING could not refresh rollback target'
    fi
  else
    log "verify: WARNING expected pattern MISSING after startup: $EXPECT"
    log 'snapshot: NOT refreshed, keeping the previous rollback target'
  fi
  log 'RESULT: SUCCESS with new config'
  log '================ done ================'
  exit 0
fi

log 'attempt 1 did NOT come up healthy; rolling back config'
stop_app
if cp -f "$BACKUP" "$CONFIG" 2>/dev/null; then
  log 'rollback: backup restored over config'
else
  log 'rollback: FAILED to restore'
fi

start_app || log 'attempt 2: launch failed'
if test_healthy; then
  log 'RESULT: ROLLED BACK, app running on previous config'
  log '================ done ================'
  exit 0
fi

log 'RESULT: FAILED BOTH - app is not running. Manual start needed.'
log '================ done ================'
exit 1
