import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import test from 'node:test';

import { PendingStateCheckError } from '../../src/backend/api.ts';
import { SessionHost } from '../../src/session-host.ts';
import type { HostStatus, SessionHostV1 } from '../../src/session-host-contract.ts';
import { initialCapacity, inventoryFailureReasons } from '../../src/capacity.ts';
import type { DialogAnswer } from '../../src/provider.ts';
import { indexCurrentBinding } from '../../src/session-records.ts';
import { adapterPackageRemedy, credentialSourceLabel, formatCapacity, formatSessionListing, formatSessionStart, formatStatus, formatStatusSummary, healthyStatusLine,
  journalEventsForeignEntryRemedy, runTextClient, statusHealthy } from '../../src/text-client.ts';
import { deferred, FakeBackend, FakeProvider, flush, instructionHash, timestamp, until } from './support.ts';

function clientStreams() {
  const input = new PassThrough();
  const output = new PassThrough();
  let rendered = '';
  output.on('data', (chunk: Buffer) => { rendered += chunk.toString('utf8'); });
  return { input, output, read: () => rendered };
}

test('credential source renders SDK metadata without inferring authentication kind', () => {
  assert.equal(credentialSourceLabel(null), 'unavailable');
  assert.equal(credentialSourceLabel('none'), 'no API key reported; non-API-key method unspecified');
  assert.equal(credentialSourceLabel('environment'), 'environment');
});

test('text client reports internal attachment cancellation without an already-attached claim', async () => {
  const host = { requiresVerifiedAttach: true, attachVerified: async () => ({ result: 'attachCancelled' as const }), shutdown: async () => {} } as unknown as SessionHostV1;
  const { input, output } = clientStreams();
  await assert.rejects(runTextClient(host, { input, output, terminal: false }), /Client attachment was cancelled/);
});

test('text client renders previews and routes numbered, free-text and override input', async () => {
  const backend = new FakeBackend();
  const provider = new FakeProvider();
  const host = new SessionHost({ backend: backend.asRuntime(), provider, instructionsSha256: instructionHash, providerTerminated: async () => {}, verifyTools: async () => {}, closeTools: async () => {}, delay: async () => {} });
  await host.start();
  provider.current.action = async request => {
    assert.equal(request.playerText, 'literal @path /command');
    assert.deepEqual(request.override, { model: 'override', effort: 'high' });
    const answer = await request.askUser([
      { question: 'Select?', header: 'Selection', multiSelect: false, options: [{ label: 'First', description: 'one', preview: 'preview evidence' }, { label: 'Second', description: 'two' }] },
      { question: 'Explain?', header: 'Explanation', multiSelect: false, options: [{ label: 'Option A', description: 'a' }, { label: 'Option B', description: 'b' }] },
    ]);
    assert.deepEqual(answer, { answers: { 'Select?': 'Second', 'Explain?': 'free text' } });
    return { kind: 'completed', text: 'done' };
  };
  const { input, output, read } = clientStreams();
  let attached = 0;
  const running = runTextClient(host, { input, output, terminal: false, onAttached: () => { attached += 1; assert.equal(read(), ''); } });
  input.write('/think literal @path /command\n');
  await until(() => read().includes('preview evidence'));
  input.write('2\n');
  await until(() => read().includes('Explain?'));
  input.write('free text\n');
  await until(() => read().includes('done'));
  input.write('/quit\n');
  await running;
  assert.ok(read().includes('2. Second: two'));
  assert.equal(attached, 1);
  assert.equal(backend.acquisitionCount, 1);
  assert.equal(backend.events.at(-1), 'shutdown');
});

const prototypeNamedQuestions = [
  { question: '__proto__', header: 'Prototype', multiSelect: false, options: [{ label: 'First', description: 'one' }, { label: 'Second', description: 'two' }] },
  { question: 'Explain?', header: 'Explanation', multiSelect: false, options: [{ label: 'Option A', description: 'a' }, { label: 'Option B', description: 'b' }] },
];

function prototypeDialogHost() {
  const backend = new FakeBackend();
  const provider = new FakeProvider();
  const host = new SessionHost({ backend: backend.asRuntime(), provider, instructionsSha256: instructionHash, providerTerminated: async () => {}, verifyTools: async () => {}, closeTools: async () => {}, delay: async () => {} });
  return { provider, host };
}

function onlyAnswers(received: readonly DialogAnswer[]): Readonly<Record<string, string>> {
  assert.equal(received.length, 1);
  const [answer] = received;
  assert.ok(answer !== undefined && 'answers' in answer, 'the dialog was answered rather than cancelled');
  return answer.answers;
}

