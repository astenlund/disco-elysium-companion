import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';

import { capacityTransitions, type CapacityOwed, type CapacityReason, type CapacityStatus } from './capacity.ts';
import { nativeHelperReasons } from './native-helper-error.ts';
import type { EndPlaySessionResult, PlaySessionFault, PlaySessionStatus } from './play-session/tracker.ts';
import type { VerifiedAttachResult } from './session-host.ts';
import type { HostDialog, HostEvent, HostStatus, ListSessionsResult, ResumableSession, ResumeResult, SafetyRefusalRemedy, SessionHostV1, StartReason } from './session-host-contract.ts';

export function credentialSourceLabel(source: string | null): string {
  if (source === null) { return 'unavailable'; }
  if (source === 'none') { return 'no API key reported; non-API-key method unspecified'; }
  return source;
}

function foreignEntryRemedy(directory: string, recheck = 'and recheck'): string {
  return `An entry the runtime does not own sits in ${directory}; move it out by hand, since the runtime never deletes it, ${recheck}.`;
}

/** The remedy for a foreign journal/events entry, shared by its capacity refusal, the status line and operator command output. */
export const journalEventsForeignEntryRemedy = foreignEntryRemedy('journal/events', 'then restart chat or run repair');

const capacityRestore: Readonly<Record<CapacityReason, string>> = {
  inventory: 'Restore a complete resource inventory and recheck.',
  workspaceResidue: 'Publication residue remains in the runtime data; restart chat, or run repair outside chat, so its guarded cleanup runs. Residue that cleanup does not recognize stays; move it out by hand, since the runtime never deletes it.',
  foreignEntryScopeRoot: foreignEntryRemedy('the runtime data folder'),
  foreignEntryJournal: foreignEntryRemedy('journal'),
  foreignEntryJournalEvents: journalEventsForeignEntryRemedy,
  foreignEntryOperations: foreignEntryRemedy('operations'),
  foreignEntryQuarantine: foreignEntryRemedy('quarantine'),
  inventoryUnreadable: 'An owned runtime file could not be read; restore its readability, for example by closing a program holding it, and recheck.',
  helperUnavailable: 'The native helper could not answer; run status outside chat to check the helper, then restart chat or run repair.',
  documentInventory: 'Restore a complete document inventory and recheck.',
  additions: 'Restore the prospective addition inventory and recheck.',
  recoveryAuthority: 'Restore recovery authority and recheck.',
  stateSafety: 'Restore state-safety authority and recheck.',
  reservation: 'Restore the current reservation authority and recheck.',
  publicationScope: 'Restore publication-scope authority and recheck.',
  scopeAuthority: 'Restore the bound scope authority and recheck.',
  eventFinalization: 'Restore event-finalization authority and recheck.',
  unreservedAddition: 'Resolve the unreserved addition and recheck.',
  workspace: 'Restore workspace authority and recheck.',
  codecScope: 'Restore codec-scope authority and recheck.',
  otherAuthority: 'Restore the unavailable authority and recheck.',
};
/** The operator remedy for an unavailable capacity slot's reason, shared by the status readout and the command-line refusal. */
export function capacityRemedy(reason: CapacityReason | null): string { return capacityRestore[reason ?? 'otherAuthority']; }

const owedKeys = ['unacknowledgedEvents', 'pendingOutboxRecords', 'unfinishedOperations', 'protectedHandoffs', 'safetyObligation', 'historyDisclosure'] as const satisfies readonly (keyof CapacityOwed)[];

export function formatCapacityOwed(owed: CapacityOwed): string {
  return owedKeys.map(key => `${key}=${owed[key] ?? 'unknown'}`).join(', ');
}

function capacityRefusals(capacity: CapacityStatus): string[] {
  return capacityTransitions.flatMap(kind => {
    const slot = capacity[kind];
    if (slot.state === 'unavailable') { return [`capacity unavailable (${kind}: ${slot.reason ?? 'otherAuthority'}). ${capacityRemedy(slot.reason)}`]; }
    if (slot.state === 'exhausted') { return [`capacity exhausted (${kind}: ${slot.dimensions.join(', ')}). Actual resources or obligations must change before the measured limit can be passed; exit chat and run repair to recheck. Separate explicit operator choice: consumer bridge --abandon-undelivered abandons undelivered state and may be refused.`]; }
    return [];
  });
}

export function formatCapacity(capacity: CapacityStatus): string {
  const refused = capacityRefusals(capacity);
  const owed = formatCapacityOwed(capacity.owed);
  if (refused.length === 0) { return `capacity: no current refusal; owed: ${owed}`; }
  const guidance = capacityTransitions.some(kind => capacity[kind].state === 'exhausted')
    ? 'An unchanged retry cannot bypass a measured limit.' : 'Restore the named authority before rechecking.';
  return `${refused.join(' ')} Owed: ${owed}. ${guidance}`;
}

