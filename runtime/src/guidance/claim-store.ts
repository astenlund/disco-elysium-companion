import { randomBytes } from 'node:crypto';

import { stringifyJson, utcNow } from '../json.ts';
import type { StoredDocument } from '../storage.ts';
import { derivedRules, emptyGuidance, parseGuidance, type CheckNote, type Claim, type ClaimContent, type ClaimSource, type Confidence, type GuidanceDocument, type MentionableKind,
  type PlaceNote, type Preference, type Reference } from './claim-records.ts';
import { isReleased, sameText, sameWords } from './disclosure.ts';
import { stateInputHash, type GameState } from './game-state.ts';

export const guidanceFile = 'guidance.json';
/** Far above what one game needs, and far below the storage budget of the document. */
const maximumClaims = 4000;
const maximumBytes = 8 * 1024 * 1024;
/** Keeps one query result well inside the size at which the hosted session stops showing a tool result whole. */
const maximumResultBytes = 40_000;

/** The guidance store cannot be used now. The message is written for the model. */
export class GuidanceUnavailableError extends Error { override readonly name = 'GuidanceUnavailableError'; }
/** The store refuses what the model asked it to save. The message tells the model what to correct. */
export class GuidanceInputError extends Error { override readonly name = 'GuidanceInputError'; }

export type ClaimInput = ClaimContent;
export interface SaveInput {
  readonly claims?: readonly ClaimInput[];
  readonly mentioned?: readonly Reference<MentionableKind>[];
  readonly preferences?: { readonly add?: readonly string[]; readonly remove?: readonly string[] };
}
export interface SavedClaim {
  readonly claimId: string;
  /** Whether the claim took the place of one that the model may see. */
  readonly outcome: 'added' | 'replaced';
  readonly confidence: Confidence;
  readonly disputed: boolean;
}
export interface SaveResult { readonly claims: readonly SavedClaim[]; readonly preferences: readonly Preference[] }
export interface QueryInput { readonly subjects?: readonly Reference[]; readonly after?: number }
export interface QueriedClaim extends ClaimContent {
  readonly claimId: string;
  readonly researchedAt: string;
  readonly confidence: Confidence;
  /** Another claim that the model may see gives a different answer to the same question. */
  readonly disputed: boolean;
  /** Live save evidence supports this side of the dispute, and no other side has save evidence that is as recent, so it wins. */
  readonly prevails: boolean;
  /** The parts of the state that have changed since the claim was derived. */
  readonly staleBecauseOf: readonly string[];
  readonly needsRevalidation: boolean;
}
export interface QueryResult {
  readonly claims: readonly QueriedClaim[];
  readonly withheld: boolean;
  /** The value of `after` that continues a result too large for one answer. */
  readonly next: number | null;
  readonly preferences: readonly Preference[];
}

/** The two operations that the runtime offers to the hosted session. */
export interface Guidance {
  query(input: QueryInput): Promise<QueryResult>;
  save(input: SaveInput): Promise<SaveResult>;
}

/** Where the store keeps its document. A write names the content that it replaces. */
export interface GuidanceStorage {
  readonly read: () => Promise<StoredDocument<GuidanceDocument>>;
  readonly write: (document: GuidanceDocument, expectedSha256: string | null) => Promise<void>;
}

const mintId = (): string => randomBytes(16).toString('hex');
const same = (left: Reference, right: Reference): boolean => left.kind === right.kind && left.id === right.id;

/** A primary source or live save evidence gives high confidence, one credible secondary source gives medium. */
export function confidenceOf(sources: readonly ClaimSource[]): Confidence {
  if (sources.some(source => source.kind === 'save' || source.kind === 'primary')) { return 'high'; }

  return sources.some(source => source.kind === 'credibleSecondary') ? 'medium' : 'low';
}

/** Whether two researched claims answer the same question under the same conditions. */
function sameQuestion(left: ClaimContent, right: ClaimContent): boolean {
  return left.kind === 'researched' && right.kind === 'researched' && same(left.subject, right.subject) && sameText(left.aspect, right.aspect) && sameText(left.conditions, right.conditions);
}

const fromSave = (claim: Claim): boolean => claim.sources.some(source => source.kind === 'save');

function inputHash(input: keyof NonNullable<Claim['derivedFrom']>['inputs'], subject: Reference, state: GameState): string {
  return input === 'check' ? stateInputHash(state.checks.get(subject.id)?.status) : state.inputs[input];
}

