#!/data/data/com.termux/files/usr/bin/bash
# PhiraHub B 端 —— 安卓 Termux 后台启动脚本
# 用法： bash start-termux.sh
set -u
cd "$(dirname "$0")" || exit 1

PY=$(command -v python || command -v python3 || true)
if [ -z "$PY" ]; then
  echo "[错误] 未找到 Python，请先执行 bash setup-termux.sh"
  exit 1
fi

if [ -f hub.pid ]; then
  PID=$(tr -d '[:space:]' < hub.pid 2>/dev/null || true)
  if [ -n "${PID:-}" ] && kill -0 "$PID" 2>/dev/null; then
    echo "PhiraHub 已在运行（PID $PID）。"
    "$PY" show_ip.py
    exit 0
  fi
  rm -f hub.pid
fi

PORT=$("$PY" -c "import json;print(json.load(open('config.json',encoding='utf-8')).get('port',8765))" 2>/dev/null || echo 8765)
# 进程可能不是用本脚本启动的（没有 hub.pid）；先把健康检查当作是否已运行。
if "$PY" -c "import sys,urllib.request; sys.exit(0 if urllib.request.urlopen('http://127.0.0.1:$PORT/api/health', timeout=2).status == 200 else 1)" >/dev/null 2>&1; then
  echo "PhiraHub 已在运行（端口 $PORT 健康检查通过）。"
  "$PY" show_ip.py
  exit 0
fi

# 防止锁屏后 CPU 休眠（termux-wake-lock 属于 Termux 自带工具，没有就跳过）。
if command -v termux-wake-lock >/dev/null 2>&1; then
  termux-wake-lock 2>/dev/null || true
fi

nohup "$PY" PhiraHub.pyw >>hub.log 2>&1 &
NEW_PID=$!
sleep 2

if ! kill -0 "$NEW_PID" 2>/dev/null; then
  echo "[错误] PhiraHub 启动失败，最近日志："
  tail -n 20 hub.log 2>/dev/null || true
  exit 1
fi

echo "============================================================"
echo "  PhiraHub 已在后台启动（PID $NEW_PID）"
echo "  日志文件: $(pwd)/hub.log"
echo "  自检页面: http://127.0.0.1:$PORT/"
echo "  平板 A 端可填写的地址："
"$PY" show_ip.py
if "$PY" -c "import sys,urllib.request; sys.exit(0 if urllib.request.urlopen('http://127.0.0.1:$PORT/api/health', timeout=3).status == 200 else 1)" >/dev/null 2>&1; then
  echo "  [OK] 健康检查通过"
else
  echo "  [警告] 健康检查未通过，请稍后运行 bash status-termux.sh 或查看 hub.log"
fi
echo "============================================================"
