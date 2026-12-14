<#
.SYNOPSIS
  One-click demo: runs the whole platform on this laptop and publishes it on a
  free public HTTPS link (Cloudflare quick tunnel) for teachers and for
  Twilio/Telnyx call webhooks.

.DESCRIPTION
  1. Checks Node, Redis, the Python venvs and cloudflared (downloads the
     official cloudflared.exe into tools\ if it is missing).
  2. Builds the backend and frontend (skip with -SkipBuild).
  3. Opens two free tunnels:  app link  -> frontend :3000  (serves /api too)
                              call link -> backend  :3001  (Twilio/Telnyx webhooks + wss audio)
  4. Starts the 4 AI services, the backend (BASE_URL = call link) and the
     frontend, then waits until every health check is green.
  5. Prints the link to open. Logs go to ..\logs, process ids to logs\demo-pids.json.

  Stop everything with:  .\scripts\stop-demo.ps1

.PARAMETER SkipBuild
  Reuse the last build (fast restart). Rebuild after pulling code changes.

.PARAMETER NoTunnel
  Local only (http://localhost:3000). Real phone calls need the tunnel.

.PARAMETER Force
  Stop whatever is already listening on the demo ports without asking.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\scripts\start-demo.ps1
#>
param(
  [switch]$SkipBuild,
  [switch]$NoTunnel,
  [switch]$Force
)

$ErrorActionPreference = 'Stop'
$Root    = Split-Path -Parent $PSScriptRoot
$LogDir  = Join-Path (Split-Path -Parent $Root) 'logs'
$Tools   = Join-Path $Root 'tools'
$PidFile = Join-Path $LogDir 'demo-pids.json'
New-Item -ItemType Directory -Force $LogDir | Out-Null

function Say($msg, $color = 'Cyan') { Write-Host "==> $msg" -ForegroundColor $color }
function Warn($msg) { Write-Host "  ! $msg" -ForegroundColor Yellow }
function Fail($msg) { Write-Host "  x $msg" -ForegroundColor Red; exit 1 }

function Test-Port([int]$port) {
  $c = New-Object Net.Sockets.TcpClient
  try { $c.Connect('127.0.0.1', $port); return $true } catch { return $false } finally { $c.Close() }
}

function Wait-Http([string]$url, [int]$seconds, [string]$name) {
  $deadline = (Get-Date).AddSeconds($seconds)
  while ((Get-Date) -lt $deadline) {
    try {
      $r = Invoke-WebRequest -Uri $url -UseBasicParsing -TimeoutSec 5
      if ($r.StatusCode -lt 500) { Write-Host "  ok $name" -ForegroundColor Green; return $true }
    } catch { }
    Start-Sleep -Seconds 3
  }
  Warn "$name did not answer $url within $seconds s - see the logs in $LogDir"
  return $false
}

# Read KEY=VALUE lines from an env file into a hashtable (comments/blank lines skipped).
function Read-EnvFile([string]$path) {
  $vars = @{}
  if (Test-Path $path) {
    foreach ($line in Get-Content $path) {
      if ($line -match '^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$') {
        $vars[$Matches[1]] = $Matches[2].Trim().Trim('"')
      }
    }
  }
  return $vars
}

$script:Started = @()
function Start-Svc([string]$name, [string]$exe, [string[]]$argList, [string]$cwd, [hashtable]$envVars = @{}) {
  $saved = @{}
  foreach ($k in $envVars.Keys) {
    $saved[$k] = [Environment]::GetEnvironmentVariable($k, 'Process')
    [Environment]::SetEnvironmentVariable($k, [string]$envVars[$k], 'Process')
  }
  try {
    $p = Start-Process -FilePath $exe -ArgumentList $argList -WorkingDirectory $cwd -WindowStyle Hidden -PassThru `
      -RedirectStandardOutput (Join-Path $LogDir "$name.out.log") -RedirectStandardError (Join-Path $LogDir "$name.log")
  } finally {
    foreach ($k in $saved.Keys) { [Environment]::SetEnvironmentVariable($k, $saved[$k], 'Process') }
  }
  $script:Started += [pscustomobject]@{ name = $name; pid = $p.Id }
  $script:Started | ConvertTo-Json | Set-Content -Encoding utf8 $PidFile
  return $p
}

# ── 1. Prerequisites ─────────────────────────────────────────────────────────
Say 'Checking prerequisites'
if (-not (Get-Command node -ErrorAction SilentlyContinue)) { Fail 'Node.js is not installed (https://nodejs.org, LTS).' }
$npm = (Get-Command npm.cmd -ErrorAction SilentlyContinue).Source
if (-not $npm) { Fail 'npm not found.' }

$services = @(
  @{ name = 'stt-tts';  dir = 'stt-tts-service';  port = 8001 },
  @{ name = 'leads';    dir = 'leads-service';    port = 8002 },
  @{ name = 'business'; dir = 'business-service'; port = 8003 },
  @{ name = 'llm';      dir = 'llm-service';      port = 8004 }
)
foreach ($s in $services) {
  $py = Join-Path $Root "python-services\$($s.dir)\venv\Scripts\python.exe"
  if (-not (Test-Path $py)) { Fail "Missing venv for $($s.dir). Create it: cd python-services\$($s.dir); python -m venv venv; .\venv\Scripts\pip install -r requirements.txt" }
}

if (-not (Test-Path (Join-Path $Root 'nestjs-backend\.env'))) { Fail 'nestjs-backend\.env is missing - copy it from nestjs-backend\.env.example and fill it in (see docs\DEPLOYMENT.md).' }
$backendEnv = Read-EnvFile (Join-Path $Root 'nestjs-backend\.env')
$rootEnv    = Read-EnvFile (Join-Path $Root '.env')

# Redis: local Windows service unless REDIS_URL points at a hosted one.
if (-not $backendEnv['REDIS_URL']) {
  $redisPort = if ($backendEnv['REDIS_PORT']) { [int]$backendEnv['REDIS_PORT'] } else { 6379 }
  if (-not (Test-Port $redisPort)) {
    $svc = Get-Service -Name 'Redis', 'Memurai' -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($svc) { Say "Starting the $($svc.Name) service"; Start-Service $svc.Name; Start-Sleep 2 }
    if (-not (Test-Port $redisPort)) { Fail "Redis is not running on port $redisPort. Install Redis/Memurai for Windows, or set REDIS_URL in nestjs-backend\.env to a free Redis Cloud/Upstash database." }
  }
  Write-Host '  ok Redis' -ForegroundColor Green
}

# Free the demo ports (old runs, other terminals).
$ports = @(3000, 3001) + ($services | ForEach-Object { $_.port })
$busy = @()
foreach ($port in $ports) {
  $conn = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($conn) { $busy += [pscustomobject]@{ port = $port; pid = $conn.OwningProcess; name = (Get-Process -Id $conn.OwningProcess -ErrorAction SilentlyContinue).ProcessName } }
}
if ($busy.Count) {
  $busy | ForEach-Object { Warn "port $($_.port) is in use by $($_.name) (pid $($_.pid))" }
  $answer = if ($Force) { 'y' } else { Read-Host 'Stop these processes so the demo can use the ports? [y/N]' }
  if ($answer -notmatch '^[yY]') { Fail 'Ports busy - stop those processes or re-run with -Force.' }
  $busy | ForEach-Object { Stop-Process -Id $_.pid -Force -ErrorAction SilentlyContinue }
  Start-Sleep 2
}

$cloudflared = $null
if (-not $NoTunnel) {
  $cloudflared = (Get-Command cloudflared -ErrorAction SilentlyContinue).Source
  if (-not $cloudflared) {
    $cloudflared = Join-Path $Tools 'cloudflared.exe'
    if (-not (Test-Path $cloudflared)) {
      Say 'Downloading cloudflared (official Cloudflare release, one time)'
      New-Item -ItemType Directory -Force $Tools | Out-Null
      [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
      Invoke-WebRequest -UseBasicParsing -OutFile $cloudflared `
        -Uri 'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe'
    }
  }
  Write-Host "  ok cloudflared ($cloudflared)" -ForegroundColor Green
}