function assertOwnAnswer(answers: Readonly<Record<string, string>>, question: string, expected: string): void {
  assert.ok(Object.hasOwn(answers, question), `answer for ${question} is an own property`);
  assert.equal(Object.getOwnPropertyDescriptor(answers, question)?.value, expected);
}

test('text client answers a question whose text is __proto__ by number', async () => {
  // Arrange
  const { provider, host } = prototypeDialogHost();
  await host.start();
  const received: DialogAnswer[] = [];
  provider.current.action = async request => { received.push(await request.askUser(prototypeNamedQuestions)); return { kind: 'completed', text: 'done' }; };
  const { input, output, read } = clientStreams();
  const running = runTextClient(host, { input, output, terminal: false });

  // Act
  input.write('Ask me.\n');
  await until(() => read().includes('2. Second: two'));
  input.write('2\n');
  await until(() => read().includes('Explain?'));
  input.write('free text\n');
  await until(() => read().includes('done'));
  input.write('/quit\n');
  await running;

  // Assert
  const answers = onlyAnswers(received);
  assertOwnAnswer(answers, '__proto__', 'Second');
  assertOwnAnswer(answers, 'Explain?', 'free text');
  assert.doesNotMatch(read(), /Dialog answer: invalidAnswer/);
});

test('text client re-asks a __proto__ dialog from a fresh answer set after a refused answer', async () => {
  // Arrange
  const { provider, host } = prototypeDialogHost();
  await host.start();
  const answerDialog = host.answerDialog.bind(host);
  let refusals = 1;
  host.answerDialog = input => { if (refusals > 0 && !('cancelled' in input)) { refusals -= 1; return 'invalidAnswer'; } return answerDialog(input); };
  const received: DialogAnswer[] = [];
  provider.current.action = async request => { received.push(await request.askUser(prototypeNamedQuestions)); return { kind: 'completed', text: 'done' }; };
  const { input, output, read } = clientStreams();
  const running = runTextClient(host, { input, output, terminal: false });

  // Act
  input.write('Ask me.\n');
  await until(() => read().includes('2. Second: two'));
  input.write('2\n');
  await until(() => read().includes('Explain?'));
  input.write('first attempt\n');
  await until(() => read().includes('Dialog answer: invalidAnswer.'));
  await until(() => read().split('2. Second: two').length === 3);
  input.write('1\n');
  await until(() => read().split('Explain?').length === 3);
  input.write('second attempt\n');
  await until(() => read().includes('done'));
  input.write('/quit\n');
  await running;

  // Assert
  assert.equal(refusals, 0);
  const answers = onlyAnswers(received);
  assertOwnAnswer(answers, '__proto__', 'First');
  assertOwnAnswer(answers, 'Explain?', 'second attempt');
});

test('text client cancels a __proto__ dialog', async () => {
  // Arrange
  const { provider, host } = prototypeDialogHost();
  await host.start();
  const received: DialogAnswer[] = [];
  provider.current.action = async request => { received.push(await request.askUser(prototypeNamedQuestions)); return { kind: 'completed', text: 'done' }; };
  const { input, output, read } = clientStreams();
  const running = runTextClient(host, { input, output, terminal: false });

  // Act
  input.write('Ask me.\n');
  await until(() => read().includes('2. Second: two'));
  input.write('/cancel\n');
  await until(() => read().includes('done'));
  input.write('/quit\n');
  await running;

  // Assert
  assert.deepEqual(received, [{ cancelled: true }]);
});

test('text client explains the blocked pending-check restart without resending', async () => {
  const backend = new FakeBackend();
  const provider = new FakeProvider();
  const host = new SessionHost({ backend: backend.asRuntime(), provider, instructionsSha256: instructionHash, providerTerminated: async () => {}, verifyTools: async () => {}, closeTools: async () => {}, delay: async () => {} });
  assert.equal(await host.start(), true);
  backend.acquire = async () => {
    backend.acquisitionCount += 1;
    backend.safetyValue = { ...backend.safetyValue, pendingCheck: '7'.repeat(32) };
    Object.assign(backend.status, {
      freshness: { ...backend.status.freshness, state: 'failed', class: 'journal', reason: 'settlementPending' },
      stateSafety: { state: 'recovering', correction: null },
    });
    host.statusChanged();
    throw new PendingStateCheckError();
  };
  const { input, output, read } = clientStreams();
  const running = runTextClient(host, { input, output, terminal: false });
  input.write('Original private question.\n');
  await until(() => read().includes('restart chat'));
  assert.match(read(), /State validation was interrupted/);
  assert.match(read(), /question was not resent/);
  assert.equal(provider.current.requests.length, 0);
  assert.equal(backend.ackCount, 0);
  input.write('Resubmit without restart.\n');
  await until(() => read().includes('Question not sent: notReady'));
  assert.equal(backend.acquisitionCount, 1);
  input.write('/quit\n');
  await running;
});

