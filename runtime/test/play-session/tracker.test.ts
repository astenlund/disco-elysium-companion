import assert from 'node:assert/strict';
import test from 'node:test';

import { GameManifestError } from '../../src/play-session/game-process.ts';
import { deferred, flush, until } from '../client/support.ts';
import { at, gameProcess, MemoryPlaySessions, StandInGame } from '../support/play-session.ts';

const first = { providerId: 'fake', providerSessionId: 'first' };
const second = { providerId: 'fake', providerSessionId: 'second' };

test('a play session starts with the game, keeps its identity and ends once', async () => {
  // Arrange
  const game = new StandInGame();
  await game.tracker.check();

  // Act
  await game.becomes(gameProcess(1));
  const started = game.tracker.status;
  await game.tracker.ask(() => null);
  const kept = game.tracker.status;
  await game.becomes();
  await game.tracker.check();

  // Assert
  assert.ok(started.playSessionId);
  assert.deepEqual(kept, started);
  assert.equal(game.tracker.status.playSessionId, null);
  assert.deepEqual(game.storage.document?.ends.map(end => [end.playSessionId, end.cause]), [[started.playSessionId, 'processExit']]);
  assert.ok(game.storage.document?.ends[0]?.lastSeenAt);
  assert.equal(game.storage.writes, 2);
  assert.equal(game.changes, 3);
});

test('a restarted runtime continues with the same process and closes a play session whose game is gone', async () => {
  // Arrange
  const before = new StandInGame();
  await before.becomes(gameProcess(1));
  const { playSessionId } = before.tracker.status;

  // Act
  const restarted = new StandInGame(before.storage);
  await restarted.becomes(gameProcess(1));
  const continued = restarted.tracker.status.playSessionId;
  const replaced = new StandInGame(before.storage);
  await replaced.becomes(gameProcess(1, 999));

  // Assert
  assert.equal(continued, playSessionId);
  assert.notEqual(replaced.tracker.status.playSessionId, playSessionId);
  assert.ok(replaced.tracker.status.playSessionId);
  // The chat that noticed the end never saw that process, so it does not know when the game exited.
  assert.deepEqual(before.storage.document?.ends.map(end => [end.playSessionId, end.lastSeenAt]), [[playSessionId, null]]);
});

test('a sign-off ends the play session, and only the next question starts another one', async () => {
  // Arrange
  const game = new StandInGame();
  await game.becomes(gameProcess(1));
  const { playSessionId } = game.tracker.status;

  // Act
  const results = [await game.tracker.signOff(), await game.tracker.signOff()];
  await game.tracker.check();
  const afterInterval = game.tracker.status.playSessionId;
  await game.tracker.ask(() => null);

  // Assert
  assert.deepEqual(results, ['ended', 'noneActive']);
  assert.equal(afterInterval, null);
  assert.ok(game.tracker.status.playSessionId);
  assert.notEqual(game.tracker.status.playSessionId, playSessionId);
  assert.deepEqual(game.storage.document?.ends.map(end => end.cause), ['signOff']);
});

test('a sign-off ends the play session also when the check fails', async () => {
  // Arrange
  const game = new StandInGame();
  await game.becomes(gameProcess(1));
  game.failure = new Error('The helper did not answer.');

  // Act
  const result = await game.tracker.signOff();

  // Assert
  assert.equal(result, 'ended');
  assert.deepEqual(game.storage.document?.ends.map(end => end.cause), ['signOff']);
  assert.equal(game.tracker.status.fault, 'checkFailed');
});

test('a crash before or after the write leaves exactly one end', async () => {
  for (const refuseWrites of ['before', 'after'] as const) {
    // Arrange: the runtime that notices the end stops at the write.
    const crashed = new StandInGame();
    await crashed.becomes(gameProcess(1));
    const { playSessionId } = crashed.tracker.status;
    crashed.storage.refuseWrites = refuseWrites;
    await crashed.becomes();
    crashed.storage.refuseWrites = 'never';

    // Act
    const restarted = new StandInGame(crashed.storage);
    await restarted.tracker.check();
    await restarted.tracker.check();

    // Assert
    assert.deepEqual(crashed.storage.document?.ends.map(end => end.playSessionId), [playSessionId], refuseWrites);
    assert.equal(restarted.tracker.status.playSessionId, null);
  }
});

