import { goToolchain } from './go-toolchain.ts';

/** Every reason a native helper refusal can carry, each with its own remedy; the toolchain remedies name the pinned version. */
export const nativeHelperReasons = {
  admission: 'The installation folder, its .tmp folder, core or runtime/native is not an ordinary directory. Run the companion from an ordinary directory.',
  toolchainMissing: `Go is not on PATH. Install Go ${goToolchain.version} and retry.`,
  toolchainVersion: `The Go on PATH is not ${goToolchain.version}. Install Go ${goToolchain.version} and retry.`,
  sourceMismatch: 'The native sources do not match the reviewed manifest. Restore a committed checkout and retry.',
  outputMismatch: `A native program built with Go ${goToolchain.version} does not match its reviewed pin. Report this; the build is not reproducible here.`,
  buildFailed: `The build of the native programs failed or timed out with Go ${goToolchain.version}. Check the toolchain and retry.`,
  buildGuardHeld: 'Another start is building the native programs. Retry when that build finishes.',
  publicationFailed: 'A built native program could not be published. Close any running chat and retry.',
  imageInUse: 'A native program image cannot be read or replaced. Close the process that holds it, such as a running chat, and retry. If no process holds it, check the access rights to the file and its folder.',
  imageAbsent: 'A native program image is absent. Run chat once to build it.',
  imagePinMismatch: 'A native program image does not match its pin. Run chat once to rebuild it.',
  serviceStart: 'The native helper service did not start or verify. Rerun chat, which rebuilds the image when it fails its pin.',
  imageIdentityMismatch: 'The running native helper image differs from the one verified before launch. Rerun chat, which rebuilds the image when it fails its pin.',
  bindFailed: 'The native helper could not bind this scope. End any other runtime of this scope and retry.',
  unavailable: 'The native helper service can no longer serve: its single restart is spent, a replacement failed or could not observe its retired service exit, or it was closed. Restart the runtime.',
} as const;

export type NativeHelperReason = keyof typeof nativeHelperReasons;

/** The one native helper refusal: code nativeHelperUnavailable with one reason from the closed list. */
export class NativeHelperUnavailableError extends Error {
  override readonly name = 'NativeHelperUnavailableError';
  readonly code = 'nativeHelperUnavailable';
  readonly reason: NativeHelperReason;

  /** A detail, such as the build directory a leftover process holds, follows the reason's remedy in the message. */
  constructor(reason: NativeHelperReason, detail?: string, options?: ErrorOptions) {
    super(detail === undefined ? nativeHelperReasons[reason] : `${nativeHelperReasons[reason]} ${detail}`, options);
    this.reason = reason;
  }
}

/**
 * The exhausted-helper classification of a reported failure. While the helper reports itself exhausted, a failure that is
 * itself a helper refusal keeps its reason and any other becomes the unavailable refusal, keeping the failure as its
 * cause; otherwise the failure is returned unchanged. Exhaustion is read from the helper, never from a cause chain.
 */
export function classifyHelperFailure(failure: unknown, helper: { readonly exhausted: boolean } | null): unknown {
  if (helper === null || !helper.exhausted || failure instanceof NativeHelperUnavailableError) { return failure; }

  return new NativeHelperUnavailableError('unavailable', undefined, { cause: failure });
}

export type SettledStep<T> = { readonly value: T } | { readonly failure: unknown };

/**
 * Runs the cleanup that follows a settled step. A cleanup that fails while the helper reports itself exhausted failed
 * because the helper cannot serve, so an earlier failure stands; any other cleanup failure replaces the outcome. Every
 * reported failure then takes the exhausted-helper classification.
 */
export async function finishAfterCleanup<T>(outcome: SettledStep<T>, cleanup: () => Promise<void>, helper: { readonly exhausted: boolean }): Promise<T> {
  let settled = outcome;
  try { await cleanup(); }
  catch (cleanupFailure) { if (!('failure' in settled) || !helper.exhausted) { settled = { failure: cleanupFailure }; } }
  if ('failure' in settled) { throw classifyHelperFailure(settled.failure, helper); }

  return settled.value;
}
