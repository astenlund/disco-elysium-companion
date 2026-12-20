$script:TurnContextReasons = @{
    config = @('adapter-resolution-failed', 'adapter-config-invalid', 'adapter-release-corrupt', 'adapter-config-changed', 'companion-root-invalid', 'companion-root-too-long', 'consumer-not-owner', 'consumer-owner-invalid', 'consumer-owner-unreadable', 'consumer-outbox-pending')
    busy = @('lock-timeout')
    lock = @('lock-open-failed')
    'stale-target' = @('target-precedes-baseline')
    'no-saves' = @('no-matching-saves')
    stability = @('stability-exhausted')
    source = @('state-setup-failed', 'save-enumeration-failed', 'candidate-limit-exceeded', 'candidate-metadata-failed') + $script:SaveDigestCopyReasons
    dump = $script:SaveDigestDumpReasons
    digest = $script:SaveDigestDigestReasons
    refresh = @('current-commit-failed', 'cycle-outcome-invalid')
    freshness = @('target-missing', 'target-unreadable', 'target-invalid', 'target-schema-stale', 'target-adapter-stale', 'target-game-mismatch', 'target-domain-mismatch', 'target-identity-invalid', 'target-below-floor')
    compute = @('adapter-validator-infrastructure-failed', 'baseline-read-failed', 'diff-compatibility-failed', 'diff-compute-failed', 'diff-validation-failed', 'payload-build-failed')
    'reset-write:not-consumed' = @('baseline-serialize-failed', 'baseline-temp-write-failed', 'baseline-replace-failed')
    'reset-write:consumed' = @('cache-target-invalid', 'cache-compare-failed', 'cache-serialize-failed', 'cache-temp-write-failed', 'cache-replace-failed')
    protocol = @('attempt-result-invalid', 'adapter-validator-infrastructure-failed', 'envelope-serialize-failed', 'envelope-invalid')
    emit = @('payload-serialize-failed', 'stdout-write-failed')
    delivery = @('stdout-write-failed')
}
$script:TurnContextInternalReasons = @{
    'cycle-cache' = @('adapter-validator-infrastructure-failed', 'diff-compatibility-failed', 'diff-compute-failed', 'diff-validation-failed', 'cache-serialize-failed', 'cache-temp-write-failed', 'cache-replace-failed')
    'cycle-bookkeeping' = @('bookkeeping-serialize-failed', 'bookkeeping-temp-write-failed', 'bookkeeping-replace-failed')
}
$script:TurnContextAttemptClasses = @('success', 'config', 'busy', 'lock', 'stale-target', 'no-saves', 'stability', 'source', 'dump', 'digest', 'refresh', 'freshness', 'compute', 'reset-write:not-consumed', 'reset-write:consumed', 'protocol')
$script:TurnContextDiagnosticClasses = @($script:TurnContextAttemptClasses) + 'delivery'
$script:TurnContextCycleCommitReasons = @('current-read-failed', 'current-write-failed')
# The consumption states a turn-context or state-event diagnostic may report, and the lock stages a turn-context
# diagnostic may name.
$script:CompanionConsumptionStates = @('none', 'notConsumed', 'consumed', 'unknown')
$script:TurnContextLockStages = @('cycle', 'consume')

function Test-TurnContextReason {
    param([AllowNull()] $Reason, [Parameter(Mandatory)] [object[]] $Allowed)

    if ($Reason -isnot [string]) {
        return $false
    }
    foreach ($candidate in $Allowed) {
        if ([string]::Equals($Reason, $candidate, [StringComparison]::Ordinal)) {
            return $true
        }
    }

    return $false
}

function Get-TurnContextDetailAtomNames {
    param([Parameter(Mandatory)] [string] $Reason)

    $names = switch ($Reason) {
        'lock-timeout' { @('timeoutSeconds') }
        'command-timeout' { @('timeoutSeconds') }
        'stability-exhausted' { @('attempts') }
        'command-exit-nonzero' { @('exitCode') }
        'schema-version-mismatch' { @('expectedVersion', 'actualVersion') }
        'adapter-version-mismatch' { @('expectedVersion', 'actualVersion') }
        default { @() }
    }

    return $names
}

function New-TurnContextDetail {
    param([Parameter(Mandatory)] [string] $Class, [Parameter(Mandatory)] [string] $Reason, [hashtable] $Atoms = @{})

    $reasons = if ($script:TurnContextReasons.ContainsKey($Class)) { $script:TurnContextReasons[$Class] } elseif ($script:TurnContextInternalReasons.ContainsKey($Class)) { $script:TurnContextInternalReasons[$Class] } else { $null }
    if ($null -eq $reasons -or -not (Test-TurnContextReason -Reason $Reason -Allowed $reasons)) { throw [TurnContextProtocolException]::new('Invalid turn-context detail.') }
    $allowedAtom = Get-TurnContextDetailAtomNames -Reason $Reason
    foreach ($name in $Atoms.Keys) {
        $value = $Atoms[$name]
        if ($name -cnotin $allowedAtom -or $value -isnot [int] -and $value -isnot [long] -or ($name -ceq 'attempts' -and ($value -lt 0 -or $value -gt [int]::MaxValue)) -or ($name -ceq 'timeoutSeconds' -and ($value -le 0 -or $value -gt [int]::MaxValue)) -or ($name -ceq 'exitCode' -and ($value -lt [int]::MinValue -or $value -gt [int]::MaxValue))) { throw [TurnContextProtocolException]::new('Invalid turn-context detail atoms.') }
    }
    $order = @('attempts', 'timeoutSeconds', 'exitCode', 'expectedVersion', 'actualVersion')
    $parts = foreach ($name in $order) { if ($Atoms.ContainsKey($name)) { "$name=$($Atoms[$name])" } }
    $result = if (@($parts).Count -eq 0) { $Reason } else { "$Reason [$($parts -join ',')]" }
    if (@($result.EnumerateRunes()).Count -gt $script:TurnContextDetailScalarCap) { throw [TurnContextProtocolException]::new('Turn-context detail exceeds scalar cap.') }

    return $result
}

