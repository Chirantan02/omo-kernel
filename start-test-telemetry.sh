#!/bin/sh
set -e
cd /home/chira/opencode-dev
echo "=== Starting OpenCode (with PTY) ==="

# Use script to fake a TTY so the TUI doesn't immediately dispose
script -q -c "LD_PRELOAD=/lib/libucontext.so.1 timeout 20 /home/chira/.bun/bin/bun run --cwd packages/opencode --conditions=browser src/index.ts --print-logs '/mnt/c/Users/chira/Desktop/rot/Multi Agent Orchestration/test-project'" /dev/null > /tmp/opencode-pty.log 2>&1 &
OC_PID=$!
echo "OpenCode PID: $OC_PID"

# Wait for telemetry server to start
sleep 8

echo ""
echo "=== Checking telemetry server on port 8081 ==="
grep -i "telemetry\|kernel\|init\|listening\|start" /tmp/opencode-pty.log 2>/dev/null | head -10

# Check if port 8081 is listening
if command -v ss >/dev/null 2>&1; then
  ss -tlnp | grep 8081
elif [ -f /proc/net/tcp ]; then
  cat /proc/net/tcp | grep ":1F91"  # 8081 in hex
else
  netstat -tlnp 2>/dev/null | grep 8081 || echo "Port 8081 status unknown"
fi

echo ""
echo "=== OpenCode log tail ==="
tail -20 /tmp/opencode-pty.log 2>/dev/null