test('a check that fails changes nothing and shows the fault until a check succeeds', async () => {
  // Arrange
  const game = new StandInGame();
  await game.becomes(gameProcess(1));
  const { status } = game.tracker;
  const failures = [[new Error('The helper did not answer.'), 'checkFailed'], [new GameManifestError('manifestMissing'), 'manifestMissing'], [new GameManifestError('manifestInvalid'), 'manifestInvalid']] as const;

  for (const [failure, fault] of failures) {
    // Act
    game.failure = failure;
    await game.becomes();

    // Assert
    assert.deepEqual(game.tracker.status, { ...status, fault });
  }
  game.failure = null;
  await game.becomes(gameProcess(2), gameProcess(3));
  assert.deepEqual(game.tracker.status, { ...status, fault: 'severalProcesses' });
  await game.becomes(gameProcess(1));
  assert.deepEqual(game.tracker.status, status);
  assert.equal(game.storage.writes, 1);
});

test('checks run one at a time, so an older result never follows a newer one', async () => {
  // Arrange: the first check has listed no game and is slow, and the game starts before the second check.
  const game = new StandInGame();
  const slow = deferred<void>();
  game.wait = slow.promise;
  const older = game.tracker.check();
  await until(() => game.checks === 1);
  game.processes = [gameProcess(1)];
  game.wait = null;

  // Act
  const newer = game.tracker.ask(() => null);
  await flush();
  const startedEarly = game.checks;
  slow.resolve();
  await Promise.all([older, newer]);

  // Assert
  assert.equal(startedEarly, 1);
  assert.ok(game.tracker.status.playSessionId);
  assert.deepEqual(game.storage.document?.ends, []);
});

test('interval checks notice the game until the tracker stops', async () => {
  // Arrange
  const game = new StandInGame(new MemoryPlaySessions(), 5);
  const changed = deferred<void>();

  // Act
  await game.tracker.start();
  game.onChanged = () => changed.resolve();
  game.processes = [gameProcess(1)];
  await changed.promise;
  await game.tracker.stop();
  const { checks } = game;
  await new Promise(resolve => setTimeout(resolve, 50));

  // Assert
  assert.ok(game.tracker.status.playSessionId);
  assert.equal(game.checks, checks);
  assert.deepEqual(game.storage.document?.ends, []);
});

test('a refused write changes nothing, and the next check tries again', async () => {
  // Arrange
  const game = new StandInGame();
  await game.becomes(gameProcess(1));
  const { status } = game.tracker;

  // Act
  game.storage.refuseWrites = 'before';
  const refused = await game.tracker.signOff();
  const during = game.tracker.status;
  game.storage.refuseWrites = 'never';
  await game.becomes();

  // Assert
  assert.equal(refused, 'notSaved');
  assert.deepEqual(during, { ...status, fault: 'documentUnavailable' });
  assert.deepEqual(game.tracker.status, { playSessionId: null, startedAt: null, fault: null });
  assert.equal(game.storage.document?.ends.length, 1);
});

test('a sign-off that could not be saved is tried again until it is saved', async () => {
  const cases = [
    { name: 'the game runs on', processes: [gameProcess(1)], failure: null, state: 'signedOff' },
    { name: 'the game has exited', processes: [], failure: null, state: 'none' },
    { name: 'the check fails', processes: [gameProcess(1)], failure: new Error('The helper did not answer.'), state: 'signedOff' },
  ];
  for (const { name, processes, failure, state } of cases) {
    // Arrange
    const game = new StandInGame();
    await game.becomes(gameProcess(1));
    const { playSessionId } = game.tracker.status;
    game.storage.refuseWrites = 'before';
    assert.equal(await game.tracker.signOff(), 'notSaved', name);
    await game.tracker.check();
    assert.equal(game.tracker.status.fault, 'documentUnavailable', name);

    // Act
    game.storage.refuseWrites = 'never';
    game.failure = failure;
    await game.becomes(...processes);
    const saved = game.storage.document?.ends.length;
    game.failure = null;
    await game.tracker.check();

    // Assert
    assert.equal(saved, 1, name);
    assert.deepEqual(game.storage.document?.ends.map(end => [end.playSessionId, end.cause]), [[playSessionId, 'signOff']], name);
    assert.equal(game.storage.document?.state.kind, state, name);
    assert.equal(game.tracker.status.fault, null, name);
  }
});

