import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import test from 'node:test';

import type { PlaySessionFault } from '../../src/play-session/tracker.ts';
import { SessionHost } from '../../src/session-host.ts';
import type { HostStatus } from '../../src/session-host-contract.ts';
import { formatSessionStart, formatStatus, runTextClient } from '../../src/text-client.ts';
import { FakeBackend, FakeProvider, instructionHash, until } from '../client/support.ts';
import { gameProcess, StandInGame } from '../support/play-session.ts';

function chat() {
  const game = new StandInGame();
  const provider = new FakeProvider();
  const host = new SessionHost({ backend: new FakeBackend().asRuntime(), provider, playSessions: game.tracker, instructionsSha256: instructionHash,
    providerTerminated: async () => {}, verifyTools: async () => {}, closeTools: async () => {}, delay: async () => {} });
  game.onChanged = () => host.playSessionChanged();

  return { game, provider, host };
}

test('/end ends the play session also while the player has a dialog open', async () => {
  // Arrange
  const { game, provider, host } = chat();
  game.processes = [gameProcess(1)];
  await host.start();
  provider.current.action = async request => {
    await request.askUser([{ question: 'Choose?', header: 'Choice', multiSelect: false, options: [{ label: 'First', description: 'one' }, { label: 'Second', description: 'two' }] }]);

    return { kind: 'completed', text: 'done' };
  };
  const input = new PassThrough();
  const output = new PassThrough();
  let rendered = '';
  output.on('data', (chunk: Buffer) => { rendered += chunk.toString('utf8'); });
  const shows = (text: string) => until(() => rendered.includes(text));

  // Act
  const running = runTextClient(host, { input, output, terminal: false });
  input.write('question\n');
  await shows('Choose?');
  input.write('/end\n');
  await shows('The play session ended.');
  const requestsAtEnd = provider.current.requests.length;
  input.write('1\n');
  await shows('done');
  input.write('/end\n');
  await shows('No play session is active.');
  input.write('/quit\n');
  await running;

  // Assert
  assert.equal(requestsAtEnd, 1);
  assert.deepEqual(game.storage.document?.ends.map(end => end.cause), ['signOff']);
});

test('the status names the play session, since when, and what is wrong', () => {
  // Arrange
  const { host } = chat();
  const show = (playSession: HostStatus['playSession']): string => formatStatus({ ...host.status, playSession });
  const faults: Readonly<Record<PlaySessionFault, RegExp>> = { manifestMissing: /has no runtime-manifest\.json/, manifestInvalid: /runtime-manifest\.json of the adapter is invalid/,
    checkFailed: /could not be checked/, severalProcesses: /several processes/, documentDamaged: /damaged/, documentUnavailable: /could not be read or written/ };

  // Act and assert
  assert.doesNotMatch(show(null), /play session/);
  assert.match(show({ playSessionId: null, startedAt: null, fault: null }), /play session: none;/);
  assert.match(show({ playSessionId: '1'.repeat(32), startedAt: '2026-12-29T12:00:00.0000000Z', fault: null }), /play session: active since 2026-12-29 [0-9:]+;/);
  for (const [fault, message] of Object.entries(faults)) { assert.match(show({ playSessionId: null, startedAt: null, fault: fault as PlaySessionFault }), message); }
});

test('the line about a new play session says how to reach the earlier conversation', () => {
  assert.match(formatSessionStart('newPlaySession') ?? '', /play session.*\/resume/);
});
