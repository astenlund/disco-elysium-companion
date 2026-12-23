import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, promises as fs } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { assertRootRemoved, companionFixture, FixtureResidueError, FixtureRetainedError, retainedRootMarker, sweepStaleRoots } from './support/companion.ts';
import { holdExclusively } from './support/exclusive-hold.ts';

const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

/** The failure of a close or a retain that must not succeed. */
async function failureOf(action: Promise<void>): Promise<unknown> {
  return action.then(() => { throw new Error('The fixture reported no failure.'); }, (error: unknown) => error);
}

/** Creates a fixture root as a test process with the given id would have left it. */
async function leftRoot(pid: number): Promise<string> {
  const root = path.join(repository, '.tmp', `runtime-fixture-${pid}-${randomBytes(16).toString('hex')}`);
  await fs.mkdir(root);
  await fs.writeFile(path.join(root, 'plain.txt'), 'x');

  return root;
}

/** The id of a process that has ended. */
function endedProcess(): number {
  const { pid, status } = spawnSync(process.execPath, ['--version'], { windowsHide: true });
  assert.equal(status, 0);

  return pid;
}

describe('companion fixture cleanup contract', () => {
  it('resolves close only after the fixture root is physically removed', async () => {
    // Arrange
    const fixture = await companionFixture();
    await fs.writeFile(path.join(fixture.root, 'plain.txt'), 'x');

    // Act
    await fixture.close();

    // Assert
    assert.equal(existsSync(fixture.root), false);
  });

  it('rejects with path-free residue when a held handle keeps the root alive', { timeout: 120000 }, async () => {
    // Arrange
    const fixture = await companionFixture();
    try {
      const held = path.join(fixture.root, 'held.txt');
      await fs.writeFile(held, 'x');
      const hold = await holdExclusively(held);

      // Act
      const failure = await failureOf(fixture.close()).finally(() => hold.release());

      // Assert
      assert.ok(failure instanceof FixtureResidueError, `expected FixtureResidueError, got ${String(failure)}`);
      assert.deepEqual(failure.residue, { kind: 'directory', remaining: 1, sample: ['held.txt'] });
      assert.equal(failure.message, 'Fixture root was not removed: 1 entries remain (held.txt).');
      assert.equal(existsSync(fixture.root), true);
    }
    finally { await fs.rm(fixture.root, { recursive: true, force: true }); }
  });

  it('leaves a junction that replaced the root, and what it points to, and reports it as residue', async () => {
    // Arrange
    const fixture = await companionFixture();
    const sentinel = await fs.mkdtemp(path.join(repository, '.tmp', 'fixture-sentinel-'));
    try {
      await fs.writeFile(path.join(sentinel, 'kept.txt'), 'x');
      await fs.rm(fixture.root, { recursive: true });
      await fs.symlink(sentinel, fixture.root, 'junction');

      // Act
      const failure = await failureOf(fixture.close());

      // Assert
      assert.ok(failure instanceof FixtureResidueError, `expected FixtureResidueError, got ${String(failure)}`);
      assert.equal(failure.residue.kind, 'not-a-directory');
      assert.equal(failure.message.includes(fixture.root), false);
      assert.equal(existsSync(path.join(sentinel, 'kept.txt')), true);
    }
    finally {
      // Removing the junction itself, never through it, leaves its target for the sentinel cleanup.
      await fs.rmdir(fixture.root).catch(() => undefined);
      await fs.rm(sentinel, { recursive: true, force: true });
    }
  });

  it('retains a root whose writers are unproven, and a close after it removes nothing', async () => {
    // Arrange
    const fixture = await companionFixture();
    try {
      await fs.writeFile(path.join(fixture.root, 'plain.txt'), 'x');

      // Act
      const failure = await failureOf(fixture.retain());
      const closeFailure = await failureOf(fixture.close());

      // Assert
      assert.ok(failure instanceof FixtureRetainedError, `expected FixtureRetainedError, got ${String(failure)}`);
      assert.equal(failure.message.includes(`.tmp/${path.basename(fixture.root)}`), true);
      assert.equal(closeFailure, failure, 'A close after retain shares its completion.');
      assert.deepEqual((await fs.readdir(fixture.root)).sort(), [retainedRootMarker, 'plain.txt']);
    }
    finally { await fs.rm(fixture.root, { recursive: true, force: true }); }
  });

  it('sweeps the root of an ended process and keeps a retained root and the root of a running process', async () => {
    // Arrange
    const ended = endedProcess();
    const stale = await leftRoot(ended);
    const retained = await leftRoot(ended);
    await fs.writeFile(path.join(retained, retainedRootMarker), '');
    const running = await leftRoot(process.pid);
    try {
      // Act
      await sweepStaleRoots();

      // Assert
      assert.deepEqual([stale, retained, running].map(root => existsSync(root)), [false, true, true]);
    }
    finally { await Promise.all([stale, retained, running].map(root => fs.rm(root, { recursive: true, force: true }))); }
  });

  it('reports a directory still standing at the root with its entry count and a bounded root-relative sample', async () => {
    // Arrange
    const root = await fs.mkdtemp(path.join(repository, '.tmp', 'fixture-residue-'));
    try {
      await fs.mkdir(path.join(root, 'nested'));
      for (let index = 0; index < 20; index++) { await fs.writeFile(path.join(root, 'nested', `f${String(index).padStart(2, '0')}.txt`), 'x'); }

      // Act
      const failure = await failureOf(assertRootRemoved(root));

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
