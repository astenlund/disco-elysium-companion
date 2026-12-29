import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import type { ProviderOutcome } from '../../src/provider.ts';
import { SessionHost } from '../../src/session-host.ts';
import type { HostEvent, HostSnapshot } from '../../src/session-host-contract.ts';
import { deferred, FakeBackend, FakeProvider, flush, holdMaintenance, instructionHash, until } from '../client/support.ts';
import { gameProcess, StandInGame } from '../support/play-session.ts';

async function fixture(intervalMs?: number) {
  const backend = new FakeBackend();
  const provider = new FakeProvider();
  const game = new StandInGame(undefined, intervalMs);
  const events: HostEvent[] = [];
  const reactions: ((event: HostEvent) => void)[] = [];
  const host = new SessionHost({ backend: backend.asRuntime(), provider, playSessions: game.tracker, instructionsSha256: instructionHash,
    providerTerminated: async () => {}, verifyTools: async () => {}, closeTools: async () => {}, delay: async () => {} });
  game.onChanged = () => host.playSessionChanged();
  assert.equal(await host.start(), true);
  const attached = host.attach(event => { events.push(event); for (const react of reactions) { react(event); } });
  assert.equal(attached.result, 'attached');
  await flush();
  const settled = () => until(() => !host.turnInProgress && host.status.provider.state === 'ready');

  return { backend, provider, game, events, reactions, host, settled,
    ask: async (): Promise<void> => {
      assert.equal(host.submitChat({ text: 'question', questionOverride: false }).result, 'admitted');
      await settled();
    },
    fresh: () => events.filter(event => event.type === 'notice' && event.code === 'agentSessionStarted' && event.reason === 'newPlaySession').length };
}
const outcomes = (events: readonly HostEvent[]) => events.map(event => event.type).filter(type => type === 'turn.completed' || type === 'turn.failed');

test('a conversation from before the game continues into the play session', async () => {
  // Arrange
  const { game, provider, host, ask, fresh } = await fixture();
  await ask();

  // Act
  await game.becomes(gameProcess(1));
  await ask();

  // Assert
  assert.equal(provider.sessions.length, 1);
  assert.equal(fresh(), 0);
  assert.equal(host.status.playSession?.playSessionId, game.storage.document?.conversations[0]?.playSessionId);
  await host.shutdown();
});

test('an idle conversation of an earlier play session gives way as soon as the next one starts', async () => {
  // Arrange
  const { game, provider, host, ask, fresh, events } = await fixture();
  await game.becomes(gameProcess(1));
  await ask();
  await game.becomes();
  await ask();
  assert.equal(provider.sessions.length, 1);

  // Act
  await game.becomes(gameProcess(2));
  await until(() => fresh() === 1);
  await ask();

  // Assert
  assert.equal(provider.sessions.length, 2);
  assert.equal(provider.sessions[0]?.requests.length, 2);
  assert.equal(provider.sessions[1]?.requests.length, 1);
  assert.deepEqual(outcomes(events), ['turn.completed', 'turn.completed', 'turn.completed']);
  await host.shutdown();
});

test('an answer in progress finishes in its conversation before the fresh one opens', async () => {
  // Arrange
  const { game, provider, host, ask, fresh, settled } = await fixture();
  await game.becomes(gameProcess(1));
  await ask();
  const answer = deferred<ProviderOutcome>();
  const earlier = provider.current;
  earlier.action = async () => answer.promise;
  assert.equal(host.submitChat({ text: 'slow', questionOverride: false }).result, 'admitted');
  await until(() => earlier.requests.length === 2);

  // Act
  await game.becomes(gameProcess(2));
  await flush();
  const during = { sessions: provider.sessions.length, closed: earlier.closed };
  answer.resolve({ kind: 'completed', text: 'done' });
  await until(() => fresh() === 1);
  await settled();

  // Assert
  assert.deepEqual(during, { sessions: 1, closed: false });
  assert.equal(provider.sessions.length, 2);
  assert.equal(earlier.closed, true);
  await host.shutdown();
});

