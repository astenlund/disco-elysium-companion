// The saved state of the play sessions of one adapter and one signed-in user, and the rules that change it.
import { controlChoice, controlFields, controlHash, controlInteger, controlList, controlNullable, controlToken, controlUtc, requireControl } from '../control-values.ts';
import { isObject, type JsonValue } from '../json.ts';
import { sessionIndexLimit } from '../session-records.ts';

export const playSessionFile = 'play-session.json';

/** One process of the game: Windows can reuse the number, but not together with the creation time. */
export interface GameProcess { readonly pid: number; readonly created: string }
export type PlaySessionState =
  | { readonly kind: 'active'; readonly playSessionId: string; readonly process: GameProcess; readonly startedAt: string }
  | { readonly kind: 'signedOff'; readonly process: GameProcess }
  | { readonly kind: 'none' };
export interface PlaySessionEnd {
  readonly sessionCloseId: string;
  readonly playSessionId: string;
  readonly cause: 'processExit' | 'signOff';
  readonly process: GameProcess;
  readonly startedAt: string;
  readonly endedAt: string;
  /** When the chat that noticed the end last saw the process run, or null when that chat never saw it. The game exited after that. */
  readonly lastSeenAt: string | null;
}
export interface Conversation { readonly providerId: string; readonly providerSessionId: string }
/** The play session in which the player last asked a question in the conversation, or null when no question belongs to one. */
export interface ConversationPlaySession extends Conversation { readonly playSessionId: string | null }
export interface PlaySessionDocument {
  readonly playSessionVersion: 1;
  /** When the runtime created the document. No older conversation can have belonged to a play session. */
  readonly createdAt: string;
  readonly state: PlaySessionState;
  readonly ends: readonly PlaySessionEnd[];
  readonly conversations: readonly ConversationPlaySession[];
}
export type GameObservation = { readonly kind: 'running'; readonly process: GameProcess } | { readonly kind: 'notRunning' };

export const newPlaySessions = (createdAt: string): PlaySessionDocument => ({ playSessionVersion: 1, createdAt, state: { kind: 'none' }, ends: [], conversations: [] });

export const sameProcess = (left: GameProcess, right: GameProcess): boolean => left.pid === right.pid && left.created === right.created;
export const sameConversation = (left: Conversation, right: Conversation): boolean => left.providerId === right.providerId && left.providerSessionId === right.providerSessionId;

export function parseGameProcess(value: JsonValue): GameProcess {
  const item = controlFields(value, ['pid', 'created']);
  requireControl(typeof item['created'] === 'string' && /^[1-9][0-9]{0,18}$/.test(item['created']));

  return Object.freeze({ pid: controlInteger(item['pid'], 1, 2147483647), created: item['created'] });
}

function parseState(value: JsonValue): PlaySessionState {
  requireControl(isObject(value));
  const kind = controlChoice(value['kind'], ['active', 'signedOff', 'none']);
  if (kind === 'none') { controlFields(value, ['kind']); return Object.freeze({ kind }); }
  if (kind === 'signedOff') { return Object.freeze({ kind, process: parseGameProcess(controlFields(value, ['kind', 'process'])['process']!) }); }
  const item = controlFields(value, ['kind', 'playSessionId', 'process', 'startedAt']);

  return Object.freeze({ kind, playSessionId: controlHash(item['playSessionId'], 32), process: parseGameProcess(item['process']!), startedAt: controlUtc(item['startedAt']) });
}

function parseEnd(value: JsonValue): PlaySessionEnd {
  const item = controlFields(value, ['sessionCloseId', 'playSessionId', 'cause', 'process', 'startedAt', 'endedAt', 'lastSeenAt']);

  return Object.freeze({ sessionCloseId: controlHash(item['sessionCloseId'], 32), playSessionId: controlHash(item['playSessionId'], 32),
    cause: controlChoice(item['cause'], ['processExit', 'signOff']), process: parseGameProcess(item['process']!),
    startedAt: controlUtc(item['startedAt']), endedAt: controlUtc(item['endedAt']), lastSeenAt: controlNullable(item['lastSeenAt'], controlUtc) });
}

