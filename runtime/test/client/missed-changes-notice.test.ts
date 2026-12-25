import assert from 'node:assert/strict';
import test from 'node:test';

import type { ProviderOutcome } from '../../src/provider.ts';
import { withChat, type DeliveredBlock } from '../support/chat.ts';
import { companionFixture } from '../support/companion.ts';
import { writeStubSave } from '../support/stub-adapter.ts';

const answered: ProviderOutcome = { kind: 'completed', text: 'Fixture answer.' };
const failed: ProviderOutcome = { kind: 'failed', code: 'providerError', retryable: true };
const reading = ({ possibleMissedChanges, events, state }: DeliveredBlock) => ({ possibleMissedChanges, events: events.length, clues: state?.extra.case.clues });

test('a resumed session is told that it may have missed changes until one of its turns is acknowledged', { timeout: 300000 }, async () => {
  const fixture = await companionFixture('runtime-owned');
  const { root } = fixture;
  const unmarked = (clues: number, events = 0) => ({ possibleMissedChanges: undefined, events, clues });
  const marked = { possibleMissedChanges: true, events: 0, clues: 2 };
  try {
    // Arrange: session A takes a turn, and another one after its provider process was replaced.
    const sessionA = await withChat(root, async chat => {
      assert.equal((await chat.turn(answered)).possibleMissedChanges, undefined);
      await chat.reconnect();
      assert.deepEqual(reading(await chat.turn(answered)), unmarked(1), 'An ordinary reconnect misses nothing.');

      return chat.sessionId;
    });

    // Act and assert: session A misses nothing until session B alone receives a change. A failed turn keeps the mark.
    await withChat(root, async chat => {
      const sessionB = chat.sessionId;
      assert.notEqual(sessionB, sessionA);
      await chat.resume(sessionA);
      assert.deepEqual(reading(await chat.turn(answered)), unmarked(1), 'Nothing changed while session A was away.');
      await chat.resume(sessionB);
      await writeStubSave(root, 'b', 4, 2);
      assert.deepEqual(reading(await chat.turn(answered)), unmarked(2, 1));
      await chat.resume(sessionA);
      assert.deepEqual(reading(await chat.turn(failed)), marked);
    });

    // A restart keeps the mark, and an answered turn ends it.
    await withChat(root, async chat => {
      await chat.resume(sessionA);
      assert.deepEqual(reading(await chat.turn(answered)), marked);
      assert.equal((await chat.turn(answered)).possibleMissedChanges, undefined);
    });
  } finally { await fixture.close(); }
});
