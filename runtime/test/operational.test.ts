import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { CoreWarning } from '../src/core-client.ts';
import { OperationalObservation, operationallyCurrent } from '../src/operational.ts';
import { publishReceipt } from './support/publish-receipt.ts';

const success = (warnings: readonly CoreWarning[]) => publishReceipt({ warnings });
const reaper = (detail: 'tmp' | 'state'): CoreWarning => ({ code: 'pipeline-reaper-discovery-limit-exceeded', detail });
const cleanup: CoreWarning = { code: 'pipeline-cleanup-degraded', detail: null };

describe('current operational observations', () => {
  it('retains both reaper roots through failures and cleanup-degraded success until a clean observation clears each', () => {
    const observation = new OperationalObservation();
    assert.deepEqual(observation.current, { state: 'unknown', warnings: [] });
    observation.observe(success([reaper('tmp')]));
    assert.equal(observation.current.state, 'current');
    assert.equal(operationallyCurrent(observation.current), false);
    observation.observe({ success: false, class: 'refresh', reason: 'cycle-failed', consumptionState: 'none', generationTimestamp: null, warnings: [reaper('state')] });
    assert.deepEqual(observation.current.warnings, [reaper('state'), reaper('tmp')]);
    observation.observe(success([cleanup]));
    assert.equal(observation.current.state, 'current');
    assert.equal(operationallyCurrent(observation.current), false);
    assert.equal(observation.current.warnings.length, 3);
    observation.observe(success([reaper('state')]));
    assert.deepEqual(observation.current.warnings, [reaper('state')]);
    observation.observe(success([]));
    assert.equal(operationallyCurrent(observation.current), true);
    assert.deepEqual(observation.current.warnings, []);
  });

  it('permits guidance after a success with only a cleanup warning, but not after a failure that carries it', () => {
    // Arrange
    const observation = new OperationalObservation();

    // Act
    observation.observe(success([cleanup]));
    const succeeded = observation.current;
    observation.observe({ success: false, class: 'refresh', reason: 'cycle-failed', consumptionState: 'none', generationTimestamp: null, warnings: [cleanup] });
    const failed = observation.current;

    // Assert
    assert.deepEqual(succeeded, { state: 'current', warnings: [cleanup] });
    assert.equal(operationallyCurrent(succeeded), true);
    assert.deepEqual(failed, { state: 'unknown', warnings: [cleanup] });
    assert.equal(operationallyCurrent(failed), false);
  });

  it('keeps warnings on skipped or unparseable acquisition and does not report duplicate observations as changes', () => {
    const observation = new OperationalObservation();
    observation.observe(success([reaper('tmp'), reaper('tmp')]));
    assert.equal(observation.current.warnings.length, 1);
    assert.equal(observation.unavailable(), true);
    assert.equal(observation.unavailable(), false);
    assert.deepEqual(observation.current.warnings, [reaper('tmp')]);
    assert.equal(operationallyCurrent(observation.current), false);
  });
});
