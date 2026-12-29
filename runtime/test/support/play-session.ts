import type { Conversation, GameProcess, PlaySessionDocument } from '../../src/play-session/records.ts';
import { PlaySessionTracker, type PlaySessionStorage } from '../../src/play-session/tracker.ts';
import type { StoredDocument } from '../../src/storage.ts';

export const gameProcess = (pid: number, created = 100 + pid): GameProcess => ({ pid, created: String(created) });
/** An identity that a test can recognise by its number. */
export const identity = (number: number): string => String(number).padStart(32, '0');
/** A time that a test can recognise by its second. */
export const at = (second: number): string => `2026-12-29T12:00:${String(second).padStart(2, '0')}.0000000Z`;

/** Keeps the document in memory. A test can refuse a write before or after it replaces the document, and can make the document unreadable. */
export class MemoryPlaySessions implements PlaySessionStorage {
  document: PlaySessionDocument | null = null;
  damaged = false;
  unreadable = false;
  refuseWrites: 'never' | 'once' | 'before' | 'after' = 'never';
  writes = 0;
  private revision = 0;

  async read(): Promise<StoredDocument<PlaySessionDocument>> {
    if (this.unreadable) { throw new Error('The document cannot be read.'); }
    if (this.damaged) { return { status: 'invalid', sha256: null }; }

    return this.document === null ? { status: 'absent' } : { status: 'valid', value: this.document, sha256: this.sha256() };
  }

  async write(document: PlaySessionDocument, expectedSha256: string | null): Promise<string> {
    if (this.refuseWrites === 'once') { this.refuseWrites = 'never'; throw new Error('The write was refused once.'); }
    if (this.refuseWrites === 'before') { throw new Error('The write was refused.'); }
    if (expectedSha256 !== (this.document === null ? null : this.sha256())) { throw new Error('The document changed.'); }
    this.document = structuredClone(document);
    this.revision += 1;
    this.writes += 1;
    if (this.refuseWrites === 'after') { throw new Error('The write failed after it replaced the document.'); }

    return this.sha256();
  }

  private sha256(): string { return String(this.revision).padStart(64, '0'); }
}

/** A game whose processes the test sets, and a tracker that follows it with countable identities and times. */
export class StandInGame {
  readonly storage: MemoryPlaySessions;
  processes: readonly GameProcess[] = [];
  /** Makes a check fail. */
  failure: Error | null = null;
  /** Holds a check until the promise settles. */
  wait: Promise<void> | null = null;
  checks = 0;
  changes = 0;
  onChanged: () => void = () => {};
  readonly tracker: PlaySessionTracker;
  private static minted = 0;
  private second = 0;

  constructor(storage = new MemoryPlaySessions(), intervalMs = 3_600_000) {
    this.storage = storage;
    this.tracker = new PlaySessionTracker({ storage, intervalMs, now: () => at(this.second++ % 60), mint: () => identity(++StandInGame.minted),
      onChanged: () => { this.changes += 1; this.onChanged(); },
      listProcesses: async () => {
        this.checks += 1;
        const { processes, failure } = this;
        await this.wait;
        if (failure !== null) { throw failure; }

        return processes;
      } });
  }

  /** Asks a question in the conversation, as the host does. */
  async asks(conversation: Conversation): Promise<void> { await this.tracker.ask(() => conversation); }

  /** Lets the game run as the process, or run no more, and lets the tracker notice it. */
  async becomes(...processes: readonly GameProcess[]): Promise<void> {
    this.processes = processes;
    await this.tracker.check();
  }
}
