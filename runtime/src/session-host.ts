import { performance } from 'node:perf_hooks';

import { PendingStateCheckError, type DeliveryHandle, type RuntimeBackend } from './backend/api.ts';
import { isCapacityBlocked, RuntimeCapacityError } from './capacity.ts';
import { Dialogs } from './dialogs.ts';
import { newIdentity } from './identity.ts';
import { utcNow } from './json.ts';
import { classifyHelperFailure, NativeHelperUnavailableError } from './native-helper-error.ts';
import type { EndPlaySessionResult, PlaySessionTracker } from './play-session/tracker.ts';
import { ProviderLifecycle, type PendingProviderStart } from './provider-lifecycle.ts';
import { UnsentTurnRefusal, type Provider, type ProviderReconnectReason, type ProviderSession, type ProviderSignal } from './provider.ts';
import { SerialQueue } from './serial.ts';
import type { ClientSink, Correction, HostEvent, HostSnapshot, HostStatus, Interaction, ListSessionsResult, ResumeResult, SafetyRefusalRemedy, SessionHostV1, SubmitResult,
  TurnFailure } from './session-host-contract.ts';
import { namedResumeCandidates, type SessionIndexEntry } from './session-records.ts';
import type { StartupPhase } from './startup-progress.ts';
import { recoveryFingerprint, WindowRecovery, type WindowAttempt } from './window-recovery.ts';

const attachmentSafetyLifetimeMs = 3_000;
const attachmentLivenessLifetimeMs = 1_000;
const defaultProviderExitObservationMs = 5_000;
// A sharing violation or exhausted handles clear on their own; every other read failure is treated as durable.
const transientReadCodes = new Set(['EBUSY', 'EAGAIN', 'EMFILE', 'ENFILE']);
interface AttachmentSafetyWitness {
  readonly generation: string;
  readonly binding: NonNullable<ProviderLifecycle['binding']>;
  readonly status: RuntimeBackend['status'];
  readonly observedAt: number;
}
interface AttachmentReservation {
  cancelled: boolean;
  readonly settled: Promise<void>;
  readonly settle: () => void;
}
export type VerifiedAttachResult = ReturnType<SessionHostV1['attach']> | { readonly result: 'attachCancelled' | 'attachStateChanged' };

/** Settles every proof before reporting the first failure, so the attachment reservation stays occupied until each bounded proof settles. */
async function allProofs(proofs: readonly Promise<unknown>[]): Promise<void> {
  for (const result of await Promise.allSettled(proofs)) {
    if (result.status === 'rejected') { throw result.reason; }
  }
}

/** The final attachment check failed only because the bound provider exited or changed, not because safety refused. */
export class AttachmentProviderUnavailableError extends Error { override readonly name = 'AttachmentProviderUnavailableError'; }

export interface SessionHostOptions {
  readonly backend: RuntimeBackend;
  readonly provider: Provider;
  readonly instructionsSha256: string;
  readonly pendingStart?: PendingProviderStart | null;
  readonly requireVerifiedAttach?: boolean;
  readonly providerTerminated: (instance: string) => Promise<void>;
  readonly verifyTools: () => Promise<void>;
  /** Releases the tool namespace last, after backend shutdown observed the helper's exit; it must not need the helper. */
  readonly closeTools: () => Promise<void>;
  readonly monotonicNow?: () => number;
  readonly delay?: (milliseconds: number) => Promise<void>;
  readonly providerExitObservationMs?: number;
  /** Follows the game process. A host without it has no play sessions. */
  readonly playSessions?: PlaySessionTracker;
}
interface Turn extends Interaction {
  readonly text: string;
  readonly override: boolean;
  terminal: boolean;
  completed: boolean;
  interrupted: boolean;
  invalidated: boolean;
  compacted: boolean;
  sent: boolean;
  work: Promise<void>;
}

export class SessionHost implements SessionHostV1 {
  private readonly options: SessionHostOptions;
  private readonly monotonicNow: () => number;
  private readonly lifecycle: ProviderLifecycle;
  private readonly dialogs: Dialogs;
  private readonly maintenance = new SerialQueue();
  private readonly ordinaryFingerprint: string;
  private readonly overrideFingerprint: string | null;
  private readonly startupNotices: HostEvent[] = [];
  private recovery: WindowRecovery;
  private sink: ClientSink | null = null;
  private attachedOnce = false;
  private attachWitness = false;
  private attachmentReservation: AttachmentReservation | null = null;
  private attachmentSafetyWitness: AttachmentSafetyWitness | null = null;
  private active: Turn | null = null;
  private ingressOrder = 0;
  private ready = false;
  private safetyRefusal: SafetyRefusalRemedy | null = null;
  private pendingCheckBlocked = false;
  private initialStartCompleted = false;
  private initialStartupInvalidated = false;
  private invalidations = 0;
  private invalidatedAfterStart = false;
  private finalSafetyBlocked = false;
  private failingUnobservedProvider = false;
  private initialStartPromise: Promise<boolean> | null = null;
  private closing = false;
  private switching = false;
  private sessionControl: Promise<unknown> | null = null;
  private reconnect: { readonly instance: string; readonly reason: ProviderReconnectReason } | null = null;
  private replacement = false;
  private transition: Promise<void> | null = null;
  private latestPlaySession: string | null = null;
  /** A play session started, and the open conversation gives way to a fresh one if it still belongs to an earlier one. */
  private freshConversationDue = false;
  private turnReplacement: Promise<boolean> | null = null;
  private shutdownPromise: Promise<void> | null = null;
  private lastStatus = '';
  private maintenanceFailure: { readonly error: Error; readonly instance: string } | null = null;
  private compactionToken = Symbol();

