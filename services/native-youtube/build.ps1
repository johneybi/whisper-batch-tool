$ErrorActionPreference = 'Stop'
$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '../..')).Path
$nativeBuild = Join-Path $repoRoot '.native-build'
$runtime = Join-Path $repoRoot 'services/native-engine/runtime'
$localCargo = Join-Path $nativeBuild 'cargo/bin/cargo.exe'
$names = @('PATH','RUSTUP_HOME','CARGO_HOME','RUSTFLAGS','CC_x86_64_pc_windows_gnu','AR_x86_64_pc_windows_gnu')
$prior = @{}
foreach ($name in $names) { $prior[$name] = [Environment]::GetEnvironmentVariable($name,'Process') }
try {
    if (Test-Path -LiteralPath $localCargo) {
        $env:RUSTUP_HOME = Join-Path $nativeBuild 'rustup'
        $env:CARGO_HOME = Join-Path $nativeBuild 'cargo'
        $toolchain = Get-ChildItem -LiteralPath $nativeBuild -Directory -Filter 'llvm-mingw-*-ucrt-x86_64' | Sort-Object Name -Descending | Select-Object -First 1
        if (!$toolchain) { throw 'A worktree LLVM-MinGW C toolchain is required for embedded QuickJS.' }
        $llvm = Join-Path $toolchain.FullName 'bin'
        $env:PATH = (Join-Path $env:CARGO_HOME 'bin') + ';' + $llvm + ';' + $env:PATH
        $env:CC_x86_64_pc_windows_gnu = Join-Path $llvm 'x86_64-w64-mingw32-clang.exe'
        $env:AR_x86_64_pc_windows_gnu = Join-Path $llvm 'llvm-ar.exe'
        $env:RUSTFLAGS = '-C linker=rust-lld -C linker-flavor=ld.lld'
        $cargo = $localCargo
    } else { $cargo = (Get-Command cargo -ErrorAction Stop).Source }
    & $cargo build --release --locked --manifest-path (Join-Path $PSScriptRoot 'Cargo.toml')
    if ($LASTEXITCODE -ne 0) { throw "Rust YouTube build failed ($LASTEXITCODE)." }
    New-Item -ItemType Directory -Path $runtime -Force | Out-Null
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'target/release/youtube-source.exe') -Destination (Join-Path $runtime 'youtube-source.exe') -Force
} finally {
    foreach ($name in $names) { [Environment]::SetEnvironmentVariable($name,$prior[$name],'Process') }
}
