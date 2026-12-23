import assert from 'node:assert/strict';
import test from 'node:test';

import { PendingStateCheckError } from '../../src/backend/api.ts';
import { RuntimeCapacityError } from '../../src/capacity.ts';
import { UnsentTurnRefusal } from '../../src/provider.ts';
import { SessionHost } from '../../src/session-host.ts';
import type { HostEvent } from '../../src/session-host-contract.ts';
import { indexCurrentBinding, type AgentSessionBinding } from '../../src/session-records.ts';
import type { StartupPhase } from '../../src/startup-progress.ts';
import { recoveryFingerprint } from '../../src/window-recovery.ts';
import { deferred, FakeBackend, FakeProvider, type FakeSession, flush, generation, instructionHash, invalidateWhenReady, timestamp, until } from './support.ts';

async function fixture(declarations: ConstructorParameters<typeof FakeProvider>[0] = {}): Promise<{ host: SessionHost; backend: FakeBackend; provider: FakeProvider; events: HostEvent[] }> {
  const backend = new FakeBackend();
  const provider = new FakeProvider(declarations);
  const events: HostEvent[] = [];
  const host = new SessionHost({ backend: backend.asRuntime(), provider, instructionsSha256: instructionHash, providerTerminated: async () => {}, verifyTools: async () => {}, closeTools: async () => {}, delay: async () => {} });
  assert.equal(await host.start(), true);
  assert.equal(host.attach(event => events.push(event)).result, 'attached');
  await flush();
  return { host, backend, provider, events };
}

test('initial startup phase callback brackets provider start and binding without following later sessions', async () => {
  const backend = new FakeBackend();
  const provider = new FakeProvider();
  const phases: StartupPhase[] = [];
  const start = provider.start.bind(provider);
  provider.start = async resume => {
    assert.equal(phases.at(-1), 'providerStart');
    return start(resume);
  };
  const host = new SessionHost({ backend: backend.asRuntime(), provider, instructionsSha256: instructionHash,
    providerTerminated: async () => {}, verifyTools: async () => {}, closeTools: async () => {}, delay: async () => {} });
  assert.equal(await host.start(phase => phases.push(phase)), true);
  assert.deepEqual(phases, ['providerStart', 'providerBinding']);
  assert.equal(backend.binding?.providerSessionId, provider.current.providerSessionId);
  provider.start = start;
  assert.equal(await host.startNewAgentSession(), 'started');
  assert.deepEqual(phases, ['providerStart', 'providerBinding']);
  await host.shutdown();
});

test('throwing startup phase callback cannot prevent provider start or durable binding', async () => {
  const backend = new FakeBackend();
  const provider = new FakeProvider();
  const host = new SessionHost({ backend: backend.asRuntime(), provider, instructionsSha256: instructionHash,
    providerTerminated: async () => {}, verifyTools: async () => {}, closeTools: async () => {}, delay: async () => {} });
  assert.equal(await host.start(() => { throw new Error('progress callback failed'); }), true);
  assert.equal(provider.calls.length, 1);
  assert.equal(backend.binding?.providerSessionId, provider.current.providerSessionId);
  assert.equal(host.status.provider.state, 'ready');
  await host.shutdown();
});

test('a chat start opens a new session beside a resumable stored binding and announces it as the first of its run', async () => {
  // Arrange
  const backend = new FakeBackend();
  backend.binding = { agentSessionVersion: 1, providerId: 'fake', providerSessionId: 'stored-session', createdAt: timestamp,
    turnsCompleted: 3, needsState: false, instructionsSha256: instructionHash, stateGeneration: generation };
  const provider = new FakeProvider();
  const phases: StartupPhase[] = [];
  const notices: HostEvent[] = [];
  const host = new SessionHost({ backend: backend.asRuntime(), provider, instructionsSha256: instructionHash,
    providerTerminated: async () => {}, verifyTools: async () => {}, closeTools: async () => {}, delay: async () => {} });

  // Act
  const started = await host.start(phase => phases.push(phase));
  assert.equal(host.attach(event => { if (event.type === 'notice') { notices.push(event); } }).result, 'attached');
  await flush();

  // Assert
  assert.equal(started, true);
  assert.deepEqual(provider.calls, [null]);
  assert.deepEqual(phases, ['providerStart', 'providerBinding']);
  assert.equal(backend.binding?.providerSessionId, provider.current.providerSessionId);
  assert.equal(backend.binding?.turnsCompleted, 0);
  assert.deepEqual(notices, [{ type: 'notice', code: 'agentSessionStarted', reason: 'initial' }]);
  await host.shutdown();
});

test('one admitted interaction has exact identity on events and no queued second turn', async () => {
  const { host, backend, provider, events } = await fixture();
  const completion = deferred<{ kind: 'completed'; text: string }>();
  provider.current.action = async request => { request.onSignal({ kind: 'text', fragment: 'hello' }); return completion.promise; };
  const admitted = host.submitChat({ text: 'first', questionOverride: false });
  assert.equal(admitted.result, 'admitted');
  assert.deepEqual(host.submitChat({ text: 'second', questionOverride: false }), { result: 'turnInProgress' });
  assert.equal(host.attach(() => {}).result, 'clientAlreadyAttached');
  await until(() => provider.current.requests.length === 1);
  completion.resolve({ kind: 'completed', text: 'hello' });
  await until(() => !host.turnInProgress);
  assert.equal(backend.acquisitionCount, 1);
  assert.equal(backend.ackCount, 1);
  const turnEvents = events.filter(event => event.type.startsWith('turn.'));
  assert.deepEqual(turnEvents.map(event => event.type), ['turn.started', 'turn.delta', 'turn.completed']);
  if (admitted.result === 'admitted') { for (const event of turnEvents) { assert.equal('interactionId' in event && event.interactionId, admitted.interactionId); assert.equal('ingressOrder' in event && event.ingressOrder, admitted.ingressOrder); } }
  assert.ok(backend.events.indexOf('markSent') < backend.events.indexOf('ack-start'));
  await host.shutdown();
  assert.equal(backend.acquisitionCount, 1);
});

test('an incompatible current provider stays failed without reconnecting or acknowledging', async () => {
  const { host, backend, provider, events } = await fixture();
  provider.current.action = async (_request, session) => {
    session.exit('providerUnavailable');
    return { kind: 'failed', code: 'providerError', retryable: false };
  };
  assert.equal(host.submitChat({ text: 'first', questionOverride: false }).result, 'admitted');
  await until(() => !host.turnInProgress);
  assert.equal(host.status.provider.state, 'failed');
  assert.equal(backend.ackCount, 0);
  assert.equal(provider.calls.length, 1);
  assert.equal(events.filter(event => event.type === 'turn.failed').length, 1);
  assert.equal(events.some(event => event.type === 'notice' && event.code === 'sessionReconnected'), false);
  assert.equal(host.submitChat({ text: 'again', questionOverride: false }).result, 'providerUnavailable');
  assert.equal(await host.startNewAgentSession(), 'providerUnavailable');
  assert.equal(await host.resumeAgentSession(provider.current.providerSessionId), 'providerUnavailable');
  assert.equal(await host.start(), false);
  assert.equal(provider.calls.length, 1);
  await host.shutdown();
});

test('a late incompatible exit from a replaced provider cannot fail the current session', async () => {
  const { host, provider } = await fixture();
  const earlier = provider.current;
  assert.equal(await host.startNewAgentSession(), 'started');
  earlier.exit('providerUnavailable');
  assert.equal(host.status.provider.state, 'ready');
  assert.equal(provider.calls.length, 2);
  await host.shutdown();
});

test('detaching preserves one dialog, its snapshot and exact correlated answer', async () => {
  const { host, provider, events } = await fixture();
  provider.current.action = async request => {
    const answer = await request.askUser([{ question: 'Choose one?', header: 'Choice', options: [{ label: 'First', description: 'One' }, { label: 'Second', description: 'Two' }], multiSelect: false }]);
    assert.deepEqual(answer, { answers: { 'Choose one?': 'My answer' } });
    return { kind: 'completed', text: 'done' };
  };
  host.submitChat({ text: 'ask', questionOverride: false });
  await until(() => events.some(event => event.type === 'dialog.requested'));
  host.detach();
  const attached = host.attach(event => events.push(event));
  assert.equal(attached.result, 'attached');
  if (attached.result !== 'attached') { assert.fail(); }
  const dialog = attached.snapshot.openDialog;
  assert.ok(dialog);
  assert.equal(host.answerDialog({ dialogId: 'unknown', cancelled: true }), 'unknownDialog');
  assert.equal(host.answerDialog({ dialogId: dialog.dialogId, answers: {} }), 'invalidAnswer');
  assert.equal(host.answerDialog({ dialogId: dialog.dialogId, answers: { 'Choose one?': 'My answer' } }), 'accepted');
  await until(() => !host.turnInProgress);
  assert.equal(events.filter(event => event.type === 'dialog.closed').length, 1);
  await host.shutdown();
});

test('capabilities disable only their own paths', async () => {
  const { host, provider, events } = await fixture({ streamingText: false, questionOverride: false, interrupt: false, resume: false, dialogs: false, compactionBoundaries: false });
  assert.deepEqual(host.submitChat({ text: 'override', questionOverride: true }), { result: 'capabilityUnavailable' });
  assert.equal(await host.resumeAgentSession('session-1'), 'capabilityUnavailable');
  provider.current.action = async request => {
    request.onSignal({ kind: 'text', fragment: 'hidden' });
    assert.deepEqual(await request.askUser([]), { cancelled: true });
    assert.equal(await host.interrupt(), 'capabilityUnavailable');
    return { kind: 'completed', text: 'complete' };
  };
  host.submitChat({ text: 'plain', questionOverride: false });
  await until(() => !host.turnInProgress);
  assert.equal(events.filter(event => event.type === 'turn.delta').length, 0);
  assert.equal(events.filter(event => event.type === 'turn.completed').length, 1);
  await host.shutdown();
});

