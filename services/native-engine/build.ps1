$ErrorActionPreference = 'Stop'
$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '../..')).Path
$nativeBuild = Join-Path $repoRoot '.native-build'
$localCargo = Join-Path $nativeBuild 'cargo/bin/cargo.exe'
$sqlite = Join-Path $PSScriptRoot 'runtime/sqlite'
if (-not (Test-Path -LiteralPath (Join-Path $sqlite 'sqlite3.dll'))) {
    throw 'SQLite runtime missing. Run prepare-runtime.ps1.'
}
$envNames = @('PATH','RUSTUP_HOME','CARGO_HOME','RUSTFLAGS','SQLITE3_LIB_DIR')
$previous = @{}
foreach($name in $envNames) { $previous[$name] = [Environment]::GetEnvironmentVariable($name,'Process') }
try {
    $env:SQLITE3_LIB_DIR = $sqlite
    $env:PATH = "$sqlite;$env:PATH"
    if (Test-Path -LiteralPath $localCargo) {
        $env:RUSTUP_HOME = Join-Path $nativeBuild 'rustup'
        $env:CARGO_HOME = Join-Path $nativeBuild 'cargo'
        $env:PATH = (Join-Path $env:CARGO_HOME 'bin') + ';' + (Join-Path $nativeBuild 'mingw64/bin') + ';' + $env:PATH
        $gitMingw = Join-Path $env:ProgramFiles 'Git/mingw64/bin'
        if (Test-Path -LiteralPath $gitMingw) { $env:PATH += ';' + $gitMingw }
        $env:RUSTFLAGS = '-C linker=rust-lld -C linker-flavor=ld.lld'
        $cargo = $localCargo
    } else {
        $cargo = (Get-Command cargo -ErrorAction Stop).Source
    }
    & $cargo build --release --locked --manifest-path (Join-Path $PSScriptRoot 'Cargo.toml')
    if ($LASTEXITCODE -ne 0) { throw "Native engine build failed ($LASTEXITCODE)." }
    $sourceDll = Join-Path $sqlite 'sqlite3.dll'
    $releaseDll = Join-Path $PSScriptRoot 'target/release/sqlite3.dll'
    if (!(Test-Path -LiteralPath $releaseDll) -or (Get-FileHash -LiteralPath $sourceDll).Hash -ne (Get-FileHash -LiteralPath $releaseDll).Hash) {
        Copy-Item -LiteralPath $sourceDll -Destination $releaseDll -Force
    }
} finally {
    foreach($name in $envNames) { [Environment]::SetEnvironmentVariable($name,$previous[$name],'Process') }
}
