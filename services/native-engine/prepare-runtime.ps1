# Windows x64 native dependencies. No Python interpreter or pip is used.
$ErrorActionPreference = 'Stop'
$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '../..')).Path
$runtime = Join-Path $PSScriptRoot 'runtime'
$downloads = Join-Path $runtime 'downloads'
$nano = Join-Path $runtime 'nano'
$whisper = Join-Path $runtime 'whisper'
$sqlite = Join-Path $runtime 'sqlite'
$models = Join-Path $repoRoot 'services/live-engine/data/models'
$nanoModel = Join-Path $models 'cohere-nano-onnx'
$whisperModel = Join-Path $models 'whisper-ggml'
New-Item -ItemType Directory -Force -Path $downloads,$nano,$whisper,$sqlite,$nanoModel,$whisperModel | Out-Null

function Get-Artifact([string]$Url,[string]$Target,[string]$Sha256='') {
    if ((Test-Path -LiteralPath $Target) -and (!$Sha256 -or (Get-FileHash -Algorithm SHA256 -LiteralPath $Target).Hash -eq $Sha256)) { return }
    $partial = "$Target.download"
    & curl.exe --fail --silent --show-error --location --retry 2 --connect-timeout 15 --max-time 1800 -o $partial $Url
    if ($LASTEXITCODE -ne 0) { throw "Download failed: $(Split-Path $Target -Leaf)" }
    if ($Sha256 -and (Get-FileHash -Algorithm SHA256 -LiteralPath $partial).Hash -ne $Sha256) { throw "Hash mismatch: $(Split-Path $Target -Leaf)" }
    Move-Item -LiteralPath $partial -Destination $Target -Force
}

if (!(Test-Path -LiteralPath (Join-Path $sqlite 'sqlite3.dll'))) {
    $archive = Join-Path $downloads 'sqlite-3.55.0.zip'
    Get-Artifact 'https://www.sqlite.org/2026/sqlite-dll-win-x64-3550000.zip' $archive
    Expand-Archive -LiteralPath $archive -DestinationPath $sqlite -Force
}
if (!(Test-Path -LiteralPath (Join-Path $sqlite 'libsqlite3.dll.a')) -and !(Test-Path -LiteralPath (Join-Path $sqlite 'sqlite3.lib'))) {
    $dlltool = Join-Path $repoRoot '.native-build/mingw64/bin/dlltool.exe'
    if (Test-Path -LiteralPath $dlltool) {
        $oldPath = $env:PATH
        try {
            $env:PATH = (Split-Path $dlltool) + ';' + (Join-Path $env:ProgramFiles 'Git/mingw64/bin') + ';' + $env:PATH
            & $dlltool -d (Join-Path $sqlite 'sqlite3.def') -D sqlite3.dll -l (Join-Path $sqlite 'libsqlite3.dll.a') -m i386:x86-64
            if ($LASTEXITCODE -ne 0) { throw 'Creating SQLite import library failed.' }
        } finally { $env:PATH = $oldPath }
    } elseif (Get-Command lib.exe -ErrorAction SilentlyContinue) {
        & lib.exe "/DEF:$(Join-Path $sqlite 'sqlite3.def')" /MACHINE:X64 "/OUT:$(Join-Path $sqlite 'sqlite3.lib')"
        if ($LASTEXITCODE -ne 0) { throw 'Creating SQLite import library failed.' }
    } else { throw 'Use the worktree GNU toolchain or a Visual Studio Developer PowerShell to generate the SQLite import library.' }
}

$packages = @(
    @{Name='onnxruntime-gpu';Version='1.28.0';Check='onnxruntime_providers_cuda.dll';Match='cp311-cp311-win_amd64.whl'},
    @{Name='nvidia-cuda-runtime';Version='13.5.76';Check='cudart64_13.dll';Match='win_amd64.whl'},
    @{Name='nvidia-cublas';Version='13.11.0.59';Check='cublas64_13.dll';Match='win_amd64.whl'},
    @{Name='nvidia-cuda-nvrtc';Version='13.5.79';Check='nvrtc64_130_0.dll';Match='win_amd64.whl'},
    @{Name='nvidia-cufft';Version='12.5.0.65';Check='cufft64_12.dll';Match='win_amd64.whl'},
    @{Name='nvidia-curand';Version='10.4.5.76';Check='curand64_10.dll';Match='win_amd64.whl'},
    @{Name='nvidia-cudnn-cu13';Version='9.29.0.40';Check='cudnn64_9.dll';Match='win_amd64.whl'},
    @{Name='nvidia-nvjitlink';Version='13.5.79';Check='nvJitLink_130_0.dll';Match='win_amd64.whl'}
)
foreach ($package in $packages) {
    if (Test-Path -LiteralPath (Join-Path $nano $package.Check)) { continue }
    # Wheel files are ZIP archives. Extract the native DLLs, not Python modules.
    $index = Invoke-RestMethod "https://pypi.org/pypi/$($package.Name)/$($package.Version)/json"
    $artifact = $index.urls | Where-Object { $_.filename.EndsWith($package.Match) } | Select-Object -First 1
    if (!$artifact) { throw "No Windows x64 wheel for $($package.Name)" }
    $archive = Join-Path $downloads ($artifact.filename + '.zip')
    $expanded = Join-Path $downloads "$($package.Name)-$($package.Version)"
    Get-Artifact $artifact.url $archive $artifact.digests.sha256
    Expand-Archive -LiteralPath $archive -DestinationPath $expanded -Force
    Get-ChildItem -LiteralPath $expanded -Recurse -File -Filter '*.dll' | Where-Object { $_.Name -ne 'onnxruntime_providers_tensorrt.dll' } | ForEach-Object {
        Copy-Item -LiteralPath $_.FullName -Destination $nano -Force
    }
    if (!(Test-Path -LiteralPath (Join-Path $nano $package.Check))) { throw "Native DLL missing: $($package.Check)" }
}

if (!(Test-Path -LiteralPath (Join-Path $whisper 'Release/whisper-cli.exe'))) {
    $archive = Join-Path $downloads 'whisper-cuda-1.9.1.zip'
    Get-Artifact 'https://github.com/ggml-org/whisper.cpp/releases/download/v1.9.1/whisper-cublas-12.4.0-bin-x64.zip' $archive
    Expand-Archive -LiteralPath $archive -DestinationPath $whisper -Force
}
$nanoBase='https://huggingface.co/AugmentedHearing/cohere-transcribe-2.0-nano-onnx/resolve/c0ae7fc1dd08f12e7bc4a381a08b271e0e9a7632'
foreach ($file in @('preprocessor.onnx','encoder.int8.onnx','decoder.int8.onnx','vocab.txt','LICENSE','NOTICE','README.md')) {
    Get-Artifact "$nanoBase/$file" (Join-Path $nanoModel $file)
}
Get-Artifact 'https://raw.githubusercontent.com/SYSTRAN/faster-whisper/v1.2.1/faster_whisper/assets/silero_vad_v6.onnx' (Join-Path $nanoModel 'silero_vad_v6.onnx')
Get-Artifact 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-large-v3-turbo.bin' (Join-Path $whisperModel 'ggml-large-v3-turbo.bin')
Write-Output 'Native libraries and models are ready. Run build.ps1.'
