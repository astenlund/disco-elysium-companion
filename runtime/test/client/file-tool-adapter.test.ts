import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import test from 'node:test';
import type { PostToolUseFailureHookInput, PostToolUseHookInput, PreToolUseHookInput } from '@anthropic-ai/claude-agent-sdk';

import type { PathAdmission, PathInspector } from '../../src/admission.ts';
import { FileToolAdapter, researchCacheComponents } from '../../src/file-tool-adapter.ts';
import type { ToolBoundary } from '../../src/tool-boundary.ts';

const supervisor = { spawn: () => { throw new Error('No provider process expected.'); }, verifyQuiescent: async () => {},
  verifyOwnedLive: async () => { throw new Error('No provider process expected.'); } };

function pre(tool: string, toolInput: Record<string, unknown>, toolUseId = tool): PreToolUseHookInput {
  return { hook_event_name: 'PreToolUse', session_id: 'session', transcript_path: '', cwd: 'C:/fixture', tool_name: tool, tool_use_id: toolUseId, tool_input: toolInput } as PreToolUseHookInput;
}

function post(toolInput: Record<string, unknown>, toolUseId: string, tool = 'Read'): PostToolUseHookInput {
  return { hook_event_name: 'PostToolUse', session_id: 'session', transcript_path: '', cwd: 'C:/fixture', tool_name: tool, tool_use_id: toolUseId, tool_input: toolInput, tool_response: {} } as PostToolUseHookInput;
}

function postFailure(toolInput: Record<string, unknown>, toolUseId: string, tool: string): PostToolUseFailureHookInput {
  return { hook_event_name: 'PostToolUseFailure', session_id: 'session', transcript_path: '', cwd: 'C:/fixture', tool_name: tool, tool_use_id: toolUseId, tool_input: toolInput,
    error: 'EPERM: operation not permitted, rename' } as PostToolUseFailureHookInput;
}

const settle = (boundary: ToolBoundary, input: PostToolUseHookInput | PostToolUseFailureHookInput) => boundary.post(input, input.tool_use_id, { signal: new AbortController().signal });

async function decide(boundary: ToolBoundary, input: PreToolUseHookInput): Promise<{ decision: string; updatedInput?: Record<string, unknown> }> {
  const output = await boundary.pre(input, input.tool_use_id, { signal: new AbortController().signal });
  assert.ok('hookSpecificOutput' in output && output.hookSpecificOutput?.hookEventName === 'PreToolUse');
  const specific = output.hookSpecificOutput;

  return { decision: specific.permissionDecision!, ...(specific.updatedInput === undefined ? {} : { updatedInput: specific.updatedInput as Record<string, unknown> }) };
}

const file = (filePath: string, identity: string, links = 1): PathAdmission =>
  ({ path: filePath, exists: true, kind: 'file', links, volume: 'a'.repeat(16), identity: identity.padStart(32, '0'), missing: [] });
const directory = (directoryPath: string, identity: string): PathAdmission => ({ ...file(directoryPath, identity), kind: 'directory' });
const key = (target: string) => path.win32.resolve(target).toLowerCase();

interface CacheFixture { readonly adapter: FileToolAdapter; readonly root: string; readonly cache: string; readonly parent: string; readonly known: Map<string, PathAdmission> }

/**
 * An adapter over a fake inspector whose admissions are keyed by the resolved, case-folded target; a target it does not know
 * is missing, which the real inspector reports by throwing when missing paths are not allowed.
 */
async function cacheAdapter(entries: (root: string, cache: string) => Record<string, PathAdmission>): Promise<CacheFixture> {
  const root = `C:\\fixture-${randomUUID()}`;
  const cache = path.win32.join(root, ...researchCacheComponents);
  const known = new Map(Object.entries(entries(root, cache)).map(([target, value]) => [key(target), value]));
  const inspector = {
    inspect: async (_root: string, target: string) => ({ path: target, exists: true, kind: 'directory', links: 1, volume: 'a'.repeat(16), identity: '1'.repeat(32), missing: [] }),
    inspectMany: async (_root: string, targets: readonly string[]) => targets.map(target => {
      const admission = known.get(key(target));
      if (admission === undefined) { throw new Error(`No admission for ${target}.`); }
      return admission;
    }),
    idle: async () => {},
  } as unknown as PathInspector;
  const adapter = await FileToolAdapter.create({ companionRoot: root, inspector, supervisor, isActive: () => true, dialogsAvailable: () => true });

  return { adapter, root, cache, parent: path.win32.dirname(cache), known };
}

