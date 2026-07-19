#!/bin/sh
# Clear log
: > /tmp/oh-my-opencode.log

# Run opencode with --print-logs for debug output
/home/chira/.bun/bin/bun x opencode --prompt 'say hi' --auto --print-logs 2>/tmp/oc_run.log &
PID=$!
sleep 25

echo "=== OH-MY-OPENCODE LOG ==="
cat /tmp/oh-my-opencode.log 2>/dev/null
echo ""

echo "=== OPENCODE RUN LOG (last 40) ==="
tail -40 /tmp/oc_run.log 2>/dev/null
echo ""

echo "=== PORT 8081 ==="
ss -tlnp 2>/dev/null | grep 8081 || echo "NO PORT 8081"

echo ""
echo "=== CLEANUP ==="
kill $PID 2>/dev/null
wait $PID 2>/dev/null
echo "DONE"
