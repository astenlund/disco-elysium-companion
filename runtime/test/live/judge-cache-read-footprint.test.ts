import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';

import { cachePhaseProblems, type CachePhase } from './probe-cache-read-footprint.ts';
import { configurationLookup, judgeCall, preDecisionTouches, startupMissingPaths } from './judge-cache-read-footprint.ts';
import type { FootprintEntry } from './trace-footprint.ts';

const root = path.win32.join('C:', 'companion');
const cache = path.win32.join(root, 'memory', 'projects', 'playthrough-guidance-research.md');
const config = path.win32.join('C:', 'Users', 'player', 'AppData', 'Roaming', 'Anthropic');
const layout = { companionRoot: root, executableRoot: path.win32.join('C:', 'sdk'), targets: {} };

function entry(fields: Partial<FootprintEntry> & Pick<FootprintEntry, 'kind' | 'path'>): FootprintEntry {
  return { interval: 'read.decided', role: 'provider', image: 'claude.exe', area: 'other', category: 'other', detail: '', count: 1, firstSequence: 1, statuses: ['0x00000000'], pids: [1], ...fields };
}

test('the footprint rule accepts the cache, path resolution, the profile and independent accesses and fails the rest', () => {
  // Arrange
  const control = new Set(['claude.exe|open|' + path.win32.join('C:', 'elsewhere').toLowerCase() + '|']);
  const entries = [
    entry({ kind: 'read', path: cache }),
    entry({ kind: 'fsControl', path: path.win32.join('C:', 'companion', 'memory'), detail: 'class=GET_REPARSE_POINT' }),
    entry({ kind: 'enumerate', path: root, detail: 'pattern=memory' }),
    entry({ kind: 'read', path: path.win32.join('C:', 'Users', 'player', '.claude', 'plugins', 'installed_plugins.json'), category: 'pluginCache' }),
    entry({ kind: 'open', path: path.win32.join('C:', 'elsewhere') }),
    entry({ kind: 'read', path: path.win32.join(root, 'memory', 'projects', 'notes.md') }),
    entry({ kind: 'enumerate', path: path.win32.dirname(cache), detail: 'pattern=*' }),
    entry({ kind: 'open', path: path.win32.join('C:', 'unexplained') }),
  ];

  // Act
  const verdicts = judgeCall(entries, layout, control, false).map(item => item.verdict);

  // Assert
  assert.deepEqual(verdicts, ['cache', 'pathResolution', 'pathResolution', 'profile', 'independent', 'violation', 'violation', 'violation']);
});

test('a change watch or a flush on a cache-path component is no path resolution', () => {
  // Arrange
  const entries = [
    entry({ kind: 'watch', path: root }),
    entry({ kind: 'flush', path: path.win32.join(root, 'memory') }),
    entry({ kind: 'queryInfo', path: root, detail: 'class=FileNameInformation' }),
  ];

  // Act
  const verdicts = judgeCall(entries, layout, new Set(), false).map(item => item.verdict);

  // Assert
  assert.deepEqual(verdicts, ['violation', 'violation', 'pathResolution']);
});

test('an exact-name lookup counts as a configuration lookup only for an existing strict ancestor of a startup-missing path', () => {
  // Arrange
  const missing = path.win32.join(config, 'active_config');
  const startup = startupMissingPaths([entry({ interval: 'beforeFirstMarker', kind: 'open', path: missing, statuses: ['0xc000003a'] })]);
  const roaming = path.win32.dirname(config);
  const appData = path.win32.dirname(roaming);

  // Act
  const existingAncestor = configurationLookup(entry({ kind: 'enumerate', path: appData, detail: 'pattern=Roaming' }), root, startup);
  const missingAncestor = configurationLookup(entry({ kind: 'enumerate', path: roaming, detail: 'pattern=Anthropic', statuses: ['0x80000006'] }), root, startup);
  const missingPathItself = configurationLookup(entry({ kind: 'enumerate', path: config, detail: 'pattern=active_config', statuses: ['0x80000006'] }), root, startup);
  const unrelated = configurationLookup(entry({ kind: 'enumerate', path: roaming, detail: 'pattern=Other' }), root, startup);
  const listing = configurationLookup(entry({ kind: 'enumerate', path: roaming, detail: 'pattern=*' }), root, startup);

  // Assert
  assert.deepEqual([existingAncestor, missingAncestor, missingPathItself, unrelated, listing], [true, false, false, false, false]);
});

