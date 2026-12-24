function Write-ProductPackage {
    param(
        [Parameter(Mandatory)][string]$SourceRoot,
        [Parameter(Mandatory)][string]$OutputPath,
        [Parameter(Mandatory)][string[]]$Files,
        [string]$EntryPrefix = '',
        [hashtable]$EntryNames = @{}
    )
    $ErrorActionPreference = 'Stop'
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $root = (Resolve-Path -LiteralPath $SourceRoot).Path.TrimEnd('\', '/')
    $output = [IO.Path]::GetFullPath($OutputPath)
    $parent = [IO.Path]::GetDirectoryName($output)
    New-Item -ItemType Directory -Path $parent -Force | Out-Null
    $temporary = "$output.$([guid]::NewGuid().ToString('N')).partial"
    try {
        $archive = [IO.Compression.ZipFile]::Open($temporary, [IO.Compression.ZipArchiveMode]::Create)
        try {
            foreach ($relative in ($Files | Sort-Object -Unique)) {
                $source = Get-Item -LiteralPath (Join-Path $root $relative) -ErrorAction Stop
                if ($source.PSIsContainer -or ($source.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
                    !$source.FullName.StartsWith($root + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)) {
                    throw "Invalid package source: $relative"
                }
                $entry = if ($EntryNames.ContainsKey($relative)) { $EntryNames[$relative] } else { $relative }
                $entry = ($EntryPrefix + $entry).Replace('\', '/')
                [IO.Compression.ZipFileExtensions]::CreateEntryFromFile($archive, $source.FullName, $entry, [IO.Compression.CompressionLevel]::Optimal) | Out-Null
            }
        } finally {
            $archive.Dispose()
        }
        Move-Item -LiteralPath $temporary -Destination $output -Force
        Write-Output $output
    } finally {
        if (Test-Path -LiteralPath $temporary) { Remove-Item -LiteralPath $temporary }
    }
}
