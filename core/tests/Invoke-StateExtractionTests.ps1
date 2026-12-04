#Requires -Version 7.5
[CmdletBinding()]
param(
    [Parameter(Mandatory)]
    [ValidateSet('Json', 'Documents', 'Diff', 'Config', 'Process', 'State', 'Adapter', 'Acquisition', 'Consumption', 'TurnContext', 'Watcher', 'Walk', 'StateEvent', 'All')]
    [string] $Group,

    # How many test processes may run at once. At 1 every file runs whole, one after another.
    # Above 1, a file listed in $splitFiles runs each of its -Only sections as its own process.
    [Parameter()] [ValidateRange(1, 64)] [int] $MaxParallel = 1,

    # Writes the run plan as JSON instead of running it.
    [Parameter()] [switch] $PlanOnly
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$coreRoot = Split-Path $PSScriptRoot -Parent
$companionRoot = Split-Path $coreRoot -Parent
$adapterRoot = Join-Path $companionRoot 'adapters/disco_elysium'

$groupScripts = [ordered]@{
    Json = @((Join-Path $PSScriptRoot 'Test-CompanionJson.ps1'))
    Documents = @((Join-Path $PSScriptRoot 'Test-DocumentValidation.ps1'))
    Diff = @(
        (Join-Path $PSScriptRoot 'Test-DiffEngine.ps1'),
        (Join-Path $PSScriptRoot 'Test-StatePredicates.ps1')
    )
    Config = @((Join-Path $PSScriptRoot 'Test-AdapterConfig.ps1'))
    Process = @((Join-Path $PSScriptRoot 'Test-ProcessRunner.ps1'))
    State = @(
        (Join-Path $PSScriptRoot 'Test-EntryFence.ps1'),
        (Join-Path $PSScriptRoot 'Test-TestPlan.ps1'),
        (Join-Path $PSScriptRoot 'Test-StateFiles.ps1'),
        (Join-Path $PSScriptRoot 'Test-ScratchCleanup.ps1')
    )
    Adapter = @(
        (Join-Path $adapterRoot 'Test-Build-Digest.ps1'),
        (Join-Path $adapterRoot 'Test-Validate-Digest.ps1')
    )
    Acquisition = @((Join-Path $PSScriptRoot 'Test-Acquisition.ps1'))
    Consumption = @((Join-Path $PSScriptRoot 'Test-Consumption.ps1'))
    TurnContext = @(
        (Join-Path $PSScriptRoot 'Test-TurnContext.ps1'),
        (Join-Path $PSScriptRoot 'Test-ValidatedTurnContext.ps1')
    )
    Watcher = @(
        (Join-Path $PSScriptRoot 'Test-Watcher.ps1'),
        (Join-Path $PSScriptRoot 'Test-Section11LiveProbeSupport.ps1')
    )
    Walk = @((Join-Path $PSScriptRoot 'Test-Walk.ps1'))
    StateEvent = @((Join-Path $PSScriptRoot 'Test-StateEvents.ps1'))
}
$mandatoryTaskOneScripts = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::OrdinalIgnoreCase)
foreach ($mandatoryPath in @($groupScripts.State[0])) {
    [void] $mandatoryTaskOneScripts.Add([System.IO.Path]::GetFullPath($mandatoryPath))
}

# Files whose -Only values partition the work that -Only All runs, so their sections can run as
# separate processes. Test-TestPlan.ps1 checks that each file listed here dispatches that way.
$splitFiles = [System.Collections.Generic.HashSet[string]]::new(
    [string[]] @('Test-Acquisition.ps1', 'Test-AdapterConfig.ps1', 'Test-CompanionJson.ps1', 'Test-DiffEngine.ps1', 'Test-DocumentValidation.ps1', 'Test-ProcessRunner.ps1', 'Test-StatePredicates.ps1', 'Test-StateEvents.ps1'),
    [System.StringComparer]::OrdinalIgnoreCase)

# Files that place roots of exited processes in the shared project .tmp and rely on finding them
# there. Every harness's first scratch call reaps such roots, so these run with nothing else running.
$exclusiveFiles = [System.Collections.Generic.HashSet[string]]::new(
    [string[]] @('Test-ScratchCleanup.ps1'),
    [System.StringComparer]::OrdinalIgnoreCase)

