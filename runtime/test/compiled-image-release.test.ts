import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { companionCoreSha256 as releaseCore, compiledImageGeneration as releaseGeneration, manifestFile, nativeHelperSha256 as releaseHelper, nativeProgramNames,
  parseNativeRelease, readNativeRelease } from '../src/compiled-image-release.ts';
import { NativeHelperUnavailableError } from '../src/native-helper-error.ts';
import { canonicalInstallationRoot, compilePrograms, nativeSourcePaths, verifyNativeSources } from '../src/native-image.ts';

// The reviewed pins, repeated here so a pin change is visible in review; the pin tool rewrites both copies.
const compiledImageGeneration = 'e40d5c39d4022c225b0fbf29e5894a2e0629d9598c09c34e6d01dcba1f9803b4';
const nativeHelperSha256 = '951db6e2598067074152c519b2bab8ffc7467a66a57b9ceb258d7ec59176dfbe';
const companionCoreSha256 = '794ed4e030a8a5d27150feef106c6fe983f4777fcefdb4bcdc632511bddb64b3';

const root = canonicalInstallationRoot();

test('the release manifest binds the reviewed pins and the checkout source set', async () => {
  // Arrange
  const bytes = await fs.readFile(path.join(root, manifestFile));

  // Act
  const parsed = parseNativeRelease(bytes);

  // Assert
  assert.equal(bytes.includes(13), false);
  assert.equal(releaseGeneration, compiledImageGeneration);
  assert.equal(releaseHelper, nativeHelperSha256);
  assert.equal(releaseCore, companionCoreSha256);
  assert.equal(parsed.generation, compiledImageGeneration);
  assert.equal(parsed.images.helper.sha256, nativeHelperSha256);
  assert.equal(parsed.images.core.sha256, companionCoreSha256);
  assert.deepEqual(readNativeRelease(root), parsed);
  assert.deepEqual(parsed.sources.map(source => source.path), nativeSourcePaths(root));
  verifyNativeSources(root, parsed);
});

test('a changed manifest refuses with the source-digest reason', async () => {
  // Arrange
  const changed = Buffer.from(await fs.readFile(path.join(root, manifestFile)));
  changed[changed.length - 1] = 32;

  // Act
  const attempt = () => parseNativeRelease(changed);

  // Assert
  assert.throws(attempt, error => error instanceof NativeHelperUnavailableError && error.reason === 'sourceMismatch');
});

test('a build into a private .tmp location reproduces the pinned images', { timeout: 900000 }, async () => {
  // Arrange
  const directory = path.join(root, '.tmp', `native-reproduce-${randomBytes(16).toString('hex')}`);
  await fs.mkdir(directory, { recursive: true });
  try {
    // Act
    const outputs = await compilePrograms(root, directory, nativeProgramNames);

    // Assert
    const { images } = readNativeRelease(root);
    for (const [index, name] of nativeProgramNames.entries()) {
      const bytes = await fs.readFile(outputs[index]!);
      assert.deepEqual({ bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') }, images[name]);
    }
  } finally { await fs.rm(directory, { recursive: true, force: true }); }
});
