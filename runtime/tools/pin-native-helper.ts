// Developer workflow: rebuilds the native programs with the closed build environment, then rewrites the release manifest
// and the reviewed pins (the digests of the manifest and of both images) in compiled-image-release.ts and its test.
// A reviewer verifies a pin by running this tool on the same commit and comparing the result.
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { goToolchain, manifestFile, nativeProgramNames, nativePrograms } from '../src/compiled-image-release.ts';
import { canonicalInstallationRoot, compilePrograms, nativeSourceDigest, nativeSourcePaths } from '../src/native-image.ts';

const root = canonicalInstallationRoot();
const directory = path.join(root, '.tmp', `native-pin-${randomBytes(16).toString('hex')}`);
mkdirSync(directory, { recursive: true });
try {
  const outputs = await compilePrograms(root, directory, nativeProgramNames);
  const pins = nativeProgramNames.map((name, index) => {
    const image = readFileSync(outputs[index]!);
    return { name, file: nativePrograms[name].file, bytes: image.length, sha256: createHash('sha256').update(image).digest('hex') };
  });
  const sources = nativeSourcePaths(root).map(source => ({ path: source, sha256: nativeSourceDigest(root, source) }));
  const manifest = { compiledImagesVersion: 3, toolchain: { name: goToolchain.name, version: goToolchain.version, target: goToolchain.target,
    flags: [...goToolchain.flags] }, sources, ...Object.fromEntries(pins.map(({ name, ...pin }) => [name, pin])) };
  const manifestBytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  writeFileSync(path.join(root, manifestFile), manifestBytes);
  const generation = createHash('sha256').update(manifestBytes).digest('hex');
  const constants = [['compiledImageGeneration', generation], ...pins.map(pin => [pin.name === 'helper' ? 'nativeHelperSha256' : 'companionCoreSha256', pin.sha256])] as const;
  // The pins are rewritten by name, never by value: two pins can hold the same placeholder.
  for (const relative of ['runtime/src/compiled-image-release.ts', 'runtime/test/compiled-image-release.test.ts']) {
    const location = path.join(root, relative);
    let text: string;
    try { text = readFileSync(location, 'utf8'); }
    catch { continue; }
    for (const [constant, digest] of constants) { text = text.replace(new RegExp(`(${constant} = ')[0-9a-f]{64}(')`, 'g'), `$1${digest}$2`); }
    writeFileSync(location, text);
  }
  console.log(`manifest ${generation} (${sources.length} sources)`);
  for (const pin of pins) { console.log(`${pin.name} ${pin.sha256} (${pin.bytes} bytes)`); }
} finally { rmSync(directory, { recursive: true, force: true }); }
