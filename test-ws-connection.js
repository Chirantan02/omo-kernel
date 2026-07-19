const WebSocket = require('ws');

console.log('Testing WebSocket connection to telemetry server...');
console.log('Target: ws://127.0.0.1:8081/ws');
console.log('');

const ws = new WebSocket('ws://127.0.0.1:8081/ws');

ws.on('open', () => {
  console.log('✅ CONNECTED to telemetry server on 127.0.0.1:8081');
});

ws.on('message', (data) => {
  try {
    const frame = JSON.parse(data.toString());
    console.log('✅ Received frame:', JSON.stringify(frame, null, 2).slice(0, 200));
  } catch (e) {
    console.log('📨 Raw message:', data.toString().slice(0, 200));
  }
  ws.close();
  process.exit(0);
});

ws.on('error', (err) => {
  console.log('❌ CONNECTION FAILED:', err.message);
  console.log('');
  console.log('Possible causes:');
  console.log('  1. OpenCode not running in WSL (no telemetry server)');
  console.log('  2. Port 8081 not forwarded from Windows to WSL');
  console.log('  3. telemetry.start() failed silently (caught by try-catch)');
  console.log('');
  console.log('To check WSL port forwarding:');
  console.log('  netsh interface portproxy show v4tov4 | findstr 8081');
  console.log('  wsl -- hostname -I');
  process.exit(1);
});

setTimeout(() => {
  console.log('⏱️  Timeout - no response in 5 seconds');
  ws.close();
  process.exit(1);
}, 5000);
