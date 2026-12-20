import assert from 'node:assert/strict';
import test from 'node:test';

import { startChatProvider } from '../../src/runtime.ts';
import { SessionHost } from '../../src/session-host.ts';
import type { StartupPhase } from '../../src/startup-progress.ts';
import { FakeBackend, FakeProvider, instructionHash } from './support.ts';

test('a provider whose every start fails makes chat startup providerUnavailable without an attachment safety check', async () => {
  // Arrange
  const backend = new FakeBackend();
  Object.assign(backend, { supervisor: { nativeHelper: { verifyLive: async () => {} }, verifyQuiescent: async () => {} } });
  const provider = new FakeProvider();
  provider.failAll = true;
  const host = new SessionHost({ backend: backend.asRuntime(), provider, instructionsSha256: instructionHash, requireVerifiedAttach: true,
    providerTerminated: async () => {}, verifyTools: async () => {}, closeTools: async () => {}, delay: async () => {} });
  const phases: StartupPhase[] = [];

  // Act
  const started = await startChatProvider(host, backend.asRuntime(), phase => phases.push(phase));

  // Assert
  assert.equal(started.result, 'providerUnavailable');
  assert.equal(provider.calls.length, 4);
  assert.equal(host.status.provider.state, 'failed');
  assert.equal(phases[0], 'providerSelection');
  assert.equal(phases.includes('attachmentSafety'), false);
  assert.notEqual((await host.attachVerified(() => {})).result, 'attached');
});
