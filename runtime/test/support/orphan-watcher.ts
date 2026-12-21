import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

import type { NativeHelper } from '../../src/native-helper.ts';
import { readProcessIdentity, type ProcessIdentity } from '../../src/process.ts';
import { testChildEnvironment } from './contained-environment.ts';
import { createTestNative, startTestHelper, testHelperImage } from './native-helper.ts';

const ownerScript = fileURLToPath(new URL('../fixtures/job-owner.ps1', import.meta.url));
/** How long a stopped watcher may take to end through its stop file before kill falls back to ending the job owner. */
const stopGraceMs = 15000;
/** How long kill's fallback waits for the broker and the descendant to end once the job owner has been ended. */
const fallbackEndMs = 30000;

/** A process tree running in a watcher job under the helper's broker, as a runtime that died would leave it. */
export interface OrphanWatcher {
  /** The descendant's creation identity, as a runtime marker records its watcher. */
  readonly identity: ProcessIdentity;
  /**
   * Settles once the broker in the job and the descendant have ended: when the job owner exits after its broker, or,
   * after kill had to end the job owner itself, once both are observed ended by their creation identities.
   */
  readonly closed: Promise<void>;
  /** Stops the tree through the descendant's stop file, ending the job owner only if the tree outlasts a bounded grace. */
  kill(): void;
}

/** Starts an orphan watcher through a transient native probe, for a test that holds no helper of its own. */
export async function plantOrphanWatcher(fixtureRoot: string, jobName: string): Promise<OrphanWatcher> {
  const probe = await createTestNative(fixtureRoot);
  let watcher: OrphanWatcher;
  try { watcher = await startOrphanWatcher(fixtureRoot, jobName, probe.helper); }
  catch (error) { return failAfter(error, () => probe.close()); }
  try { await probe.close(); }
  catch (error) {
    // The caller never receives the watcher, so it is stopped here.
    watcher.kill();

    return failAfter(error, () => watcher.closed);
  }

  return watcher;
}

/**
 * Runs the cleanup that a failure needs and rethrows that failure. When the cleanup fails too, both are thrown together, the
 * original failure first, so a cleanup failure never replaces the failure that caused the cleanup.
 */
export async function failAfter(failure: unknown, cleanup: () => Promise<unknown>): Promise<never> {
  try { await cleanup(); }
  catch (cleanupFailure) { throw new AggregateError([failure, cleanupFailure], 'The orphan watcher failed, and so did its cleanup.'); }
  throw failure;
}

/**
 * Starts owned-descendant.ps1 in the named watcher job through job-owner.ps1 and waits for the descendant to record itself
 * under the fixture root, then confirms its identity through the helper. The caller kills the watcher and awaits closed.
 */
export async function startOrphanWatcher(fixtureRoot: string, jobName: string, helper: Pick<NativeHelper, 'request'>): Promise<OrphanWatcher> {
  const stopFile = path.join(fixtureRoot, 'stop');
  await fs.rm(stopFile, { force: true });
  const owner = spawn('pwsh', ['-NoProfile', '-File', ownerScript, '-JobName', jobName, '-BrokerImage', (await testHelperImage()).path,
    '-FixtureRoot', fixtureRoot], { windowsHide: true, shell: false, cwd: fixtureRoot, env: testChildEnvironment(), stdio: ['ignore', 'pipe', 'ignore'] });
  let ownerEnded = false;
  const ownerExited = new Promise<void>((resolve, reject) => {
    owner.once('close', () => { ownerEnded = true; resolve(); });
    owner.once('error', error => { ownerEnded = true; reject(error); });
  });
  // The tree, once it is known: the descendant as soon as it records itself, the broker once its header arrives.
  const tree: ProcessIdentity[] = [];
  // The first line job-owner.ps1 prints is the broker's owned-process header, which names the broker's creation identity.
  createInterface({ input: owner.stdout }).once('line', line => {
    try { tree.push(brokerIdentity(line)); }
    catch { /* A broker that failed to start prints no header, so only the descendant, if any, is left to wait for. */ }
  });
  let forcedEnd: Promise<void> | null = null;
  let stopping = false;
  const closed = ownerExited.then(async () => {
    if (forcedEnd !== null) { await forcedEnd; }
    await fs.rm(stopFile, { force: true });
  });
  const kill = (): void => {
    // A tree whose job owner already exited, as after the runtime killed the job, has nothing left to stop.
    if (stopping || ownerEnded) { return; }
    stopping = true;
    void (async () => {
      try { await fs.writeFile(stopFile, ''); }
      catch { /* The fallback below still ends the owner when the stop file cannot be written. */ }
      if (await settlesWithin(ownerExited, stopGraceMs)) { return; }
      forcedEnd = waitUntilEnded([...tree]);
      owner.kill();
    })();
  };
  try {
    let descendant: ProcessIdentity | null = null;
    const deadline = performance.now() + 15000;
    while (performance.now() < deadline) {
      try { descendant = JSON.parse(await fs.readFile(path.join(fixtureRoot, 'descendant.json'), 'utf8')) as ProcessIdentity; break; }
      catch (error) { if (!['ENOENT', 'EBUSY'].includes((error as NodeJS.ErrnoException).code ?? '')) { throw error; } }
      await delay(50);
    }
    assert.notEqual(descendant, null, 'The orphan descendant never recorded itself.');
    tree.push(descendant!);
    const identity = await readProcessIdentity(helper, descendant!.pid);
    assert.deepEqual(identity, descendant);

    return { identity: identity!, closed, kill };
  } catch (error) {
    kill();

    return failAfter(error, () => closed);
  }
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => { setTimeout(resolve, ms); });
}

/** Whether the promise settles, either way, within the bound; the timer never outlives the answer. */
async function settlesWithin(promise: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), ms); });
  try { return await Promise.race([promise.then(() => true, () => true), expired]); }
  finally { clearTimeout(timer); }
}

function brokerIdentity(header: string): ProcessIdentity {
  const value = JSON.parse(header) as { readonly brokerPid: number; readonly brokerCreated: string };

  return { pid: value.brokerPid, created: value.brokerCreated };
}

/** Waits, within a bound, until no process carries any of the given creation identities, through a transient helper. */
async function waitUntilEnded(identities: readonly ProcessIdentity[]): Promise<void> {
  const helper = await startTestHelper();
  try {
    const deadline = performance.now() + fallbackEndMs;
    for (const expected of identities) {
      while (true) {
        const current = await readProcessIdentity(helper, expected.pid);
        if (current === null || current.created !== expected.created) { break; }
        assert.ok(performance.now() < deadline, `Process ${expected.pid} of the orphan watcher tree did not end after its job owner was killed.`);
        await delay(100);
      }
    }
  } finally { await helper.close(); }
}
