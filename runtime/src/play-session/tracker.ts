// Follows the game process and keeps the saved play sessions of one chat up to date.
import { isDeepStrictEqual } from 'node:util';

import { newIdentity } from '../identity.ts';
import { utcNow } from '../json.ts';
import { SerialQueue } from '../serial.ts';
import type { StoredDocument } from '../storage.ts';
import { GameManifestError } from './game-process.ts';
import { applyCheck, applySignOff, assignConversation, newPlaySessions, observeGame, sameConversation, sameProcess, type CheckContext, type Conversation, type ConversationPlaySession, type GameObservation,
  type GameProcess, type PlaySessionDocument } from './records.ts';

export const checkIntervalMs = 5_000;

export type PlaySessionFault = 'manifestMissing' | 'manifestInvalid' | 'checkFailed' | 'severalProcesses' | 'documentDamaged' | 'documentUnavailable';
export interface PlaySessionStatus {
  readonly playSessionId: string | null;
  readonly startedAt: string | null;
  readonly fault: PlaySessionFault | null;
}
export type EndPlaySessionResult = 'ended' | 'noneActive' | 'notSaved';

export interface PlaySessionStorage {
  read(): Promise<StoredDocument<PlaySessionDocument>>;
  write(document: PlaySessionDocument, expectedSha256: string | null): Promise<string>;
}
export interface PlaySessionTrackerOptions {
  readonly storage: PlaySessionStorage;
  /** Lists the running processes of the game, or throws when the check is not possible. */
  readonly listProcesses: () => Promise<readonly GameProcess[]>;
  /** Reports a changed status or a play session that started, after the change is saved. */
  readonly onChanged: () => void;
  readonly intervalMs?: number;
  readonly now?: () => string;
  readonly mint?: () => string;
}

class DamagedDocumentError extends Error { override readonly name = 'DamagedDocumentError'; }
/** An earlier conversation, with the time at which it began. */
export interface ReopenedConversation extends Conversation { readonly createdAt: string }
/** A question, from its check until the tracker knows both its play session and its conversation. */
export interface AskedQuestion {
  playSessionId: string | null;
  /** The process on which the play session of the question still depends, or null when the play session is decided. */
  undecidedProcess: GameProcess | null;
  /** The play session started at a later check than the one at the question. */
  startedLater: boolean;
  conversation: Conversation | null;
}
interface Loaded { readonly document: PlaySessionDocument; readonly sha256: string | null }

const processOf = (observation: GameObservation): GameProcess | null => observation.kind === 'running' ? observation.process : null;

export class PlaySessionTracker {
  private readonly options: PlaySessionTrackerOptions;
  private readonly now: () => string;
  private readonly mint: () => string;
  private readonly queue = new SerialQueue();
  private loaded: Loaded | null = null;
  /** The play sessions of conversations that no write has saved yet, oldest first. They count as saved for every decision. */
  private unsaved: readonly ConversationPlaySession[] = [];
  /** The conversations that the player reopened in this chat. */
  private readonly reopened: ReopenedConversation[] = [];
  /**
   * When this chat last saw each process run. A failed check says nothing about a process, so it keeps every entry. An
   * earlier process stays until the end of its play session is saved.
   */
  private sightings: readonly { readonly process: GameProcess; readonly at: string }[] = [];
  /** What the latest check found, or null when it failed. */
  private observation: GameObservation | null = null;
  private undecided: AskedQuestion[] = [];
  /** The player asked a question whose check failed or could not be saved, so the next check counts as the check of that question. */
  private questionWaits = false;
  /** The game processes whose play sessions the player ended although the ends could not be saved. Every check tries those ends again. */
  private owedSignOffs: readonly GameProcess[] = [];
  /** What the latest successful check found, when it changed the state but the change could not be saved. The saved play session is then no longer the current one. */
  private unsavedObservation: GameObservation | null = null;
  private checkFault: PlaySessionFault | null = null;
  private storageFault: PlaySessionFault | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private reported = '';

