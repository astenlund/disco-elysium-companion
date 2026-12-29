import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { isFileSystemMetadata, judgeFootprint, judgeTranscript, proofLimits, transcriptPaths, type AnalysisInput } from './judge-startup-initialization.ts';
import type { FootprintEntry } from './trace-footprint.ts';
import { boundProviderSession, initializationCategories, sessionTranscript } from './traced-chat.ts';

const execute = promisify(execFile);
const repository = path.win32.resolve(fileURLToPath(new URL('../../../', import.meta.url)));
const profile = path.win32.join('C:', 'Users', 'player', '.claude');
const launchedAt = '2026-12-12T03:00:00.000Z';

function entry(fields: Partial<FootprintEntry> & Pick<FootprintEntry, 'kind' | 'path'>): FootprintEntry {
  return { interval: 'chat.start', role: 'provider', image: 'claude.exe', area: 'other', category: 'other', detail: '', count: 1, firstSequence: 1, statuses: ['0x00000000'], pids: [1], ...fields };
}

function analysis(entries: FootprintEntry[], fields: Partial<AnalysisInput> = {}): AnalysisInput {
  return { rootSeen: true, truncated: false, missingMarkers: [], entries, xperfExit: 0, loss: { exit: 0, lostBuffers: 0, lostEvents: 0 }, ...fields };
}

const line = (value: Record<string, unknown>): string => JSON.stringify(value);

const judgeScript = path.join(repository, 'runtime', 'test', 'live', 'judge-startup-initialization.ts');

/** Runs the judge's command line and returns its exit code, its verdict and each transcript violation as `<path>: <reason>`. */
async function judgeFiles(record: string, footprint: string): Promise<{ readonly code: number; readonly passed: unknown; readonly limits: unknown; readonly transcriptViolations: string[] }> {
  let stdout = '';
  let code = 0;
  try { stdout = (await execute(process.execPath, [judgeScript, record, footprint], { windowsHide: true })).stdout; }
  catch (error) { stdout = String((error as { stdout?: string }).stdout ?? ''); code = Number((error as { code?: number }).code ?? -1); }
  const verdict = JSON.parse(stdout) as { readonly passed: unknown; readonly limits?: unknown; readonly transcripts?: readonly { readonly path: string; readonly violations: readonly { readonly reason: string }[] }[] };

  return { code, passed: verdict.passed, limits: verdict.limits, transcriptViolations: (verdict.transcripts ?? []).flatMap(item => item.violations.map(found => `${item.path}: ${found.reason}`)) };
}

async function scratch(): Promise<{ readonly base: string; readonly close: () => Promise<void> }> {
  const base = path.join(repository, '.tmp', `judge-startup-initialization-${randomUUID()}`);
  await fs.mkdir(base, { recursive: true });

  return { base, close: () => fs.rm(base, { recursive: true, force: true }) };
}

test('provider changes inside the profile and NTFS journal writes pass, and unattributed lazy-writer entries are only listed', () => {
  // Arrange
  const entries = [
    entry({ kind: 'create', path: path.win32.join(profile, 'sessions', '1.json'), category: 'sessionRegistry', detail: 'disposition=3 outcome=created' }),
    entry({ kind: 'renameTarget', path: `${profile}.json`, category: 'profileConfig' }),
    entry({ kind: 'create', path: path.win32.join(profile, 'companion-provider-tmp', 'claude'), category: 'profileOther' }),
    entry({ kind: 'write', path: path.win32.join('C:', '$LogFile') }),
    entry({ kind: 'read', path: path.win32.join('C:', 'Git', 'companion', 'CLAUDE.md'), category: 'companionRoot' }),
    entry({ kind: 'write', path: path.win32.join('C:', 'Windows', 'Prefetch', 'GIT.EXE-1.pf'), role: 'lazyWriter', image: 'System' }),
  ];

  // Act
  const judged = judgeFootprint(analysis(entries));

  // Assert
  assert.equal(judged.usable, true);
  assert.deepEqual(judged.violations, []);
  assert.equal(judged.allowed, 3);
  assert.equal(judged.volumeMetadata.length, 1);
  assert.equal(judged.unattributed.length, 1);
});

