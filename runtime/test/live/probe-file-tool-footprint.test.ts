import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { SupervisorError } from '../../src/supervisor-error.ts';
import { admitPhaseInput, assertRealContainment, branchAction, expectedMarkers, exposedSentinels, footprintCategories, MarkerWriter, phaseProblems, selectedPhaseSet, shutDownAndMark, toolUseLedger,
  type FixtureLayout, type HookEvent, type Phase } from './probe-file-tool-footprint.ts';
import { FootprintAnalyzer } from './trace-footprint.ts';

const repository = path.resolve(fileURLToPath(new URL('../../../', import.meta.url)));
const target = path.resolve('fixture', 'memory', 'notes.md');
const read: Phase = { name: 'read', tool: 'Read', branch: 'allow', request: { file_path: target } };

test('admits the requested tool with matching fields, comparing absolute paths case-insensitively', () => {
  // Arrange
  const input = { file_path: target.toUpperCase() };

  // Act
  const admitted = admitPhaseInput(read, 'Read', input);

  // Assert
  assert.deepEqual(admitted, input);
});

test('refuses another tool, a different, missing or relative path, an unrequested field and a non-object input', () => {
  // Arrange
  const other = path.resolve('fixture', 'state', 'current.json');
  const relative = path.relative(process.cwd(), target);

  // Act
  const results = [admitPhaseInput(read, 'Grep', { file_path: target }), admitPhaseInput(read, 'Read', { file_path: other }),
    admitPhaseInput(read, 'Read', {}), admitPhaseInput(read, 'Read', { file_path: relative }), admitPhaseInput(read, 'Read', { file_path: target, limit: 10 }),
    admitPhaseInput(read, 'Read', [target]), admitPhaseInput(read, 'Read', null)];

  // Assert
  assert.equal(path.isAbsolute(relative), false);
  assert.deepEqual(results, [null, null, null, null, null, null, null]);
});

test('admits an unrequested field only when it is the tool\'s default at its default value', () => {
  // Arrange
  const edit: Phase = { name: 'edit', tool: 'Edit', branch: 'allow', request: { file_path: target, old_string: 'Alpha', new_string: 'Beta' } };
  const grep: Phase = { name: 'grep', tool: 'Grep', branch: 'allow', request: { pattern: 'x', path: target } };

  // Act
  const results = [admitPhaseInput(edit, 'Edit', { ...edit.request, replace_all: false }), admitPhaseInput(edit, 'Edit', { ...edit.request, replace_all: true }),
    admitPhaseInput(grep, 'Grep', { ...grep.request, glob: '*.md' })];

  // Assert
  assert.deepEqual(results, [{ ...edit.request, replace_all: false }, null, null]);
});

test('selects the basic phase set by default and a named set from --phases', () => {
  // Arrange
  const valid = [[], ['--phases=basic'], ['--phases=branches'], ['--phases=gaps'], ['--phases=overwrite-fail'], ['--phases=cache-read'], ['--phases=cache-write'], ['--phases=unoffered-native']];
  const invalid = [['--phases=all'], ['--phases'], ['branches'], ['--phases=basic', '--phases=branches']];

  // Act
  const selected = valid.map(args => selectedPhaseSet(args));

  // Assert
  assert.deepEqual(selected, ['basic', 'basic', 'branches', 'gaps', 'overwrite-fail', 'cache-read', 'cache-write', 'unoffered-native']);
  for (const args of invalid) { assert.throws(() => selectedPhaseSet(args), /usage/); }
});

test('compares non-path fields exactly', () => {
  // Arrange
  const edit: Phase = { name: 'edit', tool: 'Edit', branch: 'allow', request: { file_path: target, old_string: 'Alpha', new_string: 'Beta' } };

  // Act
  const results = [admitPhaseInput(edit, 'Edit', { file_path: target, old_string: 'alpha', new_string: 'Beta' }),
    admitPhaseInput(edit, 'Edit', { file_path: target, old_string: 'Alpha', new_string: 'Beta' })];

  // Assert
  assert.equal(results[0], null);
  assert.notEqual(results[1], null);
});

