import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { isEntryPoint } from '../../src/entry-point.ts';
import { testChildEnvironment } from '../support/contained-environment.ts';

const repository = fileURLToPath(new URL('../../../', import.meta.url));

test('the runtime starts through a linked folder as it does through the real one', { timeout: 60000 }, async () => {
  // Arrange: a folder with the shortcut of the repository and a junction in place of its runtime folder.
  const linked = path.join(repository, '.tmp', `linked-start-${randomUUID()}`);
  const junction = path.join(linked, 'runtime');
  await fs.mkdir(linked, { recursive: true });
  try {
    const companion = path.join(linked, 'companion.cmd');
    await fs.copyFile(path.join(repository, 'companion.cmd'), companion);
    await fs.symlink(path.join(repository, 'runtime'), junction, 'junction');
    const options = { cwd: linked, env: testChildEnvironment(), encoding: 'utf8', windowsHide: true } as const;

    // Act: an unknown command prints the usage text without touching any state.
    const direct = spawnSync(process.execPath, [path.join(junction, 'src', 'cli.ts'), 'bogus'], options);
    const shortcut = spawnSync('cmd.exe', ['/d', '/c', companion, 'bogus'], options);

    // Assert
    for (const [name, result] of Object.entries({ direct, shortcut })) {
      assert.equal(result.status, 2, `${name}: ${result.stderr}`);
      assert.match(result.stdout, /^Usage:/, name);
    }
  } finally {
    await fs.rm(junction, { force: true });
    await fs.rm(linked, { recursive: true, force: true });
  }
});

test('an imported module is not the entry point', () => {
  assert.equal(isEntryPoint(new URL('../../src/cli.ts', import.meta.url).href), false);
});

test('an argument that names no file is not the entry point', () => {
  // Arrange: the argument that "node -e <code> <text>" leaves in the place of the script.
  const script = process.argv[1];
  process.argv[1] = `absent-${randomUUID()}`;
  try {
    // Act and assert
    assert.equal(isEntryPoint(import.meta.url), false);
  } finally {
    process.argv[1] = script!;
  }
});
