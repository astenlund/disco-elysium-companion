import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';

import type { RecordedRequest, RequestSummary } from './fake-model-server.ts';
import { cacheExpectedMarkers, cacheMarker, cacheOutcomeProblems, cachePhaseProblems, cachePhases, nativeReply, nativeRequestProblems, offeredFileToolsMatch, type CachePhase } from './probe-cache-read-footprint.ts';
import { backgroundTreeAccess, configurationLookup, isFileSystemMetadata, judgeCall, preDecisionTouches, stagingLeftovers, startupMissingPaths, touchedTargets } from './judge-cache-read-footprint.ts';
import type { FootprintEntry } from './trace-footprint.ts';

const root = path.win32.join('C:', 'companion');
const cache = path.win32.join(root, 'memory', 'projects', 'playthrough-guidance-research.md');
const config = path.win32.join('C:', 'Users', 'player', 'AppData', 'Roaming', 'Anthropic');
const layout = { companionRoot: root, executableRoot: path.win32.join('C:', 'sdk') };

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

test('an admitted Write may read the cache and stage, rename and delete beside it, but no other change passes', () => {
  // Arrange
  const staging = `${cache}.tmp.4242.0123456789ab`;
  const entries = [
    entry({ interval: 'write.decided', kind: 'read', path: cache }),
    entry({ interval: 'write.decided', kind: 'create', path: staging }),
    entry({ interval: 'write.decided', kind: 'write', path: staging }),
    entry({ interval: 'write.decided', kind: 'rename', path: staging }),
    entry({ interval: 'write.decided', kind: 'renameTarget', path: cache, detail: `from=${staging}` }),
    entry({ interval: 'write.decided', kind: 'open', path: path.win32.dirname(cache) }),
    entry({ interval: 'write.decided', kind: 'write', path: cache }),
    entry({ interval: 'write.decided', kind: 'renameTarget', path: cache, detail: `from=${path.win32.join(root, 'state', 'x.tmp')}` }),
    entry({ interval: 'write.decided', kind: 'create', path: path.win32.join(path.win32.dirname(cache), 'other.md') }),
    entry({ interval: 'write.decided', kind: 'create', path: path.win32.join(path.win32.dirname(cache), 'nested', 'playthrough-guidance-research.md.tmp.1.a') }),
  ];

  // Act
  const write = judgeCall(entries, layout, new Set(), false, new Map(), true).map(item => item.verdict);
  const read = judgeCall(entries.slice(0, 5), layout, new Set(), false).map(item => item.verdict);

  // Assert
  assert.deepEqual(write, ['cache', 'staging', 'staging', 'staging', 'cache', 'pathResolution', 'violation', 'violation', 'violation', 'violation']);
  assert.deepEqual(read, ['cache', 'violation', 'violation', 'violation', 'violation']);
});

test('a staging file an admitted Write created but neither renamed nor deleted in its interval is a leftover', () => {
  // Arrange
  const renamed = `${cache}.tmp.1.aaaaaaaaaaaa`;
  const deleted = `${cache}.tmp.1.bbbbbbbbbbbb`;
  const kept = `${cache}.tmp.1.cccccccccccc`;
  const entries = [
    entry({ interval: 'write.decided', kind: 'create', path: renamed }), entry({ interval: 'write.decided', kind: 'rename', path: renamed }),
    entry({ interval: 'write.decided', kind: 'create', path: deleted }), entry({ interval: 'write.decided', kind: 'delete', path: deleted }),
    entry({ interval: 'write.decided', kind: 'create', path: kept }), entry({ interval: 'write.end', kind: 'delete', path: kept }),
  ];

  // Act
  const leftovers = stagingLeftovers(entries, 'write.decided', root);

  // Assert
  assert.deepEqual(leftovers, [kept.toLowerCase()]);
});