  constructor(options: SessionHostOptions) {
    this.options = options;
    this.monotonicNow = options.monotonicNow ?? (() => performance.now());
    const config = options.backend.config.provider;
    this.ordinaryFingerprint = recoveryFingerprint(options.provider.providerId, options.instructionsSha256, JSON.stringify({ model: config.model, effort: config.effort, verbatim: true }));
    this.overrideFingerprint = options.provider.capabilities.questionOverride && config.questionOverride !== null
      ? recoveryFingerprint(options.provider.providerId, options.instructionsSha256, JSON.stringify({ ...config.questionOverride, verbatim: true })) : null;
    this.recovery = new WindowRecovery('', this.ordinaryFingerprint, this.overrideFingerprint);
    this.lifecycle = new ProviderLifecycle({ backend: options.backend, provider: options.provider, instructionsSha256: options.instructionsSha256,
      pendingStart: options.pendingStart,
      emit: event => this.emit(event), changed: () => this.statusChanged(), onTerminated: options.providerTerminated,
      onBound: session => { this.maintenanceFailure = null; this.recovery.bind(session.providerSessionId, session.providerInstanceId); },
      onExit: (instance, reason) => { this.reconnect = { instance, reason }; if (this.active === null) { this.scheduleTransition(); } },
      ...(options.delay === undefined ? {} : { delay: options.delay }) });
    this.dialogs = new Dialogs(event => {
      if (event.type === 'dialog.closed') { this.emit(event); return; }
      const turn = this.active;
      if (turn === null || turn.terminal || turn.interrupted || turn.invalidated) { throw new Error('This turn no longer owns a dialog.'); }
      this.emit({ type: 'dialog.requested', ...this.interaction(turn), dialogId: event.dialog.dialogId, questions: event.dialog.questions });
    });
  }

  get status(): HostStatus {
    return { ...this.options.backend.status, provider: { ...this.lifecycle.status, safetyRefusal: this.safetyRefusal }, windowRecovery: this.recovery.summary(),
      playSession: this.options.playSessions?.status ?? null };
  }
  get turnInProgress(): boolean { return this.active !== null; }
  get requiresVerifiedAttach(): boolean { return this.options.requireVerifiedAttach ?? false; }
  isProviderCurrent(instance: string): boolean { return this.lifecycle.isCurrent(instance); }
  isToolActive(instance: string, session: string): boolean {
    return this.active !== null && this.active.sent && !this.active.terminal && !this.active.interrupted && !this.active.invalidated
      && this.lifecycle.isCurrent(instance) && this.lifecycle.session?.providerSessionId === session;
  }
  get dialogsAvailable(): boolean { return this.lifecycle.capabilities.dialogs; }

  async start(onStartupPhase?: (phase: StartupPhase) => void): Promise<boolean> {
    if (this.initialStartPromise !== null) { return this.initialStartPromise; }
    const starting = this.initialStartupInvalidated ? this.lifecycle.discardPending().then(() => false) : this.lifecycle.start(onStartupPhase);
    this.initialStartPromise = starting;
    try {
      const [started] = await Promise.all([starting, this.options.playSessions?.start()]);
      if (!this.settleReady(started && !this.initialStartupInvalidated) && this.lifecycle.status.state !== 'failed') { this.refuseSafety(this.safetyRefusalRemedy()); }
      return this.ready;
    } finally {
      this.initialStartCompleted = true;
      this.initialStartPromise = null;
      this.statusChanged();
      this.scheduleTransition();
    }
  }

  /**
   * A start refusal that left the provider unfailed is a safety refusal. Only a refusal raised by a known transient file-system
   * condition can clear inside this process, so only that names /new as its recheck. An invalidation, an authority refusal, an
   * absent or content-invalid record and any other failure need startup reconciliation, so a restart.
   */
  private safetyRefusalRemedy(): 'retryable' | 'restartRequired' {
    const refusal = this.lifecycle.startSafetyRefusal;
    if (this.initialStartupInvalidated || refusal === null) { return 'restartRequired'; }

    return transientReadCodes.has((refusal.error as NodeJS.ErrnoException | null)?.code ?? '') ? 'retryable' : 'restartRequired';
  }

  /**
   * Records host readiness; only the host becoming ready clears a kept safety-refusal remedy. A provider that became ready
   * after an invalidation since `invalidations` was read, as one raised from its own ready status change, leaves the host unready.
   */
  private settleReady(ready: boolean, invalidations = this.invalidations): boolean {
    this.ready = ready && invalidations === this.invalidations;
    if (this.ready) { this.safetyRefusal = null; }

    return this.ready;
  }

  /**
   * A provider that reports ready while a start, transition or session change is still settling the host would otherwise show
   * beside the kept remedy for one status change. Each of those paths reports status once it settles, so holding the change
   * lets that report carry the cleared remedy, or the kept one when an invalidation leaves the host unready.
   */
  private settlingReadyBesideRemedy(): boolean {
    return this.safetyRefusal !== null && !this.ready && this.lifecycle.status.state === 'ready'
      && (this.initialStartPromise !== null || this.transition !== null || this.sessionControl !== null);
  }

  /** Keeps the remedy on the live status beside the one-off notice that names it. */
  private refuseSafety(remedy: SafetyRefusalRemedy): void {
    this.safetyRefusal = remedy;
    this.emit({ type: 'notice', code: 'providerSafetyRefused', reason: remedy });
  }

  async prepareAttachmentWitness(): Promise<void> {
    this.attachmentSafetyWitness = null;
    const binding = this.lifecycle.binding;
    if (!this.options.backend.guardHeld()) { throw new Error('Ready attachment safety cannot be prepared without the guard.'); }
    if (!this.ready || binding === null) { throw this.attachmentUnavailable('Ready attachment safety cannot be prepared without a bound provider.'); }
    const safety = await this.options.backend.providerSafety();
    const observedAt = this.monotonicNow();
    const status = this.options.backend.status;
    if (safety.generation !== binding.stateGeneration || !this.options.backend.guardHeld()) { throw new Error('Ready attachment safety changed during preparation.'); }
    if (this.lifecycle.binding !== binding || !this.lifecycle.isCurrent(this.lifecycle.session?.providerInstanceId ?? '') || !this.providerReady) {
      throw this.attachmentUnavailable('The bound provider changed during attachment preparation.');
    }
    this.attachmentSafetyWitness = { generation: safety.generation, binding, status, observedAt };
  }

  // An invalidation also unreadies the provider but remains a safety refusal; only a plain provider exit is recoverable.
  private attachmentUnavailable(message: string): Error {
    return this.invalidatedAfterStart || this.initialStartupInvalidated || this.finalSafetyBlocked || this.closing
      ? new Error(message) : new AttachmentProviderUnavailableError(message);
  }

