import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { fileToolAttempts } from './probe-cache-fallback.ts';

describe('cache-fallback probe attempt count', () => {
  it('counts a native file-tool request that never reached the PreToolUse hook', () => {
    // Arrange: Claude Code rejects invalid tool input before PreToolUse, leaving only the assistant tool_use block.
    const native = [{ type: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Read', input: {} }] }];

    // Act
    const attempts = fileToolAttempts([], native);

    // Assert
    assert.equal(attempts, 1);
  });

  it('counts a hooked file-tool call once even though its native request is also captured', () => {
    // Arrange
    const native = [{ type: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Read', input: { file_path: 'x' } }] }];

    // Act
    const attempts = fileToolAttempts([{ tool: 'Read', toolUseId: 'toolu_1' }], native);

    // Assert
    assert.equal(attempts, 1);
  });

  it('ignores text and non-file tools', () => {
    // Arrange
    const native = [
      { type: 'assistant', content: [{ type: 'text', text: 'Read the cache' }, { type: 'tool_use', id: 'toolu_2', name: 'AskUserQuestion', input: {} }] },
      { type: 'user', content: 'Read' },
    ];

    // Act
    const attempts = fileToolAttempts([{ tool: 'AskUserQuestion', toolUseId: 'toolu_2' }], native);

    // Assert
    assert.equal(attempts, 0);
  });
});