function formatOperational(operational: HostStatus['operational']): string {
  const warnings = operational.warnings.map(warning => `${warning.code} (detail: ${warning.detail ?? 'null'})`).join(', ') || 'none';
  const roots = [...new Set(operational.warnings.flatMap(warning => warning.code === 'pipeline-reaper-discovery-limit-exceeded'
    && (warning.detail === 'tmp' || warning.detail === 'state') ? [warning.detail] : []))];
  const remediation = roots.map(root => `Stop all companion processes, reduce the ${root} root below its discovery ceilings, and rerun.`).join(' ');
  return `operational: ${operational.state}; warnings: ${warnings}${remediation === '' ? '' : `. ${remediation}`}`;
}

const restartRemedy = 'Use /quit and restart chat to attempt recovery; if it remains unavailable, run repair after exit.';

export const adapterPackageRemedy = 'The adapter package is missing or damaged. Install it as README.md describes, then ask again.';

/** The remedy of a provider start that provider safety refused, shared by the notice and the status line. */
export function formatSafetyRefusal(remedy: SafetyRefusalRemedy): string {
  return remedy === 'retryable'
    ? 'Provider start refused: context safety is temporarily unavailable. /new rechecks it; if it stays unavailable, use /quit and run repair after exit.'
    : `Provider start refused: state safety needs startup recovery. ${restartRemedy}`;
}

/**
 * The journal/events remedy when freshness failed on a foreign entry there, or null otherwise. A capacity readout that
 * already names the same remedy suppresses it, so one status line or command output carries it once.
 */
export function formatJournalForeignEntry(status: Pick<HostStatus, 'freshness' | 'capacity'>): string | null {
  const foreign = status.freshness.state === 'failed' && status.freshness.class === 'journal' && status.freshness.reason === 'journalForeignEntry';
  const shown = capacityTransitions.some(kind => status.capacity[kind].state === 'unavailable' && status.capacity[kind].reason === 'foreignEntryJournalEvents');

  return foreign && !shown ? `The journal is unavailable. ${journalEventsForeignEntryRemedy}` : null;
}

const playSessionFaults: Readonly<Record<PlaySessionFault, string>> = {
  manifestMissing: 'the adapter has no runtime-manifest.json, so the game cannot be followed in this chat',
  manifestInvalid: 'the runtime-manifest.json of the adapter is invalid, so the game cannot be followed in this chat',
  checkFailed: 'the game process could not be checked',
  severalProcesses: 'several processes have the name of the game',
  documentDamaged: 'play-session.json is damaged; runtime/STARTUP.md says what to do',
  documentUnavailable: 'play-session.json could not be read or written',
};

function formatPlaySession({ startedAt, fault }: PlaySessionStatus): string {
  const state = startedAt === null ? 'none' : `active since ${formatLocalTime(startedAt)}`;

  return `play session: ${state}${fault === null ? '' : ` (fault: ${playSessionFaults[fault]})`}`;
}

const endPlaySessionResults: Readonly<Record<EndPlaySessionResult, string>> = {
  ended: 'The play session ended. The chat stays open, and the next question starts a new play session if the game still runs.',
  noneActive: 'No play session is active.',
  notSaved: 'The end of the play session could not be saved yet. /status shows the fault, and whether the play session is still active.',
};

export function formatStatus(status: HostStatus): string {
  const { freshness } = status;
  const failure = freshness.state === 'failed' ? ` (${freshness.class}: ${freshness.reason})` : '';
  const packageRemedy = freshness.state === 'failed' && freshness.class === 'config' && freshness.reason === 'adapter-release-corrupt' ? ` ${adapterPackageRemedy}` : '';
  const fault = status.journal.fault === null ? '' : ` (${status.journal.fault})`;
  // A live repairFailed fault means an unfinished repair that resumes only at the next chat or repair start.
  const repairRemedy = status.journal.fault === 'repairFailed' ? ` State validation waits for an unfinished repair. ${restartRemedy}` : '';
  const safetyRemedy = status.provider.safetyRefusal === null ? '' : ` ${formatSafetyRefusal(status.provider.safetyRefusal)}`;
  const journalForeignEntry = formatJournalForeignEntry(status);
  const journalRemedy = journalForeignEntry === null ? '' : ` ${journalForeignEntry}`;

  return `consumer: ${status.consumer}; state: ${freshness.state}${failure}; ${formatOperational(status.operational)}; journal: ${status.journal.state}${fault}; safety: ${status.stateSafety.state}; watcher: ${status.watcher}; provider: ${status.provider.state}; API-key source: ${credentialSourceLabel(status.provider.credentialSource)}; window recovery: ${status.windowRecovery?.state ?? 'unavailable'}; ${status.playSession === null ? '' : `${formatPlaySession(status.playSession)}; `}${formatCapacity(status.capacity)}${packageRemedy}${repairRemedy}${journalRemedy}${safetyRemedy}`;
}