  /**
   * Waits for queued provider reconnects to finish, so attachment sees a settled provider. An invalidation stops the wait at once:
   * it is a safety refusal, and the final-safety block, not a replacement, owns what follows. A bound session that stopped being
   * live before its exit was observed still reads as ready, so the wait also lets that exit arrive, within a bound, and settle.
   */
  async settleProviderRecovery(): Promise<'ready' | 'unavailable' | 'invalidated'> {
    let exitObservationEnds: number | null = null;
    for (;;) {
      this.scheduleTransition();
      // The bound covers only the wait for an exit to surface, so it restarts after every settled reconnect.
      if (this.transition !== null) { exitObservationEnds = null; }
      while (this.transition !== null && !this.invalidatedAfterStart) { await this.transition; }
      if (this.invalidatedAfterStart) { return 'invalidated'; }
      if (!this.ready || !this.providerReady) { break; }
      if (this.lifecycle.isCurrent(this.lifecycle.session?.providerInstanceId ?? '')) { return 'ready'; }
      exitObservationEnds ??= performance.now() + (this.options.providerExitObservationMs ?? defaultProviderExitObservationMs);
      if (performance.now() >= exitObservationEnds) {
        // A session whose exit never surfaced ends as failed, so a later exit cannot reconnect behind a status-only client. No
        // transition starts during that bounded close, because an invalidation arriving meanwhile is still this check's refusal.
        this.failingUnobservedProvider = true;
        try { await this.lifecycle.failCurrent(); }
        catch (error) {
          // An unproved stop is fatal; latching first keeps any invalidation, during the close or later in cleanup, from
          // starting a replacement before this unpassed final check.
          this.latchFinalSafetyBlock();
          throw error;
        }
        finally { this.failingUnobservedProvider = false; }
        if (this.invalidatedAfterStart) { return 'invalidated'; }
        break;
      }
      await new Promise<void>(resolve => setTimeout(resolve, 25));
    }
    // A provider that ended without a reconnect, such as an incompatible exit, leaves attachment to the status-only branch.
    this.ready = false;
    this.statusChanged();

    return 'unavailable';
  }

  private latchFinalSafetyBlock(): void {
    this.ready = false;
    this.finalSafetyBlocked = true;
    this.attachmentSafetyWitness = null;
    this.replacement = false;
    this.reconnect = null;
    this.lifecycle.suppress();
  }

  async blockAfterFinalSafety(): Promise<void> {
    this.latchFinalSafetyBlock();
    await this.transition;
    await this.lifecycle.failCurrent();
    this.safetyRefusal = 'restartRequired';
    this.statusChanged();
    // The latched block refuses /new for the rest of this process.
    this.refuseSafety('restartRequired');
  }

  attach(sink: ClientSink): ReturnType<SessionHostV1['attach']> {
    if (this.options.requireVerifiedAttach && !this.attachWitness) { throw new Error('Client attachment has not passed final admission.'); }
    this.attachWitness = false;
    if (this.sink !== null) { return { result: 'clientAlreadyAttached' }; }
    const binding = this.lifecycle.binding;
    const open = this.dialogs.open;
    const turn = this.active;
    const snapshot: HostSnapshot = {
      sessionHostVersion: 1, ...this.options.backend.identities, adapter: this.options.backend.config.game, principal: this.options.backend.scope.principal, playSessionId: this.options.playSessions?.status.playSessionId ?? null,
      capabilities: this.lifecycle.capabilities, status: this.status,
      agentSession: binding === null ? null : { providerId: binding.providerId, providerSessionId: binding.providerSessionId, createdAt: binding.createdAt, turnsCompleted: binding.turnsCompleted, needsState: binding.needsState },
      openDialog: open === null || turn === null ? null : { ...this.interaction(turn), dialogId: open.dialogId, questions: open.questions },
    };
    const deliveredSnapshot = structuredClone(snapshot);
    this.sink = sink;
    this.attachedOnce = true;
    queueMicrotask(() => { if (this.sink === sink) { for (const event of this.startupNotices.splice(0)) { this.emit(event); } } });
    return { result: 'attached', snapshot: deliveredSnapshot };
  }

  async attachVerified(sink: ClientSink): Promise<VerifiedAttachResult> {
    if (!this.options.requireVerifiedAttach) { return this.attach(sink); }
    if (this.sink !== null || this.attachmentReservation !== null) { return { result: 'clientAlreadyAttached' }; }
    let settle = () => {};
    const settled = new Promise<void>(resolve => { settle = resolve; });
    const reservation: AttachmentReservation = { cancelled: false, settled, settle };
    this.attachmentReservation = reservation;
    try {
      return await this.attachVerifiedReserved(sink, reservation);
    } catch (error) {
      if (reservation.cancelled || this.closing) { return { result: 'attachCancelled' }; }
      throw error;
    } finally {
      if (this.attachmentReservation === reservation) { this.attachmentReservation = null; }
      reservation.settle();
    }
  }