test('interrupt during acquisition emits one terminal and sends and acknowledges nothing', async () => {
  const { host, backend, provider, events } = await fixture();
  const wait = deferred<void>(); backend.acquireWait = wait.promise;
  host.submitChat({ text: 'question', questionOverride: false });
  await until(() => backend.acquisitionCount === 1);
  assert.equal(await host.interrupt(), 'interrupted');
  const terminal = events.find(event => event.type === 'turn.failed');
  assert.ok(terminal?.type === 'turn.failed' && terminal.code === 'interrupted' && terminal.retryable);
  assert.equal(host.turnInProgress, true);
  assert.deepEqual(host.submitChat({ text: 'second', questionOverride: false }), { result: 'turnInProgress' });
  assert.equal(await host.interrupt(), 'noTurnInProgress');
  assert.equal(events.filter(event => event.type === 'turn.started').length, 1);
  wait.resolve();
  await until(() => !host.turnInProgress);
  assert.equal(backend.ackCount, 0);
  assert.equal(provider.current.requests.length, 0);
  assert.equal(events.filter(event => event.type === 'turn.failed').length, 1);
  await host.shutdown();
});

test('a completed turn cannot be interrupted while acknowledgement is pending', async () => {
  const { host, backend, provider, events } = await fixture();
  const ack = deferred<void>(); backend.ackWait = ack.promise;
  try {
    assert.equal(host.submitChat({ text: 'question', questionOverride: false }).result, 'admitted');
    await until(() => backend.events.includes('ack-start'));
    assert.equal(events.filter(event => event.type === 'turn.completed').length, 1);
    assert.equal(host.turnInProgress, true);
    assert.equal(await host.interrupt(), 'noTurnInProgress');
    assert.equal(provider.current.interruptCount, 0);
    ack.resolve();
    await until(() => !host.turnInProgress);
    assert.equal(backend.ackCount, 1);
    assert.equal(backend.binding?.turnsCompleted, 1);
    assert.equal(events.filter(event => event.type === 'turn.failed').length, 0);
  } finally { ack.resolve(); await host.shutdown(); }
});

test('shutdown drains a completed turn before closing provider and backend authority', async () => {
  const { host, backend, provider, events } = await fixture();
  const ack = deferred<void>(); backend.ackWait = ack.promise;
  try {
    assert.equal(host.submitChat({ text: 'question', questionOverride: false }).result, 'admitted');
    await until(() => backend.events.includes('ack-start'));
    const stopping = host.shutdown();
    await flush();
    assert.equal(provider.current.closed, false);
    assert.equal(backend.events.includes('stopping'), false);
    ack.resolve();
    await stopping;
    assert.equal(backend.ackCount, 1);
    assert.ok(backend.events.indexOf('ack-end') < backend.events.indexOf('stopping'));
    assert.equal(events.filter(event => event.type === 'turn.completed').length, 1);
    assert.equal(events.filter(event => event.type === 'turn.failed').length, 0);
  } finally { ack.resolve(); await host.shutdown(); }
});

test('rejection immediately suppresses the active instance and replaces its history after acquisition', async () => {
  const { host, backend, provider, events } = await fixture();
  const wait = deferred<void>(); backend.acquireWait = wait.promise;
  host.submitChat({ text: 'question', questionOverride: false });
  await until(() => backend.acquisitionCount === 1);
  const old = provider.current;
  backend.safetyValue = { ...backend.safetyValue, generation: '3'.repeat(32) };
  host.invalidate('coreRejected');
  assert.equal(host.isProviderCurrent(old.providerInstanceId), false);
  wait.resolve();
  await until(() => provider.sessions.length === 2 && host.status.provider.state === 'ready');
  assert.equal(backend.ackCount, 0);
  assert.equal(old.requests.length, 0);
  assert.equal(events.filter(event => event.type === 'turn.failed' && event.code === 'stateInvalidated').length, 1);
  assert.equal(provider.calls.at(-1), null);
  await host.shutdown();
});

test('override-reset exit preserves successful acknowledgement before reconnect binding', async () => {
  const { host, backend, provider, events } = await fixture();
  const ack = deferred<void>(); backend.ackWait = ack.promise;
  provider.current.action = async (_request, session) => { session.exit('overrideReset'); return { kind: 'completed', text: 'completed override' }; };
  host.submitChat({ text: 'question', questionOverride: true });
  await until(() => backend.events.includes('ack-start'));
  assert.equal(provider.sessions.length, 1);
  ack.resolve();
  await until(() => provider.sessions.length === 2 && host.status.provider.state === 'ready');
  assert.equal(backend.ackCount, 1);
  assert.equal(events.filter(event => event.type === 'turn.completed').length, 1);
  assert.equal(events.filter(event => event.type === 'turn.failed').length, 0);
  assert.deepEqual(provider.calls, [null, 'session-1']);
  assert.ok(backend.events.lastIndexOf('bind:session-1:1:true') > backend.events.indexOf('ack-end'));
  await host.shutdown();
});

test('named resumes admit index, generation and instructions before calling provider', async () => {
  const { host, backend, provider } = await fixture();
  assert.equal(await host.resumeAgentSession('absent'), 'unknownSession');
  const binding = backend.binding!;
  backend.index = indexCurrentBinding(backend.index, { ...binding, providerSessionId: 'old-generation', stateGeneration: '9'.repeat(32) }, timestamp);
  backend.index = indexCurrentBinding(backend.index, { ...binding, providerSessionId: 'old-instructions', instructionsSha256: '8'.repeat(64) }, timestamp);
  assert.equal(await host.resumeAgentSession('old-generation'), 'stateInvalidated');
  assert.equal(await host.resumeAgentSession('old-instructions'), 'instructionsChanged');
  assert.equal(provider.calls.length, 1);
  backend.index = indexCurrentBinding(backend.index, { ...binding, providerSessionId: 'valid-session' }, timestamp);
  assert.equal(await host.resumeAgentSession('valid-session'), 'resumed');
  assert.equal(backend.binding?.needsState, true);
  assert.equal(backend.binding?.stateGeneration, generation);
  await host.shutdown();
});

test('the session listing holds the admitted sessions the provider still describes, latest activity first, and counts the refused ones it describes', async () => {
  // Arrange
  const { host, backend, provider } = await fixture();
  const binding = backend.binding!;
  const index = (providerSessionId: string, changes: Partial<AgentSessionBinding> = {}) => {
    backend.index = indexCurrentBinding(backend.index, { ...binding, providerSessionId, turnsCompleted: 2, ...changes }, timestamp);
  };
  index('older'); index('newer', { turnsCompleted: 5 }); index('never-asked'); index('old-instructions', { instructionsSha256: '8'.repeat(64) });
  index('old-generation', { stateGeneration: '9'.repeat(32) }); index('gone-old-generation', { stateGeneration: '9'.repeat(32) });
  index('other-provider', { providerId: 'other' });
  for (const [id, lastActiveAt] of [['older', '2026-12-20T10:00:00.000Z'], ['newer', '2026-12-22T10:00:00.000Z'], ['old-instructions', '2026-12-21T10:00:00.000Z'],
    ['old-generation', '2026-12-21T11:00:00.000Z'], ['other-provider', '2026-12-23T10:00:00.000Z'], [binding.providerSessionId, '2026-12-23T11:00:00.000Z']] as const) {
    provider.descriptions.set(id, { title: `title of ${id}`, lastActiveAt });
  }

  // Act
  const listing = await host.listAgentSessions();

  // Assert
  assert.deepEqual(listing, { result: 'listed', withheld: 2, sessions: [
    { providerSessionId: 'newer', title: 'title of newer', createdAt: binding.createdAt, lastActiveAt: '2026-12-22T10:00:00.000Z', turnsCompleted: 5 },
    { providerSessionId: 'older', title: 'title of older', createdAt: binding.createdAt, lastActiveAt: '2026-12-20T10:00:00.000Z', turnsCompleted: 2 },
  ] });
  assert.equal(provider.calls.length, 1);
  await host.shutdown();
});

test('a named resume overtaken by an invalidation in its ready status change reports the invalidation and leaves the host unready', async () => {
  // Arrange: the host is invalidated in the status change that reports the resumed provider ready.
  const { host, backend } = await fixture();
  backend.index = indexCurrentBinding(backend.index, { ...backend.binding!, providerSessionId: 'valid-session' }, timestamp);

  // Act
  const hook = invalidateWhenReady(host);
  const result = await host.resumeAgentSession('valid-session');

  // Assert
  assert.equal(hook.invalidated, true);
  assert.equal(result, 'stateInvalidated');
  assert.notEqual(host.submitChat({ text: 'question', questionOverride: false }).result, 'admitted');
  await host.shutdown();
});

test('a named resume overtaken by an invalidation during its provider change reports the invalidation, not an unknown session', async () => {
  // Arrange: the host is invalidated while the provider starts the named session.
  const { host, backend, provider } = await fixture();
  backend.index = indexCurrentBinding(backend.index, { ...backend.binding!, providerSessionId: 'valid-session' }, timestamp);
  const start = provider.start.bind(provider);
  provider.start = async resume => {
    if (resume === 'valid-session') { host.invalidate('contextUncertain'); }
    return start(resume);
  };

  // Act
  const result = await host.resumeAgentSession('valid-session');

  // Assert
  assert.equal(result, 'stateInvalidated');
  assert.notEqual(backend.binding?.providerSessionId, 'valid-session');
  await host.shutdown();
});

test('a named resume overtaken by an invalidation during its provider safety read reports the provider unavailable before any provider change', async () => {
  // Arrange: the host is invalidated while the resume reads provider safety, before admission.
  const { host, backend, provider } = await fixture();
  backend.index = indexCurrentBinding(backend.index, { ...backend.binding!, providerSessionId: 'valid-session' }, timestamp);
  const providerSafety = backend.providerSafety.bind(backend);
  let reads = 0;
  backend.providerSafety = async () => { reads += 1; if (reads === 1) { host.invalidate('contextUncertain'); } return providerSafety(); };
  const starts = provider.calls.length;

  // Act
  const result = await host.resumeAgentSession('valid-session');

  // Assert
  assert.equal(result, 'providerUnavailable');
  assert.equal(provider.calls.slice(starts).includes('valid-session'), false);
  await host.shutdown();
});

/** Holds the host's maintenance queue on a compaction binding until the returned release is called. */
function holdMaintenance(host: SessionHost, backend: FakeBackend, provider: FakeProvider): () => void {
  const held = deferred<void>();
  const sessions = backend.sessions as { bind: FakeBackend['sessions']['bind'] };
  const bind = sessions.bind;
  sessions.bind = async (binding, proof) => { sessions.bind = bind; await held.promise; return bind(binding, proof); };
  host.passiveSignal(provider.current.providerInstanceId, { kind: 'compaction' });

  return () => held.resolve();
}

