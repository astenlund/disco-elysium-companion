import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import type { RuntimeBackend } from '../src/backend/api.ts';
import type { ChatRuntime } from '../src/runtime.ts';
import { childEnd, stopChild } from './support/child-end.ts';
import { failAfter } from './support/orphan-watcher.ts';
import { releaseAfter, releaseAll } from './support/release.ts';
import { releaseExhaustedChat, releaseUnexpectedStarts, settleRefusedStart, type SyntheticChat, type UnexpectedStart } from './support/synthetic-chat.ts';

describe('test teardown release helpers', () => {
  it('runs every release step after one rejects and then rethrows that failure', async () => {
    // Arrange
    const ran: string[] = [];
    const failure = new Error('guard release failed');

    // Act
    const outcome = await releaseAll(
      () => { ran.push('helper'); },
      async () => { ran.push('guard'); throw failure; },
      async () => { ran.push('fixture'); }).then(() => null, (error: unknown) => error);

    // Assert
    assert.deepEqual(ran, ['helper', 'guard', 'fixture']);
    assert.equal(outcome, failure);
  });

  it('reports every failure together when several release steps reject', async () => {
    // Arrange
    const first = new Error('first');
    const second = new Error('second');

    // Act
    const outcome = await releaseAll(() => { throw first; }, () => Promise.reject(second)).then(() => null, (error: unknown) => error);

    // Assert
    assert.ok(outcome instanceof AggregateError, String(outcome));
    assert.deepEqual(outcome.errors, [first, second]);
  });

  it('keeps the guard held when the helper close rejects, while later steps still run', async () => {
    // Arrange
    const ran: string[] = [];
    const closeFailure = new Error('helper exit unobserved');

    // Act
    const outcome = await releaseAll(
      releaseAfter(async () => { ran.push('helper'); throw closeFailure; }, () => { ran.push('guard'); }),
      () => { ran.push('fixture'); }).then(() => null, (error: unknown) => error);

    // Assert
    assert.deepEqual(ran, ['helper', 'fixture']);
    assert.equal(outcome, closeFailure);
  });

  it('releases the guard only after the helper close has settled', async () => {
    // Arrange
    const ran: string[] = [];
    const close = async (): Promise<void> => { await new Promise<void>(resolve => { setImmediate(resolve); }); ran.push('helper'); };

    // Act
    await releaseAll(releaseAfter(close, () => { ran.push('guard'); }), () => { ran.push('fixture'); });

    // Assert
    assert.deepEqual(ran, ['helper', 'guard', 'fixture']);
  });

  it('closes the native helper before releasing the guards and still closes the fixture when broker cleanup fails', async () => {
    // Arrange: broker cleanup rejects while the helper still runs, and the helper close itself also fails. The close settles
    // only after a later macrotask and records then, so a close that is started but not awaited would record after the guards.
    const calls: string[] = [];
    const brokerFailure = new Error('a broker did not exit');
    const helperClose = async (): Promise<never> => {
      await new Promise<void>(resolve => { setImmediate(resolve); });
      calls.push('helper');
      throw new Error('helper exit unobserved');
    };
    const chat = {
      provider: { endChildren: async () => { calls.push('brokers'); throw brokerFailure; } },
      backend: {
        supervisor: { nativeHelper: { close: helperClose } },
        kernel: { guard: { release: async () => { calls.push('guard'); } } },
      },
      fileTools: { release: async () => { calls.push('file-tools'); } },
    } as unknown as SyntheticChat;
    const fixture = { close: async () => { calls.push('fixture'); } };

    // Act
    const outcome = await releaseExhaustedChat(chat, fixture).then(() => null, (error: unknown) => error);

    // Assert
    assert.deepEqual(calls, ['brokers', 'helper', 'file-tools', 'guard', 'fixture']);
    assert.equal(outcome, brokerFailure);
  });

  it('records only a start that succeeded where a refusal was expected', async () => {
    // Arrange
    const opened: UnexpectedStart[] = [];
    const backend = { supervisor: {} } as unknown as RuntimeBackend;
    const refusal = new Error('refused');

    // Act
    const refused = await settleRefusedStart(Promise.reject(refusal), opened);
    const succeeded = await settleRefusedStart(Promise.resolve(backend), opened);

    // Assert
    assert.deepEqual(refused, { status: 'rejected', reason: refusal });
    assert.deepEqual(succeeded, { status: 'fulfilled', value: backend });
    assert.deepEqual(opened, [backend]);
  });

  it('shuts a ready chat down and releases a backend guard only after its helper closes, and leaves other results alone', async () => {
    // Arrange: every release records when it settles, after a macrotask, so a step that is started but not awaited records late.
    const calls: string[] = [];
    const settle = async (name: string): Promise<void> => { await new Promise<void>(resolve => { setImmediate(resolve); }); calls.push(name); };
    const backend = {
      supervisor: { nativeHelper: { close: () => settle('helper') } },
      kernel: { guard: { release: () => settle('guard') } },
    } as unknown as RuntimeBackend;
    const ready = { result: 'ready', host: { shutdown: () => settle('host') } } as unknown as ChatRuntime;
    const notOwner: ChatRuntime = { result: 'notOwner' };

    // Act
    await releaseUnexpectedStarts([backend, notOwner, ready]);

    // Assert
    assert.deepEqual(calls, ['helper', 'guard', 'host']);
  });

  it('settles a child that fails to launch as a launch failure that its cleanup can still stop', async () => {
    // Arrange: an executable that does not exist, so Node reports the failed launch through the child's error event.
    const child = spawn(path.join(path.dirname(fileURLToPath(import.meta.url)), 'no-such-executable.exe'), [], { windowsHide: true, stdio: 'ignore' });

    // Act
    const ended = childEnd(child);
    const end = await ended;
    await stopChild(child, ended);

    // Assert
    assert.ok('launchFailure' in end && (end.launchFailure as NodeJS.ErrnoException).code === 'ENOENT', JSON.stringify(end));
  });

  it('rethrows the failure that needed a cleanup, alone after a clean cleanup and first beside a failed one', async () => {
    // Arrange
    const failure = new Error('the watcher did not start');
    const stopFailure = new Error('the watcher tree did not end');

    // Act
    const afterClean = await failAfter(failure, async () => {}).then(() => null, (error: unknown) => error);
    const afterFailed = await failAfter(failure, () => Promise.reject(stopFailure)).then(() => null, (error: unknown) => error);

    // Assert
    assert.equal(afterClean, failure);
    assert.ok(afterFailed instanceof AggregateError, String(afterFailed));
    assert.deepEqual(afterFailed.errors, [failure, stopFailure]);
  });
});