test('text client names what may still be finishing after an interrupt during acquisition', async () => {
  // Arrange
  const backend = new FakeBackend();
  const provider = new FakeProvider();
  const host = new SessionHost({ backend: backend.asRuntime(), provider, instructionsSha256: instructionHash, providerTerminated: async () => {}, verifyTools: async () => {}, closeTools: async () => {}, delay: async () => {} });
  assert.equal(await host.start(), true);
  const acquisition = deferred<void>();
  backend.acquireWait = acquisition.promise;
  const { input, output, read } = clientStreams();
  const running = runTextClient(host, { input, output, terminal: false });
  input.write('Original question.\n');
  await until(() => backend.acquisitionCount === 1);

  // Act
  assert.equal(await host.interrupt(), 'interrupted');
  await until(() => read().includes('Turn interrupted'));
  input.write('Second question.\n');
  await until(() => read().includes('Question not sent: turnInProgress'));
  acquisition.resolve();
  await until(() => !host.turnInProgress);

  // Assert
  assert.match(read(), /state check or the provider may still be finishing/);
  assert.match(read(), /was not automatically resent/);
  assert.doesNotMatch(read(), /Turn failed: interrupted/);
  assert.equal(provider.current.requests.length, 0);
  input.write('/quit\n');
  await running;
});

test('text client names the restart remedy for a turn the exhausted native helper refused', async () => {
  // Arrange: a ready host whose helper is exhausted and whose acquisition fails.
  const backend = new FakeBackend();
  const provider = new FakeProvider();
  const host = new SessionHost({ backend: backend.asRuntime(), provider, instructionsSha256: instructionHash, providerTerminated: async () => {}, verifyTools: async () => {}, closeTools: async () => {}, delay: async () => {} });
  assert.equal(await host.start(), true);
  backend.supervisor.nativeHelper.exhausted = true;
  const refused = Promise.reject(new Error('The native helper service can no longer serve.'));
  refused.catch(() => undefined);
  backend.acquireWait = refused;
  const { input, output, read } = clientStreams();
  const running = runTextClient(host, { input, output, terminal: false });

  // Act
  input.write('Original question.\n');
  await until(() => read().includes('Turn failed:'));

  // Assert
  assert.match(read(), /Turn failed: The native helper service can no longer serve: .*Restart the runtime\. Use \/quit and start chat again\. The question was not automatically resent\./);
  assert.doesNotMatch(read(), /providerError/);
  assert.equal(provider.current.requests.length, 0);
  input.write('/quit\n');
  await running;
});

test('text client gives the same interrupt notice while the provider is still settling', async () => {
  // Arrange
  const backend = new FakeBackend();
  const provider = new FakeProvider();
  const host = new SessionHost({ backend: backend.asRuntime(), provider, instructionsSha256: instructionHash, providerTerminated: async () => {}, verifyTools: async () => {}, closeTools: async () => {}, delay: async () => {} });
  assert.equal(await host.start(), true);
  const settled = deferred<void>();
  let sent = false;
  provider.current.interrupt = async () => true;
  provider.current.action = async () => { sent = true; await settled.promise; return { kind: 'failed', code: 'interrupted', retryable: true }; };
  const { input, output, read } = clientStreams();
  const running = runTextClient(host, { input, output, terminal: false });
  input.write('Original question.\n');
  await until(() => sent);

  // Act
  assert.equal(await host.interrupt(), 'interrupted');
  await until(() => read().includes('Turn interrupted'));
  input.write('Second question.\n');
  await until(() => read().includes('Question not sent: turnInProgress'));
  settled.resolve();
  await until(() => !host.turnInProgress);

  // Assert
  assert.match(read(), /state check or the provider may still be finishing/);
  assert.doesNotMatch(read(), /Turn failed: interrupted/);
  input.write('/quit\n');
  await running;
});

// Readline emits SIGINT only in terminal mode, when it reads the Ctrl+C control character.
const ctrlC = String.fromCharCode(3);

