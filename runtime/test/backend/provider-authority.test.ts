import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { deferredCarryAuthority, hasCarryAuthority, hasProviderAuthority } from '../../src/backend/provider-authority.ts';
import { Kernel, type KernelInput } from '../../src/backend/kernel.ts';
import { ControlDocumentError } from '../../src/control-values.ts';
import { Deadline, DeadlineExceededError } from '../../src/deadline.ts';
import * as BackendApi from '../../src/backend/api.ts';
import { CoordinatorBackend } from '../../src/backend/index.ts';
import { DataRootUnavailableError } from '../../src/admission.ts';
import { SafetyUnavailableError } from '../../src/safety-records.ts';
import { SupervisorError } from '../../src/process.ts';
import { admittedCapacityFixture, authorityModel, carryTransfer, deferredRepair, journal, release, repair, owner } from './authority-fixtures.ts';
import { journalEvent } from '../support/journal-event.ts';
import { publishReceipt } from '../support/publish-receipt.ts';
import { eventRewriteMetadata } from '../../src/journal-records.ts';
import { handoffFor, RecoveryCoordinator } from '../../src/backend/recovery.ts';
import { bytesHash } from '../../src/storage.ts';
import { DeliveryCoordinator } from '../../src/backend/delivery.ts';
import { ContextPreparer, type ContextCandidate } from '../../src/prepared-context.ts';
import { WindowRecovery, WindowRecoveryError, recoveryFingerprint } from '../../src/window-recovery.ts';
import { parseSessionBinding } from '../../src/session-records.ts';
import { parseStrictJson, stringifyJson } from '../../src/json.ts';
import type { CoreWarning } from '../../src/core-client.ts';
import { coreAttemptToken, type HandoverOperation, type RepairOperation } from '../../src/operation-records.ts';
import type { OperationInventory } from '../../src/operations.ts';
import type { StateSafety } from '../../src/safety-records.ts';

const now = '2026-10-08T00:00:00.0000000Z';
const generation = '1'.repeat(32);
const scope = 'a'.repeat(64);
const clean: StateSafety = { stateSafetyVersion: 1, generation, pendingCheck: null, correction: null, recoveryWitness: null };
const empty: OperationInventory = { records: [], invalid: [], handoffCount: 0, fullTerminalCount: 0 };
const handover: HandoverOperation = { operationVersion: 1, operationId: `ho-${'2'.repeat(32)}`, scopeSha256: scope, kind: 'handover', cause: 'handover', compacted: false,
  startedAt: now, completedAt: now, outcome: 'completed', safety: { obligationId: '3'.repeat(32), phase: 'pending', correctionId: null },
  plan: { owner: 'runtime', result: { owner: 'runtime', previousOwner: 'runtime', changed: false, baselineRemoved: false, abandonedCount: 0 }, completedPhases: ['coreSwitched', 'complete'] } };
const inventory = (record: HandoverOperation | RepairOperation): OperationInventory => ({ ...empty, records: [{ record, sha256: 'b'.repeat(64) }], fullTerminalCount: record.completedAt === null ? 0 : 1 });

