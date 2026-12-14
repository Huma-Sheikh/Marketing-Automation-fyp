<#
.SYNOPSIS
  Stops everything start-demo.ps1 started (services, backend, frontend, tunnels).
#>
$Root    = Split-Path -Parent $PSScriptRoot
$PidFile = Join-Path (Join-Path (Split-Path -Parent $Root) 'logs') 'demo-pids.json'

if (-not (Test-Path $PidFile)) {
  Write-Host 'Nothing to stop (no logs\demo-pids.json).' -ForegroundColor Yellow
  exit 0
}

$entries = @(Get-Content $PidFile -Raw | ConvertFrom-Json)
foreach ($e in $entries) {
  $p = Get-Process -Id $e.pid -ErrorAction SilentlyContinue
  if ($p) {
    # /T also stops the children (npm -> next, uvicorn workers).
    & taskkill.exe /PID $e.pid /T /F *> $null
    Write-Host "stopped $($e.name) (pid $($e.pid))" -ForegroundColor Green
  }
}
Remove-Item $PidFile -Force
Write-Host 'Done.' -ForegroundColor Cyan
