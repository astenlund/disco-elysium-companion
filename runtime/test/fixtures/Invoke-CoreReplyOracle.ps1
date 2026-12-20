#Requires -Version 7.5
# The core's own readers over the core-reply corpus, for the runtime's drift test. For each corpus entry outside the
# runtime-owned envelope rules, it gives the reader the part that the reader reads and records the reader's decision,
# class, reason and admitted document. It also lists every registry the reply grammar reads, from the core itself.
[CmdletBinding()]
param([Parameter(Mandatory)] [string] $CorpusPath, [Parameter(Mandatory)] [string] $OutputPath)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$repoRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '../../..'))
$module = Import-Module (Join-Path $repoRoot 'core/DigestDiff.psm1') -Force -DisableNameChecking -PassThru
$prefix = '[state-event:'
$corpus = Get-Content -Raw -LiteralPath $CorpusPath | ConvertFrom-Json -AsHashtable -DateKind String
$results = [Collections.Generic.List[object]]::new()
foreach ($entry in $corpus) {
    if ($entry['envelope']) { continue }
    $operation = [string] $entry['operation']
    $result = [ordered]@{ name = $entry['name']; admitted = $false; class = $null; reason = $null; data = $null }
    try {
        if ($entry['exitCode'] -eq 0) {
            $document = & $module {
                param($Operation, $Json)
                switch ($Operation) {
                    Publish { Read-StateEventReceipt -Json $Json }
                    Settlement { Read-StateEventSettlementResult -Json $Json }
                    Consumer { Read-CompanionConsumerResult -Json $Json }
                }
            } $operation ([string] $entry['stdout'])
        }
        else {
            $line = ([string] $entry['stderr']).TrimEnd([char]10)
            $delimiter = $line.IndexOf('] ', [StringComparison]::Ordinal)
            $class = $line.Substring($prefix.Length, $delimiter - $prefix.Length)
            $document = & $module { param($Operation, $Class, $Json) Read-StateEventDiagnostic -Json $Json -ExpectedClass $Class -Script $Operation } $operation $class $line.Substring($delimiter + 2)
            $detail = $document.RootElement.GetProperty('detail').GetString()
            $result.class = $class
            $result.reason = & $module { param($Operation, $Class, $Detail) Read-StateEventDetailReason -Script $Operation -Class $Class -Detail $Detail } $operation $class $detail
        }
        $result.admitted = $true
        $result.data = ConvertTo-CompanionJson -InputObject $document.Materialized -Budget config
    }
    catch {
        $result.admitted = $false
        $result.class = $null
        $result.reason = $null
    }
    $results.Add($result)
}
$registries = & $module {
    $reasons = [ordered]@{}
    foreach ($operation in @($script:StateEventReasons.Keys | Sort-Object -CaseSensitive)) {
        $classes = [ordered]@{}
        foreach ($class in @($script:StateEventReasons[$operation].Keys | Sort-Object -CaseSensitive)) { $classes[$class] = @($script:StateEventReasons[$operation][$class]) }
        $reasons[$operation] = $classes
    }
    $atoms = [ordered]@{}
    foreach ($reason in @($script:StateEventReasons.Values | ForEach-Object { $_.Values } | ForEach-Object { $_ } | Sort-Object -Unique -CaseSensitive)) {
        $names = @(Get-TurnContextDetailAtomNames -Reason $reason)
        if ($names.Count -gt 0) { $atoms[$reason] = $names }
    }
    $lockStages = [ordered]@{}
    foreach ($operation in @($script:StateEventLockStages.Keys | Sort-Object -CaseSensitive)) { $lockStages[$operation] = @($script:StateEventLockStages[$operation]) }
    [ordered]@{ reasons = $reasons; recordKinds = @($script:StateEventRecordKinds); detailAtoms = $atoms
        receiptWarnings = @($script:StateEventReceiptWarningCodes); operationalWarnings = @($script:CompanionWarningProfiles['TurnOperational'])
        receiptOutcomes = @($script:StateEventReceiptOutcomes); settlementOutcomes = @($script:StateEventSettlementOutcomes)
        consumerOwners = @($script:CompanionConsumerOwners); previousOwners = @($script:CompanionConsumerPreviousOwners)
        consumptionStates = @($script:CompanionConsumptionStates); lockStages = $lockStages; reaperWarningDetails = @($script:CompanionReaperWarningDetails) }
}
$output = [ordered]@{ results = @($results); registries = $registries }
[IO.File]::WriteAllText($OutputPath, (ConvertTo-Json -InputObject $output -Depth 12 -Compress), [Text.UTF8Encoding]::new($false))
