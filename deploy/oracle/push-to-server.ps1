<#
.SYNOPSIS
  Deploys the whole platform from this laptop to your Oracle Cloud VM and
  starts it at https://<domain> — the permanent link you share.

.DESCRIPTION
  1. Packs the code (without node_modules, venvs, builds, logs) plus your
     nestjs-backend\.env and the root .env, and uploads it.
  2. Uploads the model folders (about 4.2 GB, first time only; skip later
     with -SkipModels).
  3. On the server: installs Docker, opens ports 80/443, adds swap
     (setup-server.sh), then builds and starts everything with automatic
     HTTPS (deploy.sh).

  Run it again after any code change to redeploy (add -SkipModels).

.PARAMETER Server
  The VM's public IP address (Oracle console -> Compute -> Instances).

.PARAMETER Key
  The private key you downloaded when creating the VM (e.g. ssh-key-2026-11-23.key).

.PARAMETER User
  SSH user: "ubuntu" for Ubuntu images (default), "opc" for Oracle Linux.

.PARAMETER Domain
  Public hostname. Default: <ip-with-dashes>.sslip.io (works with no signup).
  For a nicer name use a free DuckDNS name, e.g. myfyp.duckdns.org.

.PARAMETER AiThreads
  CPU threads per AI service: 2 for a 2-OCPU VM (default), 4 for 4 OCPU.

.PARAMETER SkipModels
  Do not upload the model folders (they are already on the server).

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\deploy\oracle\push-to-server.ps1 -Server 140.238.10.20 -Key C:\Users\me\Downloads\ssh-key.key
#>
param(
  [Parameter(Mandatory = $true)][string]$Server,
  [Parameter(Mandatory = $true)][string]$Key,
  [string]$User = 'ubuntu',
  [string]$Domain,
  [int]$AiThreads = 2,
  [switch]$SkipModels
)

$ErrorActionPreference = 'Stop'
$Root  = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$Stage = Join-Path $env:TEMP 'fyp-deploy'
# Server paths are relative to the user's home directory (ssh and scp start there).
$Remote = 'fyp/app'

function Say($m) { Write-Host "==> $m" -ForegroundColor Cyan }
function Fail($m) { Write-Host "  x $m" -ForegroundColor Red; exit 1 }

if (-not (Get-Command ssh -ErrorAction SilentlyContinue)) { Fail 'OpenSSH client not found. Settings -> System -> Optional features -> add "OpenSSH Client".' }
if (-not (Test-Path $Key)) { Fail "Key file not found: $Key" }
if (-not (Test-Path (Join-Path $Root 'nestjs-backend\.env'))) { Fail 'nestjs-backend\.env is missing - fill it in first (docs\DEPLOYMENT.md).' }
if (-not $Domain) { $Domain = ($Server -replace '\.', '-') + '.sslip.io' }

# OpenSSH refuses a private key other users can read ("UNPROTECTED PRIVATE KEY FILE").
& icacls.exe $Key /inheritance:r /grant:r "$($env:USERNAME):(R)" *> $null

$sshOpts = @('-i', $Key, '-o', 'StrictHostKeyChecking=accept-new', '-o', 'ServerAliveInterval=30')
$target = "$User@$Server"
function Invoke-Remote([string]$cmd) {
  & ssh @sshOpts $target $cmd
  if ($LASTEXITCODE) { Fail "Remote command failed: $cmd" }
}
function Copy-ToRemote([string]$local, [string]$dest, [switch]$Recurse) {
  $scpArgs = @($sshOpts)
  if ($Recurse) { $scpArgs += '-r' }
  & scp @scpArgs $local "${target}:$dest"
  if ($LASTEXITCODE) { Fail "Upload failed: $local" }
}

Say "Connecting to $target"
Invoke-Remote 'echo connected: $(uname -m), $(nproc) CPU; mkdir -p fyp/app'

# ── Code ─────────────────────────────────────────────────────────────────────
Say 'Packing the code'
if (Test-Path $Stage) { Remove-Item -Recurse -Force $Stage }
New-Item -ItemType Directory -Force (Join-Path $Stage 'app') | Out-Null
$excludeDirs = @('node_modules', 'venv', '.venv', '.next', 'dist', '.git', '__pycache__', '.pytest_cache',
                 '.ruff_cache', 'coverage', 'tools', 'model', 'models', '.claude', '.vscode')