test('text client Ctrl+C interrupts a running turn without quitting', async () => {
  // Arrange
  const backend = new FakeBackend();
  const provider = new FakeProvider();
  const host = new SessionHost({ backend: backend.asRuntime(), provider, instructionsSha256: instructionHash, providerTerminated: async () => {}, verifyTools: async () => {}, closeTools: async () => {}, delay: async () => {} });
  assert.equal(await host.start(), true);
  const settled = deferred<void>();
  let sent = false;
  provider.current.interrupt = async () => true;
  provider.current.action = async () => { sent = true; await settled.promise; return { kind: 'failed', code: 'interrupted', retryable: true }; };
  const { input, output, read } = clientStreams();
  let finished = false;
  const running = runTextClient(host, { input, output, terminal: true }).finally(() => { finished = true; });
  input.write('Original question.\n');
  await until(() => sent);

  // Act
  input.write(ctrlC);
  await until(() => read().includes('Interrupt: interrupted.'));
  settled.resolve();
  await until(() => !host.turnInProgress);

  // Assert
  assert.equal(finished, false);
  assert.ok(!backend.events.includes('shutdown'));
  input.write('/quit\n');
  await running;
  assert.equal(backend.events.at(-1), 'shutdown');
});

test('text client Ctrl+C after the terminal event quits once the turn work finishes', async () => {
  // Arrange: an interrupt during acquisition fails the turn while the state check still runs.
  const backend = new FakeBackend();
  const provider = new FakeProvider();
  const host = new SessionHost({ backend: backend.asRuntime(), provider, instructionsSha256: instructionHash, providerTerminated: async () => {}, verifyTools: async () => {}, closeTools: async () => {}, delay: async () => {} });
  assert.equal(await host.start(), true);
  const acquisition = deferred<void>();
  backend.acquireWait = acquisition.promise;
  const shutdown = host.shutdown.bind(host);
  let shutdownCalls = 0;
  host.shutdown = () => { shutdownCalls += 1; return shutdown(); };
  const { input, output, read } = clientStreams();
  let finished = false;
  const running = runTextClient(host, { input, output, terminal: true }).finally(() => { finished = true; });
  input.write('Original question.\n');
  await until(() => backend.acquisitionCount === 1);
  assert.equal(await host.interrupt(), 'interrupted');
  await until(() => read().includes('Turn interrupted'));

  // Act
  input.write(ctrlC);
  await until(() => shutdownCalls === 1);
  await flush();
  const finishedBeforeWork = finished;
  acquisition.resolve();
  await running;

  // Assert
  assert.doesNotMatch(read(), /Interrupt:/);
  assert.equal(finishedBeforeWork, false);
  assert.equal(backend.events.at(-1), 'shutdown');
  assert.equal(provider.current.requests.length, 0);
});

test('text client shows operational warnings and named-root remediation on every status surface', async () => {
  const backend = new FakeBackend();
  const provider = new FakeProvider();
  const host = new SessionHost({ backend: backend.asRuntime(), provider, instructionsSha256: instructionHash, providerTerminated: async () => {},
    verifyTools: async () => {}, closeTools: async () => {}, delay: async () => {} });
  assert.equal(await host.start(), true);
  const { input, output, read } = clientStreams();
  const running = runTextClient(host, { input, output, terminal: false });
  await until(() => read().includes('operational: current; warnings: none'));
  const attachment = read();
  Object.assign(backend.status, { operational: { state: 'unknown', warnings: [
    { code: 'pipeline-reaper-discovery-limit-exceeded', detail: 'tmp' },
    { code: 'pipeline-reaper-discovery-limit-exceeded', detail: 'state' },
  ] } });
  host.statusChanged();
  await until(() => read().includes('reduce the state root below its discovery ceilings'));
  const changed = read().slice(attachment.length);
  assert.match(changed, /operational: unknown/);
  assert.ok(changed.includes('pipeline-reaper-discovery-limit-exceeded (detail: tmp)'));
  assert.ok(changed.includes('pipeline-reaper-discovery-limit-exceeded (detail: state)'));
  assert.match(changed, /Stop all companion processes, reduce the tmp root below its discovery ceilings, and rerun/);
  assert.match(changed, /Stop all companion processes, reduce the state root below its discovery ceilings, and rerun/);
  const warningCount = read().split('pipeline-reaper-discovery-limit-exceeded').length - 1;
  input.write('/status\n');
  await until(() => read().split('pipeline-reaper-discovery-limit-exceeded').length - 1 > warningCount);
  Object.assign(backend.status, { operational: { state: 'current', warnings: [] } });
  host.statusChanged();
  await until(() => read().split('operational: current; warnings: none').length >= 3);
  assert.match(read().trimEnd().split('\n').at(-1)!, /operational: current; warnings: none/);
  input.write('/quit\n');
  await running;
});

