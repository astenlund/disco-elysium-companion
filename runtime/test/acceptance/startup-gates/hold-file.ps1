param(
    [Parameter(Mandatory)][string]$Path,
    [Parameter(Mandatory)][string]$ReleaseFile,
    [int]$WaitMs = 240000
)
# Opens an existing file for reading with no sharing, so every other open of it fails until this process releases it, prints
# one JSON line once the handle is held, and holds it until the release file exists or the wait expires. The file's content is
# never read or changed. Prints a second JSON line when it releases the handle.
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$stream = [IO.File]::Open($Path, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::None)
try {
    [pscustomobject]@{ held = $true; path = $Path; heldAt = [DateTime]::UtcNow.ToString('o') } | ConvertTo-Json -Compress
    [Console]::Out.Flush()
    $deadline = [DateTime]::UtcNow.AddMilliseconds($WaitMs)
    while (-not (Test-Path -LiteralPath $ReleaseFile) -and [DateTime]::UtcNow -lt $deadline) { Start-Sleep -Milliseconds 50 }
} finally {
    $stream.Dispose()
}
[pscustomobject]@{ released = $true; byFile = (Test-Path -LiteralPath $ReleaseFile); releasedAt = [DateTime]::UtcNow.ToString('o') } | ConvertTo-Json -Compress
