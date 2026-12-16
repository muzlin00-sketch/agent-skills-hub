#!/usr/bin/env bash
# 共享技能/知识库备份（macOS / Linux 入口）。等价于同目录的 backup-shared-agent-files.ps1，
# 实现只有一份：scripts/lib/backup_shared_agent_files.sh。
#
# 用法:
#   bash backup_shared_agent_files.sh            # 实际备份
#   bash backup_shared_agent_files.sh --dry-run  # 只校验路径与来源，不动文件
#
# 参数对照（Windows / pwsh 7 用 .ps1）：
#   .ps1 -DryRun                  ↔  .sh --dry-run
#   .ps1 -ActiveRetentionCount 7  ↔  .sh --retention 7
#   .ps1 -BackupRoot <目录>       ↔  .sh --backup-root <目录>
#   .ps1 -AgentsRoot <目录>       ↔  .sh --agents-root <目录>
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd -P)"
exec bash "$HERE/../../../scripts/lib/backup_shared_agent_files.sh" "$@"
