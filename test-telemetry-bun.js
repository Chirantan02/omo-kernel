// Test telemetry directly with Bun.serve
const port = 8081;

try {
  const server = Bun.serve({
    port,
    hostname: "0.0.0.0",
    fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/ws") {
        const upgraded = server.upgrade(req);
        if (upgraded) return;
      }
      return new Response("OK", { status: 200 });
    },
    websocket: {
      open(ws) { console.log("WS open"); ws.send("connected"); },
      message(ws, msg) {},
      close(ws) {},
    },
  });
  console.log(`✅ Bun.serve bound to 0.0.0.0:${port}`);
  console.log(`   hostname: ${server.hostname}, port: ${server.port}`);
  server.stop(true);
  console.log("✅ Server stopped cleanly");
} catch (err) {
  console.error(`❌ Bun.serve FAILED:`, err);
  process.exit(1);
}
