#!/usr/bin/env bash
# WebHeadless B-side dependency setup for Android / Termux (device D).
#
# Installs the Termux packages (Python, greenlet, Node.js/npm, Chromium),
# installs the Python dependencies, and applies the termux-playwright
# coreBundle.js compatibility patch through its Python API.
#
# This script ONLY installs dependencies.  It never starts the server, never
# writes a pid file, and never registers a boot/autostart hook.
#
# Usage:
#   bash setup-termux.sh
#
# After it succeeds, start the server manually in the foreground:
#   cd <this directory> && python WebHeadless-Server.pyw
#
# Older callers that pass --no-start / --install-only are still accepted;
# those flags are now no-ops because installing never starts the server.
#
set -u
set -o pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
cd "$HERE" || exit 1

for arg in "$@"; do
    case "$arg" in
        --no-start|--install-only)
            # Compatibility with the old interface: setup is always install-only.
            ;;
        -h|--help)
            sed -n '2,19p' "$0"
            exit 0
            ;;
        *)
            echo "[warn] 忽略未知参数: $arg"
            ;;
    esac
done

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
    # Termux is rolling-release: installing a package while libc++/ffmpeg/libplacebo/
    # node etc. are at mixed versions causes "CANNOT LINK EXECUTABLE" and broken
    # dpkg postinst scripts.  Upgrade all installed packages before installing new ones.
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

export DEBIAN_FRONTEND=noninteractive
PREFIX_DIR="${PREFIX:-/data/data/com.termux/files/usr}"

configure_termux_mirror

say "[1/5] 更新 Termux 软件源并升级已有软件包（中科大镜像）"
pkg update -y || warn "pkg update 失败，继续尝试使用现有软件源"
upgrade_termux_packages || true

install_pkg() {
    # $@ = package names.  Try them together, then one by one so a single
    # unavailable package does not block Python/Chromium.
    if pkg install -y "$@"; then
        return 0
    fi
    local ok=1
    local name
    for name in "$@"; do
        if pkg install -y "$name"; then
            :
        else
            warn "软件包安装失败: $name"
            ok=0
        fi
    done
    return $ok
}

say "[2/5] 安装 Python / Chromium / Node.js / npm 等系统依赖"
# python-greenlet is a native Termux package: installing it with pkg avoids a
# huge source build with clang.  chromium lives in the x11 repo on Termux.
install_pkg x11-repo || warn "x11-repo 安装失败；如果后续没有 chromium，请检查软件源"
# x11-repo 会新增官方地址的 termux-x11 源；刷新索引前再次换到中科大镜像。
configure_termux_mirror
# Refresh the package index again so packages from the newly added repos
# (chromium comes from x11-repo) are visible on a fresh Termux install.
pkg update -y || warn "新增软件源后刷新索引失败，继续尝试安装"
upgrade_termux_packages || true
# which is not preinstalled on Termux; keep it for diagnostics.  This script
# itself uses the bash builtin command -v and does not depend on which.
install_pkg python python-pip python-greenlet chromium nodejs npm termux-api procps \
    clang libffi openssl which || true

# Node.js package naming differs between Termux channels.
if ! command -v node >/dev/null 2>&1; then
    install_pkg nodejs || install_pkg nodejs-lts || warn "Node.js 安装失败"
fi
if ! command -v npm >/dev/null 2>&1; then
    install_pkg npm || warn "npm 安装失败（WebHeadless 服务本身只用 Python 和 node，npm 仅为后续工具准备）"
fi

command -v python >/dev/null 2>&1 || die "没有找到 python。请先执行: pkg install python"

# The x11-repo chromium package installs $PREFIX/bin/chromium-browser, while
# Playwright and many checks look for "chromium".  Keep an idempotent alias.
# Do not overwrite a real chromium binary from another Termux channel.
CHROMIUM_REAL="$PREFIX_DIR/bin/chromium-browser"
CHROMIUM_ALIAS="$PREFIX_DIR/bin/chromium"
if [ -e "$CHROMIUM_REAL" ]; then
    if [ -L "$CHROMIUM_ALIAS" ] || [ ! -e "$CHROMIUM_ALIAS" ]; then
        if ln -sf "$CHROMIUM_REAL" "$CHROMIUM_ALIAS"; then
            echo "已确保 Chromium 命令可用: $CHROMIUM_ALIAS -> $CHROMIUM_REAL"
        else
            warn "无法创建 Chromium 软链接: $CHROMIUM_ALIAS（服务端仍会直接查找 chromium-browser）"
        fi
    else
        echo "保留已有的 Chromium 可执行文件: $CHROMIUM_ALIAS"
    fi