describe('independent provider admission authority', () => {
  it('admits proved clean safety and refuses an unfinished checked observation', () => {
    assert.equal(hasProviderAuthority(clean, empty), true);
    assert.equal(hasProviderAuthority({ ...clean, pendingCheck: '4'.repeat(32) }, empty), false);
  });

  it('keeps a terminal consumer safety obligation effective until transfer', () => {
    assert.equal(hasProviderAuthority(clean, inventory(handover)), false);
    assert.equal(hasProviderAuthority(clean, inventory({ ...handover, safety: { ...handover.safety, phase: 'discharged' } })), true);
  });

  it('rejects damaged operations and corrections whose owning plan is missing', () => {
    assert.equal(hasProviderAuthority(clean, { ...empty, invalid: [{ name: handover.operationId + '.json', sha256: 'c'.repeat(64) }] }), false);
    assert.equal(hasProviderAuthority({ ...clean, correction: { correctionId: '5'.repeat(32), reason: 'contextUncertain', recoveryOperationId: null } }, empty), false);
    assert.equal(hasProviderAuthority({ ...clean, correction: { correctionId: '5'.repeat(32), reason: 'contextUncertain', recoveryOperationId: `jr-${'6'.repeat(32)}` } }, empty), false);
  });

  it('refuses a preparing or orphaned recovery witness even without correction', () => {
    const witness = { scopeSha256: scope, owner: { operationId: `jr-${'6'.repeat(32)}`, episodeOrdinal: 0, activationId: '7'.repeat(32) }, phase: 'preparing' as const, successor: null, disclosure: null };
    assert.equal(hasProviderAuthority({ ...clean, recoveryWitness: witness }, empty), false);
    assert.equal(hasProviderAuthority({ ...clean, recoveryWitness: { ...witness, phase: 'active' } }, empty), false);
  });

  it('requires the completed checkpoint and independent disclosure to agree before provider reuse', () => {
    const operationId = `jr-${'6'.repeat(32)}`;
    const accepted = { journalId: 'journal', eventId: '8'.repeat(32), sequence: 1, generation, acceptedAt: now };
    const repair: RepairOperation = { operationVersion: 1, operationId, scopeSha256: scope, kind: 'repair', cause: 'lostJournal', compacted: false,
      startedAt: now, completedAt: now, outcome: 'completed', plan: { lastGoodSequence: 0, affected: [], cursorTo: null, rejectedRecord: null, lostOperations: [],
        publishedVersions: { schemaVersion: 2, adapterVersion: 2 }, retiredRecords: [], handoffs: [], correctionId: null, inheritedRecovery: null, skippedRanges: [] },
      recovery: { attempts: [{ publication: 'observed', selectedRecord: { logicalOutboxId: `${'9'.repeat(32)}-1`, recordSha256: 'b'.repeat(64) }, journalEvent: { journalId: accepted.journalId, eventId: accepted.eventId, sequence: 1 } }],
        episodes: [{ activationId: '7'.repeat(32), trigger: 'initial', phase: 'completed', attemptAtStart: 0, replacementAttempt: null, prerequisite: null, acceptedRecovery: accepted,
          successorEpisode: null, releaseOperationId: null, startedAt: now, endedAt: now }], activeEpisode: null } };
    const owner = { operationId, episodeOrdinal: 0, activationId: '7'.repeat(32) };
    const disclosure = { journalId: accepted.journalId, eventId: accepted.eventId, sequence: accepted.sequence, generation };
    const witness = { scopeSha256: scope, owner, phase: 'awaitingDisclosure' as const, successor: null, disclosure };
    assert.equal(hasProviderAuthority({ ...clean, recoveryWitness: witness }, inventory(repair)), true);
    assert.equal(hasProviderAuthority({ ...clean, recoveryWitness: { ...witness, phase: 'active', disclosure: null } }, inventory(repair)), false);
    assert.equal(hasProviderAuthority({ ...clean, recoveryWitness: { ...witness, disclosure: { ...disclosure, eventId: 'a'.repeat(32) } } }, inventory(repair)), false);
    assert.equal(hasProviderAuthority({ ...clean, generation: 'c'.repeat(32), recoveryWitness: witness }, inventory(repair)), false);
  });

  it('refuses publish and settlement before a native child when a consumer obligation survives', async () => {
    const pendingHandover: HandoverOperation = { ...handover, completedAt: null, outcome: null, plan: { owner: 'runtime', result: null, completedPhases: [] } };
    const deferred = deferredRepair();
    const cases: readonly [OperationInventory, boolean, RepairOperation?, boolean?][] = [[inventory(handover), true], [inventory(pendingHandover), true],
      [inventory({ ...pendingHandover, safety: { ...handover.safety, phase: 'transferred', correctionId: '5'.repeat(32) } }), true],
      [{ ...empty, invalid: [{ name: handover.operationId + '.json', sha256: null }] }, true],
      [inventory(deferredRepair()), true], [inventory(deferredRepair('pendingCleanup')), true],
      [inventory(deferred), true, deferred, false], [inventory(deferred), false, deferred, true],
      [inventory({ ...handover, safety: { ...handover.safety, phase: 'discharged' } }), false]];
    for (const [pending, denied, owningRepair, sourceProtected] of cases) {
      for (const operation of ['publish', 'settlement'] as const) {
        let calls = 0;
        let completions = 0;
        const reachedNative = new Error('Fixture reached the native execution boundary.');
        const input = {
          config: { configVersion: 1, adapter: 'stub', game: 'stubgame', provider: { model: null, effort: null, questionOverride: null }, watcher: { enabled: false } },
          identities: { runtimeInstanceId: '1'.repeat(32), runtimeSessionId: '2'.repeat(32), adapterBindingEpoch: '3'.repeat(32) },
          scope: { companionRoot: 'C:/Git/disco-elysium-companion/.tmp/never-created-admission', dataRoot: 'C:/Git/disco-elysium-companion/.tmp/never-created-admission/data', game: 'stubgame', principal: 'principal', bindingSha256: scope, createdHere: false },
          guard: { held: true }, inspector: {}, publisher: {}, storage: {}, resources: admittedCapacityFixture(), options: { companionRoot: 'unused' },
          supervisor: { run: async () => { calls++; throw reachedNative; }, verifyQuiescent: async () => {} },
        } as unknown as KernelInput;
        const kernel = new Kernel(input);
        const safety: StateSafety = { ...clean, pendingCheck: '6'.repeat(32), recoveryWitness: owningRepair === undefined ? null
          : { scopeSha256: scope, owner: { operationId: owningRepair.operationId, episodeOrdinal: owningRepair.recovery.activeEpisode!, activationId: owningRepair.recovery.episodes[owningRepair.recovery.activeEpisode!]!.activationId },
            phase: 'active', successor: null, disclosure: null } };
        kernel.operations.list = async () => pending;
        kernel.carryHash = async () => '7'.repeat(64);
        if (sourceProtected !== undefined) { kernel.authorizeDeferredCore = async () => sourceProtected; }
        kernel.safetyStore.armCheck = async () => ({ value: safety, sha256: 'b'.repeat(64), checkToken: safety.pendingCheck! });
        kernel.safetyStore.read = async () => ({ status: 'valid', value: safety, sha256: 'b'.repeat(64) });
        kernel.safetyStore.finishCheck = async () => { completions++; return true; };
        const deadline = Deadline.after(30000);
        const binding = { logicalOutboxId: `${'7'.repeat(32)}-1`, recordSha256: 'c'.repeat(64), journalId: 'journal', eventId: 'event' };
        const action = operation === 'publish' ? kernel.publish(false, owningRepair ?? null, deadline)
          : kernel.checked({ kind: 'settlement', binding }, () => kernel.core.settle(binding, deadline), async () => {}, deadline, owningRepair?.operationId ?? null);
        await assert.rejects(action, error => denied ? error instanceof ControlDocumentError : error === reachedNative);
        assert.equal(calls, denied ? 0 : 1, operation);
        assert.equal(completions, 0, operation);
      }
    }
  });
});