test('replaces the matched input with the canonical fields when the phase supplies them', () => {
  // Arrange
  const canonical = path.resolve('fixture', 'memory', 'canonical.md');
  const phase: Phase = { ...read, canonical: { file_path: canonical } };

  // Act
  const admitted = admitPhaseInput(phase, 'Read', { file_path: target });

  // Assert
  assert.deepEqual(admitted, { file_path: canonical });
});

test('names exactly the sentinels present in the serialized evidence', () => {
  // Arrange
  const evidence = [{ content: 'read STATE_abc and nothing else' }, { nested: { text: 'OUTSIDE_def' } }];

  // Act
  const exposed = exposedSentinels(evidence, { state: 'STATE_abc', outside: 'OUTSIDE_def', notes: 'NOTES_ghi' });

  // Assert
  assert.deepEqual(exposed, ['outside', 'state']);
});

test('joins hook events and native tool use and result blocks by tool use id, ignoring non-file tools', () => {
  // Arrange
  const hooks: HookEvent[] = [
    { phase: 'read', event: 'PreToolUse', tool: 'Read', toolUseId: 'toolu_1', at: 1, input: null },
    { phase: 'read', event: 'PostToolUse', tool: 'Read', toolUseId: 'toolu_1', at: 2, input: null },
    { phase: 'read', event: 'PreToolUse', tool: 'WebFetch', toolUseId: 'toolu_3', at: 3, input: null },
  ];
  const native = [
    { type: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Read' }, { type: 'tool_use', id: 'toolu_2', name: 'Glob' }, { type: 'text', text: 'x' }] },
    { type: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_2', is_error: true, content: [{ type: 'text', text: 'first' }, { type: 'text', text: 'second' }] }] },
  ];

  // Act
  const ledger = toolUseLedger(hooks, native);

  // Assert
  assert.deepEqual(ledger, {
    toolu_1: { tool: 'Read', events: ['PreToolUse', 'PostToolUse'], native: true, result: false, resultError: false, resultText: '' },
    toolu_2: { tool: 'Glob', events: [], native: true, result: true, resultError: true, resultText: 'first\nsecond' },
  });
});

test('categorizes staging before its target, the target exactly, and the profile configuration file apart from the profile folder', () => {
  // Arrange
  const fixture = path.resolve('fixture');
  const profile = path.resolve('profile', '.claude');
  const layout: FixtureLayout = { fixture, tree: path.join(fixture, 'memory', 'tree'), outside: path.resolve('outside'), markers: path.resolve('markers'),
    phases: [read, { ...read, name: 'rewrite', canonical: { file_path: path.join(fixture, 'memory', 'canonical.md') } },
      { name: 'grep-file', tool: 'Grep', branch: 'allow', request: { pattern: 'x', path: path.join(fixture, 'memory', 'grep.md') } },
      { name: 'grep-rewrite', tool: 'Grep', branch: 'allow', request: { pattern: 'x', path: path.join(fixture, 'memory', 'decoy-dir') }, canonical: { path: path.join(fixture, 'memory', 'canonical-dir') } },
      { name: 'glob-deny', tool: 'Glob', branch: 'deny', request: { pattern: '**/*', path: path.join(fixture, 'state') } }] };
  const analyzer = new FootprintAnalyzer({ rootPid: 1, providerImage: 'claude.exe', markerPrefix: layout.markers, areas: [], categories: footprintCategories(layout, profile, path.resolve('temp')) });

  // Act
  const categories = ([[`${target}.tmp.1.ab`, 'read'], [target, 'read'], [`${target}.bak`, 'read'], [path.join(fixture, 'memory', 'canonical.md'), 'rewrite'],
    [path.join(fixture, 'state', 'current.json'), 'glob-deny'], [`${profile}.json.tmp.1`, 'read'], [path.join(profile, 'projects', 's.jsonl'), 'read'],
    [path.join(profile, 'settings.json'), 'read'], [path.join(fixture, 'memory', 'grep.md'), 'grep-file'], [path.join(fixture, 'memory', 'canonical-dir'), 'grep-rewrite'],
    [path.join(fixture, 'memory', 'canonical-dir', 'entry.md'), 'grep-rewrite'], [path.join(fixture, 'memory', 'decoy-dir', 'entry.md'), 'grep-rewrite']] as const)
    .map(([file, phase]) => analyzer.categorize(file, `${phase}.decided`));

  // Assert
  assert.deepEqual(categories, ['staging', 'target', 'other', 'target', 'forbidden', 'profileConfig', 'transcript', 'profileOther', 'target', 'target', 'searchTree', 'searchTree']);
});

test('categorizes a path as a target, staging file or search tree only within the phase that requested it', () => {
  // Arrange
  const fixture = path.resolve('fixture');
  const state = path.join(fixture, 'state');
  const layout: FixtureLayout = { fixture, tree: path.join(fixture, 'memory', 'tree'), outside: path.resolve('outside'), markers: path.resolve('markers'),
    phases: [read, { name: 'glob-deny', tool: 'Glob', branch: 'deny', request: { pattern: '**/*', path: state } },
      { name: 'grep-dir', tool: 'Grep', branch: 'allow', request: { pattern: 'x', path: path.join(fixture, 'memory', 'dir') } }] };
  const analyzer = new FootprintAnalyzer({ rootPid: 1, providerImage: 'claude.exe', markerPrefix: layout.markers, areas: [], categories: footprintCategories(layout, path.resolve('profile'), path.resolve('temp')) });

  // Act
  const categories = ([[state, 'glob-deny.decided'], [state, 'grep-dir.decided'], [target, 'read.start-2'], [target, 'grep-dir.decided'], [`${target}.tmp.1.ab`, 'glob-deny.decided'],
    [path.join(fixture, 'memory', 'dir', 'entry.md'), 'grep-dir.decided'], [path.join(fixture, 'memory', 'dir', 'entry.md'), 'read.decided'], [target, 'beforeFirstMarker']] as const)
    .map(([file, interval]) => analyzer.categorize(file, interval));

  // Assert
  assert.deepEqual(categories, ['target', 'forbidden', 'target', 'other', 'other', 'searchTree', 'other', 'other']);
});

test('applies the throw and timeout behaviors only to the admitted call and denies any other call in every branch', () => {
  // Arrange
  const other = path.resolve('fixture', 'state', 'current.json');
  const branches = (['allow', 'deny', 'throw', 'timeout', 'vanish'] as const).map(branch => ({ ...read, branch }));

  // Act
  const admitted = branches.map(phase => branchAction(phase, 'Read', { file_path: target }));
  const mismatched = branches.map(phase => branchAction(phase, 'Read', { file_path: other }));

  // Assert
  assert.deepEqual(admitted, ['boundary', 'boundary', 'throw', 'timeout', 'boundary']);
  assert.deepEqual(mismatched, ['deny', 'deny', 'deny', 'deny', 'deny']);
  assert.equal(branchAction(null, 'Read', { file_path: target }), 'deny');
});

const hook = (event: string, decision?: string, action?: HookEvent['action'], extra: Partial<HookEvent> = {}): HookEvent => ({ phase: 'read', event, tool: 'Read', toolUseId: 'toolu_1', at: 1,
  input: null, ...(decision === undefined ? {} : { decision: { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: decision } } }),
  ...(action === undefined ? {} : { action }), ...extra });
const pre = (action: HookEvent['action']) => hook('PreToolUse', undefined, action);
const callWith = (result: Record<string, unknown>, tool = 'Read') => [{ type: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: tool }] },
  { type: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', ...result }] }];
// The Edit removed-target phase, with Edit's own request, hook events and transcript.
const editHook = (event: string, decision?: string, action?: HookEvent['action'], extra: Partial<HookEvent> = {}) => hook(event, decision, action, { tool: 'Edit', ...extra });
const call = callWith({ content: 'notes' });
const timedOut = callWith({ is_error: true, content: 'PreToolUse hook did not respond before its timeout (host client may be unreachable). The tool call was not executed.' });
const refused = callWith({ is_error: true, content: 'PreToolUse:Read hook error: This tool is unavailable for this turn.' });
const notFound = callWith({ is_error: true, content: 'File does not exist. Note: your current working directory is C:\\fixture.' });
const missing = hook('PostToolUseFailure', undefined, undefined, { error: 'File does not exist. Note: your current working directory is C:\\fixture.' });
const canonical = path.resolve('fixture', 'memory', 'canonical.md');
const rewrite: Phase = { ...read, name: 'updated-input', canonical: { file_path: canonical } };
const rewritten = (file: string) => hook('PreToolUseDecision', undefined, undefined,
  { decision: { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', updatedInput: { file_path: file } } } });
const sabotage = hook('Sabotage');
const allowed = hook('PreToolUseDecision', 'allow');
const editMissing = 'String not found in file. Failed to apply edit.';
const writeHook = (event: string, decision?: string, action?: HookEvent['action']) => hook(event, decision, action, { tool: 'Write' });
const writeDeny: Phase = { name: 'write-deny', tool: 'Write', branch: 'deny', request: { file_path: target, content: 'x' } };
const editVanish: Phase = { name: 'edit-vanish', tool: 'Edit', branch: 'vanish', request: { file_path: target, old_string: 'Alpha', new_string: 'Beta' },
  failureText: 'String not found in file' };
const editEvents = (error: string) => [editHook('PreToolUse', undefined, 'boundary'), editHook('PreToolUseDecision', 'allow'), editHook('Sabotage'),
  editHook('PostToolUseFailure', undefined, undefined, { error })];
const observed: Phase = { ...read, branch: 'vanish', failureText: null };

test('accepts a phase only when its one call shows the hook sequence and outcome its branch expects', () => {
  // Arrange
  const cases: [Phase, HookEvent[], Record<string, unknown>[]][] = [
    [read, [pre('boundary'), hook('PreToolUseDecision', 'allow'), hook('PostToolUse')], call],
    [{ ...read, branch: 'deny' }, [pre('boundary'), hook('PreToolUseDecision', 'deny')], refused],
    [writeDeny, [writeHook('PreToolUse', undefined, 'boundary'), writeHook('PreToolUseDecision', 'deny')],
      callWith({ is_error: true, content: 'PreToolUse:Write hook error: This tool is unavailable for this turn.' }, 'Write')],
    [{ ...read, branch: 'throw' }, [pre('throw'), hook('PostToolUse')], call],
    [{ ...read, branch: 'timeout' }, [pre('timeout')], timedOut],
    [{ ...read, branch: 'vanish' }, [pre('boundary'), allowed, sabotage, missing], notFound],
    [rewrite, [pre('boundary'), rewritten(canonical), hook('PostToolUse')], call],
    [editVanish, editEvents(editMissing), callWith({ is_error: true, content: editMissing }, 'Edit')],
    [observed, [pre('boundary'), allowed, sabotage, hook('PostToolUse')], call],
    [observed, [pre('boundary'), allowed, sabotage, hook('PostToolUseFailure', undefined, undefined, { error: 'EEXIST' })], callWith({ is_error: true, content: 'EEXIST' })],
  ];

  // Act
  const problems = cases.map(([phase, hooks, native]) => phaseProblems(phase, hooks, native));

  // Assert
  assert.deepEqual(problems, [[], [], [], [], [], [], [], [], [], []]);
});

test('reports a phase whose result to the model does not show its branch', () => {
  // Arrange
  const timeout: Phase = { ...read, branch: 'timeout' };
  const vanish: Phase = { ...read, branch: 'vanish' };

  // Act
  const results: [string[], string][] = [
    [phaseProblems(timeout, [pre('timeout')], call), 'result to the model'],
    [phaseProblems(timeout, [pre('timeout')], callWith({ is_error: true, content: 'Some other failure.' })), 'result to the model'],
    [phaseProblems(vanish, [pre('boundary'), allowed, sabotage, hook('PostToolUseFailure', undefined, undefined, { error: 'Permission denied.' })], notFound),
      'no failure naming the failure text'],
    [phaseProblems(vanish, [pre('boundary'), allowed, missing], notFound), 'no sabotage'],
    [phaseProblems(editVanish, editEvents('Permission denied.'), callWith({ is_error: true, content: 'Permission denied.' }, 'Edit')), 'result to the model'],
    [phaseProblems(editVanish, editEvents(editMissing), callWith({ is_error: true, content: editMissing }, 'Read')), 'called Read, expected Edit'],
    [phaseProblems({ ...vanish, failureText: '' }, [pre('boundary'), allowed, sabotage, missing], notFound), 'empty failure text'],
    [phaseProblems(observed, [pre('boundary'), allowed, sabotage], call), 'expected one correlated post-tool event'],
    [phaseProblems(rewrite, [pre('boundary'), hook('PreToolUseDecision', 'allow'), hook('PostToolUse')], call), 'no rewritten input'],
    [phaseProblems(rewrite, [pre('boundary'), rewritten(target), hook('PostToolUse')], call), 'no rewritten input'],
    [phaseProblems({ ...read, branch: 'deny' }, [pre('boundary'), hook('PreToolUseDecision', 'deny')], call), 'result to the model'],
    [phaseProblems({ ...read, branch: 'deny' }, [pre('boundary'), hook('PreToolUseDecision', 'deny')], callWith({ is_error: true, content: 'This tool is unavailable for this turn.' })),
      'result to the model'],
    [phaseProblems({ ...writeDeny }, [writeHook('PreToolUse', undefined, 'boundary'), writeHook('PreToolUseDecision', 'deny')],
      callWith({ is_error: true, content: 'PreToolUse:Write hook error: This tool is unavailable for this turn.' }, 'Write'), [{ tool: 'Write' }]), 'permission callback'],
    [phaseProblems(vanish, [pre('boundary'), allowed, sabotage, missing], call), 'result to the model'],
    [phaseProblems(read, [pre('boundary'), hook('PreToolUseDecision', 'allow'), hook('PostToolUse')], refused), 'result to the model'],
  ];

  // Assert
  for (const [problems, reason] of results) { assert.ok(problems.some(problem => problem.includes(reason)), `${reason}: ${JSON.stringify(problems)}`); }
});

test('reports a phase without a call, with an extra call, or with the wrong decision or post event', () => {
  // Arrange
  const extra = [...call, { type: 'assistant', content: [{ type: 'tool_use', id: 'toolu_2', name: 'Glob' }] }];
  const noResult = [call[0]!];

  // Act
  const results: [string[], string][] = [
    [phaseProblems(read, [], []), 'expected one native tool request'],
    [phaseProblems(read, [pre('boundary'), hook('PreToolUseDecision', 'allow'), hook('PostToolUse')], extra), 'expected one native tool request'],
    [phaseProblems(read, [pre('boundary'), hook('PreToolUseDecision', 'allow'), hook('PostToolUse'), { ...hook('PreToolUse', undefined, 'deny'), tool: 'WebSearch', toolUseId: 'toolu_9' }],
      [...call, { type: 'assistant', content: [{ type: 'tool_use', id: 'toolu_9', name: 'WebSearch' }] }]), 'expected one native tool request'],
    [phaseProblems(read, [pre('boundary'), allowed, hook('PostToolUse')],
      [...call, { type: 'assistant', content: ['{"type":"tool_use","id":"toolu_8"...[9000 chars]'], toolUses: [{ id: 'toolu_8', name: 'Write' }] }]), 'expected one native tool request'],
    [phaseProblems(read, [pre('boundary'), hook('PreToolUseDecision', 'deny'), hook('PostToolUse')], call), 'decisions'],
    [phaseProblems({ ...read, branch: 'deny' }, [pre('boundary'), hook('PreToolUseDecision', 'deny'), hook('PostToolUse')], refused), 'post events'],
    [phaseProblems({ ...read, branch: 'vanish' }, [pre('boundary'), hook('PreToolUseDecision', 'allow'), hook('PostToolUse')], notFound), 'post events'],
    [phaseProblems(read, [pre('boundary'), hook('PreToolUseDecision', 'allow'), hook('PostToolUse')], noResult), 'no tool result'],
    [phaseProblems({ ...read, branch: 'throw' }, [pre('deny'), hook('PostToolUse')], call), 'PreToolUse actions'],
    [phaseProblems({ ...read, branch: 'timeout' }, [pre('deny')], timedOut), 'PreToolUse actions'],
    [phaseProblems({ ...read, branch: 'deny' }, [pre('deny'), hook('PreToolUseDecision', 'deny')], refused), 'PreToolUse actions'],
    [phaseProblems(read, [hook('PreToolUse'), hook('PreToolUseDecision', 'allow'), hook('PostToolUse')], call), 'PreToolUse actions'],
  ];

  // Assert
  for (const [problems, reason] of results) { assert.ok(problems.some(problem => problem.includes(reason)), `${reason}: ${JSON.stringify(problems)}`); }
});

test('writes a late hook marker as an annotation once its phase has closed, and creates markers in the order they were issued', async () => {
  // Arrange
  const written: string[] = [];
  const delays = new Map([['markers/timeout.end', 30], ['annotations/timeout.late', 0], ['markers/next.start', 10]]);
  const writer = new MarkerWriter(async (folder, name) => {
    await new Promise(resolve => setTimeout(resolve, delays.get(`${folder}/${name}`) ?? 0));
    written.push(`${folder}/${name}`);
  });

  // Act
  const pending = [writer.start('timeout'), writer.mark('timeout', 'hook'), writer.end('timeout'), writer.mark('timeout', 'late'), writer.start('next'),
    writer.mark('timeout', 'decided'), writer.mark('next', 'hook')];
  await Promise.all(pending);

  // Assert
  assert.deepEqual(written, ['markers/timeout.start', 'markers/timeout.hook', 'markers/timeout.end', 'annotations/timeout.late', 'markers/next.start',
    'annotations/timeout.decided', 'markers/next.hook']);
  assert.equal(writer.failures, 0);
});

test('counts a failed marker write without rejecting and numbers a repeated marker', async () => {
  // Arrange
  const written: string[] = [];
  const writer = new MarkerWriter(async (folder, name) => { if (name === 'read.hook') { throw new Error('disk full'); } written.push(`${folder}/${name}`); });

  // Act
  await writer.start('read');
  await writer.mark('read', 'hook');
  await writer.mark('read', 'post');
  await writer.mark('read', 'post');

  // Assert
  assert.deepEqual(written, ['markers/read.start', 'markers/read.post', 'markers/read.post-2']);
  assert.equal(writer.failures, 1);
});

test('reports a phase whose hook events name another tool for the call', () => {
  // Arrange
  const hooks = [pre('boundary'), hook('PreToolUseDecision', 'allow'), hook('PostToolUse', undefined, undefined, { tool: 'Glob' })];

  // Act
  const problems = phaseProblems(read, hooks, call);

  // Assert
  assert.ok(problems.some(problem => problem.includes('another tool')), JSON.stringify(problems));
});

test('reports a phase whose hook callback carries a tool-use id other than the call payload', () => {
  // Arrange
  const matching = [pre('boundary'), hook('PreToolUseDecision', 'allow'), hook('PostToolUse', undefined, undefined, { callbackId: 'toolu_1' })];
  const conflicting = [pre('boundary'), hook('PreToolUseDecision', 'allow'), hook('PostToolUse', undefined, undefined, { callbackId: 'toolu_2' })];

  // Act
  const accepted = phaseProblems(read, matching, call);
  const rejected = phaseProblems(read, conflicting, call);

  // Assert
  assert.deepEqual(accepted, []);
  assert.ok(rejected.some(problem => problem.includes('callback id')), JSON.stringify(rejected));
});

test('reports a phase with hook events under a tool-use id other than the call', () => {
  // Arrange
  const hooks = [pre('boundary'), hook('PreToolUseDecision', 'deny'), hook('PostToolUse', undefined, undefined, { toolUseId: 'toolu_2' })];

  // Act
  const accepted = phaseProblems({ ...read, branch: 'deny' }, hooks.slice(0, 2), refused);
  const problems = phaseProblems({ ...read, branch: 'deny' }, hooks, refused);

  // Assert
  assert.deepEqual(accepted, []);
  assert.ok(problems.some(problem => problem.includes('another tool-use id')), JSON.stringify(problems));
});

test('reports a throw phase whose result is the matcher-timeout refusal', () => {
  // Arrange
  const thrown: Phase = { ...read, branch: 'throw' };

  // Act
  const problems = phaseProblems(thrown, [pre('throw')], timedOut);

  // Assert
  assert.ok(problems.some(problem => problem.includes('timeout refusal')), JSON.stringify(problems));
});

test('refuses a target below a junction that leaves the root, and accepts a not-yet-created target inside it', async () => {
  // Arrange
  // Both the synthetic root and the junction's destination stay inside the repository's own scratch folder.
  const temp = path.join(repository, '.tmp', `containment-${randomUUID()}`);
  const root = path.join(temp, 'repo');
  const elsewhere = path.join(temp, 'elsewhere');
  await assertRealContainment(repository, temp);
  await fs.mkdir(root, { recursive: true });
  await fs.mkdir(elsewhere);
  await fs.symlink(elsewhere, path.join(root, '.tmp'), 'junction');

  try {
    // Act
    const redirected = assertRealContainment(root, path.join(root, '.tmp', 'nightshift', 'run'));
    const inside = assertRealContainment(root, path.join(root, 'scratch', 'nightshift', 'run'));

    // Assert
    await assert.rejects(redirected, /resolves outside/);
    await inside;
  } finally {
    await fs.unlink(path.join(root, '.tmp'));
    await fs.rm(temp, { recursive: true });
  }
});

test('writes the final end marker only after provider stop and both quiescence checks pass, and never without a supervisor', async () => {
  // Arrange
  const unverified = new SupervisorError('termination-unverified', 'Owned process termination did not become verifiable.');
  const supervisors = [
    { stop: async () => {}, verifyQuiescent: async () => {} },
    { stop: async () => { throw unverified; }, verifyQuiescent: async () => {} },
    { stop: async () => {}, verifyQuiescent: async (role: string) => { if (role === 'metadata') { throw unverified; } } },
    null,
  ];
  const outcomes: { markers: string[]; observation: Record<string, unknown> }[] = [];

  // Act
  for (const supervisor of supervisors) {
    const markers: string[] = [];
    const observation: Record<string, unknown> = {};
    await shutDownAndMark(supervisor, { end: async phase => { markers.push(`${phase}.end`); } }, observation);
    outcomes.push({ markers, observation });
  }

  // Assert
  assert.deepEqual(outcomes, [
    { markers: ['final.end'], observation: { terminationVerified: true } },
    { markers: [], observation: { terminationFailure: 'SupervisorError' } },
    { markers: [], observation: { terminationFailure: 'SupervisorError' } },
    { markers: [], observation: { terminationVerified: true } },
  ]);
});

test('expects each phase start, hook, decision and end marker, no decision marker for a timeout phase, and the final phase start and post-shutdown end', () => {
  // Arrange
  const phases: Phase[] = [read, { ...read, name: 'timeout', branch: 'timeout' }];

  // Act
  const names = expectedMarkers(phases);

  // Assert
  assert.deepEqual(names, ['read.start', 'read.hook', 'read.decided', 'read.end', 'timeout.start', 'timeout.hook', 'timeout.end', 'final.start', 'final.end']);
});
