/** One timed call that a turn made, on the clock of the process that ran the turn. */
export interface Span { readonly name: string; readonly startMs: number; readonly endMs: number }

/** The raw timing of one completed turn. */
export interface TimedTurn {
  readonly submittedMs: number;
  /** When the client received the first text of the answer; null when the provider streamed none. */
  readonly firstTextMs: number | null;
  readonly completedMs: number;
  /** When the host had finished the turn's bookkeeping and could take the next question. */
  readonly finishedMs: number;
  readonly spans: readonly Span[];
}

/**
 * The phases of one turn in milliseconds. The phases from `readSave` to `otherWork` do not overlap and add up to
 * `untilAnswer`; `coreProcess` is the part of `readSave` and `settleJournal` that ran in the state core's own process, and
 * `untilFirstText` is a point within the model's phase. `helperWait` is the time, over the whole turn, in which at least one
 * request to the native helper was in progress.
 */
export interface TurnPhases {
  readonly readSave: number;
  readonly settleJournal: number;
  readonly otherAcquisition: number;
  readonly prepareContext: number;
  readonly send: number;
  readonly model: number;
  readonly otherWork: number;
  readonly untilAnswer: number;
  readonly bookkeeping: number;
  readonly coreProcess: number;
  readonly untilFirstText: number | null;
  readonly helperWait: number;
}

/** Span names that latency-main.ts records. A `core:` span is one run of the state core's program, a `helper:` span one native helper request. */
export const spanNames = { acquire: 'acquire', publish: 'publish', drain: 'drain', preview: 'preview', prepare: 'prepare', markSent: 'markSent', copyForSend: 'copyForSend' } as const;
const corePrefix = 'core:';
const helperPrefix = 'helper:';

/** The time that at least one of the spans covers. */
function covered(spans: readonly Span[]): number {
  let sum = 0;
  let coveredUntil = -Infinity;
  for (const span of [...spans].sort((left, right) => left.startMs - right.startMs)) {
    sum += Math.max(0, span.endMs - Math.max(span.startMs, coveredUntil));
    coveredUntil = Math.max(coveredUntil, span.endMs);
  }

  return sum;
}

const helperSpans = (turn: TimedTurn): readonly Span[] => turn.spans.filter(span => span.name.startsWith(helperPrefix) && span.startMs >= turn.submittedMs && span.endMs <= turn.finishedMs);
/** How many requests the turn sent to the native helper. */
export const helperRequests = (turn: TimedTurn): number => helperSpans(turn).length;

export function phasesOf(turn: TimedTurn): TurnPhases {
  const answered = turn.spans.filter(span => span.startMs >= turn.submittedMs && span.endMs <= turn.completedMs);
  const total = (matches: (name: string) => boolean): number => answered.filter(span => matches(span.name)).reduce((sum, span) => sum + span.endMs - span.startMs, 0);
  const named = (...names: readonly string[]): number => total(name => names.includes(name));
  const copied = answered.filter(span => span.name === spanNames.copyForSend).at(-1);
  if (copied === undefined) { throw new Error('The turn records no send, so its phases are unknown.'); }
  const readSave = named(spanNames.publish);
  const settleJournal = named(spanNames.drain);
  const acquire = named(spanNames.acquire);
  const prepareContext = named(spanNames.preview, spanNames.prepare);
  const send = named(spanNames.markSent, spanNames.copyForSend);
  // The provider receives the prompt right after its send-time copy, so its own time runs from there to the complete answer.
  const model = turn.completedMs - copied.endMs;
  const untilAnswer = turn.completedMs - turn.submittedMs;

  return { readSave, settleJournal, otherAcquisition: acquire - readSave - settleJournal, prepareContext, send, model,
    otherWork: untilAnswer - acquire - prepareContext - send - model, untilAnswer, bookkeeping: turn.finishedMs - turn.completedMs,
    coreProcess: total(name => name.startsWith(corePrefix)), untilFirstText: turn.firstTextMs === null ? null : turn.firstTextMs - turn.submittedMs,
    helperWait: covered(helperSpans(turn)) };
}

export interface Spread { readonly count: number; readonly min: number; readonly median: number; readonly max: number }

/** The spread of the values that were measured, or null when none was. */
export function spread(values: readonly (number | null)[]): Spread | null {
  const sorted = values.filter(value => value !== null).sort((left, right) => left - right);
  if (sorted.length === 0) { return null; }
  const middle = sorted.length / 2;
  const median = sorted.length % 2 === 1 ? sorted[Math.floor(middle)]! : (sorted[middle - 1]! + sorted[middle]!) / 2;

  return { count: sorted.length, min: sorted[0]!, median, max: sorted.at(-1)! };
}
