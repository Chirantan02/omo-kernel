/**
 * Direct kernel test - loads the plugin dist and checks telemetry binding
 */
const pluginDir = "/mnt/c/Users/chira/Desktop/rot/Multi Agent Orchestration/oh-my-opencode";

// First check what's available
const fs = require("fs");
const path = require("path");

console.log("=== Checking dist ===");
const distPath = path.join(pluginDir, "dist", "index.js");
try {
  const stat = fs.statSync(distPath);
  console.log(`dist/index.js: ${stat.size} bytes`);
} catch(e) {
  console.log(`dist/index.js: NOT FOUND - ${e.message}`);
}

// Check if it has .default export (ESM)
console.log("\n=== Testing plugin load ===");
try {
  const plugin = require(distPath);
  console.log("Plugin loaded, keys:", Object.keys(plugin));
  if (typeof plugin.default === "function") {
    console.log("default export is a function");
  }
} catch(e) {
  console.log("PLUGIN LOAD FAILED:", e.message);
}

// Now run opencode configuration to load the plugin
console.log("\n=== Running opencode ===");
const { execSync, spawn } = require("child_process");

const oc = spawn(
  "/home/chira/.bun/bin/bun",
  ["x", "opencode", "--version"],
  {
    cwd: "/mnt/c/Users/chira/Desktop/rot/Multi Agent Orchestration",
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, HOME: "/home/chira" }
  }
);

let output = "";
oc.stdout.on("data", d => output += d.toString());
oc.stderr.on("data", d => output += d.toString());

oc.on("close", (code) => {
  console.log(`opencode exited with code ${code}`);
  console.log("Output:", output);
});