test('a named resume overtaken by an invalidation during its maintenance wait reports the invalidation without a provider change', async () => {
  // Arrange: a compaction binding holds maintenance, so the resume waits before the provider lifecycle sees it.
  const { host, backend, provider } = await fixture();
  backend.index = indexCurrentBinding(backend.index, { ...backend.binding!, providerSessionId: 'valid-session' }, timestamp);
  const release = holdMaintenance(host, backend, provider);
  const starts = provider.calls.length;

  // Act
  const resuming = host.resumeAgentSession('valid-session');
  await flush();
  host.invalidate('contextUncertain');
  release();
  const result = await resuming;

  // Assert
  assert.equal(result, 'stateInvalidated');
  assert.equal(provider.calls.slice(starts).includes('valid-session'), false);
  assert.notEqual(backend.binding?.providerSessionId, 'valid-session');
  await host.shutdown();
});

test('a named resume overtaken by a final-safety block during its maintenance wait reports the invalidation without a provider change', async () => {
  // Arrange: a compaction binding holds maintenance, so the resume waits before the provider lifecycle sees it.
  const { host, backend, provider } = await fixture();
  backend.index = indexCurrentBinding(backend.index, { ...backend.binding!, providerSessionId: 'valid-session' }, timestamp);
  const release = holdMaintenance(host, backend, provider);
  const starts = provider.calls.length;

  // Act
  const resuming = host.resumeAgentSession('valid-session');
  await flush();
  const blocked = host.blockAfterFinalSafety();
  release();
  const result = await resuming;
  await blocked;

  // Assert
  assert.equal(result, 'stateInvalidated');
  assert.equal(provider.calls.slice(starts).includes('valid-session'), false);
  await host.shutdown();
});

test('a new session request overtaken by an invalidation during its maintenance wait leaves only the queued clean replacement', async () => {
  // Arrange: a compaction binding holds maintenance, so the request waits before the provider lifecycle sees it.
  const { host, backend, provider, events } = await fixture();
  const release = holdMaintenance(host, backend, provider);
  const starts = provider.calls.length;

  const started = (reason: string) => events.some(event => event.type === 'notice' && event.code === 'agentSessionStarted' && event.reason === reason);

  // Act: the invalidation advances the safety generation, as a safety-store correction does.
  const replacing = host.startNewAgentSession();
  await flush();
  backend.safetyValue = { ...backend.safetyValue, generation: 'f'.repeat(32) };
  host.invalidate('contextUncertain');
  release();
  const result = await replacing;
  await until(() => started('stateInvalidated'));

  // Assert: the request changed no provider session; the invalidation's own replacement is the only start.
  assert.equal(result, 'providerUnavailable');
  assert.equal(started('requested'), false);
  assert.equal(provider.calls.length, starts + 1);
  await host.shutdown();
});

test('a new session request overtaken by the host shutdown during its maintenance wait changes no provider session', async () => {
  // Arrange: a compaction binding holds maintenance, so the request waits before the provider lifecycle sees it.
  const { host, backend, provider } = await fixture();
  const release = holdMaintenance(host, backend, provider);
  const starts = provider.calls.length;
  const original = provider.current;

  // Act
  const replacing = host.startNewAgentSession();
  await flush();
  const closing = host.shutdown();
  release();
  const result = await replacing;
  await closing;

  // Assert
  assert.equal(result, 'providerUnavailable');
  assert.equal(provider.calls.length, starts);
  assert.equal(provider.current, original);
});

test('a named resume overtaken by the host shutdown during its provider change reports the invalidation', async () => {
  // Arrange: the host starts shutting down while the provider starts the named session.
  const { host, backend, provider } = await fixture();
  backend.index = indexCurrentBinding(backend.index, { ...backend.binding!, providerSessionId: 'valid-session' }, timestamp);
  const start = provider.start.bind(provider);
  let shutdown: Promise<void> | null = null;
  provider.start = async resume => {
    if (resume === 'valid-session') { shutdown = host.shutdown(); }
    return start(resume);
  };

  // Act
  const result = await host.resumeAgentSession('valid-session');

  // Assert
  assert.equal(result, 'stateInvalidated');
  await shutdown;
});

test('a named resume whose provider exits incompatible during its binding reports an unknown session, not an invalidation', async () => {
  // Arrange: the named session exits as incompatible at its liveness check after binding, while no invalidation occurs.
  const { host, backend, provider } = await fixture();
  backend.index = indexCurrentBinding(backend.index, { ...backend.binding!, providerSessionId: 'valid-session' }, timestamp);
  const start = provider.start.bind(provider);
  provider.start = async resume => {
    const session = await start(resume);
    if (resume === 'valid-session') {
      const verifyLive = session.verifyLive.bind(session);
      let checks = 0;
      session.verifyLive = async () => { await verifyLive(); checks += 1; if (checks === 2) { (session as FakeSession).exit('providerUnavailable'); } };
    }
    return session;
  };

  // Act
  const result = await host.resumeAgentSession('valid-session');

  // Assert
  assert.equal(result, 'unknownSession');
  await host.shutdown();
});

test('a named resume that fails on its own reports an unknown session even when an invalidation lands while the previous session is restored', async () => {
  // Arrange: the named start fails by itself, and the invalidation arrives during the restore of the previous binding.
  const { host, backend, provider } = await fixture();
  const previous = backend.binding!;
  backend.index = indexCurrentBinding(backend.index, { ...previous, providerSessionId: 'unavailable-session' }, timestamp);
  provider.failures.add('unavailable-session');
  const start = provider.start.bind(provider);
  provider.start = async resume => {
    if (resume === previous.providerSessionId) { host.invalidate('contextUncertain'); }
    return start(resume);
  };

  // Act
  const result = await host.resumeAgentSession('unavailable-session');

  // Assert
  assert.equal(result, 'unknownSession');
  await host.shutdown();
});

test('failed admitted named resume restores the previous logical binding', async () => {
  const { host, backend, provider } = await fixture();
  const previous = backend.binding!;
  backend.index = indexCurrentBinding(backend.index, { ...previous, providerSessionId: 'unavailable-session' }, timestamp);
  provider.failures.add('unavailable-session');
  assert.equal(await host.resumeAgentSession('unavailable-session'), 'unknownSession');
  assert.equal(backend.binding?.providerSessionId, previous.providerSessionId);
  assert.deepEqual(provider.calls, [null, 'unavailable-session', previous.providerSessionId]);
  assert.equal(host.status.provider.state, 'ready');
  await host.shutdown();
});

/** Makes the named session's start fail after its binding write, at the liveness check that follows the bind. */
function failAfterNamedBind(provider: FakeProvider, named: string): void {
  const start = provider.start.bind(provider);
  provider.start = async resume => {
    const session = await start(resume);
    if (resume === named) {
      const verifyLive = session.verifyLive.bind(session);
      let checks = 0;
      session.verifyLive = async () => { await verifyLive(); checks += 1; if (checks === 2) { throw new Error('Named session lost after binding.'); } };
    }
    return session;
  };
}

test('a named resume that fails after its binding write restores the earlier durable binding when re-establishment fails before writing', async () => {
  // Arrange: the named start fails after writing its binding, and the previous session then fails to start again.
  const { host, backend, provider } = await fixture();
  const previous = backend.binding!;
  backend.index = indexCurrentBinding(backend.index, { ...previous, providerSessionId: 'lost-session' }, timestamp);
  failAfterNamedBind(provider, 'lost-session');
  provider.failures.add(previous.providerSessionId);

  // Act
  const result = await host.resumeAgentSession('lost-session');

  // Assert
  assert.equal(result, 'unknownSession');
  assert.ok(backend.events.includes('bind:lost-session:0:true'), 'the named start wrote its binding');
  assert.deepEqual(backend.binding, previous);
  assert.equal(backend.events.at(-1), `restore:${previous.providerSessionId}`);
  await host.shutdown();
});

test('a named resume that fails after its binding write writes nothing back when re-establishment rebinds the earlier session', async () => {
  // Arrange: the named start fails after writing its binding, and the previous session starts and binds again.
  const { host, backend, provider } = await fixture();
  const previous = backend.binding!;
  backend.index = indexCurrentBinding(backend.index, { ...previous, providerSessionId: 'lost-session' }, timestamp);
  failAfterNamedBind(provider, 'lost-session');

  // Act
  const result = await host.resumeAgentSession('lost-session');

  // Assert
  assert.equal(result, 'unknownSession');
  assert.equal(backend.binding?.providerSessionId, previous.providerSessionId);
  assert.equal(backend.events.some(event => event.startsWith('restore:')), false);
  assert.equal(host.status.provider.state, 'ready');
  await host.shutdown();
});

test('a named resume that fails after its binding write leaves the named session bound when no earlier binding was durable', async () => {
  // Arrange: no binding is durable when the resume starts, and the previous session fails to start again.
  const { host, backend, provider } = await fixture();
  const previous = backend.binding!;
  backend.index = indexCurrentBinding(backend.index, { ...previous, providerSessionId: 'lost-session' }, timestamp);
  backend.binding = null;
  failAfterNamedBind(provider, 'lost-session');
  provider.failures.add(previous.providerSessionId);

  // Act
  const result = await host.resumeAgentSession('lost-session');

  // Assert
  assert.equal(result, 'unknownSession');
  const stored = await backend.sessions.readBinding();
  assert.ok(stored.status === 'valid' && stored.value.providerSessionId === 'lost-session');
  assert.equal(backend.events.some(event => event.startsWith('restore:')), false);
  await host.shutdown();
});

test('a named resume after an initial safety refusal restores the binding that startup never read when the named start fails after its write', async () => {
  // Arrange: startup is refused at its safety read, leaving a durable binding unread and no session bound in the provider.
  const backend = new FakeBackend();
  const provider = new FakeProvider();
  const stored: AgentSessionBinding = { agentSessionVersion: 1, providerId: 'fake', providerSessionId: 'stored-session', createdAt: timestamp,
    turnsCompleted: 2, needsState: false, instructionsSha256: instructionHash, stateGeneration: generation };
  backend.binding = stored;
  backend.index = indexCurrentBinding(indexCurrentBinding(null, { ...stored, providerSessionId: 'lost-session' }, timestamp), stored, timestamp);
  backend.unavailable = true;
  const host = new SessionHost({ backend: backend.asRuntime(), provider, instructionsSha256: instructionHash, providerTerminated: async () => {}, verifyTools: async () => {}, closeTools: async () => {}, delay: async () => {} });
  assert.equal(await host.start(), false);
  backend.unavailable = false;
  failAfterNamedBind(provider, 'lost-session');

  // Act
  const result = await host.resumeAgentSession('lost-session');

  // Assert
  assert.equal(result, 'unknownSession');
  assert.ok(backend.events.includes('bind:lost-session:2:true'), 'the named start wrote its binding');
  assert.deepEqual(backend.binding, { ...stored, needsState: true });
  assert.equal(backend.events.at(-1), 'restore:stored-session');
  assert.equal(host.status.provider.state, 'failed');
  await host.shutdown();
});

