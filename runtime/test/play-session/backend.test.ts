import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { it } from 'node:test';

import { parsePlaySessions, playSessionFile, type PlaySessionDocument } from '../../src/play-session/records.ts';
import type { JsonValue } from '../../src/json.ts';
import { companionFixture } from '../support/companion.ts';
import { withChat } from '../support/chat.ts';
import { standInGame } from '../support/stand-in-game.ts';

const answer = { kind: 'completed', text: 'Answer.' } as const;

async function saved(root: string): Promise<{ readonly file: string; readonly document: PlaySessionDocument }> {
  const data = path.join(root, 'runtime-data');
  const name = (await fs.readdir(data, { recursive: true })).find(entry => path.basename(entry) === playSessionFile);
  assert.ok(name, 'The runtime saved no play session.');
  const file = path.join(data, name);

  return { file, document: parsePlaySessions(JSON.parse(await fs.readFile(file, 'utf8')) as JsonValue) };
}

it('a real process carries one play session across chats, and the model never sees it', { timeout: 600000 }, async () => {
  const fixture = await companionFixture('runtime-owned-empty');
  const game = await standInGame(fixture.root);
  try {
    // Act: the game starts during the first chat, runs on into the second one and exits before the third.
    await withChat(fixture.root, async chat => {
      await chat.turn(answer);
      assert.equal(chat.host.status.playSession?.playSessionId, null);
      await game.start();
      const block = await chat.turn(answer);
      assert.doesNotMatch(JSON.stringify(block), /play.?session/i);
    });
    const first = await saved(fixture.root);
    assert.equal(first.document.state.kind, 'active');
    const { playSessionId, process } = first.document.state as Extract<PlaySessionDocument['state'], { kind: 'active' }>;
    await withChat(fixture.root, async chat => { assert.equal(chat.host.status.playSession?.playSessionId, playSessionId); });
    const { pid } = game;
    await game.stop();
    await withChat(fixture.root, async chat => { assert.deepEqual(chat.host.status.playSession, { playSessionId: null, startedAt: null, fault: null }); });

    // Assert
    const { document } = await saved(fixture.root);
    assert.equal(process.pid, pid);
    assert.deepEqual(document.state, { kind: 'none' });
    assert.deepEqual(document.ends.map(end => [end.playSessionId, end.cause, end.process, end.lastSeenAt]), [[playSessionId, 'processExit', process, null]]);
  } finally { await game.stop(); await fixture.close(); }
});

it('a sign-off survives a restart, and a new process starts a new play session', { timeout: 600000 }, async () => {
  const fixture = await companionFixture('runtime-owned-empty');
  const game = await standInGame(fixture.root);
  try {
    // Arrange
    await game.start();

    // Act
    const signedOff = await withChat(fixture.root, async chat => {
      const { playSessionId } = chat.host.status.playSession!;
      assert.equal(await chat.host.endPlaySession(), 'ended');

      return playSessionId;
    });
    const afterRestart = await withChat(fixture.root, async chat => chat.host.status.playSession?.playSessionId);
    await game.stop();
    await game.start();
    const replaced = await withChat(fixture.root, async chat => chat.host.status.playSession?.playSessionId);

    // Assert
    assert.ok(signedOff);
    assert.equal(afterRestart, null);
    assert.ok(replaced);
    assert.notEqual(replaced, signedOff);
    assert.deepEqual((await saved(fixture.root)).document.ends.map(end => [end.playSessionId, end.cause]), [[signedOff, 'signOff']]);
  } finally { await game.stop(); await fixture.close(); }
});

it('a damaged document stays as it is, and the chat still answers', { timeout: 600000 }, async () => {
  const fixture = await companionFixture('runtime-owned-empty');
  const game = await standInGame(fixture.root);
  try {
    // Arrange
    await game.start();
    await withChat(fixture.root, async chat => { await chat.turn(answer); });
    const { file } = await saved(fixture.root);
    await fs.writeFile(file, '{"playSessionVersion":1}');

    // Act
    const status = await withChat(fixture.root, async chat => { await chat.turn(answer); return chat.host.status.playSession; });

    // Assert
    assert.deepEqual(status, { playSessionId: null, startedAt: null, fault: 'documentDamaged' });
    assert.equal(await fs.readFile(file, 'utf8'), '{"playSessionVersion":1}');
  } finally { await game.stop(); await fixture.close(); }
});
