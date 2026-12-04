#Requires -Version 7.5

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

Import-Module (Join-Path $PSScriptRoot 'TestSupport.psm1') -Force
# The body below is deliberately not indented under this try, so its here-string fixtures keep their bytes.
try {

$script:Runner = Join-Path $PSScriptRoot 'Invoke-StateExtractionTests.ps1'
$script:Utf8 = [Text.UTF8Encoding]::new($false, $true)

function ConvertTo-NormalizedText {
    param([Parameter(Mandatory)] [AllowEmptyString()] [string] $Text)

    return ($Text -replace '\s+', ' ').Trim()
}

function Get-LiteralString {
    param($Node)

    if ($Node -is [Management.Automation.Language.StringConstantExpressionAst]) {
        return $Node.Value
    }

    return $null
}

# Whether node lies inside container, by source offsets.
function Test-Within {
    param([Parameter(Mandatory)] $Node, [Parameter(Mandatory)] $Container)

    return $Node.Extent.StartOffset -ge $Container.Extent.StartOffset -and $Node.Extent.EndOffset -le $Container.Extent.EndOffset
}

# The reasons a test file's -Only values might not partition what -Only All runs; empty when it
# dispatches in one of the two shapes the runner may split. In the map shape an ordered $tests
# table maps each section to a function, All runs every value and a section runs its own entry.
# In the selector shape every gated block is `if (Test-Selected '<section>')`, and Test-Selected
# is true for All and for its own name. In both, $Only is read nowhere else.
function Get-PartitionProblems {
    param([Parameter(Mandatory)] [string] $Path)

    $tokens = $null
    $parseErrors = $null
    $ast = [Management.Automation.Language.Parser]::ParseFile($Path, [ref] $tokens, [ref] $parseErrors)
    if ($parseErrors.Count -gt 0) {
        return @("does not parse: $($parseErrors[0].Message)")
    }

    $onlyParameter = @(if ($null -ne $ast.ParamBlock) { $ast.ParamBlock.Parameters | Where-Object { $_.Name.VariablePath.UserPath -ceq 'Only' } })
    if ($onlyParameter.Count -ne 1) {
        return @('has no -Only parameter')
    }
    $validateSet = @($onlyParameter[0].Attributes | Where-Object { $_ -is [Management.Automation.Language.AttributeAst] -and $_.TypeName.Name -ceq 'ValidateSet' })
    if ($validateSet.Count -ne 1) {
        return @('has no -Only ValidateSet')
    }
    $values = @($validateSet[0].PositionalArguments | ForEach-Object { Get-LiteralString $_ })
    $sections = @($values | Where-Object { $null -ne $_ -and $_ -cne 'All' })
    $problems = [Collections.Generic.List[string]]::new()
    if ($values -cnotcontains 'All' -or $sections.Count + 1 -ne $values.Count) {
        $problems.Add('its -Only ValidateSet is not All plus literal section names')
    }

    $onlyReads = @($ast.FindAll({ param($Node) $Node -is [Management.Automation.Language.VariableExpressionAst] -and $Node.VariablePath.UserPath -ceq 'Only' }, $true) |
            Where-Object { -not (Test-Within -Node $_ -Container $ast.ParamBlock) })
    $selector = @($ast.FindAll({ param($Node) $Node -is [Management.Automation.Language.FunctionDefinitionAst] -and $Node.Name -ceq 'Test-Selected' }, $true))
    $named = [Collections.Generic.List[string]]::new()
    if ($selector.Count -gt 0) {
        $returns = @($selector[0].Body.FindAll({ param($Node) $Node -is [Management.Automation.Language.ReturnStatementAst] }, $true))
        if ($selector.Count -ne 1 -or $returns.Count -ne 1 -or (ConvertTo-NormalizedText $returns[0].Pipeline.Extent.Text) -cne '$Only -ceq ''All'' -or $Only -ceq $Name') {
            $problems.Add('Test-Selected is not true exactly for All and its own name')
        }
        if (@($onlyReads | Where-Object { -not (Test-Within -Node $_ -Container $selector[0]) }).Count -gt 0) {
            $problems.Add('reads $Only outside Test-Selected')
        }
        foreach ($call in @($ast.FindAll({ param($Node) $Node -is [Management.Automation.Language.CommandAst] -and $Node.GetCommandName() -ceq 'Test-Selected' }, $true))) {
            $arguments = @($call.CommandElements | Select-Object -Skip 1)
            $name = if ($arguments.Count -eq 1) { Get-LiteralString $arguments[0] } else { $null }
            if ($null -eq $name) {
                $problems.Add("calls Test-Selected without one literal name: $($call.Extent.Text)")
                continue
            }
            $named.Add($name)
        }
    }
    else {
        $assignments = @($ast.FindAll({ param($Node) $Node -is [Management.Automation.Language.AssignmentStatementAst] -and $Node.Left.Extent.Text -ceq '$tests' }, $true))
        $tables = @($assignments | ForEach-Object { $_.Right.FindAll({ param($Node) $Node -is [Management.Automation.Language.HashtableAst] }, $true) })
        $dispatch = @($ast.FindAll({ param($Node) $Node -is [Management.Automation.Language.IfStatementAst] -and $Node.Clauses.Count -eq 1 -and $Node.Clauses[0].Item1.Extent.Text -ceq '$Only -eq ''All''' }, $true))
        if ($assignments.Count -ne 1 -or $tables.Count -ne 1 -or $dispatch.Count -ne 1) {
            return @('dispatches in neither the map nor the selector shape')
        }

        $loop = @($dispatch[0].Clauses[0].Item2.Statements)
        $runsAll = $loop.Count -eq 1 -and $loop[0] -is [Management.Automation.Language.ForEachStatementAst] -and $loop[0].Condition.Extent.Text -ceq '$tests.Values' -and
            (ConvertTo-NormalizedText $loop[0].Body.Extent.Text) -ceq ('{ & $' + $loop[0].Variable.VariablePath.UserPath + ' }')
        $runsOne = $null -ne $dispatch[0].ElseClause -and (ConvertTo-NormalizedText $dispatch[0].ElseClause.Extent.Text) -ceq '{ & $tests[$Only] }'
        if (-not ($runsAll -and $runsOne)) {
            $problems.Add('its dispatch does not run every $tests value for All and only $tests[$Only] for a section')
        }
        if (@($onlyReads | Where-Object { -not (Test-Within -Node $_ -Container $dispatch[0]) }).Count -gt 0) {
            $problems.Add('reads $Only outside its dispatch')
        }
        foreach ($pair in $tables[0].KeyValuePairs) {
            $name = Get-LiteralString $pair.Item1
            if ($null -eq $name) {
                $problems.Add("has a `$tests key that is not a literal name: $($pair.Item1.Extent.Text)")
                continue
            }
            $named.Add($name)
        }
    }

    foreach ($section in $sections) {
        $count = @($named | Where-Object { $_ -ceq $section }).Count
        if ($count -ne 1) {
            $problems.Add("names section $section $count times")
        }
    }
    foreach ($name in $named) {
        if ($sections -cnotcontains $name) {
            $problems.Add("names $name, which is not an -Only section")
        }
    }

    return @($problems)
}

function Write-Fixture {
    param([Parameter(Mandatory)] [string] $Path, [Parameter(Mandatory)] [string] $Text)

    [void] [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($Path))
    [IO.File]::WriteAllText($Path, $Text, $script:Utf8)
}

# Copies the runner into a fixture root so it runs the fixture's test files.
function New-RunnerFixture {
    param([Parameter(Mandatory)] [string] $Prefix)

    $root = New-ScratchCompanionRoot -Prefix $Prefix
    $runner = New-TestRunnerCopy -Root $root
    [void] [IO.Directory]::CreateDirectory((Join-Path $root 'log'))

    return [pscustomobject]@{ Root = $root; Tests = (Split-Path $runner -Parent); Runner = $runner; Log = Join-Path $root 'log' }
}

function Invoke-Runner {
    param([Parameter(Mandatory)] $Fixture, [Parameter(Mandatory)] [string[]] $Arguments)

    return Invoke-BoundedPwsh -Arguments (@('-File', $Fixture.Runner) + $Arguments) -WorkingDirectory $Fixture.Root -TimeoutMilliseconds 120000
}

function Read-Ticks {
    param([Parameter(Mandatory)] $Fixture, [Parameter(Mandatory)] [string] $Name)

    return [long] [IO.File]::ReadAllText((Join-Path $Fixture.Log $Name))
}

# A whole test file that records when it started and ended.
$timedFixture = @'
$log = Join-Path $PSScriptRoot '../../log'
$name = [IO.Path]::GetFileNameWithoutExtension($PSCommandPath)
[IO.File]::WriteAllText((Join-Path $log "$name.start"), [DateTime]::UtcNow.Ticks.ToString())
Start-Sleep -Milliseconds 1500
[IO.File]::WriteAllText((Join-Path $log "$name.end"), [DateTime]::UtcNow.Ticks.ToString())
Write-Output "PASS: $name"
'@

# A map-shaped test file whose sections record the process that ran them.
$mapFixture = @'
param([ValidateSet('All', 'First', 'Second', 'Third')] [string] $Only = 'All')
$log = Join-Path $PSScriptRoot '../../log'
function Test-Section { param([string] $Name) [IO.File]::WriteAllText((Join-Path $log "$Name.ran"), "$PID") }
$tests = [ordered]@{ First = { Test-Section 'First' }; Second = { Test-Section 'Second' }; Third = { Test-Section 'Third' } }
if ($Only -eq 'All') { foreach ($test in $tests.Values) { & $test } } else { & $tests[$Only] }
Write-Output 'PASS: map fixture'
'@

# The real split files dispatch as partitions, so their sections together run what All runs.
$plan = @(Invoke-BoundedPwsh -Arguments @('-File', $script:Runner, '-Group', 'All', '-MaxParallel', '2', '-PlanOnly') -TimeoutMilliseconds 60000 | ForEach-Object {
        Assert-Equal -Actual $_.ExitCode -Expected 0 -Message "The parallel plan is listed (stderr: $($_.StdErr.Trim()))"
        $_.StdOut | ConvertFrom-Json
    })
$split = @($plan | Where-Object { $_.mode -ceq 'split' })
Assert-True -Condition ($split.Count -gt 0) -Message 'The parallel plan splits at least one file.'
foreach ($entry in $split) {
    $problems = @(Get-PartitionProblems -Path $entry.path)
    Assert-Equal -Actual $problems.Count -Expected 0 -Message "$($entry.path) dispatches its sections as a partition ($($problems -join '; '))"
}
$exclusive = @($plan | Where-Object { $_.mode -ceq 'exclusive' } | ForEach-Object { [IO.Path]::GetFileName($_.path) })
Assert-True -Condition ($exclusive -ccontains 'Test-ScratchCleanup.ps1') -Message 'The scratch cleanup tests run with nothing beside them.'

# The default plan is serial and splits nothing.
$serial = Invoke-BoundedPwsh -Arguments @('-File', $script:Runner, '-Group', 'All', '-PlanOnly') -TimeoutMilliseconds 60000
Assert-Equal -Actual $serial.ExitCode -Expected 0 -Message "The default plan is listed (stderr: $($serial.StdErr.Trim()))"
Assert-Equal -Actual @($serial.StdOut | ConvertFrom-Json | Where-Object { $_.mode -ceq 'split' }).Count -Expected 0 -Message 'The default plan splits no file.'

# The partition check refuses the files that the runner must run whole, and crafted near misses.
foreach ($whole in 'Test-Consumption.ps1', 'Test-TurnContext.ps1', 'Test-Walk.ps1', 'Test-Watcher.ps1') {
    Assert-True -Condition (@(Get-PartitionProblems -Path (Join-Path $PSScriptRoot $whole)).Count -gt 0) -Message "$whole is not taken for a partition."
}
$checkRoot = New-ScratchCompanionRoot -Prefix 'test-plan-check'
$nearMisses = [ordered]@{
    'missing-key' = $mapFixture.Replace(" Third = { Test-Section 'Third' } ", ' ')
    'extra-key' = $mapFixture.Replace("'Second', 'Third')", "'Second')")
    'extra-read' = $mapFixture + "if (`$Only -eq 'Second') { Test-Section 'Extra' }`n"
    'all-skips' = $mapFixture.Replace('foreach ($test in $tests.Values) { & $test }', "& `$tests['First']")
    'selector-twice' = "param([ValidateSet('All', 'One', 'Two')] [string] `$Only = 'All')`nfunction Test-Selected { param([string] `$Name) return `$Only -ceq 'All' -or `$Only -ceq `$Name }`nif (Test-Selected 'One') { }`nif (Test-Selected 'One') { }`n"
    'selector-widened' = "param([ValidateSet('All', 'One', 'Two')] [string] `$Only = 'All')`nfunction Test-Selected { param([string] `$Name) return `$true }`nif (Test-Selected 'One') { }`nif (Test-Selected 'Two') { }`n"
}
foreach ($name in $nearMisses.Keys) {
    $path = Join-Path $checkRoot "$name.ps1"
    Write-Fixture -Path $path -Text $nearMisses[$name]
    Assert-True -Condition (@(Get-PartitionProblems -Path $path).Count -gt 0) -Message "The $name near miss is not taken for a partition."
}
$wellFormed = Join-Path $checkRoot 'well-formed.ps1'
Write-Fixture -Path $wellFormed -Text $mapFixture
Assert-Equal -Actual @(Get-PartitionProblems -Path $wellFormed).Count -Expected 0 -Message 'The well-formed map fixture is a partition.'

# A split file runs each section once, as its own process, and labels each one.
$fixture = New-RunnerFixture -Prefix 'test-plan-split'
Write-Fixture -Path (Join-Path $fixture.Tests 'Test-DiffEngine.ps1') -Text $mapFixture
$run = Invoke-Runner -Fixture $fixture -Arguments @('-Group', 'Diff', '-MaxParallel', '3')
Assert-Equal -Actual $run.ExitCode -Expected 0 -Message "A split run passes (stdout: $($run.StdOut.Trim()); stderr: $($run.StdErr.Trim()))"
$processIds = @(foreach ($section in 'First', 'Second', 'Third') {
        Assert-True -Condition $run.StdOut.Contains("=== Test-DiffEngine.ps1 -Only $section exited 0 after", [StringComparison]::Ordinal) -Message "The $section section is labelled with its exit code."
        [IO.File]::ReadAllText((Join-Path $fixture.Log "$section.ran"))
    })
Assert-Equal -Actual @($processIds | Sort-Object -Unique).Count -Expected 3 -Message 'Each section ran in its own process.'

# A parallel group whose files do not exist yet passes, as a serial one does.
$emptyRun = Invoke-Runner -Fixture $fixture -Arguments @('-Group', 'Json', '-MaxParallel', '3')
Assert-Equal -Actual $emptyRun.ExitCode -Expected 0 -Message "A parallel group without files passes (stderr: $($emptyRun.StdErr.Trim()))"
Assert-True -Condition $emptyRun.StdOut.Contains('PASS: group Json', [StringComparison]::Ordinal) -Message 'A parallel group without files reports its pass.'

# At one process the runner runs the file whole, unlabelled, as before.
Get-ChildItem -LiteralPath $fixture.Log -File | Remove-Item
$wholeRun = Invoke-Runner -Fixture $fixture -Arguments @('-Group', 'Diff', '-MaxParallel', '1')
Assert-Equal -Actual $wholeRun.ExitCode -Expected 0 -Message "A serial run passes (stderr: $($wholeRun.StdErr.Trim()))"
Assert-False -Condition $wholeRun.StdOut.Contains('===', [StringComparison]::Ordinal) -Message 'A serial run adds no labels.'
Assert-True -Condition $wholeRun.StdOut.Contains('PASS: group Diff', [StringComparison]::Ordinal) -Message "A serial run reports the group's pass ($($wholeRun.StdOut.Trim()))."
$wholeIds = @(foreach ($section in 'First', 'Second', 'Third') { [IO.File]::ReadAllText((Join-Path $fixture.Log "$section.ran")) })
Assert-Equal -Actual @($wholeIds | Sort-Object -Unique).Count -Expected 1 -Message 'A serial run runs every section in one process.'

# After a failure no job starts, running ones finish, and the group exits with the failure's code.
$failing = New-RunnerFixture -Prefix 'test-plan-failure'
Write-Fixture -Path (Join-Path $failing.Tests 'Test-DiffEngine.ps1') -Text @'
param([ValidateSet('All', 'Bad', 'Slow')] [string] $Only = 'All')
$log = Join-Path $PSScriptRoot '../../log'
$tests = [ordered]@{ Bad = { exit 3 }; Slow = { Start-Sleep -Milliseconds 3000; [IO.File]::WriteAllText((Join-Path $log 'Slow.ran'), 'x') } }
if ($Only -eq 'All') { foreach ($test in $tests.Values) { & $test } } else { & $tests[$Only] }
'@
Write-Fixture -Path (Join-Path $failing.Tests 'Test-StatePredicates.ps1') -Text @'
param([ValidateSet('All', 'Late')] [string] $Only = 'All')
$log = Join-Path $PSScriptRoot '../../log'
$tests = [ordered]@{ Late = { [IO.File]::WriteAllText((Join-Path $log 'Late.ran'), 'x') } }
if ($Only -eq 'All') { foreach ($test in $tests.Values) { & $test } } else { & $tests[$Only] }
'@
$failRun = Invoke-Runner -Fixture $failing -Arguments @('-Group', 'Diff', '-MaxParallel', '2')
Assert-Equal -Actual $failRun.ExitCode -Expected 3 -Message "A failing section fails the group with its exit code (stdout: $($failRun.StdOut.Trim()); stderr: $($failRun.StdErr.Trim()))"
Assert-True -Condition $failRun.StdOut.Contains('=== Test-DiffEngine.ps1 -Only Bad exited 3 after', [StringComparison]::Ordinal) -Message 'The failing section is labelled with its exit code.'
Assert-True -Condition ([IO.File]::Exists((Join-Path $failing.Log 'Slow.ran'))) -Message 'A section already running when another fails finishes.'
Assert-False -Condition ([IO.File]::Exists((Join-Path $failing.Log 'Late.ran'))) -Message 'No job starts after a failure.'
Assert-False -Condition $failRun.StdOut.Contains('PASS: group', [StringComparison]::Ordinal) -Message 'A failed group does not report a pass.'

# At one process a failing file stops the group with its exit code.
Get-ChildItem -LiteralPath $failing.Log -File | Remove-Item
$serialFailRun = Invoke-Runner -Fixture $failing -Arguments @('-Group', 'Diff', '-MaxParallel', '1')
Assert-Equal -Actual $serialFailRun.ExitCode -Expected 3 -Message "A failing file fails a serial group with its exit code (stdout: $($serialFailRun.StdOut.Trim()))"
Assert-False -Condition ([IO.File]::Exists((Join-Path $failing.Log 'Late.ran'))) -Message 'A serial group runs no file after a failure.'

# An exclusive file starts once everything before it has ended, and nothing starts beside it.
$exclusiveFixture = New-RunnerFixture -Prefix 'test-plan-exclusive'
Write-Fixture -Path (Join-Path $exclusiveFixture.Tests 'Test-EntryFence.ps1') -Text $timedFixture
Write-Fixture -Path (Join-Path $exclusiveFixture.Tests 'Test-StateFiles.ps1') -Text $timedFixture
Write-Fixture -Path (Join-Path $exclusiveFixture.Tests 'Test-ScratchCleanup.ps1') -Text $timedFixture
Write-Fixture -Path (Join-Path $exclusiveFixture.Root 'adapters/disco_elysium/Test-Build-Digest.ps1') -Text $timedFixture
$exclusiveRun = Invoke-Runner -Fixture $exclusiveFixture -Arguments @('-Group', 'All', '-MaxParallel', '4')
Assert-Equal -Actual $exclusiveRun.ExitCode -Expected 0 -Message "A run with an exclusive file passes (stdout: $($exclusiveRun.StdOut.Trim()); stderr: $($exclusiveRun.StdErr.Trim()))"
Assert-True -Condition ((Read-Ticks $exclusiveFixture 'Test-StateFiles.start') -lt (Read-Ticks $exclusiveFixture 'Test-EntryFence.end')) -Message 'Files before the exclusive one run beside each other.'
$exclusiveStart = Read-Ticks $exclusiveFixture 'Test-ScratchCleanup.start'
Assert-True -Condition ($exclusiveStart -ge (Read-Ticks $exclusiveFixture 'Test-EntryFence.end') -and $exclusiveStart -ge (Read-Ticks $exclusiveFixture 'Test-StateFiles.end')) -Message 'The exclusive file starts after the files before it end.'
Assert-True -Condition ((Read-Ticks $exclusiveFixture 'Test-Build-Digest.start') -ge (Read-Ticks $exclusiveFixture 'Test-ScratchCleanup.end')) -Message 'Nothing starts while the exclusive file runs.'

Write-Output 'PASS: test plan'
}
catch {
    Exit-HarnessFailure -ErrorRecord $_
}
finally {
    Complete-ScratchHarness
}
