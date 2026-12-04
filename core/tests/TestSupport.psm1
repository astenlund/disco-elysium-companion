#Requires -Version 7.5

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$script:ProjectRoot = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '../..'))
$script:ProjectTmpRoot = Join-Path $script:ProjectRoot '.tmp'
$script:ScratchRoots = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::OrdinalIgnoreCase)
$script:StaleScratchSwept = $false
$script:ScratchRemovalAttempts = 3
$script:ScratchResidueSampleLimit = 16
# The default removal of one scratch tree; an attempt that leaves part of it is judged by its caller, not here.
$script:RemoveScratchTree = { param($Target) Remove-Item -LiteralPath $Target -Recurse -Force -Confirm:$false -ErrorAction SilentlyContinue }
# The default removal of one stale scratch file; a file it leaves is judged by its caller.
$script:RemoveScratchFile = { param($Target) [System.IO.File]::Delete($Target) }
# A claim rename refused because another program holds a file open is tried this many times in all, pausing between attempts.
$script:ScratchClaimAttempts = 5
$script:ScratchClaimPauseMilliseconds = 100
# Access denied, which a directory rename meets while any file beneath it is open, and a sharing violation, which a file
# rename meets while a handle without delete sharing holds the file.
$script:ScratchClaimHeldHResults = @(0x80070005, 0x80070020)
# The pause between claim attempts; tests replace it to act between attempts.
$script:PauseScratchClaim = { param($Milliseconds) [System.Threading.Thread]::Sleep($Milliseconds) }
# A test that cannot prove a scratch root's writers stopped retains the root by writing this file into it, and the stale
# sweep never reaps a root that holds it; runtime/test/support/companion.ts writes the same name.
$script:ScratchRetainedMarker = '.retained-unverified-quiescence'
function Assert-ScratchBoundarySafe {
    if (-not (Test-Path -LiteralPath $script:ProjectRoot -PathType Container)) {
        throw [System.InvalidOperationException]::new('Project root is missing or is not a directory.')
    }
    $projectRootItem = Get-Item -LiteralPath $script:ProjectRoot -Force
    if (($projectRootItem.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
        throw [System.InvalidOperationException]::new('Project root reparse points are forbidden for scratch creation.')
    }

    if (Test-Path -LiteralPath $script:ProjectTmpRoot) {
        $temporaryRootItem = Get-Item -LiteralPath $script:ProjectTmpRoot -Force
        if (($temporaryRootItem.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
            throw [System.InvalidOperationException]::new('Project .tmp reparse points are forbidden for scratch creation.')
        }
        if ($temporaryRootItem -isnot [System.IO.DirectoryInfo]) {
            throw [System.InvalidOperationException]::new('Project .tmp is not a directory.')
        }
    }
}

function Assert-True {
    param(
        [Parameter(Mandatory)] [bool] $Condition,
        [Parameter(Mandatory)] [string] $Message
    )

    if (-not $Condition) {
        throw [System.InvalidOperationException]::new("Assertion failed: $Message")
    }
}

function Assert-False {
    param(
        [Parameter(Mandatory)] [bool] $Condition,
        [Parameter(Mandatory)] [string] $Message
    )

    Assert-True -Condition (-not $Condition) -Message $Message
}

function Assert-Equal {
    param(
        [AllowNull()] $Actual,
        [AllowNull()] $Expected,
        [Parameter(Mandatory)] [string] $Message
    )

    if (-not [object]::Equals($Actual, $Expected)) {
        throw [System.InvalidOperationException]::new("Assertion failed: $Message. Expected '$Expected', actual '$Actual'.")
    }
}

function Assert-OrdinalEqual {
    param(
        [AllowNull()] $Actual,
        [AllowNull()] $Expected,
        [Parameter(Mandatory)] [string] $Message
    )

    if ($Actual -isnot [string] -or $Expected -isnot [string] -or -not [string]::Equals($Actual, $Expected, [System.StringComparison]::Ordinal)) {
        throw [System.InvalidOperationException]::new("Assertion failed: $Message. Expected ordinal '$Expected', actual '$Actual'.")
    }
}

function Assert-ThrowsType {
    param(
        [Parameter(Mandatory)] [string] $TypeName,
        [Parameter(Mandatory)] [scriptblock] $Action
    )

    try {
        & $Action
    }
    catch {
        $exception = $_.Exception
        while ($null -ne $exception) {
            if ([string]::Equals($exception.GetType().FullName, $TypeName, [System.StringComparison]::Ordinal) -or
                [string]::Equals($exception.GetType().Name, $TypeName, [System.StringComparison]::Ordinal)) {
                return
            }

            $exception = $exception.InnerException
        }

        throw [System.InvalidOperationException]::new("Assertion failed: expected exception type '$TypeName', actual '$($_.Exception.GetType().FullName)'.", $_.Exception)
    }

    throw [System.InvalidOperationException]::new("Assertion failed: expected exception type '$TypeName', but no exception was thrown.")
}

function New-BoundedPwshStartInfo {
    param(
        [Parameter(Mandatory)] [AllowEmptyString()] [string[]] $Arguments,
        [Parameter()] [string] $WorkingDirectory = $script:ProjectRoot,
        [Parameter()] [hashtable] $Environment = @{}
    )

    $startInfo = [System.Diagnostics.ProcessStartInfo]::new()
    $startInfo.FileName = 'pwsh'
    $startInfo.WorkingDirectory = [System.IO.Path]::GetFullPath($WorkingDirectory)
    $startInfo.UseShellExecute = $false
    $startInfo.RedirectStandardOutput = $true
    $startInfo.RedirectStandardError = $true
    foreach ($argument in @('-NoProfile') + $Arguments) {
        $startInfo.ArgumentList.Add($argument)
    }
    foreach ($key in $Environment.Keys) {
        $startInfo.Environment[[string] $key] = [string] $Environment[$key]
    }

    return $startInfo
}

function Start-BoundedPwsh {
    param(
        [Parameter(Mandatory)] [AllowEmptyString()] [string[]] $Arguments,
        [Parameter()] [string] $WorkingDirectory = $script:ProjectRoot,
        [Parameter()] [hashtable] $Environment = @{}
    )

    $startInfo = New-BoundedPwshStartInfo -Arguments $Arguments -WorkingDirectory $WorkingDirectory -Environment $Environment
    $process = [System.Diagnostics.Process]::Start($startInfo)

    return [pscustomobject]@{
        Process = $process
        StandardOutputTask = $process.StandardOutput.ReadToEndAsync()
        StandardErrorTask = $process.StandardError.ReadToEndAsync()
        Disposed = $false
    }
}

function Invoke-BoundedPwshBytes {
    param(
        [Parameter(Mandatory)] [AllowEmptyString()] [string[]] $Arguments,
        [Parameter()] [int] $TimeoutMilliseconds = 30000,
        [Parameter()] [string] $WorkingDirectory = $script:ProjectRoot,
        [Parameter()] [hashtable] $Environment = @{}
    )

    if ($TimeoutMilliseconds -le 0) {
        throw [System.ArgumentOutOfRangeException]::new('TimeoutMilliseconds')
    }

    $startInfo = New-BoundedPwshStartInfo -Arguments $Arguments -WorkingDirectory $WorkingDirectory -Environment $Environment
    $process = [System.Diagnostics.Process]::Start($startInfo)
    $standardOutput = [System.IO.MemoryStream]::new()
    $standardError = [System.IO.MemoryStream]::new()
    $captureCompleted = $false
    try {
        $standardOutputTask = $process.StandardOutput.BaseStream.CopyToAsync($standardOutput)
        $standardErrorTask = $process.StandardError.BaseStream.CopyToAsync($standardError)
        $exitTask = $process.WaitForExitAsync()
        $completionTask = [System.Threading.Tasks.Task]::WhenAll(@($exitTask, $standardOutputTask, $standardErrorTask))
        $timeoutTask = [System.Threading.Tasks.Task]::Delay($TimeoutMilliseconds)
        $completedTask = [System.Threading.Tasks.Task]::WhenAny(@($completionTask, $timeoutTask)).GetAwaiter().GetResult()
        if (-not [object]::ReferenceEquals($completedTask, $completionTask)) {
            try {
                if (-not $process.HasExited) {
                    $process.Kill($true)
                }
            }
            catch {
                # Test cleanup is best-effort after the composite deadline expires.
            }
            try {
                $process.StandardOutput.BaseStream.Close()
            }
            catch {
                # Test cleanup is best-effort after the composite deadline expires.
            }
            try {
                $process.StandardError.BaseStream.Close()
            }
            catch {
                # Test cleanup is best-effort after the composite deadline expires.
            }
            $graceTask = [System.Threading.Tasks.Task]::Delay([System.TimeSpan]::FromSeconds(5))
            $graceCompletedTask = [System.Threading.Tasks.Task]::WhenAny(@($completionTask, $graceTask)).GetAwaiter().GetResult()
            $captureCompleted = [object]::ReferenceEquals($graceCompletedTask, $completionTask)
            throw [System.TimeoutException]::new("Child pwsh exceeded $TimeoutMilliseconds ms plus drain grace.")
        }
        $captureCompleted = $true
        [void] $completionTask.GetAwaiter().GetResult()
        $standardOutputBytes = $standardOutput.ToArray()
        $standardErrorBytes = $standardError.ToArray()
        $strictUtf8 = [System.Text.UTF8Encoding]::new($false, $true)

        return [pscustomobject]@{
            ExitCode = $process.ExitCode
            StdOut = $strictUtf8.GetString($standardOutputBytes)
            StdErr = $strictUtf8.GetString($standardErrorBytes)
            StdOutBytes = $standardOutputBytes
            StdErrBytes = $standardErrorBytes
        }
    }
    finally {
        if ($captureCompleted) {
            $standardOutput.Dispose()
            $standardError.Dispose()
            $process.Dispose()
        }
    }
}

function Complete-BoundedPwsh {
    param(
        [Parameter(Mandatory)] [pscustomobject] $Child,
        [Parameter()] [int] $TimeoutMilliseconds = 30000
    )

    if ($TimeoutMilliseconds -le 0) {
        Stop-BoundedPwsh -Child $Child
        throw [System.ArgumentOutOfRangeException]::new('TimeoutMilliseconds')
    }

    try {
        if (-not $Child.Process.WaitForExit($TimeoutMilliseconds)) {
            $Child.Process.Kill($true)
            $Child.Process.WaitForExit()
            $null = $Child.StandardOutputTask.GetAwaiter().GetResult()
            $standardError = $Child.StandardErrorTask.GetAwaiter().GetResult()
            throw [System.TimeoutException]::new("Child pwsh exceeded $TimeoutMilliseconds ms: $standardError")
        }

        $Child.Process.WaitForExit()

        return [pscustomobject]@{
            ExitCode = $Child.Process.ExitCode
            StdOut = $Child.StandardOutputTask.GetAwaiter().GetResult()
            StdErr = $Child.StandardErrorTask.GetAwaiter().GetResult()
        }
    }
    finally {
        $Child.Disposed = $true
        $Child.Process.Dispose()
    }
}

function Stop-BoundedPwsh {
    param([Parameter(Mandatory)] [pscustomobject] $Child)

    if ($Child.Disposed) {
        return
    }

    $Child.Disposed = $true
    try {
        if (-not $Child.Process.HasExited) {
            $Child.Process.Kill($true)
            $Child.Process.WaitForExit()
        }
    }
    finally {
        $Child.Process.Dispose()
    }
}

function Invoke-BoundedPwsh {
    param(
        [Parameter(Mandatory)] [AllowEmptyString()] [string[]] $Arguments,
        [Parameter()] [int] $TimeoutMilliseconds = 30000,
        [Parameter()] [string] $WorkingDirectory = $script:ProjectRoot,
        [Parameter()] [hashtable] $Environment = @{}
    )

    if ($TimeoutMilliseconds -le 0) {
        throw [System.ArgumentOutOfRangeException]::new('TimeoutMilliseconds')
    }

    $child = Start-BoundedPwsh -Arguments $Arguments -WorkingDirectory $WorkingDirectory -Environment $Environment

    return Complete-BoundedPwsh -Child $child -TimeoutMilliseconds $TimeoutMilliseconds
}

function Wait-TestSentinel {
    param(
        [Parameter(Mandatory)] [string] $Path,
        [Parameter()] [int] $TimeoutMilliseconds = 5000
    )

    $stopwatch = [System.Diagnostics.Stopwatch]::StartNew()
    while (-not [System.IO.File]::Exists($Path)) {
        if ($stopwatch.ElapsedMilliseconds -gt $TimeoutMilliseconds) {
            throw [System.TimeoutException]::new("Sentinel '$Path' did not appear within $TimeoutMilliseconds ms.")
        }

        [System.Threading.Thread]::Sleep(10)
    }
}

function Copy-CompanionCoreTree {
    param(
        [Parameter(Mandatory)] [string] $Destination,
        [Parameter()] [string[]] $EntryScripts = @()
    )

    [void] [System.IO.Directory]::CreateDirectory($Destination)
    $coreRoot = Split-Path $PSScriptRoot -Parent
    foreach ($name in @('DigestDiff.psm1', 'EntryFence.psm1') + $EntryScripts) {
        Copy-Item -LiteralPath (Join-Path $coreRoot $name) -Destination (Join-Path $Destination $name)
    }
    Copy-Item -LiteralPath (Join-Path $coreRoot 'private') -Destination (Join-Path $Destination 'private') -Recurse
}

# Appends a redefinition of one core private function, given as its body, to the staged
# copy of the file that defines it, so a real entry script run from that staged core calls
# the redefinition instead. The repository core is untouched.
function Add-StagedCoreOverride {
    param(
        [Parameter(Mandatory)] [string] $Core,
        [Parameter(Mandatory)] [ValidatePattern('^[A-Za-z]+\.ps1$')] [string] $File,
        [Parameter(Mandatory)] [ValidatePattern('^[A-Za-z]+-[A-Za-z]+$')] [string] $Function,
        [Parameter(Mandatory)] [string] $Body
    )

    $path = Join-Path $Core "private/$File"
    $source = [System.IO.File]::ReadAllText($path, [System.Text.UTF8Encoding]::new($false, $true))
    if (-not $source.Contains("function $Function ", [System.StringComparison]::Ordinal)) { throw [System.InvalidOperationException]::new("The staged $File does not define $Function.") }
    $newline = if ($source.Contains("`r`n", [System.StringComparison]::Ordinal)) { "`r`n" } else { "`n" }
    [System.IO.File]::AppendAllText($path, "${newline}function $Function { $Body }$newline", [System.Text.UTF8Encoding]::new($false, $true))
}

# Makes every call of one staged core private function throw an unexpected exception.
function Add-StagedCoreFault {
    param(
        [Parameter(Mandatory)] [string] $Core,
        [Parameter(Mandatory)] [string] $File,
        [Parameter(Mandatory)] [string] $Function
    )

    Add-StagedCoreOverride -Core $Core -File $File -Function $Function -Body "throw [System.InvalidOperationException]::new('Injected test fault.')"
}

function Install-StubAdapterRelease {
    param(
        [Parameter(Mandatory)] [string] $AdapterDirectory,
        [Parameter()] [string] $DigestScript
    )

    if (-not $PSBoundParameters.ContainsKey('DigestScript')) {
        $DigestScript = @'
param([string] $DumpPath, [string] $OutPath, [string] $AdapterVersion, [string] $SourceDomainId, [string] $SaveName, [string] $SavedAt, [string] $SourceLength, [string] $SourceSha256)
$digest = [ordered]@{
    schemaVersion = 2; adapterVersion = [long] $AdapterVersion; game = 'stubgame'
    generatedAt = [DateTime]::UtcNow.ToString('o')
    source = [ordered]@{ domainId = $SourceDomainId; saveFile = $SaveName; savedAt = $SavedAt; byteLength = [long] $SourceLength; contentSha256 = $SourceSha256 }
    session = [ordered]@{ day = 1; time = '08:00'; location = 'loc'; playtimeNote = $null }
    character = [ordered]@{ level = 1; xp = 0; unspentPoints = 0
        money = [ordered]@{ amount = 1.0; minorUnits = 100; minorUnitsPerUnit = 100; currency = 'x' }
        vitals = @(); skills = @() }
    objectives = @(); inventory = [ordered]@{ owned = @(); equipped = @(); highlights = @() }
    extra = [ordered]@{}
}
[System.IO.File]::WriteAllText($OutPath, ($digest | ConvertTo-Json -Depth 8 -Compress), [Text.UTF8Encoding]::new($false))
'@
    }

    $packageCore = Join-Path $AdapterDirectory 'releases/2/schema-2/core'
    $packageAdapter = Join-Path $AdapterDirectory 'releases/2/schema-2/adapters/stub'
    [void] [System.IO.Directory]::CreateDirectory($packageCore)
    [void] [System.IO.Directory]::CreateDirectory($packageAdapter)
    $dumpScript = @'
param([string] $Save, [string] $Dump)
[System.IO.File]::Copy($Save, $Dump, $true)
'@
    $encoding = [System.Text.UTF8Encoding]::new($false, $true)
    [System.IO.File]::WriteAllText((Join-Path $packageAdapter 'stub-dump.ps1'), $dumpScript.TrimStart("`r", "`n"), $encoding)
    [System.IO.File]::WriteAllText((Join-Path $packageCore 'DigestDiff.psm1'), "`n", $encoding)
    [System.IO.File]::WriteAllText((Join-Path $packageAdapter 'Validate-Digest.psm1'), "function Assert-AdapterDigestSemantics { param([Parameter(Mandatory)] [object] `$Document) }`nExport-ModuleMember -Function Assert-AdapterDigestSemantics`n", $encoding)
    [System.IO.File]::WriteAllText((Join-Path $packageAdapter 'Build-Digest.ps1'), $DigestScript.TrimStart("`r", "`n"), $encoding)
}

# Stages a scratch companion root that acquires through the stub adapter: a copied core
# with the named entry scripts, the stub release and its adapter.json, and one save.
# Callers must have DigestDiff imported, because adapter.json is written with its writer.
function New-StagedStubAcquisitionRoot {
    param(
        [Parameter(Mandatory)] [ValidatePattern('^[A-Za-z0-9][A-Za-z0-9-]*$')] [string] $Prefix,
        [Parameter()] [string[]] $EntryScripts = @(),
        [Parameter()] [string] $SaveName = 's-a.zip',
        [Parameter()] [string] $SaveContent = 'save-a'
    )

    $root = New-ScratchCompanionRoot -Prefix $Prefix
    $core = Join-Path $root 'core'
    $saves = Join-Path $root 'saves'
    $adapter = Join-Path $root 'adapters/stub'
    foreach ($directory in @($saves, (Join-Path $root '.tmp'))) { [void] [System.IO.Directory]::CreateDirectory($directory) }
    Copy-CompanionCoreTree -Destination $core -EntryScripts $EntryScripts
    Install-StubAdapterRelease -AdapterDirectory $adapter
    $config = New-StubAdapterCommandConfig -SaveDirectory $saves
    [System.IO.File]::WriteAllText((Join-Path $adapter 'adapter.json'), (Invoke-InCompanionModule { param($Config) ConvertTo-CompanionJson -InputObject $Config -Budget config } @(, $config)), [System.Text.UTF8Encoding]::new($false, $true))
    $save = Join-Path $saves $SaveName
    [System.IO.File]::WriteAllText($save, $SaveContent, [System.Text.UTF8Encoding]::new($false, $true))
    [System.IO.File]::SetLastWriteTimeUtc($save, [System.DateTime]::UtcNow.AddMinutes(-5))

    return [pscustomobject]@{ Root = $root; Core = $core; Saves = $saves; Adapter = $adapter; State = (Join-Path $root 'state'); Save = $save }
}

# Produces one real core outbox record inside an owned scratch root. Runtime integration
# tests share the actual ownership/publication recipe instead of staging synthetic records.
function New-StagedStateEventRoot {
    param(
        [Parameter(Mandatory)] [ValidatePattern('^[A-Za-z0-9][A-Za-z0-9-]*$')] [string] $Prefix,
        [Parameter()] [string[]] $EntryScripts = @(),
        [Parameter()] [string] $Principal = 'S-1-5-21-1000-1001-1002-1003',
        [Parameter()] [switch] $SkipPublication
    )

    foreach ($requiredEntry in @('Set-CompanionConsumer.ps1', 'Publish-StateEvent.ps1', 'Get-TurnContext.ps1', 'Update-CompanionState.ps1', 'Get-Diff.ps1')) {
        if ($EntryScripts -cnotcontains $requiredEntry) { $EntryScripts += $requiredEntry }
    }
    $fixture = New-StagedStubAcquisitionRoot -Prefix $Prefix -EntryScripts $EntryScripts
    $switched = Invoke-BoundedPwsh -Arguments @('-File', (Join-Path $fixture.Core 'Set-CompanionConsumer.ps1'), '-CompanionRoot', $fixture.Root, '-Owner', 'runtime') -WorkingDirectory $fixture.Root -TimeoutMilliseconds 120000
    if ($switched.ExitCode -ne 0) { throw [InvalidOperationException]::new("Private fixture ownership failed: $($switched.StdErr)") }
    if (-not $SkipPublication) {
        $published = Invoke-BoundedPwsh -Arguments @('-File', (Join-Path $fixture.Core 'Publish-StateEvent.ps1'), '-CompanionRoot', $fixture.Root, '-Principal', $Principal) -WorkingDirectory $fixture.Root -TimeoutMilliseconds 120000
        if ($published.ExitCode -ne 0) { throw [InvalidOperationException]::new("Private fixture publication failed: $($published.StdErr)") }
    }

    return $fixture
}

function New-StubAdapterCommandConfig {
    param(
        [Parameter(Mandatory)] [string] $SaveDirectory,
        [Parameter()] [string[]] $DiffExcludePaths = @(),
        [Parameter()] [string[]] $AmbientExtraPaths = @()
    )

    return [ordered]@{
        game = 'stubgame'
        adapterVersion = 2L
        saveDirectory = $SaveDirectory
        saveGlob = 's-*.zip'
        maxSourceBytes = 1048576
        dumpCommand = @('pwsh', '-NoProfile', '-File', '{artifactRoot}/adapters/stub/stub-dump.ps1', '{save}', '{dump}')
        dumpEntrypointIndex = 3
        digestCommand = @('pwsh', '-NoProfile', '-File', '{artifactRoot}/adapters/stub/Build-Digest.ps1', '-DumpPath', '{dump}', '-OutPath', '{digest}', '-AdapterVersion', '{adapterVersion}', '-SourceDomainId', '{sourceDomainId}', '-SaveName', '{saveName}', '-SavedAt', '{savedAt}', '-SourceLength', '{sourceLength}', '-SourceSha256', '{sourceSha256}')
        digestEntrypointIndex = 3
        diffExcludePaths = $DiffExcludePaths
        ambientExtraPaths = $AmbientExtraPaths
    }
}

function Clear-StaleScratchRoots {
    # A harness killed before its Complete-ScratchHarness ran, or one whose roots survived
    # it, leaves them under .tmp, where they would accumulate forever. A harness that creates new scratch reaps
    # its predecessors here: only directories and files matching the exact scratch shape
    # <prefix>-<pid>-<32hex> whose embedded process id is no longer alive, directly
    # beneath the project .tmp, non-reparse. A file stands there when a harness crashed
    # while one occupied its root's path. A live PID is never touched (the creator
    # may still be running), and liveness is decided per entry when it is reached, so a
    # harness or sweeper that started during this sweep is seen as live; migration
    # artifacts, evidence roots, and hand-placed fixtures do not match the shape and are
    # never considered. A root holding the retained marker is never reaped either: its
    # writers were not proven stopped, so it stays for inspection until removed by hand.
    if ($script:StaleScratchSwept) {
        return
    }
    $script:StaleScratchSwept = $true

    Assert-ScratchBoundarySafe
    if (-not (Test-Path -LiteralPath $script:ProjectTmpRoot -PathType Container)) {
        return
    }
    $tmpRootItem = Get-Item -LiteralPath $script:ProjectTmpRoot -Force
    if (($tmpRootItem.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
        return
    }
    $temporaryRoot = $tmpRootItem.FullName.TrimEnd([System.IO.Path]::DirectorySeparatorChar)

    foreach ($entry in [System.IO.Directory]::EnumerateFileSystemEntries($temporaryRoot)) {
        $entryItem = Get-Item -LiteralPath $entry -Force -ErrorAction SilentlyContinue
        if ($null -eq $entryItem -or ($entryItem.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
            continue
        }
        if (-not ([System.IO.Directory]::GetParent($entryItem.FullName).FullName.TrimEnd([System.IO.Path]::DirectorySeparatorChar) -ceq $temporaryRoot)) {
            continue
        }
        $match = [regex]::Match($entryItem.Name, '^[A-Za-z0-9][A-Za-z0-9-]*-([0-9]+)-[0-9a-f]{32}$')
        if (-not $match.Success) {
            continue
        }
        $creatorId = 0
        if (-not [int]::TryParse($match.Groups[1].Value, [ref] $creatorId) -or -not (Test-ScratchCreatorExited -ProcessId $creatorId)) {
            continue
        }
        if ($entryItem -is [System.IO.DirectoryInfo]) {
            if ([System.IO.File]::Exists((Join-Path $entryItem.FullName $script:ScratchRetainedMarker))) {
                continue
            }
            Remove-StaleScratchRoot -Path $entryItem.FullName
        }
        else {
            Remove-StaleScratchFile -Path $entryItem.FullName
        }
    }
}

# True only on positive evidence that no process has this id: a lookup that fails for any
# other reason counts as live, so an unreadable process is never treated as gone.
function Test-ScratchCreatorExited {
    param([Parameter(Mandatory)] [int] $ProcessId)

    try {
        [System.Diagnostics.Process]::GetProcessById($ProcessId).Dispose()

        return $false
    }
    catch [System.ArgumentException] {
        return $true
    }
    catch {
        return $false
    }
}

# Parallel harnesses in one checkout reap the same dead roots together, and two recursive
# removals of one tree interfere: the provider throws a terminating Win32Exception for an
# entry the other removed, or returns with part of the tree left while the other is still
# deleting it. A sweeper therefore first claims the root by renaming it, in one atomic step,
# to a scratch-shaped name carrying its own live process id. Exactly one sweeper wins; the
# others find the root gone and skip it, and a claim abandoned by a crash is reaped by a later
# sweep once its process has exited. The winner removes the claimed tree alone and checks it
# is gone after every attempt, a bounded number of times; a root that cannot be claimed, a
# removal failure and a tree that outlasts the attempts all surface, the first naming the root
# and the last two naming both the claim and the original root, since a later sweep re-claims
# a leftover under a new name. A claim that another program briefly blocks is retried (see
# Move-ScratchClaim). -Remove exists for tests.
function Remove-StaleScratchRoot {
    param(
        [Parameter(Mandatory)] [string] $Path,
        [Parameter()] [scriptblock] $Remove = $script:RemoveScratchTree
    )

    $claim = Get-ScratchSweepClaimPath -Path $Path
    try {
        Move-ScratchClaim -Path $Path -Claim $claim
    }
    catch [System.IO.DirectoryNotFoundException], [System.IO.FileNotFoundException] {
        return
    }
    catch {
        throw [System.IO.IOException]::new("Claiming stale scratch root $Path failed: $($_.Exception.Message)", $_.Exception)
    }

    try {
        $state = Invoke-BoundedScratchRemoval -Path $claim -Remove $Remove
    }
    catch {
        throw [System.IO.IOException]::new("Removing claimed stale scratch root $claim (originally $Path) failed: $($_.Exception.Message)", $_.Exception)
    }
    # A claim replaced by something other than a directory is left alone here; a later sweep reaps a file standing
    # there once this process has exited, and never follows a reparse point.
    if ($state -cne 'gone' -and $state -cne 'other') {
        throw [System.IO.IOException]::new("Claimed stale scratch root survived $script:ScratchRemovalAttempts removal attempts: $claim (originally $Path)")
    }
}

# A stale scratch file is claimed like a root, so concurrent sweepers agree on one winner, and then deleted once,
# since a file has no partial removal to retry. A file another sweeper already took is skipped; any other claim
# failure, such as a handle that holds the file open without sharing for longer than the claim retries, surfaces naming
# the file, as for a root. A deletion failure and a file that outlasts it surface, naming both the claim and the original
# file. -Remove exists for tests.
function Remove-StaleScratchFile {
    param(
        [Parameter(Mandatory)] [string] $Path,
        [Parameter()] [scriptblock] $Remove = $script:RemoveScratchFile
    )

    $claim = Get-ScratchSweepClaimPath -Path $Path
    try {
        Move-ScratchClaim -Path $Path -Claim $claim -File
    }
    catch [System.IO.DirectoryNotFoundException], [System.IO.FileNotFoundException] {
        return
    }
    catch {
        throw [System.IO.IOException]::new("Claiming stale scratch file $Path failed: $($_.Exception.Message)", $_.Exception)
    }

    try {
        & $Remove $claim
    }
    catch {
        throw [System.IO.IOException]::new("Removing claimed stale scratch file $claim (originally $Path) failed: $($_.Exception.Message)", $_.Exception)
    }
    if ((Get-ScratchTreeState -Path $claim) -cne 'gone') {
        throw [System.IO.IOException]::new("Claimed stale scratch file survived its removal: $claim (originally $Path)")
    }
}

# The name a sweeper renames a stale entry to before removing it: beside the entry, scratch-shaped and carrying this
# live process id, so a claim abandoned by a crash is reaped by a later sweep once this process has exited.
function Get-ScratchSweepClaimPath {
    param([Parameter(Mandatory)] [string] $Path)

    return Join-Path ([System.IO.Path]::GetDirectoryName($Path)) "scratch-sweep-claim-$PID-$([guid]::NewGuid().ToString('N'))"
}

# Renames a stale directory, or with -File a stale file, to its claim. Another program can briefly hold a file of a newly
# written tree open, as a scanner or indexer does, and the rename then fails with one of the held results above; such a
# failure is retried after a pause, at most a fixed number of attempts in all. Any other failure, and a held failure that
# outlasts the attempts, is thrown as it came, so a missing entry still reads as taken by another sweeper and an entry
# that stays held still fails the sweep.
function Move-ScratchClaim {
    param(
        [Parameter(Mandatory)] [string] $Path,
        [Parameter(Mandatory)] [string] $Claim,
        [Parameter()] [switch] $File
    )

    for ($attempt = 1; ; $attempt++) {
        try {
            if ($File) {
                [System.IO.File]::Move($Path, $Claim)
            }
            else {
                [System.IO.Directory]::Move($Path, $Claim)
            }

            return
        }
        catch {
            $cause = $_.Exception
            while ($cause -is [System.Management.Automation.MethodInvocationException] -and $null -ne $cause.InnerException) {
                $cause = $cause.InnerException
            }
            $held = ($cause -is [System.IO.IOException] -or $cause -is [System.UnauthorizedAccessException]) -and $cause.HResult -in $script:ScratchClaimHeldHResults
            if (-not $held -or $attempt -ge $script:ScratchClaimAttempts) {
                throw
            }
        }
        & $script:PauseScratchClaim $script:ScratchClaimPauseMilliseconds
    }
}

# Runs a removal against one scratch tree, at most a fixed number of times, and returns what
# stands at the path afterwards (see Get-ScratchTreeState). It stops once the path is gone or
# holds something other than an ordinary directory, which a further removal must not touch, and
# retries while an ordinary or unreadable directory remains. A throwing removal is not retried.
function Invoke-BoundedScratchRemoval {
    param([Parameter(Mandatory)] [string] $Path, [Parameter(Mandatory)] [scriptblock] $Remove)

    $state = 'directory'
    for ($attempt = 1; $attempt -le $script:ScratchRemovalAttempts; $attempt++) {
        & $Remove $Path
        $state = Get-ScratchTreeState -Path $Path
        if ($state -ceq 'gone' -or $state -ceq 'other') {
            return $state
        }
    }

    return $state
}

# Describes what a surviving scratch tree still holds without naming where it lives: the
# number of entries left and up to a fixed number of their root-relative paths.
function Get-ScratchResidue {
    param([Parameter(Mandatory)] [string] $Path)

    $remaining = 0
    $sample = [System.Collections.Generic.List[string]]::new()
    try {
        foreach ($entry in [System.IO.Directory]::EnumerateFileSystemEntries($Path, '*', [System.IO.SearchOption]::AllDirectories)) {
            $remaining++
            if ($sample.Count -lt $script:ScratchResidueSampleLimit) {
                $sample.Add([System.IO.Path]::GetRelativePath($Path, $entry).Replace([System.IO.Path]::DirectorySeparatorChar, '/'))
            }
        }
    }
    catch {
        # An unreadable survivor is still residue; its listing is reported as incomplete.
        return [ordered]@{ kind = 'directory'; remaining = $null; sample = @($sample); listing = 'incomplete' }
    }

    return [ordered]@{ kind = 'directory'; remaining = $remaining; sample = @($sample); listing = 'complete' }
}

# Removes a scratch root this process created and throws unless it is gone. A root that survives
# the bounded attempts surfaces as an IOException whose Data['ScratchResidue'] holds its residue,
# and stays owned so a later removal can retry it. -Remove exists for tests.
function Remove-ScratchCompanionRoot {
    param(
        [Parameter(Mandatory)] [string] $Path,
        [Parameter()] [scriptblock] $Remove = $script:RemoveScratchTree
    )

    $root = [System.IO.Path]::GetFullPath($Path)
    if (-not $script:ScratchRoots.Contains($root)) {
        throw [System.InvalidOperationException]::new('Only a scratch root this process created can be removed explicitly.')
    }
    Assert-ScratchBoundarySafe
    $rootItem = Get-Item -LiteralPath $root -Force -ErrorAction SilentlyContinue
    if ($null -ne $rootItem -and ($rootItem.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
        throw [System.InvalidOperationException]::new('Scratch root reparse points are never removed.')
    }

    $state = Invoke-BoundedScratchRemoval -Path $root -Remove $Remove
    if ($state -cne 'gone') {
        $failure = [System.IO.IOException]::new("Scratch root was not removed after at most $script:ScratchRemovalAttempts attempts: $root")
        $failure.Data['ScratchResidue'] = if ($state -ceq 'other') { [ordered]@{ kind = 'not-a-directory'; remaining = $null; sample = @(); listing = 'none' } } else { Get-ScratchResidue -Path $root }
        throw $failure
    }
    [void] $script:ScratchRoots.Remove($root)
}

# Removes the named scratch roots this process created, or every one when -Path is absent, and
# keeps going past a root that survives, so each root gets its attempt. A survivor stays owned and
# its failure goes to stderr as one scratchResidue JSON line rather than being thrown, because this
# runs in finally blocks where a throw would replace the failure already unwinding. Complete-ScratchHarness
# then fails the harness for every root still owned. Naming a root this process did not create is a
# caller error and throws before anything is removed.
function Remove-OwnedScratchRoots {
    param([Parameter()] [string[]] $Path)

    $targets = if ($PSBoundParameters.ContainsKey('Path')) { @($Path | ForEach-Object { [System.IO.Path]::GetFullPath($_) }) } else { @($script:ScratchRoots) }
    foreach ($root in $targets) {
        if (-not $script:ScratchRoots.Contains($root)) {
            throw [System.InvalidOperationException]::new("Only a scratch root this process created can be removed explicitly: $root")
        }
    }

    foreach ($root in $targets) {
        try {
            Remove-ScratchCompanionRoot -Path $root
        }
        catch {
            $report = [ordered]@{ root = $root; error = $_.Exception.Message; residue = $_.Exception.Data['ScratchResidue'] }
            [Console]::Error.WriteLine((ConvertTo-Json -InputObject ([ordered]@{ scratchResidue = $report }) -Depth 4 -Compress))
        }
    }
}

# A harness's top-level finally: removes every scratch root this process still owns and, when any
# survives, exits 1 after naming them, overriding the exit code the harness was leaving with. The
# harness's catch has already reported a failure, so overriding hides nothing. A harness exits 0
# only when its body succeeded and none of its scratch is left.
function Complete-ScratchHarness {
    Remove-OwnedScratchRoots
    if ($script:ScratchRoots.Count -gt 0) {
        [Console]::Error.WriteLine("FAIL: $($script:ScratchRoots.Count) scratch root(s) survived removal: $([string]::Join(', ', $script:ScratchRoots))")
        exit 1
    }
}

# A harness's top-level catch: writes the failure as the host would have and exits 1. Catching it
# here, rather than letting it unwind, keeps it visible when Complete-ScratchHarness then exits on residue.
function Exit-HarnessFailure {
    param([Parameter(Mandatory)] [System.Management.Automation.ErrorRecord] $ErrorRecord)

    [Console]::Error.WriteLine(($ErrorRecord | Out-String).TrimEnd())
    exit 1
}

# What stands at a scratch tree's path: 'gone' only on a not-found error, 'directory' for an
# ordinary non-reparse directory, 'other' for a file or reparse point, and 'unreadable' when the
# path cannot be read, which is never taken as removed.
function Get-ScratchTreeState {
    param([Parameter(Mandatory)] [string] $Path)

    try {
        $attributes = [System.IO.File]::GetAttributes($Path)
    }
    catch [System.IO.FileNotFoundException], [System.IO.DirectoryNotFoundException] {
        return 'gone'
    }
    catch {
        return 'unreadable'
    }

    if (($attributes -band [System.IO.FileAttributes]::Directory) -ne 0 -and ($attributes -band [System.IO.FileAttributes]::ReparsePoint) -eq 0) {
        return 'directory'
    }

    return 'other'
}

function New-ScratchCompanionRoot {
    param([Parameter()] [ValidatePattern('^[A-Za-z0-9][A-Za-z0-9-]*$')] [string] $Prefix = 'state-extraction')

    Clear-StaleScratchRoots
    Assert-ScratchBoundarySafe
    [void] [System.IO.Directory]::CreateDirectory($script:ProjectTmpRoot)
    Assert-ScratchBoundarySafe
    $resolvedTmpRoot = [System.IO.Path]::GetFullPath($script:ProjectTmpRoot).TrimEnd([System.IO.Path]::DirectorySeparatorChar)
    $scratchName = "$Prefix-$PID-$([guid]::NewGuid().ToString('N'))"
    $scratchRoot = [System.IO.Path]::GetFullPath((Join-Path $resolvedTmpRoot $scratchName))
    $expectedPrefix = $resolvedTmpRoot + [System.IO.Path]::DirectorySeparatorChar
    if (-not $scratchRoot.StartsWith($expectedPrefix, [System.StringComparison]::OrdinalIgnoreCase) -or
        -not [string]::Equals([System.IO.Directory]::GetParent($scratchRoot).FullName, $resolvedTmpRoot, [System.StringComparison]::OrdinalIgnoreCase)) {
        throw [System.InvalidOperationException]::new('Scratch companion root escaped project .tmp.')
    }

    Assert-ScratchBoundarySafe
    [void] [System.IO.Directory]::CreateDirectory($scratchRoot)
    [void] $script:ScratchRoots.Add($scratchRoot)

    return $scratchRoot
}

# Copies the test runner into <Root>/core/tests and returns the copy's path. The copy derives its
# companion root two levels above itself, so it runs the test files a fixture places under <Root>.
function New-TestRunnerCopy {
    param([Parameter(Mandatory)] [string] $Root)

    $tests = Join-Path $Root 'core/tests'
    [void] [System.IO.Directory]::CreateDirectory($tests)
    $runner = Join-Path $tests 'Invoke-StateExtractionTests.ps1'
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'Invoke-StateExtractionTests.ps1') -Destination $runner

    return $runner
}

# The configuration reason Get-AdapterConfig fails with at $Root, or $null when it resolves. Callers must
# have DigestDiff imported, because Get-AdapterConfig and its reason mapping are its exports.
function Get-AdapterConfigReason {
    param([Parameter(Mandatory)] [string] $Root, [Parameter()] [string] $Profile = 'StateCompatibility')

    try {
        $config = Get-AdapterConfig -CompanionRoot $Root -Profile $Profile
        $config.Dispose()

        return $null
    }
    catch {
        if ([string]::Equals($_.Exception.GetType().Name, 'AdapterConfigurationException', [StringComparison]::Ordinal)) {
            return Get-AdapterResolutionReason -Exception $_.Exception
        }

        throw
    }
}

# A path of exactly $Length characters beneath $Base that ends in $Leaf, padded with directory names of
# at most 200 characters, for fixtures at a Windows path-length boundary. Nothing is created.
function Get-ExactLengthPath {
    param([Parameter(Mandatory)] [string] $Base, [Parameter(Mandatory)] [int] $Length, [Parameter(Mandatory)] [string] $Leaf)

    $remaining = $Length - $Base.Length - 1 - $Leaf.Length
    if ($remaining -lt 2) {
        throw [System.ArgumentOutOfRangeException]::new('Length', "Length $Length is too short for a $($Base.Length)-character base and a $($Leaf.Length)-character leaf.")
    }
    $parts = [System.Collections.Generic.List[string]]::new()
    while ($remaining -gt 0) {
        $take = [Math]::Min(200, $remaining - 1)
        if ($remaining - 1 - $take -eq 1) {
            $take--
        }
        $parts.Add('p' * $take)
        $remaining -= $take + 1
    }

    return $Base + '\' + [string]::Join('\', $parts) + '\' + $Leaf
}

function Get-TreeFingerprint {
    param([Parameter(Mandatory)] [string] $Path)

    $fullPath = [System.IO.Path]::GetFullPath($Path)
    if (-not (Test-Path -LiteralPath $fullPath)) {
        return [pscustomobject]@{ exists = $false; entries = @() }
    }

    $root = Get-Item -LiteralPath $fullPath -Force
    if (($root.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
        throw [System.InvalidOperationException]::new("Fingerprint root is a reparse point: $fullPath")
    }

    $rows = [System.Collections.Generic.List[object]]::new()
    if ($root -is [System.IO.FileInfo]) {
        $rows.Add([pscustomobject]@{ path = '.'; kind = 'file'; length = $root.Length; sha256 = (Get-FileHash -LiteralPath $root.FullName -Algorithm SHA256).Hash.ToLowerInvariant() })
    }
    else {
        $pending = [System.Collections.Generic.Stack[System.IO.DirectoryInfo]]::new()
        $pending.Push($root)
        while ($pending.Count -gt 0) {
            $directory = $pending.Pop()
            foreach ($child in $directory.EnumerateFileSystemInfos()) {
                if (($child.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
                    throw [System.InvalidOperationException]::new("Fingerprint member is a reparse point: $($child.FullName)")
                }

                $relativePath = [System.IO.Path]::GetRelativePath($fullPath, $child.FullName).Replace([System.IO.Path]::DirectorySeparatorChar, '/')
                if ($child -is [System.IO.DirectoryInfo]) {
                    $rows.Add([pscustomobject]@{ path = $relativePath; kind = 'directory'; length = 0L; sha256 = $null })
                    $pending.Push($child)
                }
                else {
                    $rows.Add([pscustomobject]@{ path = $relativePath; kind = 'file'; length = $child.Length; sha256 = (Get-FileHash -LiteralPath $child.FullName -Algorithm SHA256).Hash.ToLowerInvariant() })
                }
            }
        }
    }

    $orderedRows = @($rows | Sort-Object -Property path -CaseSensitive)
    return [pscustomobject]@{ exists = $true; entries = $orderedRows }
}

function Assert-TreeFingerprintEqual {
    param(
        [Parameter(Mandatory)] $Actual,
        [Parameter(Mandatory)] $Expected,
        [Parameter(Mandatory)] [string] $Message
    )

    $actualJson = $Actual | ConvertTo-Json -Depth 5 -Compress
    $expectedJson = $Expected | ConvertTo-Json -Depth 5 -Compress
    Assert-OrdinalEqual -Actual $actualJson -Expected $expectedJson -Message $Message
}

# Shared adapter-fixture release-tree builder: writes adapter.json verbatim and stages
# the immutable release layout (validator, Build-Digest stub, optional dump tool,
# release-local core placeholder) under the fixed Int64.MinValue version root that the
# per-suite fixture wrappers assume.
function New-AdapterFixtureTree {
    param(
        [Parameter(Mandatory)] [string] $Root,
        [Parameter(Mandatory)] [string] $AdapterJson,
        [Parameter()] [string] $Name = 'example',
        [Parameter()] [string] $ValidatorModule = "function Assert-AdapterDigestSemantics { param([Parameter(Mandatory)] [System.Text.Json.JsonElement] `$RootElement) }`nExport-ModuleMember -Function Assert-AdapterDigestSemantics`n",
        [Parameter()] [switch] $OmitDumpTool
    )

    $adapterRoot = Join-Path $Root "adapters/$Name"
    [void] [IO.Directory]::CreateDirectory($adapterRoot)
    [IO.File]::WriteAllText((Join-Path $adapterRoot 'adapter.json'), $AdapterJson, [Text.UTF8Encoding]::new($false))
    $releaseRoot = Join-Path $adapterRoot 'releases/-9223372036854775808/schema-2'
    [void] [IO.Directory]::CreateDirectory((Join-Path $releaseRoot "adapters/$Name"))
    [void] [IO.Directory]::CreateDirectory((Join-Path $releaseRoot 'core'))
    [IO.File]::WriteAllText((Join-Path $releaseRoot "adapters/$Name/Validate-Digest.psm1"), $ValidatorModule, [Text.UTF8Encoding]::new($false))
    [IO.File]::WriteAllText((Join-Path $releaseRoot "adapters/$Name/Build-Digest.ps1"), "`n", [Text.UTF8Encoding]::new($false))
    if (-not $OmitDumpTool) {
        [IO.File]::WriteAllText((Join-Path $releaseRoot "adapters/$Name/tool.exe"), "fixture`n", [Text.UTF8Encoding]::new($false))
    }
    [IO.File]::WriteAllText((Join-Path $releaseRoot 'core/DigestDiff.psm1'), "`n", [Text.UTF8Encoding]::new($false))
}

function New-ConsumePrivateSuccess {
    # Builds a successful private-result consumption for a digest target. The
    # payload, empty-diff, and result constructors live in DigestDiff module scope,
    # so the construction runs inside one. Turn-context attempt scenarios share
    # this shape; call sites wrap it with their own per-scenario recording and pin
    # their own target, context, and sink.
    param(
        [Parameter(Mandatory)] $Target,
        [Parameter(Mandatory)] $Context,
        [Parameter(Mandatory)] $Sink,
        [Parameter()] $State = $Target
    )

    return Invoke-InCompanionModule {
        param($Target, $Context, $Sink, $State)
        $payload = New-ConsumePayload -DeliveryMode privateResult -Diff (New-EmptyDiff -Target $Target) -State $State -Context $Context
        $payload.Complete($false, $Sink.Freeze())

        return New-ConsumptionResult -OutcomeClass success -ConsumptionState consumed -Payload $payload -CacheDegraded $false -Detail $null
    } @($Target, $Context, $Sink, $State)
}

function Invoke-InCompanionModule {
    param(
        [Parameter(Mandatory)] [scriptblock] $ScriptBlock,
        [Parameter()] [object[]] $ArgumentList = @()
    )

    $module = Get-Module -Name 'DigestDiff' | Select-Object -First 1
    if ($null -eq $module) {
        throw [System.InvalidOperationException]::new('DigestDiff must be imported before entering companion module scope.')
    }

    return & $module $ScriptBlock @ArgumentList
}

# Shared raw transport fixture; it is not a complete core digest admission fixture.
function New-RuntimePayloadSample {
    param([Parameter()] [ValidateRange(0, 16777216)] [int] $PaddingBytes = 0)

    $utf8 = [Text.UTF8Encoding]::new($false, $true)
    $escape = [string][char]92
    $time = '2026-10-07T01:23:45.1234567Z'
    $sourceIdentity = '{"domainId":"' + ('a' * 64) + '","saveFile":"save.zip","savedAt":"' + $time + '","byteLength":1,"contentSha256":"' + ('b' * 64) + '"}'
    $floor = '{"domainId":"' + ('a' * 64) + '","saveFile":"save.zip","savedAt":"' + $time + '"}'
    $padding = if ($PaddingBytes -gt 0) { '"padding":"' + ('x' * $PaddingBytes) + '",' } else { '' }
    $rawState = '{"schemaVersion":2,"adapterVersion":1,"game":"game","generatedAt":"' + $time + '","source":' + $sourceIdentity + ',"extra":{' + $padding + '"number":9007199254740993,"decimal":0.123456789012345678901,"negativeZero":-0,"exponent":1e400,"escaped":"' + $escape + 'u0061","timestamp":"' + $time + '"}}'
    $diff = '{"schemaVersion":2,"adapterVersion":1,"game":"game","currentGeneratedAt":"' + $time + '","currentSource":' + $sourceIdentity + ',"baselineGeneratedAt":null}'
    $logical = ('c' * 32) + '-1'
    $sourceText = '{"stateEventVersion":1,"logicalOutboxId":"' + $logical + '","incarnationId":"' + ('c' * 32) + '","sequence":1,"kind":"consumed","createdAt":"' + $time + '","principal":"principal","repairOperationId":null,"adapterVersion":1,"game":"game","baseline":null,"sourceFloor":' + $floor + ',"refresh":{"attempted":false,"commitObserved":false,"attempts":0},"warnings":[],"baselineReset":true,"diff":' + $diff + ',"state":' + $rawState + '}'
    $source = $utf8.GetBytes($sourceText)
    $hash = [Convert]::ToHexStringLower([Security.Cryptography.SHA256]::HashData($source))
    $metadata = [ordered]@{
        eventVersion = 1; journalId = 'journal'; sequence = 1; eventId = ('d' * 32); type = 'state.consumed'; occurredAt = $time
        runtimeInstanceId = ('e' * 32); adapter = 'game'; adapterBindingEpoch = ('f' * 32); principal = 'principal'
        logicalOutboxId = $logical; recordSha256 = $hash; coreRepairOperationId = $null; attemptRef = $null
        schemaVersion = 2; adapterVersion = 1; settlement = 'pending'; acceptance = $null; acknowledgedAt = $null; compacted = $false
    }

    return @{ Time = $time; Floor = $floor; RawState = $rawState; Diff = $diff; SourceText = $sourceText; Source = $source; Hash = $hash; Metadata = $metadata }
}

function New-RuntimeAcceptedPayloadSample {
    param()

    $utf8 = [Text.UTF8Encoding]::new($false, $true)
    $sample = New-RuntimePayloadSample
    $escape = [string][char]92
    $nested = '"redelivery":false,"nested":{"redelivery":false},"events":[{"redelivery":false}],"text":"' + $escape + '"redelivery' + $escape + '":false",'
    $rawState = $sample.RawState.Replace('"extra":{', ('"extra":{' + $nested))
    $rawDiff = $sample.Diff.Insert(1, $nested)
    $sample.Source = $utf8.GetBytes($sample.SourceText.Replace($sample.RawState, $rawState).Replace($sample.Diff, $rawDiff))
    $sample.RawState = $rawState
    $sample.Diff = $rawDiff
    $sample.Metadata.recordSha256 = [Convert]::ToHexStringLower([Security.Cryptography.SHA256]::HashData($sample.Source))
    $metadata = $sample.Metadata
    $pending = [Companion.Runtime.PayloadCodec]::CreateEvent($sample.Source, $utf8.GetBytes((ConvertTo-Json -InputObject $metadata -Depth 8 -Compress)))
    $metadata.settlement = 'accepted'
    $metadata.acceptance = [ordered]@{ journalId = 'journal'; eventId = ('d' * 32); generation = ('1' * 32) }
    $accepted = [Companion.Runtime.PayloadCodec]::RewriteEvent($pending, $utf8.GetBytes((ConvertTo-Json -InputObject $metadata -Depth 8 -Compress)), $false)

    return @{ Sample = $sample; Metadata = $metadata; Pending = $pending; Accepted = $accepted }
}

function New-StagedRuntimeCoordinatorRoot {
    param(
        [Parameter(Mandatory)] [string] $Prefix,
        [Parameter()] [string[]] $EntryScripts = @(),
        [Parameter()] [switch] $Owned,
        [Parameter()] [switch] $EmptyOutbox
    )

    if ($EmptyOutbox -and -not $Owned) { throw [ArgumentException]::new('EmptyOutbox requires an owned runtime fixture.') }
    $fixture = if ($Owned) {
        $principal = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
        New-StagedStateEventRoot -Prefix $Prefix -EntryScripts $EntryScripts -Principal $principal -SkipPublication:$EmptyOutbox
    } else { New-StagedStubAcquisitionRoot -Prefix $Prefix -EntryScripts $EntryScripts }
    $runtime = Join-Path $fixture.Root 'runtime'
    [void] [IO.Directory]::CreateDirectory((Join-Path $runtime 'instructions'))
    $config = [ordered]@{
        configVersion = 1
        adapter = 'stub'
        game = 'stubgame'
        provider = [ordered]@{ model = 'fixture-model'; effort = 'medium'; questionOverride = [ordered]@{ model = 'fixture-override'; effort = 'high' } }
        watcher = [ordered]@{ enabled = $false }
    }
    $utf8 = [Text.UTF8Encoding]::new($false, $true)
    [IO.File]::WriteAllText((Join-Path $runtime 'companion.config.json'), ($config | ConvertTo-Json -Depth 5 -Compress), $utf8)
    [IO.File]::WriteAllText((Join-Path $fixture.Root 'CLAUDE.md'), "Private runtime coordinator fixture. Use only supplied state.`r`n", $utf8)
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot '../../runtime/instructions/runtime-mode.md') -Destination (Join-Path $runtime 'instructions/runtime-mode.md')

    return $fixture
}

function New-StagedRuntimeContextRoot {
    param(
        [Parameter(Mandatory)] [string] $Prefix,
        [Parameter()] [AllowEmptyCollection()] [byte[]] $EventBytes = @()
    )

    $root = New-ScratchCompanionRoot -Prefix $Prefix
    $utf8 = [Text.UTF8Encoding]::new($false, $true)
    $scopeBytes = $utf8.GetBytes('{"runtimeScopeVersion":1,"game":"game","principal":"principal"}')
    $safetyBytes = $utf8.GetBytes('{"stateSafetyVersion":1,"generation":"' + ('1' * 32) + '","pendingCheck":null,"correction":null,"recoveryWitness":null}')
    [IO.File]::WriteAllBytes((Join-Path $root 'scope.json'), $scopeBytes)
    [IO.File]::WriteAllBytes((Join-Path $root 'state-safety.json'), $safetyBytes)
    if ($EventBytes.Length -gt 0) {
        [void] [IO.Directory]::CreateDirectory((Join-Path $root 'journal/events'))
        [IO.File]::WriteAllBytes((Join-Path $root 'journal/events/0000000000000001.json'), $EventBytes)
    }

    return [pscustomobject]@{ Root = $root; ScopeSha256 = [Convert]::ToHexStringLower([Security.Cryptography.SHA256]::HashData($scopeBytes)); SafetySha256 = [Convert]::ToHexStringLower([Security.Cryptography.SHA256]::HashData($safetyBytes)) }
}

Export-ModuleMember -Function Assert-True, Assert-False, Assert-Equal, Assert-OrdinalEqual, Assert-ThrowsType, Invoke-BoundedPwsh, Invoke-BoundedPwshBytes, Start-BoundedPwsh, Complete-BoundedPwsh, Stop-BoundedPwsh, Wait-TestSentinel, Copy-CompanionCoreTree, Add-StagedCoreOverride, Add-StagedCoreFault, Install-StubAdapterRelease, New-StubAdapterCommandConfig, New-StagedStubAcquisitionRoot, New-StagedStateEventRoot, New-StagedRuntimeContextRoot, New-StagedRuntimeCoordinatorRoot, New-ScratchCompanionRoot, Remove-ScratchCompanionRoot, Remove-OwnedScratchRoots, Complete-ScratchHarness, Exit-HarnessFailure, Get-ExactLengthPath, Get-AdapterConfigReason, Get-TreeFingerprint, Assert-TreeFingerprintEqual, Invoke-InCompanionModule, New-AdapterFixtureTree, New-ConsumePrivateSuccess, New-RuntimePayloadSample, New-RuntimeAcceptedPayloadSample, New-TestRunnerCopy
