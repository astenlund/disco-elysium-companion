import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, openSync, promises as fs } from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { prepareNativeImages } from '../src/cli.ts';
import { companionCoreSha256, goToolchain, manifestFile, nativeHelperSha256, nativeProgramNames, nativePrograms, nativeSourceModules } from '../src/compiled-image-release.ts';
import { ConfigurationError } from '../src/config.ts';
import { maxLaunchDirectoryLength, maxToolchainTemporaryLength, runtimeRootBound } from '../src/launch-directory.ts';
import { nativeHelperReasons, NativeHelperUnavailableError, type NativeHelperReason } from '../src/native-helper-error.ts';
import { compilePrograms, ensureNativeImages, observeImageFile, type NativeImageOptions, type NativeImages } from '../src/native-image.ts';
import type { StartupProgress } from '../src/startup-progress.ts';
import { holdExclusively } from './support/exclusive-hold.ts';
import { pathOfLength } from './support/launch-length.ts';
import { compileTestProgram, testNativeImages } from './support/native-helper.ts';

const repository = fileURLToPath(new URL('../../', import.meta.url));
const fakeGoSource = fileURLToPath(new URL('./support/fake-go/', import.meta.url));
const buildChild = fileURLToPath(new URL('./support/native-build-child.ts', import.meta.url));
const helperFile = nativePrograms.helper.file;
const coreFile = nativePrograms.core.file;
const scratch = path.join(repository, '.tmp', `native-image-${randomUUID()}`);
const goVersion = `go version ${goToolchain.version} ${goToolchain.target}`;

interface FakeGo { readonly version?: string; readonly build: 'fail' | 'junk' | 'sleep' | 'late' | 'copy'; readonly copyFrom?: string; readonly junkAt?: string; readonly marker?: string }

/** The verified images by file name, which the fake toolchain hands out as its own output. */
const finished = path.join(scratch, 'finished');

let fakeGoBinary = '';

function run(command: string, args: readonly string[], cwd: string, env: NodeJS.ProcessEnv): Promise<number | null> {
  return new Promise(resolve => {
    const child = spawn(command, args, { cwd, env, shell: false, windowsHide: true, stdio: 'ignore' });
    child.once('error', () => resolve(null));
    child.once('close', code => resolve(code));
  });
}

/** A copied installation holding only the manifest and the native sources, with no .tmp. */
async function installation(root = path.join(scratch, `root-${randomUUID()}`)): Promise<string> {
  await fs.mkdir(path.join(root, path.dirname(manifestFile)), { recursive: true });
  await fs.copyFile(path.join(repository, manifestFile), path.join(root, manifestFile));
  for (const module of nativeSourceModules) { await fs.cp(path.join(repository, module), path.join(root, module), { recursive: true }); }
  return root;
}

/** Puts verified images into an installation. */
async function publish(root: string, names = nativeProgramNames): Promise<void> {
  for (const name of names) { await fs.copyFile(path.join(finished, path.basename(nativePrograms[name].file)), path.join(root, nativePrograms[name].file)); }
}

function assertPinned(images: NativeImages): void {
  assert.equal(images.helper.sha256, nativeHelperSha256);
  assert.equal(images.core.sha256, companionCoreSha256);
}

/** A toolchain directory whose go.exe is the fake, scripted by the given settings. */
async function fakeToolchain(settings: FakeGo): Promise<string> {
  const directory = path.join(scratch, `toolchain-${randomUUID()}`);
  await fs.mkdir(directory);
  await fs.copyFile(fakeGoBinary, path.join(directory, 'go.exe'));
  await fs.writeFile(path.join(directory, 'fake-go.json'), JSON.stringify({ version: goVersion, ...settings }));
  return directory;
}

