#!/bin/sh
set -e
cd /home/chira/opencode-dev

echo "=== Starting OpenCode synchronously with 15s timeout ==="
echo "(Telemetry server runs during kernel creation, before TUI disposal)"

# Kill previous instances
pkill -f 'bun run.*packages/opencode.*index.ts' 2>/dev/null || true
sleep 1

# Start in background with explicit timeout, redirect output to file
LD_PRELOAD=/lib/libucontext.so.1 timeout 15 /home/chira/.bun/bin/bun run --cwd packages/opencode --conditions=browser src/index.ts --print-logs "/mnt/c/Users/chira/Desktop/rot/Multi Agent Orchestration/test-project" > /tmp/oc_test.log 2>&1 &
BUN_PID=$!
echo "PID: $BUN_PID"

# Wait for it to boot
sleep 5

echo ""
echo "=== Port 8081 check ==="
# Check /proc/net/tcp for port 8081 (hex: 1F91)
if [ -f /proc/net/tcp ]; then
  PORT_OPEN=$(cat /proc/net/tcp | grep ":1F91" | grep "0A" || echo "")
  if [ -n "$PORT_OPEN" ]; then
    echo "PORT 8081 IS LISTENING!"
    cat /proc/net/tcp | grep ":1F91"
  else
    echo "Port 8081 NOT listening"
    echo "--- TCP connections ---"
    cat /proc/net/tcp | head -5
  fi
fi

echo ""
echo "=== Kernel/telemetry in logs ==="
grep -i "kernel\|telemetry\|init\|createKernel\|listening\|start" /tmp/oc_test.log 2>/dev/null | head -15

echo ""
echo "=== Last 10 log lines ==="
tail -10 /tmp/oc_test.log 2>/dev/null

# Wait for timeout to kill the process
sleep 12
echo ""
echo "=== Final state after timeout ==="
wait $BUN_PID 2>/dev/null || true
echo "Process exited"