# ── 2. Build ─────────────────────────────────────────────────────────────────
# The frontend calls /api on its own origin; next.config.js forwards it to the
# backend. These override .env.local so a stale NEXT_PUBLIC_API_URL there
# (e.g. http://localhost:3001/api) cannot leak into the public build.
$frontendEnv = @{ NEXT_PUBLIC_API_URL = '/api'; BACKEND_INTERNAL_URL = 'http://localhost:3001' }

if (-not $SkipBuild) {
  Say 'Building the backend (1-2 min)'
  Push-Location (Join-Path $Root 'nestjs-backend')
  try {
    if (-not (Test-Path node_modules)) { & $npm install --no-audit --no-fund; if ($LASTEXITCODE) { Fail 'npm install (backend) failed' } }
    & $npm run build; if ($LASTEXITCODE) { Fail 'Backend build failed' }
  } finally { Pop-Location }

  Say 'Building the frontend (2-5 min)'
  Push-Location (Join-Path $Root 'nextjs-frontend')
  try {
    if (-not (Test-Path node_modules)) { & $npm install --no-audit --no-fund; if ($LASTEXITCODE) { Fail 'npm install (frontend) failed' } }
    foreach ($k in $frontendEnv.Keys) { [Environment]::SetEnvironmentVariable($k, $frontendEnv[$k], 'Process') }
    & $npm run build; if ($LASTEXITCODE) { Fail 'Frontend build failed' }
  } finally { Pop-Location }
}
if (-not (Test-Path (Join-Path $Root 'nestjs-backend\dist\main.js'))) { Fail 'No backend build found - run without -SkipBuild.' }
if (-not (Test-Path (Join-Path $Root 'nextjs-frontend\.next\BUILD_ID'))) { Fail 'No frontend build found - run without -SkipBuild.' }

