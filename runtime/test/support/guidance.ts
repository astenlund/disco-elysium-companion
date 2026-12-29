import type { ClaimInput, GuidanceStorage } from '../../src/guidance/claim-store.ts';
import { emptyGuidance, parseGuidance, type GuidanceDocument } from '../../src/guidance/claim-records.ts';
import { readGameState, type GameState } from '../../src/guidance/game-state.ts';
import { parseStrictJson, stringifyJson } from '../../src/json.ts';
import { bytesHash } from '../../src/storage.ts';

export interface DigestParts {
  readonly adapterVersion?: number;
  readonly location?: string;
  readonly clock?: string;
  readonly day?: number;
  readonly money?: number;
  readonly reputation?: number;
  readonly skill?: number;
  readonly points?: number;
  readonly owned?: readonly string[];
  readonly equipped?: readonly string[];
  readonly tasks?: Readonly<Record<string, string>>;
  readonly subtasks?: Readonly<Record<string, string>>;
  readonly thoughts?: readonly string[];
  readonly kim?: boolean;
  /** The listed checks; null stands for a digest of an adapter that lists none. */
  readonly checks?: Readonly<Record<string, { readonly status?: string; readonly owner?: string | null }>> | null;
}

const objectives = (tasks: Readonly<Record<string, string>>, subtasks: Readonly<Record<string, string>> | null): unknown[] => Object.entries(tasks)
  .map(([id, title]) => ({ id, title, status: 'active', acquired: null, resolved: null, subobjectives: subtasks === null ? null : objectives(subtasks, null) }));

/** A synthetic digest in the shape of the Disco Elysium adapter. No name in it comes from the game's content. */
export function digest(parts: DigestParts = {}): string {
  const checks = parts.checks === undefined ? { 'area.first_check': { owner: 'Old Machine' } } : parts.checks;

  return JSON.stringify({ schemaVersion: 2, adapterVersion: parts.adapterVersion ?? 4, game: 'fixture', generatedAt: '2026-12-28T10:00:00.0000000Z',
    session: { day: parts.day ?? 1, time: parts.clock ?? '10:00', location: parts.location ?? 'Harbour-ext', playtimeNote: null },
    character: { level: 1, unspentPoints: parts.points ?? 0, money: { amount: parts.money ?? 5 }, vitals: [], skills: [{ name: 'Logic', value: parts.skill ?? 3, group: 'Intellect' }] },
    inventory: { owned: parts.owned ?? ['coat'], equipped: parts.equipped ?? [], highlights: [] },
    objectives: objectives(parts.tasks ?? { 'TASK.find_lamp': 'find lamp for marta' }, parts.subtasks ?? { 'TASK.ask_at_mill': 'ask at mill' }),
    extra: { party: { kimInParty: parts.kim ?? false, cunoInParty: false }, thoughts: { known: parts.thoughts ?? ['wide_sky'], cooking: [], fixed: [], forgotten: [] }, dayPhase: {}, reputation: { harbour: parts.reputation ?? 0 },
      whiteChecks: { seenOnly: 0, failed: 0, retryable: 0, ...checks === null ? {}
        : { listed: Object.fromEntries(Object.entries(checks).map(([id, check]) => [id, { skill: 'Logic', status: check.status ?? 'seenOnly', owner: check.owner ?? null }])) } } } });
}

export function gameState(parts: DigestParts = {}): GameState {
  const state = readGameState(parseStrictJson(Buffer.from(digest(parts)), 'state-event'));
  if (state === null) { throw new Error('The synthetic digest is not readable.'); }

  return state;
}

export function claimInput(change: Partial<ClaimInput> = {}): ClaimInput {
  return { kind: 'researched', subject: { kind: 'task', id: 'TASK.find_lamp' }, aspect: 'required item', value: 'coat', statement: 'The task needs the coat.', conditions: null, mentions: [],
    sources: [{ kind: 'credibleSecondary', reference: 'https://example.invalid/lamp' }], spoiler: 'safe', ...change };
}

/** Keeps the document in memory, and passes every read and write through the production parser and serializer. */
export class MemoryGuidanceStorage implements GuidanceStorage {
  bytes: Buffer | null = null;
  writes = 0;
  failure: Error | null = null;

  get document(): GuidanceDocument { return this.bytes === null ? emptyGuidance : parseGuidance(parseStrictJson(this.bytes, 'state-event')); }

  readonly read = async () => {
    if (this.bytes === null) { return { status: 'absent' as const }; }
    const sha256 = bytesHash(this.bytes);
    try { return { status: 'valid' as const, sha256, value: this.document }; }
    catch { return { status: 'invalid' as const, sha256 }; }
  };

  readonly write = async (document: GuidanceDocument, expectedSha256: string | null) => {
    if (this.failure !== null) { throw this.failure; }
    if ((this.bytes === null ? null : bytesHash(this.bytes)) !== expectedSha256) { throw new Error('The write names other content.'); }
    this.bytes = Buffer.from(stringifyJson(document, 'state-event'), 'utf8');
    this.writes++;
  };
}