/** A system root whose System32 taskkill.exe exits with failure at once, standing in for a kill that cannot end a build. */
async function failingTaskkill(): Promise<string> {
  const systemRoot = path.join(scratch, `system-${randomUUID()}`);
  const system32 = path.join(systemRoot, 'System32');
  await fs.mkdir(system32, { recursive: true });
  await fs.copyFile(fakeGoBinary, path.join(system32, 'taskkill.exe'));
  await fs.writeFile(path.join(system32, 'fake-go.json'), JSON.stringify({ version: goVersion, build: 'fail' }));
  return systemRoot;
}

const withToolchain = (directory: string): Pick<NativeImageOptions, 'toolchainEnvironment'> => ({ toolchainEnvironment: { ...process.env, PATH: directory } });

async function refuses(promise: Promise<unknown>, reason: NativeHelperReason): Promise<void> {
  await assert.rejects(promise, error => error instanceof NativeHelperUnavailableError && error.reason === reason);
}

/** Every file outside .tmp with its size and modification time, to show a build wrote nothing else. */
async function outsideTmp(root: string): Promise<string[]> {
  const entries = await fs.readdir(root, { recursive: true, withFileTypes: true });
  const result: string[] = [];
  for (const entry of entries) {
    const full = path.join(entry.parentPath, entry.name);
    const relative = path.relative(root, full);
    if (relative === '.tmp' || relative.startsWith(`.tmp${path.sep}`)) { continue; }
    const stats = await fs.stat(full);
    result.push(`${relative}|${entry.isDirectory() ? 'dir' : stats.size}|${entry.isDirectory() ? '' : stats.mtimeMs}`);
  }
  return result.sort();
}

/** The user's own Go telemetry and default build cache state, which a contained build must leave unchanged. */
async function userGoState(): Promise<string[]> {
  const result: string[] = [];
  for (const location of [path.join(process.env['APPDATA'] ?? '', 'go', 'telemetry'), path.join(process.env['LOCALAPPDATA'] ?? '', 'go-build')]) {
    if (!existsSync(location)) { result.push(`${location}|absent`); continue; }
    const entries = await fs.readdir(location, { recursive: location.endsWith('telemetry'), withFileTypes: true });
    for (const entry of entries) {
      const stats = await fs.stat(path.join(entry.parentPath, entry.name));
      result.push(`${path.join(entry.parentPath, entry.name)}|${stats.mtimeMs}`);
    }
  }
  return result.sort();
}

async function processGone(pid: number): Promise<boolean> {
  for (let attempt = 0; attempt < 100; attempt++) {
    try { process.kill(pid, 0); }
    catch { return true; }
    await new Promise(resolve => { setTimeout(resolve, 50); });
  }
  return false;
}

async function waitFor(location: string, timeoutMs = 60_000): Promise<string> {
  const deadline = performance.now() + timeoutMs;
  while (!existsSync(location)) {
    if (performance.now() > deadline) { throw new Error('The fake toolchain never started its build.'); }
    await new Promise(resolve => { setTimeout(resolve, 50); });
  }
  return fs.readFile(location, 'utf8');
}

const buildRoot = (root: string): string => path.join(root, '.tmp', 'native-build');

