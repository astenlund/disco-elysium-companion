import assert from 'node:assert/strict';
import { realpathSync } from 'node:fs';
import { describe, it } from 'node:test';

import { takeInstanceGuard } from '../../src/guard.ts';
import { ProviderUnavailableError } from '../../src/provider-support.ts';
import { createChatRuntime, privateRuntimeStartup } from '../../src/runtime.ts';
import { companionFixture } from '../support/companion.ts';
import { testChildEnvironment } from '../support/contained-environment.ts';
import { testNativeImages } from '../support/native-helper.ts';
import { releaseAll } from '../support/release.ts';
import { releaseUnexpectedStarts, settleRefusedStart, type UnexpectedStart } from '../support/synthetic-chat.ts';

describe('failed chat start cleanup on the native helper', () => {
  it('surfaces a provider refusal after file tools exist and releases the file-tool namespace', { timeout: 300000 }, async () => {
    // Arrange: a runtime-owned root and an inherited profile redirection the real provider refuses after file tools exist.
    const fixture = await companionFixture('runtime-owned');
    const previous = process.env['CLAUDE_CONFIG_DIR'];
    const unexpected: UnexpectedStart[] = [];
    try {
      const images = await testNativeImages();
      process.env['CLAUDE_CONFIG_DIR'] = fixture.root;

      // Act
      const start = await settleRefusedStart(createChatRuntime(fixture.root, undefined, { [privateRuntimeStartup]: { childEnvironment: testChildEnvironment() } }, images),
        unexpected);

      // Assert: the original refusal surfaces, not a cleanup failure through the closed helper, and the namespace is free.
      assert.equal(start.status, 'rejected');
      assert.ok((start as PromiseRejectedResult).reason instanceof ProviderUnavailableError, String((start as PromiseRejectedResult).reason));
      const namespace = await takeInstanceGuard(realpathSync.native(fixture.root), () => {}, 'file-tools');
      assert.equal(namespace.held, true);
      await namespace.release();
    } finally {
      if (previous === undefined) { delete process.env['CLAUDE_CONFIG_DIR']; } else { process.env['CLAUDE_CONFIG_DIR'] = previous; }
      await releaseAll(() => releaseUnexpectedStarts(unexpected), () => fixture.close());
    }
  });
});