export const healthyStatusLine = 'Ready: the state is fresh and the save watcher is running. /status shows the details.';

/** True when no status field calls for attention, so the client can show the short healthy line instead of every field. */
export function statusHealthy(status: HostStatus): boolean {
  return status.consumer === 'owner' && status.freshness.state === 'fresh' && status.operational.state === 'current' && status.operational.warnings.length === 0
    && status.journal.state === 'healthy' && status.journal.fault === null && status.stateSafety.state === 'ready' && status.stateSafety.correction === null
    && status.watcher === 'running' && status.provider.state === 'ready' && status.provider.safetyRefusal === null && capacityRefusals(status.capacity).length === 0
    && status.windowRecovery?.state !== 'exhausted' && (status.playSession?.fault ?? null) === null;
}

/** The status the client shows unasked: the short line while healthy, otherwise every field and remedy. /status always shows every field. */
export function formatStatusSummary(status: HostStatus): string {
  return statusHealthy(status) ? healthyStatusLine : formatStatus(status);
}

const sessionStartNotices: Readonly<Record<StartReason, string | null>> = {
  initial: null,
  requested: 'Started a new provider session.',
  resumeUnavailable: 'The provider restarted and cannot rejoin its session, so a new one started.',
  stateInvalidated: 'Earlier state context became unreliable, so a new provider session started.',
  newPlaySession: 'A new play session started, so this conversation is new. /resume reaches the earlier one.',
};

/** The line for a new provider session, or null for the one a chat start opens, which needs no notice. */
export function formatSessionStart(reason: StartReason): string | null {
  const notice = sessionStartNotices[reason];

  return notice === null ? null : `[${notice}]`;
}