/** The research cache below its existing parent directory. */
const cacheWithParent = (_root: string, cachePath: string): Record<string, PathAdmission> =>
  ({ [cachePath]: file(cachePath, 'c'), [path.win32.dirname(cachePath)]: directory(path.win32.dirname(cachePath), 'p') });

test('an adapter without namespace ownership refuses every file tool without disabling web or dialogs', async () => {
  // Arrange
  const adapter = await FileToolAdapter.create({ companionRoot: 'C:/fixture',
    inspector: { inspect: async () => { throw new Error('No admitted root.'); }, idle: async () => {} } as unknown as PathInspector,
    supervisor, isActive: () => true, dialogsAvailable: () => true });
  const boundary = adapter.boundary('provider');

  // Act
  const fileDecisions = [];
  for (const tool of ['Read', 'Glob', 'Grep', 'Write', 'Edit', 'Bash']) { fileDecisions.push((await decide(boundary, pre(tool, {}))).decision); }
  const otherDecisions = [];
  for (const tool of ['WebSearch', 'WebFetch', 'AskUserQuestion']) { otherDecisions.push((await decide(boundary, pre(tool, {}))).decision); }

  // Assert
  assert.deepEqual(fileDecisions, ['deny', 'deny', 'deny', 'deny', 'deny', 'deny']);
  assert.deepEqual(otherDecisions, ['allow', 'allow', 'allow']);
  await adapter.close();
});

test('a Read of the research cache is admitted with its canonical path, offset and limit, and its completion retires the guard', async () => {
  // Arrange
  const { adapter, cache } = await cacheAdapter((_root, cachePath) => ({ [cachePath]: file(cachePath, 'c') }));
  const boundary = adapter.boundary('provider');
  const spelled = cache.replaceAll(path.win32.sep, '/').toUpperCase();

  // Act
  const first = await decide(boundary, pre('Read', { file_path: spelled, offset: 2, limit: 5 }, 'first'));
  await boundary.post(post(first.updatedInput!, 'first'), 'first', { signal: new AbortController().signal });
  const relative = await decide(boundary, pre('Read', { file_path: 'memory/projects/playthrough-guidance-research.md' }, 'second'));

  // Assert
  assert.equal(first.decision, 'allow');
  assert.deepEqual(first.updatedInput, { file_path: cache, offset: 2, limit: 5 });
  assert.equal(relative.decision, 'allow');
  assert.deepEqual(relative.updatedInput, { file_path: cache });
  await adapter.release();
});

test('Read of any other file, a missing file, a multiply-linked alias, a directory, pages, Glob, Grep and Edit are refused', async () => {
  // Arrange
  const { adapter, root, cache } = await cacheAdapter((rootPath, cachePath) => ({
    [cachePath]: file(cachePath, 'c'),
    [path.win32.join(rootPath, 'memory', 'projects', 'notes.md')]: file(path.win32.join(rootPath, 'memory', 'projects', 'notes.md'), 'n'),
    [path.win32.join(rootPath, 'state', 'current.json')]: file(path.win32.join(rootPath, 'state', 'current.json'), 's'),
    [path.win32.join(rootPath, 'memory', 'link.md')]: file(path.win32.join(rootPath, 'memory', 'link.md'), 'c', 2),
    [path.win32.join(rootPath, 'memory', 'projects')]: { ...file(path.win32.join(rootPath, 'memory', 'projects'), 'd'), kind: 'directory' },
  }));
  const boundary = adapter.boundary('provider');
  const requests: [string, Record<string, unknown>][] = [
    ['Read', { file_path: path.win32.join(root, 'memory', 'projects', 'notes.md') }],
    ['Read', { file_path: path.win32.join(root, 'state', 'current.json') }],
    ['Read', { file_path: path.win32.join(root, 'memory', 'link.md') }],
    ['Read', { file_path: path.win32.join(root, 'memory', 'projects') }],
    ['Read', { file_path: path.win32.join(root, 'memory', 'missing.md') }],
    ['Read', { file_path: cache, pages: '1' }],
    ['Read', { file_path: cache, unexpected: true }],
    ['Glob', { pattern: '*.md', path: path.win32.join(root, 'memory', 'projects') }],
    ['Grep', { pattern: 'x', path: cache }],
    ['Edit', { file_path: cache, old_string: 'a', new_string: 'b' }],
  ];

  // Act
  const decisions = [];
  for (const [index, [tool, input]] of requests.entries()) { decisions.push((await decide(boundary, pre(tool, input, `call-${index}`))).decision); }
  const afterRefusals = await decide(boundary, pre('Read', { file_path: cache }, 'after'));

  // Assert
  assert.deepEqual(decisions, requests.map(() => 'deny'));
  assert.equal(afterRefusals.decision, 'allow');
  await adapter.release();
});