  constructor(options: PlaySessionTrackerOptions) {
    this.options = options;
    this.now = options.now ?? utcNow;
    this.mint = options.mint ?? newIdentity;
  }

  get status(): PlaySessionStatus {
    const state = this.loaded?.document.state;
    const active = state?.kind === 'active' ? state : null;

    return { playSessionId: active?.playSessionId ?? null, startedAt: active?.startedAt ?? null, fault: this.checkFault ?? this.storageFault };
  }

  /** Runs the first check of a chat, and then one check in every interval until `stop`. */
  async start(): Promise<void> {
    this.running = true;
    await this.check();
    this.scheduleCheck();
  }

  /** Ends the interval checks and waits for the work in progress. It ends no play session. */
  async stop(): Promise<void> {
    this.running = false;
    if (this.timer !== null) { clearTimeout(this.timer); this.timer = null; }
    await this.queue.idle();
  }

  // The next interval starts when a check has finished, so checks never pile up.
  private scheduleCheck(): void {
    if (!this.running) { return; }
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.check().finally(() => this.scheduleCheck());
    }, this.options.intervalMs ?? checkIntervalMs);
    this.timer.unref();
  }

  /** Applies one check. It never throws, because the chat goes on whatever the check finds. */
  check(): Promise<void> {
    return this.queue.run(async () => {
      await this.applyObservation(false);
      this.report();
    });
  }

  /**
   * Applies the check at a question, and records its conversation before any other check can run. If the open conversation
   * must give way to a fresh one, `openConversation` returns null, and the caller names the fresh one with `assign`.
   */
  ask(openConversation: () => Conversation | null): Promise<AskedQuestion> {
    return this.queue.run(async () => {
      await this.applyObservation(true);
      const { playSessionId, process } = this.currentPlaySession();
      const question: AskedQuestion = { playSessionId, undecidedProcess: process, startedLater: false, conversation: null };
      if (process !== null) { this.undecided.push(question); }
      this.report();
      const conversation = openConversation();
      if (conversation !== null) { await this.recordIn(conversation, question); }

      return question;
    });
  }

  /** The play session of a question at this moment, with the process on which it depends when the runtime cannot tell yet. */
  private currentPlaySession(): { readonly playSessionId: string | null; readonly process: GameProcess | null } {
    if (this.unsavedObservation !== null) { return { playSessionId: null, process: processOf(this.unsavedObservation) }; }
    const { playSessionId } = this.status;
    const state = this.loaded?.document.state;
    if (this.observation === null && state !== undefined && state.kind !== 'none') { return { playSessionId: this.owesSignOff(state.process) ? null : playSessionId, process: state.process }; }

    return { playSessionId, process: null };
  }

  /**
   * Ends the active play session at the player's request, after a check that may already have ended it. An end that could not
   * be saved is owed from then on.
   */
  signOff(): Promise<EndPlaySessionResult> {
    return this.queue.run(async () => {
      // A sign-off comes after the question that waits, so that question must not start a play session any more.
      this.questionWaits = false;
      const owed = this.owedSignOffs.length > 0;
      await this.applyObservation(false);
      const loaded = await this.load();
      let result: EndPlaySessionResult = 'notSaved';
      if (this.unsavedObservation !== null) {
        // The saved state is not the current one. A play session that has yet to start for the running process ends right after it.
        const process = processOf(this.unsavedObservation);
        if (process !== null) { this.oweSignOff(process); }
      } else if (loaded !== null) {
        const { state } = loaded.document;
        const next = applySignOff(loaded.document, this.context(loaded.document));
        if (state.kind !== 'active') { result = owed ? 'ended' : 'noneActive'; }
        else if (await this.save(loaded, next)) { result = 'ended'; }
        else { this.oweSignOff(state.process); }
      }
      this.report();

      return result;
    });
  }

  /** Records in which conversation the player asks the question. */
  assign(conversation: Conversation, question: AskedQuestion): Promise<void> {
    return this.queue.run(() => this.recordIn(conversation, question));
  }

  private async recordIn({ providerId, providerSessionId }: Conversation, question: AskedQuestion): Promise<void> {
    question.conversation = { providerId, providerSessionId };
    await this.record(question);
    this.report();
  }

  /**
   * Decides the waiting questions after a check whose result is saved. A process that still runs ran at the question too.
   * If it is gone, nobody can tell whether it still ran at the question, so the question belongs to no play session.
   */
  private async decide(observation: GameObservation, { state }: PlaySessionDocument): Promise<void> {
    const questions = this.undecided;
    this.undecided = [];
    for (const question of questions) {
      const ran = observation.kind === 'running' && sameProcess(observation.process, question.undecidedProcess!);
      question.undecidedProcess = null;
      if (!ran) { question.playSessionId = null; }
      else if (question.playSessionId === null && state.kind === 'active') { question.playSessionId = state.playSessionId; question.startedLater = true; }
      await this.record(question);
    }
  }

  /**
   * Saves the play session of a question's conversation once both are known. A question outside a play session leaves an
   * earlier record as it is, and it also leaves a reopened conversation without a record unknown. A conversation of an
   * earlier play session also keeps its record when the new play session started only after the question, so that a fresh
   * conversation replaces it.
   */
  private async record({ conversation, playSessionId, undecidedProcess, startedLater }: AskedQuestion): Promise<void> {
    if (conversation === null || undecidedProcess !== null) { return; }
    if (playSessionId === null ? this.recorded(conversation) !== undefined || this.lacksRecord(conversation) : startedLater && this.belongsToEarlier(conversation)) { return; }
    this.unsaved = [...this.unsaved.filter(item => !sameConversation(item, conversation)), { ...conversation, playSessionId }];
    if (this.loaded !== null) { await this.save(this.loaded, this.loaded.document); }
  }

  /** Notes that the player reopened the conversation, whose earlier questions this chat did not see. */
  reopen({ providerId, providerSessionId, createdAt }: ReopenedConversation): void { this.reopened.push({ providerId, providerSessionId, createdAt }); }

  /**
   * Whether a play session is active and the conversation belongs to an earlier one. A reopened conversation without a
   * record counts as one that does, because the write that would have recorded its play session may have failed.
   */
  belongsToEarlier(conversation: Conversation): boolean {
    const { playSessionId } = this.status;
    if (playSessionId === null) { return false; }
    const earlier = this.recorded(conversation)?.playSessionId ?? null;

    return earlier === null ? this.lacksRecord(conversation) : earlier !== playSessionId;
  }

  private recorded(conversation: Conversation): ConversationPlaySession | undefined {
    return [...this.loaded?.document.conversations ?? [], ...this.unsaved].findLast(item => sameConversation(item, conversation));
  }

  /** Whether the document should hold a record of the conversation but has none. A conversation older than the document needs none. */
  private lacksRecord(conversation: Conversation): boolean {
    const createdAt = this.loaded?.document.createdAt;

    return this.recorded(conversation) === undefined && this.reopened.some(item => sameConversation(item, conversation) && (createdAt === undefined || item.createdAt >= createdAt));
  }

  private async applyObservation(question: boolean): Promise<void> {
    this.questionWaits ||= question;
    const processes = await this.listProcesses();
    const loaded = await this.load();
    const observation = processes === null || loaded === null ? null : this.observe(processes, loaded.document);
    this.observation = observation;
    if (loaded === null) { return; }
    const document = this.applyOwedSignOffs(loaded.document);
    if (observation === null) {
      if (document !== loaded.document) { await this.save(loaded, document); }
      return;
    }
    const context = this.context(document);
    if (observation.kind === 'running') {
      const { process } = observation;
      this.sightings = [...this.sightings.filter(seen => !sameProcess(seen.process, process)), { process, at: context.at }];
    }
    // Saving the unchanged document still saves the conversations that an earlier write could not.
    const checked = this.applyOwedSignOffs(applyCheck(document, observation, { ...context, question: false }));
    const next = this.questionWaits ? applyCheck(checked, observation, { ...context, question: true }) : checked;
    this.unsavedObservation = !await this.save(loaded, next) && next !== loaded.document ? observation : null;
    if (this.unsavedObservation === null) {
      this.sightings = this.sightings.slice(-1);
      this.owedSignOffs = [];
      this.questionWaits = false;
      await this.decide(observation, next);
    }
  }

  private oweSignOff(process: GameProcess): void {
    if (!this.owesSignOff(process)) { this.owedSignOffs = [...this.owedSignOffs, process]; }
  }

  private owesSignOff(process: GameProcess): boolean { return this.owedSignOffs.some(owed => sameProcess(owed, process)); }

  /** Ends the active play session of the document if a sign-off is owed for its process. */
  private applyOwedSignOffs(document: PlaySessionDocument): PlaySessionDocument {
    const { state } = document;

    return state.kind === 'active' && this.owesSignOff(state.process) ? applySignOff(document, this.context(document)) : document;
  }

  private context({ state }: PlaySessionDocument): Omit<CheckContext, 'question'> {
    const seen = state.kind === 'active' ? this.sightings.find(item => sameProcess(item.process, state.process)) : undefined;

    return { lastSeenAt: seen?.at ?? null, at: this.now(), mint: this.mint };
  }

  private observe(processes: readonly GameProcess[], document: PlaySessionDocument): GameObservation | null {
    const observation = observeGame(processes, document.state);
    if (observation === null) { this.checkFault = 'severalProcesses'; }

    return observation;
  }

  private async listProcesses(): Promise<readonly GameProcess[] | null> {
    try {
      const processes = await this.options.listProcesses();
      this.checkFault = null;

      return processes;
    } catch (error) {
      this.checkFault = error instanceof GameManifestError ? error.fault : 'checkFailed';

      return null;
    }
  }

  private async load(): Promise<Loaded | null> {
    if (this.loaded !== null) { return this.loaded; }
    try {
      const stored = await this.options.storage.read();
      if (stored.status === 'invalid') { throw new DamagedDocumentError('The saved play sessions are damaged.'); }
      this.loaded = stored.status === 'absent' ? { document: newPlaySessions(this.now()), sha256: null } : { document: stored.value, sha256: stored.sha256 };
      this.storageFault = null;
    } catch (error) { this.storageFault = error instanceof DamagedDocumentError ? 'documentDamaged' : 'documentUnavailable'; }

    return this.loaded;
  }

  /** Saves a document together with the unsaved conversations. The tracker changes its own view only after the write. */
  private async save(loaded: Loaded, next: PlaySessionDocument): Promise<boolean> {
    const document = this.unsaved.reduce(assignConversation, next);
    if (document === loaded.document) { this.unsaved = []; this.storageFault = null; return true; }
    try {
      const sha256 = await this.options.storage.write(document, loaded.sha256);
      this.loaded = { document, sha256 };
      this.unsaved = [];
      this.storageFault = null;

      return true;
    } catch {
      this.storageFault = 'documentUnavailable';

      return this.adoptFailedWrite(document);
    }
  }

  /** A write can fail after it replaced the document, so this reads the document again, and says whether it holds the change. */
  private async adoptFailedWrite(document: PlaySessionDocument): Promise<boolean> {
    try {
      const stored = await this.options.storage.read();
      if (stored.status !== 'valid') { return false; }
      this.loaded = { document: stored.value, sha256: stored.sha256 };
      if (!isDeepStrictEqual(stored.value, document)) { return false; }
      this.unsaved = [];
      this.storageFault = null;

      return true;
    } catch { return false; }
  }

  private report(): void {
    const status = JSON.stringify(this.status);
    if (status === this.reported) { return; }
    this.reported = status;
    this.options.onChanged();
  }
}