fi

CHROMIUM_OK=0
CHROMIUM_BIN=""
if command -v chromium >/dev/null 2>&1; then
    CHROMIUM_OK=1
    CHROMIUM_BIN="$(command -v chromium)"
elif command -v chromium-browser >/dev/null 2>&1; then
    CHROMIUM_OK=1
    CHROMIUM_BIN="$(command -v chromium-browser)"
fi
if [ "$CHROMIUM_OK" = 1 ]; then
    echo "Chromium: $CHROMIUM_BIN"
    if CHROMIUM_VERSION="$("$CHROMIUM_BIN" --version 2>&1)"; then
        echo "$CHROMIUM_VERSION"
    else
        CHROMIUM_OK=0
        warn "chromium 存在但无法运行：$CHROMIUM_VERSION"
        warn "通常是 Termux 软件包版本不一致（如 libc++/ffmpeg/libplacebo）；请执行 pkg upgrade -y 后重跑本脚本。"
    fi
else
    warn "没有找到 chromium / chromium-browser。请检查上面的 pkg 输出后重新运行本脚本。"
fi

# Official Playwright on Termux does not bundle Node.js; it needs the path to
# the system node executable.  Export it for all pip/patch/import checks here.
# The server also fills this automatically when started from a fresh shell.
NODE_BIN="$PREFIX_DIR/bin/node"
if [ ! -x "$NODE_BIN" ]; then
    NODE_BIN="$(command -v node 2>/dev/null || true)"
fi
NODE_OK=0
NODE_VERSION=""
if [ -n "$NODE_BIN" ] && [ -x "$NODE_BIN" ]; then
    if NODE_VERSION="$("$NODE_BIN" --version 2>&1)"; then
        NODE_OK=1
        export PLAYWRIGHT_NODEJS_PATH="$NODE_BIN"
        echo "PLAYWRIGHT_NODEJS_PATH=$PLAYWRIGHT_NODEJS_PATH（$NODE_VERSION）"
    else
        warn "node 存在但无法运行：$NODE_VERSION"
        warn "通常是 Termux 软件包版本不一致（如 libc++）；请执行 pkg upgrade -y 后重跑本脚本。"
        NODE_BIN=""
    fi
else
    NODE_BIN=""
    warn "没有找到 node。Playwright 需要 Termux 的 nodejs 包才能启动驱动。"
fi

say "已找到："
python --version 2>&1 || true
if [ "$NODE_OK" = 1 ]; then echo "node: $NODE_VERSION"; else echo "node: 未安装或无法运行"; fi
if command -v npm >/dev/null 2>&1; then npm --version 2>&1 || true; else echo "npm: 未安装"; fi
if [ "$NODE_OK" = 1 ]; then
    configure_npm_mirror
else
    warn "node 不可用，跳过 npm 全局镜像配置；先执行 pkg upgrade -y 修复系统包"
fi

say "[3/5] 安装 Python 依赖（websockets / playwright / termux-playwright）"
if ! python -m pip --version >/dev/null 2>&1; then
    die "pip 不可用。Termux 请使用 pkg install python-pip 安装/修复；不要运行 ensurepip 或 pip install --upgrade pip（Termux 禁止自升级 pip）。"
fi
configure_pip_mirror

pip_try() {
    if python -m pip install "$@" --disable-pip-version-check -q \
            -i "$PIP_INDEX_URL"; then
        return 0
    fi
    warn "中科大镜像安装失败，改用官方 PyPI 重试..."
    python -m pip install "$@" --disable-pip-version-check -q --index-url https://pypi.org/simple
}

PW_OK=0
WS_OK=0
HELPER_OK=0
PATCH_OK=0

# 1) Official Playwright + websockets from requirements.txt.
if pip_try --upgrade -r requirements.txt; then
    :
else
    warn "requirements.txt 安装失败，下面会分别检查并补齐依赖"
fi
if python -c "import playwright" >/dev/null 2>&1; then PW_OK=1; fi
if python -c "import websockets" >/dev/null 2>&1; then WS_OK=1; fi
if [ "$WS_OK" != 1 ]; then
    if pip_try --upgrade websockets; then
        if python -c "import websockets" >/dev/null 2>&1; then WS_OK=1; fi
    fi
fi

# 2) Community helper package.  It does not depend on/replace official
#    playwright: both packages must coexist (import playwright still uses the
#    official module; termux_playwright only supplies the patcher/installer).
if pip_try --upgrade termux-playwright; then
    :