export function parsePlaySessions(value: JsonValue): PlaySessionDocument {
  const item = controlFields(value, ['playSessionVersion', 'createdAt', 'state', 'ends', 'conversations']);
  requireControl(controlInteger(item['playSessionVersion']) === 1);
  const state = parseState(item['state']!);
  const ends = controlList(item['ends'], parseEnd);
  const conversations = controlList(item['conversations'], entry => {
    const fields = controlFields(entry, ['providerId', 'providerSessionId', 'playSessionId']);

    return Object.freeze({ providerId: controlToken(fields['providerId']), providerSessionId: controlToken(fields['providerSessionId']), playSessionId: controlNullable(fields['playSessionId'], id => controlHash(id, 32)) });
  });
  // A play session ends exactly once, and an active one has not ended.
  const ended = new Set(ends.map(end => end.playSessionId));
  requireControl(ended.size === ends.length && new Set(ends.map(end => end.sessionCloseId)).size === ends.length);
  requireControl(state.kind !== 'active' || !ended.has(state.playSessionId));
  requireControl(conversations.length <= sessionIndexLimit
    && new Set(conversations.map(entry => JSON.stringify([entry.providerId, entry.providerSessionId]))).size === conversations.length);

  return Object.freeze({ playSessionVersion: 1, createdAt: controlUtc(item['createdAt']), state, ends, conversations });
}

/** What a check found, or null when several processes have the name and the saved state names none of them. */
export function observeGame(processes: readonly GameProcess[], state: PlaySessionState): GameObservation | null {
  const known = state.kind === 'none' ? undefined : processes.find(process => sameProcess(process, state.process));
  const process = known ?? (processes.length === 1 ? processes[0] : undefined);
  if (process !== undefined) { return { kind: 'running', process }; }

  return processes.length === 0 ? { kind: 'notRunning' } : null;
}

export interface CheckContext {
  /** The player asks a question, which starts a new play session after a sign-off. */
  readonly question: boolean;
  /** When this chat last saw the process of the active play session run, or null. */
  readonly lastSeenAt: string | null;
  readonly at: string;
  readonly mint: () => string;
}

type EndContext = Pick<CheckContext, 'lastSeenAt' | 'at' | 'mint'>;

function endActive(document: PlaySessionDocument, cause: PlaySessionEnd['cause'], next: PlaySessionState, { lastSeenAt, at, mint }: EndContext): PlaySessionDocument {
  const { state } = document;
  if (state.kind !== 'active') { return { ...document, state: next }; }
  const end: PlaySessionEnd = { sessionCloseId: mint(), playSessionId: state.playSessionId, cause, process: state.process, startedAt: state.startedAt, endedAt: at, lastSeenAt };

  return { ...document, state: next, ends: [...document.ends, end] };
}

/** Applies one check to the saved state. A check that changes nothing returns the same document. */
export function applyCheck(document: PlaySessionDocument, observation: GameObservation, context: CheckContext): PlaySessionDocument {
  const { state } = document;
  const { at, mint, question } = context;
  if (observation.kind === 'notRunning') {
    return state.kind === 'none' ? document : endActive(document, 'processExit', { kind: 'none' }, context);
  }
  const { process } = observation;
  if (state.kind !== 'none' && sameProcess(state.process, process) && (state.kind === 'active' || !question)) { return document; }

  return endActive(document, 'processExit', { kind: 'active', playSessionId: mint(), process, startedAt: at }, context);
}

/** Ends the active play session because the player signed off, or returns the same document when none is active. */
export function applySignOff(document: PlaySessionDocument, context: EndContext): PlaySessionDocument {
  const { state } = document;

  return state.kind === 'active' ? endActive(document, 'signOff', { kind: 'signedOff', process: state.process }, context) : document;
}

/** Records the play session of a conversation as the latest entry, and keeps as many as `/resume` can offer. */
export function assignConversation(document: PlaySessionDocument, entry: ConversationPlaySession): PlaySessionDocument {
  const latest = document.conversations.at(-1);
  if (latest !== undefined && sameConversation(latest, entry) && latest.playSessionId === entry.playSessionId) { return document; }
  const others = document.conversations.filter(item => !sameConversation(item, entry));

  return { ...document, conversations: [...others.slice(-(sessionIndexLimit - 1)), entry] };
}
