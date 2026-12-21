import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { NativeHelper } from '../src/native-helper.ts';
import { ProcessSupervisor } from '../src/process.ts';
import { childEnd, stopChild } from './support/child-end.ts';
import { containedEnvironment, testChildEnvironment } from './support/contained-environment.ts';
import { testHelperImage } from './support/native-helper.ts';

const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const profileChild = fileURLToPath(new URL('./fixtures/profile-child.ts', import.meta.url));
const profileData = 'StartupProfileData-NonInteractive';

// Other PowerShell processes on the machine also rewrite the real file, so the test passes when one of a few contained launches
// leaves it unchanged. An uncontained launch rewrites it every time, so without containment every attempt sees it change.
const containedAttempts = 3;

/** Every file under a folder, as paths relative to it. */
async function filesUnder(folder: string): Promise<string[]> {
  const entries = await fs.readdir(folder, { recursive: true, withFileTypes: true });

  return entries.filter(entry => entry.isFile()).map(entry => path.relative(folder, path.join(entry.parentPath, entry.name)));
}

/** A file's modification time and size, or `absent`. */
async function fileState(file: string): Promise<string> {
  try {
    const stat = await fs.stat(file);

    return `${stat.mtimeMs}:${stat.size}`;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') { return 'absent'; }
    throw error;
  }
}

describe('contained PowerShell profile for supervised test children', () => {
  it("writes the profile data of a PowerShell child that names no environment inside the supervisor's contained profile, not the real one", { timeout: 120000 }, async () => {
    // Arrange
    const localAppData = process.env['LOCALAPPDATA'];
    assert.ok(localAppData !== undefined, 'LOCALAPPDATA names the real profile data folder');
    const real = path.join(localAppData, 'Microsoft', 'PowerShell', profileData);
    const contained = await containedEnvironment(repository, 'contained-profile-');
    const scope = path.join(contained.scratch, 'scope');
    await fs.mkdir(scope);
    const helper = await NativeHelper.start(await testHelperImage(), repository);
    try {
      const supervisor = await ProcessSupervisor.create(scope, helper, undefined, contained.environment);

      // Act
      const observed: string[] = [];
      let realUnchanged = false;
      for (let attempt = 0; attempt < containedAttempts && !realUnchanged; attempt += 1) {
        const before = await fileState(real);
        const result = await supervisor.run('core', { command: 'pwsh', args: ['-NoProfile', '-NonInteractive', '-Command', '0'], cwd: repository }, 60000);
        assert.equal(result.exitCode, 0, result.stderr.toString('utf8'));
        const after = await fileState(real);
        observed.push(`${before} -> ${after}`);
        realUnchanged = before === after;
      }

      // Assert
      assert.ok(realUnchanged, `expected a contained launch to leave ${real} unchanged, observed ${observed.join('; ')}`);
      const written = await filesUnder(contained.scratch);
      assert.ok(written.some(file => path.basename(file) === profileData), `expected ${profileData} under the contained profile, found ${written.join(', ')}`);
    } finally {
      await helper.close();
      await contained.remove();
    }
  });

  it("keeps an environment that the spawn names over the supervisor's default", { timeout: 120000 }, async () => {
    // Arrange
    const contained = await containedEnvironment(repository, 'contained-profile-');
    const named = await containedEnvironment(repository, 'contained-profile-named-');
    const scope = path.join(contained.scratch, 'scope');
    await fs.mkdir(scope);
    const helper = await NativeHelper.start(await testHelperImage(), repository);
    try {
      const supervisor = await ProcessSupervisor.create(scope, helper, undefined, contained.environment);

      // Act
      const result = await supervisor.run('core', { command: 'pwsh', args: ['-NoProfile', '-NonInteractive', '-Command', '$env:LOCALAPPDATA'],
        cwd: repository, env: named.environment }, 60000);

      // Assert
      assert.equal(result.exitCode, 0, result.stderr.toString('utf8'));
      assert.equal(result.stdout.toString('utf8').trim(), named.scratch);
    } finally {
      await helper.close();
      await Promise.all([contained.remove(), named.remove()]);
    }
  });
});

describe('contained profile scratch folders', () => {
  it('creates the .tmp folder of a root that has none', async () => {
    // Arrange
    await fs.mkdir(path.join(repository, '.tmp'), { recursive: true });
    const root = await fs.mkdtemp(path.join(repository, '.tmp', 'contained-root-'));
    try {
      // Act
      const contained = await containedEnvironment(root, 'profile-');

      // Assert
      assert.equal(path.dirname(contained.scratch), path.join(root, '.tmp'));
      await contained.remove();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('gives a killed child the scratch folder of its test process, so the child leaves no folder of its own', { timeout: 60000 }, async () => {
    // Arrange
    const environment = testChildEnvironment();
    const child = spawn(process.execPath, [profileChild], { env: environment, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    const ended = childEnd(child);

    // Act
    let reported: string;
    try {
      reported = await new Promise<string>((resolve, reject) => {
        createInterface({ input: child.stdout }).once('line', resolve);
        child.once('exit', code => reject(new Error(`The profile child exited with ${code} before reporting.`)));
      });
    } finally {
      await stopChild(child, ended);
    }

    // Assert
    assert.equal(reported, environment['LOCALAPPDATA']);
    const own = (await fs.readdir(path.join(repository, '.tmp'))).filter(name => name.startsWith(`test-profile-${child.pid}-`));
    assert.deepEqual(own, []);
  });
});
