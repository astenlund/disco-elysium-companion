import path from 'node:path';

import type { RuntimeBackend } from '../../src/backend/api.ts';
import type { Kernel } from '../../src/backend/kernel.ts';
import type { FileToolAdapter } from '../../src/file-tool-adapter.ts';
import type { NativeImages } from '../../src/native-image.ts';
import { createChatRuntime, privateRuntimeStartup, type ChatRuntime } from '../../src/runtime.ts';
import type { SessionHost } from '../../src/session-host.ts';
import type { StartupPhase } from '../../src/startup-progress.ts';
import { testChildEnvironment } from './contained-environment.ts';
import { releaseAfter, releaseAll } from './release.ts';
import { SyntheticProvider } from './synthetic-provider.ts';

export interface SyntheticChat {
  readonly host: SessionHost;
  readonly backend: RuntimeBackend;
  readonly provider: SyntheticProvider;
  /** The file-tool adapter the chat runtime created, whose namespace guard a failed shutdown leaves held. */
  readonly fileTools: FileToolAdapter;
}

/**
 * Opens the product chat runtime on a companion root with the synthetic provider in place of the real one. Throws when
 * chat does not become ready; the caller attaches and shuts the host down.
 */
export async function openSyntheticChat(companionRoot: string, images: NativeImages, prestart = false,
  onStartupPhase?: (phase: StartupPhase) => void): Promise<SyntheticChat> {
  let backend: RuntimeBackend | null = null;
  let provider: SyntheticProvider | null = null;
  let fileTools: FileToolAdapter | null = null;
  const opened = await createChatRuntime(companionRoot, onStartupPhase, {
    [privateRuntimeStartup]: {
      allowUnboundProviderPrestart: prestart,
      childEnvironment: testChildEnvironment(),
      providerFactory: (_text, tools, current) => {
        backend ??= current;
        if (current !== backend) { throw new Error('The fixture backend changed.'); }
        fileTools ??= tools;
        if (tools !== fileTools) { throw new Error('The fixture file tools changed.'); }
        provider ??= new SyntheticProvider(current.supervisor, companionRoot);
        return provider;
      },
    } }, images);
  if (opened.result !== 'ready') { throw new Error(`Chat did not become ready: ${opened.result}.`); }
  if (backend === null || provider === null || fileTools === null) { throw new Error('The fixture provider was never created.'); }

  return { host: opened.host, backend, provider, fileTools };
}

/**
 * Kills the chat's helper service and then its one replacement, and returns once the helper reports itself exhausted with
 * no service running. Throws when either step does not happen within its timeout.
 */
export async function exhaustHelper(chat: SyntheticChat, timeoutMs = 30_000): Promise<void> {
  const helper = chat.backend.supervisor.nativeHelper;
  const servicePid = (): number | null => { try { return helper.owner().pid; } catch { return null; } };
  const until = async (condition: () => boolean, step: string): Promise<void> => {
    const deadline = performance.now() + timeoutMs;
    while (!condition()) {
      if (performance.now() > deadline) { throw new Error(`The helper did not reach ${step}.`); }
      await new Promise<void>(resolve => { setTimeout(resolve, 50); });
    }
  };
  const first = servicePid();
  if (first === null) { throw new Error('The helper has no running service to kill.'); }
  process.kill(first);
  await until(() => { const current = servicePid(); return current !== null && current !== first; }, 'a replacement service');
  process.kill(servicePid()!);
  await until(() => helper.exhausted && servicePid() === null, 'exhaustion');
}

/**
 * Ends any provider broker a test left running, as one that fails before its shutdown can, closes the native helper, whether
 * or not the test exhausted it, and only then releases the file-tool namespace guard and the instance guard that a failed
 * shutdown keeps held, before the fixture is closed. A chat that never opened leaves only the fixture to close.
 */
export async function releaseExhaustedChat(chat: SyntheticChat | null, fixture: { close(): Promise<void> }): Promise<void> {
  try {
    if (chat !== null) {
      try { await chat.provider.endChildren(); }
      finally {
        // A close the helper cannot complete must not keep the guards and fixture held, nor replace the test's own failure.
        await chat.backend.supervisor.nativeHelper.close().catch(() => undefined);
        await chat.fileTools.release().catch(() => undefined);
        await kernelOf(chat.backend).guard.release().catch(() => undefined);
      }
    }
  } finally { await fixture.close(); }
}

/** What a start that a test expects to refuse opened anyway: a backend, or a chat runtime's result. */
export type UnexpectedStart = RuntimeBackend | ChatRuntime;

/**
 * Settles a start that a test expects to refuse. A start that succeeds anyway is recorded in `opened`, so the test's teardown
 * can release it through releaseUnexpectedStarts before closing its fixture, instead of leaking what the start opened.
 */
export async function settleRefusedStart<T extends UnexpectedStart>(start: Promise<T>, opened: UnexpectedStart[]): Promise<PromiseSettledResult<T>> {
  const [settled] = await Promise.allSettled([start]);
  if (settled.status === 'fulfilled') { opened.push(settled.value); }

  return settled;
}

/**
 * Releases every start that settleRefusedStart recorded: a ready chat runtime shuts its host down, and a backend closes its
 * native helper and releases its instance guard only after that close resolves.
 */
export function releaseUnexpectedStarts(opened: readonly UnexpectedStart[]): Promise<void> {
  return releaseAll(...opened.map(start => () => releaseUnexpectedStart(start)));
}

async function releaseUnexpectedStart(start: UnexpectedStart): Promise<void> {
  if ('result' in start) {
    if (start.result === 'ready') { await start.host.shutdown(); }

    return;
  }
  await releaseAfter(() => start.supervisor.nativeHelper.close(), () => kernelOf(start).guard.release())();
}

function kernelOf(backend: RuntimeBackend): Kernel {
  return (backend as unknown as { readonly kernel: Kernel }).kernel;
}

/** A clean first chat start and shutdown, naming the watcher job and runtime marker of the scope it leaves behind. */
export async function startAndStopSyntheticChat(companionRoot: string, images: NativeImages): Promise<{ readonly watcherJob: string; readonly marker: string }> {
  const first = await openSyntheticChat(companionRoot, images);
  const watcherJob = first.backend.supervisor.jobName('watcher');
  const marker = path.join(first.backend.scope.dataRoot, 'runtime.json');
  await first.host.shutdown();

  return { watcherJob, marker };
}
