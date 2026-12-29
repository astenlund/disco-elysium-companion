// Names the game's process from the adapter's runtime manifest, and lists its running processes through the native helper.
import path from 'node:path';

import type { PathInspector } from '../admission.ts';
import { isPathSegment } from '../config.ts';
import { controlFields, controlList, requireControl } from '../control-values.ts';
import { asInteger, hasExactKeys, readJsonFile } from '../json.ts';
import { parseGameProcess, type GameProcess } from './records.ts';

export const runtimeManifestName = 'runtime-manifest.json';
/** The longest wait of a check for its listing, which a question can add to its own time. */
const listingWaitMs = 5_000;
/**
 * The budget of the helper request, which is the longest that `native` accepts. The helper restarts after a missed deadline, but only once in its lifetime, and without
 * it no question can be answered. A check therefore stops waiting long before its request can miss a deadline.
 */
const listingBudgetMs = 30_000;

export class GameManifestError extends Error {
  override readonly name = 'GameManifestError';
  readonly fault: 'manifestMissing' | 'manifestInvalid';
  constructor(fault: 'manifestMissing' | 'manifestInvalid', options?: ErrorOptions) { super(`The runtime manifest of the adapter is ${fault === 'manifestMissing' ? 'missing' : 'invalid'}.`, options); this.fault = fault; }
}

/** Returns the name of the game's program file without `.exe`. */
export async function readGameProcessName(companionRoot: string, adapter: string): Promise<string> {
  try {
    const manifest = await readJsonFile(path.join(companionRoot, 'adapters', adapter, runtimeManifestName));
    if (!hasExactKeys(manifest, ['runtimeManifestVersion', 'gameProcessName']) || asInteger(manifest['runtimeManifestVersion']) !== 1) { throw new GameManifestError('manifestInvalid'); }
    const name = manifest['gameProcessName'];
    // The extension is fixed, so a name that carries it would never match a process.
    if (!isPathSegment(name) || name.toLowerCase().endsWith('.exe')) { throw new GameManifestError('manifestInvalid'); }

    return name;
  } catch (error) {
    if (error instanceof GameManifestError) { throw error; }
    throw new GameManifestError((error as NodeJS.ErrnoException).code === 'ENOENT' ? 'manifestMissing' : 'manifestInvalid', { cause: error });
  }
}

/** Lists the running processes of the program, with the creation time that tells a reused process number apart. */
export async function listGameProcesses(inspector: Pick<PathInspector, 'native'>, name: string): Promise<readonly GameProcess[]> {
  const processes = controlList(controlFields(await inspector.native('namedProcesses', { program: `${name}.exe` }, listingBudgetMs), ['processes'])['processes'], parseGameProcess);
  requireControl(new Set(processes.map(process => process.pid)).size === processes.length);

  return processes;
}

/** Bounds the wait for a listing. A listing that takes longer runs on, its result is dropped, and the next one starts after it. */
export function boundedListing(list: () => Promise<readonly GameProcess[]>, waitMs = listingWaitMs): () => Promise<readonly GameProcess[]> {
  let previous: Promise<unknown> = Promise.resolve();

  return async () => {
    const late = new Error('The list of processes took too long.');
    let expired = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const limit = new Promise<never>((_resolve, reject) => { timer = setTimeout(() => { expired = true; reject(late); }, waitMs); });
    const listing = previous.then(() => { if (expired) { throw late; } return list(); });
    previous = listing.catch(() => undefined);
    try { return await Promise.race([listing, limit]); }
    finally { clearTimeout(timer); }
  };
}
