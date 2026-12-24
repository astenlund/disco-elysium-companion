import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { goToolchain } from './go-toolchain.ts';
import { asInteger, hasExactKeys, isLowerHex, jsonBudgets, parseStrictJson, type JsonValue } from './json.ts';
import { NativeHelperUnavailableError } from './native-helper-error.ts';

/** The reviewed pins: the digests of the release manifest and of both images. The pin tool rewrites them together. */
export const compiledImageGeneration = 'b63772e16ea235575cfad4716f2c69bd25986095d886eb93fc889110a5229bec';
export const nativeHelperSha256 = '0b55d60ecf3c99860300b5c34fa3f7b4d2e2389217ec0deab02c68658b800a8a';
export const companionCoreSha256 = '9e5333e9e1f3e2ae901f7dc69eb0d01d430b93a8bb6794cc4f34ddca871929b4';

export const manifestFile = 'runtime/native/compiled-images.json';
export { goToolchain };
const maximumImageBytes = 33_554_432;

/** One program that the build step compiles: its Go module and the file that its image is published as. */
export interface NativeProgram { readonly module: string; readonly file: string }
export const nativePrograms = {
  helper: { module: 'runtime/native/helper', file: 'runtime/native/companion-helper.exe' },
  core: { module: 'core/native', file: 'core/companion-core.exe' },
} as const satisfies Record<string, NativeProgram>;
export type NativeProgramName = keyof typeof nativePrograms;
export const nativeProgramNames = Object.keys(nativePrograms) as readonly NativeProgramName[];
/** The Go modules whose files the images are built from. The helper also uses packages of the core module. */
export const nativeSourceModules: readonly string[] = [nativePrograms.core.module, nativePrograms.helper.module];

export interface NativeSource { readonly path: string; readonly sha256: string }
export interface ImagePin { readonly bytes: number; readonly sha256: string }
export interface NativeRelease {
  readonly generation: string;
  readonly sources: readonly NativeSource[];
  readonly images: Readonly<Record<NativeProgramName, ImagePin>>;
}

function sourceMismatch(): NativeHelperUnavailableError { return new NativeHelperUnavailableError('sourceMismatch'); }

function sourceList(value: JsonValue | undefined): readonly NativeSource[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 256) { throw sourceMismatch(); }
  return value.map(source => {
    if (!hasExactKeys(source, ['path', 'sha256']) || typeof source['path'] !== 'string' || !isLowerHex(source['sha256'], 64)) { throw sourceMismatch(); }
    const location = source['path'];
    if (!nativeSourceModules.some(module => location.startsWith(`${module}/`))) { throw sourceMismatch(); }
    return { path: location, sha256: source['sha256'] };
  });
}

function imagePin(value: JsonValue | undefined, program: NativeProgram, expected: string): ImagePin {
  if (!hasExactKeys(value, ['file', 'bytes', 'sha256']) || value['file'] !== program.file || value['sha256'] !== expected) { throw sourceMismatch(); }
  const bytes = asInteger(value['bytes']);
  if (bytes === undefined || bytes < 1 || bytes > maximumImageBytes) { throw sourceMismatch(); }
  return { bytes, sha256: expected };
}

/**
 * Parses manifest bytes whose digest must equal the reviewed generation pin. A changed manifest is a checkout that no
 * longer matches its review, so it refuses with the source-digest reason.
 */
export function parseNativeRelease(bytes: Uint8Array): NativeRelease {
  const generation = createHash('sha256').update(bytes).digest('hex');
  if (generation !== compiledImageGeneration) { throw sourceMismatch(); }
  let value: JsonValue;
  try { value = parseStrictJson(bytes); }
  catch { throw sourceMismatch(); }
  if (!hasExactKeys(value, ['compiledImagesVersion', 'toolchain', 'sources', 'helper', 'core']) || asInteger(value['compiledImagesVersion']) !== 3
    || !hasExactKeys(value['toolchain'], ['name', 'version', 'target', 'flags'])) { throw sourceMismatch(); }
  const toolchain = value['toolchain'];
  const flags = toolchain['flags'];
  if (toolchain['name'] !== goToolchain.name || toolchain['version'] !== goToolchain.version || toolchain['target'] !== goToolchain.target
    || !Array.isArray(flags) || flags.length !== goToolchain.flags.length || flags.some((flag, index) => flag !== goToolchain.flags[index])) { throw sourceMismatch(); }
  return { generation, sources: sourceList(value['sources']),
    images: { helper: imagePin(value['helper'], nativePrograms.helper, nativeHelperSha256), core: imagePin(value['core'], nativePrograms.core, companionCoreSha256) } };
}

export function readNativeRelease(root: string): NativeRelease {
  let bytes: Buffer;
  try { bytes = readFileSync(path.join(root, manifestFile)); }
  catch { throw sourceMismatch(); }
  if (bytes.length > jsonBudgets.config.maxBytes) { throw sourceMismatch(); }
  return parseNativeRelease(bytes);
}
