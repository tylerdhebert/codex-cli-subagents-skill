param(
    [ValidateSet("start", "status", "tail", "wait", "stop")]
    [string]$Action = "start",
    [string]$Workspace = (Get-Location).Path,
    [string]$RunRoot,
    [string]$RunId,
    [string]$Prompt,
    [string]$PromptFile,
    [string]$Model = "composer-2.5",
    [string]$ChatId,
    [switch]$CreateChat,
    [switch]$ContinueSession,
    [switch]$KeepSandbox,
    [switch]$NoApproveMcps,
    [switch]$NoForce,
    [int]$TailLines = 80,
    [int]$PollSeconds = 10,
    [int]$TimeoutSeconds = 0
)

$ErrorActionPreference = "Stop"

function Resolve-FullPath {
    param([string]$Path)
    $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Path)
}

function Get-DefaultRunRoot {
    param([string]$WorkspacePath)
    Join-Path $WorkspacePath ".codex-subagents\cursor"
}

function New-RunId {
    $stamp = Get-Date -Format "yyyyMMdd-HHmmss"
    $suffix = [guid]::NewGuid().ToString("N").Substring(0, 8)
    "cursor-$stamp-$suffix"
}

function Get-RunDirectory {
    param(
        [string]$Root,
        [string]$Id,
        [switch]$Latest
    )

    if ($Latest) {
        $latestRun = Get-ChildItem -LiteralPath $Root -Directory -ErrorAction SilentlyContinue |
            Where-Object { Test-Path -LiteralPath (Join-Path $_.FullName "meta.json") } |
            Sort-Object LastWriteTime -Descending |
            Select-Object -First 1

        if (-not $latestRun) {
            throw "No cursor-agent subagent runs found under $Root"
        }

        return $latestRun.FullName
    }

    if (-not $Id) {
        throw "RunId is required for action '$Action'."
    }

    $dir = Join-Path $Root $Id
    if (-not (Test-Path -LiteralPath $dir)) {
        throw "Run not found: $dir"
    }
    $dir
}

function Read-Meta {
    param([string]$Dir)
    $metaPath = Join-Path $Dir "meta.json"
    if (-not (Test-Path -LiteralPath $metaPath)) {
        throw "Missing metadata file: $metaPath"
    }
    Get-Content -LiteralPath $metaPath -Raw | ConvertFrom-Json
}

function Get-DescendantProcessIds {
    param([int]$ParentId)

    $children = Get-CimInstance Win32_Process -Filter "ParentProcessId = $ParentId" -ErrorAction SilentlyContinue
    foreach ($child in $children) {
        Get-DescendantProcessIds -ParentId ([int]$child.ProcessId)
        [int]$child.ProcessId
    }
}

function Get-RunStatus {
    param([object]$Meta)

    $process = Get-Process -Id ([int]$Meta.pid) -ErrorAction SilentlyContinue
    $childPids = @()
    if ($process) {
        $childPids = @(Get-DescendantProcessIds -ParentId ([int]$Meta.pid))
    }

    $exitCode = $null
    if (Test-Path -LiteralPath $Meta.exitCodePath) {
        $exitCodeText = (Get-Content -LiteralPath $Meta.exitCodePath -Raw).Trim()
        if ($exitCodeText.Length -gt 0) {
            $exitCode = [int]$exitCodeText
        }
    }

    [pscustomobject]@{
        cli = $Meta.cli
        runId = $Meta.runId
        running = [bool]$process
        pid = [int]$Meta.pid
        childPids = $childPids
        exitCode = $exitCode
        workspace = $Meta.workspace
        model = $Meta.model
        chatId = $Meta.chatId
        startedAt = $Meta.startedAt
        runDir = $Meta.runDir
        stdout = $Meta.stdoutPath
        stderr = $Meta.stderrPath
        prompt = $Meta.promptPath
    }
}

$Workspace = Resolve-FullPath $Workspace
if (-not $RunRoot) {
    $RunRoot = Get-DefaultRunRoot -WorkspacePath $Workspace
}
$RunRoot = Resolve-FullPath $RunRoot

