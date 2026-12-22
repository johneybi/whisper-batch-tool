param([switch]$Check, [switch]$Stop, [string]$StateDir)

$ErrorActionPreference = 'Stop'
$root = (Resolve-Path (Join-Path $PSScriptRoot '../..')).Path
if (!$StateDir) { $StateDir = Join-Path $PSScriptRoot '.state' }
$engine = Join-Path $root 'services/native-engine/target/release/transcription-engine.exe'
$data = Join-Path $root 'services/live-engine/data'
$marker = Join-Path $data 'native-websub-endpoint.json'
$settings = Join-Path $StateDir 'settings.json'
$tokenFile = Join-Path $StateDir 'ngrok.token.dpapi'
$stopFile = Join-Path $StateDir 'stop-native'
if ($Stop) {
    if (Test-Path -LiteralPath $StateDir) { New-Item -ItemType File -Path $stopFile -Force | Out-Null }
    return
}
$ngrok = Get-Command ngrok.exe -ErrorAction SilentlyContinue
$ngrokPath = if ($ngrok) { $ngrok.Source } else { Join-Path $env:LOCALAPPDATA 'Microsoft/WindowsApps/ngrok.exe' }
$ready = (Test-Path -LiteralPath $engine -PathType Leaf) -and
    (Test-Path -LiteralPath (Join-Path $data 'app.db') -PathType Leaf) -and
    (Test-Path -LiteralPath $ngrokPath -PathType Leaf) -and
    (Test-Path -LiteralPath $settings -PathType Leaf) -and
    (Test-Path -LiteralPath $tokenFile -PathType Leaf)
if ($Check) { [pscustomobject]@{ready=$ready; receiver='rust'; credentials_configured=(Test-Path -LiteralPath $tokenFile)} | ConvertTo-Json; return }
if (!$ready) { throw 'Prepare the live database, Rust engine, and account-assigned ngrok settings first.' }

$config = Get-Content -LiteralPath $settings -Raw | ConvertFrom-Json
if ($config.schema_version -ne 1 -or $config.free_plan_confirmed -ne $true -or $config.public_url -notmatch '^https://[a-z0-9-]+\.ngrok-free\.(app|dev)/?$') {
    throw 'Invalid or unconfirmed ngrok dev domain.'
}
$lock = [IO.File]::Open((Join-Path $StateDir 'native-ingress.lock'), 'OpenOrCreate', 'ReadWrite', 'None')
$receiver = $null
$tunnel = $null
$temporary = Join-Path $StateDir ('native-agent-' + [Guid]::NewGuid().ToString('N') + '.yml')
try {
    if (Test-Path -LiteralPath $stopFile) { Remove-Item -LiteralPath $stopFile }
    $priorData = $env:DATA_DIR; $priorDatabase = $env:DATABASE_PATH; $priorRoot = $env:NATIVE_ENGINE_ROOT
    try {
        $env:DATA_DIR = $data
        $env:DATABASE_PATH = Join-Path $data 'app.db'
        $env:NATIVE_ENGINE_ROOT = Join-Path $root 'services/native-engine'
        $receiver = Start-Process -FilePath $engine -ArgumentList @('serve-websub','--port','0') -WorkingDirectory $root -WindowStyle Hidden -PassThru
    } finally {
        $env:DATA_DIR = $priorData; $env:DATABASE_PATH = $priorDatabase; $env:NATIVE_ENGINE_ROOT = $priorRoot
    }
    $endpoint = $null
    for ($i=0; $i -lt 40; $i++) {
        if ($receiver.HasExited) { throw 'Rust callback receiver exited.' }
        if (Test-Path -LiteralPath $marker) {
            $candidate = Get-Content -LiteralPath $marker -Raw | ConvertFrom-Json
            if ($candidate.pid -eq $receiver.Id -and $candidate.runtime -eq 'rust') { $endpoint = $candidate; break }
        }
        Start-Sleep -Milliseconds 250
    }
    if (!$endpoint) { throw 'Rust callback receiver did not start.' }
    Add-Type -AssemblyName System.Security
    $encrypted = [IO.File]::ReadAllBytes($tokenFile)
    $clear = [Security.Cryptography.ProtectedData]::Unprotect($encrypted,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser)
    $prior = $env:NGROK_AUTHTOKEN
    try {
        $token = [Text.Encoding]::ASCII.GetString($clear)
        if ($token -notmatch '^[A-Za-z0-9_-]{20,256}$') { throw 'Invalid ngrok credential.' }
        [IO.File]::WriteAllText($temporary, 'version: "3"' + [Environment]::NewLine)
        $env:NGROK_AUTHTOKEN = $token
        $tunnel = Start-Process -FilePath $ngrokPath -ArgumentList @('http',"http://127.0.0.1:$($endpoint.port)",'--url',$config.public_url,'--config',('"'+$temporary+'"'),'--inspect=false','--log=false') -WorkingDirectory $root -WindowStyle Hidden -PassThru
    } finally {
        $env:NGROK_AUTHTOKEN = $prior
        [Array]::Clear($clear,0,$clear.Length)
        $token = $null
    }
    [pscustomobject]@{runtime='rust';pid=$PID;receiver_pid=$receiver.Id;tunnel_pid=$tunnel.Id;receiver_port=$endpoint.port} | ConvertTo-Json -Compress | Set-Content -LiteralPath (Join-Path $StateDir 'native-owner.json') -Encoding utf8
    while (!(Test-Path -LiteralPath $stopFile)) {
        if ($receiver.HasExited -or $tunnel.HasExited) { throw 'WebSub receiver or tunnel exited.' }
        Start-Sleep -Seconds 2
    }
} finally {
    foreach ($child in @($tunnel,$receiver)) {
        if ($child -and !$child.HasExited) { Stop-Process -Id $child.Id -ErrorAction SilentlyContinue }
    }
    if (Test-Path -LiteralPath $temporary) { Remove-Item -LiteralPath $temporary }
    $lock.Dispose()
}
