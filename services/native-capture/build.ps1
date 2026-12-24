$ErrorActionPreference = 'Stop'
$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '../..')).Path
$nativeBuild = Join-Path $repoRoot '.native-build'
$localCargo = Join-Path $nativeBuild 'cargo/bin/cargo.exe'
$savedPath = $env:PATH
$savedRustup = $env:RUSTUP_HOME
$savedCargo = $env:CARGO_HOME
$savedFlags = $env:RUSTFLAGS

try {
    if (Test-Path -LiteralPath $localCargo) {
        $env:RUSTUP_HOME = Join-Path $nativeBuild 'rustup'
        $env:CARGO_HOME = Join-Path $nativeBuild 'cargo'
        $env:PATH = (Join-Path $env:CARGO_HOME 'bin') + ';' + (Join-Path $nativeBuild 'mingw64/bin') + ';' + $savedPath
        $gitMingw = Join-Path $env:ProgramFiles 'Git/mingw64/bin'
        if (Test-Path -LiteralPath $gitMingw) { $env:PATH += ';' + $gitMingw }
        $env:RUSTFLAGS = '-C linker=rust-lld -C linker-flavor=ld.lld'
        $cargo = $localCargo
    } else {
        $cargo = (Get-Command cargo -ErrorAction Stop).Source
    }
    & $cargo build --release --locked --manifest-path (Join-Path $PSScriptRoot 'Cargo.toml')
    if ($LASTEXITCODE -ne 0) { throw "Rust capture build failed ($LASTEXITCODE)." }
} finally {
    $env:PATH = $savedPath
    $env:RUSTUP_HOME = $savedRustup
    $env:CARGO_HOME = $savedCargo
    $env:RUSTFLAGS = $savedFlags
}
