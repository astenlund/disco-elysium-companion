import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, promises as fs, readdirSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { assertRootRemoved, companionFixture, FixtureInitializationTimeoutError, FixtureResidueError, FixtureRetainedError, retainedRootMarker } from './support/companion.ts';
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

  it('kills a host that has not printed its root within the initialization limit and names the limit and the elapsed time', { timeout: 60000 }, async () => {
    // Arrange: a limit far shorter than any PowerShell start, so the host is killed before it creates a root.
    const limitMs = 1;

    // Act
    const failure = await companionFixture('empty', limitMs).then(() => null, (error: unknown) => error);

    // Assert
    assert.ok(failure instanceof FixtureInitializationTimeoutError, `expected FixtureInitializationTimeoutError, got ${String(failure)}`);
    assert.match(failure.message, /^Fixture host did not print its root within its 1 ms limit and was killed after [0-9]+ ms: /);
    assert.equal(typeof failure.hostPid, 'number');
    const leftover = (await fs.readdir(path.join(repository, '.tmp'))).filter(name => name.startsWith(`runtime-fixture-${failure.hostPid}-`));
    assert.deepEqual(leftover, []);
  });

  it('reports a host that printed its root only as the initialization kill landed as a timeout naming that root', { timeout: 120000 }, async () => {
    // Arrange: the event loop stays blocked until a new fixture root appears and its host has printed it, so the expired 1 ms
    // timer kills the host before the fixture reads that line. A root another process creates meanwhile can end the wait
    // early and fail the test, but only the root named by this host's pid is asserted or removed.
    const tmp = path.join(repository, '.tmp');
    const before = new Set(readdirSync(tmp));
    const pending = companionFixture('empty', 1).then(() => null, (error: unknown) => error);
    const pause = new Int32Array(new SharedArrayBuffer(4));
    const deadline = performance.now() + 60000;
    while (!readdirSync(tmp).some(name => name.startsWith('runtime-fixture-') && !before.has(name)) && performance.now() < deadline) { Atomics.wait(pause, 0, 0, 50); }
    Atomics.wait(pause, 0, 0, 2000);

    // Act
    const failure = await pending;
    const ownRoots = failure instanceof FixtureInitializationTimeoutError ? readdirSync(tmp).filter(name => name.startsWith(`runtime-fixture-${failure.hostPid}-`)) : [];
    try {
      // Assert
      assert.ok(failure instanceof FixtureInitializationTimeoutError, `expected FixtureInitializationTimeoutError, got ${String(failure)}`);
      assert.equal(ownRoots.length, 1, 'The killed host left exactly one root.');
      assert.equal(failure.lateRoot === null ? null : path.basename(failure.lateRoot), ownRoots[0]);
      assert.match(failure.message, new RegExp(`after it printed the root [.]tmp/${ownRoots[0]} too late: `));
    }
    finally {
      for (const name of ownRoots) { await fs.rm(path.join(tmp, name), { recursive: true, force: true }); }
    }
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
