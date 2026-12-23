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
const compiledImageGeneration = '8e4eed0763893e78bd9a30cb3f4c48a813eab646d036cad3e32d4a3306213873';
const nativeHelperSha256 = '9bd74feab9251a19a65d058cac3dbdcd731871033a11e35174d800a282ee47e2';
const companionCoreSha256 = 'e01829c80c5272ddee2b082d327fe0364a4241ed2fbb42f062fa048d8088a71e';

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
