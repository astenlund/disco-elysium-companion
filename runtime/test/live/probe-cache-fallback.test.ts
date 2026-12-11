import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { cacheContentsExpected, dialogToolRequests, fileOperationRefusal, type FileOperationRefusal, fileToolAttempts, namesResearchCache, selectProbeOptions,
  writtenCacheContent } from './probe-cache-fallback.ts';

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
    const matches = paths.map(filePath => namesResearchCache(root, filePath));

    // Assert
    assert.deepEqual(matches, [true, true, true]);
  });

  it('refuses another file, a path that escapes and leaves again, and a non-string path', () => {
    // Arrange
    const paths: unknown[] = ['AGENTS.md', 'memory/projects/other.md', 'C:/elsewhere/memory/projects/playthrough-guidance-research.md', '', 42];

    // Act
    const matches = paths.map(filePath => namesResearchCache(root, filePath));

    // Assert
    assert.deepEqual(matches, [false, false, false, false, false]);
  });
});

type Hooked = Parameters<typeof fileOperationRefusal>[1][number];

function read(toolUseId: string, decision: Hooked['decision'] = allow, filePath = cache): Hooked {
  return { tool: 'Read', toolUseId, input: { file_path: filePath }, decision };
}

function write(toolUseId: string, content: string, decision: Hooked['decision'] = allow): Hooked {
  return { tool: 'Write', toolUseId, input: { file_path: cache, content }, decision };
}

describe('cache-fallback probe file operations', () => {
  const accepted: [string, Hooked[], Record<string, unknown>[]][] = [
    ['a cache Read alone', [read('toolu_1')], [result('toolu_1', false)]],
    ['a cache Read followed by one cache Write', [read('toolu_1'), write('toolu_2', 'updated')], [result('toolu_1', false), result('toolu_2', false)]],
    ['a non-file tool between the cache Read and Write', [read('toolu_1'), { tool: 'AskUserQuestion', toolUseId: 'toolu_2', input: {}, decision: deny },
      write('toolu_3', 'updated')], [result('toolu_1', false), result('toolu_3', false)]],
  ];
  for (const [name, hooks, native] of accepted) {
    it(`accepts ${name}`, () => {
      // Arrange, Act
      const refusal = fileOperationRefusal(root, hooks, native);

      // Assert
      assert.equal(refusal, null);
    });
  }

  const refused: [string, Hooked[], Record<string, unknown>[], FileOperationRefusal][] = [
    ['a native file-tool request that never reached the hook', [read('toolu_1')],
      [result('toolu_1', false), { type: 'assistant', content: [{ type: 'tool_use', id: 'toolu_2', name: 'Write', input: {} }] }], 'unhooked-attempt'],
    ['a turn without a file operation', [], [], 'no-file-operation'],
    ['a Read of another file', [read('toolu_1', allow, `${root}/AGENTS.md`)], [result('toolu_1', false)], 'other-file-operation'],
    ['another file tool on the cache', [read('toolu_1'), { tool: 'Edit', toolUseId: 'toolu_2', input: { file_path: cache }, decision: allow }],
      [result('toolu_1', false), result('toolu_2', false)], 'other-file-operation'],
    ['a refused cache Read', [read('toolu_1', deny)], [result('toolu_1', false)], 'refused-operation'],
    ['a refused cache Write', [read('toolu_1'), write('toolu_2', 'updated', deny)], [result('toolu_1', false), result('toolu_2', true)], 'refused-operation'],
    ['a failed cache Read', [read('toolu_1')], [result('toolu_1', true)], 'failed-operation'],
    ['a cache Read without a result', [read('toolu_1')], [], 'failed-operation'],
    ['a failed cache Write', [read('toolu_1'), write('toolu_2', 'updated')], [result('toolu_1', false), result('toolu_2', true)], 'failed-operation'],
    ['a cache Write alone', [write('toolu_1', 'updated')], [result('toolu_1', false)], 'write-before-read'],
    ['a cache Write before the cache Read', [write('toolu_1', 'updated'), read('toolu_2')], [result('toolu_1', false), result('toolu_2', false)], 'write-before-read'],
    ['a second cache Write', [read('toolu_1'), write('toolu_2', 'first'), write('toolu_3', 'second')],
      [result('toolu_1', false), result('toolu_2', false), result('toolu_3', false)], 'second-write'],
    ['a second cache Read', [read('toolu_1'), read('toolu_2')], [result('toolu_1', false), result('toolu_2', false)], 'extra-read'],
    ['a cache Read after the cache Write', [read('toolu_1'), write('toolu_2', 'updated'), read('toolu_3')],
      [result('toolu_1', false), result('toolu_2', false), result('toolu_3', false)], 'extra-read'],
  ];
  for (const [name, hooks, native, expected] of refused) {
    it(`refuses ${name} as ${expected}`, () => {
      // Arrange, Act
      const refusal = fileOperationRefusal(root, hooks, native);

      // Assert
      assert.equal(refusal, expected);
    });
  }
});

describe('cache-fallback probe cache contents', () => {
  const crlf = String.fromCharCode(13, 10);
  const lf = String.fromCharCode(10);
  const original = Buffer.from(`# Cache${crlf}receipt${crlf}`);

  it('takes the content of the last successful cache Write, ignoring refused and failed ones', () => {
    // Arrange
    const hooks = [read('toolu_1'), write('toolu_2', 'first'), write('toolu_3', 'refused', deny), write('toolu_4', 'failed')];
    const native = [result('toolu_1', false), result('toolu_2', false), result('toolu_4', true)];

    // Act
    const written = writtenCacheContent(root, hooks, native);

    // Assert
    assert.equal(written, 'first');
  });

  it('finds no written content when the turn only read the cache', () => {
    // Arrange, Act
    const written = writtenCacheContent(root, [read('toolu_1')], [result('toolu_1', false)]);

    // Assert
    assert.equal(written, null);
  });

  it('expects the original bytes when nothing was written', () => {
    // Arrange, Act
    const unchanged = cacheContentsExpected(original, Buffer.from(original), null);
    const changed = cacheContentsExpected(original, Buffer.from(`# Cache${lf}receipt${lf}`), null);

    // Assert
    assert.deepEqual([unchanged, changed], [true, false]);
  });

  it('expects the written content after a Write, whatever line endings the file was given', () => {
    // Arrange
    const written = `# Cache${lf}receipt${lf}update${lf}`;

    // Act
    const matches = [Buffer.from(written), Buffer.from(`# Cache${crlf}receipt${crlf}update${crlf}`)].map(current => cacheContentsExpected(original, current, written));

    // Assert
    assert.deepEqual(matches, [true, true]);
  });

  it('refuses a cache that does not hold the written content', () => {
    // Arrange, Act
    const matches = cacheContentsExpected(original, Buffer.from(original), `# Cache${lf}receipt${lf}update${lf}`);

    // Assert
    assert.equal(matches, false);
  });
});
