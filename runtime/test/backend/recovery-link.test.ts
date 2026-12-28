import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { handoffFor } from '../../src/backend/recovery.ts';
import type { CoreResult } from '../../src/core-client.ts';
import { Deadline } from '../../src/deadline.ts';
import { parseEventDescription, type EventDescription } from '../../src/journal-records.ts';
import type { JournalEvent, JournalTransaction } from '../../src/journal.ts';
import { parseStrictJson, stringifyJson } from '../../src/json.ts';
import { coreAttemptToken } from '../../src/operation-records.ts';
import { journalEvent } from '../support/journal-event.ts';
import { authorityModel, generation, journal, owner, repair, replayOutbox } from './authority-fixtures.ts';

const earlierAttempt = { operationId: `jr-${'9'.repeat(32)}`, attemptOrdinal: 0 };
const earlierToken = coreAttemptToken(earlierAttempt.operationId, earlierAttempt.attemptOrdinal);
const original = journalEvent(3, { adapter: 'stubgame', type: 'state.resync', coreRepairOperationId: earlierToken, attemptRef: earlierAttempt,
  acceptance: { journalId: 'journal', eventId: '3'.padStart(32, '0'), generation } });
const settled: CoreResult<'settled' | 'already-settled'> = { success: true, value: 'settled' } as CoreResult<'settled' | 'already-settled'>;
const alreadySettled: CoreResult<'settled' | 'already-settled'> = { success: true, value: 'already-settled' } as CoreResult<'settled' | 'already-settled'>;
const outOfOrder: CoreResult<'settled' | 'already-settled'> = { success: false, class: 'settlement', reason: 'settlement-out-of-order',
  consumptionState: 'none', generationTimestamp: null, warnings: [] };

/** What survives a restart: the journal events, whether the core still has the outbox record, and a count of the event rewrites. */
interface DurableState { readonly events: Map<number, JournalEvent>; outboxRecord: boolean; rewrites: number }

/** A runtime start over the durable state: an unfinished later repair retains the handoff of an earlier repair's recovery event. */
function start(durable: DurableState, interruptRewrite: Error | null = null) {
  const stored = () => journal(durable.events.size, 0);
  const model = authorityModel(undefined, stored());
  const later = repair();
  model.memory.seed(`operations/${later.operationId}.json`, repair({ plan: { ...later.plan, handoffs: [handoffFor(original)] } }));
  const source = replayOutbox(original.logicalOutboxId, 3, 0, original.recordSha256);
  const record = { ...source, metadata: { ...source.metadata, repairOperationId: earlierToken } };
  model.kernel.outbox.list = async () => durable.outboxRecord ? [record.name] : [];
  model.kernel.outbox.read = async () => record;
  const snapshot = () => ({ ...stored(), events: new Map(durable.events) });
  const store = (metadata: EventDescription): JournalEvent => {
    const event = { metadata, sha256: String(durable.rewrites + 1).padStart(64, '0') };
    durable.events.set(metadata.sequence, event);

    return event;
  };
  const unexpected = async (): Promise<never> => { throw new Error('The drain reached an acknowledgement.'); };
  const transaction: JournalTransaction = { snapshot, recoverHighWater: async () => snapshot(), acknowledge: unexpected, markSent: unexpected,
    append: async () => {
      const sequence = durable.events.size + 1;

      return store({ ...original, sequence, eventId: String(sequence).padStart(32, '0'), settlement: 'pending', acceptance: null, attemptRef: null });
    },
    rewrite: async (expected, update) => {
      if (interruptRewrite !== null) { throw interruptRewrite; }
      const current = durable.events.get(expected.metadata.sequence)!;
      assert.equal(current.sha256, expected.sha256, 'the drain rewrote an event it had not read back');
      durable.rewrites += 1;
      const { payloadBindingSha256, targetIdentitySha256, stateGeneratedAt } = current.metadata;
      const metadata = { ...update(structuredClone(current.metadata)), payloadBindingSha256, targetIdentitySha256, stateGeneratedAt };

      return store(parseEventDescription(parseStrictJson(Buffer.from(stringifyJson(metadata, 'state-event')), 'state-event')));
    } };
  model.kernel.journal.transact = (async action => action(transaction)) as typeof model.kernel.journal.transact;

  return model;
}

/** Stops a repair's drain between the append of the recovery event and the write that links it to its repair. */
async function interruptedAppend(): Promise<DurableState> {
  const durable: DurableState = { events: new Map(), outboxRecord: true, rewrites: 0 };
  const interruption = new Error('Injected stop between the append and the link.');
  const model = start(durable, interruption);
  await assert.rejects(model.kernel.drain(Deadline.after(10000), owner.operationId), error => error === interruption);
  assert.equal(durable.events.get(1)?.metadata.attemptRef, null);

  return durable;
}

describe('a recovery event that lost its link to an interrupted write', () => {
  for (const [name, owningRepair] of [['the resumed repair', owner.operationId], ['an ordinary drain during the unfinished repair', null]] as const) {
    it(`regains the link from the retained handoff before ${name} settles it`, async () => {
      // Arrange
      const durable = await interruptedAppend();
      const model = start(durable);
      const linksAtSettlement: unknown[] = [];
      model.kernel.core.settle = async () => { linksAtSettlement.push(durable.events.get(1)!.metadata.attemptRef); return settled; };

      // Act
      await model.kernel.drain(Deadline.after(10000), owningRepair);

      // Assert
      assert.deepEqual(linksAtSettlement, [earlierAttempt]);
      assert.deepEqual(durable.events.get(1)!.metadata.attemptRef, earlierAttempt);
      assert.equal(durable.events.get(1)!.metadata.settlement, 'accepted');
    });
  }

  it('regains the link when an earlier runtime settled it and the core has removed its outbox record', async () => {
    // Arrange: the earlier runtime accepted the event under the handoff's identity, and the safety generation has changed since.
    const durable = await interruptedAppend();
    const unlinked = durable.events.get(1)!;
    const acceptance = { ...original.acceptance!, generation: 'f'.repeat(32) };
    durable.events.set(1, { ...unlinked, metadata: { ...unlinked.metadata, settlement: 'accepted', acceptance } });
    durable.outboxRecord = false;
    const model = start(durable);
    const linksAtSettlement: unknown[] = [];
    model.kernel.core.settle = async () => { linksAtSettlement.push(durable.events.get(1)!.metadata.attemptRef); return alreadySettled; };

    // Act
    await model.kernel.drain(Deadline.after(10000));

    // Assert
    assert.deepEqual(linksAtSettlement, [earlierAttempt]);
    assert.deepEqual(durable.events.get(1)!.metadata.attemptRef, earlierAttempt);
  });

  it('is not rewritten again once it carries the link', async () => {
    // Arrange: the core defers settlement, so the only write a drain can make is the link.
    const durable = await interruptedAppend();
    const model = start(durable);
    model.kernel.core.settle = async () => outOfOrder;
    await model.kernel.drain(Deadline.after(10000));
    assert.equal(durable.rewrites, 1);

    // Act
    await model.kernel.drain(Deadline.after(10000));

    // Assert
    assert.equal(durable.rewrites, 1);
    assert.deepEqual(durable.events.get(1)!.metadata.attemptRef, earlierAttempt);
  });
});
