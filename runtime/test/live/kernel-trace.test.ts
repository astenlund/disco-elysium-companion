import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { testChildEnvironment } from '../support/contained-environment.ts';

const execute = promisify(execFile);
const repository = path.win32.resolve(fileURLToPath(new URL('../../../', import.meta.url)));
const script = path.join(repository, 'runtime', 'test', 'live', 'kernel-trace.ps1');

/** Runs the trace script unelevated; every case here must refuse before it needs elevation. Resolves with its error output. */
async function refusal(action: 'start' | 'stop', directory: string): Promise<string> {
  try {
    await execute('pwsh', ['-NoProfile', '-File', script, '-Action', action, '-Directory', directory], { windowsHide: true, env: testChildEnvironment() });
  } catch (error) {
    return String((error as { stderr?: string }).stderr ?? '');
  }
  throw new Error('The trace script did not refuse.');
}

test('the trace script refuses a folder outside the repository .tmp folder before creating anything', async () => {
  // Arrange
  const outside = path.join(path.parse(repository).root, `kernel-trace-test-${randomUUID()}`);

  // Act
  const message = await refusal('start', outside);

  // Assert
  assert.match(message, /must be inside the repository's [.]tmp folder/);
  assert.equal(existsSync(outside), false);
});

test('the trace script refuses a .tmp folder that a junction leads out of the repository', async () => {
  // Arrange
  const base = path.join(repository, '.tmp', `kernel-trace-test-${randomUUID()}`);
  const link = path.join(base, 'link');
  await fs.mkdir(base, { recursive: true });
  await fs.symlink(os.tmpdir(), link, 'junction');
  try {
    // Act
    const message = await refusal('start', path.join(link, 'trace'));

    // Assert
    assert.match(message, /passes through a link/);
    assert.equal(existsSync(path.join(os.tmpdir(), 'trace', 'kernel.etl')), false);
  } finally {
    await fs.rm(link);
    await fs.rm(base, { recursive: true, force: true });
  }
});

// The case below gets past containment, so in an elevated process it would start a real kernel trace; it runs only unelevated.
const elevated = (await execute('pwsh', ['-NoProfile', '-Command',
  '([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)'], { windowsHide: true, env: testChildEnvironment() }))
  .stdout.trim() === 'True';

test('the containment check admits a folder under a .tmp folder that does not exist yet, so the first start can create it', { skip: elevated }, async () => {
  // Arrange
  const base = path.join(repository, '.tmp', `kernel-trace-test-${randomUUID()}`);
  const copy = path.join(base, 'runtime', 'test', 'live', 'kernel-trace.ps1');
  await fs.mkdir(path.dirname(copy), { recursive: true });
  await fs.copyFile(script, copy);
  try {
    // Act
    let message = '';
    try { await execute('pwsh', ['-NoProfile', '-File', copy, '-Action', 'start', '-Directory', path.join(base, '.tmp', 'trace')], { windowsHide: true, env: testChildEnvironment() }); }
    catch (error) { message = String((error as { stderr?: string }).stderr ?? ''); }

    // Assert
    assert.match(message, /needs an elevated prompt/);
    assert.equal(existsSync(path.join(base, '.tmp')), false);
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test('the trace script refuses to start in a folder that already holds files, so start and stop agree on the folder', { skip: elevated }, async () => {
  // Arrange
  const base = path.join(repository, '.tmp', `kernel-trace-test-${randomUUID()}`);
  await fs.mkdir(base, { recursive: true });
  await fs.writeFile(path.join(base, 'merged.etl'), '');
  try {
    // Act
    const message = await refusal('start', base);

    // Assert
    assert.match(message, /already holds files/);
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test('the trace script refuses to stop a capture that its folder did not start', async () => {
  // Arrange
  const base = path.join(repository, '.tmp', `kernel-trace-test-${randomUUID()}`);
  await fs.mkdir(base, { recursive: true });
  try {
    // Act
    const message = await refusal('stop', base);

    // Assert
    assert.match(message, /holds no kernel[.]etl/);
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});