test('text client directs a restart while an unfinished repair holds state validation', async () => {
  // Arrange
  const backend = new FakeBackend();
  const provider = new FakeProvider();
  const host = new SessionHost({ backend: backend.asRuntime(), provider, instructionsSha256: instructionHash, providerTerminated: async () => {},
    verifyTools: async () => {}, closeTools: async () => {}, delay: async () => {} });
  assert.equal(await host.start(), true);
  const remedy = 'State validation waits for an unfinished repair. Use /quit and restart chat to attempt recovery; if it remains unavailable, run repair after exit.';
  Object.assign(backend.status, { journal: { state: 'fault', fault: 'repairFailed', unacknowledgedEvents: 0 },
    stateSafety: { state: 'recovering', correction: { correctionId: '8'.repeat(32), reason: 'coreRejected' }, carryRelease: 'none' } });
  host.statusChanged();
  const { input, output, read } = clientStreams();

  // Act
  const running = runTextClient(host, { input, output, terminal: false });
  await until(() => read().includes('Enter a question.'));
  const attachment = read();
  host.invalidate('coreRejected');
  await until(() => read().includes('Earlier state-based guidance may be unreliable'));
  input.write('/status\n');
  await until(() => read().split(remedy).length - 1 >= 2);
  const pending = read();
  Object.assign(backend.status, { journal: { state: 'healthy', fault: null, unacknowledgedEvents: 0 } });
  host.statusChanged();
  await until(() => read().length > pending.length && read().endsWith('\n') && read().slice(pending.length).includes('journal: healthy'));
  const cleared = read().slice(pending.length);
  input.write('/quit\n');
  await running;

  // Assert
  assert.ok(attachment.includes(`journal: fault (repairFailed)`));
  assert.ok(attachment.includes(remedy));
  assert.ok(pending.slice(attachment.length).includes(remedy));
  assert.equal(cleared.includes('unfinished repair'), false);
});

test('capacity readout names each inventory failure category with its own remedy and no path', () => {
  const remedies = {
    workspaceResidue: /restart chat, or run repair outside chat, so its guarded cleanup runs.*move it out by hand, since the runtime never deletes it/,
    foreignEntryScopeRoot: /sits in the runtime data folder; move it out by hand, since the runtime never deletes it/,
    foreignEntryJournal: /sits in journal; move it out by hand/,
    foreignEntryJournalEvents: /sits in journal\/events; move it out by hand/,
    foreignEntryOperations: /sits in operations; move it out by hand/,
    foreignEntryQuarantine: /sits in quarantine; move it out by hand/,
    inventoryUnreadable: /could not be read; restore its readability/,
    helperUnavailable: /native helper could not answer; run status outside chat to check the helper/,
  } as const;
  for (const reason of inventoryFailureReasons) {
    // Arrange
    const initial = initialCapacity();
    const capacity = { ...initial, ordinary: { state: 'unavailable' as const, reason, dimensions: [] as const } };

    // Act
    const rendered = formatCapacity(capacity);

    // Assert
    assert.ok(rendered.includes(`capacity unavailable (ordinary: ${reason}).`), rendered);
    assert.match(rendered, remedies[reason]);
    assert.doesNotMatch(rendered, /Restore a complete resource inventory/);
  }
});

test('status names the reason of a failed state and the remedy for a missing adapter package', () => {
  // Arrange
  const backend = new FakeBackend();
  const host = new SessionHost({ backend: backend.asRuntime(), provider: new FakeProvider(), instructionsSha256: instructionHash,
    providerTerminated: async () => {}, verifyTools: async () => {}, closeTools: async () => {} });
  const render = (state: string, failureClass: string | null, reason: string | null): string => {
    Object.assign(backend.status, { freshness: { ...backend.status.freshness, state, class: failureClass, reason } });

    return formatStatus(host.status);
  };

  // Act
  const missingPackage = render('failed', 'config', 'adapter-release-corrupt');
  const otherFailure = render('failed', 'source', 'save-enumeration-failed');
  const acquiring = render('acquiring', 'config', 'adapter-release-corrupt');
  const fresh = render('fresh', null, null);

  // Assert
  assert.ok(missingPackage.includes('; state: failed (config: adapter-release-corrupt); '), missingPackage);
  assert.ok(missingPackage.includes(adapterPackageRemedy), missingPackage);
  assert.ok(otherFailure.includes('; state: failed (source: save-enumeration-failed); '), otherFailure);
  assert.ok(acquiring.includes('; state: acquiring; '), acquiring);
  assert.ok(fresh.includes('; state: fresh; '), fresh);
  for (const rendered of [otherFailure, acquiring, fresh]) { assert.equal(rendered.includes(adapterPackageRemedy), false, rendered); }
});

