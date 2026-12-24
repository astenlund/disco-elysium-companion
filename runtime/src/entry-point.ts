import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * Reports whether Node was started with the module of the given URL. Node resolves links in the URL of a module but
 * leaves the path in `process.argv` as it was typed, so the real paths are compared. `import.meta.main` would answer the
 * same question, but Node 22 documents it as early development, and without it a program would silently do nothing.
 */
export function isEntryPoint(moduleUrl: string): boolean {
  const script = process.argv[1];
  if (script === undefined) { return false; }
  try { return realpathSync.native(script) === realpathSync.native(fileURLToPath(moduleUrl)); }
  catch (error) {
    // Code given to Node as text can leave an argument here that names no file.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') { return false; }
    throw error;
  }
}