  private async attachVerifiedReserved(sink: ClientSink, reservation: AttachmentReservation): Promise<VerifiedAttachResult> {
    if (!this.options.backend.guardHeld()) { throw new Error('Client attachment lost the runtime guard.'); }
    // The process-long helper service must be live, as its handshake named it.
    const verifyHelper = () => this.options.backend.supervisor.nativeHelper.verifyLive();
    const expectedStatus = this.options.backend.status;
    const expectedStatusBytes = JSON.stringify(expectedStatus);
    const expectedBinding = this.lifecycle.binding;
    const expectedSession = this.lifecycle.session;
    const expectedReady = this.ready;
    const expectedProviderState = this.lifecycle.status.state;
    const stateChanged = (): boolean => !this.options.backend.guardHeld() || this.options.backend.status !== expectedStatus
      || JSON.stringify(this.options.backend.status) !== expectedStatusBytes || this.lifecycle.binding !== expectedBinding
      || this.lifecycle.session !== expectedSession || this.ready !== expectedReady
      || !expectedReady && (this.transition !== null || this.replacement || this.reconnect !== null || this.lifecycle.status.state !== expectedProviderState)
      || expectedReady && !this.lifecycle.isCurrent(expectedSession?.providerInstanceId ?? '');
    const cancelled = (): boolean => reservation.cancelled || this.attachmentReservation !== reservation || this.closing || this.sink !== null;
    if (this.ready) {
      const binding = this.lifecycle.binding;
      if (binding === null || !this.options.backend.guardHeld() || !this.providerReady) {
        throw new Error('Ready client attachment lost its startup authority.');
      }
      const status = this.options.backend.status;
      let witness = this.attachmentSafetyWitness;
      this.attachmentSafetyWitness = null;
      if (witness !== null && (witness.binding !== binding || witness.generation !== binding.stateGeneration || witness.status !== status)) {
        throw new Error('Ready client attachment changed after safety observation.');
      }
      const observeColdSafety = async (): Promise<AttachmentSafetyWitness> => {
        const safety = await this.options.backend.providerSafety();
        const observedAt = this.monotonicNow();
        if (safety.generation !== binding.stateGeneration || this.lifecycle.binding !== binding || this.options.backend.status !== status
          || !this.options.backend.guardHeld() || !this.providerReady) { throw new Error('Provider safety generation changed before attachment.'); }
        return { generation: safety.generation, binding, status, observedAt };
      };
      const usedWarmWitness = witness !== null && this.monotonicNow() - witness.observedAt <= attachmentSafetyLifetimeMs;
      if (witness === null || !usedWarmWitness) { witness = await observeColdSafety(); }
      for (let attempt = 0; attempt < 2; attempt += 1) {
        let livenessObservedAt = Number.NEGATIVE_INFINITY;
        await allProofs([this.lifecycle.verifyLive().then(() => { livenessObservedAt = this.monotonicNow(); }), verifyHelper()]);
        const observedAt = this.monotonicNow();
        if (this.options.backend.status !== status || this.lifecycle.binding !== binding || !this.options.backend.guardHeld() || !this.providerReady
          || witness.generation !== binding.stateGeneration || !this.lifecycle.isCurrent(this.lifecycle.session?.providerInstanceId ?? '')) {
          throw new Error('Ready client attachment changed during final proof.');
        }
        if (observedAt - witness.observedAt <= attachmentSafetyLifetimeMs && observedAt - livenessObservedAt <= attachmentLivenessLifetimeMs) { break; }
        if (!usedWarmWitness || attempt !== 0) { throw new Error('Ready client attachment witness expired during final proof.'); }
        witness = await observeColdSafety();
      }
    } else {
      // A status-only client may exist only beside a provider job proved absent; an unproved stop fails closed instead,
      // unless a state change during the proof, such as a replacement starting its provider, explains the failure.
      try { await allProofs([verifyHelper(), this.options.backend.supervisor.verifyQuiescent('provider')]); }
      catch (error) {
        if (cancelled()) { return { result: 'attachCancelled' }; }
        if (stateChanged()) { return { result: 'attachStateChanged' }; }
        throw error;
      }
    }
    if (cancelled()) { return { result: 'attachCancelled' }; }
    if (stateChanged()) { return { result: 'attachStateChanged' }; }
    this.attachWitness = true;
    return this.attach(sink);
  }
  // Ready attachment needs provider safety authority, not a healthy status: failed freshness or a journal fault without a
  // safety refusal leaves a bound provider whose turns run disclosure-only.
  private get providerReady(): boolean { return this.lifecycle.status.state === 'ready'; }
  detach(): void { if (this.attachmentReservation !== null) { this.attachmentReservation.cancelled = true; } this.attachmentSafetyWitness = null; this.sink = null; }

  private interaction(turn: Interaction): Interaction { return { interactionId: turn.interactionId, requestReceivedAt: turn.requestReceivedAt, ingressOrder: turn.ingressOrder }; }
  private emit(event: HostEvent): void {
    if (this.sink === null) { if (!this.attachedOnce && event.type === 'notice') { this.startupNotices.push(structuredClone(event)); } return; }
    try { this.sink(structuredClone(event)); }
    catch { this.sink = null; }
  }
  statusChanged(): void {
    // Provider construction can report a transition before its field is assigned.
    if (this.lifecycle === undefined || this.settlingReadyBesideRemedy()) { return; }
    const status = this.status;
    const serialized = JSON.stringify(status);
    if (serialized === this.lastStatus) { return; }
    this.lastStatus = serialized;
    this.emit({ type: 'status.changed', status });
  }

  submitChat(input: { readonly text: string; readonly questionOverride: boolean }): SubmitResult {
    if (input === null || typeof input !== 'object' || typeof input.text !== 'string' || !input.text.isWellFormed() || input.text.trim().length === 0 || typeof input.questionOverride !== 'boolean') { return { result: 'invalidInput' }; }
    if (this.active !== null) { return { result: 'turnInProgress' }; }
    if (this.pendingCheckBlocked || this.finalSafetyBlocked || isCapacityBlocked(this.options.backend.status.capacity)) { return { result: 'notReady' }; }
    if (this.lifecycle.status.state === 'failed') { return { result: 'providerUnavailable' }; }
    const status = this.options.backend.status;
    if (!this.ready || this.closing || this.switching || this.transition !== null || this.lifecycle.status.state !== 'ready'
      || status.journal.state === 'repairing' || status.journal.fault === 'runtimeCapacityExceeded' || this.ingressOrder === Number.MAX_SAFE_INTEGER) { return { result: 'notReady' }; }
    if (input.questionOverride && !this.lifecycle.capabilities.questionOverride) { return { result: 'capabilityUnavailable' }; }
    const turn: Turn = { interactionId: newIdentity(), requestReceivedAt: utcNow(), ingressOrder: ++this.ingressOrder,
      text: input.text, override: input.questionOverride, terminal: false, completed: false, interrupted: false, invalidated: false, compacted: false, sent: false, work: Promise.resolve() };
    this.active = turn;
    this.emit({ type: 'turn.started', ...this.interaction(turn) });
    // Admission is synchronous, and all later work belongs to that one interaction.
    turn.work = Promise.resolve().then(() => this.runTurn(turn));
    return { result: 'admitted', ...this.interaction(turn) };
  }