test('a Read naming the cache path is refused while the cache is absent', async () => {
  // Arrange
  const { adapter, cache } = await cacheAdapter(() => ({}));
  const boundary = adapter.boundary('provider');

  // Act
  const absent = await decide(boundary, pre('Read', { file_path: cache }, 'absent'));

  // Assert
  assert.equal(absent.decision, 'deny');
  await adapter.release();
});

test('a Read whose post-tool input differs from its admitted input leaves later file calls refused', async () => {
  // Arrange
  const { adapter, root, cache } = await cacheAdapter((_root, cachePath) => ({ [cachePath]: file(cachePath, 'c') }));
  const boundary = adapter.boundary('provider');
  const admitted = await decide(boundary, pre('Read', { file_path: cache }, 'first'));

  // Act
  await boundary.post(post({ file_path: path.win32.join(root, 'state', 'current.json') }, 'first'), 'first', { signal: new AbortController().signal });
  const later = await decide(boundary, pre('Read', { file_path: cache }, 'second'));

  // Assert
  assert.equal(admitted.decision, 'allow');
  assert.equal(later.decision, 'deny');
  await adapter.release();
});

test('a Write of the research cache is admitted with its canonical path and unchanged content, and its completion retires the guard', async () => {
  // Arrange
  const { adapter, cache } = await cacheAdapter(cacheWithParent);
  const boundary = adapter.boundary('provider');
  const content = '# Research cache\n\nupdated\n';

  // Act
  const absolute = await decide(boundary, pre('Write', { file_path: cache.replaceAll(path.win32.sep, '/').toUpperCase(), content }, 'first'));
  await settle(boundary, post(absolute.updatedInput!, 'first', 'Write'));
  const relative = await decide(boundary, pre('Write', { file_path: 'memory/projects/playthrough-guidance-research.md', content: '' }, 'second'));
  await settle(boundary, post(relative.updatedInput!, 'second', 'Write'));
  const after = await decide(boundary, pre('Read', { file_path: cache }, 'third'));

  // Assert
  assert.equal(absolute.decision, 'allow');
  assert.deepEqual(absolute.updatedInput, { file_path: cache, content });
  assert.equal(relative.decision, 'allow');
  assert.deepEqual(relative.updatedInput, { file_path: cache, content: '' });
  assert.equal(after.decision, 'allow');
  await adapter.release();
});