& robocopy.exe $Root (Join-Path $Stage 'app') /E /NFL /NDL /NJH /NJS /NP /XD @excludeDirs /XF '*.log' '.env.local' '*.tsbuildinfo' | Out-Null
if ($LASTEXITCODE -ge 8) { Fail "Copying the code failed (robocopy exit $LASTEXITCODE)" }

# deploy/oracle/.env: the domain plus the AI-service settings from the root .env.
$rootEnv = @{}
$rootEnvFile = Join-Path $Root '.env'
if (Test-Path $rootEnvFile) {
  foreach ($line in Get-Content $rootEnvFile) {
    if ($line -match '^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$') { $rootEnv[$Matches[1]] = $Matches[2].Trim().Trim('"') }
  }
}
$scrape = if ($rootEnv['SERPER_API_KEY']) { $(if ($rootEnv['SCRAPE_MODE']) { $rootEnv['SCRAPE_MODE'] } else { 'live' }) } else { 'demo' }
$deployEnv = @(
  "DOMAIN=$Domain",
  "AI_THREADS=$AiThreads",
  "TTS_FINETUNED_LANGS=$(if ($rootEnv['TTS_FINETUNED_LANGS']) { $rootEnv['TTS_FINETUNED_LANGS'] } else { 'ar,de,en,fr' })",
  "SCRAPE_MODE=$scrape",
  "SERPER_API_KEY=$($rootEnv['SERPER_API_KEY'])",
  "GOOGLE_PLACES_API_KEY=$($rootEnv['GOOGLE_PLACES_API_KEY'])"
) -join "`n"
[IO.File]::WriteAllText((Join-Path $Stage 'app\deploy\oracle\.env'), "$deployEnv`n")

$tarball = Join-Path $Stage 'app.tgz'
& tar.exe -czf $tarball -C $Stage app
if ($LASTEXITCODE) { Fail 'Packing failed' }
Say ("Uploading code ({0:N1} MB)" -f ((Get-Item $tarball).Length / 1MB))
Copy-ToRemote $tarball 'fyp/app.tgz'
# Files edited on Windows may carry CRLF; bash and docker env files need LF.
# Remote commands use only single quotes: Windows PowerShell mangles nested double quotes.
Invoke-Remote 'tar -xzf fyp/app.tgz -C fyp && rm fyp/app.tgz && find fyp/app -name ''*.sh'' -exec sed -i ''s/\r$//'' {} + && sed -i ''s/\r$//'' fyp/app/deploy/oracle/.env fyp/app/deploy/oracle/Caddyfile fyp/app/nestjs-backend/.env'

# ── Models ───────────────────────────────────────────────────────────────────
$models = @(
  @{ svc = 'stt-tts-service';  dir = 'models' },
  @{ svc = 'leads-service';    dir = 'model' },
  @{ svc = 'business-service'; dir = 'model' },
  @{ svc = 'llm-service';      dir = 'models' }
)
if (-not $SkipModels) {
  foreach ($m in $models) {
    $local = Join-Path $Root "python-services\$($m.svc)\$($m.dir)"
    if (-not (Test-Path $local)) { Fail "Model folder missing: $local" }
    $size = (Get-ChildItem $local -Recurse -File | Measure-Object Length -Sum).Sum / 1MB
    Say ("Uploading $($m.svc) models ({0:N0} MB) - this can take a while" -f $size)
    Invoke-Remote "rm -rf $Remote/python-services/$($m.svc)/$($m.dir)"
    Copy-ToRemote $local "$Remote/python-services/$($m.svc)/" -Recurse
  }
} else {
  Say 'Skipping model upload (-SkipModels)'
}

# ── Server setup + deploy ────────────────────────────────────────────────────
Say 'Preparing the server (Docker, firewall, swap)'
Invoke-Remote "bash $Remote/deploy/oracle/setup-server.sh"

Say 'Building and starting (first time: 30-60 min; later: a few minutes)'
Invoke-Remote "bash $Remote/deploy/oracle/deploy.sh"

Remove-Item -Recurse -Force $Stage
Write-Host ''
Write-Host "  Your app: https://$Domain" -ForegroundColor Green
Write-Host '  Share this link. It stays up while the VM runs.' -ForegroundColor Gray