test('a play session that starts with a question answers it in the fresh conversation', async () => {
  // Arrange
  const { game, provider, host, ask, fresh, events } = await fixture();
  await game.becomes(gameProcess(1));
  await ask();

  // Act
  const result = await host.endPlaySession();
  const afterEnd = host.status.playSession?.playSessionId;
  await flush();
  const sessionsAfterEnd = provider.sessions.length;
  await ask();

  // Assert
  assert.equal(result, 'ended');
  assert.equal(afterEnd, null);
  assert.equal(sessionsAfterEnd, 1);
  assert.equal(fresh(), 1);
  assert.deepEqual(provider.sessions.map(session => session.requests.length), [1, 1]);
  assert.deepEqual(outcomes(events), ['turn.completed', 'turn.completed']);
  assert.deepEqual(game.storage.document?.conversations.map(entry => entry.providerSessionId), ['session-1', 'session-2']);
  await host.shutdown();
});

test('a sign-off right after the check of a question leaves the question in the play session that it started', async () => {
  // Arrange: the player signs off as soon as the play session that starts with the question is reported.
  const { game, provider, host, ask, fresh } = await fixture();
  await ask();
  await game.becomes(gameProcess(1));
  assert.equal(await host.endPlaySession(), 'ended');
  await flush();
  let signOff: Promise<unknown> | null = null;
  game.onChanged = () => {
    host.playSessionChanged();
    if (host.status.playSession?.playSessionId != null) { signOff ??= host.endPlaySession(); }
  };

  // Act
  await ask();
  assert.equal(await signOff, 'ended');
  const { ends, conversations } = game.storage.document!;
  await game.becomes(gameProcess(2));
  await until(() => fresh() === 1);

  // Assert
  assert.equal(ends.length, 2);
  assert.deepEqual(conversations, [{ providerId: 'fake', providerSessionId: 'session-1', playSessionId: ends[1]?.playSessionId }]);
  assert.equal(provider.sessions.length, 2);
  await host.shutdown();
});

test('a question whose check failed stays in its conversation when a later check starts a play session', async () => {
  // Arrange: a compaction holds the question back between its failing check and the moment when it is sent.
  const { backend, game, provider, host, ask, fresh } = await fixture();
  await game.becomes(gameProcess(1));
  await ask();
  const answered = game.storage.document!.conversations;
  const release = holdMaintenance(host, backend, provider);
  game.failure = new Error('The helper did not answer.');

  // Act
  assert.equal(host.submitChat({ text: 'question', questionOverride: false }).result, 'admitted');
  await until(() => host.status.playSession?.fault === 'checkFailed');
  game.failure = null;
  await game.becomes(gameProcess(2));
  release();
  await until(() => fresh() === 1);

  // Assert
  assert.deepEqual(provider.sessions.map(session => session.requests.length), [2, 0]);
  assert.deepEqual(game.storage.document?.conversations, answered);
  await host.shutdown();
});

test('a play session that starts right after the check of a question replaces the conversation after the answer', async () => {
  // Arrange: a check that finds the restarted game waits behind the check of the question.
  const { game, provider, host, fresh } = await fixture();
  const checked = deferred<void>();
  game.wait = checked.promise;
  game.processes = [gameProcess(1)];
  const { checks } = game;

  // Act
  assert.equal(host.submitChat({ text: 'question', questionOverride: false }).result, 'admitted');
  await until(() => game.checks === checks + 1);
  game.wait = null;
  const restarted = game.becomes(gameProcess(2));
  checked.resolve();
  await restarted;
  await until(() => fresh() === 1);

  // Assert
  assert.deepEqual(provider.sessions.map(session => session.requests.length), [1, 0]);
  assert.equal(game.storage.document?.conversations[0]?.playSessionId, game.storage.document?.ends[0]?.playSessionId);
  await host.shutdown();
});

