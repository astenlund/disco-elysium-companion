import path from 'node:path';

import { nativePrograms } from './compiled-image-release.ts';
import { ConfigurationError } from './config.ts';
import { nativeBuildDirectoryName, nativeBuildFolder, toolchainTemporaryFolder } from './native-build-folder.ts';

/**
 * The longest working directory Windows starts a process in. Measured on the Go helper path, where the broker and the
 * owned child both start in the companion root: 258 characters launched and 259 failed, and a plain Node spawn agrees.
 */
export const maxLaunchDirectoryLength = 258;

/**
 * The longest executable path Node's child_process.spawn starts, measured on the same host: 259 characters started and
 * 260 failed. It bounds the helper image, which the runtime starts through Node spawn. The Go broker's StartProcess,
 * which starts owned children, started 270-character paths on that host, so this does not bound what the broker starts.
 */
export const maxLaunchExecutableLength = 259;

/**
 * The longest folder for temporary files that the Go toolchain builds with, measured on the same host with go1.26.0: 260
 * characters built. With 261 characters or more, `go build` started no compiler and hung until the deadline of the build.
 */
export const maxToolchainTemporaryLength = 260;

/**
 * Why a launch from `relative` beneath the companion root cannot start, or null when it can. The message gives the root's
 * length against the longest root this launch allows, since moving the root is the remedy, and never names the path.
 */
export function launchDirectoryRefusal(root: string, relative = ''): string | null {
  const rootLength = path.win32.resolve(root).length;
  const allowed = maxLaunchDirectoryLength - (path.win32.resolve(root, relative).length - rootLength);
  if (rootLength <= allowed) { return null; }

  return `The companion root has ${rootLength} characters, but this launch needs one of at most ${allowed}: Windows cannot start a process in a working directory longer than ${maxLaunchDirectoryLength} characters. Move the companion root to a shorter path.`;
}

/** Refuses, as an invalid configuration, a companion root too long for a launch from `relative` beneath it. */
export function admitLaunchRoot(root: string, relative = ''): void {
  const refusal = launchDirectoryRefusal(root, relative);
  if (refusal !== null) { throw new ConfigurationError(refusal); }
}

/** Why Node spawn cannot start the helper image at `file`, or null when it can. The message gives lengths only, never the path. */
export function launchExecutableRefusal(file: string): string | null {
  const length = path.win32.resolve(file).length;
  if (length <= maxLaunchExecutableLength) { return null; }

  return `The helper image path has ${length} characters, but the runtime cannot start the helper image from a path longer than ${maxLaunchExecutableLength} characters. Move the companion root to a shorter path.`;
}

/** Refuses, as an invalid configuration, a helper image whose path is too long for Node spawn to start. */
export function admitLaunchExecutable(file: string): void {
  const refusal = launchExecutableRefusal(file);
  if (refusal !== null) { throw new ConfigurationError(refusal); }
}

const launchDepth = (relative: string): number => path.win32.join('', relative).length + 1;

/** The longest companion root that one use of the paths below it allows, and why a longer root fails. */
interface RootLimit { readonly bound: number; readonly reason: string }

const workingDirectoryLimit = (relative: string): RootLimit => ({
  bound: maxLaunchDirectoryLength - launchDepth(relative),
  reason: `Windows cannot start a process in a working directory longer than ${maxLaunchDirectoryLength} characters`,
});

/**
 * The limits that need no configuration: the helper build in its module directory as a working directory, the helper
 * image as an executable, and the toolchain's temporary folder in a build directory. The root itself, the core module and
 * the core image lie less deep, so they never decide the bound.
 */
const runtimeLimits: readonly RootLimit[] = [
  {
    bound: maxToolchainTemporaryLength - launchDepth(path.win32.join(nativeBuildFolder, nativeBuildDirectoryName('0'.repeat(32)), toolchainTemporaryFolder)),
    reason: `the Go toolchain cannot build the native programs when the path of its temporary folder is longer than ${maxToolchainTemporaryLength} characters`,
  },
  workingDirectoryLimit(nativePrograms.helper.module),
  {
    bound: maxLaunchExecutableLength - launchDepth(nativePrograms.helper.file),
    reason: `the runtime cannot start the helper image from a path longer than ${maxLaunchExecutableLength} characters`,
  },
];

/** The limit that decides: the shortest one of `runtimeLimits` and, for a known adapter, the working directory of the core's adapter commands. */
function decidingLimit(adapter?: string): RootLimit {
  const limits = adapter === undefined ? runtimeLimits : [...runtimeLimits, workingDirectoryLimit(path.win32.join('adapters', adapter))];
  return limits.reduce((shortest, limit) => limit.bound < shortest.bound ? limit : shortest);
}

/** The part of the installation bound that needs no configuration. */
export function runtimeRootBound(): number { return decidingLimit().bound; }

/**
 * The longest companion root that the runtime can build its native programs below and start its processes from. Adapter
 * tools inside the core-resolved release folder sit deeper than this bound allows for; the core refuses a root too long
 * for them, with the reason companion-root-too-long, when it resolves the adapter configuration.
 */
export function installationRootBound(adapter: string): number { return decidingLimit(adapter).bound; }

/**
 * Refuses, as an invalid configuration, a companion root longer than `installationRootBound(adapter)`, or than
 * `runtimeRootBound()` when no adapter is known. The message names that one bound and the limit behind it.
 */
export function admitInstallationRoot(root: string, adapter?: string): void {
  const rootLength = path.win32.resolve(root).length;
  const { bound, reason } = decidingLimit(adapter);
  if (rootLength <= bound) { return; }

  throw new ConfigurationError(`The companion root has ${rootLength} characters, but this installation needs one of at most ${bound}: ${reason}. Move the companion root to a shorter path.`);
}