test('unsent override setup failure keeps its redelivery mark and does not spend a window attempt', async () => {
  const { host, backend, provider, events } = await fixture();
  const session = provider.current;
  session.sendTurn = async () => { session.exit('overrideReset'); return { kind: 'failed', code: 'providerError', retryable: true }; };
  host.submitChat({ text: 'question', questionOverride: true });
  await until(() => provider.sessions.length === 2 && host.status.provider.state === 'ready');
  assert.ok(backend.events.includes('markSent'));
  assert.equal(backend.ackCount, 0);
  assert.equal(host.status.windowRecovery?.descendingFailures, 0);
  assert.equal(events.filter(event => event.type === 'turn.failed').length, 1);
  assert.equal(provider.current.requests.length, 0);
  await host.shutdown();
});

test('actual provider start failures exhaust the documented delays and report unavailable', async () => {
  const backend = new FakeBackend();
  const provider = new FakeProvider(); provider.failAll = true;
  const delays: number[] = [];
  const phases: StartupPhase[] = [];
  const host = new SessionHost({ backend: backend.asRuntime(), provider, instructionsSha256: instructionHash, providerTerminated: async () => {}, verifyTools: async () => {}, closeTools: async () => {},
    delay: async milliseconds => { delays.push(milliseconds); } });
  assert.equal(await host.start(phase => phases.push(phase)), false);
  assert.deepEqual(delays, [1000, 5000, 30000]);
  assert.equal(provider.calls.length, 4);
  assert.deepEqual(phases, ['providerStart', 'providerRetry', 'providerStart', 'providerRetry', 'providerStart', 'providerRetry', 'providerStart']);
  assert.equal(host.status.provider.state, 'failed');
  assert.equal(host.submitChat({ text: 'question', questionOverride: false }).result, 'providerUnavailable');
  await host.shutdown();
});

test('shutdown retains ownership until an overlapping session start has stopped', async () => {
  const { host, backend, provider } = await fixture();
  const gate = deferred<void>();
  const start = provider.start.bind(provider);
  let starting = false;
  provider.start = async resume => { starting = true; await gate.promise; return start(resume); };
  const replacement = host.startNewAgentSession();
  await until(() => starting);
  const closing = host.shutdown();
  await flush();
  assert.equal(backend.events.includes('shutdown'), false);
  gate.resolve();
  assert.equal(await replacement, 'providerUnavailable');
  await closing;
  assert.equal(provider.current.closed, true);
  assert.equal(backend.events.at(-1), 'shutdown');
});

test('same question window exhaustion is bounded across reconnect and no automatic resend occurs', async () => {
  const { host, backend, provider, events } = await fixture();
  provider.current.action = async () => ({ kind: 'failed', code: 'contextExhausted', retryable: true });
  for (let attempt = 0; attempt < 4; attempt += 1) {
    assert.equal(host.submitChat({ text: 'same question', questionOverride: false }).result, 'admitted');
    await until(() => !host.turnInProgress);
    if (attempt === 1) {
      provider.configure = session => { session.action = async () => ({ kind: 'failed', code: 'contextExhausted', retryable: true }); };
      provider.current.exit('subprocessExited');
      await until(() => provider.sessions.length === 2 && host.status.provider.state === 'ready');
    }
  }
  assert.equal(provider.sessions.reduce((count, session) => count + session.requests.length, 0), 4);
  assert.equal(host.status.windowRecovery?.state, 'exhausted');
  host.submitChat({ text: 'same question', questionOverride: false });
  await until(() => !host.turnInProgress);
  assert.equal(provider.sessions.reduce((count, session) => count + session.requests.length, 0), 4);
  assert.equal(backend.acquisitionCount, 5);
  assert.equal(backend.ackCount, 0);
  const failed = events.filter(event => event.type === 'turn.failed');
  assert.equal(failed.length, 5);
  assert.equal(failed.at(-1)?.retryable, false);
  await host.shutdown();
});

test('failed next-candidate inspection preserves the provider contextExhausted terminal', async () => {
  const { host, backend, provider, events } = await fixture();
  provider.current.action = async () => {
    backend.preview = async () => { throw new Error('Candidate authority became unavailable.'); };
    return { kind: 'failed', code: 'contextExhausted', retryable: true };
  };
  host.submitChat({ text: 'question', questionOverride: false });
  await until(() => !host.turnInProgress);
  const failed = events.filter(event => event.type === 'turn.failed');
  assert.equal(failed.length, 1);
  assert.equal(failed[0]?.code, 'contextExhausted');
  assert.equal(failed[0]?.retryable, false);
  assert.equal(backend.ackCount, 0);
  await host.shutdown();
});

test('compaction during a successful turn retains needsState after acknowledgement', async () => {
  const { host, backend, provider } = await fixture();
  provider.current.action = async request => { request.onSignal({ kind: 'compaction' }); return { kind: 'completed', text: 'complete' }; };
  host.submitChat({ text: 'question', questionOverride: false });
  await until(() => !host.turnInProgress);
  assert.equal(backend.binding?.turnsCompleted, 1);
  assert.equal(backend.binding?.needsState, true);
  await host.shutdown();
});

test('compaction arriving during acknowledgement cannot regress the completed-turn binding', async () => {
  const { host, backend, provider } = await fixture();
  const ack = deferred<void>(); backend.ackWait = ack.promise;
  host.submitChat({ text: 'question', questionOverride: false });
  await until(() => backend.events.includes('ack-start'));
  host.passiveSignal(provider.current.providerInstanceId, { kind: 'compaction' });
  ack.resolve();
  await until(() => !host.turnInProgress);
  assert.equal(backend.binding?.turnsCompleted, 1);
  assert.equal(backend.binding?.needsState, true);
  assert.deepEqual(backend.events.filter(event => event.startsWith('bind:')).slice(-2), ['bind:session-1:1:false', 'bind:session-1:1:true']);
  await host.shutdown();
});

test('compaction during provider setup reaches the actual send gate with needsState set', async () => {
  const { host, backend, provider } = await fixture();
  host.submitChat({ text: 'first', questionOverride: false });
  await until(() => !host.turnInProgress);
  assert.equal(backend.binding?.needsState, false);
  let needsStateAtSend: boolean | null = null;
  const copy = backend.copyForSend.bind(backend);
  backend.copyForSend = async (handle, binding, identity) => { needsStateAtSend = binding.needsState; return copy(handle, binding, identity); };
  provider.current.beforeSend = async () => { host.passiveSignal(provider.current.providerInstanceId, { kind: 'compaction' }); };
  host.submitChat({ text: 'second', questionOverride: true });
  await until(() => !host.turnInProgress);
  assert.equal(needsStateAtSend, true);
  assert.equal(backend.binding?.needsState, true);
  await host.shutdown();
});

function captureSendFailure(session: FakeSession): { error: unknown } {
  const capture: { error: unknown } = { error: null };
  const send = session.sendTurn.bind(session);
  session.sendTurn = async request => {
    try { return await send(request); }
    catch (error) { capture.error = error; throw error; }
  };

  return capture;
}

test('provider context changing before enqueue is a classified unsent refusal with the usual retryable terminal', async () => {
  const { host, provider, events } = await fixture();
  const capture = captureSendFailure(provider.current);
  provider.current.afterPrepare = async () => { host.passiveSignal(provider.current.providerInstanceId, { kind: 'compaction' }); };
  assert.equal(host.submitChat({ text: 'question', questionOverride: false }).result, 'admitted');
  await until(() => !host.turnInProgress);
  assert.ok(capture.error instanceof UnsentTurnRefusal);
  const failures = events.filter(event => event.type === 'turn.failed');
  assert.deepEqual(failures.map(event => [event.code, event.retryable]), [['providerError', true]]);
  await host.shutdown();
});

/** FakeSession lets a refusal escape; ClaudeSession returns it as an outcome and stays open, which is the path these tests need. */
function returnRefusalsAsOutcomes(session: FakeSession): void {
  const send = session.sendTurn.bind(session);
  session.sendTurn = async request => {
    try { return await send(request); }
    catch (error) {
      if (error instanceof UnsentTurnRefusal) { return { kind: 'failed', code: 'providerError', retryable: true }; }
      throw error;
    }
  };
}

function compactDuringSendTimeCopy(host: SessionHost, backend: FakeBackend, session: FakeSession, duringCopy: () => void = () => {}): void {
  const copy = backend.copyForSend.bind(backend);
  backend.copyForSend = async (handle, binding, identity) => {
    backend.copyForSend = copy;
    duringCopy();
    const copied = await copy(handle, binding, identity);
    host.passiveSignal(session.providerInstanceId, { kind: 'compaction' });
    return copied;
  };
}

test('a classified unsent refusal with no latched failure leaves the session open', async () => {
  const { host, backend, provider } = await fixture();
  const first = provider.current;
  returnRefusalsAsOutcomes(first);
  compactDuringSendTimeCopy(host, backend, first);
  assert.equal(host.submitChat({ text: 'first', questionOverride: false }).result, 'admitted');
  await until(() => !host.turnInProgress);
  await flush();
  assert.equal(first.closed, false);
  assert.equal(provider.sessions.length, 1);
  await host.shutdown();
});

test('a binding failure landing after a classified unsent refusal still ends the process so a later turn recovers', async () => {
  const { host, backend, provider, events } = await fixture();
  const first = provider.current;
  returnRefusalsAsOutcomes(first);
  const close = first.close.bind(first);
  first.close = async () => { await close(); first.exit('subprocessExited'); };
  const sessions = backend.sessions as { bind: FakeBackend['sessions']['bind'] };
  const bind = sessions.bind;
  compactDuringSendTimeCopy(host, backend, first, () => { sessions.bind = async () => { sessions.bind = bind; await flush(); throw new Error('Binding publication failed.'); }; });
  assert.equal(host.submitChat({ text: 'first', questionOverride: false }).result, 'admitted');
  await until(() => !host.turnInProgress);
  await until(() => first.closed && provider.sessions.length === 2 && host.status.provider.state === 'ready');
  assert.equal(host.submitChat({ text: 'later', questionOverride: false }).result, 'admitted');
  await until(() => !host.turnInProgress);
  assert.equal(provider.current.requests.length, 1);
  assert.ok(events.some(event => event.type === 'turn.completed'));
  await host.shutdown();
});