describe('deciding authority controls', () => {
  it('withholds old provider authority when an unbound recovery slot contradicts a null witness', async context => {
    const model = authorityModel(clean);
    const backend = new CoordinatorBackend(model.kernel, { value: { runtimeInstanceId: model.kernel.identities.runtimeInstanceId, startedAt: now, cleanShutdown: false, watcher: null }, sha256: 'd'.repeat(64) });
    const before = await backend.providerSafety();
    const identity = { providerId: 'model-provider', providerSessionId: 'model-session', isCurrent: () => true };
    const bound = await backend.sessions.bind({ agentSessionVersion: 1, providerId: identity.providerId, providerSessionId: identity.providerSessionId,
      createdAt: now, turnsCompleted: 0, needsState: true, instructionsSha256: 'e'.repeat(64), stateGeneration: before.generation }, backend.sessionProof(identity));
    assert.equal(await backend.sessionProof(identity).verify(bound.binding), true);
    // Opaque disk-loss evidence is not parsed or asserted to be an accepted payload.
    model.memory.files.set('journal/recovery-event.json', Buffer.from('unbound recovery evidence'));
    let admitted: Awaited<ReturnType<typeof backend.providerSafety>> | null = null;
    try { admitted = await backend.providerSafety(); }
    catch (error) { assert.ok(error instanceof SafetyUnavailableError || error instanceof DataRootUnavailableError || error instanceof ControlDocumentError); }
    const oldHistoryAllowed = await backend.sessionProof(identity).verify(bound.binding);
    context.diagnostic(JSON.stringify({ admittedGeneration: admitted?.generation ?? null, previousGeneration: before.generation,
      oldHistoryAllowed, observedSlot: model.memory.inspections.includes('journal/recovery-event.json') }));
    assert.ok(admitted === null || admitted.generation !== before.generation && admitted.correction !== null, 'Unbound recovery evidence cannot retain clean admission in the previous generation.');
    assert.equal(oldHistoryAllowed, false);
    const [planned] = await model.records();
    assert.ok(planned !== undefined && !planned.compacted && planned.kind === 'repair');
    assert.equal(planned.cause, 'operationLost');
    assert.deepEqual(planned.recovery.episodes[0]!.prerequisite?.actions[0]?.kind, 'quarantine');
    assert.equal(planned.recovery.episodes[0]!.prerequisite?.carry, null);
    assert.equal(model.memory.files.get('journal/recovery-event.json')?.toString(), 'unbound recovery evidence');
  });
});

