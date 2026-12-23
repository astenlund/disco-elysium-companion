import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { companionFixture } from '../support/companion.ts';
import { testChildEnvironment } from '../support/contained-environment.ts';
import { testNativeImages } from '../support/native-helper.ts';
import { plantOrphanWatcher, type OrphanWatcher } from '../support/orphan-watcher.ts';
import { releaseAll } from '../support/release.ts';
import { openSyntheticChat, startAndStopSyntheticChat, type SyntheticChat } from '../support/synthetic-chat.ts';

const openChild = fileURLToPath(new URL('../backend/fixtures/open-backend-child.ts', import.meta.url));

async function openInChild(companionRoot: string): Promise<unknown> {
  const child = spawn(process.execPath, [openChild, companionRoot], { windowsHide: true, shell: false, env: testChildEnvironment(), stdio: ['ignore', 'pipe', 'ignore'] });
  let output = '';
  child.stdout.on('data', (chunk: Buffer) => { output += chunk.toString('utf8'); });
  await new Promise<void>((resolve, reject) => { child.once('close', () => resolve()); child.once('error', reject); });

  return JSON.parse(output);
}

describe('operator recovery from a content-invalid runtime marker', () => {
  it('refuses without writing, still refuses a live watcher job once moved aside, then starts as an unclean shutdown', { timeout: 600000 }, async () => {
    // Arrange: a first start shuts down cleanly, so an unclean reading afterward can only come from the marker's absence.
    const fixture = await companionFixture('runtime-owned');
    let orphan: OrphanWatcher | null = null;
    let second: SyntheticChat | null = null;
    try {
      const images = await testNativeImages();
      const { watcherJob, marker } = await startAndStopSyntheticChat(fixture.root, images);
      const invalid = '{"runtimeInstanceId":"not a marker"}';
      await fs.writeFile(marker, invalid);

      // Act and assert: the content-invalid marker refuses the start and survives it.
      assert.deepEqual(await openInChild(fixture.root), { opened: false, code: 'dataRootUnavailable' });
      assert.equal(await fs.readFile(marker, 'utf8'), invalid);

      // Act and assert: the operator moves it out of the scope; a live watcher job, which no marker now names, still refuses.
      const evidence = path.join(fixture.root, 'runtime.json.invalid');
      await fs.rename(marker, evidence);
      orphan = await plantOrphanWatcher(fixture.root, watcherJob);
      assert.deepEqual(await openInChild(fixture.root), { opened: false, code: 'dataRootUnavailable' });
      await assert.rejects(fs.access(marker));

      // Act: the operator resolves the job and starts again.
      orphan.kill();
      await orphan.closed;
      orphan = null;
      second = await openSyntheticChat(fixture.root, images);

      // Assert: the start publishes a fresh marker, reads the prior shutdown as unclean and leaves the evidence alone.
      assert.equal(second.backend.status.previousShutdownClean, false);
      assert.equal((JSON.parse(await fs.readFile(marker, 'utf8')) as { readonly cleanShutdown: boolean }).cleanShutdown, false);
      assert.equal(await fs.readFile(evidence, 'utf8'), invalid);
    } finally {
      await releaseAll(() => orphan?.kill(), () => orphan?.closed, () => second?.host.shutdown(), () => fixture.close());
    }
  });
});