/** ClaudeSession reports its exit once a close finishes; FakeSession needs telling. */
function exitWhenClosed(session: FakeSession): void {
  const close = session.close.bind(session);
  session.close = async () => { await close(); session.exit('subprocessExited'); };
}

function failNextBinding(backend: FakeBackend, error: Error = new Error('Binding publication failed.')): void {
  const sessions = backend.sessions as { bind: FakeBackend['sessions']['bind'] };
  const bind = sessions.bind;
  sessions.bind = async () => { sessions.bind = bind; await flush(); throw error; };
}

function refuseCapacityOnNextBinding(backend: FakeBackend): void {
  const sessions = backend.sessions as { bind: FakeBackend['sessions']['bind'] };
  const bind = sessions.bind;
  sessions.bind = async () => {
    sessions.bind = bind;
    await flush();
    Object.assign(backend.status, { capacity: { ...backend.status.capacity, ordinary: { state: 'exhausted', reason: null, dimensions: ['freeSpace'] } } });
    throw new RuntimeCapacityError({ admitted: false, state: 'exhausted', dimensions: ['freeSpace'] }, 'ordinary');
  };
}

async function settle(): Promise<void> { for (let iteration = 0; iteration < 10; iteration += 1) { await flush(); } }

async function assertReconnectedAndServing({ host, provider, events }: HostFixture, failed: FakeSession): Promise<void> {
  await until(() => failed.closed && provider.sessions.length === 2 && host.status.provider.state === 'ready');
  assert.equal(provider.calls.at(-1), failed.providerSessionId);
  assert.equal(events.filter(event => event.type === 'notice' && event.code === 'sessionReconnected').length, 1);
  assert.equal(host.submitChat({ text: 'later', questionOverride: false }).result, 'admitted');
  await until(() => !host.turnInProgress);
  assert.equal(provider.current.requests.length, 1);
  assert.ok(events.some(event => event.type === 'turn.completed'));
}

test('a binding failure with no turn in flight ends the process so a later turn recovers', async () => {
  const context = await fixture();
  const { host, backend, provider } = context;
  const first = provider.current;
  exitWhenClosed(first);
  failNextBinding(backend);
  host.passiveSignal(first.providerInstanceId, { kind: 'compaction' });
  await assertReconnectedAndServing(context, first);
  await host.shutdown();
});

test('a binding failure during a sent turn lets the answer finish, then ends the process', async () => {
  const context = await fixture();
  const { host, backend, provider, events } = context;
  const first = provider.current;
  exitWhenClosed(first);
  const release = deferred<void>();
  let closedDuringAnswer: boolean | null = null;
  first.action = async request => {
    failNextBinding(backend);
    request.onSignal({ kind: 'compaction' });
    await settle();
    closedDuringAnswer = first.closed;
    await release.promise;
    return { kind: 'completed', text: 'answer' };
  };
  assert.equal(host.submitChat({ text: 'first', questionOverride: false }).result, 'admitted');
  await until(() => closedDuringAnswer !== null);
  assert.equal(closedDuringAnswer, false);
  release.resolve();
  await until(() => !host.turnInProgress);
  assert.deepEqual(events.filter(event => event.type === 'turn.failed').map(event => event.code), ['providerError']);
  first.action = async () => ({ kind: 'completed', text: 'unused' });
  await assertReconnectedAndServing(context, first);
  await host.shutdown();
});

test('a binding failure while a turn is still acquiring ends the process once that turn has ended', async () => {
  const context = await fixture();
  const { host, backend, provider, events } = context;
  const first = provider.current;
  exitWhenClosed(first);
  const release = deferred<void>();
  backend.acquireWait = release.promise;
  assert.equal(host.submitChat({ text: 'first', questionOverride: false }).result, 'admitted');
  await until(() => backend.acquisitionCount === 1);
  failNextBinding(backend);
  host.passiveSignal(first.providerInstanceId, { kind: 'compaction' });
  await settle();
  assert.equal(first.closed, false);
  backend.acquireWait = null;
  release.resolve();
  await until(() => !host.turnInProgress);
  assert.equal(first.requests.length, 0);
  assert.deepEqual(events.filter(event => event.type === 'turn.failed').map(event => event.code), ['providerError']);
  await assertReconnectedAndServing(context, first);
  await host.shutdown();
});

test('a capacity refusal of a binding with no turn in flight does not end the process', async () => {
  const { host, backend, provider } = await fixture();
  const first = provider.current;
  exitWhenClosed(first);
  refuseCapacityOnNextBinding(backend);
  host.passiveSignal(first.providerInstanceId, { kind: 'compaction' });
  await until(() => backend.status.capacity.ordinary.state === 'exhausted');
  await settle();
  assert.equal(first.closed, false);
  assert.equal(provider.sessions.length, 1);
  assert.equal(host.submitChat({ text: 'next', questionOverride: false }).result, 'notReady');
  await host.shutdown();
});

test('a capacity refusal of a binding after an unsent refusal does not end the process', async () => {
  const { host, backend, provider } = await fixture();
  const first = provider.current;
  returnRefusalsAsOutcomes(first);
  exitWhenClosed(first);
  compactDuringSendTimeCopy(host, backend, first, () => { refuseCapacityOnNextBinding(backend); });
  assert.equal(host.submitChat({ text: 'first', questionOverride: false }).result, 'admitted');
  await until(() => !host.turnInProgress);
  await settle();
  assert.equal(first.closed, false);
  assert.equal(provider.sessions.length, 1);
  await host.shutdown();
});

/** ClaudeSession closes on any send-gate error except an unsent refusal, which it returns as an outcome. */
function closeOnSendGateErrors(session: FakeSession): void {
  const send = session.sendTurn.bind(session);
  session.sendTurn = async request => {
    try { return await send(request); }
    catch (error) {
      if (error instanceof UnsentTurnRefusal) { return { kind: 'failed', code: 'providerError', retryable: true }; }
      await session.close();
      if (error instanceof RuntimeCapacityError) { throw error; }
      return { kind: 'failed', code: 'providerError', retryable: true };
    }
  };
}

const latchedCapacityGates: readonly { readonly name: string; readonly arrange: (context: HostFixture, session: FakeSession) => void }[] = [
  { name: 'before the send', arrange: ({ host, backend }, session) => {
    session.beforeSend = async () => {
      refuseCapacityOnNextBinding(backend);
      host.passiveSignal(session.providerInstanceId, { kind: 'compaction' });
    };
  } },
  { name: 'before the enqueue', arrange: ({ host, backend }, session) => {
    const copy = backend.copyForSend.bind(backend);
    backend.copyForSend = async (handle, binding, identity) => {
      backend.copyForSend = copy;
      const copied = await copy(handle, binding, identity);
      refuseCapacityOnNextBinding(backend);
      host.passiveSignal(session.providerInstanceId, { kind: 'compaction' });
      await settle();
      return copied;
    };
  } },
  { name: 'during a send-time copy that the refusal itself fails', arrange: ({ host, backend }, session) => {
    backend.copyForSend = async () => {
      refuseCapacityOnNextBinding(backend);
      host.passiveSignal(session.providerInstanceId, { kind: 'compaction' });
      await flush();
      await flush();
      throw new RuntimeCapacityError({ admitted: false, state: 'exhausted', dimensions: ['freeSpace'] }, 'ordinary');
    };
  } },
  { name: 'during a send-time copy that a partial binding write fails with another error', arrange: ({ host, backend }, session) => {
    backend.copyForSend = async () => {
      refuseCapacityOnNextBinding(backend);
      host.passiveSignal(session.providerInstanceId, { kind: 'compaction' });
      await flush();
      await flush();
      throw new Error('The durable binding no longer matches its index.');
    };
  } },
];

for (const gate of latchedCapacityGates) {
  test('a capacity refusal of a binding latched ' + gate.name + ' keeps the process open and the turn capacity blocked', async () => {
    const context = await fixture();
    const { host, provider, events } = context;
    const first = provider.current;
    closeOnSendGateErrors(first);
    gate.arrange(context, first);
    assert.equal(host.submitChat({ text: 'first', questionOverride: false }).result, 'admitted');
    await until(() => !host.turnInProgress);
    await settle();
    assert.equal(first.closed, false);
    assert.equal(provider.sessions.length, 1);
    assert.deepEqual(events.filter(event => event.type === 'turn.failed').map(event => [event.code, event.retryable]), [['capacityBlocked', false]]);
    assert.equal(host.submitChat({ text: 'next', questionOverride: false }).result, 'notReady');
    await host.shutdown();
  });
}

test('a capacity refusal from the send-time copy with no latched binding failure still ends the process', async () => {
  const { host, backend, provider, events } = await fixture();
  const first = provider.current;
  closeOnSendGateErrors(first);
  backend.copyForSend = async () => {
    Object.assign(backend.status, { capacity: { ...backend.status.capacity, ordinary: { state: 'exhausted', reason: null, dimensions: ['freeSpace'] } } });
    throw new RuntimeCapacityError({ admitted: false, state: 'exhausted', dimensions: ['freeSpace'] }, 'ordinary');
  };
  assert.equal(host.submitChat({ text: 'first', questionOverride: false }).result, 'admitted');
  await until(() => !host.turnInProgress);
  assert.equal(first.closed, true);
  assert.deepEqual(events.filter(event => event.type === 'turn.failed').map(event => [event.code, event.retryable]), [['capacityBlocked', false]]);
  await host.shutdown();
});

test('the close for a binding failure never reaches the session that replaced the failed one', async () => {
  const context = await fixture();
  const { host, backend, provider } = context;
  const first = provider.current;
  first.action = async (request, session) => {
    failNextBinding(backend);
    request.onSignal({ kind: 'compaction' });
    await settle();
    session.exit('subprocessExited');
    return { kind: 'failed', code: 'subprocessExited', retryable: true };
  };
  assert.equal(host.submitChat({ text: 'first', questionOverride: false }).result, 'admitted');
  await until(() => provider.sessions.length === 2 && host.status.provider.state === 'ready');
  await settle();
  assert.equal(provider.current.closed, false);
  assert.equal(host.submitChat({ text: 'later', questionOverride: false }).result, 'admitted');
  await until(() => !host.turnInProgress);
  assert.equal(provider.current.requests.length, 1);
  await host.shutdown();
});

