import assert from 'node:assert/strict';
import test from 'node:test';

import { DataRootUnavailableError, type PathInspector } from '../../src/admission.ts';
import { initializeRuntimeMarker } from '../../src/backend/marker-bootstrap.ts';
import { RuntimeCapacityError } from '../../src/capacity.ts';
import { parseStrictJson, stringifyJson } from '../../src/json.ts';
import type { ProcessSupervisor } from '../../src/process.ts';
import { parseRuntimeRecord, type RuntimeRecord } from '../../src/runtime-records.ts';
import type { RuntimeScope } from '../../src/scope.ts';
import type { ScopeStorage, StoredDocument } from '../../src/storage.ts';

function fixture(failureAt: string | null = null, failure: Error = new Error('Fixture refusal.'), withWatcher = false) {
  const calls: string[] = [];
  const step = (name: string) => { calls.push(name); if (name === failureAt) { throw failure; } };
  const guard = { held: true };
  const prior = parseRuntimeRecord(parseStrictJson(Buffer.from(stringifyJson({ runtimeInstanceId: '1'.repeat(32), startedAt: '2026-10-09T00:00:00.0000000Z',
    cleanShutdown: true, watcher: withWatcher ? { pid: 1234, created: '1234' } : null }))));
  const previous: StoredDocument<RuntimeRecord> = { status: 'valid', sha256: 'a'.repeat(64), value: prior };
  const resources = {
    async withTransition<T>(kind: string, action: () => Promise<T>): Promise<T> { assert.equal(kind, 'runtimeMarker'); step('transition'); return action(); },
    async reserveRuntimeMarker() { step('reserve'); },
  };
  const storage = {
    async read(relative: string, profile: string, parse: typeof parseRuntimeRecord) {
      assert.equal(relative, 'runtime.json'); assert.equal(profile, 'config'); assert.equal(parse, parseRuntimeRecord); step('read'); return previous;
    },
    async write(relative: string, value: RuntimeRecord, profile: string, expected: string) {
      assert.equal(relative, 'runtime.json'); assert.equal(profile, 'config'); assert.equal(expected, previous.sha256);
      const record = parseRuntimeRecord(parseStrictJson(Buffer.from(stringifyJson(value))));
      assert.equal(record.cleanShutdown, false); assert.equal(record.watcher, null); assert.notEqual(record.runtimeInstanceId, prior.runtimeInstanceId);
      step('write'); return 'b'.repeat(64);
    },
  } as unknown as Pick<ScopeStorage, 'read' | 'write'>;
  const supervisor = { async observeJobAbsent(role: string) { assert.equal(role, 'watcher'); return true; },
    async verifyQuiescent(role: string) { assert.equal(role, 'watcher'); step('watcher'); },
    async admitStartup() { step('admit'); } } as unknown as ProcessSupervisor;
  const scope = { companionRoot: 'C:/private-marker-unit', dataRoot: 'C:/private-marker-unit/data', bindingSha256: 'c'.repeat(64) } as RuntimeScope;
  const inspector = {} as unknown as PathInspector;
  const dependencies = { scope, guard, inspector, supervisor, storage, resources };
  const cleanup = async () => { step('cleanup'); return { removed: [] as string[] }; };
  return { calls, dependencies, cleanup };
}

test('common command bootstrap relies on all-role admission when no watcher was recorded', async () => {
  // Arrange
  const f = fixture();

  // Act
  const result = await initializeRuntimeMarker(f.dependencies, f.cleanup);

  // Assert
  assert.deepEqual(f.calls, ['cleanup', 'transition', 'reserve', 'read', 'admit', 'write']);
  assert.equal(result.sha256, 'b'.repeat(64)); assert.equal(result.runtime.cleanShutdown, false);
});

test('a recorded watcher still receives orphan reconciliation before all-role admission', async () => {
  // Arrange
  const f = fixture(null, undefined, true);

  // Act
  await initializeRuntimeMarker(f.dependencies, f.cleanup);

  // Assert
  assert.deepEqual(f.calls, ['cleanup', 'transition', 'reserve', 'read', 'watcher', 'admit', 'write']);
});

for (const failureAt of ['cleanup', 'reserve', 'read', 'admit', 'write']) {
  test('common command bootstrap stops dependent work after ' + failureAt + ' refusal', async () => {
    // Arrange
    const error = failureAt === 'cleanup' ? new DataRootUnavailableError('Cleanup refusal.') : failureAt === 'reserve'
      ? new RuntimeCapacityError({ admitted: false, state: 'unavailable', dimensions: ['inventory'] }, 'runtimeMarker') : new Error('Fixture refusal.');
    const f = fixture(failureAt, error);

    // Act
    const pending = initializeRuntimeMarker(f.dependencies, f.cleanup);

    // Assert
    await assert.rejects(pending, caught => caught === error);
    const order = ['cleanup', 'transition', 'reserve', 'read', 'admit', 'write'];
    assert.deepEqual(f.calls, order.slice(0, order.indexOf(failureAt) + 1));
  });
}

test('recorded watcher reconciliation refusal leaves the old marker intact', async () => {
  // Arrange
  const error = new Error('Watcher reconciliation unavailable.');
  const f = fixture('watcher', error, true);

  // Act
  const pending = initializeRuntimeMarker(f.dependencies, f.cleanup);

  // Assert
  await assert.rejects(pending, caught => caught === error);
  assert.deepEqual(f.calls, ['cleanup', 'transition', 'reserve', 'read', 'watcher']);
});
