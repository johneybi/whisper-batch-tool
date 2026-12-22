param(
    [switch]$Install,
    [switch]$Preview,
    [switch]$Check
)

$ErrorActionPreference = "Stop"
$ProjectRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$DesktopDir = Join-Path $ProjectRoot "desktop"
$nodeCommand = Get-Command node.exe -ErrorAction SilentlyContinue
if (-not $nodeCommand) { $nodeCommand = Get-Command node -ErrorAction SilentlyContinue }
if (-not $nodeCommand) { throw "Node.js was not found. Install Node.js, then try again." }
if (-not (Test-Path (Join-Path $DesktopDir "package.json"))) { throw "Desktop package.json was not found." }

# Use the application's native engine selection policy.
$reportJson = & $nodeCommand.Source (Join-Path $DesktopDir "electron\desktopPreflight.cjs")
if ($LASTEXITCODE -ne 0) { throw "Could not inspect the desktop configuration." }
$report = ($reportJson -join "`n") | ConvertFrom-Json
if ($Check) {
    if ($Install -or $Preview) { throw "Use -Check alone. It does not install or start anything." }
    $reportJson
    exit 0
}

$npmCommand = Get-Command npm.cmd -ErrorAction SilentlyContinue
if (-not $npmCommand) { $npmCommand = Get-Command npm -ErrorAction SilentlyContinue }
if (-not $npmCommand) { throw "npm was not found. Install Node.js, then try again." }
if (-not $Install -and -not $report.desktop_dependencies_present) {
    throw "Desktop dependencies are missing. Run with -Install when you intend to install and start the app."
}
Write-Host "Whisper Studio: $ProjectRoot"
Write-Host "Native engine: $($report.live_engine.executable) [$($report.live_engine.source)]"
if (-not $Preview -and -not $report.live_engine.file_exists) {
    if (-not $Install -or $report.live_engine.source -eq 'explicit') {
        throw "Native engine missing. Build services/native-engine or select an installed native engine."
    }
    & (Join-Path $ProjectRoot "services/native-engine/prepare-runtime.ps1")
    & (Join-Path $ProjectRoot "services/native-capture/build.ps1")
    & (Join-Path $ProjectRoot "services/native-youtube/build.ps1")
    & (Join-Path $ProjectRoot "services/native-engine/build.ps1")
}
if (-not $Preview -and $Install -and -not (Test-Path (Join-Path $ProjectRoot 'services/native-engine/runtime/youtube-source.exe'))) {
    & (Join-Path $ProjectRoot 'services/native-youtube/build.ps1')
}
Push-Location $DesktopDir
try {
    if ($Install) {
        & $npmCommand.Source install
        if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    }
    if ($Preview) {
        Write-Host "Browser preview only; Electron transcription features are unavailable."
        & $npmCommand.Source run preview
    } else {
        & $npmCommand.Source run dev
    }
    $resultCode = $LASTEXITCODE
} finally {
    Pop-Location
}
exit $resultCode