# The values of a test file's -Only ValidateSet, without All.
function Get-TestSectionNames {
    param([Parameter(Mandatory)] [string] $Path)

    $tokens = $null
    $parseErrors = $null
    $ast = [System.Management.Automation.Language.Parser]::ParseFile($Path, [ref] $tokens, [ref] $parseErrors)
    if ($parseErrors.Count -gt 0) {
        throw [System.InvalidOperationException]::new("Cannot read the sections of $Path, which does not parse: $($parseErrors[0].Message)")
    }

    $parameters = if ($null -eq $ast.ParamBlock) { @() } else { @($ast.ParamBlock.Parameters) }
    $onlyParameters = @($parameters | Where-Object { $_.Name.VariablePath.UserPath -ceq 'Only' })
    if ($onlyParameters.Count -ne 1) {
        throw [System.InvalidOperationException]::new("Cannot read the sections of $Path, which has no -Only parameter.")
    }

    $validateSets = @($onlyParameters[0].Attributes | Where-Object { $_ -is [System.Management.Automation.Language.AttributeAst] -and $_.TypeName.Name -ceq 'ValidateSet' })
    if ($validateSets.Count -ne 1) {
        throw [System.InvalidOperationException]::new("Cannot read the sections of $Path, whose -Only parameter has no ValidateSet.")
    }

    $values = @($validateSets[0].PositionalArguments | ForEach-Object {
            if ($_ -isnot [System.Management.Automation.Language.StringConstantExpressionAst]) {
                throw [System.InvalidOperationException]::new("Cannot read the sections of $Path, whose -Only ValidateSet holds a value that is not a literal string.")
            }

            $_.Value
        })
    if ($values -cnotcontains 'All') {
        throw [System.InvalidOperationException]::new("Cannot read the sections of $Path, whose -Only ValidateSet has no All value.")
    }

    $sections = @($values | Where-Object { $_ -cne 'All' })
    if ($sections.Count -eq 0) {
        throw [System.InvalidOperationException]::new("Cannot read the sections of $Path, whose -Only ValidateSet names no section.")
    }

    return $sections
}

# One entry per test file: how it runs and, for a split file, its sections.
function Get-TestRunPlan {
    param([Parameter(Mandatory)] [string[]] $Paths)

    foreach ($path in $Paths) {
        $leaf = [System.IO.Path]::GetFileName($path)
        $mode = 'whole'
        $sections = @()
        if ($exclusiveFiles.Contains($leaf)) {
            $mode = 'exclusive'
        }
        elseif ($MaxParallel -gt 1 -and $splitFiles.Contains($leaf)) {
            $mode = 'split'
            $sections = @(Get-TestSectionNames -Path $path)
        }

        [pscustomobject]@{ Path = $path; Mode = $mode; Sections = $sections }
    }
}

function Start-TestProcess {
    param([Parameter(Mandatory)] [string] $Path, [string] $Section)

    $startInfo = [System.Diagnostics.ProcessStartInfo]::new()
    $startInfo.FileName = 'pwsh'
    $startInfo.WorkingDirectory = $companionRoot
    $startInfo.UseShellExecute = $false
    $startInfo.RedirectStandardOutput = $true
    $startInfo.RedirectStandardError = $true
    $arguments = @('-NoProfile', '-File', $Path)
    if ($Section) {
        $arguments += @('-Only', $Section)
    }
    foreach ($argument in $arguments) {
        $startInfo.ArgumentList.Add($argument)
    }

    $process = [System.Diagnostics.Process]::Start($startInfo)

    return [pscustomobject]@{
        Path = $Path
        Section = $Section
        Process = $process
        StandardOutput = $process.StandardOutput.ReadToEndAsync()
        StandardError = $process.StandardError.ReadToEndAsync()
        Exited = $process.WaitForExitAsync()
        Stopwatch = [System.Diagnostics.Stopwatch]::StartNew()
    }
}