# ── 3. Tunnels ───────────────────────────────────────────────────────────────
function Start-Tunnel([string]$name, [int]$port) {
  $log = Join-Path $LogDir "$name.log"
  if (Test-Path $log) { Remove-Item $log -Force }
  Start-Svc $name $cloudflared @('tunnel', '--no-autoupdate', '--url', "http://localhost:$port") $Root | Out-Null
  $deadline = (Get-Date).AddSeconds(60)
  while ((Get-Date) -lt $deadline) {
    Start-Sleep 2
    if (Test-Path $log) {
      $m = Select-String -Path $log -Pattern 'https://[a-z0-9-]+\.trycloudflare\.com' -AllMatches | Select-Object -First 1
      if ($m) { return $m.Matches[0].Value }
    }
  }
  Fail "Cloudflare tunnel for port $port did not start - check $log (is the internet connection up?)"
}

$appUrl = 'http://localhost:3000'
$callUrl = 'http://localhost:3001'
if (-not $NoTunnel) {
  Say 'Opening free Cloudflare tunnels'
  $appUrl  = Start-Tunnel 'tunnel-app' 3000
  $callUrl = Start-Tunnel 'tunnel-calls' 3001
  Write-Host "  ok app link   $appUrl" -ForegroundColor Green
  Write-Host "  ok call link  $callUrl" -ForegroundColor Green
}

# ── 4. Services ──────────────────────────────────────────────────────────────
Say 'Starting the AI services (models take 1-3 min to load)'
$pyEnv = @{
  TTS_FINETUNED_LANGS   = $(if ($rootEnv['TTS_FINETUNED_LANGS']) { $rootEnv['TTS_FINETUNED_LANGS'] } else { 'ar,de,en,fr' })
  GOOGLE_PLACES_API_KEY = [string]$rootEnv['GOOGLE_PLACES_API_KEY']
  SCRAPE_MODE           = $(if ($rootEnv['SCRAPE_MODE']) { $rootEnv['SCRAPE_MODE'] } else { 'demo' })
  SERPER_API_KEY        = [string]$rootEnv['SERPER_API_KEY']
  TOMTOM_API_KEY        = [string]$rootEnv['TOMTOM_API_KEY']
  GEOAPIFY_API_KEY      = [string]$rootEnv['GEOAPIFY_API_KEY']
  HERE_API_KEY          = [string]$rootEnv['HERE_API_KEY']
  BUSINESS_DEMO_FALLBACK = $(if ($rootEnv['BUSINESS_DEMO_FALLBACK']) { $rootEnv['BUSINESS_DEMO_FALLBACK'] } else { 'false' })
  PYTHONIOENCODING      = 'utf-8'
}
foreach ($s in $services) {
  $dir = Join-Path $Root "python-services\$($s.dir)"
  Start-Svc $s.name (Join-Path $dir 'venv\Scripts\python.exe') @('-m', 'uvicorn', 'main:app', '--host', '127.0.0.1', '--port', "$($s.port)") $dir $pyEnv | Out-Null
}

Say 'Starting the backend'
# Process variables beat nestjs-backend\.env, so the tunnel URLs always win.
$apiEnv = @{
  NODE_ENV        = 'production'
  BASE_URL        = $callUrl
  FRONTEND_URL    = $appUrl
  ALLOWED_ORIGINS = "http://localhost:3000,$appUrl"
}
Start-Svc 'backend' 'node' @('dist/main.js') (Join-Path $Root 'nestjs-backend') $apiEnv | Out-Null

Say 'Starting the frontend'
Start-Svc 'frontend' $npm @('run', 'start', '--', '-p', '3000') (Join-Path $Root 'nextjs-frontend') ($frontendEnv + @{ PORT = '3000' }) | Out-Null

# ── 5. Health ────────────────────────────────────────────────────────────────
Say 'Waiting for everything to come up'
$ok = $true
$ok = (Wait-Http 'http://127.0.0.1:3001/api/health' 120 'backend') -and $ok
$ok = (Wait-Http 'http://127.0.0.1:3000' 120 'frontend') -and $ok
foreach ($s in $services) { $ok = (Wait-Http "http://127.0.0.1:$($s.port)/health" 300 "$($s.name) service") -and $ok }
if (-not $NoTunnel) {
  $ok = (Wait-Http "$appUrl/api/health" 90 'public app link') -and $ok
  $ok = (Wait-Http "$callUrl/api/health" 90 'public call link') -and $ok
}

Write-Host ''
if ($ok) { Say 'Everything is running' 'Green' } else { Say 'Started with warnings - check the logs above' 'Yellow' }
Write-Host ''
Write-Host "  Open the app:      $appUrl" -ForegroundColor White
Write-Host "  Call webhooks:     $callUrl  (set automatically for Twilio and Telnyx)" -ForegroundColor Gray
Write-Host "  Logs:              $LogDir" -ForegroundColor Gray
Write-Host "  Stop everything:   .\scripts\stop-demo.ps1" -ForegroundColor Gray
Write-Host ''
Write-Host '  The links change every time this script runs. Keep this laptop awake and online.' -ForegroundColor DarkGray
