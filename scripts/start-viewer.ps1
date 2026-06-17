param(
    [string]$Workspace = (Get-Location).Path,
    [int]$Port = 49377,
    [switch]$NoOpen
)

$ErrorActionPreference = "Stop"

$skillRoot = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
$serverPath = Join-Path $skillRoot "viewer\server.mjs"
$runtimeDir = Join-Path $skillRoot ".viewer-runtime"
$stdoutPath = Join-Path $runtimeDir "stdout.log"
$stderrPath = Join-Path $runtimeDir "stderr.log"
$pidPath = Join-Path $runtimeDir "pid.txt"
$runnerPath = Join-Path $runtimeDir "runner.ps1"
$url = "http://127.0.0.1:$Port/?path=$([uri]::EscapeDataString((Resolve-Path -LiteralPath $Workspace).Path))"
$health = "http://127.0.0.1:$Port/api/health"

function Test-Viewer {
    param([string]$HealthUrl)
    try {
        $response = Invoke-RestMethod -Uri $HealthUrl -UseBasicParsing -TimeoutSec 2
        return $response.app -eq "cli-subagents-viewer"
    } catch {
        return $false
    }
}

New-Item -ItemType Directory -Force -Path $runtimeDir | Out-Null

if (-not (Test-Viewer -HealthUrl $health)) {
    $runner = @"
`$ErrorActionPreference = "Stop"
& node "$serverPath" $Port > "$stdoutPath" 2> "$stderrPath"
"@
    Set-Content -LiteralPath $runnerPath -Value $runner
    $process = Start-Process powershell.exe `
        -ArgumentList @("-NoProfile", "-ExecutionPolicy", "Bypass", "-File", $runnerPath) `
        -WindowStyle Hidden `
        -PassThru
    Set-Content -LiteralPath $pidPath -Value $process.Id

    $deadline = (Get-Date).AddSeconds(8)
    while ((Get-Date) -lt $deadline) {
        if (Test-Viewer -HealthUrl $health) { break }
        Start-Sleep -Milliseconds 250
    }
}

if (-not (Test-Viewer -HealthUrl $health)) {
    throw "subagent viewer did not start on $health. stderr: $(Get-Content -LiteralPath $stderrPath -Raw -ErrorAction SilentlyContinue)"
}

if (-not $NoOpen) {
    Start-Process $url | Out-Null
}

[pscustomobject]@{
    url = $url
    health = $health
    port = $Port
    running = $true
    stdout = $stdoutPath
    stderr = $stderrPath
    pidFile = $pidPath
} | ConvertTo-Json