  answerDialog(input: Parameters<SessionHostV1['answerDialog']>[0]): ReturnType<SessionHostV1['answerDialog']> {
    if (input === null || typeof input !== 'object' || typeof input.dialogId !== 'string') { return 'invalidAnswer'; }
    const { dialogId, ...answer } = input;
    return this.dialogs.answer(dialogId, answer);
  }

  private fail(turn: Turn, code: TurnFailure, retryable: boolean): void {
    if (turn.terminal) { return; }
    turn.terminal = true;
    this.dialogs.endTurn(turn.interactionId);
    this.emit({ type: 'turn.failed', ...this.interaction(turn), code, retryable });
  }
  private turnInactive(turn: Turn): boolean { return turn.invalidated || turn.interrupted || turn.terminal || this.closing; }
  private requireTurn(turn: Turn): void {
    if (this.turnInactive(turn)) { throw new Error('The admitted turn is no longer active.'); }
  }
  private refuseInactiveTurn(turn: Turn): void {
    if (this.turnInactive(turn)) { throw new UnsentTurnRefusal('The admitted turn is no longer active.'); }
  }

  async interrupt(): ReturnType<SessionHostV1['interrupt']> {
    const turn = this.active;
    if (turn === null || turn.terminal) { return 'noTurnInProgress'; }
    if (!this.lifecycle.capabilities.interrupt) { return 'capabilityUnavailable'; }
    turn.interrupted = true;
    this.dialogs.endTurn(turn.interactionId);
    this.fail(turn, 'interrupted', true);
    await this.lifecycle.session?.interrupt();
    return 'interrupted';
  }

  /**
   * Discloses an invalidation backend startup durably published before this host existed. Unlike `invalidate` it latches
   * nothing: the initial start's full provider authority reads the published generation and its correction.
   */
  discloseStartupInvalidation(reason: Correction['reason']): void {
    if (this.initialStartCompleted) { throw new Error('A startup invalidation is disclosed only before the initial start.'); }
    this.emit({ type: 'notice', code: 'stateContextInvalidated', reason });
  }

  invalidate(reason: Correction['reason']): void {
    this.attachmentSafetyWitness = null;
    this.invalidations += 1;
    this.lifecycle.suppress();
    this.ready = false;
    // A latched final-safety block or startup invalidation keeps any replacement out of this process, so none is queued.
    if (this.initialStartCompleted) { this.replacement = !this.finalSafetyBlocked && !this.initialStartupInvalidated; this.invalidatedAfterStart = true; }
    else { this.initialStartupInvalidated = true; this.replacement = false; this.reconnect = null; }
    this.emit({ type: 'notice', code: 'stateContextInvalidated', reason });
    const turn = this.active;
    if (turn !== null) { turn.invalidated = true; this.fail(turn, 'stateInvalidated', true); }
    // Close immediately to suppress native tools; replacement waits for the
    // acquisition or acknowledgement that raised invalidation to finish.
    void this.lifecycle.session?.close().catch(() => { this.ready = false; });
    if (turn === null && this.initialStartCompleted) { this.scheduleTransition(); }
  }

  passiveSignal(instance: string, signal: ProviderSignal): void { this.signal(instance, signal); }
  private requireMaintenance(): void {
    if (this.maintenanceFailure !== null) { throw this.maintenanceFailure.error; }
  }
  /** The provider closes on a typed capacity error from its send gates, so a latched one is an unsent refusal there; the check after the send still reports it. */
  private requireMaintenanceAtSend(): void {
    this.refuseLatchedCapacity();
    this.requireMaintenance();
  }
  private refuseLatchedCapacity(): void {
    if (this.maintenanceFailure?.error instanceof RuntimeCapacityError) { throw new UnsentTurnRefusal('A required binding publication was refused for capacity.'); }
  }
  /** A binding refused for capacity during the copy can fail the copy, through its capacity check or a partial binding write, before the latch is seen. */
  private async copyForSend(...args: Parameters<RuntimeBackend['copyForSend']>): ReturnType<RuntimeBackend['copyForSend']> {
    try { return await this.options.backend.copyForSend(...args); }
    catch (error) {
      await this.maintenance.idle();
      this.refuseLatchedCapacity();
      throw error;
    }
  }
  /**
   * A latched binding failure refuses later turns until a session is established again, so end the failed session and let
   * the reconnect establish one. A capacity refusal stays open: the capacity gate already refuses new turns and a
   * reconnect's binding write would be refused the same way, leaving the provider failed.
   */
  private endLatchedSession(): void {
    const latched = this.maintenanceFailure;
    if (latched === null || latched.error instanceof RuntimeCapacityError || this.closing || !this.lifecycle.isCurrent(latched.instance)) { return; }
    void this.lifecycle.session?.close().catch(() => { this.ready = false; });
  }
  private signal(instance: string, signal: ProviderSignal): void {
    if (!this.lifecycle.isCurrent(instance) || this.closing) { return; }
    const turn = this.active;
    if (signal.kind === 'source') { this.lifecycle.observeSource(instance, signal.credentialSource); return; }
    if (signal.kind === 'compaction') {
      this.compactionToken = Symbol();
      this.recovery.compacted(instance);
      if (turn !== null) { turn.compacted = true; }
      this.emit({ type: 'context.compacted' });
      void this.maintenance.run(async () => { if (this.lifecycle.isCurrent(instance)) { await this.lifecycle.compacted(); } })
        .catch(error => {
          this.maintenanceFailure = { error: error instanceof Error ? error : new Error('A required binding publication failed.', { cause: error }), instance };
          this.statusChanged();
          if (this.active === null) { this.endLatchedSession(); }
        });
      this.statusChanged();
      return;
    }
    if (turn !== null && !turn.terminal && !turn.interrupted && !turn.invalidated && this.lifecycle.capabilities.streamingText) {
      this.emit({ type: 'turn.delta', ...this.interaction(turn), fragment: signal.fragment });
    }
  }

