#!/usr/bin/env bash
# PhiraHub B 端 —— 安卓 Termux 依赖安装脚本
# 用法：在 Termux 中进入本目录后执行： bash setup-termux.sh
#
# 只负责安装并校验依赖；不会启动服务器、不写 pid、不设置自动启动。
# 启动/停止由 start-termux.sh / stop-termux.sh（或 termux 包根目录的 tsr-* 快捷命令）负责。
set -u
set -o pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
cd "$HERE" || exit 1

say() { printf '\n\033[1;36m%s\033[0m\n' "$*"; }
warn() { printf '\033[1;33m[warn] %s\033[0m\n' "$*"; }
die() { printf '\033[1;31m[error] %s\033[0m\n' "$*" >&2; exit 1; }

if ! command -v pkg >/dev/null 2>&1; then
  die "未检测到 Termux 的 pkg 命令。请在一台安卓设备的 Termux 中运行本脚本；Windows 请使用 setup.bat。"
fi

# ===== 全局镜像（持久化配置；可用环境变量覆盖）=====
TERMUX_MIRROR="${TSR_TERMUX_MIRROR:-https://mirrors.ustc.edu.cn/termux/apt}"
PIP_INDEX_URL="${TSR_PIP_INDEX_URL:-https://mirrors.ustc.edu.cn/pypi/simple}"
# 中科大 npm 反向代理已于 2026-06-12 停止并提示改用 npmmirror；npm 默认用其实际落点。
NPM_REGISTRY="${TSR_NPM_REGISTRY:-https://registry.npmmirror.com/}"

configure_termux_mirror() {
  local apt_dir="${PREFIX:-/data/data/com.termux/files/usr}/etc/apt"
  local f
  local files=()
  if [ -f "$apt_dir/sources.list" ]; then
    files+=("$apt_dir/sources.list")
  fi
  if [ -d "$apt_dir/sources.list.d" ]; then
    for f in "$apt_dir/sources.list.d"/*.list "$apt_dir/sources.list.d"/*.sources; do
      [ -f "$f" ] && files+=("$f")
    done
  fi
  if [ "${#files[@]}" -eq 0 ]; then
    warn "未找到 Termux APT 源文件，跳过 Termux 镜像设置"
    return 0
  fi
  for f in "${files[@]}"; do
    [ -f "$f.ustc.bak" ] || cp -p "$f" "$f.ustc.bak" 2>/dev/null || true
    if ! sed -E -i \
      -e "s#https?://[^[:space:]]+/(apt/)?(termux-main-21|termux-main|termux-x11|termux-root)([[:space:]]|/|$)#${TERMUX_MIRROR}/\2\3#g" \
      "$f"; then
      warn "写入 Termux 镜像失败: $f"
    fi
  done
  echo "Termux APT 全局镜像: $TERMUX_MIRROR（termux-main/x11/root；tur 等未收录仓库保持原样）"
}

configure_pip_mirror() {
  if python -m pip config set --user global.index-url "$PIP_INDEX_URL" >/dev/null 2>&1; then
    echo "pip 全局镜像: $PIP_INDEX_URL"
  else
    warn "pip 全局镜像配置失败；本次安装仍会用 -i 参数显式指定镜像"
  fi
}

configure_npm_mirror() {
  if ! command -v npm >/dev/null 2>&1; then
    warn "未找到 npm，跳过 npm 全局镜像配置"
    return 0
  fi
  if npm config set registry "$NPM_REGISTRY" >/dev/null 2>&1; then
    echo "npm 全局镜像: $NPM_REGISTRY"
  else
    warn "npm 全局镜像配置失败（可手动执行: npm config set registry $NPM_REGISTRY）"
  fi
}

upgrade_termux_packages() {
  # Termux 为滚动发行版；libc++ / ffmpeg / libplacebo / node 等版本不一致会导致
  # "CANNOT LINK EXECUTABLE" 与 dpkg 配置失败，安装新包前先整体升级已有软件包。
  echo "升级已安装的 Termux 软件包（对齐 libc++ / ffmpeg / node 等版本）..."
  if pkg upgrade -y; then
    return 0
  fi
  warn "pkg upgrade 失败，尝试修复未完成的 dpkg 配置后再升级一次..."
  apt-get --fix-broken install -y || true
  if pkg upgrade -y; then
    return 0
  fi
  warn "Termux 软件包升级仍未成功；请检查网络/软件源，必要时手动执行 pkg upgrade -y"
  return 1
}

configure_termux_mirror

say "[1/3] 更新 Termux 软件源并升级已有软件包（中科大镜像）"
pkg update -y || warn "pkg update 失败，继续尝试使用现有软件源"
upgrade_termux_packages || true

say "[2/3] 安装 Python / pip / Node.js / npm"
# Termux 的 nodejs 软件包自带 npm；个别旧源可能需要单独的 npm 包。
pkg install -y python python-pip nodejs || warn "部分软件包安装失败，下面逐项检查"
if ! command -v npm >/dev/null 2>&1; then
  pkg install -y npm || warn "npm 未安装成功；PhiraHub 运行本身不需要 Node.js/npm"
fi

command -v python >/dev/null 2>&1 || die "未找到 python。请先执行: pkg install python"
say "[3/3] 校验 Python / pip / Node 依赖"
python --version || die "Python 无法运行。"
NODE_OK=0
if command -v node >/dev/null 2>&1 && node --version >/dev/null 2>&1; then
  NODE_OK=1
  node --version
else
  warn "node 未安装或无法运行（PhiraHub 运行不需要它；可执行 pkg upgrade -y 修复）"
fi
if command -v npm >/dev/null 2>&1 && npm --version >/dev/null 2>&1; then
  npm --version
else
  warn "npm 未安装或无法运行（PhiraHub 运行不需要它）"
fi
if [ "$NODE_OK" = 1 ]; then
  configure_npm_mirror
else
  warn "node 不可用，跳过 npm 全局镜像配置"
fi

# PhiraHub 只用 Python 标准库；requirements.txt 目前为空，保留 pip 步骤是为了以后扩展。
if python -m pip --version >/dev/null 2>&1; then
  configure_pip_mirror
  if ! python -m pip install --disable-pip-version-check -r requirements.txt -i "$PIP_INDEX_URL"; then
    warn "中科大镜像安装失败，改用官方 PyPI 重试..."
    if ! python -m pip install --disable-pip-version-check -r requirements.txt --index-url https://pypi.org/simple; then
      warn "pip 依赖检查/安装失败；PhiraHub 只用 Python 标准库，可继续运行"
    fi
  fi
else
  warn "pip 不可用（请执行 pkg install python-pip；Termux 禁止 ensurepip/pip 自升级）；PhiraHub 只用 Python 标准库，可继续运行"
fi
if [ ! -f requirements.txt ]; then
  warn "缺少 requirements.txt，但仍可继续；仅使用 Python 标准库"
fi
if [ ! -f PhiraHub.pyw ]; then
  die "缺少 PhiraHub.pyw，当前目录不完整：$HERE"
fi

say "安装完成（未启动服务器，也未设置自动启动）"
echo "手动在前台启动（按 Ctrl+C 停止）："
printf '  cd "%s" && python PhiraHub.pyw\n' "$HERE"
echo "后台启动/停止：bash start-termux.sh / bash stop-termux.sh"
