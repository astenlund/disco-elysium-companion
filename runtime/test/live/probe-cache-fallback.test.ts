import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { admittedCacheRead, dialogToolRequests, fileToolAttempts, readsResearchCache, selectProbeOptions } from './probe-cache-fallback.ts';

const root = 'C:/fixture/companion';
const cache = 'C:/fixture/companion/memory/projects/playthrough-guidance-research.md';
const allow = { hookSpecificOutput: { hookEventName: 'PreToolUse' as const, permissionDecision: 'allow' as const } };
const deny = { hookSpecificOutput: { hookEventName: 'PreToolUse' as const, permissionDecision: 'deny' as const } };

function result(toolUseId: string, isError: boolean): Record<string, unknown> {
  return { type: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, is_error: isError, content: 'Cache receipt' }] };
}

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

describe('cache-fallback probe options', () => {
  it('asks the progress check with dialogs offered when no argument is given', () => {
    // Arrange
    const args: string[] = [];

    // Act
    const options = selectProbeOptions(args);

    // Assert
    assert.deepEqual(options, { shape: 'progress', dialogs: 'offered' });
  });

  it('selects a named shape and keeps dialogs offered', () => {
    // Arrange
    const args = ['--question=next-step'];

    // Act
    const options = selectProbeOptions(args);

    // Assert
    assert.deepEqual(options, { shape: 'next-step', dialogs: 'offered' });
  });

  it('refuses dialogs with the default shape', () => {
    // Arrange
    const args = ['--dialogs=refused'];

    // Act
    const options = selectProbeOptions(args);

    // Assert
    assert.deepEqual(options, { shape: 'progress', dialogs: 'refused' });
  });

  for (const args of [['--question=next-step', '--dialogs=refused'], ['--dialogs=refused', '--question=next-step']]) {
    it(`accepts both options in the order ${JSON.stringify(args)}`, () => {
      // Arrange, Act
      const options = selectProbeOptions(args);

      // Assert
      assert.deepEqual(options, { shape: 'next-step', dialogs: 'refused' });
    });
  }

  for (const args of [['--question=unknown'], ['--question=toString'], ['next-step'], ['--question=progress', '--question=next-step'],
    ['--dialogs=none'], ['--dialogs=hasOwnProperty'], ['--dialogs=offered', '--dialogs=refused'], ['--dialog=refused'], ['--question=progress', '--extra=1']]) {
    it(`refuses ${JSON.stringify(args)}`, () => {
      // Arrange, Act and Assert
      assert.throws(() => selectProbeOptions(args), /the accepted arguments are --question=<progress[|]next-step> and --dialogs=<offered[|]refused>, each at most once/);
    });
  }
});

describe('cache-fallback probe dialog requests', () => {
  it('counts each native dialog request once, ignoring other tools and text', () => {
    // Arrange
    const native = [
      { type: 'assistant', content: [{ type: 'text', text: 'AskUserQuestion' }, { type: 'tool_use', id: 'toolu_1', name: 'AskUserQuestion', input: {} }] },
      { type: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'AskUserQuestion', input: {} }, { type: 'tool_use', id: 'toolu_2', name: 'Read', input: {} }] },
      { type: 'assistant', content: [{ type: 'tool_use', id: 'toolu_3', name: 'AskUserQuestion', input: {} }] },
      { type: 'user', content: [{ type: 'tool_use', id: 'toolu_4', name: 'AskUserQuestion', input: {} }] },
    ];

    // Act
    const requests = dialogToolRequests(native);

    // Assert
    assert.equal(requests, 2);
  });
});

describe('cache-fallback probe cache path', () => {
  it('matches the cache by absolute, relative or differently cased path', () => {
    // Arrange
    const paths = [cache, 'memory/projects/playthrough-guidance-research.md', 'C:/FIXTURE/Companion/MEMORY/projects/Playthrough-Guidance-Research.md'];

    // Act
    const matches = paths.map(filePath => readsResearchCache(root, filePath));

    // Assert
    assert.deepEqual(matches, [true, true, true]);
  });

  it('refuses another file, a path that escapes and leaves again, and a non-string path', () => {
    // Arrange
    const paths: unknown[] = ['AGENTS.md', 'memory/projects/other.md', 'C:/elsewhere/memory/projects/playthrough-guidance-research.md', '', 42];

    // Act
    const matches = paths.map(filePath => readsResearchCache(root, filePath));

    // Assert
    assert.deepEqual(matches, [false, false, false, false, false]);
  });
});

describe('cache-fallback probe admitted cache read', () => {
  it('accepts one admitted Read of the cache with a successful result', () => {
    // Arrange
    const hooks = [{ tool: 'Read', toolUseId: 'toolu_1', input: { file_path: cache }, decision: allow }];

    // Act
    const admitted = admittedCacheRead(root, hooks, [result('toolu_1', false)]);

    // Assert
    assert.equal(admitted, true);
  });

  it('ignores a non-file tool beside the cache Read', () => {
    // Arrange
    const hooks = [{ tool: 'AskUserQuestion', toolUseId: 'toolu_0', input: {}, decision: allow },
      { tool: 'Read', toolUseId: 'toolu_1', input: { file_path: cache }, decision: allow }];

    // Act
    const admitted = admittedCacheRead(root, hooks, [result('toolu_1', false)]);

    // Assert
    assert.equal(admitted, true);
  });

  const failures: [string, Parameters<typeof admittedCacheRead>[1], Record<string, unknown>[]][] = [
    ['a refused Read', [{ tool: 'Read', toolUseId: 'toolu_1', input: { file_path: cache }, decision: deny }], [result('toolu_1', false)]],
    ['a Read of another file', [{ tool: 'Read', toolUseId: 'toolu_1', input: { file_path: `${root}/AGENTS.md` }, decision: allow }], [result('toolu_1', false)]],
    ['an error result', [{ tool: 'Read', toolUseId: 'toolu_1', input: { file_path: cache }, decision: allow }], [result('toolu_1', true)]],
    ['a missing result', [{ tool: 'Read', toolUseId: 'toolu_1', input: { file_path: cache }, decision: allow }], []],
    ['a cache Write', [{ tool: 'Write', toolUseId: 'toolu_1', input: { file_path: cache }, decision: allow }], [result('toolu_1', false)]],
    ['no file-tool call', [], []],
    ['a second file-tool call', [{ tool: 'Read', toolUseId: 'toolu_1', input: { file_path: cache }, decision: allow },
      { tool: 'Read', toolUseId: 'toolu_2', input: { file_path: cache }, decision: allow }], [result('toolu_1', false), result('toolu_2', false)]],
  ];
  for (const [name, hooks, native] of failures) {
    it(`refuses ${name}`, () => {
      // Arrange, Act
      const admitted = admittedCacheRead(root, hooks, native);

      // Assert
      assert.equal(admitted, false);
    });
  }
});