describe('recovery slot authority', () => {
  it('distinguishes waiting and authorized cleanup and blocks provider use until confirmed removal', () => {
    for (const state of ['waitingReplacement', 'pendingCleanup', 'resolved'] as const) {
      const record = deferredRepair(state);
      const records = inventory(record);
      assert.equal(deferredCarryAuthority(records).state, state);
      assert.equal(hasCarryAuthority(null, records), true);
      assert.equal(hasCarryAuthority('7'.repeat(64), records), state !== 'resolved');
      assert.equal(hasCarryAuthority('8'.repeat(64), records), false);
      assert.equal(hasProviderAuthority(clean, records), state === 'resolved');
    }
  });

  it('collapses an abandoned predecessor only through exact retained successor and release proof', () => {
    for (const state of ['waitingReplacement', 'resolved'] as const) {
      const transfer = carryTransfer(state);
      const { successor } = transfer;
      const records = { ...empty, records: transfer.records };
      assert.equal(deferredCarryAuthority(records).state, state);
      assert.equal(deferredCarryAuthority(records).owner?.operationId ?? null, state === 'resolved' ? null : successor.operationId);
      assert.equal(hasProviderAuthority(clean, records), state === 'resolved');
      assert.equal(deferredCarryAuthority({ ...records, records: records.records.slice(0, 2) }).state, 'unavailable');
      const duplicate = { ...records, records: [...records.records, { record: { ...successor, operationId: 'jr-' + '9'.repeat(32) }, sha256: 'b'.repeat(64) }] };
      assert.equal(deferredCarryAuthority(duplicate).state, 'unavailable');
    }
  });

  it('does not bind a later proved local carry to unrelated immutable root ancestry', () => {
    const local = deferredRepair();
    const record = repair({ ...local, plan: { ...local.plan, inheritedRecovery: { operationId: 'jr-' + '9'.repeat(32), episodeOrdinal: 0, activationId: '8'.repeat(32) } } });
    assert.equal(deferredCarryAuthority(inventory(record)).state, 'waitingReplacement');
    const unproved = { ...record, recovery: { ...record.recovery, attempts: record.recovery.attempts.map((attempt, ordinal) => ordinal === 0 ? { ...attempt, journalEvent: null } : attempt) } };
    assert.equal(deferredCarryAuthority(inventory(unproved)).state, 'unavailable');
  });

  it('keeps completed inherited cleanup proof while a later distinct local carry owns the slot', () => {
    const source = deferredRepair();
    const predecessor = repair({ ...source, completedAt: now, outcome: 'abandonedByRelease', recovery: { ...source.recovery, activeEpisode: null,
      episodes: [{ ...source.recovery.episodes[0]!, phase: 'abandonedByRelease', releaseOperationId: release().operationId, endedAt: now }] } });
    const successorId = 'jr-' + '8'.repeat(32);
    const completed = deferredRepair('resolved');
    const inherited = { ...completed.recovery.episodes[0]!, prerequisite: { ...completed.recovery.episodes[0]!.prerequisite!,
      carryRelease: { attemptRef: { operationId: successorId, attemptOrdinal: 1 } } } };
    const local = journalEvent(3, { type: 'state.resync', coreRepairOperationId: coreAttemptToken(successorId, 2), attemptRef: { operationId: successorId, attemptOrdinal: 2 },
      acceptance: { journalId: 'journal', eventId: '3'.padStart(32, '0'), generation } });
    const successor = repair({ ...completed, operationId: successorId, plan: { ...completed.plan, inheritedRecovery: owner, handoffs: [...completed.plan.handoffs, handoffFor(local)] },
      recovery: { attempts: [...completed.recovery.attempts,
        { publication: 'observed', selectedRecord: { logicalOutboxId: local.logicalOutboxId, recordSha256: local.recordSha256 }, journalEvent: { journalId: local.journalId, eventId: local.eventId, sequence: local.sequence } },
        { publication: 'due', selectedRecord: null, journalEvent: null }], activeEpisode: 1,
      episodes: [inherited, { ...source.recovery.episodes[0]!, activationId: '9'.repeat(32), trigger: 'rewind', attemptAtStart: 2, replacementAttempt: 3,
        prerequisite: { kind: 'rewind', carry: { path: 'journal/recovery-event.json', sha256: '6'.repeat(64) }, carryRelease: { attemptRef: { operationId: successorId, attemptOrdinal: 3 } }, nextAction: 1, skippedRanges: [],
          actions: [{ kind: 'preserveRecovery', target: { path: 'journal/recovery-event.json', before: null, after: '6'.repeat(64) },
            source: { root: 'scope', path: 'journal/events/0000000000000003.json', sha256: '5'.repeat(64), payloadBindingSha256: local.payloadBindingSha256 }, metadata: eventRewriteMetadata(local) }] } }] } });
    const records = { ...empty, records: [predecessor, successor, release()].map(record => ({ record, sha256: 'b'.repeat(64) })) };
    assert.equal(deferredCarryAuthority(records).state, 'waitingReplacement');
    assert.equal(deferredCarryAuthority(records).carrySha256, '6'.repeat(64));
    assert.equal(hasCarryAuthority('6'.repeat(64), records), true);
    assert.equal(hasCarryAuthority('7'.repeat(64), records), false);
    assert.equal(deferredCarryAuthority({ ...records, records: records.records.slice(1) }).state, 'unavailable');
  });

  it('rejects dangling attempt authority and outside drains without settling protected sources', async () => {
    const record = deferredRepair();
    const dangling = { ...record, recovery: { ...record.recovery, attempts: [] } };
    assert.equal(deferredCarryAuthority(inventory(dangling)).state, 'unavailable');
    const model = authorityModel(clean);
    model.memory.seed('operations/' + record.operationId + '.json', record);
    const snapshot = journal();
    model.kernel.journal.read = async () => snapshot;
    model.kernel.outbox.list = async () => { throw new Error('Outside drain must not enumerate or settle sources.'); };
    assert.equal(await model.kernel.drain(Deadline.after(10000)), snapshot);
    assert.equal(model.kernel.status.journal.fault, 'repairFailed');
  });

  it('reports waiting and pending cleanup under a matching witness without admitting provider input', async () => {
    for (const state of ['waitingReplacement', 'pendingCleanup'] as const) {
      const record = deferredRepair(state);
      const model = authorityModel({ ...clean, recoveryWitness: { scopeSha256: scope, owner, phase: 'active', successor: null, disclosure: null } });
      model.memory.seed('operations/' + record.operationId + '.json', record);
      const observed = await model.kernel.observeSafety();
      assert.equal(observed.stateSafety.state, 'recovering');
      assert.equal(observed.stateSafety.carryRelease, state);
      assert.equal(observed.providerAllowed, false);
      model.memory.unreadable.add('operations/' + record.operationId + '.json');
      assert.equal((await model.kernel.observeSafety()).stateSafety.carryRelease, 'unavailable');
    }
  });

  it('requires one exact owning manifest and rejects completed removal or changed bytes', () => {
    const hash = '7'.repeat(64);
    const source = repair();
    const event = journalEvent(1);
    const metadata = eventRewriteMetadata(event);
    const prerequisite = { kind: 'rewind' as const, nextAction: 1, carry: { path: 'journal/recovery-event.json' as const, sha256: hash }, carryRelease: null, skippedRanges: [],
      actions: [{ kind: 'preserveRecovery' as const, source: { root: 'scope' as const, path: 'journal/events/0000000000000001.json', sha256: '8'.repeat(64), payloadBindingSha256: event.payloadBindingSha256 },
        target: { path: 'journal/recovery-event.json', before: null, after: hash }, metadata }] };
    const historical = repair({ ...source, completedAt: now, outcome: 'recordRejected', recovery: { ...source.recovery, activeEpisode: null,
      episodes: [{ ...source.recovery.episodes[0]!, phase: 'recordRejected', endedAt: now, prerequisite }] } });
    assert.equal(hasCarryAuthority(null, empty), true);
    assert.equal(hasCarryAuthority(hash, empty), false);
    assert.equal(hasCarryAuthority(hash, inventory(historical)), true, 'A retained historical cleanup plan still owns the exact slot.');
    assert.equal(hasCarryAuthority('9'.repeat(64), inventory(historical)), false);
    const removed = repair({ ...historical, recovery: { ...historical.recovery, episodes: [{ ...historical.recovery.episodes[0]!, prerequisite: { ...prerequisite,
      nextAction: 2, actions: [...prerequisite.actions, { kind: 'removeCarry', target: { path: 'journal/recovery-event.json', before: hash, after: null } }] } }] } });
    assert.equal(hasCarryAuthority(hash, inventory(removed)), false);
    const duplicate = repair({ ...historical, operationId: `jr-${'8'.repeat(32)}` });
    assert.equal(hasCarryAuthority(hash, { ...empty, records: [...inventory(historical).records, ...inventory(duplicate).records] }), false);
  });

  it('preserves unreadable carry evidence and never reports clean authority', async () => {
    const model = authorityModel(clean);
    model.memory.files.set('journal/recovery-event.json', Buffer.from('unreadable evidence'));
    model.memory.unreadable.add('journal/recovery-event.json');
    await assert.rejects(model.kernel.providerAuthority(await model.kernel.safety()), DataRootUnavailableError);
    await assert.rejects(new RecoveryCoordinator(model.kernel).reconcileSafety(), DataRootUnavailableError);
    assert.equal(model.memory.writes.length, 0);
    assert.equal((await model.records()).length, 0);
  });

  it('resumes the same reserved quarantine without treating its opaque bytes as replay state', async () => {
    const model = authorityModel(clean);
    const bytes = Buffer.from('opaque unbound evidence');
    model.memory.files.set('journal/recovery-event.json', bytes);
    const recovery = new RecoveryCoordinator(model.kernel);
    await recovery.reconcileSafety();
    const first = await model.kernel.safety();
    await recovery.reconcileSafety();
    assert.deepEqual(await model.kernel.safety(), first);
    const records = await model.records();
    assert.equal(records.length, 1);
    const record = records[0]!;
    assert.ok(!record.compacted && record.kind === 'repair');
    const plan = record.recovery.episodes[0]!.prerequisite!;
    assert.equal(plan.carry, null);
    assert.equal(plan.actions.length, 1);
    assert.deepEqual(plan.actions[0]!.kind === 'quarantine' && plan.actions[0]!.source, { path: 'journal/recovery-event.json', before: bytesHash(bytes), after: null });
    assert.equal(record.plan.handoffs.length, 0);
    assert.equal(model.memory.writes.some(value => value.startsWith('journal/events/')), false);
  });
});

