@echo off
setlocal

set "BIN_DIR=%~dp0"
set "BINARY=%BIN_DIR%..\node_modules\opencode-windows-x64\bin\opencode.exe"

if exist "%BINARY%" (
  "%BINARY%" %*
  exit /b %ERRORLEVEL%
)

echo Error: opencode binary not found at %BINARY%
echo Try running "bun run build -- --single" from packages/opencode first.
exit /b 1