  private async runTurn(turn: Turn): Promise<void> {
    let handle: DeliveryHandle | null = null;
    let ticket: WindowAttempt | null = null;
    let session: ProviderSession | null = null;
    try {
      this.requireTurn(turn);
      await this.enterPlaySession(turn);
      this.recovery.select(turn.override ? 'override' : 'ordinary', turn.text);
      this.statusChanged();
      const snapshot = await this.options.backend.acquire(this.interaction(turn));
      this.requireTurn(turn);
      await this.maintenance.idle();
      this.requireMaintenance();
      session = this.lifecycle.session;
      const binding = this.lifecycle.binding;
      if (session === null || binding === null || !this.lifecycle.isCurrent(session.providerInstanceId) || binding.stateGeneration !== snapshot.generation) { throw new Error('The current session cannot use this generation.'); }
      const preview = await this.options.backend.preview(snapshot, binding, this.recovery.halfPrefixBytes, turn.override ? this.overrideFingerprint! : this.ordinaryFingerprint);
      this.requireTurn(turn);
      ticket = this.recovery.prepare(preview.preview.candidates, preview.relevanceFingerprint, snapshot.disclosureOnly);
      if (ticket === null) { this.fail(turn, 'contextExhausted', false); return; }
      const candidate = preview.preview.candidates.find(item => item.fingerprint === ticket!.candidate.fingerprint && item.shape === ticket!.candidate.shape)!;
      handle = await this.options.backend.prepare(snapshot, preview, candidate);
      this.requireTurn(turn);
      await this.options.backend.markSent(handle);
      this.requireTurn(turn);
      const selectedSession = session;
      const selectedHandle = handle;
      let redelivery = false;
      let admitEnqueue: (() => void) | null = null;
      const outcome = await selectedSession.sendTurn({ contextBlock: handle.contextBlock, playerText: turn.text,
        override: turn.override ? this.options.backend.config.provider.questionOverride : null,
        askUser: questions => this.lifecycle.capabilities.dialogs && !turn.terminal ? this.dialogs.ask(turn.interactionId, questions) : Promise.resolve({ cancelled: true }),
        onSignal: signal => this.signal(selectedSession.providerInstanceId, signal),
        beforeSend: async () => {
          this.refuseInactiveTurn(turn);
          const compactionToken = this.compactionToken;
          await this.maintenance.idle();
          this.requireMaintenanceAtSend();
          if (this.compactionToken !== compactionToken) { throw new UnsentTurnRefusal('Provider context changed before send.'); }
          const latestBinding = this.lifecycle.binding;
          if (latestBinding === null) { throw new Error('Session binding is unavailable.'); }
          const current = await this.copyForSend(selectedHandle, latestBinding, this.lifecycle.identity(selectedSession));
          redelivery = current.redelivery;
          this.refuseInactiveTurn(turn);
          if (current.candidate.fingerprint !== ticket!.candidate.fingerprint || current.candidate.bytes !== ticket!.candidate.bytes || current.disclosureOnly !== ticket!.disclosureOnly
            || current.relevanceFingerprint !== preview.relevanceFingerprint) {
            this.recovery.cancelBeforeSend(ticket!);
            ticket = this.recovery.prepare([current.candidate], current.relevanceFingerprint, current.disclosureOnly);
            if (ticket === null) { this.fail(turn, 'contextExhausted', false); throw new UnsentTurnRefusal('The disclosure candidate is exhausted.'); }
          }
          admitEnqueue = () => {
            this.refuseInactiveTurn(turn);
            this.requireMaintenanceAtSend();
            if (!this.lifecycle.isCurrent(selectedSession.providerInstanceId) || this.compactionToken !== compactionToken || this.lifecycle.binding !== latestBinding) {
              throw new UnsentTurnRefusal('Provider context changed before enqueue.');
            }
          };
          return current.text;
        },
        beforeEnqueue: () => {
          if (admitEnqueue === null) { throw new Error('Provider context was not prepared for enqueue.'); }
          admitEnqueue();
        },
        onSent: () => {
          turn.sent = true;
          this.recovery.sent(ticket!, selectedSession.providerInstanceId);
          if (redelivery) { this.emit({ type: 'notice', code: 'stateRedelivered', reason: null }); }
        },
      });
      await this.maintenance.idle();
      if (turn.sent) { this.recovery.finished(ticket!, selectedSession.providerInstanceId, outcome.kind === 'completed' ? 'success' : outcome.code === 'contextExhausted' ? 'contextExhausted' : 'otherFailure'); }
      else { this.recovery.cancelBeforeSend(ticket!); }
      ticket = null;
      if (turn.terminal) { return; }
      if (outcome.kind === 'completed') {
        this.requireTurn(turn);
        if (!turn.sent) { throw new Error('This completion has no admitted send.'); }
      }
      this.requireMaintenance();
      if (outcome.kind === 'completed') {
        turn.completed = true;
        turn.terminal = true;
        this.dialogs.endTurn(turn.interactionId);
        this.emit({ type: 'turn.completed', ...this.interaction(turn), text: outcome.text });
        await this.maintenance.run(async () => {
          const currentBinding = this.lifecycle.binding;
          if (currentBinding === null) { throw new Error('Session binding is unavailable.'); }
          const acknowledged = await this.options.backend.acknowledge(selectedHandle, currentBinding, this.lifecycle.identity(selectedSession),
            { compactedDuringTurn: turn.compacted, compactionCapability: selectedSession.capabilities.compactionBoundaries });
          if (acknowledged !== null) { this.lifecycle.updateBinding(acknowledged.binding); }
        });
        await this.maintenance.idle();
      } else if (outcome.code === 'providerError' && this.helperRefuses(outcome)) {
        // A providerError, whether a runtime send gate such as the send-time copy or the provider itself reports it, cannot be
        // retried in this process once the helper is exhausted.
        this.fail(turn, 'nativeHelperUnavailable', false);
      } else {
        let retryable = outcome.retryable;
        if (outcome.code === 'contextExhausted') {
          // Only candidate preparation is repeated. A provider retry always
          // requires a new player submission and its own acquisition.
          retryable = false;
          try {
            await this.options.backend.discard(handle);
            handle = null;
            const nextPreview = await this.options.backend.preview(snapshot, this.lifecycle.binding ?? binding, this.recovery.halfPrefixBytes,
              turn.override ? this.overrideFingerprint! : this.ordinaryFingerprint);
            const nextAttempt = this.recovery.prepare(nextPreview.preview.candidates, nextPreview.relevanceFingerprint, snapshot.disclosureOnly);
            retryable = nextAttempt !== null;
            if (nextAttempt !== null) { this.recovery.cancelBeforeSend(nextAttempt); }
          } catch { /* Failed candidate verification grants no further attempt. */ }
        }
        this.fail(turn, outcome.code, retryable);
      }
    } catch (error) {
      const pendingCheck = error instanceof PendingStateCheckError;
      const capacity = error instanceof RuntimeCapacityError;
      if (pendingCheck) { this.pendingCheckBlocked = true; }
      this.statusChanged();
      // An exhausted helper cannot serve any state read, so the unavailable safety it leaves is its refusal, not an invalidation.
      const helperRefused = this.helperRefuses(error);
      const invalidated = pendingCheck || turn.invalidated || !helperRefused && this.options.backend.status.stateSafety.state === 'unavailable';
      const code: TurnFailure = invalidated ? 'stateInvalidated' : turn.interrupted || this.closing ? 'interrupted' : helperRefused ? 'nativeHelperUnavailable'
        : capacity ? 'capacityBlocked' : 'providerError';
      this.fail(turn, code, !this.closing && !pendingCheck && code !== 'capacityBlocked' && code !== 'nativeHelperUnavailable');
    } finally {
      if (ticket !== null) {
        try { if (turn.sent && session !== null) { this.recovery.finished(ticket, session.providerInstanceId, 'otherFailure'); } else { this.recovery.cancelBeforeSend(ticket); } }
        catch { /* WindowRecovery preserves its own unavailable state. */ }
      }
      if (handle !== null) { try { await this.options.backend.discard(handle); } catch { this.ready = false; } }
      this.dialogs.endTurn(turn.interactionId);
      if (this.active === turn) { this.active = null; }
      this.statusChanged();
      if (!this.closing) { this.endLatchedSession(); this.scheduleTransition(); }
    }
  }

