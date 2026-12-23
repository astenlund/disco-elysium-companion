import { randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import { processRunning } from './process-liveness.ts';
import { installStubAdapter, ownPrincipal, runCore } from './stub-adapter.ts';

/**
 * A private companion root. `close` removes the root. `retain` is for a teardown that cannot prove that the root's writers
 * stopped: it keeps the root for inspection. The first of the two to run decides the fixture's fate, and a later call of
 * either shares its completion.
 */
export interface CompanionFixture { readonly root: string; close(): Promise<void>; retain(): Promise<void> }

/** The file that keeps a retained root out of the stale sweep's reach. */
export const retainedRootMarker = '.retained-unverified-quiescence';

/** The root was kept because its writers were not proven stopped; it stays under `.tmp` until removed by hand. */
export class FixtureRetainedError extends Error {
  constructor(root: string) {
    super(`Fixture root .tmp/${path.basename(root)} was retained because its writers were not proven stopped; inspect it and remove it by hand.`);
    this.name = 'FixtureRetainedError';
  }
}

/**
 * What still stands at a fixture root after removal: a directory, with its entry count (null when unlistable) and a
 * bounded root-relative sample, or another kind of entry.
 */
export interface FixtureResidue { readonly kind: 'directory' | 'not-a-directory'; readonly remaining: number | null; readonly sample: readonly string[] }

/** The fixture root outlived its removal. The message names no path outside the root. */
export class FixtureResidueError extends Error {
  readonly residue: FixtureResidue;

  constructor(residue: FixtureResidue) {
    // Test reporters print only the message, so it carries the bounded, root-relative sample too.
    const sample = residue.sample.length === 0 ? '' : ` (${residue.sample.join(', ')})`;
    super(residue.kind === 'not-a-directory' ? 'Fixture root was not removed: an entry that is not a directory remains at its path.'
      : `Fixture root was not removed: ${residue.remaining ?? 'an unknown number of'} entries remain${sample}.`);
    this.name = 'FixtureResidueError';
    this.residue = residue;
  }
}

/** The observation fields a probe records for a failed fixture close, keeping the residue when there is one. */
export function fixtureCloseFailure(error: unknown): Record<string, unknown> {
  const name = error instanceof Error ? error.name : 'unknown';

  return error instanceof FixtureResidueError ? { fixtureCloseFailure: name, fixtureResidue: error.residue } : { fixtureCloseFailure: name };
}

const residueSampleLimit = 16;
const removalAttempts = 25;
const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const scratchParent = path.join(repository, '.tmp');
const rootName = /^runtime-fixture-([0-9]+)-[a-f0-9]{32}$/;

/** @internal Resolves when nothing stands at the root; otherwise rejects with what stands there. */
export async function assertRootRemoved(root: string): Promise<void> {
  let entry;
  try { entry = await fs.lstat(root); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') { return; }
    throw new Error('Fixture root removal could not be verified.', { cause: error });
  }
  if (!entry.isDirectory()) { throw new FixtureResidueError({ kind: 'not-a-directory', remaining: null, sample: [] }); }
  let names: string[];
  try { names = (await fs.readdir(root, { recursive: true })).map(name => name.replaceAll(path.sep, '/')).sort(); }
  catch {
    // A directory that cannot be listed is still residue, of unknown extent.
    throw new FixtureResidueError({ kind: 'directory', remaining: null, sample: [] });
  }
  throw new FixtureResidueError({ kind: 'directory', remaining: names.length, sample: names.slice(0, residueSampleLimit) });
}

/**
 * Removes the directory at a root and waits a bounded time for handles that close late. Whatever else stands at the path,
 * such as a junction that a test put there, is not the fixture's own and stays.
 */
async function removeRoot(root: string): Promise<void> {
  const entry = await fs.lstat(root).catch(() => null);
  if (entry?.isDirectory() === true) {
    // Windows can hold a file for a moment after its last writer ended. The retries of fs.rm multiply with every folder
    // level, so this loop bounds them. The residue check below reports what a failed removal leaves.
    for (let attempt = 0; attempt < removalAttempts; attempt++) {
      if (await fs.rm(root, { recursive: true, force: true }).then(() => true, () => false)) { break; }
      await delay(200);
    }
  }
  await assertRootRemoved(root);
}

/** @internal Removes the roots of test processes that ended before they closed their fixtures, except retained roots. */
export async function sweepStaleRoots(): Promise<void> {
  for (const entry of await fs.readdir(scratchParent, { withFileTypes: true })) {
    const creator = rootName.exec(entry.name)?.[1];
    if (creator === undefined || !entry.isDirectory() || processRunning(Number(creator))) { continue; }
    const root = path.join(scratchParent, entry.name);
    const retained = await fs.lstat(path.join(root, retainedRootMarker)).then(() => true, (error: NodeJS.ErrnoException) => error.code !== 'ENOENT');
    // A root that something still holds stays for a later sweep.
    if (!retained) { await fs.rm(root, { recursive: true, force: true }).catch(() => undefined); }
  }
}

async function writeContext(root: string, withEvent: boolean): Promise<void> {
  await fs.writeFile(path.join(root, 'scope.json'), '{"runtimeScopeVersion":1,"game":"game","principal":"principal"}');
  await fs.writeFile(path.join(root, 'state-safety.json'),
    `{"stateSafetyVersion":1,"generation":"${'1'.repeat(32)}","pendingCheck":null,"correction":null,"recoveryWitness":null}`);
  if (withEvent) {
    // An accepted event whose bytes the retired C# payload codec produced for the shared raw transport sample.
    await fs.mkdir(path.join(root, 'journal', 'events'), { recursive: true });
    await fs.copyFile(fileURLToPath(new URL('../fixtures/context-event-accepted.json', import.meta.url)), path.join(root, 'journal', 'events', '0000000000000001.json'));
  }
}

async function writeRuntime(root: string): Promise<void> {
  const runtime = path.join(root, 'runtime');
  await fs.mkdir(path.join(runtime, 'instructions'), { recursive: true });
  await fs.writeFile(path.join(runtime, 'companion.config.json'), JSON.stringify({ configVersion: 1, adapter: 'stub', game: 'stubgame',
    provider: { model: 'fixture-model', effort: 'medium', questionOverride: { model: 'fixture-override', effort: 'high' } }, watcher: { enabled: false } }));
  await fs.writeFile(path.join(root, 'CLAUDE.md'), 'Private runtime coordinator fixture. Use only supplied state.\n');
  await fs.copyFile(path.join(repository, 'runtime', 'instructions', 'runtime-mode.md'), path.join(runtime, 'instructions', 'runtime-mode.md'));
}

/** Makes the runtime the consumer of the root and, with a principal, publishes the state of its save as one record. */
async function giveToRuntime(root: string, principal: string | null): Promise<void> {
  await runCore(root, 'consumer', '-Owner', 'runtime');
  if (principal !== null) { await runCore(root, 'publish', '-Principal', principal); }
}

/** The principal of the record that the mode `state-event` publishes. */
export const stateEventPrincipal = 'S-1-5-21-1000-1001-1002-1003';

const stages = {
  empty: async () => {},
  core: installStubAdapter,
  'state-event': async root => { await installStubAdapter(root); await giveToRuntime(root, stateEventPrincipal); },
  context: root => writeContext(root, false),
  'context-event': root => writeContext(root, true),
  runtime: async root => { await installStubAdapter(root); await writeRuntime(root); },
  'runtime-owned': async root => { await installStubAdapter(root); await writeRuntime(root); await giveToRuntime(root, await ownPrincipal()); },
  'runtime-owned-empty': async root => { await installStubAdapter(root); await writeRuntime(root); await giveToRuntime(root, null); },
} as const satisfies Record<string, (root: string) => Promise<void>>;

let swept: Promise<void> | null = null;

/** Creates a private companion root under `.tmp` in one of the prepared states. */
export async function companionFixture(mode: keyof typeof stages = 'empty'): Promise<CompanionFixture> {
  await fs.mkdir(scratchParent, { recursive: true });
  await (swept ??= sweepStaleRoots());
  const root = path.join(scratchParent, `runtime-fixture-${process.pid}-${randomBytes(16).toString('hex')}`);
  await fs.mkdir(root);
  try { await stages[mode](root); }
  catch (error) {
    // The staging failure is what the test needs to see; a root that stays is for the next sweep.
    await removeRoot(root).catch(() => undefined);
    throw error;
  }
  let completion: Promise<void> | null = null;

  return {
    root,
    close(): Promise<void> { return completion ??= removeRoot(root); },
    retain(): Promise<void> {
      return completion ??= (async () => {
        await fs.writeFile(path.join(root, retainedRootMarker), 'Writers not proven stopped; inspect, then remove this root by hand.\n');
        throw new FixtureRetainedError(root);
      })();
    },
  };
}
