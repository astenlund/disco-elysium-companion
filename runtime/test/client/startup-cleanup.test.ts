import assert from 'node:assert/strict';
import test from 'node:test';

import type { RuntimeBackend } from '../../src/backend/api.ts';
import type { FileToolAdapter } from '../../src/file-tool-adapter.ts';
import { NativeHelperUnavailableError } from '../../src/native-helper-error.ts';
import { cleanupFailedChatRuntime } from '../../src/runtime.ts';
import type { SessionHost } from '../../src/session-host.ts';

test('a host shutdown failure replaces the start failure while the helper still serves', async () => {
  // Arrange
  const shutdownFailure = new Error('Host shutdown failed.');
  const host = { shutdown: async () => { throw shutdownFailure; } } as unknown as SessionHost;

  // Act
  const reported = cleanupFailedChatRuntime(new Error('Startup failed.'), {} as unknown as RuntimeBackend, host, null);

  // Assert
  await assert.rejects(reported, error => error === shutdownFailure);
});

test('cleanup stops an opened backend without a host in order', async () => {
  // Arrange
  const order: string[] = [];
  const startupFailure = new Error('Startup failed.');
  const backend = {
    beginShutdown: async () => { order.push('watcher and core'); },
    supervisor: { nativeHelper: { verifyLive: async () => {} }, verifyQuiescent: async () => { order.push('provider'); } },
    shutdown: async () => { order.push('backend'); },
  } as unknown as RuntimeBackend;
  const files = { verifyQuiescent: async () => { order.push('tools verified'); },
    release: async () => { order.push('tools released'); } } as unknown as FileToolAdapter;

  // Act
  const reported = cleanupFailedChatRuntime(startupFailure, backend, null, files);

  // Assert
  await assert.rejects(reported, error => error === startupFailure);
  assert.deepEqual(order, ['watcher and core', 'provider', 'tools verified', 'backend', 'tools released']);
});

test('an unproved pending provider stop fails closed without shutdown', async () => {
  // Arrange
  const order: string[] = [];
  const stopFailure = new Error('The pending provider could not be positively stopped.');
  const pending = { cancel: async () => { order.push('candidate'); throw stopFailure; } };
  const backend = {
    beginShutdown: async () => { order.push('watcher and core'); },
    supervisor: { nativeHelper: { verifyLive: async () => {} }, verifyQuiescent: async () => { order.push('provider'); } },
    shutdown: async () => { order.push('backend'); },
  } as unknown as RuntimeBackend;

  // Act
  const reported = cleanupFailedChatRuntime(new Error('Startup failed.'), backend, null, null, pending);

  // Assert
  await assert.rejects(reported, error => error === stopFailure);
  assert.deepEqual(order, ['candidate']);
});

test('a stopped pending provider lets cleanup shut down and keep the original failure', async () => {
  // Arrange
  const order: string[] = [];
  const startupFailure = new Error('Startup failed.');
  const pending = { cancel: async () => { order.push('candidate'); } };
  const backend = {
    beginShutdown: async () => { order.push('watcher and core'); },
    supervisor: { nativeHelper: { verifyLive: async () => {} }, verifyQuiescent: async () => { order.push('provider'); } },
    shutdown: async () => { order.push('backend'); },
  } as unknown as RuntimeBackend;

  // Act
  const reported = cleanupFailedChatRuntime(startupFailure, backend, null, null, pending);

  // Assert
  await assert.rejects(reported, error => error === startupFailure);
  assert.deepEqual(order, ['candidate', 'watcher and core', 'provider', 'backend']);
});

test('successful cleanup preserves the original startup failure', async () => {
  // Arrange
  const startupFailure = new Error('Startup failed.');
  const host = { shutdown: async () => {} } as unknown as SessionHost;

  // Act
  const reported = cleanupFailedChatRuntime(startupFailure, {} as unknown as RuntimeBackend, host, null);

  // Assert
  await assert.rejects(reported, error => error === startupFailure);
});

function exhaustibleBackend(exhausted: boolean): RuntimeBackend {
  return { supervisor: { nativeHelper: { exhausted } } } as unknown as RuntimeBackend;
}

test('a cleanup that fails while the helper is exhausted keeps the start failure as the helper refusal', async () => {
  // Arrange
  const startupFailure = new Error('Provider launch refused.');
  const shutdownFailure = new Error('Native process metadata is unavailable.');
  const host = { shutdown: async () => { throw shutdownFailure; } } as unknown as SessionHost;

  // Act
  const [exhausted, serving] = await Promise.allSettled([cleanupFailedChatRuntime(startupFailure, exhaustibleBackend(true), host, null),
    cleanupFailedChatRuntime(startupFailure, exhaustibleBackend(false), host, null)]);

  // Assert
  assert.ok(exhausted.status === 'rejected' && exhausted.reason instanceof NativeHelperUnavailableError && exhausted.reason.reason === 'unavailable'
    && exhausted.reason.cause === startupFailure);
  assert.ok(serving.status === 'rejected' && serving.reason === shutdownFailure);
});

test('an unproved pending provider stop while the helper is exhausted keeps the start failure as the helper refusal', async () => {
  // Arrange
  const startupFailure = new NativeHelperUnavailableError('bindFailed');
  const pending = { cancel: async () => { throw new Error('The pending provider could not be positively stopped.'); } };
  const host = { shutdown: async () => { assert.fail('An unproved candidate stop must not shut down.'); } } as unknown as SessionHost;

  // Act
  const reported = cleanupFailedChatRuntime(startupFailure, exhaustibleBackend(true), host, null, pending);

  // Assert
  await assert.rejects(reported, error => error === startupFailure);
});
