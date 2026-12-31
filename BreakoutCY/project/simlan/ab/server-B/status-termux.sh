#!/data/data/com.termux/files/usr/bin/bash
# PhiraHub B 端 —— 安卓 Termux 状态检查 / 查看日志
# 用法： bash status-termux.sh
set -u
cd "$(dirname "$0")" || exit 1

PY=$(command -v python || command -v python3 || true)
if [ -z "$PY" ]; then
  echo "[错误] 未找到 Python，请先执行 bash setup-termux.sh"
  exit 1
fi

PORT=$("$PY" -c "import json;print(json.load(open('config.json',encoding='utf-8')).get('port',8765))" 2>/dev/null || echo 8765)

echo "============================================================"
echo "  PhiraHub 状态  (端口 $PORT)"
echo "============================================================"

if [ -f hub.pid ]; then
  PID=$(tr -d '[:space:]' < hub.pid 2>/dev/null || true)
  if [ -n "${PID:-}" ] && kill -0 "$PID" 2>/dev/null; then
    echo "记录的进程 PID: $PID（运行中）"
  else
    echo "记录的进程 PID: ${PID:-?}（已退出，hub.pid 过期）"
  fi
else
  echo "没有 hub.pid（可能服务未启动，或不是用 start-termux.sh 启动的）。"
fi

echo
echo "健康检查 http://127.0.0.1:$PORT/api/health :"
"$PY" -c "import urllib.request; print(urllib.request.urlopen('http://127.0.0.1:$PORT/api/health', timeout=5).read().decode('utf-8'))" 2>/dev/null \
  || echo "连接失败：服务未启动或端口不是 $PORT"

echo
echo "平板 A 端可填写的地址："
"$PY" show_ip.py

echo
echo "最近日志（最后 15 行）:"
if [ -f hub.log ]; then
  tail -n 15 hub.log
else
  echo "还没有日志"
fi