test('a provider change outside the profile, or any provider event outside the chat, is a violation', () => {
  // Arrange
  const entries = [
    entry({ kind: 'create', path: path.win32.join('C:', 'Users', 'player', 'AppData', 'Local', 'Temp', 'claude', 'fswatch-probe-x'), category: 'temp' }),
    entry({ kind: 'write', path: path.win32.join('C:', 'Git', 'companion', 'state', 'current.json'), category: 'companionRoot' }),
    entry({ kind: 'read', path: path.win32.join(profile, 'settings.json'), category: 'profileOther', interval: 'chat.end' }),
    entry({ kind: 'open', path: path.win32.join(profile, 'settings.json'), category: 'profileOther', interval: 'beforeFirstMarker' }),
  ];

  // Act
  const reasons = judgeFootprint(analysis(entries)).violations.map(item => item.reason);

  // Assert
  assert.deepEqual(reasons, ['a provider create outside the approved profile footprint (temp)', 'a provider write outside the approved profile footprint (companionRoot)',
    'the provider was active after the chat returned', 'the provider was active before the chat began']);
});

test('an incomplete capture is unusable rather than clean', () => {
  // Arrange
  const profileWrite = entry({ kind: 'write', path: path.win32.join(profile, 'sessions', '1.json'), category: 'sessionRegistry' });

  // Act
  const lost = judgeFootprint(analysis([profileWrite], { loss: { exit: 0, lostBuffers: 0, lostEvents: 3 } }));
  const unmarked = judgeFootprint(analysis([profileWrite], { missingMarkers: ['chat.end'] }));
  const silent = judgeFootprint(analysis([entry({ kind: 'read', path: 'C:', role: 'harness', image: 'node.exe' })]));
  const { loss: _omitted, ...withoutLoss } = analysis([profileWrite]);
  const unrecorded = judgeFootprint(withoutLoss);

  // Assert
  assert.equal(lost.usable, false);
  assert.deepEqual(unrecorded.unusable, ['the trace lost buffers or events, or its loss totals are unknown']);
  assert.equal(unmarked.usable, false);
  assert.deepEqual(silent.unusable, ['the capture holds no provider entry']);
});

test('a transcript passes with no model entry since the launch and fails on model input or output after it', () => {
  // Arrange
  const before = line({ type: 'user', timestamp: '2026-12-12T02:59:59.000Z', message: { role: 'user', content: 'earlier' } });
  const summary = line({ type: 'summary', summary: 'earlier session' });
  const input = line({ type: 'user', timestamp: '2026-12-12T03:00:05.000Z', message: { role: 'user', content: 'now' } });
  const output = line({ type: 'assistant', timestamp: '2026-12-12T03:00:06.000Z', message: { content: [{ type: 'tool_use', name: 'Read' }] } });

  // Act
  const clean = judgeTranscript([before, summary, ''].join(String.fromCharCode(10)), launchedAt);
  const dirty = judgeTranscript([before, input, output].join(String.fromCharCode(10)), launchedAt);

  // Assert
  assert.deepEqual({ usable: clean.usable, violations: clean.violations.length }, { usable: true, violations: 0 });
  assert.deepEqual(dirty.violations.map(item => item.line), [2, 3]);
});

test('the transcripts to judge are the bound one and every transcript file the provider changed during the chat, once each', () => {
  // Arrange
  const projects = path.win32.join(profile, 'projects', 'C--Git-companion');
  const bound = path.win32.join(projects, 'final.jsonl');
  const entries = [
    entry({ kind: 'create', path: path.win32.join(projects, 'earlier.jsonl'), category: 'transcript' }),
    entry({ kind: 'write', path: path.win32.join(projects, 'FINAL.jsonl'), category: 'transcript' }),
    entry({ kind: 'read', path: path.win32.join(projects, 'read-only.jsonl'), category: 'transcript' }),
    entry({ kind: 'write', path: path.win32.join(projects, 'after.jsonl'), category: 'transcript', interval: 'chat.end' }),
    entry({ kind: 'write', path: path.win32.join(projects, 'harness.jsonl'), category: 'transcript', role: 'harness', image: 'node.exe' }),
    entry({ kind: 'create', path: path.win32.join(projects, 'final'), category: 'transcript' }),
  ];

  // Act
  const judged = transcriptPaths(entries, bound);
  const unbound = transcriptPaths([], null);

  // Assert
  assert.deepEqual(judged, [bound, path.win32.join(projects, 'earlier.jsonl')]);
  assert.deepEqual(unbound, []);
});

test('an unreadable transcript line or a model entry without a timestamp makes the transcript unusable', () => {
  // Arrange
  const broken = ['{"type":"user"', line({ type: 'assistant', message: {} })].join(String.fromCharCode(10));

  // Act
  const judged = judgeTranscript(broken, launchedAt);

  // Assert
  assert.equal(judged.usable, false);
  assert.deepEqual(judged.unusable, ['line 1 is not JSON', 'line 2 is an entry of type assistant without a readable timestamp']);
});