test('a refusal at candidate selection never raises the sent mark', async () => {
  const { host, backend, provider, events } = await fixture();
  backend.disclosureOnly = true;
  provider.current.action = async () => ({ kind: 'failed', code: 'contextExhausted', retryable: true });
  assert.equal(host.submitChat({ text: 'question', questionOverride: false }).result, 'admitted');
  await until(() => !host.turnInProgress);
  const marksBeforeRefusal = backend.events.filter(event => event === 'markSent').length;
  assert.equal(marksBeforeRefusal, 1);
  assert.equal(host.submitChat({ text: 'question', questionOverride: false }).result, 'admitted');
  await until(() => !host.turnInProgress);
  const last = events.filter(event => event.type === 'turn.failed').at(-1);
  assert.deepEqual([last?.code, last?.retryable], ['contextExhausted', false]);
  assert.equal(backend.events.filter(event => event === 'markSent').length, marksBeforeRefusal);
  assert.equal(provider.current.requests.length, 1);
  assert.equal(backend.ackCount, 0);
  await host.shutdown();
});

test('a refusal inside the send gate keeps the raised mark and only a later actual send reports redelivery', async () => {
  const { host, backend, provider, events } = await fixture();
  const first = provider.current;
  returnRefusalsAsOutcomes(first);
  const copy = backend.copyForSend.bind(backend);
  backend.copyForSend = async (handle, binding, identity) => ({ ...await copy(handle, binding, identity), redelivery: true });
  compactDuringSendTimeCopy(host, backend, first);
  const redelivered = (): number => events.filter(event => event.type === 'notice' && event.code === 'stateRedelivered').length;
  assert.equal(host.submitChat({ text: 'question', questionOverride: false }).result, 'admitted');
  await until(() => !host.turnInProgress);
  assert.equal(backend.events.filter(event => event === 'markSent').length, 1);
  assert.equal(redelivered(), 0);
  assert.equal(backend.ackCount, 0);
  assert.equal(host.submitChat({ text: 'question', questionOverride: false }).result, 'admitted');
  await until(() => !host.turnInProgress);
  assert.equal(redelivered(), 1);
  assert.equal(backend.ackCount, 1);
  await host.shutdown();
});

test('a turn interrupted before enqueue is a classified unsent refusal', async () => {
  const { host, provider } = await fixture();
  const capture = captureSendFailure(provider.current);
  provider.current.afterPrepare = async () => { await host.interrupt(); };
  assert.equal(host.submitChat({ text: 'question', questionOverride: false }).result, 'admitted');
  await until(() => !host.turnInProgress);
  assert.ok(capture.error instanceof UnsentTurnRefusal);
  await host.shutdown();
});

type HostFixture = Awaited<ReturnType<typeof fixture>>;
const classifiedSendRefusals: readonly { readonly name: string; readonly arrange: (context: HostFixture) => void }[] = [
  { name: 'a turn interrupted as beforeSend begins', arrange: ({ host, provider }) => { provider.current.beforeSend = async () => { await host.interrupt(); }; } },
  { name: 'a turn interrupted during the send-time copy', arrange: ({ host, backend }) => {
    const copy = backend.copyForSend.bind(backend);
    backend.copyForSend = async (handle, binding, identity) => { await host.interrupt(); return copy(handle, binding, identity); };
  } },
  { name: 'provider context changing during the before-send maintenance wait', arrange: ({ host, backend, provider }) => {
    provider.current.beforeSend = async () => {
      const release = holdMaintenance(host, backend, provider);
      void flush().then(() => { host.passiveSignal(provider.current.providerInstanceId, { kind: 'compaction' }); release(); });
    };
  } },
];

for (const { name, arrange } of classifiedSendRefusals) {
  test(`${name} is a classified unsent refusal`, async () => {
    const context = await fixture();
    const capture = captureSendFailure(context.provider.current);
    arrange(context);
    assert.equal(context.host.submitChat({ text: 'question', questionOverride: false }).result, 'admitted');
    await until(() => !context.host.turnInProgress);
    assert.ok(capture.error instanceof UnsentTurnRefusal);
    await context.host.shutdown();
  });
}

test('an exhausted disclosure candidate at send time is a classified unsent refusal with its own terminal', async () => {
  const { host, backend, provider, events } = await fixture();
  backend.fallback = true;
  provider.current.action = async () => ({ kind: 'failed', code: 'contextExhausted', retryable: true });
  assert.equal(host.submitChat({ text: 'question', questionOverride: false }).result, 'admitted');
  await until(() => !host.turnInProgress);
  const capture = captureSendFailure(provider.current);
  assert.equal(host.submitChat({ text: 'question', questionOverride: false }).result, 'admitted');
  await until(() => !host.turnInProgress);
  assert.ok(capture.error instanceof UnsentTurnRefusal);
  const last = events.filter(event => event.type === 'turn.failed').at(-1);
  assert.deepEqual([last?.code, last?.retryable], ['contextExhausted', false]);
  await host.shutdown();
});

test('a failed send-time copy is not a classified unsent refusal', async () => {
  const { host, backend, provider } = await fixture();
  const capture = captureSendFailure(provider.current);
  const failure = new Error('Copy failed.');
  backend.copyForSend = async () => { throw failure; };
  assert.equal(host.submitChat({ text: 'question', questionOverride: false }).result, 'admitted');
  await until(() => !host.turnInProgress);
  assert.equal(capture.error, failure);
  await host.shutdown();
});

test('required send-time capacity refusal emits one non-retryable capacity terminal', async () => {
  const { host, backend, provider, events } = await fixture();
  let sent = 0;
  provider.current.action = async () => { sent++; return { kind: 'completed', text: 'unexpected' }; };
  backend.markSent = async () => {
    Object.assign(backend.status, { capacity: { ...backend.status.capacity, runtimeMarker: { state: 'exhausted', reason: null, dimensions: ['freeSpace'] } } });
    host.statusChanged();
    return true;
  };
  backend.copyForSend = async () => { throw new RuntimeCapacityError({ admitted: false, state: 'exhausted', dimensions: ['freeSpace'] }, 'runtimeMarker'); };
  assert.equal(host.submitChat({ text: 'question', questionOverride: false }).result, 'admitted');
  await until(() => !host.turnInProgress);
  const failures = events.filter(event => event.type === 'turn.failed');
  assert.equal(failures.length, 1);
  assert.equal(failures[0]?.code, 'capacityBlocked');
  assert.equal(failures[0]?.retryable, false);
  assert.equal(sent, 0);
  assert.equal(backend.ackCount, 0);
  assert.equal(host.submitChat({ text: 'next question', questionOverride: false }).result, 'notReady');
  await host.shutdown();
});

test('required compaction binding capacity refusal retains its typed failure', async () => {
  const { host, backend, provider, events } = await fixture();
  backend.sessions.bind = async () => {
    Object.assign(backend.status, { capacity: { ...backend.status.capacity, ordinary: { state: 'exhausted', reason: null, dimensions: ['freeSpace'] } } });
    throw new RuntimeCapacityError({ admitted: false, state: 'exhausted', dimensions: ['freeSpace'] }, 'ordinary');
  };
  returnRefusalsAsOutcomes(provider.current);
  provider.current.beforeSend = async () => { host.passiveSignal(provider.current.providerInstanceId, { kind: 'compaction' }); };
  assert.equal(host.submitChat({ text: 'question', questionOverride: false }).result, 'admitted');
  await until(() => !host.turnInProgress);
  const failures = events.filter(event => event.type === 'turn.failed');
  assert.equal(failures.length, 1);
  assert.equal(failures[0]?.code, 'capacityBlocked');
  assert.equal(failures[0]?.retryable, false);
  assert.equal(backend.ackCount, 0);
  assert.equal(host.submitChat({ text: 'next question', questionOverride: false }).result, 'notReady');
  await host.shutdown();
});

test('post-send capacity refusal takes precedence over failed provider outcomes but not an issued terminal', async () => {
  const cases = [
    { name: 'provider', outcome: { kind: 'failed', code: 'providerError', retryable: true }, code: 'capacityBlocked', retryable: false, interrupt: false },
    { name: 'window', outcome: { kind: 'failed', code: 'contextExhausted', retryable: true }, code: 'capacityBlocked', retryable: false, interrupt: false },
    { name: 'completed', outcome: { kind: 'completed', text: 'answer' }, code: 'capacityBlocked', retryable: false, interrupt: false },
    { name: 'interrupted', outcome: { kind: 'failed', code: 'providerError', retryable: true }, code: 'interrupted', retryable: true, interrupt: true },
  ] as const;
  for (const scenario of cases) {
    const { host, backend, provider, events } = await fixture();
    const release = deferred<void>();
    let sentActions = 0;
    backend.sessions.bind = async () => {
      Object.assign(backend.status, { capacity: { ...backend.status.capacity, ordinary: { state: 'exhausted', reason: null, dimensions: ['freeSpace'] } } });
      throw new RuntimeCapacityError({ admitted: false, state: 'exhausted', dimensions: ['freeSpace'] }, 'ordinary');
    };
    provider.current.action = async request => {
      sentActions++;
      request.onSignal({ kind: 'compaction' });
      await release.promise;
      return scenario.outcome;
    };
    try {
      assert.equal(host.submitChat({ text: scenario.name, questionOverride: false }).result, 'admitted');
      await until(() => host.status.capacity.ordinary.state === 'exhausted');
      assert.equal(sentActions, 1);
      if (scenario.interrupt) { assert.equal(await host.interrupt(), 'interrupted'); }
      release.resolve();
      await until(() => !host.turnInProgress);
      const failures = events.filter(event => event.type === 'turn.failed');
      assert.equal(failures.length, 1, scenario.name);
      assert.equal(failures[0]?.code, scenario.code, scenario.name);
      assert.equal(failures[0]?.retryable, scenario.retryable, scenario.name);
      assert.equal(events.filter(event => event.type === 'turn.completed').length, 0, scenario.name);
      assert.equal(backend.ackCount, 0, scenario.name);
      assert.equal(host.submitChat({ text: 'next', questionOverride: false }).result, 'notReady', scenario.name);
    } finally { release.resolve(); await host.shutdown(); }
  }
});