test('status names a foreign journal events entry and its manual remedy', () => {
  // Arrange
  const backend = new FakeBackend();
  const host = new SessionHost({ backend: backend.asRuntime(), provider: new FakeProvider(), instructionsSha256: instructionHash,
    providerTerminated: async () => {}, verifyTools: async () => {}, closeTools: async () => {} });
  const remedy = 'The journal is unavailable. An entry the runtime does not own sits in journal/events; move it out by hand, since the runtime never deletes it, then restart chat or run repair.';

  // Act
  Object.assign(backend.status, { freshness: { ...backend.status.freshness, state: 'failed', class: 'journal', reason: 'journalForeignEntry' } });
  const foreign = formatStatus(host.status);
  Object.assign(backend.status, { freshness: { ...backend.status.freshness, state: 'failed', class: 'journal', reason: 'journalUnavailable' } });
  const generic = formatStatus(host.status);

  // Assert
  assert.ok(foreign.includes(remedy), foreign);
  assert.equal(generic.includes('journal/events'), false);
});

test('status names the watcher state beside safety and provider', () => {
  // Arrange
  const backend = new FakeBackend();
  const host = new SessionHost({ backend: backend.asRuntime(), provider: new FakeProvider(), instructionsSha256: instructionHash,
    providerTerminated: async () => {}, verifyTools: async () => {}, closeTools: async () => {} });
  const watchers = ['disabled', 'running', 'restarting', 'stopped'] as const;

  // Act
  const rendered = watchers.map(watcher => { Object.assign(backend.status, { watcher }); return { watcher, line: formatStatus(host.status) }; });

  // Assert
  for (const { watcher, line } of rendered) {
    assert.match(line, new RegExp(`; safety: [a-z]+; watcher: ${watcher}; provider: `), line);
  }
});

test('the unasked status is the short healthy line until any field calls for attention', () => {
  // Arrange
  const backend = new FakeBackend();
  const host = new SessionHost({ backend: backend.asRuntime(), provider: new FakeProvider(), instructionsSha256: instructionHash,
    providerTerminated: async () => {}, verifyTools: async () => {}, closeTools: async () => {} });
  Object.assign(backend.status, { consumer: 'owner', watcher: 'running', freshness: { ...backend.status.freshness, state: 'fresh', class: null, reason: null },
    operational: { state: 'current', warnings: [] }, journal: { ...backend.status.journal, state: 'healthy', fault: null },
    stateSafety: { ...backend.status.stateSafety, state: 'ready', correction: null } });
  const healthy: HostStatus = { ...host.status, provider: { ...host.status.provider, state: 'ready', safetyRefusal: null } };
  const unhealthy: readonly HostStatus[] = [
    { ...healthy, consumer: 'unknown' },
    { ...healthy, freshness: { ...healthy.freshness, state: 'failed', class: 'source', reason: 'save-enumeration-failed' } },
    { ...healthy, operational: { state: 'current', warnings: [{ code: 'pipeline-cleanup-degraded', detail: null }] } },
    { ...healthy, journal: { ...healthy.journal, state: 'fault', fault: 'repairFailed' } },
    { ...healthy, stateSafety: { ...healthy.stateSafety, state: 'recovering' } },
    { ...healthy, watcher: 'stopped' },
    { ...healthy, provider: { ...healthy.provider, state: 'reconnecting' } },
    { ...healthy, provider: { ...healthy.provider, safetyRefusal: 'retryable' } },
    { ...healthy, capacity: { ...healthy.capacity, ordinary: { state: 'unavailable', reason: 'scopeAuthority', dimensions: [] } } },
    { ...healthy, windowRecovery: { variant: 'ordinary', state: 'exhausted', descendingFailures: 2, revalidationAvailable: false } },
    { ...healthy, playSession: { playSessionId: null, startedAt: null, fault: 'checkFailed' } },
  ];

  // Act
  const short = formatStatusSummary(healthy);
  const full = unhealthy.map(status => ({ status, line: formatStatusSummary(status) }));

  // Assert
  assert.equal(statusHealthy(healthy), true);
  assert.equal(short, healthyStatusLine);
  for (const { status, line } of full) { assert.equal(line, formatStatus(status)); }
});