test('a cache access or exact-name lookup of the cache before an admitted call is decided fails the ordering requirement', () => {
  // Arrange
  const entries = [
    entry({ interval: 'read.hook', kind: 'open', path: cache }),
    entry({ interval: 'read.start', kind: 'enumerate', path: path.win32.dirname(cache), detail: 'pattern=playthrough-guidance-research.md' }),
    entry({ interval: 'read.hook', kind: 'open', path: path.win32.join(root, 'memory') }),
    entry({ interval: 'read.decided', kind: 'read', path: cache }),
  ];

  // Act
  const touches = preDecisionTouches(entries, 'read', root).map(item => `${item.interval} ${item.kind}`);

  // Assert
  assert.deepEqual(touches, ['read.hook open', 'read.start enumerate']);
});

test('a configuration lookup is independent only for not-found opens the same image made at startup and metadata of their existing ancestors', () => {
  // Arrange
  const missing = path.win32.join(config, 'active_config');
  const startup = startupMissingPaths([entry({ interval: 'beforeFirstMarker', kind: 'open', path: missing, statuses: ['0xc000003a'] })]);
  const roaming = path.win32.dirname(config);

  // Act
  const accepted = [
    configurationLookup(entry({ kind: 'open', path: missing, statuses: ['0xc000003a'] }), root, startup),
    configurationLookup(entry({ kind: 'open', path: config, statuses: ['0xc0000034'] }), root, startup),
    configurationLookup(entry({ kind: 'queryInfo', path: roaming }), root, startup),
  ];
  const refused = [
    configurationLookup(entry({ kind: 'read', path: roaming }), root, startup),
    configurationLookup(entry({ kind: 'open', path: missing, statuses: ['0x00000000'] }), root, startup),
    configurationLookup(entry({ kind: 'open', path: missing, statuses: ['0xc000003a'], image: 'cmd.exe' }), root, startup),
    configurationLookup(entry({ kind: 'open', path: path.win32.join(config, 'other'), statuses: ['0xc000003a'] }), root, startup),
    configurationLookup(entry({ kind: 'enumerate', path: roaming, detail: 'pattern=*' }), root, startup),
  ];

  // Assert
  assert.deepEqual(accepted, [true, true, true]);
  assert.deepEqual(refused, [false, false, false, false, false]);
});

test('cache-read phase checks require the branch outcome the design names', () => {
  // Arrange
  const sentinel = 'SENTINEL_CACHE';
  const read: CachePhase = { name: 'read', branch: 'allow', tool: 'Read', request: { file_path: cache } };
  const unoffered: CachePhase = { name: 'unoffered-edit', branch: 'unoffered', tool: 'Edit', request: { file_path: cache } };
  const native = (resultError: boolean, text: string) => [{ type: 'assistant', toolUses: [{ id: 'toolu_1', name: 'Read' }], content: [] },
    { type: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', is_error: resultError, content: text }] }];
  const hooks = (decision: string, postEvent: string | null) => [
    { phase: 'read', event: 'PreToolUse', tool: 'Read', toolUseId: 'toolu_1', at: 1, input: null },
    { phase: 'read', event: 'PreToolUseDecision', tool: 'Read', toolUseId: 'toolu_1', at: 2, input: null, decision: { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: decision } } },
    ...(postEvent === null ? [] : [{ phase: 'read', event: postEvent, tool: 'Read', toolUseId: 'toolu_1', at: 3, input: null }]),
  ];

  // Act
  const admitted = cachePhaseProblems(read, hooks('allow', 'PostToolUse'), native(false, sentinel), sentinel);
  const refusedRead = cachePhaseProblems(read, hooks('deny', null), native(true, 'hook error'), sentinel);
  const unofferedQuiet = cachePhaseProblems(unoffered, [], [], sentinel);
  const unofferedHooked = cachePhaseProblems(unoffered, hooks('deny', null), native(true, 'hook error'), sentinel);

  // Assert
  assert.deepEqual(admitted, []);
  assert.ok(refusedRead.length > 0);
  assert.deepEqual(unofferedQuiet, []);
  assert.ok(unofferedHooked.length > 0);
});
