import type { RuntimeBackend } from '../backend/api.ts';
import { boundedListing, listGameProcesses, readGameProcessName } from './game-process.ts';
import { PlaySessionTracker } from './tracker.ts';

/** Creates the tracker of one chat. The manifest is read once, so an unusable one is a fault for the whole chat. */
export async function openPlaySessions(backend: RuntimeBackend, onChanged: () => void): Promise<PlaySessionTracker> {
  const program = await readGameProcessName(backend.scope.companionRoot, backend.config.adapter).then(name => ({ name }), (error: unknown) => ({ error }));

  return new PlaySessionTracker({ storage: backend.playSessionStorage, onChanged,
    listProcesses: 'error' in program ? () => Promise.reject(program.error) : boundedListing(() => listGameProcesses(backend.inspector, program.name)) });
}
