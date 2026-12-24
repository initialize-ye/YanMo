#!/usr/bin/env bash
# 研墨 AI —— 数据目录备份（建议交给 systemd timer 每日执行）
# 用法：sudo bash /srv/yanmo/app/deploy/backup.sh
# 可调环境变量：DATA_DIR(默认 /srv/yanmo/data) BACKUP_DIR(默认 /srv/yanmo/backup) KEEP(默认 7)
#
# 恢复：sudo systemctl stop yanmo && sudo tar xzf <备份包> -C /srv/yanmo && sudo systemctl start yanmo

set -euo pipefail

DATA_DIR="${DATA_DIR:-/srv/yanmo/data}"
BACKUP_DIR="${BACKUP_DIR:-/srv/yanmo/backup}"
KEEP="${KEEP:-7}"

if [ ! -d "$DATA_DIR" ]; then
  echo "数据目录不存在：$DATA_DIR" >&2
  exit 1
fi

mkdir -p "$BACKUP_DIR"
STAMP="$(date +%Y%m%d-%H%M%S)"
TARGET="$BACKUP_DIR/yanmo-data-$STAMP.tgz"
TMP="$TARGET.tmp"

# 先写临时文件、校验能正常列出内容再改名，避免中断后留下半个包被当成有效备份。
tar czf "$TMP" -C "$(dirname "$DATA_DIR")" "$(basename "$DATA_DIR")"
tar tzf "$TMP" >/dev/null
mv "$TMP" "$TARGET"

# 只保留最近 KEEP 份。
find "$BACKUP_DIR" -maxdepth 1 -name 'yanmo-data-*.tgz' -printf '%T@ %p\n' \
  | sort -rn \
  | tail -n +$((KEEP + 1)) \
  | cut -d' ' -f2- \
  | while read -r old; do rm -f "$old"; done

echo "备份完成：$TARGET（保留最近 $KEEP 份）"