function Read-TurnContextEnvelope {
    [CmdletBinding(DefaultParameterSetName = 'Transport')]
    param([Parameter(Mandatory)] [string] $Json, [Parameter(Mandatory, ParameterSetName = 'Producer')] [AdapterConfig] $AdapterConfig, [Parameter(Mandatory, ParameterSetName = 'Producer')] [bool] $ExpectedCacheDegraded, [Parameter(Mandatory, ParameterSetName = 'Transport')] [switch] $TransportOnly)

    try {
        $document = Read-CompanionJson -Json $Json -Budget 'turn-context'
        $root = $document.RootElement
        Test-ExactFields $root @('turnContextVersion', 'adapterVersion', 'game', 'sourceFloor', 'refresh', 'warnings', 'baselineReset', 'cacheDegraded', 'diff', 'state')
        if ((Test-Integer (Get-Property $root turnContextVersion)) -ne 2) { throw [TurnContextProtocolException]::new('Turn-context envelope is invalid.') }
        $adapterVersion = Test-Integer (Get-Property $root adapterVersion)
        $game = Test-String (Get-Property $root game)
        $floor = Get-TurnContextIdentity -Element (Get-Property $root sourceFloor)
        $refresh = Get-Property $root refresh
        Test-ExactFields $refresh @('attempted', 'commitObserved', 'attempts')
        Test-Boolean (Get-Property $refresh attempted); Test-Boolean (Get-Property $refresh commitObserved)
        $refreshAttempts = Test-Integer (Get-Property $refresh attempts) $true
        if ($refreshAttempts -gt $script:TurnContextRefreshAttemptCap -or (Get-Property $refresh attempted).GetBoolean() -ne ($refreshAttempts -gt 0) -or ((Get-Property $refresh commitObserved).GetBoolean() -and -not (Get-Property $refresh attempted).GetBoolean())) { throw [TurnContextProtocolException]::new('Turn-context envelope is invalid.') }
        Test-Boolean (Get-Property $root baselineReset); Test-Boolean (Get-Property $root cacheDegraded)
        Assert-TurnContextWarnings -Element (Get-Property $root warnings) -OperationalOnly:$false
        $diff = Read-DiffDocument -Json (Get-Property $root diff).GetRawText()
        $state = Read-DigestDocument -Json (Get-Property $root state).GetRawText()
        $diffRoot = $diff.RootElement; $stateRoot = $state.RootElement
        if ($adapterVersion -ne $diffRoot.GetProperty('adapterVersion').GetInt64() -or $adapterVersion -ne $stateRoot.GetProperty('adapterVersion').GetInt64() -or -not [string]::Equals($game, $diffRoot.GetProperty('game').GetString(), [StringComparison]::Ordinal) -or -not [string]::Equals($game, $stateRoot.GetProperty('game').GetString(), [StringComparison]::Ordinal) -or -not [string]::Equals($diffRoot.GetProperty('currentGeneratedAt').GetString(), $stateRoot.GetProperty('generatedAt').GetString(), [StringComparison]::Ordinal)) { throw [TurnContextProtocolException]::new('Turn-context envelope is invalid.') }
        $source = $state.Materialized['source']
        $diffSource = $diff.Materialized['currentSource']
        foreach ($name in 'domainId', 'saveFile', 'savedAt') { if (-not [string]::Equals([string] $source[$name], [string] $diffSource[$name], [StringComparison]::Ordinal)) { throw [TurnContextProtocolException]::new('Turn-context envelope is invalid.') } }
        if ([long] $source['byteLength'] -ne [long] $diffSource['byteLength'] -or -not [string]::Equals([string] $source['contentSha256'], [string] $diffSource['contentSha256'], [StringComparison]::Ordinal) -or -not [string]::Equals([string] $source['domainId'], [string] $floor.domainId, [StringComparison]::Ordinal)) { throw [TurnContextProtocolException]::new('Turn-context envelope is invalid.') }
        $floorOrder = Compare-SourceIdentity -Left $source -Right $floor
        if (-not $floorOrder.comparable -or $floorOrder.order -lt 0 -or (Get-Property $root baselineReset).GetBoolean() -ne ($diffRoot.GetProperty('baselineGeneratedAt').ValueKind -eq [Text.Json.JsonValueKind]::Null)) { throw [TurnContextProtocolException]::new('Turn-context envelope is invalid.') }
        if ($PSCmdlet.ParameterSetName -ceq 'Producer') {
            # A configuration exception at this validation boundary (a validator that writes
            # output) is validator machinery, not envelope content.
            try { Assert-AdapterDigestDocument -Document $state -AdapterConfig $AdapterConfig }
            catch [AdapterConfigurationException] { throw [AdapterValidatorInfrastructureException]::new('Adapter digest validation machinery failed.', $_.Exception) }
            if ($adapterVersion -ne $AdapterConfig.AdapterVersion -or -not [string]::Equals($game, $AdapterConfig.Game, [StringComparison]::Ordinal) -or -not [string]::Equals($floor.domainId, $AdapterConfig.SourceDomainId, [StringComparison]::Ordinal) -or (Get-Property $root cacheDegraded).GetBoolean() -ne $ExpectedCacheDegraded) { throw [TurnContextProtocolException]::new('Turn-context envelope is invalid.') }
        }
        return $document
    }
    catch [TurnContextProtocolException] { throw }
    catch [AdapterValidatorInfrastructureException] { throw }
    catch { throw [TurnContextProtocolException]::new('Turn-context envelope is invalid.') }
}

function Get-TurnContextIdentity {
    param([Parameter(Mandatory)] [Text.Json.JsonElement] $Element)

    try {
        Test-SourceIdentityFields $Element

        return ConvertFrom-SourceIdentity -Element $Element
    }
    catch [TurnContextProtocolException] { throw }
    catch { throw [TurnContextProtocolException]::new('Invalid source identity.') }
}

function Assert-TurnContextWarnings {
    param([Parameter(Mandatory)] [Text.Json.JsonElement] $Element, [switch] $OperationalOnly)

    $legal = if ($OperationalOnly) { $script:CompanionWarningProfiles['TurnOperational'] } else { @($script:CompanionWarningProfiles['TurnAttempt']) + @($script:CompanionWarningProfiles['TurnOperational']) }
    try {
        Test-ElementKind $Element Array
        $previous = $null
        foreach ($warning in $Element.EnumerateArray()) {
            Test-ExactFields $warning @('code', 'detail')
            $code = Test-String (Get-Property $warning code)
            $detailElement = Get-Property $warning detail
            $detail = if ($detailElement.ValueKind -eq [Text.Json.JsonValueKind]::Null) { $null } else { Test-String $detailElement }
            if ($code -cnotin $legal -or ($code -ceq 'pipeline-reaper-discovery-limit-exceeded' -and $detail -cnotin $script:CompanionReaperWarningDetails) -or ($code -ceq 'diff-exclude-path-unused' -and ($null -eq $detail -or -not $detail.StartsWith('/', [StringComparison]::Ordinal))) -or ($code -cnotin @('pipeline-reaper-discovery-limit-exceeded', 'diff-exclude-path-unused') -and $null -ne $detail)) { throw [TurnContextProtocolException]::new('Invalid turn-context warnings.') }
            $key = $code + [char]0 + [string] $detail
            if ($null -ne $previous -and [string]::CompareOrdinal($previous, $key) -ge 0) { throw [TurnContextProtocolException]::new('Invalid turn-context warnings.') }
            $previous = $key
        }
    }
    catch [TurnContextProtocolException] { throw }
    catch { throw [TurnContextProtocolException]::new('Invalid turn-context warnings.') }
}

