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
const compiledImageGeneration = '9bcc4df58bd4f67a2ec8ea17905a753cc1e87ea7547aa8e000f93abbb2649d19';
const nativeHelperSha256 = '3d8a4a21a51a2fca1d7c8e989f2570422d834f53906785f47f65302adc1c4912';
const companionCoreSha256 = '568e72cf34b2ab547f7ca3e80c0604732ea50de8cd2f66480f280bcb55a9fcd7';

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