test('a sign-off after an exit that could not be saved keeps the cause of the exit', async () => {
  const cases = [
    { name: 'the game has exited', processes: [], causes: ['processExit'], state: 'none' },
    { name: 'the game was started again', processes: [gameProcess(2)], causes: ['processExit', 'signOff'], state: 'signedOff' },
  ];
  for (const { name, processes, causes, state } of cases) {
    // Arrange
    const game = new StandInGame();
    await game.becomes(gameProcess(1));
    game.processes = processes;

    // Act: the check of the sign-off finds the change, but only a later check can save it.
    game.storage.refuseWrites = 'once';
    const result = await game.tracker.signOff();
    const ends = game.storage.document?.ends.length;
    await game.tracker.check();

    // Assert
    assert.equal(result, 'notSaved', name);
    assert.equal(ends, 0, name);
    assert.deepEqual(game.storage.document?.ends.map(end => end.cause), causes, name);
    assert.equal(game.storage.document?.state.kind, state, name);
  }
});

test('a sign-off stays owed through later sign-offs and failed checks', async () => {
  const failed = new Error('The helper did not answer.');
  const [a, b] = [gameProcess(1), gameProcess(2)];
  const cases = [
    { name: 'a second sign-off cannot check the restarted game', steps: [['signOff', [b], null], ['signOff', [b], failed]], end: [b], causes: ['processExit', 'signOff'], state: 'signedOff' },
    { name: 'the first sign-off cannot check the restarted game', steps: [['check', [b], null], ['signOff', [b], failed]], end: [b], causes: ['processExit', 'signOff'], state: 'signedOff' },
    { name: 'the game exits between two sign-offs', steps: [['signOff', [a], null], ['signOff', [], null]], end: [], causes: ['signOff'], state: 'none' },
    { name: 'the game restarts between two sign-offs', steps: [['signOff', [a], null], ['signOff', [b], null]], end: [b], causes: ['signOff', 'signOff'], state: 'signedOff' },
  ] as const;
  for (const { name, steps, end, causes, state } of cases) {
    // Arrange
    const game = new StandInGame();
    await game.becomes(a);
    game.storage.refuseWrites = 'before';
    for (const [act, processes, failure] of steps) {
      game.processes = processes;
      game.failure = failure;
      if (act === 'signOff') { assert.equal(await game.tracker.signOff(), 'notSaved', name); } else { await game.tracker.check(); }
    }

    // Act
    game.failure = null;
    game.storage.refuseWrites = 'never';
    await game.becomes(...end);

    // Assert
    assert.deepEqual(game.storage.document?.ends.map(item => item.cause), causes, name);
    assert.equal(game.storage.document?.state.kind, state, name);
    assert.equal(game.tracker.status.fault, null, name);
  }
});

test('a question after a failed check belongs to the restarted game that an earlier check could not save', async () => {
  // Arrange
  const game = new StandInGame();
  await game.becomes(gameProcess(1));
  game.storage.refuseWrites = 'before';
  await game.becomes(gameProcess(2));
  game.failure = new Error('The helper did not answer.');

  // Act
  await game.asks(first);
  game.failure = null;
  game.storage.refuseWrites = 'never';
  await game.tracker.check();

  // Assert
  const { playSessionId } = game.tracker.status;
  assert.ok(playSessionId);
  assert.deepEqual(game.storage.document?.conversations, [{ ...first, playSessionId }]);
});

