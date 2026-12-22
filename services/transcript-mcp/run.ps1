param(
    [switch]$Stop,
    [switch]$Foreground,
    [switch]$ShareAll,
    [switch]$RestartServer,
    [int]$LivePort = 8765,
    [int]$Port = 8787,
    [string[]]$RunId = @()
)
$ErrorActionPreference = 'Stop'
$serviceRoot = $PSScriptRoot
$stateRoot = Join-Path $serviceRoot '.state'
$connectionFile = Join-Path $stateRoot 'connection.json'
$settingsFile = Join-Path $stateRoot 'launcher-settings.json'
$entryScript = Join-Path $serviceRoot 'connect.js'

if ($Stop) {
    if (-not (Test-Path -LiteralPath $connectionFile)) { Write-Output 'No saved MCP connection.'; return }
    $connection = Get-Content -LiteralPath $connectionFile -Raw | ConvertFrom-Json
    $launcherProcess = Get-CimInstance Win32_Process -Filter "ProcessId = $($connection.pid)"
    $tunnelProcess = Get-CimInstance Win32_Process -Filter "ProcessId = $($connection.tunnel_pid)"
    if ($launcherProcess -and $launcherProcess.CommandLine -and $launcherProcess.CommandLine.Contains($entryScript)) {
        Stop-Process -Id $connection.pid
    }
    if ($tunnelProcess -and $tunnelProcess.CommandLine -and $tunnelProcess.CommandLine.Contains('cloudflared') -and
        $tunnelProcess.CommandLine.Contains("http://127.0.0.1:$($connection.local_port)")) {
        Stop-Process -Id $connection.tunnel_pid
    }
    Write-Output 'Transcript MCP and HTTPS tunnel stopped.'
    return
}

if (Test-Path -LiteralPath $settingsFile) {
    $settings = Get-Content -LiteralPath $settingsFile -Raw | ConvertFrom-Json
    if (-not $PSBoundParameters.ContainsKey('LivePort')) { $LivePort = [int]$settings.live_port }
    if (-not $PSBoundParameters.ContainsKey('Port')) { $Port = [int]$settings.local_port }
    if (-not $PSBoundParameters.ContainsKey('RunId') -and -not $ShareAll) { $RunId = @($settings.run_ids) }
}
if ($ShareAll -and $PSBoundParameters.ContainsKey('RunId')) { throw 'Use either -ShareAll or -RunId.' }
if ($ShareAll) { $RunId = @() }
if ($LivePort -lt 1 -or $LivePort -gt 65535 -or $Port -lt 1 -or $Port -gt 65535) { throw 'Invalid port.' }
foreach ($sharedId in $RunId) {
    if ($sharedId -notmatch '^[A-Za-z0-9_-]{1,128}$') { throw 'Invalid shared run ID.' }
}
$reuseTunnel = $false
if (Test-Path -LiteralPath $connectionFile) {
    $saved = Get-Content -LiteralPath $connectionFile -Raw | ConvertFrom-Json
    $existing = Get-CimInstance Win32_Process -Filter "ProcessId = $($saved.pid)"
    if ($existing -and $existing.CommandLine -and $existing.CommandLine.Contains($entryScript)) {
        if (-not $RestartServer) {
            Write-Output "Connector URL: $($saved.url)"
            Write-Output 'Already running. Use -RestartServer with -ShareAll or -RunId to change sharing without changing the URL.'
            return
        }
        if ($saved.local_port -ne $Port) { throw 'Use -Stop before changing the MCP port.' }
        $tunnelProcess = Get-CimInstance Win32_Process -Filter "ProcessId = $($saved.tunnel_pid)"
        if (-not $tunnelProcess -or -not $tunnelProcess.CommandLine -or
            -not $tunnelProcess.CommandLine.Contains('cloudflared') -or
            -not $tunnelProcess.CommandLine.Contains("http://127.0.0.1:$Port")) {
            throw 'Cannot preserve the saved tunnel. Use -Stop, then start again.'
        }
        Stop-Process -Id $saved.pid
        Wait-Process -Id $saved.pid -ErrorAction SilentlyContinue
        $reuseTunnel = $true
    } elseif ($RestartServer) {
        if ($saved.local_port -ne $Port) { throw 'Cannot reuse a tunnel with a different MCP port.' }
        $tunnelProcess = Get-CimInstance Win32_Process -Filter "ProcessId = $($saved.tunnel_pid)"
        if ($tunnelProcess -and $tunnelProcess.CommandLine -and
            $tunnelProcess.CommandLine.Contains('cloudflared') -and
            $tunnelProcess.CommandLine.Contains("http://127.0.0.1:$Port")) {
            $reuseTunnel = $true
        } else { throw 'Saved tunnel is no longer running. Start again without -RestartServer.' }
    }
}

$env:WHISPER_LIVE_URL = "http://127.0.0.1:$LivePort"
$env:WHISPER_MCP_PORT = [string]$Port
$env:WHISPER_MCP_RUN_IDS = $RunId -join ','
$nodeCommand = (Get-Command node.exe).Source
New-Item -ItemType Directory -Path $stateRoot -Force | Out-Null
@{ live_port = $LivePort; local_port = $Port; run_ids = @($RunId) } |
    ConvertTo-Json -Depth 3 | Set-Content -LiteralPath $settingsFile -Encoding UTF8
$launcherArguments = @("`"$entryScript`"")
if ($reuseTunnel) { $launcherArguments += '--reuse-tunnel' }
if ($Foreground) {
    if ($reuseTunnel) { & $nodeCommand $entryScript --reuse-tunnel }
    else { & $nodeCommand $entryScript }
    return
}
$launcher = Start-Process -FilePath $nodeCommand -ArgumentList $launcherArguments -WorkingDirectory $serviceRoot `
    -WindowStyle Hidden -RedirectStandardOutput (Join-Path $stateRoot 'launcher.log') `
    -RedirectStandardError (Join-Path $stateRoot 'launcher-error.log') -PassThru
$deadline = (Get-Date).AddSeconds(50)
do {
    Start-Sleep -Milliseconds 250
    $launcher.Refresh()
    if ($launcher.HasExited) { throw "MCP launcher stopped. See $stateRoot\launcher-error.log" }
    if (Test-Path -LiteralPath $connectionFile) {
        $connection = Get-Content -LiteralPath $connectionFile -Raw | ConvertFrom-Json
        if ($connection.pid -eq $launcher.Id) {
            Write-Output "Connector URL: $($connection.url)"
            Write-Output 'MCP is running in the background. Use this script with -Stop to stop it.'
            return
        }
    }
} while ((Get-Date) -lt $deadline)
throw "MCP launch timed out. See $stateRoot\launcher-error.log"
