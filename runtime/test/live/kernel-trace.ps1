param(
    [Parameter(Mandatory)][ValidateSet('start', 'stop')][string]$Action,
    [Parameter(Mandatory)][string]$Directory
)
# Starts or stops the NT Kernel Logger session that a footprint proof records (PROC_THREAD, LOADER, FILE_IO, FILE_IO_INIT,
# FILENAME). `start` records into kernel.etl in the directory; `stop` ends the session and merges the capture into merged.etl
# there, which trace-footprint.ts reads. The directory must lie inside this repository's .tmp folder, reached without passing
# through a link, so the trace writes nothing outside the repository. Starting and stopping the trace need an elevated prompt,
# for example through gsudo; the argument checks run first.
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$repository = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '../../..')).Path
$scratch = Join-Path $repository '.tmp'
$separator = [IO.Path]::DirectorySeparatorChar

function Assert-Contained([string]$Target) {
    if (-not [IO.Path]::IsPathRooted($Target)) { throw 'The trace directory must be an absolute path.' }
    $full = [IO.Path]::GetFullPath($Target).TrimEnd($separator)
    if (-not $full.StartsWith($scratch + $separator, [StringComparison]::OrdinalIgnoreCase)) { throw "The trace directory must be inside the repository's .tmp folder, $scratch." }
    # Every existing folder from .tmp itself down to the target must be an ordinary folder: a junction or link there could carry
    # the trace's writes out of the repository. The walk ends at the first folder that does not exist yet, which start creates.
    $current = $scratch
    foreach ($part in @('') + $full.Substring($scratch.Length + 1).Split($separator)) {
        if ($part -ne '') { $current = Join-Path $current $part }
        if (-not (Test-Path -LiteralPath $current)) { break }
        if ((Get-Item -LiteralPath $current -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "The trace directory passes through a link at $current." }
    }

    return $full
}

function Assert-Elevated {
    $principal = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
    if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { throw 'The kernel trace needs an elevated prompt.' }
}

$folder = Assert-Contained $Directory
$kernel = Join-Path $folder 'kernel.etl'
$merged = Join-Path $folder 'merged.etl'
switch ($Action) {
    'start' {
        # A new or empty folder only, so a folder that stop would refuse, such as one already holding merged.etl, never gets a capture.
        if ((Test-Path -LiteralPath $folder) -and @(Get-ChildItem -LiteralPath $folder -Force).Count -gt 0) { throw "$folder already holds files; choose a new, empty folder." }
        Assert-Elevated
        New-Item -ItemType Directory -Force -Path $folder | Out-Null
        $null = Assert-Contained $folder
        # The cap bounds a capture that a failed proof leaves running. A file that fills before the chat ends stops recording, so the
        # wrapper's end marker is missing from it and the analysis fails rather than passing a partial capture.
        & xperf -on 'PROC_THREAD+LOADER+FILE_IO+FILE_IO_INIT+FILENAME' -BufferSize 1024 -MinBuffers 256 -MaxBuffers 1024 -MaxFile 4096 -FileMode Sequential -f $kernel
        if ($LASTEXITCODE -ne 0) { throw "xperf -on exited $LASTEXITCODE; no trace is running for this folder, so do not run its stop." }
    }
    'stop' {
        # Only one NT Kernel Logger session can run, so stop ends it only when it is the capture this folder's start began.
        if (-not (Test-Path -LiteralPath $kernel)) { throw "$folder holds no kernel.etl, so no capture of this folder is running; nothing was stopped." }
        if (Test-Path -LiteralPath $merged) { throw "$merged already exists." }
        Assert-Elevated
        $query = @(& logman query 'NT Kernel Logger' -ets 2>&1)
        if ($LASTEXITCODE -ne 0) { throw "logman found no running NT Kernel Logger session; nothing was stopped. $($query -join ' ')" }
        $locations = @($query | ForEach-Object { [string]$_ } | Where-Object { $_.StartsWith('Output Location:') } | ForEach-Object { $_.Substring('Output Location:'.Length).Trim() })
        if ($locations.Count -ne 1 -or -not [string]::Equals([IO.Path]::GetFullPath($locations[0]), $kernel, [StringComparison]::OrdinalIgnoreCase)) {
            throw "The running NT Kernel Logger writes to $($locations -join ', '), not to $kernel; nothing was stopped."
        }
        & xperf -d $merged
        if ($LASTEXITCODE -ne 0) { throw "xperf -d exited $LASTEXITCODE." }
    }
}