function Read-TurnContextDetailReason {
    param([Parameter(Mandatory)] [string] $Class, [Parameter(Mandatory)] [string] $Detail)

    if (@($Detail.EnumerateRunes()).Count -gt $script:TurnContextDetailScalarCap) {
        throw [TurnContextProtocolException]::new('Turn-context detail exceeds scalar cap.')
    }
    $separatorIndex = $Detail.IndexOf(' ', [StringComparison]::Ordinal)
    $reason = if ($separatorIndex -lt 0) { $Detail } else { $Detail.Substring(0, $separatorIndex) }
    if (-not $script:TurnContextReasons.ContainsKey($Class) -or -not (Test-TurnContextReason -Reason $reason -Allowed $script:TurnContextReasons[$Class])) {
        throw [TurnContextProtocolException]::new('Invalid turn-context diagnostic.')
    }
    if ($separatorIndex -lt 0) {
        return $reason
    }

    $suffix = $Detail.Substring($separatorIndex)
    if (-not $suffix.StartsWith(' [', [StringComparison]::Ordinal) -or -not $suffix.EndsWith(']', [StringComparison]::Ordinal)) {
        throw [TurnContextProtocolException]::new('Invalid turn-context diagnostic.')
    }
    $atomText = $suffix.Substring(2, $suffix.Length - 3)
    if ([string]::IsNullOrEmpty($atomText)) {
        throw [TurnContextProtocolException]::new('Invalid turn-context diagnostic.')
    }

    $allowedAtoms = Get-TurnContextDetailAtomNames -Reason $reason
    $seenAtoms = [System.Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
    $atoms = [hashtable]::new()
    foreach ($part in $atomText.Split(',', [StringSplitOptions]::None)) {
        $equalsIndex = $part.IndexOf('=', [StringComparison]::Ordinal)
        if ($equalsIndex -le 0 -or $equalsIndex -eq ($part.Length - 1) -or $part.IndexOf('=', $equalsIndex + 1) -ge 0) {
            throw [TurnContextProtocolException]::new('Invalid turn-context diagnostic.')
        }
        $name = $part.Substring(0, $equalsIndex)
        $valueText = $part.Substring($equalsIndex + 1)
        if ($name -cnotin $allowedAtoms -or -not $seenAtoms.Add($name)) {
            throw [TurnContextProtocolException]::new('Invalid turn-context diagnostic.')
        }
        $value = 0L
        if (-not [long]::TryParse($valueText, [Globalization.NumberStyles]::AllowLeadingSign, [Globalization.CultureInfo]::InvariantCulture, [ref] $value) -or -not [string]::Equals($valueText, $value.ToString([Globalization.CultureInfo]::InvariantCulture), [StringComparison]::Ordinal)) {
            throw [TurnContextProtocolException]::new('Invalid turn-context diagnostic.')
        }
        $atoms[$name] = $value
    }
    $canonical = New-TurnContextDetail -Class $Class -Reason $reason -Atoms $atoms
    if (-not [string]::Equals($Detail, $canonical, [StringComparison]::Ordinal)) {
        throw [TurnContextProtocolException]::new('Invalid turn-context diagnostic.')
    }

    return $reason
}

# Producer-mode validation of a structurally valid attempt result's envelope. Returns null
# when the envelope is admitted; otherwise the terminal protocol diagnostic, which keeps the
# result's consumption state and provenance because the result itself was valid (7.5).
function Get-TurnContextEnvelopeRejection {
    param([Parameter(Mandatory)] $Result, [Parameter(Mandatory)] [AdapterConfig] $AdapterConfig, [Parameter(Mandatory)] [CompanionWarningSink] $OperationalWarnings)

    try {
        [void] (Read-TurnContextEnvelope -Json $Result.envelopeJson -AdapterConfig $AdapterConfig -ExpectedCacheDegraded $Result.cacheDegraded)

        return $null
    }
    catch {
        $reason = if ($_.Exception -is [AdapterValidatorInfrastructureException]) { 'adapter-validator-infrastructure-failed' } else { 'envelope-invalid' }

        return New-TurnContextDiagnosticObject -Class protocol -ConsumptionState $Result.consumptionState -Detail (New-TurnContextDetail -Class protocol -Reason $reason) -SourceIdentity $Result.diagnostic['sourceIdentity'] -GenerationTimestamp $Result.diagnostic['generationTimestamp'] -LockStage $null -OperationalWarnings $OperationalWarnings
    }
}

function Test-TurnContextDiagnosticProvenance {
    param(
        [Parameter(Mandatory)] [string] $Class,
        [Parameter(Mandatory)] [string] $ConsumptionState,
        [Parameter(Mandatory)] [AllowEmptyString()] [string] $Reason,
        [AllowNull()] [string] $LockStage,
        [Parameter(Mandatory)] [bool] $HasSource,
        [Parameter(Mandatory)] [bool] $HasGeneration,
        [switch] $HostGenerated
    )

    if ($Class -cin @('config', 'no-saves')) { return -not $HasSource -and -not $HasGeneration }
    if ($Class -ceq 'source') { return -not $HasGeneration }
    if ($Class -cin @('stability', 'dump', 'digest', 'refresh')) { return $HasSource -and -not $HasGeneration }
    if ($Class -cin @('busy', 'lock')) {
        if ($LockStage -ceq 'cycle') {
            return $HasSource -and -not $HasGeneration
        }

        return $HasSource -and $HasGeneration
    }
    if ($Class -cin @('freshness', 'compute')) { return $HasSource }
    if ($Class -ceq 'protocol') {
        if ($ConsumptionState -ceq 'unknown') { return -not $HasSource -and -not $HasGeneration }
        if ($HostGenerated -and -not $HasSource -and -not $HasGeneration) {
            return ($ConsumptionState -ceq 'none' -and $Reason -ceq 'attempt-result-invalid') -or ($ConsumptionState -ceq 'consumed' -and $Reason -ceq 'envelope-invalid')
        }

        return $HasSource -and $HasGeneration
    }
    if ($Class -cin @('stale-target', 'reset-write:not-consumed', 'reset-write:consumed', 'success', 'delivery')) { return $HasSource -and $HasGeneration }

    return $false
}

function Read-TurnContextDiagnostic {
    param([Parameter(Mandatory)] [string] $Json, [Parameter(Mandatory)] [string] $ExpectedClass, [AllowNull()] [string] $ExpectedLockStage, [switch] $HostGenerated)

    try {
        $bytes = [Text.UTF8Encoding]::new($false, $true).GetByteCount($Json)
        if ($bytes -gt 4096) { throw [TurnContextProtocolException]::new('Turn-context diagnostic exceeds byte cap.') }
        $document = Read-CompanionJson -Json $Json -Budget config
        $root = $document.RootElement
        Test-ExactFields $root @('outcomeClass', 'consumptionState', 'lockStage', 'sourceIdentity', 'generationTimestamp', 'detail', 'warnings')
        $class = Test-String (Get-Property $root outcomeClass)
        $consumption = Test-String (Get-Property $root consumptionState)
        if (-not [string]::Equals($class, $ExpectedClass, [StringComparison]::Ordinal) -or $class -cnotin $script:TurnContextDiagnosticClasses -or $consumption -cnotin $script:CompanionConsumptionStates) { throw [TurnContextProtocolException]::new('Invalid turn-context diagnostic.') }
        $lock = Get-Property $root lockStage
        $lockStage = if ($lock.ValueKind -eq [Text.Json.JsonValueKind]::Null) { $null } else { Test-String $lock }
        if (($class -cin @('busy', 'lock')) -ne ($null -ne $lockStage) -or ($null -ne $lockStage -and $lockStage -cnotin $script:TurnContextLockStages) -or ($PSBoundParameters.ContainsKey('ExpectedLockStage') -and -not [string]::Equals($lockStage, $ExpectedLockStage, [StringComparison]::Ordinal))) { throw [TurnContextProtocolException]::new('Invalid turn-context diagnostic.') }
        $source = Get-Property $root sourceIdentity; $generation = Get-Property $root generationTimestamp; $detailElement = Get-Property $root detail
        $detail = if ($detailElement.ValueKind -eq [Text.Json.JsonValueKind]::Null) { $null } else { Test-String $detailElement }
        if (($class -ceq 'success' -and ($consumption -cne 'consumed' -or $null -ne $detail)) -or ($class -ceq 'reset-write:not-consumed' -and $consumption -cne 'notConsumed') -or ($class -ceq 'reset-write:consumed' -and $consumption -cne 'consumed') -or ($class -ceq 'delivery' -and $consumption -cne 'consumed') -or ($class -cnotin @('success', 'reset-write:not-consumed', 'reset-write:consumed', 'protocol', 'delivery') -and $consumption -cne 'none') -or ($null -eq $detail -and $class -cne 'success')) { throw [TurnContextProtocolException]::new('Invalid turn-context diagnostic.') }
        if ($consumption -ceq 'unknown' -and ($class -cne 'protocol' -or $detail -cne 'attempt-result-invalid' -or $source.ValueKind -ne [Text.Json.JsonValueKind]::Null -or $generation.ValueKind -ne [Text.Json.JsonValueKind]::Null)) { throw [TurnContextProtocolException]::new('Invalid turn-context diagnostic.') }
        $reason = if ($null -eq $detail) { '' } else { Read-TurnContextDetailReason -Class $class -Detail $detail }
        if ($source.ValueKind -ne [Text.Json.JsonValueKind]::Null) { [void] (Get-TurnContextIdentity -Element $source) }
        if ($generation.ValueKind -ne [Text.Json.JsonValueKind]::Null) { Test-Utc $generation }
        $hasSource = $source.ValueKind -ne [Text.Json.JsonValueKind]::Null
        $hasGeneration = $generation.ValueKind -ne [Text.Json.JsonValueKind]::Null
        if (-not (Test-TurnContextDiagnosticProvenance -Class $class -ConsumptionState $consumption -Reason $reason -LockStage $lockStage -HasSource $hasSource -HasGeneration $hasGeneration -HostGenerated:$HostGenerated)) { throw [TurnContextProtocolException]::new('Invalid turn-context diagnostic.') }
        Assert-TurnContextWarnings -Element (Get-Property $root warnings) -OperationalOnly
        return $document
    }
    catch [TurnContextProtocolException] { throw }
    catch { throw [TurnContextProtocolException]::new('Turn-context diagnostic is invalid.') }
}

function Test-TurnContextAttemptInvariants {
    param([Parameter(Mandatory)] [string] $Class, [Parameter(Mandatory)] [string] $State, [AllowNull()] [string] $EnvelopeJson, [bool] $CacheDegraded)

    if ($Class -cnotin $script:TurnContextAttemptClasses) { return $false }
    if (($Class -cin @('success', 'reset-write:consumed')) -and ($State -cne 'consumed' -or [string]::IsNullOrEmpty($EnvelopeJson))) { return $false }
    if ($Class -ceq 'reset-write:not-consumed' -and ($State -cne 'notConsumed' -or [string]::IsNullOrEmpty($EnvelopeJson))) { return $false }
    if ($Class -ceq 'protocol' -and ($State -cnotin @('none', 'notConsumed', 'consumed') -or -not [string]::IsNullOrEmpty($EnvelopeJson))) { return $false }
    if ($Class -cnotin @('success', 'reset-write:consumed', 'reset-write:not-consumed', 'protocol') -and ($State -cne 'none' -or -not [string]::IsNullOrEmpty($EnvelopeJson))) { return $false }
    if ($CacheDegraded -ne ($Class -ceq 'reset-write:consumed')) { return $false }

    return $true
}

function New-TurnContextAttemptResult {
    param([Parameter(Mandatory)] [string] $OutcomeClass, [Parameter(Mandatory)] [string] $ConsumptionState, [AllowNull()] [string] $EnvelopeJson, [bool] $CacheDegraded, [Parameter(Mandatory)] $Diagnostic)

    if (-not (Test-TurnContextAttemptInvariants -Class $OutcomeClass -State $ConsumptionState -EnvelopeJson $EnvelopeJson -CacheDegraded $CacheDegraded)) { throw [TurnContextProtocolException]::new('Invalid attempt result.') }

    return [pscustomobject]@{ outcomeClass = $OutcomeClass; consumptionState = $ConsumptionState; envelopeJson = $EnvelopeJson; cacheDegraded = $CacheDegraded; diagnostic = $Diagnostic }
}

function Assert-TurnContextAttemptResult {
    param([Parameter(Mandatory)] $Value)

    try {
        $properties = @($Value.PSObject.Properties | ForEach-Object Name)
        $expected = @('outcomeClass', 'consumptionState', 'envelopeJson', 'cacheDegraded', 'diagnostic')
        if ($properties.Count -ne $expected.Count -or @($expected | Where-Object { $_ -cnotin $properties }).Count -ne 0) { throw [TurnContextProtocolException]::new('Invalid attempt result.') }
        $class = $Value.outcomeClass
        $state = $Value.consumptionState
        if ($class -isnot [string] -or $state -isnot [string] -or $Value.cacheDegraded -isnot [bool] -or ($null -ne $Value.envelopeJson -and $Value.envelopeJson -isnot [string])) { throw [TurnContextProtocolException]::new('Invalid attempt result.') }
        if (-not (Test-TurnContextAttemptInvariants -Class $class -State $state -EnvelopeJson $Value.envelopeJson -CacheDegraded $Value.cacheDegraded)) { throw [TurnContextProtocolException]::new('Invalid attempt result.') }
        $diagnosticJson = ConvertTo-CompanionJson -InputObject $Value.diagnostic -Budget config
        $diagnostic = Read-TurnContextDiagnostic -Json $diagnosticJson -ExpectedClass $class
        if (-not [string]::Equals($state, $diagnostic.Materialized['consumptionState'], [StringComparison]::Ordinal)) { throw [TurnContextProtocolException]::new('Invalid attempt result.') }

        return $Value
    }
    catch [TurnContextProtocolException] { throw }
    catch { throw [TurnContextProtocolException]::new('Invalid attempt result.') }
}

function New-TurnContextDiagnosticObject {
    param([Parameter(Mandatory)] [string] $Class, [Parameter(Mandatory)] [string] $ConsumptionState, [AllowNull()] [string] $Detail, [AllowNull()] $SourceIdentity, [AllowNull()] [string] $GenerationTimestamp, [AllowNull()] [string] $LockStage, [Parameter(Mandatory)] [CompanionWarningSink] $OperationalWarnings)

    # The diagnostic's sourceIdentity must be serializable by ConvertTo-CompanionJson
    # (an IDictionary, never a bare [pscustomobject]) and must round-trip through
    # Read-TurnContextDiagnostic's Get-TurnContextIdentity, which requires savedAt as
    # a canonical UTC 'o' string. This mirrors the envelope's sourceFloor rendering.
    $identity = $null
    if ($null -ne $SourceIdentity) {
        $identity = ConvertTo-WalkIdentity -Source $SourceIdentity
    }

    # An absent generation timestamp must serialize as JSON null (a [AllowNull()]
    # [string] parameter coalesces $null to '' which the diagnostic validator's
    # Test-Utc rejects), mirroring the envelope's handling of null members. The lock
    # stage and the success class's null detail get the same normalization: a
    # non-busy/lock class must carry a null lockStage and a success diagnostic a
    # null detail, never an empty string, per Read-TurnContextDiagnostic.
    $generation = if ([string]::IsNullOrEmpty($GenerationTimestamp)) { $null } else { $GenerationTimestamp }
    $lock = if ([string]::IsNullOrEmpty($LockStage)) { $null } else { $LockStage }
    $detailValue = if ([string]::IsNullOrEmpty($Detail)) { $null } else { $Detail }

    return [ordered]@{ outcomeClass = $Class; consumptionState = $ConsumptionState; lockStage = $lock; sourceIdentity = $identity; generationTimestamp = $generation; detail = $detailValue; warnings = @($OperationalWarnings.Freeze() | ForEach-Object { [ordered]@{ code = $_.code; detail = $_.detail } }) }
}

function Convert-TurnContextPayloadToJson {
    param([Parameter(Mandatory)] [TurnContextPayloadCandidate] $Payload, [Parameter(Mandatory)] [AdapterConfig] $AdapterConfig, [Parameter(Mandatory)] [CompanionWarningSink] $OperationalWarnings)

    $warnings = [Collections.Generic.List[object]]::new()
    foreach ($warning in @($Payload.Warnings) + @($OperationalWarnings.Freeze())) { $warnings.Add([ordered]@{ code = $warning.code; detail = $warning.detail }) }
    # Assert-TurnContextWarnings requires strictly ascending ORDINAL (code, NUL, detail)
    # composite order, but Sort-Object is culture-aware. Sort on an explicit ordinal
    # composite key so the producer order provably matches the reader's requirement even
    # when a detail is punctuation-bearing.
    if ($warnings.Count -gt 1) {
        $orderedKeys = [string[]]@($warnings | ForEach-Object { [string]$_.code + [char]0 + [string]$_.detail })
        $orderedValues = [object[]]@($warnings)
        [Array]::Sort[string, object]($orderedKeys, $orderedValues, [StringComparer]::Ordinal)
        $orderedWarnings = $orderedValues
    }
    else {
        $orderedWarnings = @($warnings)
    }
    $envelope = [ordered]@{
        turnContextVersion = 2
        adapterVersion = $AdapterConfig.AdapterVersion
        game = $AdapterConfig.Game
        sourceFloor = ConvertTo-WalkIdentity -Source $Payload.Context.SourceFloor
        refresh = [ordered]@{ attempted = $Payload.Context.RefreshAttempted; commitObserved = $Payload.Context.RefreshCommitObserved; attempts = $Payload.Context.RefreshAttempts }
        warnings = $orderedWarnings
        baselineReset = $Payload.Diff.RootElement.GetProperty('baselineGeneratedAt').ValueKind -eq [Text.Json.JsonValueKind]::Null
        cacheDegraded = $Payload.CacheDegraded
        diff = $Payload.Diff.RootElement
        state = $Payload.State.RootElement
    }
    $json = ConvertTo-CompanionJson -InputObject $envelope -Budget 'turn-context'
    [void] (Read-TurnContextEnvelope -Json $json -AdapterConfig $AdapterConfig -ExpectedCacheDegraded $Payload.CacheDegraded)

    return $json
}

function Confirm-TurnContextAdapterConfig {
    param([Parameter(Mandatory)] [AdapterConfig] $AdapterConfig)

    $path = Join-Path $AdapterConfig.AdapterDirectory 'adapter.json'
    $bytes = [IO.File]::ReadAllBytes($path)
    $actual = [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($bytes)).ToLowerInvariant()
    if (-not [string]::Equals($actual, $AdapterConfig.ConfigReceipt, [StringComparison]::Ordinal)) { throw [AdapterConfigurationException]::new('Adapter configuration changed.') }
}

function Merge-TurnContextCycleWarnings {
    param([Parameter(Mandatory)] [object] $Warnings, [Parameter(Mandatory)] [CompanionWarningSink] $AttemptWarnings, [Parameter(Mandatory)] [CompanionWarningSink] $OperationalWarnings)

    foreach ($warning in $Warnings) {
        if ($warning.code -cin $script:CompanionWarningProfiles['TurnOperational']) {
            Add-CompanionWarning -Sink $OperationalWarnings -Code $warning.code -Detail $warning.detail
        }
        elseif ($warning.code -cnotin @('pipeline-baseline-absent', 'pipeline-baseline-content-invalid')) {
            Add-CompanionWarning -Sink $AttemptWarnings -Code $warning.code -Detail $warning.detail
        }
    }
}

function Resolve-TurnContextCycleOutcome {
    param([AllowNull()] $Outcome)

    try {
        if ($Outcome -isnot [CycleOutcome]) {
            throw [TurnContextProtocolException]::new('Invalid cycle outcome.')
        }
        Assert-CycleOutcome -Outcome $Outcome
        if ($Outcome.Completed) {
            return [pscustomobject]@{ action = 'continue'; outcomeClass = $null; detail = $null; retryable = $false; warningCode = $null }
        }

        switch ($Outcome.FailurePhase) {
            'source' {
                return [pscustomobject]@{ action = 'failure'; outcomeClass = 'source'; detail = New-TurnContextDetail -Class source -Reason $Outcome.Detail; retryable = $Outcome.Retryable; warningCode = $null }
            }
            'dump' {
                return [pscustomobject]@{ action = 'failure'; outcomeClass = 'dump'; detail = New-TurnContextDetail -Class dump -Reason $Outcome.Detail; retryable = $false; warningCode = $null }
            }
            'digest' {
                return [pscustomobject]@{ action = 'failure'; outcomeClass = 'digest'; detail = New-TurnContextDetail -Class digest -Reason $Outcome.Detail; retryable = $false; warningCode = $null }
            }
            'cache' {
                [void] (New-TurnContextDetail -Class 'cycle-cache' -Reason $Outcome.Detail)

                return [pscustomobject]@{ action = 'revalidate'; outcomeClass = $null; detail = $null; retryable = $false; warningCode = 'pipeline-cache-degraded' }
            }
            'bookkeeping' {
                [void] (New-TurnContextDetail -Class 'cycle-bookkeeping' -Reason $Outcome.Detail)

                return [pscustomobject]@{ action = 'revalidate'; outcomeClass = $null; detail = $null; retryable = $false; warningCode = 'pipeline-bookkeeping-degraded' }
            }
            'initialize' {
                return [pscustomobject]@{ action = 'failure'; outcomeClass = 'source'; detail = New-TurnContextDetail -Class source -Reason $Outcome.Detail; retryable = $false; warningCode = $null }
            }
            'commit' {
                if (-not (Test-TurnContextReason -Reason $Outcome.Detail -Allowed $script:TurnContextCycleCommitReasons)) {
                    throw [TurnContextProtocolException]::new('Invalid cycle outcome.')
                }

                return [pscustomobject]@{ action = 'failure'; outcomeClass = 'refresh'; detail = New-TurnContextDetail -Class refresh -Reason current-commit-failed; retryable = $false; warningCode = $null }
            }
            default {
                throw [TurnContextProtocolException]::new('Invalid cycle outcome.')
            }
        }
    }
    catch {
        return [pscustomobject]@{ action = 'failure'; outcomeClass = 'refresh'; detail = New-TurnContextDetail -Class refresh -Reason cycle-outcome-invalid; retryable = $false; warningCode = $null }
    }
}

function New-TurnContextTerminalResult {
    param(
        [Parameter(Mandatory)] [string] $Class,
        [Parameter(Mandatory)] [CompanionWarningSink] $OperationalWarnings,
        [string] $ConsumptionState = 'none',
        [AllowNull()] [string] $Reason,
        [AllowNull()] [string] $Detail,
        [AllowNull()] $SourceIdentity,
        [AllowNull()] [string] $GenerationTimestamp,
        [AllowNull()] [string] $LockStage,
        [AllowNull()] [string] $EnvelopeJson,
        [bool] $CacheDegraded = $false
    )

    $detailValue = if ([string]::IsNullOrEmpty($Reason)) { $Detail } else { New-TurnContextDetail -Class $Class -Reason $Reason }

    return New-TurnContextAttemptResult -OutcomeClass $Class -ConsumptionState $ConsumptionState -EnvelopeJson $EnvelopeJson -CacheDegraded $CacheDegraded -Diagnostic (New-TurnContextDiagnosticObject -Class $Class -ConsumptionState $ConsumptionState -Detail $detailValue -SourceIdentity $SourceIdentity -GenerationTimestamp $GenerationTimestamp -LockStage $LockStage -OperationalWarnings $OperationalWarnings)
}

function Get-TurnContextSaveObservation {
    param(
        [Parameter(Mandatory)] [AdapterConfig] $AdapterConfig,
        [AllowNull()] $Floor,
        [Parameter(Mandatory)] [hashtable] $Operations
    )

    try {
        $candidates = if ($Operations.ContainsKey('GetSaveCandidates')) { & $Operations.GetSaveCandidates $AdapterConfig } else { Get-SaveCandidates -SaveDirectory $AdapterConfig.SaveDirectory -SaveGlob $AdapterConfig.SaveGlob }
    }
    catch [SaveCandidateLimitException] {
        return [pscustomobject]@{ status = 'failure'; reason = 'candidate-limit-exceeded'; candidate = $null; floor = $Floor }
    }
    catch {
        return [pscustomobject]@{ status = 'failure'; reason = 'save-enumeration-failed'; candidate = $null; floor = $Floor }
    }

    $candidateArray = @($candidates)
    if ($candidateArray.Count -eq 0) {
        return [pscustomobject]@{ status = 'empty'; reason = $null; candidate = $null; floor = $Floor }
    }

    $newestCandidate = $null
    $newestIdentity = $null
    foreach ($candidate in $candidateArray) {
        $identity = New-SourceIdentity -DomainId $AdapterConfig.SourceDomainId -SaveFile $candidate.Name -SavedAt $candidate.LastWriteTimeUtc
        if ($null -eq $newestIdentity -or (Compare-SourceIdentity -Left $identity -Right $newestIdentity).order -gt 0) {
            $newestCandidate = $candidate
            $newestIdentity = $identity
        }
    }
    $raisedFloor = if ($null -eq $Floor -or (Compare-SourceIdentity -Left $newestIdentity -Right $Floor).order -gt 0) { $newestIdentity } else { $Floor }

    return [pscustomobject]@{ status = 'success'; reason = $null; candidate = $newestCandidate; floor = $raisedFloor }
}

function Invoke-TurnContextRefresh {
    param(
        [Parameter(Mandatory)] [string] $CompanionRoot,
        [Parameter(Mandatory)] [AdapterConfig] $AdapterConfig,
        [Parameter(Mandatory)] [CompanionWarningSink] $AttemptWarnings,
        [Parameter(Mandatory)] [CompanionWarningSink] $OperationalWarnings,
        [Parameter(Mandatory)] [hashtable] $Operations,
        [Parameter(Mandatory)] [int] $Pass,
        [Parameter(Mandatory)] $Floor
    )

    try {
        $cycleLock = Enter-CompanionCycleLock -CompanionRoot $CompanionRoot
    }
    catch [TimeoutException] {
        $terminalResult = New-TurnContextTerminalResult -Class busy -OperationalWarnings $OperationalWarnings -Reason lock-timeout -SourceIdentity $Floor -LockStage cycle

        return [pscustomobject]@{ action = 'terminal'; terminalResult = $terminalResult; floor = $Floor; warningCode = $null; commitObserved = $null }
    }
    catch {
        $terminalResult = New-TurnContextTerminalResult -Class lock -OperationalWarnings $OperationalWarnings -Reason lock-open-failed -SourceIdentity $Floor -LockStage cycle

        return [pscustomobject]@{ action = 'terminal'; terminalResult = $terminalResult; floor = $Floor; warningCode = $null; commitObserved = $null }
    }

    $raisedFloor = $Floor
    try {
        try {
            if ($Operations.ContainsKey('ConfirmConfig')) { & $Operations.ConfirmConfig $AdapterConfig } else { Confirm-TurnContextAdapterConfig -AdapterConfig $AdapterConfig }
        }
        catch [AdapterConfigurationException] {
            $terminalResult = New-TurnContextTerminalResult -Class config -OperationalWarnings $OperationalWarnings -Reason adapter-config-changed

            return [pscustomobject]@{ action = 'terminal'; terminalResult = $terminalResult; floor = $Floor; warningCode = $null; commitObserved = $null }
        }

        $lockedObservation = Get-TurnContextSaveObservation -AdapterConfig $AdapterConfig -Floor $Floor -Operations $Operations
        if ($lockedObservation.status -ceq 'failure') {
            $terminalResult = New-TurnContextTerminalResult -Class source -OperationalWarnings $OperationalWarnings -Reason $lockedObservation.reason -SourceIdentity $lockedObservation.floor

            return [pscustomobject]@{ action = 'terminal'; terminalResult = $terminalResult; floor = $lockedObservation.floor; warningCode = $null; commitObserved = $null }
        }
        if ($lockedObservation.status -ceq 'empty') {
            $terminalResult = New-TurnContextTerminalResult -Class 'no-saves' -OperationalWarnings $OperationalWarnings -Reason no-matching-saves

            return [pscustomobject]@{ action = 'terminal'; terminalResult = $terminalResult; floor = $lockedObservation.floor; warningCode = $null; commitObserved = $null }
        }

        $selected = $lockedObservation.candidate
        $raisedFloor = $lockedObservation.floor
        try {
            $stable = if ($Operations.ContainsKey('TestStable')) { & $Operations.TestStable $selected } else { Test-FileWriteStable -Path $selected.FullName }
        }
        catch [SaveSourceException] {
            if ($_.Exception.SourceDisposition -ceq 'vanished' -and $Pass -lt ($script:TurnContextRefreshAttemptCap - 1)) {
                return [pscustomobject]@{ action = 'retry'; terminalResult = $null; floor = $raisedFloor; warningCode = $null; commitObserved = $null }
            }
            $sourceReason = if ($_.Exception.SourceDisposition -ceq 'vanished') { 'source-vanished' } else { 'source-unreadable' }
            $terminalResult = New-TurnContextTerminalResult -Class source -OperationalWarnings $OperationalWarnings -Reason $sourceReason -SourceIdentity $raisedFloor

            return [pscustomobject]@{ action = 'terminal'; terminalResult = $terminalResult; floor = $raisedFloor; warningCode = $null; commitObserved = $null }
        }
        if (-not $stable) {
            if ($Pass -lt ($script:TurnContextRefreshAttemptCap - 1)) {
                return [pscustomobject]@{ action = 'retry'; terminalResult = $null; floor = $raisedFloor; warningCode = $null; commitObserved = $null }
            }
            $detail = New-TurnContextDetail -Class stability -Reason stability-exhausted -Atoms @{ attempts = $Pass + 1 }
            $terminalResult = New-TurnContextTerminalResult -Class stability -OperationalWarnings $OperationalWarnings -Detail $detail -SourceIdentity $raisedFloor

            return [pscustomobject]@{ action = 'terminal'; terminalResult = $terminalResult; floor = $raisedFloor; warningCode = $null; commitObserved = $null }
        }

        $cycleWarnings = New-CompanionWarningSink -Profile Cycle
        Invoke-WorkFileReaper -CompanionRoot $CompanionRoot -WarningSink $cycleWarnings
        $cycle = if ($Operations.ContainsKey('Cycle')) { & $Operations.Cycle $selected $cycleWarnings } else { Invoke-CompanionCycle -CompanionRoot $CompanionRoot -AdapterDirectory $AdapterConfig.AdapterDirectory -AdapterConfig $AdapterConfig -SourceSave $selected -WarningSink $cycleWarnings }
        $cycleResolution = Resolve-TurnContextCycleOutcome -Outcome $cycle
        if ($cycleResolution.detail -cne 'cycle-outcome-invalid') {
            Merge-TurnContextCycleWarnings -Warnings $cycle.Warnings -AttemptWarnings $AttemptWarnings -OperationalWarnings $OperationalWarnings
        }
        $commitObserved = $cycle -is [CycleOutcome] -and $cycle.CurrentCommitted
    }
    finally {
        $cycleLock.Dispose()
    }

    if ($cycleResolution.action -ceq 'failure') {
        if ($cycleResolution.retryable -and $Pass -lt ($script:TurnContextRefreshAttemptCap - 1)) {
            return [pscustomobject]@{ action = 'retry'; terminalResult = $null; floor = $raisedFloor; warningCode = $null; commitObserved = $commitObserved }
        }
        $terminalResult = New-TurnContextTerminalResult -Class $cycleResolution.outcomeClass -OperationalWarnings $OperationalWarnings -Detail $cycleResolution.detail -SourceIdentity $raisedFloor

        return [pscustomobject]@{ action = 'terminal'; terminalResult = $terminalResult; floor = $raisedFloor; warningCode = $null; commitObserved = $commitObserved }
    }

    return [pscustomobject]@{ action = 'continue'; terminalResult = $null; floor = $raisedFloor; warningCode = $cycleResolution.warningCode; commitObserved = $commitObserved }
}

function Invoke-TurnContextConsumption {
    param(
        [Parameter(Mandatory)] [string] $CompanionRoot,
        [Parameter(Mandatory)] [AdapterConfig] $AdapterConfig,
        [Parameter(Mandatory)] [CompanionWarningSink] $AttemptWarnings,
        [Parameter(Mandatory)] [CompanionWarningSink] $OperationalWarnings,
        [Parameter(Mandatory)] [hashtable] $Operations,
        [Parameter(Mandatory)] $Floor,
        [Parameter(Mandatory)] [CompanionJsonValue] $AdmittedTarget,
        [Parameter(Mandatory)] [int] $RefreshAttempts,
        [Parameter(Mandatory)] [bool] $RefreshCommitted,
        [Parameter(Mandatory)] [int] $Pass
    )

    $context = [TurnContextPayloadContext]::new($Floor, $RefreshAttempts -gt 0, $RefreshCommitted, $RefreshAttempts)
    $consume = if ($Operations.ContainsKey('Consumption')) { & $Operations.Consumption $Floor $context $AttemptWarnings } else { Invoke-CompanionConsumption -AdapterConfig $AdapterConfig -CompanionRoot $CompanionRoot -DeliveryMode privateResult -SourceFloor $Floor -Context $context -WarningSink $AttemptWarnings }
    if ($consume.payload -is [TurnContextPayloadCandidate]) {
        $payloadSource = $consume.payload.State.RootElement.GetProperty('source')
        $payloadGeneration = $consume.payload.State.RootElement.GetProperty('generatedAt').GetString()
        # Serialization happens after consumption, so its terminal must preserve the
        # consuming operation's structured state and authoritative payload provenance.
        try {
            $json = Convert-TurnContextPayloadToJson -Payload $consume.payload -AdapterConfig $AdapterConfig -OperationalWarnings $OperationalWarnings
        }
        catch [AdapterValidatorInfrastructureException] {
            $terminalResult = New-TurnContextTerminalResult -Class protocol -OperationalWarnings $OperationalWarnings -ConsumptionState $consume.consumptionState -Reason adapter-validator-infrastructure-failed -SourceIdentity $payloadSource -GenerationTimestamp $payloadGeneration

            return [pscustomobject]@{ action = 'terminal'; terminalResult = $terminalResult }
        }
        catch {
            $terminalResult = New-TurnContextTerminalResult -Class protocol -OperationalWarnings $OperationalWarnings -ConsumptionState $consume.consumptionState -Reason envelope-serialize-failed -SourceIdentity $payloadSource -GenerationTimestamp $payloadGeneration

            return [pscustomobject]@{ action = 'terminal'; terminalResult = $terminalResult }
        }
        # Reset-write details are registry literals. Re-validating here makes an invalid
        # detail throw out of the attempt, and the caller reports protocol /
        # attempt-result-invalid with unknown consumption.
        $resultDetail = if ($consume.outcomeClass -cin @('reset-write:not-consumed', 'reset-write:consumed')) { New-TurnContextDetail -Class $consume.outcomeClass -Reason $consume.detail } else { $null }
        $terminalResult = New-TurnContextTerminalResult -Class $consume.outcomeClass -OperationalWarnings $OperationalWarnings -ConsumptionState $consume.consumptionState -Detail $resultDetail -SourceIdentity $payloadSource -GenerationTimestamp $payloadGeneration -EnvelopeJson $json -CacheDegraded $consume.cacheDegraded

        return [pscustomobject]@{ action = 'terminal'; terminalResult = $terminalResult }
    }

    # A 7.6 consumer reason from the locked ownership check: config clears provenance.
    if ($consume.outcomeClass -ceq 'config') {
        $terminalResult = New-TurnContextTerminalResult -Class config -OperationalWarnings $OperationalWarnings -Detail (New-TurnContextDetail -Class config -Reason $consume.detail)

        return [pscustomobject]@{ action = 'terminal'; terminalResult = $terminalResult }
    }
    if ($consume.outcomeClass -cin @('freshness', 'stale-target') -and $Pass -lt ($script:TurnContextRefreshAttemptCap - 1)) {
        return [pscustomobject]@{ action = 'retry'; terminalResult = $null }
    }
    $consumptionDetail = switch ($consume.outcomeClass) {
        'busy' { New-TurnContextDetail -Class busy -Reason lock-timeout }
        'lock' { New-TurnContextDetail -Class lock -Reason lock-open-failed }
        'stale-target' { New-TurnContextDetail -Class 'stale-target' -Reason target-precedes-baseline }
        'freshness' { New-TurnContextDetail -Class freshness -Reason $consume.detail }
        default {
            $computeReason = if ($consume.detail -ceq 'payload-or-diff-failed') { 'diff-compute-failed' } else { $consume.detail }
            New-TurnContextDetail -Class compute -Reason $computeReason
        }
    }
    $consumptionLockStage = if ($consume.outcomeClass -cin @('busy', 'lock')) { 'consume' } else { $null }
    $diagnosticTarget = if ($consume.targetDocument -is [CompanionJsonValue]) { $consume.targetDocument } else { $AdmittedTarget }
    $diagnosticSource = $diagnosticTarget.RootElement.GetProperty('source')
    $diagnosticGeneration = $diagnosticTarget.RootElement.GetProperty('generatedAt').GetString()
    $terminalResult = New-TurnContextTerminalResult -Class $consume.outcomeClass -OperationalWarnings $OperationalWarnings -Detail $consumptionDetail -SourceIdentity $diagnosticSource -GenerationTimestamp $diagnosticGeneration -LockStage $consumptionLockStage

    return [pscustomobject]@{ action = 'terminal'; terminalResult = $terminalResult }
}

function Invoke-TurnContextAttempt {
    param(
        [Parameter(Mandatory)] [string] $CompanionRoot,
        [Parameter(Mandatory)] [AdapterConfig] $AdapterConfig,
        [Parameter(Mandatory)] [CompanionWarningSink] $OperationalWarnings,
        [Parameter()] [hashtable] $Operations = @{}
    )

    $attemptWarnings = New-CompanionWarningSink -Profile TurnAttempt
    $floor = $null
    $refreshAttempts = 0
    $lastFreshnessReason = 'target-below-floor'
    $refreshCommitted = $false
    $cycleWarningCode = $null
    # A setup failure precedes save selection, so it is a classified source failure with
    # no provenance rather than an exception the wrapper must report as unknown.
    try { Initialize-CompanionStateDirectories -CompanionRoot $CompanionRoot }
    catch { return New-TurnContextTerminalResult -Class source -OperationalWarnings $OperationalWarnings -Reason state-setup-failed }
    Invoke-WorkFileReaper -CompanionRoot $CompanionRoot -WarningSink $OperationalWarnings
    for ($pass = 0; $pass -lt $script:TurnContextRefreshAttemptCap; $pass++) {
        $passObservation = Get-TurnContextSaveObservation -AdapterConfig $AdapterConfig -Floor $floor -Operations $Operations
        if ($passObservation.status -ceq 'failure') { return New-TurnContextTerminalResult -Class source -OperationalWarnings $OperationalWarnings -Reason $passObservation.reason -SourceIdentity $passObservation.floor }
        if ($passObservation.status -ceq 'empty') { return New-TurnContextTerminalResult -Class 'no-saves' -OperationalWarnings $OperationalWarnings -Reason no-matching-saves }
        $floor = $passObservation.floor
        $current = if ($Operations.ContainsKey('ReadCurrent')) { & $Operations.ReadCurrent $AdapterConfig } else { Read-CompanionCurrent -CompanionRoot $CompanionRoot -AdapterConfig $AdapterConfig }
        if ($current.outcome -ceq 'validator-infrastructure') { return New-TurnContextTerminalResult -Class compute -OperationalWarnings $OperationalWarnings -Reason adapter-validator-infrastructure-failed -SourceIdentity $floor }
        $fresh = $current.outcome -ceq 'valid' -and (Compare-SourceIdentity -Left $current.document.Materialized['source'] -Right $floor).order -ge 0
        if (-not $fresh) {
            if ($current.outcome -cin @('absent', 'content-invalid', 'stale')) { Add-CompanionWarning -Sink $attemptWarnings -Code pipeline-current-self-healed -Detail $null }
            $refresh = Invoke-TurnContextRefresh -CompanionRoot $CompanionRoot -AdapterConfig $AdapterConfig -AttemptWarnings $attemptWarnings -OperationalWarnings $OperationalWarnings -Operations $Operations -Pass $pass -Floor $floor
            $floor = $refresh.floor
            if ($null -ne $refresh.commitObserved) {
                $refreshAttempts++
                $refreshCommitted = $refreshCommitted -or $refresh.commitObserved
            }
            if ($refresh.action -ceq 'retry') { continue }
            if ($refresh.action -ceq 'terminal') { return $refresh.terminalResult }
            $cycleWarningCode = $refresh.warningCode
        }
        $target = if ($fresh) { $current } elseif ($Operations.ContainsKey('ReadCurrent')) { & $Operations.ReadCurrent $AdapterConfig } else { Read-CompanionCurrent -CompanionRoot $CompanionRoot -AdapterConfig $AdapterConfig }
        if ($target.outcome -ceq 'validator-infrastructure') { return New-TurnContextTerminalResult -Class compute -OperationalWarnings $OperationalWarnings -Reason adapter-validator-infrastructure-failed -SourceIdentity $floor }
        if ($target.outcome -cne 'valid') {
            if ($null -ne $cycleWarningCode) { return New-TurnContextTerminalResult -Class freshness -OperationalWarnings $OperationalWarnings -Reason $target.reason -SourceIdentity $floor }
            $lastFreshnessReason = $target.reason

            continue
        }
        # 7.5 stage 4: admit only a target at or above the incoming floor.
        if ((Compare-SourceIdentity -Left $target.document.Materialized['source'] -Right $floor).order -lt 0) {
            if ($null -ne $cycleWarningCode -or $pass -eq ($script:TurnContextRefreshAttemptCap - 1)) {
                return New-TurnContextTerminalResult -Class freshness -OperationalWarnings $OperationalWarnings -Reason target-below-floor -SourceIdentity $floor
            }
            $lastFreshnessReason = 'target-below-floor'

            continue
        }
        $admittedGeneration = $target.document.RootElement.GetProperty('generatedAt').GetString()
        # 7.5 stage 5: observe the save directory after the frozen target has
        # been admitted, raising the floor to the newest identity observed.
        # An empty observation leaves the existing floor unchanged.
        $postTargetObservation = Get-TurnContextSaveObservation -AdapterConfig $AdapterConfig -Floor $floor -Operations $Operations
        if ($postTargetObservation.status -ceq 'failure') { return New-TurnContextTerminalResult -Class source -OperationalWarnings $OperationalWarnings -Reason $postTargetObservation.reason -SourceIdentity $postTargetObservation.floor }
        $floor = $postTargetObservation.floor
        if ((Compare-SourceIdentity -Left $target.document.Materialized['source'] -Right $floor).order -lt 0) {
            if ($null -ne $cycleWarningCode -or $pass -eq ($script:TurnContextRefreshAttemptCap - 1)) {
                return New-TurnContextTerminalResult -Class freshness -OperationalWarnings $OperationalWarnings -Reason target-below-floor -SourceIdentity $floor -GenerationTimestamp $admittedGeneration
            }
            $lastFreshnessReason = 'target-below-floor'

            continue
        }
        if ($null -ne $cycleWarningCode) {
            Add-CompanionWarning -Sink $attemptWarnings -Code $cycleWarningCode -Detail $null
        }
        # 7.6's Publish-StateEvent.ps1 replaces only this stage-6 consumption.
        $consumption = if ($Operations.ContainsKey('ConsumeStage')) { & $Operations.ConsumeStage ([pscustomobject]@{ Floor = $floor; AdmittedTarget = $target.document; RefreshAttempts = $refreshAttempts; RefreshCommitted = $refreshCommitted; Pass = $pass; AttemptWarnings = $attemptWarnings }) } else { Invoke-TurnContextConsumption -CompanionRoot $CompanionRoot -AdapterConfig $AdapterConfig -AttemptWarnings $attemptWarnings -OperationalWarnings $OperationalWarnings -Operations $Operations -Floor $floor -AdmittedTarget $target.document -RefreshAttempts $refreshAttempts -RefreshCommitted $refreshCommitted -Pass $pass }
        if ($consumption.action -ceq 'retry') { continue }

        return $consumption.terminalResult
    }
    return New-TurnContextTerminalResult -Class freshness -OperationalWarnings $OperationalWarnings -Reason $lastFreshnessReason -SourceIdentity $floor
}
