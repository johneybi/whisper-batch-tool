param(
    [switch]$Primary,
    [switch]$Check,
    [switch]$Wait
)

$ErrorActionPreference = 'Stop'
$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '../..')).Path
$desktop = Join-Path $repoRoot 'desktop'
$engine = Join-Path $repoRoot 'services/live-engine'
$nativeEngine = Join-Path $repoRoot 'services/native-engine'
$nativeBinary = Join-Path $nativeEngine 'target/release/transcription-engine.exe'
$youtubeBinary = Join-Path $nativeEngine 'runtime/youtube-source.exe'
$electron = Join-Path $desktop 'node_modules/electron/dist/electron.exe'
$capture = Join-Path $PSScriptRoot 'target/release/app-audio-capture.exe'
$modelRoot = Join-Path $engine 'data/models/cohere-nano-onnx'
$modelReady = Join-Path $modelRoot 'encoder.int8.onnx'

$runtimeRoot = Join-Path $repoRoot '.native-build/runtime'
$temp = Join-Path $runtimeRoot 'tmp'
$profilePath = Join-Path $repoRoot '.native-build/desktop-profile/Whisper Studio'
$required = @($nativeBinary, $youtubeBinary, $electron, $capture, $modelReady, (Join-Path $desktop 'dist/index.html'))
$missing = @($required | Where-Object { !(Test-Path -LiteralPath $_ -PathType Leaf) })
$nanoFiles = @('preprocessor.onnx','encoder.int8.onnx','decoder.int8.onnx','vocab.txt','silero_vad_v6.onnx')
$nanoMissing = @($nanoFiles | Where-Object { !(Test-Path -LiteralPath (Join-Path $modelRoot $_) -PathType Leaf) })
if ($Check) {
    [pscustomobject]@{
        ready = ($missing.Count -eq 0)
        mode = if ($Primary) { 'primary-worktree' } else { 'development-worktree' }
        profile = $profilePath
        data = Join-Path $engine 'data'
        engine = $nativeBinary
        native_youtube = $youtubeBinary
        missing = $missing
        nano_model_files_present = ($nanoMissing.Count -eq 0)
        nano_cuda_dll_present = (Test-Path -LiteralPath (Join-Path $nativeEngine 'runtime/nano/onnxruntime_providers_cuda.dll') -PathType Leaf)
        whisper_runtime_present = (Test-Path -LiteralPath (Join-Path $nativeEngine 'runtime/whisper/Release/whisper-cli.exe') -PathType Leaf)
        ffmpeg_present = ($null -ne (Get-Command ffmpeg.exe -ErrorAction SilentlyContinue))
        personalization_auto_start = [bool]$Primary
    } | ConvertTo-Json -Depth 4
    if ($missing.Count -gt 0) { exit 1 }
    exit 0
}
if ($missing.Count -gt 0) { throw "Missing worktree prerequisite: $($missing -join ', ')" }

New-Item -ItemType Directory -Path $runtimeRoot,$temp,$profilePath -Force | Out-Null
$launchEnvironment = @{
    WHISPER_DESKTOP_ISOLATED_DEV = '1'
    WHISPER_DESKTOP_PRIMARY_WORKTREE = if ($Primary) { '1' } else { $null }
    WHISPER_LIVE_PORT = '0'
    WHISPER_NATIVE_ENGINE_BINARY = $nativeBinary
    NATIVE_YOUTUBE_BINARY = $youtubeBinary
    WHISPER_LIVE_PYTHON = $null
    WHISPER_PYTHON = $null
    WHISPER_APP_CAPTURE_BINARY = $capture
    WHISPER_LIVE_ASR_BACKEND = 'cohere_nano'
    WHISPER_LIVE_DEVICE = 'cuda'
    WHISPER_LIVE_MODEL = 'large-v3-turbo'
    WHISPER_LIVE_COMPUTE_TYPE = 'float16'
    WHISPER_LIVE_LANGUAGE = 'ko'
    WHISPER_AUTO_TRANSCRIBE = if ($Primary) { $null } else { '0' }
    WHISPER_EXTENSIONS_DISABLE_AUTO = if ($Primary) { '0' } else { '1' }
    WHISPER_SUMMARY_DISABLE_AUTO = if ($Primary) { $null } else { '1' }
    NATIVE_ASR_PROFILE_PATHS = $null
    WHISPER_STUDIO_BRIDGE_DIR = (Join-Path $runtimeRoot 'bridge')
    WEBSUB_PUBLIC_BASE_URL = $null
    YOUTUBE_API_KEY = $null
    WEBSUB_MANAGEMENT_TOKEN = $null
    WHISPER_LOCAL_CHAT_TOKEN = $null
    VITE_DEV_SERVER_URL = $null
    WHISPER_DESKTOP_SMOKE_REPORT = $null
    WHISPER_DESKTOP_SMOKE_SCREENSHOT = $null
    ELECTRON_RUN_AS_NODE = $null
    PYTHONPATH = $null
    XDG_CACHE_HOME = (Join-Path $runtimeRoot 'cache')
    HF_HOME = (Join-Path $runtimeRoot 'hf')
    HF_HUB_CACHE = (Join-Path $runtimeRoot 'hf/hub')
    HF_HUB_DISABLE_XET = '1'
    TORCH_HOME = (Join-Path $runtimeRoot 'torch')
    TEMP = $temp
    TMP = $temp
}

$previous = @{}
try {
    foreach ($name in $launchEnvironment.Keys) {
        $previous[$name] = [Environment]::GetEnvironmentVariable($name, 'Process')
        [Environment]::SetEnvironmentVariable($name, $launchEnvironment[$name], 'Process')
    }
    $started = Start-Process -FilePath $electron -ArgumentList @("--user-data-dir=`"$profilePath`"", '.') -WorkingDirectory $desktop -WindowStyle Normal -PassThru
    if ($Primary) { Write-Output "Started primary worktree desktop (PID $($started.Id))." }
    else { Write-Output "Started isolated development desktop (PID $($started.Id))." }
    Write-Output "Profile: $repoRoot\.native-build\desktop-profile"
    if ($Wait) {
        $started.WaitForExit()
        exit $started.ExitCode
    }
} finally {
    foreach ($name in $previous.Keys) {
        [Environment]::SetEnvironmentVariable($name, $previous[$name], 'Process')
    }
}