test('an end that is saved late keeps the time at which the chat last saw the game run', async () => {
  for (const later of [[], [gameProcess(2)]]) {
    // Arrange
    const game = new StandInGame();
    await game.becomes(gameProcess(1));
    const { startedAt } = game.tracker.status;
    game.storage.refuseWrites = 'once';
    await game.becomes(...later);
    assert.equal(game.storage.document?.ends.length, 0);

    // Act
    await game.tracker.check();

    // Assert: the only check that saw the game run is the one that started the play session.
    assert.deepEqual(game.storage.document?.ends.map(end => end.lastSeenAt), [startedAt]);
  }
});

test('a second sign-off and a question both settle a sign-off that could not be saved', async () => {
  for (const act of ['signOff', 'question', 'questionWithFailedCheck'] as const) {
    // Arrange
    const game = new StandInGame();
    await game.becomes(gameProcess(1));
    const { playSessionId } = game.tracker.status;
    game.storage.refuseWrites = 'before';
    assert.equal(await game.tracker.signOff(), 'notSaved', act);
    if (act !== 'questionWithFailedCheck') { game.storage.refuseWrites = 'never'; }

    // Act
    if (act === 'signOff') { assert.equal(await game.tracker.signOff(), 'ended', act); }
    else {
      if (act === 'questionWithFailedCheck') { game.failure = new Error('The helper did not answer.'); }
      await game.asks(first);
      game.failure = null;
      game.storage.refuseWrites = 'never';
      await game.tracker.check();
    }

    // Assert: the question comes after the sign-off, so it belongs to the play session that it started.
    const { ends, conversations } = game.storage.document!;
    const current = game.tracker.status.playSessionId;
    assert.deepEqual(ends.map(end => [end.playSessionId, end.cause]), [[playSessionId, 'signOff']], act);
    assert.equal(current === null, act === 'signOff', act);
    assert.deepEqual(conversations, act === 'signOff' ? [] : [{ ...first, playSessionId: current }], act);
  }
});

test('a write that failed after it replaced the document counts as saved', async () => {
  // Arrange
  const game = new StandInGame();
  await game.becomes(gameProcess(1));

  // Act
  game.storage.refuseWrites = 'after';
  const result = await game.tracker.signOff();
  game.storage.refuseWrites = 'never';
  await game.becomes();

  // Assert
  assert.equal(result, 'ended');
  assert.equal(game.tracker.status.fault, null);
  assert.equal(game.storage.document?.ends.length, 1);
});

test('an end is saved once although neither its write nor the next read reported success', async () => {
  // Arrange
  const game = new StandInGame();
  await game.becomes(gameProcess(1));

  // Act: the write replaces the document and fails, and the document cannot be read right after it.
  game.storage.refuseWrites = 'after';
  game.storage.unreadable = true;
  await game.becomes();
  const fault = game.tracker.status.fault;
  game.storage.refuseWrites = 'never';
  game.storage.unreadable = false;
  await game.becomes();
  await game.becomes(gameProcess(2));

  // Assert
  assert.equal(fault, 'documentUnavailable');
  assert.equal(game.tracker.status.fault, null);
  assert.equal(game.storage.document?.ends.length, 1);
  assert.deepEqual(game.storage.document?.state.kind, 'active');
});

test('a damaged or unreadable document is left alone and shown', async () => {
  // Arrange
  const damaged = new StandInGame();
  damaged.storage.damaged = true;
  const unreadable = new StandInGame();
  unreadable.storage.unreadable = true;

  // Act
  await damaged.becomes(gameProcess(1));
  await damaged.asks(first);
  const signOff = await damaged.tracker.signOff();
  await unreadable.becomes(gameProcess(1));
  const { fault } = unreadable.tracker.status;
  unreadable.storage.unreadable = false;
  await unreadable.tracker.check();

  // Assert
  assert.deepEqual(damaged.tracker.status, { playSessionId: null, startedAt: null, fault: 'documentDamaged' });
  assert.equal(signOff, 'notSaved');
  assert.equal(damaged.storage.writes, 0);
  assert.equal(fault, 'documentUnavailable');
  assert.ok(unreadable.tracker.status.playSessionId);
  assert.equal(unreadable.tracker.status.fault, null);
});