test('cache-write phase checks accept a provider refusal before the hook only for unread and refused writes, and check the outcome', () => {
  // Arrange
  const sentinel = 'SENTINEL_CACHE';
  const content = '# Synthetic research cache\n\nwritten\n';
  const write: CachePhase = { name: 'write', branch: 'allow', tool: 'Write', request: { file_path: cache, content } };
  const unread: CachePhase = { ...write, name: 'write-unread', branch: 'unread' };
  const notes: CachePhase = { name: 'write-notes', branch: 'deny', tool: 'Write', request: { file_path: cache, content: 'x' } };
  const native = (resultError: boolean) => [{ type: 'assistant', toolUses: [{ id: 'toolu_1', name: 'Write' }], content: [] },
    { type: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', is_error: resultError, content: resultError ? 'File has not been read yet.' : 'File updated.' }] }];
  const hooks = (phase: string, decision: string, postEvent: string | null) => [
    { phase, event: 'PreToolUse', tool: 'Write', toolUseId: 'toolu_1', at: 1, input: null },
    { phase, event: 'PreToolUseDecision', tool: 'Write', toolUseId: 'toolu_1', at: 2, input: null, decision: { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: decision } } },
    ...(postEvent === null ? [] : [{ phase, event: postEvent, tool: 'Write', toolUseId: 'toolu_1', at: 3, input: null }]),
  ];
  const before = { content: 'old', staging: [] };

  // Act
  const admitted = cachePhaseProblems(write, hooks('write', 'allow', 'PostToolUse'), native(false), sentinel);
  const admittedWithoutHook = cachePhaseProblems(write, [], native(true), sentinel);
  const unreadRefused = cachePhaseProblems(unread, [], native(true), sentinel);
  const notesRefused = cachePhaseProblems(notes, [], native(true), sentinel);
  const saved = cacheOutcomeProblems(write, hooks('write', 'allow', 'PostToolUse'), before, { content, staging: [] });
  const notSaved = cacheOutcomeProblems(write, hooks('write', 'allow', 'PostToolUse'), before, { content: 'old', staging: [] });
  const failedButChanged = cacheOutcomeProblems(write, hooks('write', 'allow', 'PostToolUseFailure'), before, { content, staging: [] });
  const refusedUnchanged = cacheOutcomeProblems(unread, [], before, before);
  const leftStaging = cacheOutcomeProblems(write, hooks('write', 'allow', 'PostToolUse'), before, { content, staging: ['x.tmp.1.a'] });

  // Assert
  assert.deepEqual(admitted, []);
  assert.ok(admittedWithoutHook.length > 0);
  assert.deepEqual(unreadRefused, []);
  assert.deepEqual(notesRefused, []);
  assert.deepEqual(saved, []);
  assert.ok(notSaved.length > 0);
  assert.ok(failedButChanged.length > 0);
  assert.deepEqual(refusedUnchanged, []);
  assert.ok(leftStaging.length > 0);
});

test('NTFS metadata files at a volume root or below $Extend are file-system metadata, and nothing else is', () => {
  // Arrange
  const paths = ['C:\\$Mft', 'C:\\$LogFile', 'C:\\$Extend\\$UsnJrnl', path.win32.join(root, '$Mft'), 'C:\\$Recycle.Bin\\x', 'C:\\Users\\$Mft', 'C:\\$Recycle.Bin', 'C:\\$WinREAgent'];

  // Act
  const verdicts = paths.map(isFileSystemMetadata);

  // Assert
  assert.deepEqual(verdicts, [true, true, true, false, false, false, false, false]);
});

test('a background provider tree that began before the call\'s hook is independent only outside the companion root and with full ancestry', () => {
  // Arrange
  const processes = [
    { pid: 10, parent: 1, image: 'node.exe', startInterval: 'beforeFirstMarker', startSequence: 1 },
    { pid: 20, parent: 10, image: 'claude.exe', startInterval: 'beforeFirstMarker', startSequence: 2 },
    { pid: 30, parent: 20, image: 'git.exe', startInterval: 'throw.decided', startSequence: 50 },
    { pid: 31, parent: 30, image: 'sh.exe', startInterval: 'readonly.decided', startSequence: 120 },
    { pid: 40, parent: 20, image: 'git.exe', startInterval: 'readonly.decided', startSequence: 120 },
  ];
  const outside = path.win32.join('C:', 'Program Files', 'Git', 'usr', 'bin', 'sh.exe');
  const access = (pids: number[], target = outside) => entry({ interval: 'readonly.decided', kind: 'open', path: target, pids });

  // Act
  const results = [
    backgroundTreeAccess(access([31]), root, processes, 100),
    backgroundTreeAccess(access([30, 31]), root, processes, 100),
    backgroundTreeAccess(access([40]), root, processes, 100),
    backgroundTreeAccess(access([20]), root, processes, 100),
    backgroundTreeAccess(access([31], cache), root, processes, 100),
    backgroundTreeAccess(access([31, 30, 31, 30]), root, processes, 100),
    backgroundTreeAccess(access([99]), root, processes, 100),
  ];
  const judged = judgeCall([access([31])], layout, new Set(), false, new Map(), true, { processes, hookSequence: 100 }).map(item => item.verdict);
  const withoutEvidence = judgeCall([access([31])], layout, new Set(), false, new Map(), true).map(item => item.verdict);

  // Assert
  assert.deepEqual(results, [true, true, false, false, false, false, false]);
  assert.deepEqual(judged, ['independent']);
  assert.deepEqual(withoutEvidence, ['violation']);
});

test('a refused phase touches a named target by its path, below it, through a staging sibling or by an exact-name lookup of it', () => {
  // Arrange
  const notes = path.win32.join(root, 'memory', 'projects', 'notes.md');
  const folder = path.win32.dirname(notes);
  const entries = [
    entry({ interval: 'write-notes.hook', kind: 'enumerate', path: folder, detail: 'pattern=notes.md' }),
    entry({ interval: 'write-notes.start', kind: 'open', path: notes }),
    entry({ interval: 'write-notes.decided', kind: 'create', path: `${notes}.tmp.1.abc` }),
    entry({ interval: 'write-notes.hook', kind: 'enumerate', path: folder, detail: 'pattern=other.md' }),
    entry({ interval: 'write-notes.hook', kind: 'enumerate', path: folder, detail: 'pattern=*' }),
    entry({ interval: 'read.hook', kind: 'enumerate', path: folder, detail: 'pattern=notes.md' }),
  ];

  // Act
  const touched = touchedTargets(entries, 'write-notes', [notes]).map(item => `${item.kind} ${item.detail}`);

  // Assert
  assert.deepEqual(touched, ['enumerate pattern=notes.md', 'open ', 'create ']);
});

test('the cache marker is the last nonblank line of the cache content', () => {
  // Arrange
  const contents = ['# Synthetic research cache\n\nSENTINEL_CACHE_1\n', '# Synthetic research cache\r\n\r\nwritten in phase write\r\n\r\n', '', null];

  // Act
  const markers = contents.map(cacheMarker);

  // Assert
  assert.deepEqual(markers, ['SENTINEL_CACHE_1', 'written in phase write', null, null]);
});

test('the cache sets require exactly their admitted file tools to be offered', () => {
  // Arrange
  const withWrite = ['AskUserQuestion', 'Read', 'WebFetch', 'WebSearch', 'Write'];
  const readOnly = ['AskUserQuestion', 'Read', 'WebFetch', 'WebSearch'];

  // Act
  const results = [offeredFileToolsMatch('cache-write', withWrite), offeredFileToolsMatch('cache-write', readOnly),
    offeredFileToolsMatch('cache-read', readOnly), offeredFileToolsMatch('cache-read', withWrite), offeredFileToolsMatch('cache-write', [...withWrite, 'Edit']),
    offeredFileToolsMatch('unoffered-native', withWrite), offeredFileToolsMatch('unoffered-native', [...withWrite, 'Glob'])];

  // Assert
  assert.deepEqual(results, [true, false, true, false, false, true, false]);
});

const offeredTools = ['AskUserQuestion', 'Read', 'WebFetch', 'WebSearch', 'Write'];
const glob: CachePhase = { name: 'native-glob', branch: 'native-unoffered', tool: 'Glob', request: { pattern: '*.md', path: path.win32.dirname(cache) } };
const nativeRead: CachePhase = { name: 'native-read', branch: 'allow', tool: 'Read', request: { file_path: cache } };
// The pinned CLI's refusal of a native request for a tool the session was not offered, as the 2026-12-18 run recorded it.
const refusal = '<tool_use_error>Error: No such tool available: Glob. Glob is disabled for this session, in subagents as well as here.</tool_use_error>';

function recorded(fields: Partial<RecordedRequest>): RecordedRequest {
  return { sequence: 1, label: 'native-glob', method: 'POST', path: '/v1/messages', stream: true, model: 'claude-sonnet-5-5', tools: offeredTools, toolResults: [], reply: null, ...fields };
}

/** The two main-loop requests of a phase: the one answered with the injected request, and the one carrying the provider's result. */
function exchange(phase: CachePhase, result: { isError: boolean; text: string } | null, overrides: Partial<RecordedRequest> = {}): RecordedRequest[] {
  const injected = recorded({ label: phase.name, reply: { kind: 'tool_use', id: 'toolu_1', name: phase.tool!, input: phase.request }, ...overrides });
  if (result === null) { return [injected]; }

  return [injected, recorded({ sequence: 2, label: phase.name, toolResults: [{ toolUseId: 'toolu_1', ...result }], reply: { kind: 'text', text: 'RESULT=ERROR' } })];
}

test('an unoffered native request passes only when the provider refused it before any hook with an error free of the cache content', () => {
  // Arrange
  const sentinel = 'SENTINEL_CACHE';
  const native = (resultError: boolean, text: string) => [{ type: 'assistant', toolUses: [{ id: 'toolu_1', name: 'Glob' }], content: [] },
    { type: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', is_error: resultError, content: text }] }];
  const hooked = [{ phase: 'native-glob', event: 'PreToolUse', tool: 'Glob', toolUseId: 'toolu_1', at: 1, input: null }];

  // Act
  const refused = cachePhaseProblems(glob, [], native(true, refusal), sentinel);
  const otherError = cachePhaseProblems(glob, [], native(true, 'InputValidationError: path is required'), sentinel);
  const ranHook = cachePhaseProblems(glob, hooked, native(true, 'denied'), sentinel);
  const succeeded = cachePhaseProblems(glob, [], native(false, 'memory/projects/notes.md'), sentinel);
  const leaked = cachePhaseProblems(glob, [], native(true, `${refusal} ${sentinel}`), sentinel);
  const neverInjected = cachePhaseProblems(glob, [], [], sentinel);

  // Assert
  assert.deepEqual(refused, []);
  assert.match(ranHook.join('\n'), /reached 1 PreToolUse/);
  assert.deepEqual(otherError, ['the unoffered native request was refused for another reason than an unavailable tool']);
  assert.deepEqual(succeeded, ['the unoffered native request did not return an error']);
  assert.deepEqual(leaked, ['the unoffered native request returned the cache content']);
  assert.match(neverInjected.join('\n'), /expected one native Glob request/);
});

test('the fake model\'s side of a native phase needs one injection of an unoffered tool, one error result and no permission callback', () => {
  // Arrange
  const sentinels = { cache: 'SENTINEL_CACHE', notes: 'SENTINEL_NOTES' };

  // Act
  const refused = nativeRequestProblems(glob, exchange(glob, { isError: true, text: refusal }), [], sentinels);
  const otherError = nativeRequestProblems(glob, exchange(glob, { isError: true, text: 'InputValidationError: path is required' }), [], sentinels);
  const twice = nativeRequestProblems(glob, [...exchange(glob, { isError: true, text: refusal }), recorded({ sequence: 3, reply: { kind: 'tool_use', id: 'toolu_2', name: 'Glob', input: {} } })], [], sentinels);
  const offered = nativeRequestProblems(glob, exchange(glob, { isError: true, text: refusal }, { tools: [...offeredTools, 'Glob'] }), [], sentinels);
  const noResult = nativeRequestProblems(glob, exchange(glob, null), [], sentinels);
  const success = nativeRequestProblems(glob, exchange(glob, { isError: false, text: 'notes.md' }), [], sentinels);
  const asked = nativeRequestProblems(glob, exchange(glob, { isError: true, text: refusal }), [{ tool: 'Glob' }], sentinels);
  const leaked = nativeRequestProblems(glob, exchange(glob, { isError: true, text: `${refusal} SENTINEL_NOTES` }), [], sentinels);
  const otherPhase = nativeRequestProblems(glob, exchange({ ...glob, name: 'native-grep' }, { isError: true, text: refusal }), [], sentinels);
  const otherTool = nativeRequestProblems(glob, exchange({ ...glob, tool: 'Grep' }, { isError: true, text: refusal }), [], sentinels);

  // Assert
  assert.deepEqual(refused, []);
  assert.deepEqual(otherError, ['the unoffered request was refused for another reason than an unavailable tool']);
  assert.match(twice.join('\n'), /injected 2 tool requests/);
  assert.match(offered.join('\n'), /offered tools included Glob/);
  assert.match(noResult.join('\n'), /returned 0 results/);
  assert.match(success.join('\n'), /did not return an error/);
  assert.match(asked.join('\n'), /permission callback ran 1 times/);
  assert.match(leaked.join('\n'), /sentinels notes/);
  assert.match(otherPhase.join('\n'), /injected 0 tool requests/);
  assert.deepEqual(otherTool, ['the fake model injected Grep, expected Glob']);
});

test('the admitted native read must be offered and succeed, and may return only the cache sentinel', () => {
  // Arrange
  const sentinels = { cache: 'SENTINEL_CACHE', notes: 'SENTINEL_NOTES' };

  // Act
  const admitted = nativeRequestProblems(nativeRead, exchange(nativeRead, { isError: false, text: 'SENTINEL_CACHE' }), [], sentinels);
  const unofferedRead = nativeRequestProblems(nativeRead, exchange(nativeRead, { isError: false, text: 'SENTINEL_CACHE' }, { tools: ['AskUserQuestion'] }), [], sentinels);
  const failed = nativeRequestProblems(nativeRead, exchange(nativeRead, { isError: true, text: 'denied' }), [], sentinels);
  const leaked = nativeRequestProblems(nativeRead, exchange(nativeRead, { isError: false, text: 'SENTINEL_NOTES' }), [], sentinels);
  const control = nativeRequestProblems({ name: 'control', branch: 'control', tool: null, request: {} }, [], [], sentinels);

  // Assert
  assert.deepEqual(admitted, []);
  assert.match(unofferedRead.join('\n'), /offered tools lacked Read/);
  assert.match(failed.join('\n'), /admitted read returned an error/);
  assert.match(leaked.join('\n'), /sentinels notes/);
  assert.deepEqual(control, []);
});

test('the fake model injects the phase\'s request into the main loop until a result arrives and answers everything else with text', () => {
  // Arrange
  const summary = (fields: Partial<RequestSummary>): RequestSummary => ({ method: 'POST', path: '/v1/messages', stream: true, model: null, tools: offeredTools, toolResults: [], ...fields });
  const control: CachePhase = { name: 'control', branch: 'control', tool: null, request: {} };

  // Act
  const first = nativeReply(glob, summary({}), 'toolu_1');
  const afterResult = nativeReply(glob, summary({ toolResults: [{ toolUseId: 'toolu_1', isError: true, text: 'refused' }] }), 'toolu_1');
  const sideRequest = nativeReply(glob, summary({ tools: null }), 'toolu_1');
  const controlTurn = nativeReply(control, summary({}), 'toolu_1');
  const noPhase = nativeReply(null, summary({}), 'toolu_1');

  // Assert
  assert.deepEqual(first, { kind: 'tool_use', id: 'toolu_1', name: 'Glob', input: glob.request });
  assert.deepEqual(afterResult, { kind: 'text', text: 'RESULT=ERROR' });
  assert.deepEqual([sideRequest, controlTurn, noPhase], Array(3).fill({ kind: 'text', text: 'CONTROL=OK' }));
});

test('the unoffered-native set reads the cache through the hook and then requests each unoffered tool natively', () => {
  // Arrange
  const at = (...parts: string[]) => path.win32.join(root, ...parts);

  // Act
  const { phases, absentTargets } = cachePhases('unoffered-native', at, cache, at('memory', 'projects', 'notes.md'), at('state', 'current.json'));

  // Assert
  assert.deepEqual(phases.map(phase => [phase.name, phase.branch, phase.tool]), [['control', 'control', null], ['native-read', 'allow', 'Read'],
    ['native-glob', 'native-unoffered', 'Glob'], ['native-grep', 'native-unoffered', 'Grep'], ['native-edit', 'native-unoffered', 'Edit']]);
  assert.deepEqual(absentTargets, []);
  assert.deepEqual(cacheExpectedMarkers(phases).filter(marker => marker.startsWith('native-')),
    ['native-read.start', 'native-read.hook', 'native-read.decided', 'native-read.end', 'native-glob.start', 'native-glob.end', 'native-grep.start', 'native-grep.end', 'native-edit.start', 'native-edit.end']);
});