describe('codec-owned relevance lifecycle', () => {
  const nativeWarning = '05987956f9661eb6ec143e5e10559a5a9d2bca5f4bd153da971f350514df379c';
  const nativeClean = 'be3b1e92ab484c0d3a0118ebce41b215b3da50222a44004ad1c4f083cf3e0b8f';
  const floor = 'ac7b70e9c22085f6f62d46a31c9a438b851049f7f978f97ca1d1f2f82ea48dc5';
  function candidates(fingerprint: string): ContextCandidate[] {
    return [1, 3, 4].map(shape => ({ shape: shape as 1 | 3 | 4, fingerprint: shape === 4 ? floor : fingerprint, sha256: 'a'.repeat(64),
      bytes: shape === 4 ? 465 : 1075, eventCount: 0, stateIncluded: shape !== 4, degraded: shape === 4 ? 'stateTooLarge' : null }));
  }
  function deliveryFixture(warnings: readonly CoreWarning[] = []) {
    const event = journalEvent(1, { adapter: 'stubgame', acknowledgedAt: now, acceptance: { journalId: 'journal', eventId: '1'.repeat(32), generation } });
    const events = new Map([[1, { metadata: event, sha256: 'a'.repeat(64) }]]);
    const model = authorityModel(clean, { ...journal(1, 1), events });
    model.kernel.publish = async (_required, _repair, _deadline, _operation, afterChild) => {
      const result = publishReceipt({ targetIdentitySha256: event.targetIdentitySha256, targetGeneratedAt: event.stateGeneratedAt, warnings });
      model.kernel.operational.observe(result); afterChild?.(result, performance.now()); return result;
    };
    model.kernel.drain = async () => model.kernel.journal.read();
    const binding = parseSessionBinding(parseStrictJson(Buffer.from(stringifyJson({ agentSessionVersion: 1, providerId: 'fixture', providerSessionId: 'fixture-session',
      createdAt: now, turnsCompleted: 1, needsState: true, instructionsSha256: 'b'.repeat(64), stateGeneration: generation }))));
    return { ...model, events, binding, delivery: new DeliveryCoordinator(model.kernel, async () => { throw new Error('Unexpected retention.'); }) };
  }

  it('keeps a fresh digest fresh under operational warnings, of which only a reaper limit withholds state', async () => {
    const cases = [
      { name: 'clean', warnings: [], operational: 'current', disclosureOnly: false },
      { name: 'reaper limit', warnings: [{ code: 'pipeline-reaper-discovery-limit-exceeded', detail: 'tmp' }], operational: 'current', disclosureOnly: true },
      { name: 'cleanup degraded', warnings: [{ code: 'pipeline-cleanup-degraded', detail: null }], operational: 'current', disclosureOnly: false },
      { name: 'cleanup degraded beside a reaper limit', warnings: [{ code: 'pipeline-cleanup-degraded', detail: null }, { code: 'pipeline-reaper-discovery-limit-exceeded', detail: 'state' }],
        operational: 'current', disclosureOnly: true },
    ] as const;
    for (const item of cases) {
      // Arrange
      const model = deliveryFixture(item.warnings);

      // Act
      const snapshot = await model.delivery.acquire({ interactionId: `operational-${item.name.replaceAll(' ', '-')}`, requestReceivedAt: now });

      // Assert
      assert.deepEqual({ state: snapshot.freshness.state, class: snapshot.freshness.class, reason: snapshot.freshness.reason }, { state: 'fresh', class: null, reason: null }, item.name);
      assert.equal(snapshot.disclosureOnly, item.disclosureOnly, item.name);
      assert.equal(model.kernel.status.freshness.state, 'fresh', item.name);
      assert.deepEqual(model.kernel.status.operational, { state: item.operational, warnings: item.warnings }, item.name);
    }
  });

  it('keeps the observation an interaction Publish made when a later step fails, and marks unknown when none was made', async () => {
    for (const item of [{ name: 'after observation', expected: 'current' }, { name: 'before a result', expected: 'unknown' }] as const) {
      // Arrange
      const model = deliveryFixture();
      model.kernel.publish = Kernel.prototype.publish.bind(model.kernel);
      const event = model.events.get(1)!.metadata;
      const receipt = publishReceipt({ targetIdentitySha256: event.targetIdentitySha256, targetGeneratedAt: event.stateGeneratedAt });
      model.kernel.operational.observe(receipt);
      const read = model.kernel.journal.read.bind(model.kernel.journal);
      let reads = 0;
      model.kernel.journal.read = async deadline => {
        reads++;
        if (item.name === 'after observation' && reads === 2) { throw new Error('Synthetic journal read failure after the receipt was observed.'); }
        return read(deadline);
      };
      model.kernel.core.publish = async () => { if (item.name === 'before a result') { throw new SupervisorError('abnormal-exit', 'Synthetic core child failure.'); } return receipt; };

      // Act
      await assert.rejects(model.delivery.acquire({ interactionId: `observation-${item.expected}`, requestReceivedAt: now }));

      // Assert
      assert.equal(model.kernel.operational.current.state, item.expected, item.name);
      assert.equal(model.kernel.status.freshness.state, 'failed', item.name);
      assert.notEqual((await model.kernel.safety()).pendingCheck, null, item.name);
    }
  });

  it('marks possibly missed changes only when a readable cursor differs from the position of the session', async () => {
    const original = ContextPreparer.prototype.preview;
    let template: Record<string, unknown> = {};
    ContextPreparer.prototype.preview = async request => { template = (request as { template: Record<string, unknown> }).template; return { candidates: [] }; };
    try {
      for (const item of [
        { name: 'no position', position: {}, journalReadable: true, disclosureOnly: false, mark: undefined },
        { name: 'the same position', position: { acknowledgedSequence: 1 }, journalReadable: true, disclosureOnly: false, mark: undefined },
        { name: 'an earlier position', position: { acknowledgedSequence: 0 }, journalReadable: true, disclosureOnly: false, mark: true },
        { name: 'a position beyond a replaced journal', position: { acknowledgedSequence: 5 }, journalReadable: true, disclosureOnly: false, mark: true },
        { name: 'a journal that settled too late to be read', position: { acknowledgedSequence: 1 }, journalReadable: false, disclosureOnly: true, mark: undefined },
      ]) {
        // Arrange
        const model = deliveryFixture();
        const read = model.kernel.journal.read.bind(model.kernel.journal);
        if (!item.journalReadable) {
          model.kernel.drain = async () => {
            // The interaction's one read after the failed drain shares its expired deadline. Later reads have their own.
            model.kernel.journal.read = async () => { model.kernel.journal.read = read; throw new DeadlineExceededError(); };
            throw new DeadlineExceededError();
          };
        }
        const snapshot = await model.delivery.acquire({ interactionId: 'missed-changes', requestReceivedAt: now });

        // Act
        await model.delivery.preview(snapshot, { ...model.binding, ...item.position }, null);

        // Assert
        assert.equal(snapshot.disclosureOnly, item.disclosureOnly, item.name);
        assert.equal(template['possibleMissedChanges'], item.mark, item.name);
      }
    } finally { ContextPreparer.prototype.preview = original; }
  });

  it('preserves the empty candidate boundary for initial, post-failure and disclosure selection', async () => {
    const model = deliveryFixture();
    const original = ContextPreparer.prototype.preview;
    ContextPreparer.prototype.preview = async () => ({ candidates: [] });
    const createWindow = () => {
      const value = new WindowRecovery('logical', recoveryFingerprint('provider'), null);
      value.bind('logical', 'instance'); value.select('ordinary', 'unchanged question');
      return value;
    };
    try {
      const snapshot = await model.delivery.acquire({ interactionId: 'empty-preview', requestReceivedAt: now });
      const preview = await model.delivery.preview(snapshot, model.binding, null);
      assert.deepEqual(preview.preview.candidates, []);
      assert.equal(preview.relevanceFingerprint, snapshot.relevanceFingerprint);
      const initial = createWindow();
      assert.throws(() => initial.prepare(preview.preview.candidates, preview.relevanceFingerprint), WindowRecoveryError);
      assert.equal(initial.summary()?.state, 'unavailable');
      const failed = createWindow();
      const ticket = failed.prepare(candidates(nativeClean), nativeClean)!;
      failed.sent(ticket, 'instance'); failed.finished(ticket, 'instance', 'contextExhausted');
      assert.equal(failed.prepare(preview.preview.candidates, preview.relevanceFingerprint), null);
      assert.equal(failed.summary()?.state, 'ready');
      assert.equal(failed.summary()?.descendingFailures, 1);
      assert.equal(failed.summary()?.revalidationAvailable, true);
      assert.equal(failed.prepare(candidates(nativeClean), nativeClean)?.candidate.shape, 4);
      const disclosure = createWindow();
      assert.throws(() => disclosure.prepare(preview.preview.candidates, preview.relevanceFingerprint, true), WindowRecoveryError);
      assert.equal(disclosure.summary()?.state, 'unavailable');
    } finally { ContextPreparer.prototype.preview = original; }
  });

  it('uses native material content while ignoring raw source churn and half-prefix changes', async () => {
    const model = deliveryFixture();
    const original = ContextPreparer.prototype.preview;
    let available = candidates(nativeWarning);
    ContextPreparer.prototype.preview = async () => ({ candidates: available });
    try {
      const first = await model.delivery.acquire({ interactionId: 'first', requestReceivedAt: now });
      const preview = await model.delivery.preview(first, model.binding, null);
      assert.equal(preview.relevanceFingerprint, nativeWarning);
      const current = model.events.get(1)!;
      model.events.set(1, { ...current, metadata: { ...current.metadata, payloadBindingSha256: '7'.repeat(64) } });
      const churn = await model.delivery.acquire({ interactionId: 'churn', requestReceivedAt: now });
      assert.notEqual(churn.relevanceFingerprint, first.relevanceFingerprint);
      available = [available[0]!, { ...available[0]!, shape: 2, fingerprint: '8'.repeat(64), bytes: 600 }, ...available.slice(1)];
      assert.equal((await model.delivery.preview(churn, model.binding, 600)).relevanceFingerprint, nativeWarning);
      available = candidates(nativeClean);
      assert.equal((await model.delivery.preview(churn, model.binding, 600)).relevanceFingerprint, nativeClean);
    } finally { ContextPreparer.prototype.preview = original; }
  });

  it('admits exactly one material-content revalidation without resetting exhausted progress', async () => {
    const model = deliveryFixture();
    const original = ContextPreparer.prototype.preview;
    let available = candidates(nativeWarning);
    ContextPreparer.prototype.preview = async () => ({ candidates: available });
    try {
      const snapshot = await model.delivery.acquire({ interactionId: 'window', requestReceivedAt: now });
      const before = await model.delivery.preview(snapshot, model.binding, null);
      const window = new WindowRecovery('logical', recoveryFingerprint('provider'), null);
      window.bind('logical', 'instance'); window.select('ordinary', 'unchanged question');
      for (const candidate of [before.preview.candidates[0]!, before.preview.candidates.at(-1)!]) {
        const ticket = window.prepare([candidate], before.relevanceFingerprint)!;
        window.sent(ticket, 'instance'); window.finished(ticket, 'instance', 'contextExhausted');
      }
      assert.equal(window.summary()?.state, 'exhausted');
      assert.equal(window.prepare(before.preview.candidates, before.relevanceFingerprint), null);
      available = candidates(nativeClean);
      const after = await model.delivery.preview(snapshot, model.binding, window.halfPrefixBytes);
      const revalidation = window.prepare(after.preview.candidates, after.relevanceFingerprint);
      assert.ok(revalidation, 'Changed native content makes the unused allowance eligible.');
      assert.equal(revalidation.revalidation, true);
      assert.equal(revalidation.candidate.shape, 1);
      window.cancelBeforeSend(revalidation);
      assert.equal(window.summary()?.revalidationAvailable, true);
      const sent = window.prepare(after.preview.candidates, after.relevanceFingerprint)!;
      window.sent(sent, 'instance'); window.finished(sent, 'instance', 'contextExhausted');
      assert.equal(window.summary()?.descendingFailures, 2);
      assert.equal(window.summary()?.revalidationAvailable, false);
      assert.equal(window.prepare(candidates('9'.repeat(64)), '9'.repeat(64)), null);
    } finally { ContextPreparer.prototype.preview = original; }
  });

  it('reports the refreshed native relevance when binding requirements change before send', async () => {
    const model = deliveryFixture();
    const original = { preview: ContextPreparer.prototype.preview, prepare: ContextPreparer.prototype.prepare,
      variants: ContextPreparer.prototype.copyVariantsForSend, copy: ContextPreparer.prototype.copyForSend, discard: ContextPreparer.prototype.discard };
    ContextPreparer.prototype.preview = async request => ({ candidates: (request as Record<string, unknown>)['state'] === null
      ? [{ ...candidates(nativeWarning)[0]!, stateIncluded: false }] : candidates(nativeClean) });
    ContextPreparer.prototype.prepare = async (_preview, candidate) => ({ candidate, cleanupComplete: true });
    ContextPreparer.prototype.copyVariantsForSend = async prepared => ({ text: 'opaque', redeliveryText: 'opaque', redeliveryCandidate: prepared.candidate });
    ContextPreparer.prototype.copyForSend = async () => 'opaque';
    ContextPreparer.prototype.discard = async () => {};
    try {
      const identity = { providerId: model.binding.providerId, providerSessionId: model.binding.providerSessionId, isCurrent: () => true };
      const oldBinding = { ...model.binding, needsState: false };
      await model.kernel.sessions.bind(oldBinding, model.kernel.sessionProof(identity));
      const snapshot = await model.delivery.acquire({ interactionId: 'binding', requestReceivedAt: now });
      const preview = await model.delivery.preview(snapshot, oldBinding, null);
      const previousRelevance = preview.relevanceFingerprint;
      const handle = await model.delivery.prepare(snapshot, preview, preview.preview.candidates[0]!);
      await model.kernel.sessions.bind(model.binding, model.kernel.sessionProof(identity));
      const sent = await model.delivery.copyForSend(handle, model.binding, identity);
      assert.equal(sent.candidate.stateIncluded, true);
      assert.equal(sent.relevanceFingerprint, nativeClean);
      assert.equal(preview.relevanceFingerprint, previousRelevance, 'The earlier immutable preview stays historical.');
    } finally {
      ContextPreparer.prototype.preview = original.preview; ContextPreparer.prototype.prepare = original.prepare;
      ContextPreparer.prototype.copyVariantsForSend = original.variants; ContextPreparer.prototype.copyForSend = original.copy; ContextPreparer.prototype.discard = original.discard;
    }
  });

  it('preserves the disclosure-first null baseline and consumes no allowance before send', async () => {
    const model = deliveryFixture();
    const original = ContextPreparer.prototype.preview;
    ContextPreparer.prototype.preview = async () => ({ candidates: candidates(nativeClean) });
    try {
      const snapshot = await model.delivery.acquire({ interactionId: 'after-disclosure', requestReceivedAt: now });
      const preview = await model.delivery.preview(snapshot, model.binding, null);
      const window = new WindowRecovery('logical', recoveryFingerprint('provider'), null);
      window.bind('logical', 'instance'); window.select('ordinary', 'unchanged question');
      const disclosure = { shape: 1 as const, fingerprint: '3f7e12622285c58bc46318609a8d168dbd9344afedcbe9d11e6a5fd29bae854e', bytes: 482, stateIncluded: false };
      const first = window.prepare([disclosure], disclosure.fingerprint, true)!;
      window.sent(first, 'instance'); window.finished(first, 'instance', 'contextExhausted');
      const current = window.prepare(preview.preview.candidates, preview.relevanceFingerprint);
      assert.ok(current);
      assert.equal(current.revalidation, false);
      assert.equal(current.candidate.shape, 1);
      assert.equal(window.summary()?.descendingFailures, 1);
      window.cancelBeforeSend(current);
      assert.equal(window.summary()?.revalidationAvailable, true);
    } finally { ContextPreparer.prototype.preview = original; }
  });
});