function changedInputs(claim: Claim, state: GameState): readonly string[] {
  return Object.entries(claim.derivedFrom?.inputs ?? {})
    .filter(([input, hash]) => inputHash(input as Parameters<typeof inputHash>[0], claim.subject, state) !== hash).map(([input]) => input);
}

function admitClaim(input: ClaimInput): void {
  if (input.kind === 'researched') {
    if (input.aspect === null || input.value === null) { throw new GuidanceInputError('A researched claim needs an aspect and a value.'); }
    return;
  }
  const { subject } = derivedRules[input.kind];
  if (input.subject.kind !== subject) { throw new GuidanceInputError(`A claim of the kind ${input.kind} must have a ${subject} as its subject.`); }
  if (input.aspect !== null || input.value !== null) {
    throw new GuidanceInputError(`A claim of the kind ${input.kind} takes no aspect and no value. It replaces the earlier claim of its kind about the subject.`);
  }
}

/**
 * The store of guidance claims for one adapter and one principal. The caller runs its operations one at a time. The store
 * decides from the state of the latest acquisition, and it withholds every claim while no such state exists.
 */
export class ClaimStore {
  private readonly storage: GuidanceStorage;
  private state: GameState | null = null;
  /** The notes of every acquisition in this process. Each read adds them to the document, so that the next successful write keeps them after a failed one. */
  private readonly notes = { checks: new Map<string, CheckNote>(), places: new Map<string, PlaceNote>() };

  constructor(storage: GuidanceStorage) { this.storage = storage; }

  /** Reads the document and adds the notes that it does not hold. `noted` says whether there were any. */
  private async load(): Promise<{ readonly document: GuidanceDocument; readonly sha256: string | null; readonly noted: boolean }> {
    const stored = await this.storage.read();
    if (stored.status === 'invalid') { throw new GuidanceUnavailableError('The stored research is damaged, so it was neither read nor changed.'); }
    const { value, sha256 } = stored.status === 'absent' ? { value: emptyGuidance, sha256: null } : stored;
    const checks = new Map(value.checks.map(check => [check.id, check]));
    const places = new Map(value.places.map(place => [place.id, place]));
    let noted = false;
    for (const check of this.notes.checks.values()) {
      const earlier = checks.get(check.id);
      if (earlier !== undefined && (earlier.owner !== null || check.owner === null)) { continue; }
      checks.set(check.id, { ...check, notedAt: earlier?.notedAt ?? check.notedAt });
      noted = true;
    }
    for (const place of this.notes.places.values()) {
      if (places.has(place.id)) { continue; }
      places.set(place.id, place);
      noted = true;
    }

    return { document: noted ? { ...value, checks: [...checks.values()], places: [...places.values()] } : value, sha256, noted };
  }

  private async publish(document: GuidanceDocument, sha256: string | null): Promise<void> {
    if (document.claims.length > maximumClaims || Buffer.byteLength(stringifyJson(document, 'state-event'), 'utf8') > maximumBytes) {
      throw new GuidanceUnavailableError('The store of research is full, so nothing was saved.');
    }
    await this.storage.write(document, sha256);
  }

  /**
   * Takes the state of an acquisition, or null when the acquisition gave none, and notes the listed checks and the current
   * area. The state and the notes count at once, also when the notes cannot be written. The next successful write then keeps them.
   */
  async observe(state: GameState | null): Promise<void> {
    this.state = state;
    if (state === null) { return; }
    const { checks, places } = this.notes;
    const notedAt = utcNow();
    for (const [id, { owner }] of state.checks) {
      const earlier = checks.get(id);
      checks.set(id, { id, owner: owner ?? earlier?.owner ?? null, notedAt: earlier?.notedAt ?? notedAt });
    }
    if (state.area !== null && !places.has(state.area)) { places.set(state.area, { id: state.area, notedAt }); }
    const { document, sha256, noted } = await this.load();
    if (noted) { await this.publish(document, sha256); }
  }

  async query(input: QueryInput): Promise<QueryResult> {
    const { document } = await this.load();
    const { state } = this;
    const wanted = input.subjects === undefined ? document.claims
      : document.claims.filter(claim => [claim.subject, ...claim.mentions].some(reference => input.subjects!.some(subject => subject.kind === reference.kind
        && (subject.id === reference.id || (subject.kind === 'character' || subject.kind === 'place') && sameWords(subject.id, reference.id)))));
    // A dispute counts only claims that the model may see, because the mark would otherwise tell it about a withheld claim.
    const visible = state === null ? [] : document.claims.filter(claim => isReleased(claim, state, document));
    const released = visible.filter(claim => wanted.includes(claim));
    const claims: QueriedClaim[] = [];
    let next: number | null = null;
    let bytes = 0;
    for (let index = input.after ?? 0; state !== null && index < released.length; index++) {
      const claim = this.describe(released[index]!, state, visible);
      bytes += Buffer.byteLength(JSON.stringify(claim), 'utf8');
      if (claims.length > 0 && bytes > maximumResultBytes) { next = index; break; }
      claims.push(claim);
    }

    return { claims, withheld: released.length < wanted.length, next, preferences: document.preferences };
  }