test('a Write of any other file, a missing file, a missing cache or parent, an alias, a directory or an unknown member is refused', async () => {
  // Arrange
  const { adapter, root, cache, parent, known } = await cacheAdapter((rootPath, cachePath) => ({
    ...cacheWithParent(rootPath, cachePath),
    [path.win32.join(rootPath, 'memory', 'projects', 'notes.md')]: file(path.win32.join(rootPath, 'memory', 'projects', 'notes.md'), 'n'),
    [path.win32.join(rootPath, 'state', 'current.json')]: file(path.win32.join(rootPath, 'state', 'current.json'), 's'),
    [path.win32.join(rootPath, 'memory', 'link.md')]: file(path.win32.join(rootPath, 'memory', 'link.md'), 'c', 2),
  }));
  const boundary = adapter.boundary('provider');
  const writes: Record<string, unknown>[] = [
    { file_path: path.win32.join(root, 'memory', 'projects', 'notes.md'), content: 'x' },
    { file_path: path.win32.join(root, 'state', 'current.json'), content: 'x' },
    { file_path: path.win32.join(root, 'memory', 'link.md'), content: 'x' },
    { file_path: parent, content: 'x' },
    { file_path: path.win32.join(root, 'memory', 'projects', 'new.md'), content: 'x' },
    { file_path: path.win32.join(root, 'memory', 'newdir', 'new.md'), content: 'x' },
    { file_path: cache, content: 'x', unexpected: true },
    { file_path: cache },
  ];

  // Act
  const decisions = [];
  for (const [index, input] of writes.entries()) { decisions.push((await decide(boundary, pre('Write', input, `call-${index}`))).decision); }
  known.delete(key(cache));
  const missingCache = await decide(boundary, pre('Write', { file_path: cache, content: 'x' }, 'missing-cache'));
  // The cache stays admissible, so only the parent condition can refuse: a parent the batch finds removed, or not a directory.
  known.set(key(cache), file(cache, 'c'));
  known.delete(key(parent));
  const missingParent = await decide(boundary, pre('Write', { file_path: cache, content: 'x' }, 'missing-parent'));
  known.set(key(parent), file(parent, 'p'));
  const fileParent = await decide(boundary, pre('Write', { file_path: cache, content: 'x' }, 'file-parent'));
  known.set(key(parent), directory(parent, 'p'));
  const restored = await decide(boundary, pre('Write', { file_path: cache, content: 'x' }, 'restored'));

  // Assert
  assert.deepEqual(decisions, writes.map(() => 'deny'));
  assert.deepEqual([missingCache.decision, missingParent.decision, fileParent.decision], ['deny', 'deny', 'deny']);
  assert.equal(restored.decision, 'allow');
  await adapter.release();
});

test('a native Write failure below the unchanged parent retires the guard', async () => {
  // Arrange
  const { adapter, cache } = await cacheAdapter(cacheWithParent);
  const boundary = adapter.boundary('provider');
  const admitted = await decide(boundary, pre('Write', { file_path: cache, content: 'x' }, 'first'));

  // Act
  await settle(boundary, postFailure(admitted.updatedInput!, 'first', 'Write'));
  const later = await decide(boundary, pre('Read', { file_path: cache }, 'second'));

  // Assert
  assert.equal(admitted.decision, 'allow');
  assert.equal(later.decision, 'allow');
  await adapter.release();
});

test('a Write whose completion finds a changed parent, a missing or aliased cache, or other observed input leaves later file calls refused', async () => {
  // Arrange
  const outcomes: Record<string, (fixture: CacheFixture) => Record<string, unknown> | null> = {
    'a recreated parent': ({ known, parent }) => { known.set(key(parent), directory(parent, 'q')); return null; },
    'a removed parent': ({ known, parent }) => { known.delete(key(parent)); return null; },
    'a missing cache': ({ known, cache }) => { known.delete(key(cache)); return null; },
    'an aliased cache': ({ known, cache }) => { known.set(key(cache), file(cache, 'r', 2)); return null; },
    'other content': ({ cache }) => ({ file_path: cache, content: 'y' }),
    'another path': ({ root }) => ({ file_path: path.win32.join(root, 'memory', 'projects', 'notes.md'), content: 'x' }),
  };

  // Act
  const later: Record<string, string> = {};
  for (const [name, change] of Object.entries(outcomes)) {
    const fixture = await cacheAdapter(cacheWithParent);
    const boundary = fixture.adapter.boundary('provider');
    const admitted = await decide(boundary, pre('Write', { file_path: fixture.cache, content: 'x' }, 'first'));
    assert.equal(admitted.decision, 'allow', name);
    const observed = change(fixture) ?? admitted.updatedInput!;
    await settle(boundary, post(observed, 'first', 'Write'));
    // Restore an admissible cache, so that only the guard left uncertain by completion can refuse the later Read.
    fixture.known.set(key(fixture.cache), file(fixture.cache, 'c'));
    fixture.known.set(key(fixture.parent), directory(fixture.parent, 'p'));
    later[name] = (await decide(boundary, pre('Read', { file_path: fixture.cache }, 'second'))).decision;
    await fixture.adapter.release();
  }

  // Assert
  assert.deepEqual(later, Object.fromEntries(Object.keys(outcomes).map(name => [name, 'deny'])));
});