test('a conversation belongs to the play session of its latest question', async () => {
  // Arrange
  const game = new StandInGame();
  await game.tracker.check();

  // Act: one conversation begins before the game, the other one gets its question while the game runs.
  await game.asks(first);
  await game.becomes(gameProcess(1));
  const beforeTheGame = game.tracker.belongsToEarlier(first);
  await game.asks(second);
  const current = game.tracker.belongsToEarlier(second);
  await game.becomes();
  const closed = game.tracker.belongsToEarlier(second);
  await game.asks(second);
  await game.becomes(gameProcess(2));

  // Assert
  assert.deepEqual([beforeTheGame, current, closed], [false, false, false]);
  assert.equal(game.tracker.belongsToEarlier(first), false);
  assert.equal(game.tracker.belongsToEarlier(second), true);
});

test('an unsaved conversation counts at once, and a later check saves it', async () => {
  // Arrange
  const game = new StandInGame();
  await game.becomes(gameProcess(1));
  const { playSessionId } = game.tracker.status;

  // Act
  game.storage.refuseWrites = 'before';
  await game.asks(first);
  const { fault } = game.tracker.status;
  game.storage.refuseWrites = 'never';
  await game.tracker.check();
  await game.becomes(gameProcess(2));

  // Assert
  assert.equal(fault, 'documentUnavailable');
  assert.deepEqual(game.storage.document?.conversations, [{ ...first, playSessionId }]);
  assert.equal(game.tracker.belongsToEarlier(first), true);
});

test('a question belongs to no play session when the check saw the game exit but the end could not be saved', async () => {
  // Arrange
  const game = new StandInGame();
  await game.becomes(gameProcess(1));
  await game.asks(first);
  game.storage.refuseWrites = 'before';
  game.processes = [];

  // Act: both conversations get a question while the game is closed.
  await game.asks(second);
  await game.asks(first);
  game.storage.refuseWrites = 'never';
  await game.becomes(gameProcess(2));

  // Assert
  assert.equal(game.tracker.belongsToEarlier(second), false);
  assert.equal(game.tracker.belongsToEarlier(first), true);
  assert.equal(game.storage.document?.ends.length, 1);
});

test('a question whose check failed is decided by the next check that succeeds', async () => {
  const cases = [
    { name: 'the game ran on', next: [gameProcess(1)], earlier: true },
    { name: 'the game had exited', next: [], earlier: false },
    { name: 'another process runs', next: [gameProcess(3)], earlier: false },
  ];
  for (const { name, next, earlier } of cases) {
    // Arrange
    const game = new StandInGame();
    await game.becomes(gameProcess(1));
    game.failure = new Error('The helper did not answer.');

    // Act
    await game.asks(first);
    game.failure = null;
    await game.becomes(...next);
    await game.becomes(gameProcess(2));

    // Assert
    assert.equal(game.tracker.belongsToEarlier(first), earlier, name);
  }
});

test('a question during a failed check still counts when the player signs off before a check succeeds', async () => {
  // Arrange
  const game = new StandInGame();
  await game.becomes(gameProcess(1));
  const { playSessionId } = game.tracker.status;
  game.failure = new Error('The helper did not answer.');
  await game.asks(first);

  // Act
  await game.tracker.signOff();
  game.failure = null;
  await game.tracker.check();

  // Assert
  assert.deepEqual(game.storage.document?.conversations, [{ ...first, playSessionId }]);
});