/** A UTC timestamp as local date and minute, the way the player reads a clock. */
export function formatLocalTime(utc: string, zone?: string): string {
  const parts = new Intl.DateTimeFormat('sv-SE', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    .formatToParts(new Date(utc));
  const part = (type: Intl.DateTimeFormatPartTypes): string => parts.find(entry => entry.type === type)?.value ?? '';

  return `${part('year')}-${part('month')}-${part('day')} ${part('hour')}:${part('minute')}`;
}

const sessionTitleLimit = 70;

function shortTitle(title: string): string {
  const flat = title.replace(/\s+/g, ' ').trim();

  return flat.length <= sessionTitleLimit ? flat : `${flat.slice(0, sessionTitleLimit - 3).trimEnd()}...`;
}

function turnCount(turns: number): string { return turns === 1 ? '1 turn' : `${turns} turns`; }

/** The /resume listing: a numbered line per session with its last activity, title and completed turns, and the prompt to choose. */
export function formatSessionListing(listing: ListSessionsResult, zone?: string): string[] {
  if (listing.result !== 'listed') { return [listing.result === 'capabilityUnavailable' ? 'The provider cannot resume sessions.' : 'Earlier sessions cannot be listed right now.']; }
  const withheld = listing.withheld === 0 ? [] : [`${listing.withheld === 1 ? '1 earlier session is' : `${listing.withheld} earlier sessions are`} left out because the companion instructions or the state safety changed since.`];
  if (listing.sessions.length === 0) { return ['No earlier session can be resumed.', ...withheld]; }
  const rows = listing.sessions.map((session, index) => `${index + 1}. ${formatLocalTime(session.lastActiveAt, zone)}  ${shortTitle(session.title)} (${turnCount(session.turnsCompleted)})`);

  return ['Earlier sessions, latest first:', ...rows, ...withheld, 'Enter a number to resume that session, or press Enter to cancel.'];
}

const resumeFailures: Readonly<Record<Exclude<ResumeResult, 'resumed'>, string>> = {
  unknownSession: 'That session could not be resumed. The current session continues.',
  stateInvalidated: 'The state safety changed, so that session can no longer be resumed.',
  instructionsChanged: 'The companion instructions changed since that session, so it cannot be resumed.',
  turnInProgress: 'A question is still being answered. Resume after it finishes.',
  capabilityUnavailable: 'The provider cannot resume sessions.',
  providerUnavailable: 'The provider is unavailable, so the session was not resumed.',
};

export function formatResumeResult(result: ResumeResult, session: ResumableSession): string {
  return result === 'resumed' ? `[Resumed: ${shortTitle(session.title)}.]` : resumeFailures[result];
}

export interface TextClientOptions { readonly input?: Readable; readonly output?: Writable; readonly terminal?: boolean; readonly onAttached?: () => void }

// Question text keys the answers, and the dialog grammar admits any text, so no inherited accessor such as __proto__ may intercept one.
function emptyAnswers(): Record<string, string> { return Object.create(null) as Record<string, string>; }

// Rendering and input routing own no provider or state authority. Dialog answers
// remain one correlated host operation, including across a detach and reattach.
export async function runTextClient(host: SessionHostV1, options: TextClientOptions = {}): Promise<void> {
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const line = (text: string): void => { output.write(`${text}\n`); };
  let dialog: HostDialog | null = null;
  let question = 0;
  let answers = emptyAnswers();
  let running = false;
  let streamed = false;
  let quitting = false;
  let status: HostStatus | null = null;
  let shownSummary: string | null = null;
  let resumeChoices: readonly ResumableSession[] | null = null;
  const rl = createInterface({ input, output, terminal: options.terminal ?? Boolean(process.stdin.isTTY && process.stdout.isTTY) });

  const renderQuestion = (): void => {
    const current = dialog?.questions[question];
    if (current === undefined) { return; }
    line(current.question);
    current.options.forEach((option, index) => {
      line(`${index + 1}. ${option.label}: ${option.description}`);
      if (option.preview !== undefined && !current.multiSelect) { line(option.preview); }
    });
    line(current.multiSelect ? 'Choose numbers separated by commas, or enter your own answer. /cancel dismisses.' : 'Choose a number, or enter your own answer. /cancel dismisses.');
  };
  const receive = (event: HostEvent): void => {
    if (event.type === 'status.changed') {
      status = event.status;
      // The provider and watcher stop during a shutdown that the player asked for, which is nothing to report.
      if (quitting) { return; }
      const summary = formatStatusSummary(event.status);
      // A change that keeps the session healthy has nothing new to show.
      if (summary !== healthyStatusLine || shownSummary !== healthyStatusLine) { line(`[${summary}]`); }
      shownSummary = summary;
    }
    else if (event.type === 'turn.started') { running = true; streamed = false; }
    else if (event.type === 'turn.delta') { output.write(event.fragment); streamed = true; }
    else if (event.type === 'turn.completed') { running = false; if (streamed) { line(''); } else { line(event.text); } }
    else if (event.type === 'turn.failed') {
      running = false;
      if (streamed) { line(''); }
      const pendingCheck = event.code === 'stateInvalidated' && !event.retryable && status?.stateSafety.state === 'recovering'
        && status.freshness.state === 'failed' && status.freshness.class === 'journal' && status.freshness.reason === 'settlementPending';
      line(pendingCheck
        ? `State validation was interrupted. ${restartRemedy} The question was not resent.`
        : event.code === 'capacityBlocked'
          ? 'Runtime capacity blocked this turn. The current status names the refused transition and any known obligations. The question was not automatically resent.'
          : event.code === 'contextExhausted'
          ? `The attempted combined input exceeded provider capacity. ${event.retryable ? 'Another player submission may attempt a smaller context.' : 'No further attempt is currently admitted for this unchanged input.'} Changing the question, an available model choice, or /new may help; none is guaranteed.`
          : event.code === 'interrupted' && event.retryable
          ? 'Turn interrupted. A state check or the provider may still be finishing, and a new question is refused until it does. The question was not automatically resent.'
          : event.code === 'nativeHelperUnavailable'
          ? `Turn failed: ${nativeHelperReasons.unavailable} Use /quit and start chat again. The question was not automatically resent.`
          : `Turn failed: ${event.code}.`);
    } else if (event.type === 'dialog.requested') { dialog = event; question = 0; answers = emptyAnswers(); renderQuestion(); }
    else if (event.type === 'dialog.closed') { if (dialog?.dialogId === event.dialogId) { dialog = null; answers = emptyAnswers(); } }
    else if (event.type === 'context.compacted') { line('[Provider context compacted; current state is wanted again.]'); }
    else if (event.type === 'notice') {
      if (event.code === 'stateContextInvalidated') { line('[Earlier state-based guidance may be unreliable. A clean session must revalidate it.]'); }
      else if (event.code === 'providerSafetyRefused') { line(`[${formatSafetyRefusal(event.reason)}]`); }
      else if (event.code === 'agentSessionStarted') {
        const notice = formatSessionStart(event.reason);
        if (notice !== null) { line(notice); }
      }
      else { line(`[${event.code}${event.reason === null ? '' : `: ${event.reason}`}]`); }
    }
  };
  let attached: VerifiedAttachResult;
  try { attached = 'requiresVerifiedAttach' in host && host.requiresVerifiedAttach === true && 'attachVerified' in host && typeof host.attachVerified === 'function'
    ? await (host.attachVerified as (sink: typeof receive) => Promise<VerifiedAttachResult>)(receive) : host.attach(receive); }
  catch (error) { rl.close(); await host.shutdown(); throw error; }
  if (attached.result === 'attachCancelled') { rl.close(); await host.shutdown(); throw new Error('Client attachment was cancelled.'); }
  if (attached.result === 'attachStateChanged') { rl.close(); await host.shutdown(); throw new Error('Client attachment state changed during verification.'); }
  if (attached.result !== 'attached') { rl.close(); throw new Error('A presentation client is already attached.'); }
  status = attached.snapshot.status;
  options.onAttached?.();
  shownSummary = formatStatusSummary(status);
  line(shownSummary);
  line('Enter a question. /think <question>, /new, /end, /resume, /status, /quit.');
  if (attached.snapshot.openDialog !== null) { dialog = attached.snapshot.openDialog; running = true; renderQuestion(); }

  let closePromise: Promise<void> | null = null;
  const quit = (): Promise<void> => {
    quitting = true;
    closePromise ??= host.shutdown().finally(() => rl.close());
    return closePromise;
  };
  let command = Promise.resolve();
  const accept = async (text: string): Promise<void> => {
    if (quitting) { return; }
    if (text === '/quit') { await quit(); return; }
    if (text === '/status') { if (status !== null) { line(formatStatus(status)); } return; }
    if (text === '/end') { line(endPlaySessionResults[await host.endPlaySession()]); return; }
    if (dialog !== null) {
      const current = dialog.questions[question]!;
      if (text === '/cancel') { host.answerDialog({ dialogId: dialog.dialogId, cancelled: true }); return; }
      if (text.trim().length === 0) { line('An answer is required.'); return; }
      const pieces = current.multiSelect ? text.split(',').map(part => part.trim()) : [text];
      const values = pieces.map(part => /^[1-9][0-9]*$/.test(part) ? current.options[Number(part) - 1]?.label ?? part : part);
      answers[current.question] = values.join(', ');
      question += 1;
      if (question < dialog.questions.length) { renderQuestion(); }
      else {
        const result = host.answerDialog({ dialogId: dialog.dialogId, answers });
        if (result !== 'accepted') { line(`Dialog answer: ${result}.`); question = 0; answers = emptyAnswers(); renderQuestion(); }
      }
      return;
    }
    if (resumeChoices !== null) {
      const choices = resumeChoices;
      resumeChoices = null;
      const entry = text.trim();
      if (/^[0-9]+$/.test(entry)) {
        const chosen = choices[Number(entry) - 1];
        line(chosen === undefined ? 'No listed session has that number. Resume cancelled.' : formatResumeResult(await host.resumeAgentSession(chosen.providerSessionId), chosen));
        return;
      }
      // A mistyped choice must not cost a provider turn, so any other entry only ends the choice.
      line(entry.length === 0 ? 'Resume cancelled.' : 'Resume cancelled; that entry was not sent.');
      return;
    }
    if (text === '/new') { line(`New session: ${await host.startNewAgentSession()}.`); return; }
    if (text === '/resume') {
      if (running) { line(resumeFailures.turnInProgress); return; }
      const listing = await host.listAgentSessions();
      for (const shown of formatSessionListing(listing)) { line(shown); }
      if (listing.result === 'listed' && listing.sessions.length > 0) { resumeChoices = listing.sessions; }
      return;
    }
    const override = text.startsWith('/think ');
    const result = host.submitChat({ text: override ? text.slice(7) : text, questionOverride: override });
    if (result.result !== 'admitted') { line(`Question not sent: ${result.result}.`); }
  };
  rl.on('line', text => { command = command.then(() => accept(text)).catch(error => { line(`Client error: ${(error as Error).message}`); }); });
  rl.on('SIGINT', () => {
    command = command.then(async () => { if (running) { line(`Interrupt: ${await host.interrupt()}.`); } else { await quit(); } })
      .catch(error => line(`Client error: ${(error as Error).message}`));
  });
  try { await new Promise<void>(resolve => rl.once('close', resolve)); await command; quitting = true; await (closePromise ?? host.shutdown()); }
  finally { host.detach(); }
}
