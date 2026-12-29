import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { boundedListing, listGameProcesses, readGameProcessName, runtimeManifestName } from '../../src/play-session/game-process.ts';
import type { GameProcess } from '../../src/play-session/records.ts';
import { deferred } from '../client/support.ts';
import { companionFixture } from '../support/companion.ts';

const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

test('the Disco Elysium adapter names the process of the game', async () => {
  assert.equal(await readGameProcessName(repository, 'disco_elysium'), 'disco');
});

test('a missing manifest and an invalid one are different faults', async () => {
  const { root, close } = await companionFixture();
  try {
    // Arrange
    const folder = path.join(root, 'adapters', 'fixture');
    await fs.mkdir(folder, { recursive: true });
    const valid = { runtimeManifestVersion: 1, gameProcessName: 'game' };
    const invalid = ['{', JSON.stringify({ ...valid, runtimeManifestVersion: 2 }), JSON.stringify({ ...valid, extra: 1 }),
      ...['', 'game.exe', 'folder/game', 7].map(gameProcessName => JSON.stringify({ ...valid, gameProcessName }))];

    // Act and assert
    await assert.rejects(readGameProcessName(root, 'fixture'), { name: 'GameManifestError', fault: 'manifestMissing' });
    for (const text of invalid) {
      await fs.writeFile(path.join(folder, runtimeManifestName), text);
      await assert.rejects(readGameProcessName(root, 'fixture'), { name: 'GameManifestError', fault: 'manifestInvalid' }, text);
    }
    await fs.writeFile(path.join(folder, runtimeManifestName), JSON.stringify(valid));
    assert.equal(await readGameProcessName(root, 'fixture'), 'game');
  } finally { await close(); }
});

test('a listing that the helper did not write correctly is a failed check', async () => {
  // Arrange
  const requests: unknown[] = [];
  const answer = (reply: unknown) => ({ native: async (...request: readonly unknown[]) => { requests.push(request.slice(0, 2)); return reply; } }) as unknown as Parameters<typeof listGameProcesses>[0];
  const process = { pid: 7, created: '134000000000000000' };

  // Act and assert
  assert.deepEqual(await listGameProcesses(answer({ processes: [process] }), 'game'), [process]);
  assert.deepEqual(requests, [['namedProcesses', { program: 'game.exe' }]]);
  for (const reply of [{}, { processes: null }, { processes: [{ pid: 7 }] }, { processes: [process, process] }]) {
    await assert.rejects(listGameProcesses(answer(reply), 'game'), JSON.stringify(reply));
  }
});

test('a slow listing fails its check, and the next listing starts only after it', async () => {
  // Arrange
  const process = { pid: 7, created: '134000000000000000' };
  const slow = deferred<readonly GameProcess[]>();
  let started = 0;
  const list = boundedListing(() => { started += 1; return started === 1 ? slow.promise : Promise.resolve([process]); }, 20);

  // Act and assert: two checks give up while the first request is still open, and only one request exists.
  await assert.rejects(list(), /took too long/);
  await assert.rejects(list(), /took too long/);
  assert.equal(started, 1);
  slow.resolve([]);
  assert.deepEqual(await list(), [process]);
  assert.equal(started, 2);
});
