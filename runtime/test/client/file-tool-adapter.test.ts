import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import test from 'node:test';
import type { PostToolUseHookInput, PreToolUseHookInput } from '@anthropic-ai/claude-agent-sdk';

import type { PathAdmission, PathInspector } from '../../src/admission.ts';
import { FileToolAdapter, researchCacheComponents } from '../../src/file-tool-adapter.ts';
import type { ToolBoundary } from '../../src/tool-boundary.ts';

const supervisor = { spawn: () => { throw new Error('No provider process expected.'); }, verifyQuiescent: async () => {},
  verifyOwnedLive: async () => { throw new Error('No provider process expected.'); } };

function pre(tool: string, toolInput: Record<string, unknown>, toolUseId = tool): PreToolUseHookInput {
  return { hook_event_name: 'PreToolUse', session_id: 'session', transcript_path: '', cwd: 'C:/fixture', tool_name: tool, tool_use_id: toolUseId, tool_input: toolInput } as PreToolUseHookInput;
}

function post(toolInput: Record<string, unknown>, toolUseId: string): PostToolUseHookInput {
  return { hook_event_name: 'PostToolUse', session_id: 'session', transcript_path: '', cwd: 'C:/fixture', tool_name: 'Read', tool_use_id: toolUseId, tool_input: toolInput, tool_response: {} } as PostToolUseHookInput;
}

async function decide(boundary: ToolBoundary, input: PreToolUseHookInput): Promise<{ decision: string; updatedInput?: Record<string, unknown> }> {
  const output = await boundary.pre(input, input.tool_use_id, { signal: new AbortController().signal });
  assert.ok('hookSpecificOutput' in output && output.hookSpecificOutput?.hookEventName === 'PreToolUse');
  const specific = output.hookSpecificOutput;

  return { decision: specific.permissionDecision!, ...(specific.updatedInput === undefined ? {} : { updatedInput: specific.updatedInput as Record<string, unknown> }) };
}

const file = (filePath: string, identity: string, links = 1): PathAdmission =>
  ({ path: filePath, exists: true, kind: 'file', links, volume: 'a'.repeat(16), identity: identity.padStart(32, '0'), missing: [] });

/** An adapter over a fake inspector whose admissions are keyed by the resolved, case-folded target. */
async function cacheAdapter(entries: (root: string, cache: string) => Record<string, PathAdmission>): Promise<{ adapter: FileToolAdapter; root: string; cache: string }> {
  const root = `C:\\fixture-${randomUUID()}`;
  const cache = path.win32.join(root, ...researchCacheComponents);
  const known = new Map(Object.entries(entries(root, cache)).map(([key, value]) => [path.win32.resolve(key).toLowerCase(), value]));
  const inspector = {
    inspect: async (_root: string, target: string) => ({ path: target, exists: true, kind: 'directory', links: 1, volume: 'a'.repeat(16), identity: '1'.repeat(32), missing: [] }),
    inspectMany: async (_root: string, targets: readonly string[]) => targets.map(target => {
      const admission = known.get(path.win32.resolve(target).toLowerCase());
      if (admission === undefined) { throw new Error(`No admission for ${target}.`); }
      return admission;
    }),
    idle: async () => {},
  } as unknown as PathInspector;
  const adapter = await FileToolAdapter.create({ companionRoot: root, inspector, supervisor, isActive: () => true, dialogsAvailable: () => true });

  return { adapter, root, cache };
}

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

test('Read of any other file, a missing file, a multiply-linked alias, a directory, pages and every other file tool are refused', async () => {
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
    ['Write', { file_path: cache, content: 'x' }],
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
