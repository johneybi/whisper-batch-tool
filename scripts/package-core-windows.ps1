param([string]$OutputPath)

$ErrorActionPreference = 'Stop'
$root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
. (Join-Path $PSScriptRoot 'write-package.ps1')
if (!$OutputPath) { $OutputPath = Join-Path $root 'release/whisper-batch-tool-core-windows-source.zip' }

# The core package is built from an explicit source allowlist. Runtime data,
# installed modules, local builds, credentials, and download caches are outside it.
$files = @(
    'run_electron.bat',
    'scripts/run_desktop_dev_windows.ps1',
    'docs/CORE_INSTALL.md',
    'docs/PERSONALIZATION.md',
    'docs/personalization-starter/README.md',
    'docs/personalization-starter/personalization.json',
    'docs/personalization-starter/index.cjs',
    'docs/personalization-starter/client.cjs',
    'services/personalizations/README.md',
    'desktop/package.json',
    'desktop/package-lock.json',
    'desktop/index.html',
    'desktop/vite.config.js',
    'desktop/jsconfig.json',
    'desktop/components.json',
    'desktop/public/Pretendard-LICENSE',
    'services/live-engine/asr-quality.example.json',
    'services/native-common/Cargo.toml',
    'services/native-engine/Cargo.toml',
    'services/native-engine/Cargo.lock',
    'services/native-engine/build.ps1',
    'services/native-engine/prepare-runtime.ps1',
    'services/native-engine/README.md',
    'services/native-capture/Cargo.toml',
    'services/native-capture/Cargo.lock',
    'services/native-capture/build.ps1',
    'services/native-capture/run-worktree.ps1',
    'services/native-capture/README.md',
    'services/native-youtube/Cargo.toml',
    'services/native-youtube/Cargo.lock',
    'services/native-youtube/build.ps1',
    'services/native-youtube/README.md',
    'services/transcript-mcp/package.json',
    'services/transcript-mcp/package-lock.json',
    'services/transcript-mcp/README.md',
    'services/transcript-mcp/connect.js',
    'services/transcript-mcp/events.js',
    'services/transcript-mcp/excerpts.js',
    'services/transcript-mcp/server.js',
    'services/transcript-mcp/transcripts.js',
    'services/transcript-mcp/run.ps1'
    'services/websub-ingress/run-native.ps1'
    'services/websub-ingress/README-NATIVE.md'
)
$sourceTrees = @{
    'desktop/electron' = @('.cjs', '.png', '.svg', '.html', '.css')
    'desktop/src' = @('.js', '.jsx', '.css', '.svg', '.png', '.woff2')
    'desktop/public' = @('.svg', '.png', '.ico')
    'desktop/scripts' = @('.mjs')
    'services/native-common/src' = @('.rs')
    'services/native-engine/src' = @('.rs', '.html')
    'services/native-capture/src' = @('.rs')
    'services/native-youtube/src' = @('.rs')
    'services/transcript-mcp/test' = @('.js')
}
foreach ($directory in $sourceTrees.Keys) {
    $files += Get-ChildItem -LiteralPath (Join-Path $root $directory) -Recurse -File |
        Where-Object { $sourceTrees[$directory] -contains $_.Extension } |
        ForEach-Object { $_.FullName.Substring($root.Length + 1).Replace('\', '/') }
}
Write-ProductPackage -SourceRoot $root -OutputPath $OutputPath -Files $files -EntryNames @{'docs/CORE_INSTALL.md' = 'README.md'}
