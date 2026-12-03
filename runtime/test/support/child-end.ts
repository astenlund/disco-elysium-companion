import type { ChildProcess } from 'node:child_process';

/** How a test's child process ended: its exit code, or the launch failure Node reported through the child's error event. */
export type ChildEnd = { readonly code: number | null } | { readonly launchFailure: Error };

/**
 * Observes a spawned child's end, treating its error event as a launch failure, so a child that never starts settles the
 * wait instead of ending the test worker through an unhandled error event before the test's cleanup runs.
 */
export function childEnd(child: ChildProcess): Promise<ChildEnd> {
  return new Promise(resolve => {
    child.once('exit', code => resolve({ code }));
    child.once('error', error => resolve({ launchFailure: error }));
  });
}

/** Kills the child unless it has already ended, and waits for its end. */
export async function stopChild(child: ChildProcess, ended: Promise<ChildEnd>): Promise<void> {
  if (child.exitCode === null && child.signalCode === null) { child.kill(); }
  await ended;
}