  /**
   * Makes the question belong to the play session that its check found, whatever happens before the question is sent. A
   * play session that starts with the question gets its fresh conversation first.
   */
  private async enterPlaySession(turn: Turn): Promise<void> {
    const { playSessions } = this.options;
    if (playSessions === undefined) { return; }
    const question = await playSessions.ask(() => this.needsFreshConversation() ? null : this.lifecycle.binding);
    await this.maintenance.idle();
    this.requireTurn(turn);
    if (question.conversation !== null) { return; }
    const invalidations = this.invalidations;
    let opened = false;
    this.turnReplacement = this.lifecycle.replace('newPlaySession');
    try { opened = this.settleReady(await this.turnReplacement, invalidations); }
    finally {
      this.turnReplacement = null;
      // Another play session can start before the fresh conversation is recorded, so the end of the turn decides again.
      this.freshConversationDue = opened;
    }
    if (!opened) { throw new Error('The fresh conversation could not be opened.'); }
    this.requireTurn(turn);
    const { binding } = this.lifecycle;
    if (binding !== null) { await playSessions.assign(binding, question); }
    this.requireTurn(turn);
  }

  /** Reacts to the tracker. Only the start of a play session can make a fresh conversation due. During a turn, the end of the turn decides. */
  playSessionChanged(): void {
    const { playSessions } = this.options;
    const playSessionId = playSessions?.status.playSessionId ?? null;
    if (playSessions !== undefined && playSessionId !== null && playSessionId !== this.latestPlaySession) {
      const { binding } = this.lifecycle;
      this.latestPlaySession = playSessionId;
      this.freshConversationDue = binding !== null && (this.active !== null || playSessions.belongsToEarlier(binding));
    }
    this.statusChanged();
    this.scheduleTransition();
  }

  /** Whether a fresh conversation is due and the conversation that is open now still calls for it. */
  private needsFreshConversation(): boolean {
    const { binding } = this.lifecycle;

    return this.freshConversationDue && !this.pendingCheckBlocked && binding !== null && this.options.playSessions?.belongsToEarlier(binding) === true;
  }

  async endPlaySession(): Promise<EndPlaySessionResult> {
    return this.closing || this.options.playSessions === undefined ? 'noneActive' : this.options.playSessions.signOff();
  }

  /**
   * Whether a turn failure is the native helper's refusal: while the helper reports itself exhausted, every failure it
   * classifies is its unavailable refusal, which no retry in this process can clear.
   */
  private helperRefuses(failure: unknown): boolean {
    const helper = this.options.backend.supervisor.nativeHelper;

    return helper.exhausted && classifyHelperFailure(failure, helper) instanceof NativeHelperUnavailableError;
  }

  private scheduleTransition(): void {
    if (this.closing || this.initialStartupInvalidated || this.finalSafetyBlocked || !this.initialStartCompleted || this.active !== null || this.transition !== null
      || this.switching || this.failingUnobservedProvider || this.sessionControl !== null || this.initialStartPromise !== null
      || !this.replacement && this.reconnect === null && !this.freshConversationDue) { return; }
    this.transition = Promise.resolve().then(async () => {
      await this.maintenance.idle();
      if (this.closing || this.finalSafetyBlocked || this.initialStartupInvalidated || !this.initialStartCompleted || this.active !== null
        || this.switching || this.sessionControl !== null) { return; }
      const invalidations = this.invalidations;
      const fresh = this.needsFreshConversation();
      this.freshConversationDue = false;
      if (this.replacement) { this.replacement = false; this.reconnect = null; this.settleReady(await this.lifecycle.replace('stateInvalidated'), invalidations); }
      else if (fresh) { this.reconnect = null; this.settleReady(await this.lifecycle.replace('newPlaySession'), invalidations); }
      else {
        const pending = this.reconnect;
        this.reconnect = null;
        if (pending !== null && this.lifecycle.session?.providerInstanceId === pending.instance) { this.settleReady(await this.lifecycle.reconnect(pending.reason), invalidations); }
      }
    }).catch(() => { this.ready = false; }).finally(() => { this.transition = null; this.statusChanged(); if (!this.closing) { this.scheduleTransition(); } });
  }