  private describe(claim: Claim, state: GameState, visible: readonly Claim[]): QueriedClaim {
    const { derivedFrom: _, adapterVersion, ...content } = claim;
    const others = visible.filter(other => other !== claim && sameQuestion(other, claim));

    return { ...content, disputed: others.length > 0, prevails: others.length > 0 && fromSave(claim) && !others.some(other => fromSave(other) && other.researchedAt >= claim.researchedAt),
      staleBecauseOf: changedInputs(claim, state), needsRevalidation: adapterVersion !== state.adapterVersion };
  }

  /** Saves everything in the input or nothing. `researchedAt` is the time of the research, which is now unless the caller moves older research. */
  async save(input: SaveInput, researchedAt = utcNow()): Promise<SaveResult> {
    const { document, sha256 } = await this.load();
    let claims = document.claims;
    const saved: { readonly claim: Claim; readonly outcome: SavedClaim['outcome'] }[] = [];
    for (const content of input.claims ?? []) {
      const { state } = this;
      if (state === null) { throw new GuidanceUnavailableError('The current game state is unavailable, so no claim was saved.'); }
      admitClaim(content);
      const claim: Claim = { ...content, claimId: mintId(), researchedAt, confidence: confidenceOf(content.sources), adapterVersion: state.adapterVersion,
        derivedFrom: content.kind === 'researched' ? null : { generatedAt: state.generatedAt,
          inputs: Object.fromEntries(derivedRules[content.kind].inputs.map(name => [name, inputHash(name, content.subject, state)])) } };
      const replaced = claims.filter(earlier => claim.kind === 'researched' ? sameQuestion(earlier, claim) && sameText(earlier.value, claim.value)
        : earlier.kind === claim.kind && same(earlier.subject, claim.subject));
      saved.push({ claim, outcome: replaced.some(earlier => isReleased(earlier, state, document)) ? 'replaced' : 'added' });
      claims = [...claims.filter(earlier => !replaced.includes(earlier)), claim];
    }
    const savedAt = utcNow();
    const mentions = [...document.mentions];
    for (const { kind, id } of input.mentioned ?? []) {
      if (!mentions.some(mention => mention.kind === kind && mention.id === id)) { mentions.push({ kind, id, recordedAt: savedAt }); }
    }
    const removed = input.preferences?.remove ?? [];
    const unknown = removed.find(id => !document.preferences.some(preference => preference.preferenceId === id));
    if (unknown !== undefined) { throw new GuidanceInputError(`No preference has the id ${unknown}.`); }
    const preferences = document.preferences.filter(preference => !removed.includes(preference.preferenceId));
    for (const text of input.preferences?.add ?? []) {
      if (!preferences.some(preference => sameWords(preference.text, text))) { preferences.push({ preferenceId: mintId(), text, savedAt }); }
    }
    const next: GuidanceDocument = { ...document, claims, mentions, preferences };
    await this.publish(next, sha256);
    const { state } = this;

    return { preferences, claims: saved.filter(({ claim }) => claims.includes(claim)).map(({ claim, outcome }) => ({ claimId: claim.claimId, outcome, confidence: claim.confidence,
      disputed: state !== null && claims.some(other => other !== claim && sameQuestion(other, claim) && isReleased(other, state, next)) })) };
  }
}

/** The document that the store keeps in the runtime's data folder. `mutation` runs each write under its own reservation. */
export function guidanceStorage(storage: { read(relative: string, profile: 'state-event', parse: typeof parseGuidance): Promise<StoredDocument<GuidanceDocument>>;
  write(relative: string, value: unknown, profile: 'state-event', expectedSha256: string | null): Promise<string> }, mutation: <T>(action: () => Promise<T>) => Promise<T>): GuidanceStorage {
  return { read: () => storage.read(guidanceFile, 'state-event', parseGuidance),
    write: async (document, expectedSha256) => { await mutation(() => storage.write(guidanceFile, document, 'state-event', expectedSha256)); } };
}
