import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';

import { openBackend } from '../../src/backend/index.ts';
import type { ProviderOutcome } from '../../src/provider.ts';
import { openPlaySessions } from '../../src/play-session/open.ts';
import { SessionHost } from '../../src/session-host.ts';
import type { HostEvent } from '../../src/session-host-contract.ts';
import { FakeProvider, instructionHash } from '../client/support.ts';
import { testChildEnvironment } from './contained-environment.ts';
import { testNativeImages } from './native-helper.ts';

let chats = 0;
/** Every chat is a new runtime process, so its provider names sessions that no earlier chat used. */
class ChatProvider extends FakeProvider {
  private readonly chat = ++chats;
  protected override freshSessionId(ordinal: number): string { return `chat-${this.chat}-session-${ordinal}`; }
}

export interface DeliveredEvent { readonly type: string; readonly redelivery: boolean; readonly baselineReset: boolean; readonly unseenBaseline?: boolean }

/** The members of a delivered context block that the tests of a notice read. */
export interface DeliveredBlock {
  readonly possibleMissedChanges?: boolean;
  readonly events: readonly DeliveredEvent[];
  readonly state: { readonly extra: { readonly case: { readonly clues: number } } } | null;
}

export interface Chat {
  readonly host: SessionHost;
  /** The provider's id of the session that the chat is bound to. */
  readonly sessionId: string;
  /** Runs one turn that ends with the outcome, and returns the context block that the provider received. */
  turn(outcome: ProviderOutcome): Promise<DeliveredBlock>;
  /** Resumes an earlier session by name, as `/resume` does. */
  resume(sessionId: string): Promise<void>;
  /** Ends the provider process of the bound session, and waits until the runtime has reattached the session. */
  reconnect(): Promise<void>;
}

/**
 * Waits for work that the host does after the event that a test observed. The deadline only ends a chat that hangs, so it
 * leaves room for the processes that a turn starts on a busy computer.
 */
async function settled(condition: () => boolean): Promise<void> {
  const deadline = performance.now() + 60_000;
  while (performance.now() < deadline) { if (condition()) { return; } await delay(10); }
  assert.fail('The chat did not settle.');
}

/** Opens a chat on the root with a fake provider over the real coordinator, runs the action and closes the chat. */
export async function withChat<T>(root: string, action: (chat: Chat) => Promise<T>): Promise<T> {
  const backend = await openBackend({ childEnvironment: testChildEnvironment(), nativeImages: await testNativeImages(), companionRoot: root });
  let host: SessionHost | null = null;
  try {
    assert.equal((await backend.startup({ kind: 'chat' })).notOwner, false);
    let outcome: ProviderOutcome | null = null;
    let delivered: DeliveredBlock | null = null;
    const provider = new ChatProvider();
    provider.configure = session => {
      session.action = async request => {
        delivered = JSON.parse(request.contextBlock.slice('<companion-turn-context>'.length, -'</companion-turn-context>'.length)) as DeliveredBlock;
        assert.ok(outcome);

        return outcome;
      };
    };
    const playSessions = await openPlaySessions(backend, () => host?.playSessionChanged());
    const opened = host = new SessionHost({ backend, provider, playSessions, instructionsSha256: instructionHash, providerTerminated: async () => backend.supervisor.verifyQuiescent('provider'),
      verifyTools: async () => backend.supervisor.verifyQuiescent('provider'), closeTools: async () => {}, delay: async () => {} });
    assert.equal(await opened.start(), true);
    const events: HostEvent[] = [];
    opened.attach(event => { events.push(event); });

    return await action({
      host: opened,
      get sessionId() { return provider.current.providerSessionId; },
      turn: async next => {
        outcome = next;
        delivered = null;
        events.length = 0;
        await settled(() => opened.submitChat({ text: 'What changed?', questionOverride: false }).result === 'admitted');
        // The acknowledgement follows the terminal event and ends the turn.
        await settled(() => !opened.turnInProgress);
        assert.deepEqual(events.map(event => event.type).filter(type => type === 'turn.completed' || type === 'turn.failed'), [next.kind === 'completed' ? 'turn.completed' : 'turn.failed']);
        assert.ok(delivered);

        return delivered;
      },
      resume: async sessionId => {
        assert.equal(await opened.resumeAgentSession(sessionId), 'resumed');
        assert.equal(provider.calls.at(-1), sessionId);
      },
      reconnect: async () => {
        const { providerSessionId } = provider.current;
        provider.current.exit('subprocessExited');
        await settled(() => events.some(event => event.type === 'notice' && event.code === 'sessionReconnected'));
        assert.equal(provider.calls.at(-1), providerSessionId);
      },
    });
  } finally {
    if (host !== null) { await host.shutdown(); } else { await backend.shutdown(true); }
  }
}
