import { realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { openBackend, readBackendStatus } from './backend/index.ts';
import type { BackendCommand, BackendStartup, CapacityRewindResult } from './backend/api.ts';
import { ReleaseRefusedError } from './backend/consumer.ts';
import { capacitySlot, RuntimeCapacityError, unknownCapacityOwed, type CapacityOwed } from './capacity.ts';
import { ConfigurationError, loadRuntimeConfig } from './config.ts';
import { journalFailureReason } from './journal.ts';
import { admitInstallationRoot } from './launch-directory.ts';
import { classifyHelperFailure, finishAfterCleanup, NativeHelperUnavailableError } from './native-helper-error.ts';
import { ensureNativeImages, type NativeImageOptions, type NativeImages } from './native-image.ts';
import { createChatRuntime } from './runtime.ts';
import { formatStartupProgress, quietStartupProgress, StartupProgressReporter, type StartupProgressSink } from './startup-progress.ts';
import { capacityRemedy, formatCapacity, formatCapacityOwed, formatJournalForeignEntry, journalEventsForeignEntryRemedy, runTextClient } from './text-client.ts';

export type CliCommand = BackendCommand | { readonly kind: 'status' };
export function parseCommand(args: readonly string[]): CliCommand | null {
  if (args.length === 0) { return { kind: 'chat' }; }
  if (args.length === 1 && (args[0] === 'chat' || args[0] === 'status' || args[0] === 'repair')) { return { kind: args[0] }; }
  if (args[0] === 'consumer' && (args[1] === 'runtime' || args[1] === 'bridge')
    && (args.length === 2 || args.length === 3 && args[1] === 'bridge' && args[2] === '--abandon-undelivered')) {
    return { kind: 'consumer', owner: args[1], abandonUndelivered: args.length === 3 };
  }
  return null;
}

export const verboseFlag = '--verbose';

/** Parses a command line whose chat command may end with the verbose flag, which shows every startup phase. */
export function parseInvocation(args: readonly string[]): { readonly command: CliCommand; readonly verbose: boolean } | null {
  const verbose = args.at(-1) === verboseFlag;
  const command = parseCommand(verbose ? args.slice(0, -1) : args);
  if (command === null || verbose && command.kind !== 'chat') { return null; }

  return { command, verbose };
}

/** The startup progress sink on stderr: every event with the verbose flag, otherwise the quiet selection. */
export function consoleProgressSink(verbose: boolean): StartupProgressSink {
  const render = (text: string): void => { process.stderr.write(`${text}\n`); };

  return verbose ? event => { render(formatStartupProgress(event)); } : quietStartupProgress(render);
}

function capacityRewindExtentVerified(result: CapacityRewindResult | null): boolean {
  if (result === null) { return true; }
  if (result.affectedEvents === null) { return false; }
  if (result.affectedEvents === 0) { return result.fromSequence === null && result.throughSequence === null; }
  return result.fromSequence !== null && result.throughSequence !== null;
}

export function operatorExitCode(kind: 'consumer' | 'repair', result: BackendStartup): number {
  if (!result.requiredWorkCompleted) { return 1; }
  if (kind === 'consumer') { return result.consumerResult?.success === true ? 0 : 1; }
  return result.notOwner || !capacityRewindExtentVerified(result.capacityRewind) ? 1 : 0;
}

export function formatCapacityError(error: RuntimeCapacityError, owed: CapacityOwed = unknownCapacityOwed()): string {
  const slot = capacitySlot(error);
  const transition = error.transition ?? 'unclassified';
  const diagnosis = slot.state === 'unavailable' ? `capacity unavailable (${transition}: ${slot.reason})` : `capacity exhausted (${transition}: ${slot.dimensions.join(', ')})`;
  return `${diagnosis}; owed: ${formatCapacityOwed(owed)}`;
}

export function formatCliError(error: unknown): string {
  if (error instanceof NativeHelperUnavailableError) { return `${error.code} (${error.reason}): ${error.message}`; }
  if (error instanceof ReleaseRefusedError) { return error.details.length === 0 ? `${error.code}: ${error.message}` : `${error.code}: ${error.message} Reasons: ${error.details.join(', ')}.`; }
  // Any operator path that failed on a foreign journal/events entry, the bridge refusal or a hand-over or abandon release
  // reading the journal, names that reason and its remedy.
  if (journalFailureReason(error) === 'journalForeignEntry') { return `journalForeignEntry: ${(error as Error).message} ${journalEventsForeignEntryRemedy}`; }
  const code = error !== null && typeof error === 'object' && 'code' in error && typeof error.code === 'string' ? error.code : 'runtimeUnavailable';
  const capacity = error instanceof RuntimeCapacityError ? error : error instanceof Error && error.cause instanceof RuntimeCapacityError ? error.cause : null;
  if (capacity === null) { return `${code}: ${error instanceof Error ? error.message : 'Runtime operation failed.'}`; }
  // No status readout precedes this line, so it carries the remedy of an unavailable refusal itself.
  const slot = capacitySlot(capacity);

  return slot.state === 'unavailable' ? `${code}: ${formatCapacityError(capacity)}. ${capacityRemedy(slot.reason)}` : `${code}: ${formatCapacityError(capacity)}`;
}

export function formatCapacityRewind(result: CapacityRewindResult | null): string {
  if (result === null) { return 'capacity rewind: none selected or resumed'; }
  const count = (value: number | null): string => value === null ? 'unknown' : String(value);
  const verified = capacityRewindExtentVerified(result);
  const range = !verified ? 'unknown' : result.affectedEvents === 0 ? 'none' : `${result.fromSequence}..${result.throughSequence}`;
  const certainty = verified ? '' : '; extent unverified; repair incomplete';
  return `capacity rewind: affectedEvents=${verified ? count(result.affectedEvents) : 'unknown'}; inclusiveRange=${range}; retainedHandoffs=${count(result.retainedHandoffs)}; replayableHandoffs=${count(result.replayableHandoffs)}; presentationRetiredHandoffs=${count(result.presentationRetiredHandoffs)}; survivingCoreRecords=${count(result.survivingCoreRecords)}${certainty}`;
}

/**
 * The native build step of chat, consumer and repair: verifies the native sources and images, building an image when it
 * is absent or fails its pin. Its own reporter emits nativeBuild only while a build runs and ends with the build terminal.
 * The image options exist for tests, which build into a copied installation.
 */
export async function prepareNativeImages(progressSink: StartupProgressSink, diagnose: (text: string) => void,
  imageOptions: Omit<NativeImageOptions, 'build' | 'onBuildStart' | 'onDiagnostic'> = {}): Promise<NativeImages> {
  const progress = new StartupProgressReporter(progressSink);
  let building = false;
  try {
    const images = await ensureNativeImages({ ...imageOptions, build: true, onBuildStart: () => { building = true; progress.phase('nativeBuild'); }, onDiagnostic: diagnose });
    if (building) { progress.finish('nativeHelperBuilt'); } else { progress.cancel(); }
    return images;
  } catch (error) {
    if (building) { progress.finish('failed'); } else { progress.cancel(); }
    throw error;
  }
}

/**
 * The companion root in its canonical final-path spelling, which the helper service is started with, so the guard, scope
 * and service see one spelling of a junction, substituted drive or short name. A root that cannot be resolved stays as
 * given, so its own admission refuses it as before.
 */
function canonicalCompanionRoot(root: string): string {
  try { return realpathSync.native(root); }
  catch { return root; }
}

/**
 * Every command starts processes below the root, so a root too long for the launches installationRootBound covers is
 * refused before the build step. A configuration that cannot be read still gets the configuration-free part of that
 * bound, and then defers to the command's own read, which refuses it at the point it always has.
 */
async function admitCommandRoot(companionRoot: string): Promise<void> {
  let adapter: string;
  try { adapter = (await loadRuntimeConfig(path.join(companionRoot, 'runtime', 'companion.config.json'))).adapter; }
  catch (error) {
    if (!(error instanceof ConfigurationError)) { throw error; }
    admitInstallationRoot(companionRoot);
    return;
  }
  admitInstallationRoot(companionRoot, adapter);
}

async function runCliInternal(args: readonly string[], givenRoot: string,
  write: (text: string) => void, givenSink: StartupProgressSink | undefined, diagnose: (text: string) => void): Promise<number> {
  const invocation = parseInvocation(args);
  if (invocation === null) { write(`Usage: chat [${verboseFlag}] | status | consumer <runtime|bridge> [--abandon-undelivered] | repair`); return 2; }
  const { command } = invocation;
  const progressSink = givenSink ?? consoleProgressSink(invocation.verbose);
  const companionRoot = canonicalCompanionRoot(givenRoot);
  await admitCommandRoot(companionRoot);
  if (command.kind === 'status') {
    write(JSON.stringify(await readBackendStatus(companionRoot)));
    write('Consumer, freshness, operational warnings, watcher, provider, window recovery and capacity are available only in the running chat client.');
    return 0;
  }
  if (command.kind === 'chat') {
    const images = await prepareNativeImages(progressSink, diagnose);
    const progress = new StartupProgressReporter(progressSink);
    try {
      const runtime = await createChatRuntime(companionRoot, phase => progress.phase(phase), {}, images);
      if (runtime.result === 'notOwner') { progress.finish('notOwner'); write('notOwner: Continue in the bridge client, or explicitly run consumer runtime to hand ownership over.'); return 1; }
      if (runtime.result === 'providerUnavailable') { progress.finish('providerUnavailable'); write('providerUnavailable: The provider could not start.'); return 1; }
      await runChatClient(runtime, host => runTextClient(host, { onAttached: () => progress.finish('ready') }));
      return 0;
    } catch (error) { progress.finish('failed'); throw error; }
  }
  if (command.kind === 'repair') { write('Repair may set aside undelivered journal changes if a capacity rewind is admitted, then disclose missing history with a current-state resync. Surviving exact core records remain replayable under their retained bindings. No capacity rewind is yet known.'); }
  const nativeImages = await prepareNativeImages(progressSink, diagnose);
  const backend = await openBackend({ companionRoot, nativeImages });
  const helper = backend.supervisor.nativeHelper;
  // Operator commands print no status line, so the journal/events remedy follows the capacity readout instead.
  const writeJournalForeignEntry = (): void => {
    const remedy = formatJournalForeignEntry(backend.status);
    if (remedy !== null) { write(remedy); }
  };
  let outcome: OperatorOutcome;
  try {
    const result = await backend.startup(command);
    const exitCode = operatorExitCode(command.kind, result);
    write(JSON.stringify(command.kind === 'consumer' ? { consumerResult: result.consumerResult ?? { result: 'consumerUnavailable' }, requiredWorkCompleted: result.requiredWorkCompleted, status: backend.status }
      : { result: result.notOwner ? 'notOwner' : exitCode === 0 ? 'completed' : 'incomplete', capacityRewind: result.capacityRewind, status: backend.status }));
    write(formatCapacity(backend.status.capacity));
    writeJournalForeignEntry();
    if (command.kind === 'repair') { write(formatCapacityRewind(result.capacityRewind)); }
    outcome = { exitCode };
  } catch (error) {
    if (error instanceof RuntimeCapacityError && !helper.exhausted) {
      write(formatCapacity(backend.status.capacity)); writeJournalForeignEntry(); write(formatCapacityError(error, backend.status.capacity.owed)); outcome = { exitCode: 1 };
    } else { outcome = { failure: error }; }
  }
  return finishOperatorRun(outcome, () => backend.shutdown(true), helper);
}

export type OperatorOutcome = { readonly exitCode: number } | { readonly failure: unknown };

/** @internal Shuts an operator command's backend down after its startup settled, under the cleanup rule of `finishAfterCleanup`. */
export async function finishOperatorRun(outcome: OperatorOutcome, shutdown: () => Promise<void>, helper: { readonly exhausted: boolean }): Promise<number> {
  return finishAfterCleanup('failure' in outcome ? outcome : { value: outcome.exitCode }, shutdown, helper);
}

/** @internal Runs chat's client on its started runtime; a failure, its shutdown's included, takes the exhausted-helper classification. */
export async function runChatClient<H>(runtime: { readonly host: H; readonly helper: { readonly exhausted: boolean } }, client: (host: H) => Promise<void>): Promise<void> {
  try { await client(runtime.host); }
  catch (error) { throw classifyHelperFailure(error, runtime.helper); }
}

export async function runCli(args: readonly string[], companionRoot = fileURLToPath(new URL('../../', import.meta.url)),
  write: (text: string) => void = text => { process.stdout.write(`${text}\n`); },
  progressSink?: StartupProgressSink,
  diagnose: (text: string) => void = text => { process.stderr.write(`${text}\n`); }): Promise<number> {
  return runCliInternal(args, companionRoot, write, progressSink, diagnose);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try { process.exitCode = await runCli(process.argv.slice(2), path.win32.resolve(fileURLToPath(new URL('../../', import.meta.url)))); }
  catch (error) {
    process.stderr.write(`${formatCliError(error)}\n`);
    process.exitCode = 1;
  }
}
