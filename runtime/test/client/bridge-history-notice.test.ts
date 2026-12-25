import assert from 'node:assert/strict';
import test from 'node:test';

import { openBackend } from '../../src/backend/index.ts';
import type { RuntimeBackend } from '../../src/backend/api.ts';
import type { ProviderOutcome } from '../../src/provider.ts';
import { SessionHost } from '../../src/session-host.ts';
import type { HostEvent } from '../../src/session-host-contract.ts';
import { companionFixture } from '../support/companion.ts';
import { testChildEnvironment } from '../support/contained-environment.ts';
import { testNativeImages } from '../support/native-helper.ts';
import { runCore, writeStubSave } from '../support/stub-adapter.ts';
import { FakeProvider, instructionHash } from './support.ts';

let chats = 0;
/** Every chat in this file is a new runtime process, so its provider names sessions that no earlier chat used. */
class ChatProvider extends FakeProvider {
  private readonly chat = ++chats;
  protected override freshSessionId(ordinal: number): string { return `chat-${this.chat}-session-${ordinal}`; }
}

interface DeliveredEvent { readonly type: string; readonly redelivery: boolean; readonly baselineReset: boolean; readonly unseenBaseline?: boolean }

/** Opens a chat on the root, runs one turn that ends with the action, closes the chat and returns the events the turn carried. */
async function chatTurn(root: string, action: ProviderOutcome, terminal: HostEvent['type'] = 'turn.completed'): Promise<readonly DeliveredEvent[]> {
  const backend = await openBackend({ childEnvironment: testChildEnvironment(), nativeImages: await testNativeImages(), companionRoot: root });
  let host: SessionHost | null = null;
  try {
    assert.equal((await backend.startup({ kind: 'chat' })).notOwner, false);
    let delivered: readonly DeliveredEvent[] | null = null;
    const provider = new ChatProvider();
    provider.configure = session => {
      session.action = async request => {
        const block = request.contextBlock.slice('<companion-turn-context>'.length, -'</companion-turn-context>'.length);
        delivered = (JSON.parse(block) as { events: readonly DeliveredEvent[] }).events;

        return action;
      };
    };
    host = new SessionHost({ backend, provider, instructionsSha256: instructionHash, providerTerminated: async () => backend.supervisor.verifyQuiescent('provider'),
      verifyTools: async () => backend.supervisor.verifyQuiescent('provider'), closeTools: async () => {}, delay: async () => {} });
    assert.equal(await host.start(), true);
    const ended = new Promise<HostEvent>(resolve => { host!.attach(event => { if (event.type === 'turn.completed' || event.type === 'turn.failed') { resolve(event); } }); });
    assert.equal(host.submitChat({ text: 'What changed?', questionOverride: false }).result, 'admitted');
    assert.equal((await ended).type, terminal);
    assert.ok(delivered);

    return delivered;
  } finally {
    if (host !== null) { await host.shutdown(); } else { await backend.shutdown(true); }
  }
}

async function handOver(root: string, owner: 'bridge' | 'runtime'): Promise<void> {
  const backend: RuntimeBackend = await openBackend({ childEnvironment: testChildEnvironment(), nativeImages: await testNativeImages(), companionRoot: root });
  try {
    const switched = await backend.startup({ kind: 'consumer', owner, abandonUndelivered: false });
    assert.equal(switched.consumerResult?.success, true, JSON.stringify(switched.consumerResult));
  } finally { await backend.shutdown(true); }
}

/** Lets a bridge session consume the present state between two runtime turns. */
async function bridgeInterval(root: string): Promise<void> {
  await handOver(root, 'bridge');
  await runCore(root, 'turn-context');
  await handOver(root, 'runtime');
}

const marks = (events: readonly DeliveredEvent[]) => events.map(({ type, redelivery, unseenBaseline }) => ({ type, redelivery, unseenBaseline }));

test('an event that follows changes only the bridge consumed is marked until a turn acknowledges it', { timeout: 3000000 }, async () => {
  const fixture = await companionFixture('runtime-owned-empty');
  const { root } = fixture;
  const answered: ProviderOutcome = { kind: 'completed', text: 'Fixture answer.' };
  try {
    // Arrange: one acknowledged turn, so the journal holds the state the core consumed last.
    await chatTurn(root, answered);

    // Act and assert: a save that only the runtime consumed is never marked.
    await writeStubSave(root, 'b', 4, 2);
    assert.deepEqual(marks(await chatTurn(root, answered)), [{ type: 'state.consumed', redelivery: false, unseenBaseline: undefined }]);

    // The bridge consumed the newest save, so the runtime gets a snapshot with an empty diff. A failed turn and a restart keep the mark.
    await writeStubSave(root, 'c', 3, 3);
    await bridgeInterval(root);
    const failed = await chatTurn(root, { kind: 'failed', code: 'providerError', retryable: true }, 'turn.failed');
    assert.deepEqual(marks(failed), [{ type: 'state.snapshot', redelivery: false, unseenBaseline: true }]);
    assert.deepEqual(marks(await chatTurn(root, answered)), [{ type: 'state.snapshot', redelivery: true, unseenBaseline: true }]);

    // The bridge consumed one save and the runtime the next, so the runtime's diff starts from a state it never held.
    await writeStubSave(root, 'd', 2, 4);
    await bridgeInterval(root);
    await writeStubSave(root, 'e', 1, 5);
    const consumed = await chatTurn(root, answered);
    assert.deepEqual(marks(consumed), [{ type: 'state.consumed', redelivery: false, unseenBaseline: true }]);
    assert.equal(consumed[0]!.baselineReset, false);

    // A hand-over in which the bridge consumed nothing new leaves no mark behind.
    await bridgeInterval(root);
    assert.deepEqual(await chatTurn(root, answered), []);
  } finally { await fixture.close(); }
});