test("the judge reads every transcript the provider wrote during the chat, not only the final binding's", async () => {
  // Arrange
  const area = await scratch();
  try {
    const earlier = path.join(area.base, 'profile', 'projects', 'C--Git-companion', 'earlier.jsonl');
    await fs.mkdir(path.dirname(earlier), { recursive: true });
    await fs.writeFile(earlier, line({ type: 'user', timestamp: '2026-12-12T03:00:02.000Z', message: { role: 'user', content: 'sent during a resume' } }) + String.fromCharCode(10));
    const record = { id: 'r', pid: 42, companionRoot: area.base, launchedAt, endedAt: '2026-12-12T03:01:00.000Z', exitCode: 0, error: null,
      providerSessionId: 'final', bindingNote: null, transcript: null };
    const footprint = { rootPid: 42, ...analysis([entry({ kind: 'create', path: earlier, category: 'transcript', detail: 'disposition=2 outcome=created' })]) };
    await fs.writeFile(path.join(area.base, 'record.json'), JSON.stringify(record));
    await fs.writeFile(path.join(area.base, 'footprint.json'), JSON.stringify(footprint));

    // Act
    const verdict = await judgeFiles(path.join(area.base, 'record.json'), path.join(area.base, 'footprint.json'));

    // Assert
    assert.equal(verdict.code, 1);
    assert.equal(verdict.passed, false);
    assert.deepEqual(verdict.transcriptViolations, [`${earlier}: model input was recorded after the launch`]);
    assert.deepEqual(verdict.limits, proofLimits);
  } finally {
    await area.close();
  }
});

test('the categories try the markers and saves before the profile, and the companion root last', () => {
  // Arrange
  const layout = { companionRoot: path.win32.join('C:', 'Git', 'companion'), saveDirectory: path.win32.join('C:', 'Saves'), markers: path.win32.join('C:', 'Git', 'companion', '.tmp', 'm') };

  // Act
  const names = initializationCategories(layout, profile, path.win32.join('C:', 'Temp')).map(rule => rule.name);

  // Assert
  assert.deepEqual(names, ['marker', 'saves', 'transcript', 'sessionRegistry', 'fileHistory', 'backup', 'profileCache', 'pluginCache', 'profileConfig', 'profileOther', 'temp', 'companionRoot']);
});

test('the bound session is read from the one binding, and its transcript is found under any project folder', async () => {
  // Arrange
  const area = await scratch();
  try {
    const root = path.join(area.base, 'root');
    const scope = path.join(root, 'runtime-data', 'g-1', 'p-1');
    await fs.mkdir(scope, { recursive: true });
    await fs.writeFile(path.join(scope, 'agent-session.json'), JSON.stringify({ agentSessionVersion: 1, providerSessionId: 'abc-123' }));
    const projects = path.join(area.base, 'profile', 'projects', 'C--Git-companion');
    await fs.mkdir(projects, { recursive: true });
    await fs.writeFile(path.join(projects, 'abc-123.jsonl'), '');

    // Act
    const bound = await boundProviderSession(root);
    const found = await sessionTranscript('abc-123', path.join(area.base, 'profile'));
    const missing = await sessionTranscript('other', path.join(area.base, 'profile'));
    const unbound = await boundProviderSession(path.join(area.base, 'empty'));

    // Assert
    assert.deepEqual(bound, { id: 'abc-123', note: null });
    assert.equal(found, path.join(projects, 'abc-123.jsonl'));
    assert.equal(missing, null);
    assert.deepEqual(unbound, { id: null, note: 'found 0 bindings' });
  } finally {
    await area.close();
  }
});

test('NTFS metadata files at a volume root or below $Extend are file-system metadata, and nothing else is', () => {
  // Arrange
  const paths = ['C:\\$Mft', 'C:\\$LogFile', 'C:\\$Extend\\$UsnJrnl', path.win32.join(repository, '$Mft'), 'C:\\$Recycle.Bin\\x', 'C:\\Users\\$Mft', 'C:\\$Recycle.Bin', 'C:\\$WinREAgent'];

  // Act
  const verdicts = paths.map(isFileSystemMetadata);

  // Assert
  assert.deepEqual(verdicts, [true, true, true, false, false, false, false, false]);
});