else
    warn "termux-playwright 安装失败；如果本机已有该模块，下面仍会尝试导入"
fi
if python -c "import termux_playwright" >/dev/null 2>&1; then HELPER_OK=1; fi

# 3) On some Termux pip builds the official Playwright wheel cannot be
#    resolved directly (Android/Bionic platform tag).  In that case use the
#    community package's Python API (not its broken CLI wrappers) to inject
#    the compatible official wheel.  The normal pip path above stays first.
if [ "$PW_OK" != 1 ] && [ "$HELPER_OK" = 1 ]; then
    echo "官方 Playwright 未能直接安装，尝试通过 termux_playwright.installer API 注入兼容 wheel..."
    if python - <<'PY'
from termux_playwright.installer import install_playwright_wheel
install_playwright_wheel()
PY
    then
        if python -c "import playwright" >/dev/null 2>&1; then PW_OK=1; fi
    else
        warn "termux_playwright.installer 安装 Playwright wheel 失败"
    fi
fi

# 4) Patch Playwright's coreBundle.js for Termux.  Call the Python API
#    directly because the termux-playwright-install/doctor CLI wrappers can be
#    missing or only print a hint in some releases.  apply_core_bundle_patch()
#    returns False when the patch is already present, so verify the state via
#    is_core_bundle_patched() instead of treating False as an error.
if [ "$HELPER_OK" = 1 ] && [ "$PW_OK" = 1 ]; then
    if python - <<'PY'
from termux_playwright import patcher

patcher.apply_core_bundle_patch()
if not patcher.is_core_bundle_patched():
    raise SystemExit("coreBundle.js 补丁校验失败")
print("coreBundle.js 平台兼容补丁已生效")
PY
    then
        PATCH_OK=1
    else
        warn "termux-playwright 补丁应用失败，请查看上面的错误信息"
    fi
else
    warn "缺少官方 playwright 或 termux_playwright，无法应用 Termux 兼容补丁"
fi

say "[4/5] 检查配置"
if [ ! -f WebHeadless-server.json ]; then
    cat > WebHeadless-server.json <<'JSON'
{
    "listen_host": "0.0.0.0",
    "listen_port": 8090,
    "homepage": "http://webheadless.local/",
    "viewport_width": 1280,
    "viewport_height": 800,
    "mobile": false,
    "max_fps": 15,
    "jpeg_quality": 70,
    "browser_channel": "auto",
    "browser_executable": "",
    "browser_single_process": true,
    "ignore_https_errors": true,
    "cookie_mode": "preserve"
}
JSON
    echo "已创建 WebHeadless-server.json（默认 8090，横屏 1280×800）"
else
    echo "沿用现有 WebHeadless-server.json"
fi

say "[5/5] 验证依赖"
python - <<'PY' || true
import importlib.metadata as metadata
for name in ("playwright", "websockets", "termux-playwright"):
    try:
        print("  %s %s" % (name, metadata.version(name)))
    except Exception as exc:
        print("  %s 版本未知: %s" % (name, exc))
PY

if [ "$PW_OK" = 1 ] && [ "$WS_OK" = 1 ]; then
    echo "Python 依赖导入成功：playwright / websockets"
else
    warn "Python 依赖导入失败：playwright=$PW_OK websockets=$WS_OK"
fi
if [ "$PATCH_OK" = 1 ]; then
    echo "Termux 兼容补丁校验通过：termux_playwright.patcher.is_core_bundle_patched() = True"
else
    warn "Termux 兼容补丁未通过校验（termux_playwright=$HELPER_OK）"
fi

if [ "$PW_OK" != 1 ] || [ "$WS_OK" != 1 ] || [ "$HELPER_OK" != 1 ] \
        || [ "$PATCH_OK" != 1 ] || [ "$CHROMIUM_OK" != 1 ] || [ "$NODE_OK" != 1 ]; then
    warn "依赖安装或校验未全部完成。请根据上面的提示修复网络/软件源后重新运行本脚本。"
    exit 1
fi

say "安装完成（未启动服务器，也未设置自动启动/开机自启）"
echo "手动在前台启动服务器（按 Ctrl+C 停止）："
printf '  cd "%s" && python WebHeadless-Server.pyw\n' "$HERE"
echo "首次启动会拉起 Chromium 并监听 8090 端口；日志写入 WebHeadless-Server.log。"
echo "PLAYWRIGHT_NODEJS_PATH 会在服务启动时自动设置为系统 node，无需手动 export。"
