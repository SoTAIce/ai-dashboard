#!/usr/bin/env bash
# 在服务器上运行：把 server/ 和 web/ 更新到 GitHub 上的最新版，然后重启。
#   sudo bash /opt/ai-dashboard/server/update.sh
# 口令（.env）和已有数据（state.json）不会动。更新前先备份，新版起不来就自动换回旧版。
# 看板不在 /opt/ai-dashboard，或服务不叫 ai-dashboard 时：
#   sudo DIR=/srv/dash SERVICE=dash bash update.sh
set -euo pipefail

DIR=${DIR:-/opt/ai-dashboard}
SERVICE=${SERVICE:-ai-dashboard}
FROM=${FROM:-https://codeload.github.com/SoTAIce/ai-dashboard/tar.gz/refs/heads/main}

die() { echo "✗ $*" >&2; exit 1; }

# 全部放在函数里：用 curl | bash 运行时，读完整个文件才开始做事，下载断了不会只做一半
tmp=
main() {
  [ -f "$DIR/server/server.mjs" ] || die "$DIR 里没有看板。用 DIR=你的文件夹 指明位置"
  [ -w "$DIR/server" ] && [ -w "$DIR" ] || die "没有权限写 $DIR，请在前面加 sudo"
  for x in node curl tar; do command -v "$x" >/dev/null || die "没有找到 $x，请先安装"; done
  [ "$(node -p 'parseInt(process.versions.node)')" -ge 18 ] || die "需要 Node.js 18 以上，现在是 $(node -v)"

  local port backup
  port=$(sed -n 's/^PORT=[^0-9]*\([0-9]\{1,\}\).*/\1/p' "$DIR/server/.env" 2>/dev/null | tail -1)
  port=${port:-8787}
  tmp=$(mktemp -d)
  trap 'rm -rf "$tmp"' EXIT INT TERM

  echo "· 下载最新版"
  curl -fsSL --retry 3 "$FROM" -o "$tmp/new.tgz" || die "下载失败，什么都没有改"
  mkdir "$tmp/new"
  tar -xzf "$tmp/new.tgz" -C "$tmp/new" --strip-components=1 || die "下载的文件不完整，什么都没有改"
  [ -f "$tmp/new/server/server.mjs" ] && [ -f "$tmp/new/web/index.html" ] || die "下载的内容不对，什么都没有改"
  rm -f "$tmp/new/server/.env" "$tmp/new/server/state.json" # 仓库里本来就没有，以防万一

  # 备份里有口令，只让自己读
  backup="$DIR/backup-$(date +%Y%m%d-%H%M%S)"
  echo "· 备份旧版到 $backup"
  mkdir -m 700 "$backup"
  cp -a "$DIR/server" "$DIR/web" "$backup/"

  echo "· 换上新版"
  put "$tmp/new"
  if ! command -v systemctl >/dev/null || ! systemctl cat "$SERVICE" >/dev/null 2>&1; then
    echo "✓ 文件已更新。没有找到名为 $SERVICE 的系统服务，请用你平时的办法重启看板"
    return
  fi
  if systemctl restart "$SERVICE" && healthy "$port"; then
    echo "✓ 更新完成，看板正在运行。确认没问题后可以删掉备份：$backup"
    return
  fi
  echo "✗ 新版没有正常启动，正在换回旧版" >&2
  put "$backup"
  systemctl restart "$SERVICE" && healthy "$port" old || die "旧版也没有启动，请看 journalctl -u $SERVICE -n 50"
  die "已换回旧版，看板照常运行。原因见 journalctl -u $SERVICE -n 50"
}

# put 换上 $1 里的程序，不碰 .env 和 state.json，文件归原来的用户所有
put() {
  local f
  for f in "$1"/server/*; do
    case ${f##*/} in state.json*) continue ;; esac
    cp -R "$f" "$DIR/server/"
    chown -R --reference="$DIR/server" "$DIR/server/${f##*/}" 2>/dev/null || true
  done
  rm -rf "$DIR/web.new"
  cp -R "$1/web" "$DIR/web.new"
  chown -R --reference="$DIR/web" "$DIR/web.new" 2>/dev/null || true
  rm -rf "$DIR/web"
  mv "$DIR/web.new" "$DIR/web"
}

# healthy 最多等 15 秒。新版还要有走势接口：没带口令时它回答 401，旧版回答 404
healthy() {
  local i code
  for i in $(seq 15); do
    sleep 1
    curl -fsS -m 3 "http://127.0.0.1:$1/api/health" >/dev/null 2>&1 || continue
    [ "${2:-}" = old ] && return 0
    code=$(curl -s -m 3 -o /dev/null -w '%{http_code}' "http://127.0.0.1:$1/api/quota-trend" || true)
    [ "$code" = 401 ] && return 0
  done
  return 1
}

main "$@"