test('a completed answer without durable acknowledgement preserves the opening counter', async () => {
  const { host, backend, events } = await fixture();
  backend.failAck = true;
  host.submitChat({ text: 'first', questionOverride: false });
  await until(() => !host.turnInProgress);
  assert.equal(events.filter(event => event.type === 'turn.completed').length, 1);
  assert.equal(backend.binding?.turnsCompleted, 0);
  assert.equal(backend.ackCount, 0);
  backend.failAck = false;
  host.submitChat({ text: 'second', questionOverride: false });
  await until(() => !host.turnInProgress);
  assert.equal(backend.binding?.turnsCompleted, 1);
  assert.equal(backend.ackCount, 1);
  await host.shutdown();
});

test('pre-send disclosure uses its actual candidate and current provider source ignores old instances', async () => {
  const { host, backend, provider } = await fixture();
  backend.fallback = true;
  const original = provider.current;
  host.passiveSignal(original.providerInstanceId, { kind: 'source', credentialSource: 'none' });
  assert.equal(host.status.provider.credentialSource, 'none');
  host.submitChat({ text: 'question', questionOverride: false });
  await until(() => !host.turnInProgress);
  assert.equal(backend.copied?.disclosureOnly, true);
  assert.equal(await host.startNewAgentSession(), 'started');
  host.passiveSignal(original.providerInstanceId, { kind: 'source', credentialSource: 'old-source' });
  assert.equal(host.status.provider.credentialSource, null);
  assert.equal(host.status.windowRecovery, null);
  await host.shutdown();
});

for (const stage of ['acquisition', 'sendFallback'] as const) {
  for (const outcome of ['success', 'contextExhausted'] as const) {
    test(`the ${stage} disclosure after a window failure is sent and preserves the ladder on ${outcome}`, async () => {
      const { host, backend, provider } = await fixture();
      provider.current.action = async () => ({ kind: 'failed', code: 'contextExhausted', retryable: true });
      assert.equal(host.submitChat({ text: 'question', questionOverride: false }).result, 'admitted');
      await until(() => !host.turnInProgress);
      backend.disclosureOnly = stage === 'acquisition';
      backend.fallback = stage === 'sendFallback';
      provider.current.action = async request => {
        assert.equal(request.contextBlock, '<companion-turn-context>disclosure</companion-turn-context>');
        return outcome === 'success' ? { kind: 'completed', text: 'Validation is pending.' } : { kind: 'failed', code: 'contextExhausted', retryable: true };
      };
      assert.equal(host.submitChat({ text: 'question', questionOverride: false }).result, 'admitted');
      await until(() => !host.turnInProgress);
      assert.equal(provider.current.requests.length, 2);
      assert.equal(backend.copied?.disclosureOnly, true);
      assert.equal(backend.copied?.candidate.shape, 1);
      assert.equal(backend.ackCount, 0);
      assert.equal(backend.binding?.turnsCompleted, 0);
      assert.equal(host.status.windowRecovery?.descendingFailures, outcome === 'success' ? 1 : 2);
      assert.equal(host.status.windowRecovery?.revalidationAvailable, true);
      backend.disclosureOnly = false; backend.fallback = false;
      provider.current.action = async () => ({ kind: 'completed', text: 'Current state is available.' });
      assert.equal(host.submitChat({ text: 'question', questionOverride: false }).result, 'admitted');
      await until(() => !host.turnInProgress);
      assert.equal(provider.current.requests.length, 3);
      assert.equal(backend.copied?.candidate.shape, 2);
      assert.equal(backend.ackCount, 1);
      assert.equal(host.status.windowRecovery?.descendingFailures, outcome === 'success' ? 1 : 2);
      await host.shutdown();
    });
  }
}

test('unavailable safety prevents any provider startup', async () => {
  const backend = new FakeBackend(); backend.unavailable = true;
  const provider = new FakeProvider();
  const phases: StartupPhase[] = [];
  const host = new SessionHost({ backend: backend.asRuntime(), provider, instructionsSha256: instructionHash, providerTerminated: async () => {}, verifyTools: async () => {}, closeTools: async () => {}, delay: async () => {} });
  assert.equal(await host.start(phase => phases.push(phase)), false);
  assert.deepEqual(phases, []);
  assert.equal(provider.calls.length, 0);
  assert.equal(host.submitChat({ text: 'question', questionOverride: false }).result, 'notReady');
  assert.equal(host.attach(() => {}).result, 'attached');
  await host.shutdown();
});

test('unresolved checked operation forbids provider start before any subprocess exists', async () => {
  const backend = new FakeBackend(); backend.safetyValue = { ...backend.safetyValue, pendingCheck: '5'.repeat(32) };
  const provider = new FakeProvider();
  const host = new SessionHost({ backend: backend.asRuntime(), provider, instructionsSha256: instructionHash, providerTerminated: async () => {}, verifyTools: async () => {}, closeTools: async () => {}, delay: async () => {} });
  assert.equal(await host.start(), false);
  assert.equal(provider.calls.length, 0);
  await host.shutdown();
});

test('a pending checked turn blocks later client operations without changing its provider', async () => {
  const { host, backend, provider, events } = await fixture();
  const session = provider.current;
  const binding = backend.binding;
  const indexed = backend.index;
  backend.acquire = async () => {
    backend.acquisitionCount += 1;
    backend.safetyValue = { ...backend.safetyValue, pendingCheck: '7'.repeat(32) };
    Object.assign(backend.status, { capacity: { ...backend.status.capacity, ordinary: { state: 'exhausted', reason: null, dimensions: ['freeSpace'] } },
      freshness: { ...backend.status.freshness, state: 'failed', class: 'journal', reason: 'settlementPending' },
      stateSafety: { state: 'recovering', correction: null },
    });
    host.statusChanged();
    throw new PendingStateCheckError();
  };
  assert.equal(host.submitChat({ text: 'original question', questionOverride: false }).result, 'admitted');
  await until(() => !host.turnInProgress);
  const statusAt = events.findIndex(event => event.type === 'status.changed' && event.status.stateSafety.state === 'recovering');
  const failedAt = events.findIndex(event => event.type === 'turn.failed');
  assert.ok(statusAt >= 0 && failedAt > statusAt);
  const failure = events[failedAt];
  assert.ok(failure?.type === 'turn.failed');
  assert.equal(failure.code, 'stateInvalidated');
  assert.equal(failure.retryable, false);
  assert.equal(host.status.capacity.ordinary.state, 'exhausted');
  assert.equal(events.filter(event => event.type === 'turn.failed').length, 1);
  assert.equal(provider.current.requests.length, 0);
  assert.equal(backend.ackCount, 0);
  assert.deepEqual(host.submitChat({ text: 'another question', questionOverride: false }), { result: 'notReady' });
  assert.deepEqual(host.submitChat({ text: '', questionOverride: false }), { result: 'invalidInput' });
  assert.equal(backend.acquisitionCount, 1);
  assert.equal(await host.startNewAgentSession(), 'providerUnavailable');
  assert.equal(await host.resumeAgentSession(session.providerSessionId), 'stateInvalidated');
  assert.equal(provider.calls.length, 1);
  assert.equal(session.closed, false);
  assert.deepEqual(backend.binding, binding);
  assert.deepEqual(backend.index, indexed);
  host.detach();
  const attached = host.attach(event => events.push(event));
  assert.equal(attached.result, 'attached');
  if (attached.result !== 'attached') { assert.fail(); }
  assert.equal(attached.snapshot.status.stateSafety.state, 'recovering');
  assert.equal(await host.interrupt(), 'noTurnInProgress');
  assert.equal(host.answerDialog({ dialogId: 'ended', cancelled: true }), 'unknownDialog');
  session.exit('subprocessExited');
  await until(() => host.status.provider.state === 'failed');
  assert.equal(provider.calls.length, 1);
  assert.equal(events.filter(event => event.type === 'turn.failed').length, 1);
  assert.equal(events.some(event => event.type === 'notice' && event.code === 'sessionReconnected'), false);
  assert.deepEqual(host.submitChat({ text: 'after exit', questionOverride: false }), { result: 'notReady' });
  await host.shutdown();
});

