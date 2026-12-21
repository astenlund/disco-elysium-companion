import { spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

import { testChildEnvironment } from './contained-environment.ts';

/**
 * A companion root owned by a PowerShell host. `close` removes the root. `retain` is for a teardown that cannot prove the
 * root's writers stopped: it ends the host but keeps the root for inspection. The first of the two to run decides the
 * fixture's fate, and a later call of either shares its completion.
 */
export interface CompanionFixture { readonly root: string; close(): Promise<void>; retain(): Promise<void> }

/** The file that keeps a retained root out of the stale sweep's reach; `Clear-StaleScratchRoots` checks the same name. */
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
 * bounded root-relative sample; another kind of entry; or residue the host reported in a form that could not be read.
 */
export interface FixtureResidue { readonly kind: 'directory' | 'not-a-directory' | 'unknown'; readonly remaining: number | null; readonly sample: readonly string[] }

/**
 * The fixture root outlived its removal; distinct from a host failure, and its message names no path. `hostExitCode` is
 * how the host ended (null when it was killed), so a residue left behind a failed host keeps both facts apart.
 */
export class FixtureResidueError extends Error {
  readonly residue: FixtureResidue;
  readonly hostExitCode: number | null;

  constructor(residue: FixtureResidue, hostExitCode: number | null) {
    // Test reporters print only the message, so it carries the bounded, root-relative sample too.
    const sample = residue.sample.length === 0 ? '' : ` (${residue.sample.join(', ')})`;
    super(residue.kind === 'not-a-directory' ? 'Fixture root was not removed: an entry that is not a directory remains at its path.'
      : `Fixture root was not removed: ${residue.remaining ?? 'an unknown number of'} entries remain${sample}.`);
    this.name = 'FixtureResidueError';
    this.residue = residue;
    this.hostExitCode = hostExitCode;
  }
}

/** The observation fields a probe records for a failed fixture close, keeping the residue when there is one. */
export function fixtureCloseFailure(error: unknown): Record<string, unknown> {
  const name = error instanceof Error ? error.name : 'unknown';

  return error instanceof FixtureResidueError ? { fixtureCloseFailure: name, fixtureResidue: error.residue, fixtureHostExitCode: error.hostExitCode } : { fixtureCloseFailure: name };
}

const residueExitCode = 3;
const retainedExitCode = 4;
const residueSampleLimit = 16;

function reportedResidue(stderr: string): FixtureResidue {
  const last = stderr.trimEnd().split(/\r?\n/).at(-1) ?? '';
  try {
    const value = (JSON.parse(last) as { fixtureResidue?: { kind?: unknown; remaining?: unknown; sample?: unknown } }).fixtureResidue;
    const sample = Array.isArray(value?.sample) ? value.sample.filter((entry): entry is string => typeof entry === 'string') : [];

    return { kind: value?.kind === 'not-a-directory' ? 'not-a-directory' : 'directory', remaining: typeof value?.remaining === 'number' ? value.remaining : null, sample };
  }
  catch {
    // A residue exit whose report cannot be read is still residue, of unknown extent.
    return { kind: 'unknown', remaining: null, sample: [] };
  }
}

/**
 * @internal Resolves when nothing stands at the root; otherwise rejects with what stands there, tagged with how the
 * host ended.
 */
export async function assertRootRemoved(root: string, hostExitCode: number | null = 0): Promise<void> {
  let entry;
  try { entry = await fs.lstat(root); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') { return; }
    throw new Error('Fixture root removal could not be verified.', { cause: error });
  }
  if (!entry.isDirectory()) { throw new FixtureResidueError({ kind: 'not-a-directory', remaining: null, sample: [] }, hostExitCode); }
  let names: string[];
  try { names = (await fs.readdir(root, { recursive: true })).map(name => name.replaceAll(path.sep, '/')).sort(); }
  catch {
    // A directory that cannot be listed is still residue, of unknown extent.
    throw new FixtureResidueError({ kind: 'directory', remaining: null, sample: [] }, hostExitCode);
  }
  throw new FixtureResidueError({ kind: 'directory', remaining: names.length, sample: names.slice(0, residueSampleLimit) }, hostExitCode);
}

// The shared PowerShell fixture owns its root until stdin closes, then removes it; close() resolves only once the root is
// gone. A 'retain' line ends the host without the removal.
export async function companionFixture(mode: 'empty' | 'core' | 'state-event' | 'context' | 'context-event' | 'runtime' | 'runtime-owned' | 'runtime-owned-empty' = 'empty'): Promise<CompanionFixture> {
  const script = fileURLToPath(new URL('../fixtures/companion-root.ps1', import.meta.url));
  const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
  const modes = { empty: [], core: ['-Core'], 'state-event': ['-StateEvent'], context: ['-Context'], 'context-event': ['-ContextEvent'], runtime: ['-Runtime'], 'runtime-owned': ['-RuntimeOwned'], 'runtime-owned-empty': ['-RuntimeOwnedEmpty'] };
  const child = spawn('pwsh', ['-NoProfile', '-File', script, ...modes[mode]], { cwd: repository, windowsHide: true, shell: false, env: testChildEnvironment(),
    stdio: ['pipe', 'pipe', 'pipe'] });
  let error = '';
  child.stderr.on('data', (chunk: Buffer) => { error = (error + chunk.toString('utf8')).slice(-4096); });
  const closed = new Promise<number | null>((resolve, reject) => { child.once('close', resolve); child.once('error', reject); });
  void closed.catch(() => undefined);
  const lines = createInterface({ input: child.stdout });
  const timer = setTimeout(() => child.kill(), 30000);
  let transferred = false;
  try {
    const first = await lines[Symbol.asyncIterator]().next();
    if (first.done) { throw new Error(`Fixture host exited before initialization: ${error}`); }
    const value = JSON.parse(first.value) as { root?: unknown };
    const tmp = path.join(repository, '.tmp');
    if (typeof value.root !== 'string' || path.dirname(path.resolve(value.root)).toLowerCase() !== tmp.toLowerCase() || !/^runtime-fixture-[0-9]+-[a-f0-9]{32}$/.test(path.basename(value.root))) {
      throw new Error('Fixture host returned an invalid root.');
    }
    const root = value.root;
    transferred = true;
    let completion: Promise<void> | null = null;
    const endHost = async (command: string | null): Promise<number | null> => {
      // A host that already exited breaks the pipe; its exit code, not the pipe error, decides the outcome.
      child.stdin.on('error', () => undefined);
      if (command !== null) { child.stdin.write(command + '\n'); }
      child.stdin.end();
      const timeout = setTimeout(() => child.kill(), 10000);
      try { return await closed; }
      finally { clearTimeout(timeout); }
    };

    return {
      root,
      close(): Promise<void> {
        completion ??= (async () => {
          const code = await endHost(null);
          if (code === residueExitCode) { throw new FixtureResidueError(reportedResidue(error), code); }
          // Whatever else ended the host, a root still standing is residue first; only a verifiably gone root leaves a
          // host failure.
          await assertRootRemoved(root, code);
          if (code !== 0) { throw new Error(`Fixture cleanup failed: ${error}`); }
        })();

        return completion;
      },
      retain(): Promise<void> {
        completion ??= (async () => {
          // Once the host ends, its root matches the stale sweep, so the marker must stand first. A marker that cannot be
          // written leaves the host running and its root unreaped, and this rejects with the write failure.
          await fs.writeFile(path.join(root, retainedRootMarker), 'Writers not proven stopped; inspect, then remove this root by hand.\n');
          const code = await endHost('retain');
          if (code !== retainedExitCode) { throw new Error(`Fixture host did not confirm retention (exit ${code}): ${error}`); }
          throw new FixtureRetainedError(root);
        })();

        return completion;
      },
    };
  } finally {
    clearTimeout(timer);
    lines.close();
    if (!transferred) { child.stdin.end(); child.kill(); await closed; }
  }
}
