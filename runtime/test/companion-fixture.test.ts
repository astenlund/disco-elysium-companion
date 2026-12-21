import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, promises as fs } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { assertRootRemoved, companionFixture, FixtureResidueError, FixtureRetainedError, retainedRootMarker } from './support/companion.ts';
import { testChildEnvironment } from './support/contained-environment.ts';
import { holdExclusively } from './support/exclusive-hold.ts';

const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

describe('companion fixture cleanup contract', () => {
  it('resolves close only after the fixture root is physically removed', { timeout: 120000 }, async () => {
    // Arrange
    const fixture = await companionFixture();
    try {
      await fs.writeFile(path.join(fixture.root, 'plain.txt'), 'x');

      // Act
      await fixture.close();

      // Assert
      assert.equal(existsSync(fixture.root), false);
    }
    finally { await fixture.close().catch(() => undefined); }
  });

  it('rejects with the host-reported, path-free residue when a held handle keeps the root alive', { timeout: 120000 }, async () => {
    // Arrange
    const fixture = await companionFixture();
    try {
      const held = path.join(fixture.root, 'held.txt');
      await fs.writeFile(held, 'x');
      const hold = await holdExclusively(held);
      let failure: unknown = null;

      // Act
      try { await fixture.close(); }
      catch (error) { failure = error; }
      finally { await hold.release(); }

      // Assert
      assert.ok(failure instanceof FixtureResidueError, `expected FixtureResidueError, got ${String(failure)}`);
      assert.deepEqual(failure.residue, { kind: 'directory', remaining: 1, sample: ['held.txt'] });
      assert.equal(failure.message, 'Fixture root was not removed: 1 entries remain (held.txt).');
      assert.equal(failure.message.includes(fixture.root), false);
      assert.equal(existsSync(fixture.root), true);
    }
    finally {
      await fixture.close().catch(() => undefined);
      await fs.rm(fixture.root, { recursive: true, force: true });
    }
  });

  it('rejects with path-free residue when an entry that is not a directory stands at the root path', { timeout: 120000 }, async () => {
    // Arrange: the root directory is replaced by a held file, which no removal can take and which is not the root directory.
    const fixture = await companionFixture();
    try {
      await fs.rm(fixture.root, { recursive: true });
      await fs.writeFile(fixture.root, 'x');
      const hold = await holdExclusively(fixture.root);
      let failure: unknown = null;

      // Act
      try { await fixture.close(); }
      catch (error) { failure = error; }
      finally { await hold.release(); }

      // Assert
      assert.ok(failure instanceof FixtureResidueError, `expected FixtureResidueError, got ${String(failure)}`);
      assert.equal(failure.residue.kind, 'not-a-directory');
      assert.equal(failure.message.includes(fixture.root), false);
    }
    finally {
      await fixture.close().catch(() => undefined);
      await fs.rm(fixture.root, { recursive: true, force: true });
    }
  });

  it('rejects with path-free residue, not a host failure, when the host fails while the root still stands', { timeout: 120000 }, async () => {
    // Arrange: a junction replaces the root, so the host's reparse guard refuses the removal and the host exits 1.
    const fixture = await companionFixture();
    let sentinel: string | null = null;
    try {
      sentinel = await fs.mkdtemp(path.join(repository, '.tmp', 'fixture-sentinel-'));
      await fs.writeFile(path.join(sentinel, 'kept.txt'), 'x');
      await fs.rm(fixture.root, { recursive: true });
      await fs.symlink(sentinel, fixture.root, 'junction');
      let failure: unknown = null;

      // Act
      try { await fixture.close(); }
      catch (error) { failure = error; }

      // Assert
      assert.ok(failure instanceof FixtureResidueError, `expected FixtureResidueError, got ${String(failure)}`);
      assert.equal(failure.residue.kind, 'not-a-directory');
      assert.equal(failure.hostExitCode, 1);
      assert.equal(failure.message.includes(fixture.root), false);
      assert.equal(existsSync(path.join(sentinel, 'kept.txt')), true);
    }
    finally {
      // close() is memoized, so this shares the Act's completion, or closes a fixture whose setup failed before the Act; a
      // close refused by the host's reparse guard while the junction stands reports residue, which is swallowed here.
      await fixture.close().catch(() => undefined);
      // Removing the junction itself, never through it, leaves its target for the sentinel cleanup.
      await fs.rmdir(fixture.root).catch(() => undefined);
      if (sentinel !== null) { await fs.rm(sentinel, { recursive: true, force: true }); }
    }
  });

  it('retains a root whose writers are unproven: the host ends, the root stays marked, and the stale sweep keeps it', { timeout: 180000 }, async () => {
    // Arrange
    const fixture = await companionFixture();
    try {
      await fs.writeFile(path.join(fixture.root, 'plain.txt'), 'x');
      let failure: unknown = null;

      // Act: retain settles only after its host has ended, so the real sweep that follows sees the root's creator exited.
      try { await fixture.retain(); }
      catch (error) { failure = error; }
      const closeFailure = await fixture.close().then(() => null, (error: unknown) => error);
      const marker = path.join(fixture.root, retainedRootMarker);
      await promisify(execFile)('pwsh', ['-NoProfile', '-File', path.join(repository, 'core/tests/Invoke-ScratchSweep.ps1'), '-GoFile', marker], { windowsHide: true, timeout: 120000, env: testChildEnvironment() });

      // Assert
      assert.ok(failure instanceof FixtureRetainedError, `expected FixtureRetainedError, got ${String(failure)}`);
      assert.equal(failure.message.includes(`.tmp/${path.basename(fixture.root)}`), true);
      assert.equal(closeFailure, failure, 'A close after retain shares its completion and removes nothing.');
      assert.equal(existsSync(marker), true);
      assert.equal(existsSync(path.join(fixture.root, 'plain.txt')), true);
    }
    finally { await fs.rm(fixture.root, { recursive: true, force: true }); }
  });

  it('reports a directory still standing at the root with its entry count and a bounded root-relative sample', async () => {
    // Arrange
    const root = await fs.mkdtemp(path.join(repository, '.tmp', 'fixture-residue-'));
    try {
      await fs.mkdir(path.join(root, 'nested'));
      for (let index = 0; index < 20; index++) { await fs.writeFile(path.join(root, 'nested', `f${String(index).padStart(2, '0')}.txt`), 'x'); }
      let failure: unknown = null;

      // Act
      try { await assertRootRemoved(root); }
      catch (error) { failure = error; }

      // Assert
      assert.ok(failure instanceof FixtureResidueError, `expected FixtureResidueError, got ${String(failure)}`);
      assert.equal(failure.residue.kind, 'directory');
      assert.equal(failure.residue.remaining, 21);
      assert.equal(failure.residue.sample.length, 16);
      assert.equal(failure.residue.sample[0], 'nested');
      assert.equal(failure.residue.sample[1], 'nested/f00.txt');
      await assert.doesNotReject(assertRootRemoved(path.join(root, 'absent')));
    }
    finally { await fs.rm(root, { recursive: true, force: true }); }
  });
});