test('a question after a sign-off starts a play session at the next check that succeeds', async () => {
  for (const problem of ['check', 'write'] as const) {
    // Arrange: the first conversation belongs to the play session that the player ended.
    const game = new StandInGame();
    await game.becomes(gameProcess(1));
    await game.asks(first);
    await game.tracker.signOff();
    const ended = game.storage.document?.ends[0]?.playSessionId;
    if (problem === 'check') { game.failure = new Error('The helper did not answer.'); } else { game.storage.refuseWrites = 'before'; }

    // Act
    await game.asks(first);
    await game.asks(second);
    const during = game.tracker.status.playSessionId;
    game.failure = null;
    game.storage.refuseWrites = 'never';
    await game.tracker.check();

    // Assert: the new conversation belongs to the new play session, and the earlier one is replaced as usual.
    const { playSessionId } = game.tracker.status;
    assert.equal(during, null, problem);
    assert.ok(playSessionId !== null && playSessionId !== ended, problem);
    assert.equal(game.tracker.belongsToEarlier(first), true, problem);
    assert.deepEqual(game.storage.document?.conversations, [{ ...first, playSessionId: ended }, { ...second, playSessionId }], problem);
  }
});

test('a question after a sign-off starts nothing when the game has exited or the player signs off again', async () => {
  for (const act of ['exit', 'signOff'] as const) {
    // Arrange
    const game = new StandInGame();
    await game.becomes(gameProcess(1));
    await game.tracker.signOff();
    game.failure = new Error('The helper did not answer.');
    await game.asks(first);

    // Act
    if (act === 'exit') { game.processes = []; } else { assert.equal(await game.tracker.signOff(), 'noneActive'); }
    game.failure = null;
    await game.tracker.check();
    await game.tracker.check();

    // Assert
    assert.equal(game.tracker.status.playSessionId, null, act);
    assert.deepEqual(game.storage.document?.conversations, [{ ...first, playSessionId: null }], act);
    assert.equal(game.storage.document?.ends.length, 1, act);
  }
});

test('a check between the check of a question and the choice of its conversation decides the question', async () => {
  for (const problem of ['check', 'write'] as const) {
    // Arrange: the question waits, because its check failed or its play session could not be saved.
    const game = new StandInGame();
    if (problem === 'check') { await game.becomes(gameProcess(1)); game.failure = new Error('The helper did not answer.'); }
    else { await game.becomes(); game.processes = [gameProcess(1)]; game.storage.refuseWrites = 'before'; }
    const question = await game.tracker.ask(() => null);
    game.failure = null;
    game.storage.refuseWrites = 'never';

    // Act: the next check still sees the game, which then exits before the conversation is known.
    await game.tracker.check();
    const { playSessionId } = game.tracker.status;
    await game.becomes();
    await game.tracker.assign(first, question);

    // Assert
    assert.ok(playSessionId, problem);
    assert.deepEqual(game.storage.document?.conversations, [{ ...first, playSessionId }], problem);
  }
});

test('a question belongs to a play session whose start could not be saved at once', async () => {
  // Arrange
  const game = new StandInGame();
  await game.tracker.check();
  game.storage.refuseWrites = 'before';
  game.processes = [gameProcess(1)];

  // Act
  await game.asks(first);
  game.storage.refuseWrites = 'never';
  await game.tracker.check();

  // Assert
  const { playSessionId } = game.tracker.status;
  assert.ok(playSessionId);
  assert.deepEqual(game.storage.document?.conversations, [{ ...first, playSessionId }]);
  assert.equal(game.tracker.belongsToEarlier(first), false);
});

test('a reopened conversation without a record counts as part of an earlier play session, unless it is older than the document', async () => {
  // Arrange
  const older = { providerId: 'fake', providerSessionId: 'older' };
  const game = new StandInGame();
  await game.tracker.check();
  await game.asks(second);

  // Act
  game.tracker.reopen({ ...first, createdAt: at(59) });
  game.tracker.reopen({ ...second, createdAt: at(59) });
  game.tracker.reopen({ ...older, createdAt: '2026-12-28T12:00:00.0000000Z' });
  await game.asks(first);
  await game.becomes(gameProcess(1));

  // Assert
  assert.equal(game.tracker.belongsToEarlier(first), true);
  assert.equal(game.tracker.belongsToEarlier(second), false);
  assert.equal(game.tracker.belongsToEarlier(older), false);
  await game.asks(first);
  assert.equal(game.tracker.belongsToEarlier(first), false);
});