  async startNewAgentSession(): ReturnType<SessionHostV1['startNewAgentSession']> {
    if (this.active !== null) { return 'turnInProgress'; }
    if (this.sessionControlBlocked()) { return 'providerUnavailable'; }
    if (this.closing || this.switching || this.transition !== null) { return 'providerUnavailable'; }
    this.switching = true;
    const invalidationsAtAdmission = this.invalidations;
    const control = (async () => {
      await this.maintenance.idle();
      // As for a named resume, admission is checked again after the wait; an invalidation that landed during it leaves
      // its own clean-session replacement queued, so the request does not replace the session a second time.
      if (this.invalidations !== invalidationsAtAdmission || this.sessionControlBlocked() || this.closing) { return 'providerUnavailable' as const; }
      const invalidations = this.invalidations;

      return this.settleReady(await this.lifecycle.replace('requested'), invalidations) ? 'started' as const : 'providerUnavailable' as const;
    })();
    this.sessionControl = control;
    try { return await control; }
    finally { this.sessionControl = null; this.switching = false; this.statusChanged(); this.scheduleTransition(); }
  }
  async resumeAgentSession(sessionId: string): Promise<ResumeResult> {
    if (this.active !== null) { return 'turnInProgress'; }
    if (this.sessionControlBlocked()) { return 'stateInvalidated'; }
    if (this.closing || this.switching || this.transition !== null || this.lifecycle.status.state === 'failed') { return 'providerUnavailable'; }
    this.switching = true;
    const invalidationsAtAdmission = this.invalidations;
    const control = (async () => {
      await this.maintenance.idle();
      // The provider lifecycle records its invalidation epoch only when the resume reaches it, so admission is checked
      // again, synchronously, for an invalidation, a latched block or a shutdown that landed during the wait.
      if (this.invalidations !== invalidationsAtAdmission || this.sessionControlBlocked()) { return 'stateInvalidated' as const; }
      if (this.closing) { return 'providerUnavailable' as const; }
      const invalidations = this.invalidations;
      const result = await this.lifecycle.resume(sessionId);
      const { binding } = this.lifecycle;
      if (result === 'resumed' && binding !== null) { this.options.playSessions?.reopen(binding); }
      // A resumed provider that an invalidation overtook does not make the host ready, so the resume reports the invalidation.
      const ready = this.settleReady(this.lifecycle.status.state === 'ready', invalidations);

      return result === 'resumed' && !ready && invalidations !== this.invalidations ? 'stateInvalidated' as const : result;
    })();
    this.sessionControl = control;
    try { return await control; }
    finally { this.sessionControl = null; this.switching = false; this.statusChanged(); this.scheduleTransition(); }
  }

  /**
   * Lists the earlier sessions a named resume would admit, newest activity first, leaving out every session the provider
   * no longer holds. The listing reads only; the resume itself repeats every admission check.
   */
  async listAgentSessions(): Promise<ListSessionsResult> {
    const { provider, backend } = this.options;
    if (!this.lifecycle.capabilities.resume || provider.describeSession === undefined) { return { result: 'capabilityUnavailable' }; }
    let candidates;
    try {
      const [index, safety] = await Promise.all([backend.sessions.readIndex(), backend.providerSafety()]);
      candidates = namedResumeCandidates(index.status === 'valid' ? index.value : null, provider.providerId, this.lifecycle.binding?.providerSessionId ?? null,
        safety.generation, this.options.instructionsSha256);
    } catch { return { result: 'providerUnavailable' }; }
    const describe = async (entry: SessionIndexEntry) => {
      try { return await provider.describeSession!(entry.providerSessionId); }
      catch { return null; }
    };
    const admitted = await Promise.all(candidates.admitted.map(async entry => ({ entry, description: await describe(entry) })));
    const refused = await Promise.all(candidates.refused.map(describe));
    const sessions = admitted.flatMap(({ entry, description }) => description === null ? [] : [{ providerSessionId: entry.providerSessionId, title: description.title,
      createdAt: entry.createdAt, lastActiveAt: description.lastActiveAt, turnsCompleted: entry.turnsCompleted }]);
    sessions.sort((left, right) => left.lastActiveAt < right.lastActiveAt ? 1 : left.lastActiveAt > right.lastActiveAt ? -1 : 0);

    return { result: 'listed', sessions, withheld: refused.filter(description => description !== null).length };
  }

  /** A latched block, or an initial start not yet completed, that keeps a requested session change out of this process. */
  private sessionControlBlocked(): boolean {
    return this.pendingCheckBlocked || this.finalSafetyBlocked || this.initialStartupInvalidated || !this.initialStartCompleted;
  }

  shutdown(): Promise<void> { this.shutdownPromise ??= this.close(); return this.shutdownPromise; }
  private async close(): Promise<void> {
    this.closing = true;
    this.ready = false;
    this.attachmentSafetyWitness = null;
    if (this.attachmentReservation !== null) { this.attachmentReservation.cancelled = true; await this.attachmentReservation.settled; }
    const turn = this.active;
    if (turn !== null && !turn.terminal) { turn.interrupted = true; this.fail(turn, 'interrupted', false); await this.lifecycle.session?.interrupt(); }
    if (turn?.completed) { await turn.work; }
    this.lifecycle.suppress();
    const owning = await Promise.allSettled([this.initialStartPromise, this.sessionControl, this.transition, this.turnReplacement, this.options.playSessions?.stop()]);
    const ownerFailure = owning.find(result => result.status === 'rejected');
    if (ownerFailure?.status === 'rejected') { throw ownerFailure.reason; }
    const stopping = this.options.backend.beginShutdown();
    const closed = await Promise.allSettled([this.lifecycle.close(), stopping]);
    const failure = closed.find(result => result.status === 'rejected');
    if (failure?.status === 'rejected') { throw failure.reason; }
    await this.sessionControl;
    await turn?.work;
    await this.transition;
    await this.maintenance.idle();
    await this.options.verifyTools();
    await this.options.backend.shutdown(true);
    await this.options.closeTools();
    this.sink = null;
  }
}
