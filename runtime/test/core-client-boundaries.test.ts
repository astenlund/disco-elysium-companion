import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { NativeOperationError, type PathInspector } from '../src/admission.ts';
import { CoreClient } from '../src/core-client.ts';
import { ProcessSupervisor, SupervisorError } from '../src/process.ts';

describe('core acquisition termination boundary', () => {
  it('admits replayed resync only for its repair request and rejects it as an interaction result', async () => {
    const supervisor = { run: async () => ({ exitCode: 0, stdout: Buffer.from('{}'), stderr: Buffer.alloc(0) }) } as unknown as ProcessSupervisor;
    const inspector = { native: async () => ({
      coreReplyVersion: 1, success: true, class: null, reason: null, targetIdentitySha256: 'a'.repeat(64),
      data: { outcome: 'replayed', kind: 'resync', logicalOutboxId: `${'b'.repeat(32)}-1`, sequence: 1, schemaVersion: 2, adapterVersion: 1,
        game: 'fixture', target: { generatedAt: '2026-10-08T00:00:00.0000000Z' }, baselineApplied: false, cacheDegraded: false, warnings: [] },
    }) } as unknown as PathInspector;
    const client = new CoreClient({ coreImage: 'C:/private-fixture/core.exe', companionRoot: 'C:/private-fixture', adapter: 'fixture', supervisor, inspector, admit: async () => {} });
    const repair = await client.publish('principal', false, 'repair-operation');
    assert.equal(repair.success && repair.value.outcome, 'replayed');
    for (const requireRecord of [false, true]) {
      await assert.rejects(client.publish('principal', requireRecord), error => error instanceof SupervisorError && error.reason === 'result-invalid');
    }
  });

  it('observes verified child termination before receipt validation, including invalid receipts', async () => {
    const order: string[] = [];
    const supervisor = { run: async () => { order.push('child'); return { exitCode: 0, stdout: Buffer.from('{}'), stderr: Buffer.alloc(0) }; } } as unknown as ProcessSupervisor;
    const inspector = { native: async () => { order.push('validate'); throw new NativeOperationError('coreReplyInvalid'); } } as unknown as PathInspector;
    const client = new CoreClient({ coreImage: 'C:/private-fixture/core.exe', companionRoot: 'C:/private-fixture', adapter: 'fixture', supervisor, inspector, admit: async () => { order.push('admit'); } });
    const start = performance.now();
    let ended: number | null = null;
    await assert.rejects(client.publish('principal', false, null, Infinity, at => { ended = at; order.push('terminated'); }), SupervisorError);
    assert.deepEqual(order, ['admit', 'child', 'terminated', 'validate']);
    assert.ok(ended !== null && ended >= start && ended <= performance.now());
  });

  it('maps each validateCore failure to the failure the replaced validation process produced', async () => {
    // Arrange
    const supervisor = { run: async () => ({ exitCode: 0, stdout: Buffer.from('{}'), stderr: Buffer.alloc(0) }) } as unknown as ProcessSupervisor;
    const outcome = async (failure: Error): Promise<unknown> => {
      const requests: Record<string, unknown>[] = [];
      const inspector = { native: async (op: string, fields: Record<string, unknown>) => { requests.push({ op, ...fields }); throw failure; } } as unknown as PathInspector;
      const client = new CoreClient({ coreImage: 'C:/private-fixture/core.exe', companionRoot: 'C:/private-fixture', adapter: 'fixture', supervisor, inspector, admit: async () => {} });
      const error = await client.settle({ logicalOutboxId: `${'b'.repeat(32)}-1`, recordSha256: 'c'.repeat(64), journalId: 'journal', eventId: 'event' }).then(() => null, (caught: unknown) => caught);
      assert.deepEqual(requests, [{ op: 'validateCore', operation: 'Settlement', exitCode: 0, stdout: '{}', stderr: '' }]);
      return error;
    };

    // Act
    const refused = await outcome(new NativeOperationError('coreReplyInvalid'));
    const tooLarge = await outcome(new NativeOperationError('requestTooLarge'));
    const late = await outcome(new NativeOperationError('deadlineExceeded'));
    const unavailable = await outcome(new NativeOperationError('unavailable'));

    // Assert
    for (const error of [refused, tooLarge]) { assert.ok(error instanceof SupervisorError && error.reason === 'result-invalid'); }
    assert.ok(late instanceof SupervisorError && late.reason === 'deadline');
    assert.ok(unavailable instanceof SupervisorError && unavailable.reason === 'abnormal-exit' && unavailable.cause instanceof NativeOperationError);
  });

  it('keeps a budget that expired before validation a deadline failure and never asks the helper', async () => {
    // Arrange: the core child ends after the call's whole budget is spent.
    const supervisor = { run: async () => { await new Promise(resolve => setTimeout(resolve, 120)); return { exitCode: 0, stdout: Buffer.from('{}'), stderr: Buffer.alloc(0) }; } } as unknown as ProcessSupervisor;
    let validations = 0;
    const inspector = { native: async () => { validations += 1; return {}; } } as unknown as PathInspector;
    const client = new CoreClient({ coreImage: 'C:/private-fixture/core.exe', companionRoot: 'C:/private-fixture', adapter: 'fixture', supervisor, inspector, admit: async () => {} });

    // Act
    const error = await client.settle({ logicalOutboxId: `${'b'.repeat(32)}-1`, recordSha256: 'c'.repeat(64), journalId: 'journal', eventId: 'event' }, performance.now() + 60)
      .then(() => null, (caught: unknown) => caught);

    // Assert
    assert.ok(error instanceof SupervisorError && error.reason === 'deadline', 'An expired budget before validation was not reported as a deadline failure.');
    assert.equal(validations, 0);
  });

  it('requires verified termination on run failure and never invents a child for rejected admission', async () => {
    for (const fault of ['run', 'termination', 'admission'] as const) {
      const order: string[] = [];
      const supervisor = {
        run: async () => { order.push('child'); throw new SupervisorError('deadline', 'Fixture child deadline.'); },
        verifyQuiescent: async () => { order.push('verify'); if (fault === 'termination') { throw new SupervisorError('termination-unverified', 'Fixture termination unknown.'); } },
      } as unknown as ProcessSupervisor;
      const client = new CoreClient({ coreImage: 'C:/private-fixture/core.exe', companionRoot: 'C:/private-fixture', adapter: 'fixture', supervisor, inspector: {} as PathInspector,
        admit: async () => { if (fault === 'admission') { throw new Error('Fixture admission refused.'); } } });
      await assert.rejects(client.publish('principal', false, null, Infinity, () => { order.push('terminated'); }));
      assert.deepEqual(order, fault === 'admission' ? [] : fault === 'termination' ? ['child', 'verify'] : ['child', 'verify', 'terminated']);
    }
  });
});