if ($Action -eq "start") {
    if (-not $RunId) {
        $RunId = New-RunId
    }

    if ($CreateChat -and $ContinueSession) {
        throw "Use either -CreateChat or -ContinueSession, not both."
    }
    if ($CreateChat -and $ChatId) {
        throw "Use either -CreateChat or -ChatId, not both."
    }

    if ($CreateChat) {
        $ChatId = (cursor-agent create-chat).Trim()
    }

    $runDir = Join-Path $RunRoot $RunId
    New-Item -ItemType Directory -Force -Path $runDir | Out-Null

    $promptPath = Join-Path $runDir "prompt.md"
    if ($PromptFile) {
        $sourcePromptPath = Resolve-FullPath $PromptFile
        if (-not (Test-Path -LiteralPath $sourcePromptPath)) {
            throw "PromptFile not found: $sourcePromptPath"
        }
        Copy-Item -LiteralPath $sourcePromptPath -Destination $promptPath -Force
    } elseif ($Prompt) {
        Set-Content -LiteralPath $promptPath -Value $Prompt -NoNewline
    } else {
        throw "Provide -Prompt or -PromptFile for start."
    }

    $stdoutPath = Join-Path $runDir "stdout.log"
    $stderrPath = Join-Path $runDir "stderr.log"
    $configPath = Join-Path $runDir "config.json"
    $metaPath = Join-Path $runDir "meta.json"
    $runnerPath = Join-Path $runDir "runner.ps1"
    $exitCodePath = Join-Path $runDir "exit-code.txt"

    $config = [ordered]@{
        cli = "cursor-agent"
        workspace = $Workspace
        runId = $RunId
        model = $Model
        promptPath = $promptPath
        chatId = $ChatId
        continueSession = [bool]$ContinueSession
        trust = $true
        force = -not [bool]$NoForce
        sandboxDisabled = -not [bool]$KeepSandbox
        approveMcps = -not [bool]$NoApproveMcps
        stdoutPath = $stdoutPath
        stderrPath = $stderrPath
        exitCodePath = $exitCodePath
    }
    $config | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath $configPath

    $runner = @'
param([string]$ConfigPath)
$ErrorActionPreference = "Stop"
$config = Get-Content -LiteralPath $ConfigPath -Raw | ConvertFrom-Json
Set-Location -LiteralPath $config.workspace
$prompt = Get-Content -LiteralPath $config.promptPath -Raw

$args = @("--print", "--output-format", "text", "--workspace", $config.workspace, "--model", $config.model)
if ($config.trust) { $args += "--trust" }
if ($config.force) { $args += "--force" }
if ($config.sandboxDisabled) { $args += @("--sandbox", "disabled") }
if ($config.approveMcps) { $args += "--approve-mcps" }
if ($config.chatId) { $args += @("--resume", $config.chatId) }
if ($config.continueSession) { $args += "--continue" }
$args += $prompt

$code = 1
try {
    $ErrorActionPreference = "Continue"
    & cursor-agent @args > $config.stdoutPath 2> $config.stderrPath
    $ErrorActionPreference = "Stop"
    if ($null -eq $LASTEXITCODE) { $code = 0 } else { $code = [int]$LASTEXITCODE }
} catch {
    ($_ | Out-String) | Add-Content -LiteralPath $config.stderrPath
    $code = 1
}
Set-Content -LiteralPath $config.exitCodePath -Value $code
exit $code
'@
    Set-Content -LiteralPath $runnerPath -Value $runner

    $process = Start-Process powershell.exe `
        -ArgumentList @("-NoProfile", "-ExecutionPolicy", "Bypass", "-File", $runnerPath, "-ConfigPath", $configPath) `
        -WindowStyle Hidden `
        -PassThru

    $meta = [ordered]@{
        cli = "cursor-agent"
        runId = $RunId
        pid = $process.Id
        startedAt = (Get-Date).ToString("o")
        workspace = $Workspace
        model = $Model
        chatId = $ChatId
        runDir = $runDir
        configPath = $configPath
        promptPath = $promptPath
        runnerPath = $runnerPath
        stdoutPath = $stdoutPath
        stderrPath = $stderrPath
        exitCodePath = $exitCodePath
        continueSession = [bool]$ContinueSession
        trust = $true
        force = -not [bool]$NoForce
        sandboxDisabled = -not [bool]$KeepSandbox
        approveMcps = -not [bool]$NoApproveMcps
    }
    $meta | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath $metaPath

    Get-RunStatus -Meta ([pscustomobject]$meta) | ConvertTo-Json -Depth 5
} else {
    $runDirForAction = Get-RunDirectory -Root $RunRoot -Id $RunId -Latest:(!$RunId)
    $metaForAction = Read-Meta -Dir $runDirForAction

    switch ($Action) {
        "status" {
            Get-RunStatus -Meta $metaForAction | ConvertTo-Json -Depth 5
        }
        "tail" {
            Write-Output "== stdout: $($metaForAction.stdoutPath) =="
            if (Test-Path -LiteralPath $metaForAction.stdoutPath) {
                Get-Content -LiteralPath $metaForAction.stdoutPath -Tail $TailLines
            }
            Write-Output "== stderr: $($metaForAction.stderrPath) =="
            if (Test-Path -LiteralPath $metaForAction.stderrPath) {
                Get-Content -LiteralPath $metaForAction.stderrPath -Tail $TailLines
            }
        }
        "wait" {
            $started = Get-Date
            while ($true) {
                $status = Get-RunStatus -Meta $metaForAction
                if (-not $status.running) {
                    $status | ConvertTo-Json -Depth 5
                    break
                }
                if ($TimeoutSeconds -gt 0 -and ((Get-Date) - $started).TotalSeconds -ge $TimeoutSeconds) {
                    $status | ConvertTo-Json -Depth 5
                    break
                }
                Start-Sleep -Seconds $PollSeconds
            }
        }
        "stop" {
            $status = Get-RunStatus -Meta $metaForAction
            if (-not $status.running) {
                $status | ConvertTo-Json -Depth 5
                break
            }

            $ids = @($status.childPids | Sort-Object -Descending) + @($status.pid)
            foreach ($id in $ids) {
                $process = Get-Process -Id $id -ErrorAction SilentlyContinue
                if ($process) {
                    Stop-Process -Id $id -Force
                }
            }
            Start-Sleep -Milliseconds 250
            Get-RunStatus -Meta $metaForAction | ConvertTo-Json -Depth 5
        }
    }
}
