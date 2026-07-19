#!/bin/sh
cd /mnt/c/Users/chira/Desktop/rot/Multi\ Agent\ Orchestration || exit 1

/home/chira/.bun/bin/bun x opencode --headless -e "console.log('opencode_ready');" 2>/tmp/oc_stderr.log &
OCPID=$!
echo "PID: $OCPID"

sleep 15

echo "=== LOG ==="
cat /tmp/oh-my-opencode.log 2>/dev/null

echo ""
echo "=== STDERR (last 30) ==="
tail -30 /tmp/oc_stderr.log 2>/dev/null

echo ""
echo "=== PORT 8081 ==="
if [ -f /proc/net/tcp ]; then
  grep -i 1f91 /proc/net/tcp 2>/dev/null || echo "NOT FOUND in /proc/net/tcp"
fi
ss -tlnp 2>/dev/null | grep 8081 || echo "NOT FOUND in ss"

echo ""
echo "=== CLEANUP ==="
kill $OCPID 2>/dev/null
wait $OCPID 2>/dev/null
echo "Done"