test('a play session that starts around the opening of a fresh conversation replaces that one after the answer', async () => {
  for (const moment of ['before it is open', 'before it is recorded'] as const) {
    // Arrange: the game restarts while a question opens its fresh conversation.
    const { game, provider, host, ask, fresh, reactions } = await fixture();
    await game.becomes(gameProcess(1));
    await ask();
    assert.equal(await host.endPlaySession(), 'ended', moment);
    const start = provider.start.bind(provider);
    if (moment === 'before it is open') {
      provider.start = async (...options) => { provider.start = start; await game.becomes(gameProcess(2)); return start(...options); };
    } else {
      let restarted: Promise<void> | null = null;
      reactions.push(event => { if (event.type === 'notice' && event.code === 'agentSessionStarted') { restarted ??= game.becomes(gameProcess(2)); } });
    }

    // Act
    assert.equal(host.submitChat({ text: 'question', questionOverride: false }).result, 'admitted', moment);
    await until(() => fresh() === 2);

    // Assert
    assert.deepEqual(provider.sessions.map(session => session.requests.length), [1, 1, 0], moment);
    await host.shutdown();
  }
});

test('a question fails when its fresh conversation cannot be opened', async () => {
  // Arrange
  const { game, provider, host, ask, events } = await fixture();
  await game.becomes(gameProcess(1));
  await ask();
  assert.equal(await host.endPlaySession(), 'ended');
  provider.failAll = true;
  const { length: starts } = provider.calls;

  // Act
  assert.equal(host.submitChat({ text: 'question', questionOverride: false }).result, 'admitted');
  await until(() => !host.turnInProgress);

  // Assert
  assert.deepEqual(outcomes(events), ['turn.completed', 'turn.failed']);
  assert.equal(host.status.provider.state, 'failed');
  await flush();
  assert.equal(provider.calls.length, starts + 1);
  assert.equal(provider.sessions[0]?.requests.length, 1);
  await host.shutdown();
});

test('a reopened conversation stays open in the play session in which the player reopens it', async () => {
  // Arrange
  const { game, provider, host, ask, fresh, backend } = await fixture();
  await game.becomes(gameProcess(1));
  await ask();
  await game.becomes(gameProcess(2));
  await until(() => fresh() === 1 && host.status.provider.state === 'ready');
  await flush();

  // Act
  assert.equal(await host.resumeAgentSession('session-1'), 'resumed');
  game.failure = new Error('The helper did not answer.');
  await game.tracker.check();
  game.failure = null;
  await game.tracker.check();
  await flush();
  await ask();

  // Assert
  assert.equal(backend.binding?.providerSessionId, 'session-1');
  assert.equal(provider.current.requests.length, 1);
  assert.equal(fresh(), 1);
  const { conversations } = game.storage.document!;
  assert.equal(conversations.at(-1)?.playSessionId, host.status.playSession?.playSessionId);
  await host.shutdown();
});

test('faults of the check and of the storage never stop a question', async () => {
  // Arrange
  const { game, provider, host, ask, events } = await fixture();
  await game.becomes(gameProcess(1));

  // Act
  game.failure = new Error('The helper did not answer.');
  await ask();
  const checkFault = host.status.playSession?.fault;
  game.failure = null;
  game.storage.refuseWrites = 'before';
  assert.equal(await host.startNewAgentSession(), 'started');
  await ask();
  const storageFault = host.status.playSession?.fault;

  // Assert
  assert.deepEqual([checkFault, storageFault], ['checkFailed', 'documentUnavailable']);
  assert.deepEqual(outcomes(events), ['turn.completed', 'turn.completed']);
  assert.equal(provider.sessions.length, 2);
  await host.shutdown();
});

test('an attached client receives the play session, and a shutdown ends the checks but not the play session', async () => {
  // Arrange
  const { game, host } = await fixture(5);
  await game.becomes(gameProcess(1));
  host.detach();

  // Act
  const attached = host.attach(() => {});
  await host.shutdown();
  const { checks } = game;
  await delay(50);

  // Assert
  assert.equal(attached.result, 'attached');
  const { snapshot } = attached as { readonly snapshot: HostSnapshot };
  assert.ok(snapshot.playSessionId);
  assert.equal(snapshot.playSessionId, game.tracker.status.playSessionId);
  assert.deepEqual(game.storage.document?.ends, []);
  assert.equal(game.checks, checks);
});
