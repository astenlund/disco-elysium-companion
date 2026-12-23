param(
    [Parameter(Mandatory)][string]$Root,
    [Parameter(Mandatory)][string]$Subcommand,
    [Parameter(Mandatory)][ValidateSet('kill', 'suspend')][string]$Action,
    [int]$WaitMs = 60000
)
# Waits for a core process that runs a subcommand for the copied root, then acts on it. A core process can end within a
# tenth of a second, which is less than a look at its command line takes. So every new core process is suspended when it
# appears, and one that is not the target is resumed after the look. Prints one JSON line: the pid acted on, or
# found:false when the wait expired.
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
Add-Type -Namespace StartupGates -Name Native -MemberDefinition @'
[DllImport("ntdll.dll")] public static extern int NtSuspendProcess(IntPtr handle);
[DllImport("ntdll.dll")] public static extern int NtResumeProcess(IntPtr handle);
'@
$deadline = [DateTime]::UtcNow.AddMilliseconds($WaitMs)
$seen = [Collections.Generic.HashSet[int]]::new()
while ([DateTime]::UtcNow -lt $deadline) {
    foreach ($process in [Diagnostics.Process]::GetProcessesByName('companion-core')) {
        if (-not $seen.Add($process.Id)) { continue }
        try { $status = [StartupGates.Native]::NtSuspendProcess($process.Handle) }
        catch { continue } # The process ended before it could be suspended.
        $target = $false
        try {
            $line = (Get-CimInstance Win32_Process -Filter "ProcessId = $($process.Id)").CommandLine
            $target = $null -ne $line -and $line.Contains(" $Subcommand ") -and $line.Contains($Root)
        }
        finally { if (-not $target) { [void] [StartupGates.Native]::NtResumeProcess($process.Handle) } }
        if (-not $target) { continue }
        if ($Action -ceq 'kill') { $process.Kill() }
        [pscustomobject]@{ found = $true; pid = $process.Id; action = $Action; status = $status; actedAt = [DateTime]::UtcNow.ToString('o') } | ConvertTo-Json -Compress
        exit 0
    }
    Start-Sleep -Milliseconds 1
}
[pscustomobject]@{ found = $false } | ConvertTo-Json -Compress
exit 1
