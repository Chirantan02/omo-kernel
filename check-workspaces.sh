#!/bin/sh
set -e
cd /home/chira/opencode-dev
echo "=== Checking root package.json workspaces ==="
/home/chira/.bun/bin/bun -e "
const pkg = require('./package.json');
console.log(JSON.stringify(pkg.workspaces || pkg.workspace, null, 2));
" 2>&1 || node -e "
const pkg = JSON.parse(require('fs').readFileSync('./package.json','utf8'));
console.log(JSON.stringify(pkg.workspaces || pkg.workspace, null, 2));
" 2>&1