# Waits for a started test process, writes its output and returns its exit code. With -Label,
# a line naming the process, its exit code and its run time precedes the output.
function Complete-TestProcess {
    param([Parameter(Mandatory)] $Run, [switch] $Label)

    try {
        [void] $Run.Exited.GetAwaiter().GetResult()
        $standardOutput = $Run.StandardOutput.GetAwaiter().GetResult()
        $standardError = $Run.StandardError.GetAwaiter().GetResult()
        $exitCode = $Run.Process.ExitCode
        if ($Label) {
            $name = [System.IO.Path]::GetFileName($Run.Path)
            if ($Run.Section) {
                $name += " -Only $($Run.Section)"
            }
            [Console]::Out.WriteLine("=== $name exited $exitCode after $([Math]::Round($Run.Stopwatch.Elapsed.TotalSeconds, 1)) s")
        }
        if ($standardOutput.Length -gt 0) {
            [Console]::Out.Write($standardOutput)
        }
        if ($standardError.Length -gt 0) {
            [Console]::Error.Write($standardError)
        }

        return $exitCode
    }
    finally {
        $Run.Process.Dispose()
    }
}

# Runs every job at most $MaxParallel at a time. An exclusive job starts only when nothing else
# runs, and nothing starts beside it. After the first failure no job starts, the running ones
# finish, and the first failure's exit code is returned.
function Invoke-ParallelJobs {
    param([Parameter(Mandatory)] [AllowEmptyCollection()] [object[]] $Jobs)

    $pending = [System.Collections.Generic.Queue[object]]::new([object[]] $Jobs)
    $running = [System.Collections.Generic.List[object]]::new()
    $exclusiveRunning = $false
    $firstFailure = 0
    while ($pending.Count -gt 0 -or $running.Count -gt 0) {
        while ($firstFailure -eq 0 -and $pending.Count -gt 0 -and -not $exclusiveRunning -and $running.Count -lt $MaxParallel) {
            $next = $pending.Peek()
            if ($next.Exclusive -and $running.Count -gt 0) {
                break
            }

            [void] $pending.Dequeue()
            $running.Add((Start-TestProcess -Path $next.Path -Section $next.Section))
            $exclusiveRunning = $next.Exclusive
        }
        if ($running.Count -eq 0) {
            break
        }

        $finishedIndex = [System.Threading.Tasks.Task]::WaitAny([System.Threading.Tasks.Task[]] @($running | ForEach-Object { $_.Exited }))
        $finished = $running[$finishedIndex]
        $running.RemoveAt($finishedIndex)
        $exclusiveRunning = $false
        $exitCode = Complete-TestProcess -Run $finished -Label
        if ($exitCode -ne 0 -and $firstFailure -eq 0) {
            $firstFailure = $exitCode
        }
    }

    return $firstFailure
}

if ($Group -eq 'All') {
    $selectedScripts = @($groupScripts.Keys | ForEach-Object { $groupScripts[$_] })
}
else {
    $selectedScripts = @($groupScripts[$Group])
}

$presentScripts = foreach ($scriptPath in $selectedScripts) {
    if (-not (Test-Path -LiteralPath $scriptPath -PathType Leaf)) {
        $isMandatoryForSelection = ($Group -eq 'State' -and $scriptPath.EndsWith('Test-EntryFence.ps1', [System.StringComparison]::Ordinal)) -or
            ($Group -eq 'All' -and $mandatoryTaskOneScripts.Contains([System.IO.Path]::GetFullPath($scriptPath)))
        if ($isMandatoryForSelection) {
            [Console]::Error.WriteLine("Missing required test script: $scriptPath")
            exit 1
        }

        continue
    }

    $scriptPath
}

$plan = @(if (@($presentScripts).Count -gt 0) { Get-TestRunPlan -Paths @($presentScripts) })
if ($PlanOnly) {
    Write-Output (ConvertTo-Json -InputObject @($plan | ForEach-Object { [ordered]@{ path = $_.Path; mode = $_.Mode; sections = @($_.Sections) } }) -Depth 4 -Compress)
    exit 0
}

if ($MaxParallel -eq 1) {
    foreach ($entry in $plan) {
        $exitCode = Complete-TestProcess -Run (Start-TestProcess -Path $entry.Path)
        if ($exitCode -ne 0) {
            exit $exitCode
        }
    }
}
else {
    $jobs = @(foreach ($entry in $plan) {
            if ($entry.Mode -ceq 'split') {
                foreach ($section in $entry.Sections) { [pscustomobject]@{ Path = $entry.Path; Section = $section; Exclusive = $false } }
            }
            else {
                [pscustomobject]@{ Path = $entry.Path; Section = $null; Exclusive = $entry.Mode -ceq 'exclusive' }
            }
        })
    $exitCode = Invoke-ParallelJobs -Jobs $jobs
    if ($exitCode -ne 0) {
        exit $exitCode
    }
}

Write-Output "PASS: group $Group"
