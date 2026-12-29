import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { promises as fs } from 'node:fs';
import path from 'node:path';

import { runtimeManifestName } from '../../src/play-session/game-process.ts';

/** A small program that stands in for the game under a name that no other process on the computer has. */
export interface RunningStandIn {
  /** The number of the process that runs now. */
  readonly pid: number | undefined;
  start(): Promise<void>;
  /** Lets the program exit, and waits until it has. */
  stop(): Promise<void>;
}

/** Copies the command interpreter, which waits for its input, into the fixture root, and names it in the adapter's manifest. */
export async function standInGame(root: string, adapter = 'stub'): Promise<RunningStandIn> {
  const name = `standin-${randomBytes(8).toString('hex')}`;
  const program = path.join(root, `${name}.exe`);
  await fs.copyFile(path.join(process.env['SystemRoot'] ?? 'C:/Windows', 'System32', 'cmd.exe'), program);
  await fs.writeFile(path.join(root, 'adapters', adapter, runtimeManifestName), JSON.stringify({ runtimeManifestVersion: 1, gameProcessName: name }));
  let child: ChildProcess | null = null;

  return {
    get pid() { return child?.pid; },
    async start() {
      child = spawn(program, ['/d', '/q'], { cwd: root, stdio: ['pipe', 'ignore', 'ignore'], shell: false, windowsHide: true });
      await once(child, 'spawn');
    },
    async stop() {
      const running = child;
      child = null;
      if (running === null) { return; }
      const exited = once(running, 'exit');
      running.stdin!.end();
      await exited;
    },
  };
}
