#!/data/data/com.termux/files/usr/bin/bash
# PhiraHub B 端 —— 安卓 Termux 停止脚本
# 用法： bash stop-termux.sh
set -u
cd "$(dirname "$0")" || exit 1

if [ ! -f hub.pid ]; then
  echo "没有找到 hub.pid，服务可能没有运行。"
  exit 0
fi

PID=$(tr -d '[:space:]' < hub.pid 2>/dev/null || true)
if [ -z "${PID:-}" ]; then
  echo "hub.pid 内容为空，已删除。"
  rm -f hub.pid
  exit 0
fi

if ! kill -0 "$PID" 2>/dev/null; then
  echo "[提示] 进程 $PID 已经退出，清理 hub.pid。"
  rm -f hub.pid
  exit 0
fi

# 确认它确实是 PhiraHub，避免 PID 被复用后误杀无关进程。
if [ -r "/proc/$PID/cmdline" ] && ! tr '\000' ' ' < "/proc/$PID/cmdline" | grep -q 'PhiraHub'; then
  echo "[提示] PID $PID 不是 PhiraHub 进程，已清理过期的 hub.pid。"
  rm -f hub.pid
  exit 0
fi

echo "正在停止 PhiraHub (PID $PID) ..."
kill "$PID" 2>/dev/null || true
for _ in 1 2 3 4 5; do
  kill -0 "$PID" 2>/dev/null || break
  sleep 1
done
if kill -0 "$PID" 2>/dev/null; then
  echo "进程仍在运行，强制结束..."
  kill -9 "$PID" 2>/dev/null || true
fi
rm -f hub.pid
# 释放 start-termux.sh 申请的唤醒锁，避免服务停止后仍阻止休眠。
if command -v termux-wake-unlock >/dev/null 2>&1; then
  termux-wake-unlock 2>/dev/null || true
fi
echo "[OK] 已停止。"
