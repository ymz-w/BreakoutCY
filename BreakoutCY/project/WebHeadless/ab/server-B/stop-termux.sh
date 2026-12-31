#!/usr/bin/env bash
# WebHeadless —— Android/Termux 停止脚本
# 用法：bash stop-termux.sh
set -u
cd "$(dirname "$0")" || exit 1

PY=$(command -v python || command -v python3 || true)
PID=""

if [ -f WebHeadless-server.pid ]; then
  PID=$(tr -d '[:space:]' < WebHeadless-server.pid 2>/dev/null || true)
fi
# 兼容刚升级、只有服务端写出的 status.json 的情况。
if [ -z "${PID:-}" ] && [ -n "$PY" ] && [ -f WebHeadless-server.status.json ]; then
  PID=$("$PY" -c "import json;print(json.load(open('WebHeadless-server.status.json',encoding='utf-8')).get('pid',''))" 2>/dev/null || true)
fi

if [ -z "${PID:-}" ]; then
  echo "没有找到 WebHeadless 的 pid 记录，服务可能没有运行。"
  rm -f WebHeadless-server.pid
  exit 0
fi

if ! kill -0 "$PID" 2>/dev/null; then
  echo "[提示] 进程 $PID 已经退出，清理 WebHeadless-server.pid。"
  rm -f WebHeadless-server.pid
  exit 0
fi

# 确认它确实是 WebHeadless，避免 PID 被复用后误杀无关进程。
if [ -r "/proc/$PID/cmdline" ] && ! tr '\000' ' ' < "/proc/$PID/cmdline" 2>/dev/null | grep -q 'WebHeadless-Server.pyw'; then
  echo "[提示] PID $PID 不是 WebHeadless 进程，已清理过期的 pid 记录。"
  rm -f WebHeadless-server.pid
  exit 0
fi

echo "正在停止 WebHeadless (PID $PID) ..."
kill "$PID" 2>/dev/null || true
for _ in 1 2 3 4 5 6 7 8; do
  kill -0 "$PID" 2>/dev/null || break
  sleep 1
done
if kill -0 "$PID" 2>/dev/null; then
  echo "进程仍在运行，强制结束..."
  kill -9 "$PID" 2>/dev/null || true
fi
rm -f WebHeadless-server.pid

# 释放本脚本对应启动脚本申请的唤醒锁；tsr-stop 会在两个服务都停止后统一收尾。
if command -v termux-wake-unlock >/dev/null 2>&1; then
  termux-wake-unlock 2>/dev/null || true
fi
echo "[OK] WebHeadless 已停止。"
