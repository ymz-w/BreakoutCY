#!/usr/bin/env bash
# Termux 服务器包一键依赖安装脚本（WebHeadless + simlan）
#
# 作用：
#   1. 把包内文件复制到 ~/tsr
#   2. 分别运行 WebHeadless 与 simlan 的 setup-termux.sh（只安装依赖，不启动服务）
#   3. 在 ~/.bashrc 写入/更新 tsr-* 快捷命令
#
# 本脚本不会启动服务器。安装完成后请执行 `source ~/.bashrc` 或重开 Termux，
# 再用 tsr-start / tsr-web-start / tsr-sim-start 手动启动。
set -u
set -o pipefail

say() { printf '\n\033[1;36m%s\033[0m\n' "$*"; }
warn() { printf '\033[1;33m[warn] %s\033[0m\n' "$*"; }
die() { printf '\033[1;31m[error] %s\033[0m\n' "$*" >&2; exit 1; }

if ! command -v pkg >/dev/null 2>&1; then
  die "未检测到 Termux 的 pkg 命令。请在安卓 Termux 中运行本脚本。"
fi

SRC_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P)" || die "无法定位安装包目录"
DEST_DIR="$HOME/tsr"

[ -d "$SRC_DIR/WebHeadless" ] || die "安装包缺少 WebHeadless/ 目录：$SRC_DIR"
[ -d "$SRC_DIR/simlan" ] || die "安装包缺少 simlan/ 目录：$SRC_DIR"

say "[1/3] 复制包内文件到 ~/tsr"
mkdir -p "$DEST_DIR" || die "无法创建目录：$DEST_DIR"
DEST_REAL="$(CDPATH= cd -- "$DEST_DIR" && pwd -P)" || die "无法进入目录：$DEST_DIR"
if [ "$SRC_DIR" = "$DEST_REAL" ]; then
  echo "当前已在 ~/tsr 内运行，跳过复制。"
else
  # 覆盖 ~/tsr 中与包同名的文件；已有日志、pid 等运行态文件不会被删除。
  cp -a "$SRC_DIR"/. "$DEST_DIR"/ || die "复制到 ~/tsr 失败；请检查存储空间与权限。"
  echo "已复制到 $DEST_DIR"
fi

FAILED=0
say "[2/3] 安装两个项目的依赖（只安装，不启动服务）"
echo "--- WebHeadless/setup-termux.sh ---"
if ! bash "$DEST_DIR/WebHeadless/setup-termux.sh"; then
  warn "WebHeadless 依赖安装/校验失败"
  FAILED=1
fi
echo "--- simlan/setup-termux.sh ---"
if ! bash "$DEST_DIR/simlan/setup-termux.sh"; then
  warn "simlan 依赖安装/校验失败"
  FAILED=1
fi

say "[3/3] 写入 tsr-* 快捷命令到 ~/.bashrc"
BASHRC="$HOME/.bashrc"
touch "$BASHRC" || die "无法写入 $BASHRC"
if grep -q '^# >>> termux-server-release shortcuts >>>$' "$BASHRC" 2>/dev/null; then
  sed -i '/^# >>> termux-server-release shortcuts >>>$/,/^# <<< termux-server-release shortcuts <<<$/d' "$BASHRC" \
    || warn "清理旧快捷命令块失败，将尝试追加新块"
fi

cat >> "$BASHRC" <<'TSR_SHORTCUTS'
# >>> termux-server-release shortcuts >>>
# 由 ~/tsr/install-termux.sh 维护；重新运行安装脚本会整体更新本块。
alias tsr='cd "$HOME/tsr"'

_tsr_pid_alive() {
    local file="$1" marker="$2" pid=""
    [ -f "$file" ] || return 1
    pid=$(tr -d '[:space:]' < "$file" 2>/dev/null || true)
    [ -n "$pid" ] || return 1
    kill -0 "$pid" 2>/dev/null || return 1
    if [ -r "/proc/$pid/cmdline" ]; then
        tr '\000' ' ' < "/proc/$pid/cmdline" 2>/dev/null | grep -q "$marker" || return 1
    fi
    return 0
}

_tsr_wake_lock() {
    if command -v termux-wake-lock >/dev/null 2>&1; then
        termux-wake-lock >/dev/null 2>&1 || true
    fi
}

# 两个服务中任意一个还活着就保持 wake lock；两个都停了才释放。
_tsr_wake_keep() {
    if _tsr_pid_alive "$HOME/tsr/WebHeadless/WebHeadless-server.pid" 'WebHeadless-Server.pyw' \
        || _tsr_pid_alive "$HOME/tsr/simlan/hub.pid" 'PhiraHub.pyw'; then
        _tsr_wake_lock
    elif command -v termux-wake-unlock >/dev/null 2>&1; then
        termux-wake-unlock >/dev/null 2>&1 || true
    fi
}

tsr-web-start() {
    bash "$HOME/tsr/WebHeadless/start-termux.sh" "$@"
    local rc=$?
    if [ "$rc" -eq 0 ]; then _tsr_wake_lock; fi
    return "$rc"
}

tsr-web-stop() {
    bash "$HOME/tsr/WebHeadless/stop-termux.sh" "$@"
    local rc=$?
    _tsr_wake_keep
    return "$rc"
}

tsr-sim-start() {
    bash "$HOME/tsr/simlan/start-termux.sh" "$@"
    local rc=$?
    if [ "$rc" -eq 0 ]; then _tsr_wake_lock; fi
    return "$rc"
}

tsr-sim-stop() {
    bash "$HOME/tsr/simlan/stop-termux.sh" "$@"
    local rc=$?
    _tsr_wake_keep
    return "$rc"
}

tsr-start() {
    local rc=0
    tsr-web-start || rc=1
    tsr-sim-start || rc=1
    _tsr_wake_keep
    return "$rc"
}

tsr-stop() {
    local rc=0
    tsr-web-stop || rc=1
    tsr-sim-stop || rc=1
    _tsr_wake_keep
    return "$rc"
}
# <<< termux-server-release shortcuts <<<
TSR_SHORTCUTS

if [ "$FAILED" != "0" ]; then
  warn "安装流程已结束，但至少一个项目的依赖安装/校验失败；请查看上面的输出，修复后重新运行安装脚本。"
  echo "快捷命令已写入 $BASHRC；执行 source ~/.bashrc 或重开 Termux 后可用。"
  exit 1
fi

say "安装完成（没有启动任何服务器，也没有设置开机自启）"
echo "下一步："
echo "  1. 执行: source ~/.bashrc   （或重新打开 Termux；否则当前终端会提示 tsr-start: command not found）"
echo "  2. 启动两个服务: tsr-start"
echo "  3. 只启动其中一个: tsr-web-start / tsr-sim-start"
echo "  4. 停止: tsr-stop / tsr-web-stop / tsr-sim-stop"
echo "启动命令会申请 Termux wake lock；若锁屏后仍被系统回收，请在系统电池设置中允许 Termux 后台运行。"
echo "WebHeadless 默认端口 8090，simlan 默认端口 8765；更多说明见 ~/tsr/README.md。"