describe('first-launch build of the native programs', () => {
  before(async () => {
    // Arrange: compile the fake toolchain once, in a closed environment of its own under this run's scratch folder.
    await fs.mkdir(scratch, { recursive: true });
    fakeGoBinary = await compileTestProgram(fakeGoSource, scratch, 'fake-go');
    await fs.mkdir(finished);
    const images = await testNativeImages();
    for (const name of nativeProgramNames) { await fs.copyFile(images[name].path, path.join(finished, path.basename(nativePrograms[name].file))); }
  });

  after(async () => { await fs.rm(scratch, { recursive: true, force: true }); });

  it('builds on first launch from an installation with no .tmp and writes nothing outside it but the images, Go telemetry included', { timeout: 600000 }, async () => {
    // Arrange
    const root = await installation();
    const before = await outsideTmp(root);
    const goState = await userGoState();

    // Act
    const images = await ensureNativeImages({ build: true, root });

    // Assert
    assertPinned(images);
    assert.deepEqual([images.helper.path, images.core.path], [path.join(root, helperFile), path.join(root, coreFile)]);
    const published = [helperFile, coreFile].map(file => `${path.normalize(file)}|`);
    assert.deepEqual((await outsideTmp(root)).filter(entry => !published.some(file => entry.startsWith(file))), before);
    assert.deepEqual(await fs.readdir(buildRoot(root)), []);
    assert.deepEqual(await userGoState(), goState);
  });

  it('kills a build at its deadline, leaving no build directory, image or write outside .tmp', { timeout: 600000 }, async () => {
    // Arrange
    const root = await installation();
    const before = await outsideTmp(root);
    const goState = await userGoState();

    // Act and assert: the real toolchain is stopped by its deadline.
    await refuses(ensureNativeImages({ build: true, root, buildDeadlineMs: 1500 }), 'buildFailed');

    // Assert
    assert.deepEqual(await outsideTmp(root), before);
    assert.deepEqual(await fs.readdir(buildRoot(root)), []);
    assert.deepEqual(await userGoState(), goState);
  });

  it('shares the build guard with a junction and a differently cased spelling of the installation', { timeout: 120000 }, async () => {
    // Arrange: a build that sleeps until its deadline holds the guard.
    const root = await installation();
    const marker = path.join(scratch, `marker-${randomUUID()}`);
    const toolchain = await fakeToolchain({ build: 'sleep', marker });
    const junction = path.join(scratch, `junction-${randomUUID()}`);
    await fs.symlink(root, junction, 'junction');
    const holding = ensureNativeImages({ build: true, root, buildDeadlineMs: 8000, ...withToolchain(toolchain) });
    const pid = Number(await waitFor(marker));

    // Act and assert
    await refuses(ensureNativeImages({ build: true, root: junction, ...withToolchain(toolchain) }), 'buildGuardHeld');
    await refuses(ensureNativeImages({ build: true, root: root.toUpperCase(), ...withToolchain(toolchain) }), 'buildGuardHeld');
    await refuses(holding, 'buildFailed');
    assert.ok(await processGone(pid));
    assert.deepEqual(await fs.readdir(buildRoot(root)), []);
    await fs.rm(junction);
  });

  for (const [reason, settings] of [
    ['toolchainVersion', { version: 'go version go1.25.9 windows/amd64', build: 'fail' }],
    ['buildFailed', { build: 'fail' }],
    ['outputMismatch', { build: 'junk' }],
  ] as const) {
    it(`refuses with ${reason} and removes its build directory`, { timeout: 120000 }, async () => {
      // Arrange
      const root = await installation();
      const toolchain = await fakeToolchain(settings);

      // Act and assert
      await refuses(ensureNativeImages({ build: true, root, ...withToolchain(toolchain) }), reason);
      assert.deepEqual(await fs.readdir(buildRoot(root)), []);
      assert.ok(!existsSync(path.join(root, helperFile)));
    });
  }

  it('refuses a build-step I/O failure with buildFailed and the failure as detail', { timeout: 120000 }, async () => {
    // Arrange: a build directory beneath a regular file, so creating the toolchain environment folders fails.
    const root = await installation();
    const toolchain = await fakeToolchain({ build: 'fail' });
    const blocker = path.join(scratch, `blocker-${randomUUID()}`);
    await fs.writeFile(blocker, 'synthetic');

    // Act and assert
    await assert.rejects(compilePrograms(root, path.join(blocker, 'build'), nativeProgramNames, { go: path.join(toolchain, 'go.exe') }),
      error => error instanceof NativeHelperUnavailableError && error.reason === 'buildFailed' && error.message.length > nativeHelperReasons.buildFailed.length);
  });

  it('builds below the longest root that the runtime admits, where the temporary folder of the toolchain has the longest path that works', { timeout: 120000 }, async () => {
    // Arrange
    const root = await installation(pathOfLength(scratch, 'bound-', runtimeRootBound()));
    const toolchain = await fakeToolchain({ build: 'copy', copyFrom: finished });
    assert.equal(path.join(buildRoot(root), `build-${'0'.repeat(32)}`, 'temp').length, maxToolchainTemporaryLength);

    // Act and assert
    assertPinned(await ensureNativeImages({ build: true, root, ...withToolchain(toolchain) }));
  });

  it('refuses an installation whose helper module directory is too long to start the toolchain in, before launching it', { timeout: 120000 }, async () => {
    // Arrange: a root one character longer than the module directory allows, and a toolchain path that does not exist, so
    // any launch would surface as toolchainMissing rather than the length refusal.
    const allowed = maxLaunchDirectoryLength - path.join('', nativePrograms.helper.module).length - 1;
    const root = pathOfLength(scratch, 'long-', allowed + 1);
    const build = path.join(scratch, `build-${randomUUID()}`);

    // Act and assert
    await assert.rejects(compilePrograms(root, build, nativeProgramNames, { go: path.join(scratch, `absent-${randomUUID()}`, 'go.exe') }),
      error => error instanceof ConfigurationError && error.code === 'configurationInvalid'
        && error.message.includes(`has ${allowed + 1} characters, but this launch needs one of at most ${allowed}`) && !error.message.includes(root));
    assert.equal(existsSync(build), false);
  });

  it('reports an unreadable file by what it is: in use for a held image, a build failure for a held build output', { timeout: 120000 }, async () => {
    // Arrange: a synthetic file another process holds open without sharing.
    const held = path.join(scratch, `held-${randomUUID()}.exe`);
    await fs.writeFile(held, 'synthetic');
    const hold = await holdExclusively(held);
    try {
      // Act and assert: the open fails with a sharing violation, which Node reports as EBUSY.
      assert.throws(() => openSync(held, 'r'), { code: 'EBUSY' });
      assert.throws(() => observeImageFile(held), error => error instanceof NativeHelperUnavailableError && error.reason === 'imageInUse');
      assert.throws(() => observeImageFile(held, 'buildOutput'), error => error instanceof NativeHelperUnavailableError && error.reason === 'buildFailed');
    } finally {
      await hold.release();
    }
  });

  it('rebuilds an image denied read access while status refuses it with the pin-mismatch reason', { timeout: 120000 }, async () => {
    // Arrange: a pinned image whose read-data right is denied to the current user, so opening it fails with EPERM.
    const root = await installation();
    const image = path.join(root, helperFile);
    await publish(root);
    const user = execFileSync('whoami', { encoding: 'utf8' }).trim();
    execFileSync('icacls', [image, '/deny', `${user}:(RD)`], { stdio: 'ignore' });
    try {
      assert.throws(() => openSync(image, 'r'), { code: 'EPERM' });
      assert.throws(() => observeImageFile(image), error => error instanceof NativeHelperUnavailableError && error.reason === 'imagePinMismatch');

      // Act
      const status = ensureNativeImages({ build: false, root });
      await refuses(status, 'imagePinMismatch');
      const built = await ensureNativeImages({ build: true, root, ...withToolchain(await fakeToolchain({ build: 'copy', copyFrom: finished })) });

      // Assert: the unreadable image was removed and a readable pinned image published in its place.
      assertPinned(built);
      assert.equal((await fs.readFile(image)).length > 0, true);
    } finally {
      if (existsSync(image)) { execFileSync('icacls', [image, '/remove:d', user], { stdio: 'ignore' }); }
    }
  });

  it('names the pinned toolchain version in every toolchain remedy', () => {
    // Arrange
    const reasons = ['toolchainMissing', 'toolchainVersion', 'outputMismatch', 'buildFailed'] as const;

    // Act
    const remedies = reasons.map(reason => new NativeHelperUnavailableError(reason).message);

    // Assert
    for (const remedy of remedies) { assert.ok(remedy.includes(goToolchain.version), remedy); }
  });

  it('refuses with admission when the installation or its native folder is not an ordinary directory', { timeout: 120000 }, async () => {
    // Arrange
    const missing = path.join(scratch, `missing-${randomUUID()}`);
    const linked = await installation();
    const native = path.join(linked, 'runtime', 'native');
    const moved = path.join(scratch, `native-${randomUUID()}`);
    await fs.rename(native, moved);
    await fs.symlink(moved, native, 'junction');

    // Act and assert
    await refuses(ensureNativeImages({ build: true, root: missing }), 'admission');
    await refuses(ensureNativeImages({ build: true, root: linked }), 'admission');
    await fs.rm(native);
  });

  it('refuses with buildFailed naming a claimed build directory that a leftover process still holds', { timeout: 120000 }, async () => {
    // Arrange: a claimed build directory whose leftover toolchain process is still running from inside it.
    const root = await installation();
    const name = `build-${'e'.repeat(32)}`;
    await fs.mkdir(path.join(buildRoot(root), name), { recursive: true });
    await fs.writeFile(path.join(buildRoot(root), `${name}.claim`), '');
    const leftover = path.join(buildRoot(root), name, 'go.exe');
    await fs.copyFile(fakeGoBinary, leftover);
    const running = spawn(leftover, [], { shell: false, windowsHide: true, stdio: 'ignore' });
    await new Promise(resolve => { running.once('spawn', resolve); });
    try {
      // Act and assert
      await assert.rejects(ensureNativeImages({ build: true, root, ...withToolchain(await fakeToolchain({ build: 'copy', copyFrom: finished })) }),
        error => error instanceof NativeHelperUnavailableError && error.reason === 'buildFailed' && error.message.includes(name));
      assert.ok(existsSync(path.join(buildRoot(root), `${name}.claim`)));
    } finally {
      running.kill();
      await new Promise(resolve => { running.once('exit', resolve); });
    }

    // Act and assert: once the process has ended, the next build sweeps the directory and succeeds.
    const images = await ensureNativeImages({ build: true, root, ...withToolchain(await fakeToolchain({ build: 'copy', copyFrom: finished })) });
    assertPinned(images);
    assert.ok(!existsSync(path.join(buildRoot(root), name)));
  });

  it('sweeps a build directory left beside published images without building again', { timeout: 120000 }, async () => {
    // Arrange: a pinned image, and the claimed directory of a build killed after publishing it.
    const root = await installation();
    await publish(root);
    const name = `build-${'f'.repeat(32)}`;
    await fs.mkdir(path.join(buildRoot(root), name, 'cache'), { recursive: true });
    await fs.writeFile(path.join(buildRoot(root), `${name}.claim`), '');
    const progress: StartupProgress[] = [];

    // Act
    const images = await prepareNativeImages(event => progress.push(event), () => {}, { root });

    // Assert
    assertPinned(images);
    assert.deepEqual(progress, []);
    assert.deepEqual(await fs.readdir(buildRoot(root)), []);
  });

  it('refuses a build that exits successfully after its deadline when taskkill could not end it', { timeout: 120000 }, async () => {
    // Arrange: a taskkill that fails, and a toolchain that finishes a valid image three seconds after a one-second deadline.
    const root = await installation();
    const systemRoot = await failingTaskkill();
    const toolchain = await fakeToolchain({ build: 'late', copyFrom: finished });

    // Act and assert: expiry is final, so the late image is never admitted.
    await refuses(ensureNativeImages({ build: true, root, buildDeadlineMs: 1000, toolchainEnvironment: { ...process.env, PATH: toolchain, SystemRoot: systemRoot } }), 'buildFailed');
    assert.ok(!existsSync(path.join(root, helperFile)));
  });

  it('abandons a build that outlives a failed taskkill after a bounded wait and refuses it', { timeout: 120000 }, async () => {
    // Arrange: a taskkill that fails, and a toolchain that never finishes.
    const root = await installation();
    const systemRoot = await failingTaskkill();
    const marker = path.join(scratch, `marker-${randomUUID()}`);
    const toolchain = await fakeToolchain({ build: 'sleep', marker });
    try {
      // Act and assert
      const started = performance.now();
      await refuses(ensureNativeImages({ build: true, root, buildDeadlineMs: 1000, toolchainEnvironment: { ...process.env, PATH: toolchain, SystemRoot: systemRoot } }), 'buildFailed');
      assert.ok(performance.now() - started < 60_000);
      assert.ok(!existsSync(path.join(root, helperFile)));
      // The abandoned build keeps its directory and claim, since its process may still write there.
      const left = await fs.readdir(buildRoot(root));
      assert.equal(left.filter(name => name.startsWith('build-') && name.endsWith('.claim')).length, 1);
      assert.equal(left.filter(name => name.startsWith('build-') && !name.endsWith('.claim')).length, 1);
    } finally {
      const pid = Number(await fs.readFile(marker, 'utf8').catch(() => '0'));
      if (pid > 0) { try { process.kill(pid); } catch { /* Already ended. */ } }
      await processGone(pid);
    }

    // Act and assert: once the process has ended, the next build sweeps the claimed directory and succeeds.
    const images = await ensureNativeImages({ build: true, root, ...withToolchain(await fakeToolchain({ build: 'copy', copyFrom: finished })) });
    assertPinned(images);
    assert.deepEqual(await fs.readdir(buildRoot(root)), []);
  });

  it('refuses with toolchainMissing when go.exe is not on the PATH', { timeout: 120000 }, async () => {
    // Arrange
    const root = await installation();
    const empty = path.join(scratch, `empty-${randomUUID()}`);
    await fs.mkdir(empty);

    // Act and assert
    await refuses(ensureNativeImages({ build: true, root, ...withToolchain(empty) }), 'toolchainMissing');
  });

  it('refuses with publicationFailed when another image was published meanwhile, and with imageInUse for a running failed image', { timeout: 120000 }, async () => {
    // Arrange
    const root = await installation();
    const image = path.join(root, helperFile);

    // Act and assert: the build's own output is pinned, but the image published meanwhile is not.
    await refuses(ensureNativeImages({ build: true, root, ...withToolchain(await fakeToolchain({ build: 'copy', copyFrom: finished, junkAt: image })) }), 'publicationFailed');
    assert.equal(await fs.readFile(image, 'utf8'), 'published meanwhile');

    // Arrange: the failed image is a running program, which Windows will not delete.
    await fs.rm(image);
    await fs.copyFile(fakeGoBinary, image);
    const running = spawn(image, [], { shell: false, windowsHide: true, stdio: 'ignore' });
    await new Promise(resolve => { running.once('spawn', resolve); });
    try {
      // Act and assert
      await refuses(ensureNativeImages({ build: true, root, ...withToolchain(await fakeToolchain({ build: 'copy', copyFrom: finished })) }), 'imageInUse');
    } finally {
      running.kill();
      await new Promise(resolve => { running.once('exit', resolve); });
    }
  });

  it('builds only the image that is missing and leaves the other one in place', { timeout: 120000 }, async () => {
    for (const present of nativeProgramNames) {
      // Arrange
      const root = await installation();
      await publish(root, [present]);
      const before = observeImageFile(path.join(root, nativePrograms[present].file));

      // Act and assert
      await refuses(ensureNativeImages({ build: false, root }), 'imageAbsent');
      const built = await ensureNativeImages({ build: true, root, ...withToolchain(await fakeToolchain({ build: 'copy', copyFrom: finished })) });
      assertPinned(built);
      assert.equal(built[present].fileId, before?.fileId);
    }
  });

  it('refuses status with an absent image and with one that fails its pin, and replaces a failed image on the next build', { timeout: 120000 }, async () => {
    // Arrange
    const root = await installation();
    const image = path.join(root, helperFile);

    // Act and assert: status never builds.
    await refuses(ensureNativeImages({ build: false, root }), 'imageAbsent');
    await publish(root);
    await fs.writeFile(image, 'not the pinned image');
    await refuses(ensureNativeImages({ build: false, root }), 'imagePinMismatch');
    assert.ok(!existsSync(path.join(root, '.tmp')));

    // Act and assert: a build removes the failed image and publishes the pinned one.
    const built = await ensureNativeImages({ build: true, root, ...withToolchain(await fakeToolchain({ build: 'copy', copyFrom: finished })) });
    assertPinned(built);
  });

  it('refuses changed sources beside still-valid cached images for both chat and status', { timeout: 120000 }, async () => {
    // Arrange
    for (const module of nativeSourceModules) {
      const root = await installation();
      await publish(root);
      assertPinned(await ensureNativeImages({ build: false, root }));
      await fs.appendFile(path.join(root, module, 'go.mod'), '\n// changed\n');

      // Act and assert
      await refuses(ensureNativeImages({ build: true, root }), 'sourceMismatch');
      await refuses(ensureNativeImages({ build: false, root }), 'sourceMismatch');
      assert.ok(!existsSync(path.join(root, '.tmp')));
    }
  });

  it('refuses a file under a native source module that could be an unlisted build input', { timeout: 120000 }, async () => {
    // Arrange: an assembly file the go command would build, and ignored files that it would not.
    for (const module of nativeSourceModules) {
      const root = await installation();
      await publish(root);
      for (const ignored of ['testdata/notes.txt', '_scratch/notes.txt', '.cache/notes.txt']) {
        await fs.mkdir(path.dirname(path.join(root, module, ignored)), { recursive: true });
        await fs.writeFile(path.join(root, module, ignored), 'synthetic');
      }
      assertPinned(await ensureNativeImages({ build: false, root }));
      await fs.writeFile(path.join(root, module, 'stub_amd64.s'), '// synthetic');

      // Act and assert
      await refuses(ensureNativeImages({ build: true, root }), 'sourceMismatch');
      await refuses(ensureNativeImages({ build: false, root }), 'sourceMismatch');
    }
  });

  it('reports a build guard held by another build when a pinned image leaves claims to sweep', { timeout: 120000 }, async () => {
    // Arrange: a build that sleeps until its deadline holds the guard and its claim, while another start publishes the image.
    const root = await installation();
    const marker = path.join(scratch, `marker-${randomUUID()}`);
    const holding = ensureNativeImages({ build: true, root, buildDeadlineMs: 8000, ...withToolchain(await fakeToolchain({ build: 'sleep', marker })) });
    await waitFor(marker);
    await publish(root);
    const diagnostics: string[] = [];

    // Act
    const images = await ensureNativeImages({ build: true, root, onDiagnostic: text => diagnostics.push(text) });

    // Assert: the image is usable, the held guard is reported and the holder's claimed directory is left in place.
    assertPinned(images);
    assert.equal(diagnostics.length, 1);
    assert.match(diagnostics[0]!, /Another start is building the native programs/);
    assert.equal((await fs.readdir(buildRoot(root))).filter(name => name.endsWith('.claim')).length, 1);
    await refuses(holding, 'buildFailed');
  });

  it('sweeps interrupted builds it provably created and leaves foreign entries untouched', { timeout: 300000 }, async () => {
    // Arrange: a build process killed while its toolchain runs leaves a claimed directory with its owner record.
    const root = await installation();
    const untouched = await outsideTmp(root);
    const marker = path.join(scratch, `marker-${randomUUID()}`);
    const sleeping = await fakeToolchain({ build: 'sleep', marker });
    const child = spawn(process.execPath, [buildChild, root, sleeping], { shell: false, windowsHide: true, stdio: 'ignore' });
    const childExited = new Promise(resolve => { child.once('exit', resolve); });
    const toolchainPid = Number(await waitFor(marker));
    // The build process is killed before its toolchain, because a tree kill could end the toolchain first, and the build's own
    // cleanup would then remove the directory before the kill reached the build. The toolchain usually ends with the build
    // process, so its own kill may find it gone (exit 128).
    const taskkill = path.join(process.env['SystemRoot']!, 'System32', 'taskkill.exe');
    assert.equal(await run(taskkill, ['/F', '/PID', String(child.pid)], scratch, process.env), 0);
    await childExited;
    const toolchainKill = await run(taskkill, ['/F', '/PID', String(toolchainPid)], scratch, process.env);
    assert.ok(toolchainKill === 0 || toolchainKill === 128, `taskkill of the toolchain exited ${toolchainKill}`);
    assert.ok(await processGone(toolchainPid));
    const interrupted = (await fs.readdir(buildRoot(root))).filter(name => /^build-[0-9a-f]{32}$/.test(name));
    assert.equal(interrupted.length, 1);
    assert.ok(existsSync(path.join(buildRoot(root), interrupted[0]!, 'owner.json')));
    assert.deepEqual(await outsideTmp(root), untouched);

    // Arrange: one killed right after its directory create, one killed while writing its owner record, and foreign entries.
    const created = `build-${'a'.repeat(32)}`;
    await fs.writeFile(path.join(buildRoot(root), `${created}.claim`), '');
    await fs.mkdir(path.join(buildRoot(root), created));
    const writing = `build-${'b'.repeat(32)}`;
    await fs.writeFile(path.join(buildRoot(root), `${writing}.claim`), '');
    await fs.mkdir(path.join(buildRoot(root), writing));
    await fs.writeFile(path.join(buildRoot(root), writing, `owner.json.${'c'.repeat(32)}.tmp`), '{"vol');
    const foreign = `build-${'d'.repeat(32)}`;
    await fs.mkdir(path.join(buildRoot(root), foreign));
    await fs.writeFile(path.join(buildRoot(root), foreign, 'keep.txt'), 'foreign');
    await fs.writeFile(path.join(buildRoot(root), 'notes.txt'), 'foreign');
    const diagnostics: string[] = [];

    // Act
    const images = await ensureNativeImages({ build: true, root, onDiagnostic: message => diagnostics.push(message),
      ...withToolchain(await fakeToolchain({ build: 'copy', copyFrom: finished })) });

    // Assert
    assertPinned(images);
    assert.deepEqual((await fs.readdir(buildRoot(root))).sort(), [foreign, 'notes.txt'].sort());
    assert.equal(await fs.readFile(path.join(buildRoot(root), foreign, 'keep.txt'), 'utf8'), 'foreign');
    assert.equal(diagnostics.length, 2);
  });

  it('reports a consumer build through the nativeBuild phase and its build terminal', { timeout: 120000 }, async () => {
    // Arrange
    const built: StartupProgress[] = [];
    const failed: StartupProgress[] = [];
    const cached: StartupProgress[] = [];
    const root = await installation();

    // Act
    await prepareNativeImages(event => built.push(event), () => {}, { root, ...withToolchain(await fakeToolchain({ build: 'copy', copyFrom: finished })) });
    await prepareNativeImages(event => cached.push(event), () => {}, { root });
    await refuses(prepareNativeImages(event => failed.push(event), () => {}, { root: await installation(), ...withToolchain(await fakeToolchain({ build: 'fail' })) }), 'buildFailed');

    // Assert
    assert.deepEqual(built.map(event => [event.kind, event.phase]), [['phase', 'nativeBuild'], ['nativeHelperBuilt', null]]);
    assert.deepEqual(failed.map(event => [event.kind, event.phase]), [['phase', 'nativeBuild'], ['failed', null]]);
    assert.deepEqual(cached, []);
  });
});