describe('checked timeout status boundary', () => {
  function fixture(correction: StateSafety['correction'] = null) {
    const event = journalEvent(1, { adapter: 'stubgame', acknowledgedAt: now, acceptance: { journalId: 'journal', eventId: '1'.repeat(32), generation } });
    const model = authorityModel({ ...clean, correction }, { ...journal(1, 1), events: new Map([[1, { metadata: event, sha256: 'a'.repeat(64) }]]) });
    const observed: { kind: string; state?: string; correction?: unknown; reason?: string | null }[] = [];
    model.kernel.emit({ stateSafety: { state: 'ready', correction: null, carryRelease: 'none' } });
    const emit = model.kernel.emit.bind(model.kernel);
    model.kernel.emit = change => {
      emit(change);
      observed.push({ kind: 'status', state: model.kernel.status.stateSafety.state, correction: model.kernel.status.stateSafety.correction, reason: model.kernel.status.freshness.reason });
    };
    model.kernel.publish = async (_required, _repair, _deadline, _accept, afterChild) => {
      const result = publishReceipt({ targetIdentitySha256: event.targetIdentitySha256, targetGeneratedAt: event.stateGeneratedAt });
      model.kernel.operational.observe(result); afterChild?.(result, performance.now()); return result;
    };
    let gate: Deadline | null = null;
    const armAndFail = (damage: () => void = () => {}) => {
      model.kernel.drain = async deadline => {
        gate = deadline ?? null;
        await model.kernel.checked({ kind: 'settlement', binding: { logicalOutboxId: event.logicalOutboxId, recordSha256: event.recordSha256, journalId: event.journalId, eventId: event.eventId } },
          async () => { damage(); throw new DeadlineExceededError('Synthetic checked-operation timeout after real arm publication.'); }, async () => {}, deadline);
        assert.fail('The simulated checked timeout cannot return a journal.');
      };
    };
    const delivery = new DeliveryCoordinator(model.kernel, async () => { assert.fail('No retention is needed by this model.'); });
    return { ...model, observed, delivery, armAndFail, gate: () => gate };
  }

  for (const correction of [null, { correctionId: '9'.repeat(32), reason: 'coreRejected' as const, recoveryOperationId: null }]) {
    it('emits current recovering status before the typed pending failure with ' + (correction === null ? 'null correction' : 'retained correction'), async () => {
      const model = fixture(correction); model.armAndFail();
      const before = new Map([...model.memory.files].filter(([name]) => name !== 'state-safety.json'));
      let caught: unknown;
      try { await model.delivery.acquire({ interactionId: 'timed-check', requestReceivedAt: now }); }
      catch (error) { caught = error; model.observed.push({ kind: 'exception' }); }
      assert.ok(caught instanceof Error);
      const expected = correction === null ? null : { correctionId: correction.correctionId, reason: correction.reason };
      assert.deepEqual(model.observed.slice(-2), [{ kind: 'status', state: 'recovering', correction: expected, reason: 'settlementPending' }, { kind: 'exception' }]);
      assert.equal(caught.name, 'PendingStateCheckError');
      assert.ok(caught instanceof BackendApi.PendingStateCheckError);
      assert.equal(model.kernel.status.freshness.state, 'failed'); assert.equal(model.kernel.status.freshness.class, 'journal');
      const safety = await model.kernel.safety();
      assert.notEqual(safety.pendingCheck, null); assert.equal(safety.generation, generation); assert.deepEqual(safety.correction, correction);
      assert.equal(model.memory.writes.filter(name => name === 'state-safety.json').length, 1);
      for (const [name, bytes] of before) { assert.deepEqual(model.memory.files.get(name), bytes); }
      assert.ok(model.gate() instanceof Deadline);
      await assert.rejects(model.kernel.safetyStore.armCheck(), SafetyUnavailableError);
      assert.equal(model.memory.writes.filter(name => name === 'state-safety.json').length, 1, 'The unresolved check cannot be re-armed or cleared.');
    });
  }

  for (const damage of ['absent-safety', 'invalid-safety', 'unreadable-safety', 'invalid-operation', 'unreadable-operation', 'unbound-carry', 'unreadable-carry', 'contradictory-witness'] as const) {
    it('keeps unavailable authority distinct from a validated pending check: ' + damage, async () => {
      const correction = { correctionId: '9'.repeat(32), reason: 'coreRejected' as const, recoveryOperationId: null };
      const model = fixture(correction);
      const operationPath = 'operations/jr-' + '8'.repeat(32) + '.json';
      model.armAndFail(() => {
        if (damage === 'absent-safety') { model.memory.files.delete('state-safety.json'); }
        else if (damage === 'invalid-safety') { model.memory.files.set('state-safety.json', Buffer.from('{')); }
        else if (damage === 'unreadable-safety') { model.memory.unreadable.add('state-safety.json'); }
        else if (damage === 'invalid-operation') { model.memory.files.set(operationPath, Buffer.from('{')); }
        else if (damage === 'unreadable-operation') { model.memory.files.set(operationPath, Buffer.from('{')); model.memory.unreadable.add(operationPath); }
        else if (damage === 'contradictory-witness') {
          const operation = repair();
          model.memory.seed('operations/' + operation.operationId + '.json', operation);
          const armed = model.memory.value<StateSafety>('state-safety.json');
          model.memory.seed('state-safety.json', { ...armed, recoveryWitness: { scopeSha256: scope, owner: { operationId: operation.operationId,
            episodeOrdinal: 0, activationId: '7'.repeat(32) }, phase: 'active', successor: null, disclosure: null } });
        } else {
          model.memory.files.set('journal/recovery-event.json', Buffer.from('unbound exact evidence'));
          if (damage === 'unreadable-carry') { model.memory.unreadable.add('journal/recovery-event.json'); }
        }
      });
      let caught: unknown;
      try { await model.delivery.acquire({ interactionId: damage, requestReceivedAt: now }); }
      catch (error) { caught = error; model.observed.push({ kind: 'exception' }); }
      assert.ok(caught instanceof Error);
      assert.notEqual(caught.name, 'PendingStateCheckError');
      const fixedUnavailable = damage.endsWith('safety');
      assert.deepEqual(model.observed.slice(-2), [{ kind: 'status', state: 'unavailable', correction: fixedUnavailable ? null : { correctionId: correction.correctionId, reason: correction.reason },
        reason: 'contextUnavailable' }, { kind: 'exception' }]);
      assert.equal(model.memory.writes.length, 1, 'Only the original checked arm may have been published.');
      const emitted = model.kernel.status.stateSafety;
      await model.kernel.observeStatus();
      assert.deepEqual(model.kernel.status.stateSafety, emitted, 'The ordinary status reader and terminal admission share the classification.');
    });
  }

  it('continues to admit a planned correction disclosure when no check is pending', async () => {
    const operation = repair();
    const correction = { correctionId: operation.plan.correctionId!, reason: 'contextUncertain' as const, recoveryOperationId: operation.operationId };
    const model = fixture(correction);
    model.memory.seed('operations/' + operation.operationId + '.json', operation);
    model.memory.seed('state-safety.json', { ...clean, correction, recoveryWitness: { scopeSha256: scope, owner: { operationId: operation.operationId,
      episodeOrdinal: 0, activationId: operation.recovery.episodes[0]!.activationId }, phase: 'active', successor: null, disclosure: null } });
    model.kernel.drain = () => model.kernel.journal.read();
    const snapshot = await model.delivery.acquire({ interactionId: 'planned-correction', requestReceivedAt: now });
    assert.equal(snapshot.disclosureOnly, true);
    assert.equal(model.kernel.status.stateSafety.state, 'recovering');
    assert.deepEqual(model.kernel.status.stateSafety.correction, { correctionId: correction.correctionId, reason: correction.reason });
    assert.equal(model.memory.writes.length, 0);
  });
});
