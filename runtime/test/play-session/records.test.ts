import assert from 'node:assert/strict';
import test from 'node:test';

import type { JsonValue } from '../../src/json.ts';
import { applyCheck, applySignOff, assignConversation, newPlaySessions, observeGame, parsePlaySessions, type PlaySessionDocument } from '../../src/play-session/records.ts';
import { sessionIndexLimit } from '../../src/session-records.ts';
import { at, gameProcess, identity } from '../support/play-session.ts';

const game = gameProcess(1);
const empty = newPlaySessions(at(0));
const context = (question = false) => { let minted = 10; return { question, lastSeenAt: at(5), at: at(9), mint: () => identity(++minted) }; };
const active: PlaySessionDocument = { ...empty, state: { kind: 'active', playSessionId: identity(1), process: game, startedAt: at(1) } };
const signedOff: PlaySessionDocument = { ...empty, state: { kind: 'signedOff', process: game } };
const running = (process = game) => ({ kind: 'running', process }) as const;
const reparsed = (document: PlaySessionDocument): PlaySessionDocument => parsePlaySessions(JSON.parse(JSON.stringify(document)) as JsonValue);

test('a check changes the state only when the game started, exited or was replaced', () => {
  // Arrange
  const other = gameProcess(1, 999);
  const cases = [
    { name: 'no play session, no game', document: empty, observation: { kind: 'notRunning' }, question: false, state: 'none', ends: 0, same: true },
    { name: 'no play session, game', document: empty, observation: running(), question: false, state: 'active', ends: 0, same: false },
    { name: 'active, same process', document: active, observation: running(), question: true, state: 'active', ends: 0, same: true },
    { name: 'active, no game', document: active, observation: { kind: 'notRunning' }, question: false, state: 'none', ends: 1, same: false },
    { name: 'active, reused process number', document: active, observation: running(other), question: false, state: 'active', ends: 1, same: false },
    { name: 'signed off, same process at an interval', document: signedOff, observation: running(), question: false, state: 'signedOff', ends: 0, same: true },
    { name: 'signed off, same process at a question', document: signedOff, observation: running(), question: true, state: 'active', ends: 0, same: false },
    { name: 'signed off, another process', document: signedOff, observation: running(other), question: false, state: 'active', ends: 0, same: false },
    { name: 'signed off, no game', document: signedOff, observation: { kind: 'notRunning' }, question: false, state: 'none', ends: 0, same: false },
  ] as const;

  for (const { name, document, observation, question, state, ends, same } of cases) {
    // Act
    const next = applyCheck(document, observation, context(question));

    // Assert
    assert.equal(next.state.kind, state, name);
    assert.equal(next.ends.length, ends, name);
    assert.equal(next === document, same, name);
    assert.deepEqual(reparsed(next), next, name);
  }
});

test('an end names its play session, its cause and when the game was last seen', () => {
  // Act
  const exited = applyCheck(active, { kind: 'notRunning' }, context());
  const closed = applySignOff(active, context());

  // Assert
  const end = { sessionCloseId: identity(11), playSessionId: identity(1), process: game, startedAt: at(1), endedAt: at(9), lastSeenAt: at(5) };
  assert.deepEqual(exited.ends, [{ ...end, cause: 'processExit' }]);
  assert.deepEqual(closed.ends, [{ ...end, cause: 'signOff' }]);
  assert.deepEqual(closed.state, { kind: 'signedOff', process: game });
  assert.equal(applySignOff(closed, context()), closed);
  assert.equal(applySignOff(empty, context()), empty);
});

test('several processes are the game only when the saved state names one of them', () => {
  // Arrange
  const processes = [gameProcess(2), game];

  // Act and assert
  assert.equal(observeGame(processes, empty.state), null);
  assert.deepEqual(observeGame(processes, active.state), running());
  assert.deepEqual(observeGame(processes, signedOff.state), running());
  assert.equal(observeGame([gameProcess(2), gameProcess(3)], active.state), null);
  assert.deepEqual(observeGame([], active.state), { kind: 'notRunning' });
});

test('the latest conversations are kept, one entry each', () => {
  // Arrange
  const entry = (number: number, playSessionId: string | null = identity(1)) => ({ providerId: 'fake', providerSessionId: `session-${number}`, playSessionId });
  let document = empty;

  // Act
  for (let number = 0; number <= sessionIndexLimit; number += 1) { document = assignConversation(document, entry(number)); }
  const moved = assignConversation(document, entry(1, null));

  // Assert
  assert.equal(document.conversations.length, sessionIndexLimit);
  assert.deepEqual(document.conversations[0], entry(1));
  assert.equal(assignConversation(document, entry(sessionIndexLimit)), document);
  assert.equal(moved.conversations.length, sessionIndexLimit);
  assert.deepEqual(moved.conversations.at(-1), entry(1, null));
  assert.deepEqual(reparsed(moved), moved);
});

test('a document that contradicts itself is refused', () => {
  // Arrange
  const ended = applyCheck(active, { kind: 'notRunning' }, context());
  const conversation = { providerId: 'fake', providerSessionId: 'one', playSessionId: null };
  const damaged: readonly unknown[] = [
    { ...ended, state: active.state },
    { ...ended, ends: [...ended.ends, { ...ended.ends[0], sessionCloseId: identity(12) }] },
    { ...ended, conversations: [conversation, conversation] },
    { ...ended, playSessionVersion: 2 },
    { ...ended, extra: true },
    { ...active, state: { ...active.state, process: { pid: 0, created: '1' } } },
  ];

  // Act and assert
  assert.deepEqual(reparsed(ended), ended);
  for (const document of damaged) { assert.throws(() => reparsed(document as PlaySessionDocument), JSON.stringify(document)); }
});