test('a new provider session is announced in plain words, except the one a chat start opens', () => {
  // Arrange
  const reasons = ['initial', 'requested', 'resumeUnavailable', 'stateInvalidated', 'newPlaySession'] as const;

  // Act
  const notices = Object.fromEntries(reasons.map(reason => [reason, formatSessionStart(reason)]));

  // Assert
  assert.equal(notices.initial, null);
  assert.equal(notices.requested, '[Started a new provider session.]');
  for (const reason of reasons.filter(reason => reason !== 'initial')) { assert.match(notices[reason] ?? '', /^\[[A-Z][^[\]]*\.\]$/); }
});

test('the resume listing numbers each session with its local last activity, short title and turns, and names what it leaves out', () => {
  // Arrange
  const longTitle = `Disco Elysium ${'very '.repeat(20)}long title`;
  const listing = { result: 'listed', withheld: 1, sessions: [
    { providerSessionId: 'newer', title: 'Disco Elysium save state\nreview', createdAt: timestamp, lastActiveAt: '2026-12-23T18:40:00.000Z', turnsCompleted: 1 },
    { providerSessionId: 'older', title: longTitle, createdAt: timestamp, lastActiveAt: '2026-12-01T09:05:00.000Z', turnsCompleted: 4 },
  ] } as const;

  // Act
  const lines = formatSessionListing(listing, 'Europe/Stockholm');
  const empty = formatSessionListing({ result: 'listed', withheld: 0, sessions: [] });
  const refused = formatSessionListing({ result: 'capabilityUnavailable' });

  // Assert
  assert.equal(lines[0], 'Earlier sessions, latest first:');
  assert.equal(lines[1], '1. 2026-12-23 19:40  Disco Elysium save state review (1 turn)');
  assert.match(lines[2]!, /^2\. 2026-12-01 10:05 {2}Disco Elysium very .*\.\.\. \(4 turns\)$/);
  assert.ok(lines[2]!.length < longTitle.length, lines[2]);
  assert.equal(lines[3], '1 earlier session is left out because the companion instructions or the state safety changed since.');
  assert.equal(lines.at(-1), 'Enter a number to resume that session, or press Enter to cancel.');
  assert.deepEqual(empty, ['No earlier session can be resumed.']);
  assert.deepEqual(refused, ['The provider cannot resume sessions.']);
});

test('/resume resumes the session whose number is entered, and an empty line, an unlisted number or other input ends the choice unsent', async () => {
  // Arrange
  const backend = new FakeBackend();
  const provider = new FakeProvider();
  const host = new SessionHost({ backend: backend.asRuntime(), provider, instructionsSha256: instructionHash,
    providerTerminated: async () => {}, verifyTools: async () => {}, closeTools: async () => {}, delay: async () => {} });
  await host.start();
  backend.index = indexCurrentBinding(backend.index, { ...backend.binding!, providerSessionId: 'earlier', turnsCompleted: 3 }, timestamp);
  provider.descriptions.set('earlier', { title: 'Disco Elysium save state review', lastActiveAt: '2026-12-22T10:00:00.000Z' });
  let questions = 0;
  provider.current.action = async () => { questions += 1; return { kind: 'completed', text: 'answered' }; };
  const { input, output, read } = clientStreams();
  const running = runTextClient(host, { input, output, terminal: false });
  const prompts = (): number => read().split('Enter a number to resume that session').length - 1;

  // Act
  input.write('/resume\n');
  await until(() => prompts() === 1);
  input.write('\n');
  await until(() => read().includes('Resume cancelled.'));
  input.write('/resume\n');
  await until(() => prompts() === 2);
  input.write('9\n');
  await until(() => read().includes('No listed session has that number. Resume cancelled.'));
  input.write('/resume\n');
  await until(() => prompts() === 3);
  input.write('2.\n');
  await until(() => read().includes('Resume cancelled; that entry was not sent.'));
  input.write('/resume\n');
  await until(() => prompts() === 4);
  input.write('1\n');
  await until(() => read().includes('[Resumed: Disco Elysium save state review.]'));
  input.write('/quit\n');
  await running;

  // Assert
  assert.match(read(), /1\. \d{4}-\d{2}-\d{2} \d{2}:\d{2} {2}Disco Elysium save state review \(3 turns\)/);
  assert.equal(read().split('Resume cancelled').length - 1, 3);
  assert.equal(questions, 0);
  assert.deepEqual(provider.calls, [null, 'earlier']);
  assert.equal(backend.binding?.providerSessionId, 'earlier');
  assert.ok(read().includes('/resume'), 'the prompt names the command');
});

