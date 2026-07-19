# run-custom-opencode.ps1
# Launches the custom opencode-dev fork with test-project as the project directory
# and loads oh-my-opencode plugin from the local clone.

$projectDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$opencodeDev = Join-Path $projectDir "..\opencode-dev\packages\opencode"
$omoPlugin = Join-Path $projectDir "..\oh-my-opencode\dist\index.js"

$env:Path += ";$env:USERPROFILE\.bun\bin"

Write-Host "Starting custom OpenCode from: $opencodeDev" -ForegroundColor Cyan
Write-Host "Project directory: $projectDir" -ForegroundColor Cyan
Write-Host "Plugin: $omoPlugin" -ForegroundColor Cyan
Write-Host ""

Set-Location $opencodeDev
bun run --conditions=browser ./src/index.ts $projectDir