test('send-time relevance replaces the unsent baseline even when candidate bytes stay equal', async () => {
  const { host, backend, provider } = await fixture();
  let relevance = recoveryFingerprint('preview-content');
  const preview = backend.preview.bind(backend);
  backend.preview = async (...args) => ({ ...await preview(...args), relevanceFingerprint: relevance });
  const copy = backend.copyForSend.bind(backend);
  backend.copyForSend = async (...args) => {
    const context = await copy(...args);
    relevance = recoveryFingerprint('actual-send-content');
    return { ...context, relevanceFingerprint: relevance };
  };
  provider.current.action = async () => ({ kind: 'failed', code: 'contextExhausted', retryable: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    assert.equal(host.submitChat({ text: 'same question', questionOverride: false }).result, 'admitted');
    await until(() => !host.turnInProgress);
  }
  assert.equal(provider.current.requests.length, 2);
  assert.equal(backend.acquisitionCount, 2);
  assert.equal(backend.ackCount, 0);
  assert.equal(host.status.windowRecovery?.descendingFailures, 2);
  assert.equal(host.status.windowRecovery?.revalidationAvailable, true);
  await host.shutdown();
});

test('the retryability inspection after a window failure does not decide the next submission shape', async () => {
  const { host, backend, provider } = await fixture();
  const preview = backend.preview.bind(backend);
  let previews = 0;
  backend.preview = async (...args) => {
    const result = await preview(...args);
    previews += 1;
    return previews === 2 ? { ...result, preview: { candidates: result.preview.candidates.filter(candidate => candidate.shape !== 2) } } : result;
  };
  provider.current.action = async () => ({ kind: 'failed', code: 'contextExhausted', retryable: true });
  assert.equal(host.submitChat({ text: 'same question', questionOverride: false }).result, 'admitted');
  await until(() => !host.turnInProgress);
  assert.equal(previews, 2);
  assert.equal(host.status.windowRecovery?.state, 'ready');
  provider.current.action = async () => ({ kind: 'completed', text: 'Smaller context fits.' });
  assert.equal(host.submitChat({ text: 'same question', questionOverride: false }).result, 'admitted');
  await until(() => !host.turnInProgress);
  assert.equal(provider.current.requests.length, 2);
  assert.equal(backend.copied?.candidate.shape, 2);
  assert.equal(host.status.windowRecovery?.descendingFailures, 1);
  await host.shutdown();
});

for (const stage of ['copy', 'enqueue'] as const) {
  test(`compaction during send-time ${stage} prevents a state-omitting enqueue`, async () => {
    const { host, backend, provider, events } = await fixture();
    assert.equal(host.submitChat({ text: 'opening', questionOverride: false }).result, 'admitted');
    await until(() => !host.turnInProgress);
    assert.equal(backend.binding?.needsState, false);

    const preview = backend.preview.bind(backend);
    backend.preview = async (...args) => {
      const result = await preview(...args);
      return { ...result, preview: { candidates: [{ ...result.preview.candidates[0]!, eventCount: 0, stateIncluded: false }] } };
    };
    const entered = deferred<void>();
    const release = deferred<void>();
    if (stage === 'copy') {
      const copy = backend.copyForSend.bind(backend);
      backend.copyForSend = async (...args) => {
        const result = await copy(...args);
        entered.resolve();
        await release.promise;

        return result;
      };
    } else {
      provider.current.afterPrepare = async () => {
        provider.current.requests.at(-1)!.onSignal({ kind: 'compaction' });
        await until(() => backend.binding?.needsState === true);
      };
    }
    let delivered = 0;
    provider.current.action = async () => { delivered += 1; return { kind: 'completed', text: 'unsafe answer' }; };
    assert.equal(host.submitChat({ text: 'next', questionOverride: false }).result, 'admitted');
    if (stage === 'copy') {
      await entered.promise;
      provider.current.requests.at(-1)!.onSignal({ kind: 'compaction' });
      await until(() => backend.binding?.needsState === true);
      release.resolve();
    }
    await until(() => !host.turnInProgress);
    assert.equal(delivered, 0);
    assert.equal(backend.ackCount, 1);
    assert.equal(backend.binding?.needsState, true);
    assert.equal(events.filter(event => event.type === 'turn.failed').at(-1)?.code, 'providerError');
    await host.shutdown();
  });
}

for (const { name, exhausted, failure, code, retryable } of [
  { name: 'a plain failure with the helper serving', exhausted: false, failure: () => new Error('acquisition failed'), code: 'providerError', retryable: true },
  { name: 'a plain failure with the helper exhausted', exhausted: true, failure: () => new Error('acquisition failed'), code: 'nativeHelperUnavailable', retryable: false },
  { name: 'a capacity refusal with the helper exhausted', exhausted: true,
    failure: () => new RuntimeCapacityError({ admitted: false, state: 'unavailable', dimensions: ['helperUnavailable'] }, 'ordinary'), code: 'nativeHelperUnavailable', retryable: false },
  { name: 'a pending state check with the helper exhausted', exhausted: true, failure: () => new PendingStateCheckError(), code: 'stateInvalidated', retryable: false },
] as const) {
  test(`a turn that fails before send on ${name} fails with ${code}`, async () => {
    // Arrange
    const { host, backend, provider, events } = await fixture();
    // The helper exhausts as the acquisition fails, so the classification must read its state at failure time.
    backend.acquire = async () => { backend.acquisitionCount += 1; backend.supervisor.nativeHelper.exhausted = exhausted; throw failure(); };

    // Act
    assert.equal(host.submitChat({ text: 'question', questionOverride: false }).result, 'admitted');
    await until(() => !host.turnInProgress);

    // Assert
    const failed = events.filter(event => event.type === 'turn.failed');
    assert.deepEqual(failed.map(event => [event.code, event.retryable]), [[code, retryable]]);
    assert.equal(provider.current.requests.length, 0);
    await host.shutdown();
  });
}

test('an interrupt during acquisition still ends a turn as interrupted when the exhausted helper then fails it', async () => {
  // Arrange
  const { host, backend, events } = await fixture();
  backend.supervisor.nativeHelper.exhausted = true;
  let failAcquisition: (error: Error) => void = () => {};
  backend.acquireWait = new Promise<void>((_, reject) => { failAcquisition = reject; });
  assert.equal(host.submitChat({ text: 'question', questionOverride: false }).result, 'admitted');
  await until(() => backend.acquisitionCount === 1);

  // Act
  assert.equal(await host.interrupt(), 'interrupted');
  failAcquisition(new Error('The native helper service can no longer serve.'));
  await until(() => !host.turnInProgress);

  // Assert
  assert.deepEqual(events.filter(event => event.type === 'turn.failed').map(event => event.code), ['interrupted']);
  await host.shutdown();
});

for (const { exhausted, code, retryable } of [
  { exhausted: false, code: 'providerError', retryable: true },
  { exhausted: true, code: 'nativeHelperUnavailable', retryable: false },
] as const) {
  test(`a send-time copy failure the provider relays as providerError fails with ${code} when the helper ${exhausted ? 'is exhausted' : 'serves'}`, async () => {
    // Arrange: a session that turns a throwing send gate into a providerError outcome, as ClaudeSession does.
    const { host, backend, provider, events } = await fixture();
    backend.copyForSend = async () => { backend.supervisor.nativeHelper.exhausted = exhausted; throw new Error('The native helper service can no longer serve.'); };
    provider.current.sendTurn = async request => {
      try { await request.beforeSend(request.contextBlock); }
      catch { return { kind: 'failed', code: 'providerError', retryable: true }; }
      throw new Error('The send gate unexpectedly passed.');
    };

    // Act
    assert.equal(host.submitChat({ text: 'question', questionOverride: false }).result, 'admitted');
    await until(() => !host.turnInProgress);

    // Assert
    assert.deepEqual(events.filter(event => event.type === 'turn.failed').map(event => [event.code, event.retryable]), [[code, retryable]]);
    await host.shutdown();
  });
}

for (const { exhausted, code, retryable } of [
  { exhausted: false, code: 'providerError', retryable: true },
  { exhausted: true, code: 'nativeHelperUnavailable', retryable: false },
] as const) {
  test(`a provider's providerError after a send fails with ${code} when the helper ${exhausted ? 'is exhausted' : 'serves'}`, async () => {
    // Arrange: a session that sends the turn and then reports a generic failure, as ClaudeSession can after onSent.
    const { host, backend, provider, events } = await fixture();
    provider.current.sendTurn = async request => {
      await request.beforeSend(request.contextBlock);
      request.beforeEnqueue();
      request.onSent();
      backend.supervisor.nativeHelper.exhausted = exhausted;
      return { kind: 'failed', code: 'providerError', retryable: true };
    };

    // Act
    assert.equal(host.submitChat({ text: 'question', questionOverride: false }).result, 'admitted');
    await until(() => !host.turnInProgress);

    // Assert
    assert.deepEqual(events.filter(event => event.type === 'turn.failed').map(event => [event.code, event.retryable]), [[code, retryable]]);
    await host.shutdown();
  });

  test(`a provider's own unsent providerError fails with ${code} when the helper ${exhausted ? 'is exhausted' : 'serves'}`, async () => {
    // Arrange: a session that refuses the turn before its send gate, as ClaudeSession does for a rejected override setup call.
    const { host, backend, provider, events } = await fixture();
    provider.current.sendTurn = async () => { backend.supervisor.nativeHelper.exhausted = exhausted; return { kind: 'failed', code: 'providerError', retryable: true }; };

    // Act
    assert.equal(host.submitChat({ text: 'question', questionOverride: false }).result, 'admitted');
    await until(() => !host.turnInProgress);

    // Assert
    assert.deepEqual(events.filter(event => event.type === 'turn.failed').map(event => [event.code, event.retryable]), [[code, retryable]]);
    await host.shutdown();
  });
}

test('a required capacity refusal is reported after status and blocks later input without changing the provider session', async () => {
  const { host, backend, provider, events } = await fixture();
  const prior = provider.current;
  backend.acquire = async () => {
    backend.acquisitionCount += 1;
    Object.assign(backend.status, { capacity: { ...backend.status.capacity, ordinary: { state: 'unavailable', reason: 'scopeAuthority', dimensions: [] } } });
    throw new RuntimeCapacityError({ admitted: false, state: 'unavailable', dimensions: ['scopeAuthority'] }, 'ordinary');
  };
  assert.equal(host.submitChat({ text: 'question', questionOverride: false }).result, 'admitted');
  await until(() => !host.turnInProgress);
  const statusAt = events.findIndex(event => event.type === 'status.changed' && event.status.capacity.ordinary.state === 'unavailable');
  const failedAt = events.findIndex(event => event.type === 'turn.failed');
  assert.ok(statusAt >= 0 && failedAt > statusAt);
  const failure = events[failedAt];
  assert.ok(failure?.type === 'turn.failed');
  assert.equal(failure.code, 'capacityBlocked');
  assert.equal(failure.retryable, false);
  assert.equal(provider.current.requests.length, 0);
  assert.equal(backend.ackCount, 0);
  assert.deepEqual(host.submitChat({ text: 'again', questionOverride: false }), { result: 'notReady' });
  assert.equal(backend.acquisitionCount, 1);
  assert.equal(await host.startNewAgentSession(), 'started');
  assert.equal(host.status.capacity.ordinary.state, 'unavailable');
  assert.deepEqual(host.submitChat({ text: 'after new', questionOverride: false }), { result: 'notReady' });
  assert.equal(prior.closed, true);
  assert.equal(events.filter(event => event.type === 'turn.failed').length, 1);
  await host.shutdown();
});

test('an optional sent-mark capacity failure may complete one admitted turn but blocks later input', async () => {
  const { host, backend, provider, events } = await fixture();
  backend.markSent = async () => {
    backend.events.push('markSent');
    Object.assign(backend.status, { capacity: { ...backend.status.capacity, ordinary: { state: 'exhausted', reason: null, dimensions: ['freeSpace'] } } });
    host.statusChanged();
    return false;
  };
  assert.equal(host.submitChat({ text: 'one send', questionOverride: false }).result, 'admitted');
  await until(() => !host.turnInProgress);
  assert.equal(provider.current.requests.length, 1);
  assert.equal(backend.ackCount, 1);
  assert.equal(events.filter(event => event.type === 'turn.completed').length, 1);
  assert.equal(events.filter(event => event.type === 'turn.failed').length, 0);
  assert.deepEqual(host.submitChat({ text: 'later', questionOverride: false }), { result: 'notReady' });
  assert.equal(backend.acquisitionCount, 1);
  await host.shutdown();
});
