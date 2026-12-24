import path from 'node:path';

/** The folder below the companion root that holds the build directories of the native programs. */
export const nativeBuildFolder = path.join('.tmp', 'native-build');

/** The folder of a build directory that the Go toolchain gets as `TEMP` and `TMP`. */
export const toolchainTemporaryFolder = 'temp';

/** The name of the build directory with the identifier `id`, which is 32 hexadecimal digits. */
export const nativeBuildDirectoryName = (id: string): string => `build-${id}`;