test('/resume during a running question refuses to list sessions', async () => {
  // Arrange
  const backend = new FakeBackend();
  const provider = new FakeProvider();
  const host = new SessionHost({ backend: backend.asRuntime(), provider, instructionsSha256: instructionHash,
    providerTerminated: async () => {}, verifyTools: async () => {}, closeTools: async () => {}, delay: async () => {} });
  await host.start();
  backend.index = indexCurrentBinding(backend.index, { ...backend.binding!, providerSessionId: 'earlier', turnsCompleted: 3 }, timestamp);
  provider.descriptions.set('earlier', { title: 'Disco Elysium save state review', lastActiveAt: '2026-12-22T10:00:00.000Z' });
  const answer = deferred<{ kind: 'completed'; text: string }>();
  let sent = false;
  provider.current.action = async () => { sent = true; return answer.promise; };
  const { input, output, read } = clientStreams();
  const running = runTextClient(host, { input, output, terminal: false });

  // Act
  input.write('What should I do next?\n');
  await until(() => sent);
  input.write('/resume\n');
  await until(() => read().includes('A question is still being answered. Resume after it finishes.'));
  answer.resolve({ kind: 'completed', text: 'answered' });
  await until(() => read().includes('answered'));
  input.write('/quit\n');
  await running;

  // Assert
  assert.equal(read().includes('Earlier sessions, latest first:'), false);
  assert.deepEqual(provider.calls, [null]);
});

test('/quit shuts the host down without printing the status changes of its shutdown', async () => {
  // Arrange
  const backend = new FakeBackend();
  const provider = new FakeProvider();
  // As the real provider does, the session reports a credential source, which the shutdown's provider suppression clears.
  provider.configure = session => { Object.assign(session, { credentialSource: 'none' }); };
  const host = new SessionHost({ backend: backend.asRuntime(), provider, instructionsSha256: instructionHash,
    providerTerminated: async () => {}, verifyTools: async () => {}, closeTools: async () => {}, delay: async () => {} });
  await host.start();
  const { input, output, read } = clientStreams();
  const running = runTextClient(host, { input, output, terminal: false });
  await until(() => read().includes('Enter a question.'));
  const beforeQuit = read();
  const statusBeforeQuit = JSON.stringify(host.status);

  // Act
  input.write('/quit\n');
  await running;

  // Assert
  assert.equal(backend.events.at(-1), 'shutdown');
  assert.notEqual(JSON.stringify(host.status), statusBeforeQuit, 'the shutdown changed the status');
  assert.equal(read(), beforeQuit);
});

test('status carries the journal/events remedy once when the capacity readout already names it', () => {
  // Arrange
  const backend = new FakeBackend();
  const host = new SessionHost({ backend: backend.asRuntime(), provider: new FakeProvider(), instructionsSha256: instructionHash,
    providerTerminated: async () => {}, verifyTools: async () => {}, closeTools: async () => {} });
  Object.assign(backend.status, { freshness: { ...backend.status.freshness, state: 'failed', class: 'journal', reason: 'journalForeignEntry' },
    capacity: { ...backend.status.capacity, ordinary: { state: 'unavailable', reason: 'foreignEntryJournalEvents', dimensions: [] } } });

  // Act
  const rendered = formatStatus(host.status);

  // Assert
  assert.ok(rendered.includes('capacity unavailable (ordinary: foreignEntryJournalEvents).'), rendered);
  assert.equal(rendered.split(journalEventsForeignEntryRemedy).length - 1, 1, rendered);
});

test('capacity readout keeps fixed slot order and labels each unknown obligation', () => {
  const initial = initialCapacity();
  assert.match(formatCapacity(initial), /unacknowledgedEvents=unknown/);
  assert.match(formatCapacity(initial), /historyDisclosure=unknown/);
  const capacity = { ...initial, release: { state: 'exhausted' as const, reason: null, dimensions: ['freeSpace', 'documentBytes'] as const },
    ordinary: { state: 'unavailable' as const, reason: 'scopeAuthority' as const, dimensions: [] as const },
    owed: { ...initial.owed, unacknowledgedEvents: 3, safetyObligation: true } };
  const rendered = formatCapacity(capacity);
  assert.ok(rendered.indexOf('capacity exhausted (release: freeSpace, documentBytes)') < rendered.indexOf('capacity unavailable (ordinary: scopeAuthority)'));
  assert.match(rendered, /unacknowledgedEvents=3/);
  assert.match(rendered, /safetyObligation=true/);
  for (const key of ['pendingOutboxRecords', 'unfinishedOperations', 'protectedHandoffs', 'historyDisclosure']) { assert.match(rendered, new RegExp(key + '=unknown')); }
  assert.doesNotMatch(rendered, /\/new/);
  assert.doesNotMatch(rendered, /journal is full/);
});
