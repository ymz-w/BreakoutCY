#!/usr/bin/env bash
# WebHeadless —— Android/Termux 后台启动脚本
# 用法：bash start-termux.sh
set -u
cd "$(dirname "$0")" || exit 1

PY=$(command -v python || command -v python3 || true)
if [ -z "$PY" ]; then
  echo "[错误] 未找到 Python，请先执行 bash setup-termux.sh"
  exit 1
fi

is_server_pid() {
  local pid="$1"
  [ -n "$pid" ] || return 1
  kill -0 "$pid" 2>/dev/null || return 1
  if [ -r "/proc/$pid/cmdline" ]; then
    tr '\000' ' ' < "/proc/$pid/cmdline" 2>/dev/null | grep -q 'WebHeadless-Server.pyw' || return 1
  fi
  return 0
}

if [ -f WebHeadless-server.pid ]; then
  PID=$(tr -d '[:space:]' < WebHeadless-server.pid 2>/dev/null || true)
  if is_server_pid "${PID:-}"; then
    echo "WebHeadless 已在运行（PID $PID）。"
    exit 0
  fi
  rm -f WebHeadless-server.pid
fi

# 兼容刚升级、还没有 pid 文件但已由新服务写出 status.json 的情况。
if [ -f WebHeadless-server.status.json ]; then
  STATUS_PID=$("$PY" -c "import json;print(json.load(open('WebHeadless-server.status.json',encoding='utf-8')).get('pid',''))" 2>/dev/null || true)
  if is_server_pid "${STATUS_PID:-}"; then
    echo "WebHeadless 已在运行（PID $STATUS_PID）。"
    exit 0
  fi
fi

PORT=$("$PY" -c "import json;print(json.load(open('WebHeadless-server.json',encoding='utf-8-sig')).get('listen_port',8090))" 2>/dev/null || echo 8090)
if "$PY" - "$PORT" <<'PY'
import socket
import sys
try:
    with socket.create_connection(("127.0.0.1", int(sys.argv[1])), timeout=0.5):
        pass
except OSError:
    raise SystemExit(1)
PY
then
  echo "[错误] 端口 $PORT 已被占用，且不是由本目录 pid 文件记录的 WebHeadless 进程。"
  echo "       请先停止占用该端口的程序，或在 WebHeadless-server.json 修改 listen_port。"
  exit 1
fi

# 和 simlan 的启动脚本一致：后台运行时申请 wake lock，降低锁屏后被系统休眠/回收的概率。
if command -v termux-wake-lock >/dev/null 2>&1; then
  termux-wake-lock 2>/dev/null || true
fi

nohup "$PY" "$PWD/WebHeadless-Server.pyw" >>"$PWD/WebHeadless-Server.log" 2>&1 &
LAUNCH_PID=$!

READY=0
PID=""
for ((i = 0; i < 90; i++)); do
  if [ -f WebHeadless-server.pid ]; then
    PID=$(tr -d '[:space:]' < WebHeadless-server.pid 2>/dev/null || true)
    if is_server_pid "${PID:-}"; then
      READY=1
      break
    fi
  fi
  if ! kill -0 "$LAUNCH_PID" 2>/dev/null; then
    break
  fi
  sleep 1
done

if [ "$READY" != "1" ]; then
  echo "[错误] WebHeadless 启动失败，最近日志："
  tail -n 25 WebHeadless-Server.log 2>/dev/null || true
  echo "        查看完整日志：$(pwd)/WebHeadless-Server.log"
  exit 1
fi

echo "============================================================"
echo "  WebHeadless 已在后台启动（PID $PID）"
echo "  日志文件: $(pwd)/WebHeadless-Server.log"
echo "  端口: $PORT（A 端填写本机局域网 IP、该端口、路径 /）"
echo "  停止命令: tsr-web-stop（或 bash stop-termux.sh）"
echo "  已尝试申请 Termux wake lock；若锁屏后仍被回收，请关闭 Termux 的电池优化。"
echo "============================================================"
