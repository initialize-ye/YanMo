#!/usr/bin/env bash
# 研墨 AI —— 服务器端部署脚本（可被 GitHub Actions 或手动调用）
# 作用：拉取最新代码 → 按需安装依赖 → 构建 → 重启服务 → 健康检查 →（失败则回滚）
#
# 用法：bash /srv/yanmo/app/deploy/deploy.sh
# 可调环境变量：APP_DIR(默认 /srv/yanmo/app) BRANCH(默认 main) RUN_USER(默认 yanmo)
#
# 可以用 root 执行，也可以直接用 RUN_USER 执行：
# 后者只需要 sudo 免密放行 systemctl（restart / is-active），见 deploy/README.md 8.1。

set -euo pipefail

APP_DIR="${APP_DIR:-/srv/yanmo/app}"
BRANCH="${BRANCH:-main}"
RUN_USER="${RUN_USER:-yanmo}"

# root 执行时用 sudo 切到运行用户；已经是运行用户时不再套 sudo，避免 CI 卡在密码提示上。
if [ "$(id -un)" = "$RUN_USER" ]; then
  as_user() { bash -lc "cd '$APP_DIR' && $*"; }
  SUDO=""
else
  as_user() { sudo -u "$RUN_USER" -H bash -lc "cd '$APP_DIR' && $*"; }
  SUDO="sudo"
fi

# 允许对属主不同的仓库执行 git（避免 dubious ownership 报错）
as_user "git config --global --add safe.directory '$APP_DIR'" >/dev/null 2>&1 || true

echo "==> [1/7] 记录当前版本"
PREV="$(as_user "git rev-parse HEAD" 2>/dev/null || echo "")"
echo "prev=$PREV"

echo "==> [2/7] 拉取 origin/$BRANCH"
as_user "git fetch --prune origin"
as_user "git reset --hard origin/$BRANCH"
NEW="$(as_user "git rev-parse HEAD")"
echo "new=$NEW"

healthy() {
  curl -fsS --max-time 4 http://127.0.0.1:3000/api/version 2>/dev/null |
    node -e 'try { const v=JSON.parse(require("fs").readFileSync(0,"utf8"));
      if (v.name!=="yanmo-ai" || !/^[0-9a-f]{7,40}$/.test(v.commit) || !process.argv[1].startsWith(v.commit)) process.exit(1);
    } catch { process.exit(1); }' "$1"
}

if [ "$PREV" = "$NEW" ] && $SUDO systemctl is-active --quiet yanmo && healthy "$NEW"; then
  echo "==> 代码无变化且服务正常，跳过重建"
  exit 0
fi

echo "==> [3/7] 依赖（package-lock 变化时才 npm ci）"
LOCK_HASH_FILE=".next/.deploy-lock-hash"
CUR_HASH="$(sha256sum "$APP_DIR/package-lock.json" | awk '{print $1}')"
PREV_HASH="$(as_user "cat '$LOCK_HASH_FILE'" 2>/dev/null || echo "")"
if [ "$CUR_HASH" != "$PREV_HASH" ]; then
  echo "    lock 有变化，执行 npm ci"
  as_user "npm ci --no-audit --no-fund"
  as_user "mkdir -p .next && printf '%s' '$CUR_HASH' > '$LOCK_HASH_FILE'"
else
  echo "    lock 未变，跳过 npm ci"
fi

echo "==> [4/7] 在隔离目录构建，保留正在使用的文件"
STAGE="$(as_user 'mktemp -d .release-XXXXXXXXXX')"
[[ "$STAGE" =~ ^\.release-[A-Za-z0-9]{10}$ ]] || exit 1
cleanup() {
  # 只清理本轮临时目录。切换中断时保留旧构建。
  if [ ! -e "$APP_DIR/$STAGE/previous" ]; then
    as_user "rm -rf -- '$STAGE'"
  fi
}
trap cleanup EXIT
as_user "set -eo pipefail
  git archive HEAD | tar -x -C '$STAGE'
  cp -a --reflink=auto node_modules '$STAGE/'
  cd '$STAGE'
  BUILD_COMMIT='${NEW:0:7}' NODE_OPTIONS=--max-old-space-size=2560 npm run build
  npm run prepare:standalone
  test -s .next/standalone/server.js
  test -d .next/standalone/.next/static"

echo "==> [5/7] 切换运行目录"
as_user "test ! -e .next/standalone/data" || { echo "请先迁出服务目录内的数据"; exit 1; }
if [ -d "$APP_DIR/.next/standalone" ]; then
  as_user "mv .next/standalone '$STAGE/previous'"
fi
if ! as_user "mv '$STAGE/.next/standalone' .next/standalone"; then
  as_user "mv '$STAGE/previous' .next/standalone"
  exit 1
fi

echo "==> [6/7] 重启并核对运行中的提交"
if $SUDO systemctl restart yanmo; then
  for i in $(seq 1 30); do
    if healthy "$NEW"; then
      echo "==> [7/7] 部署成功：$NEW"
      $SUDO systemctl is-active yanmo
      if [ -d "$APP_DIR/$STAGE/previous" ]; then
        as_user "mv '$STAGE/previous' '$STAGE/retired'"
      fi
      exit 0
    fi
    sleep 2
  done
fi

echo "健康检查失败，恢复上一份运行目录"
if [ -d "$APP_DIR/$STAGE/previous" ]; then
  as_user "mv .next/standalone '$STAGE/failed' && mv '$STAGE/previous' .next/standalone"
  $SUDO systemctl restart yanmo
  for i in $(seq 1 20); do
    if curl -fsS -m 3 http://127.0.0.1:3000/api/version; then echo "已恢复上一份构建"; exit 1; fi
    sleep 2
  done
fi
echo "请查看 journalctl -u yanmo"
exit 1
