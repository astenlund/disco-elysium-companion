import { controlChoice, controlFields, controlHash, controlInteger, controlList, controlNullable, controlUtc, requireControl } from '../control-values.ts';
import type { JsonValue } from '../json.ts';
import { stateInputs, type StateInput } from './game-state.ts';

export const subjectKinds = ['task', 'thought', 'item', 'check'] as const;
export const referenceKinds = [...subjectKinds, 'character', 'place'] as const;
/** What the player can make known by naming it. */
export const mentionableKinds = ['check', 'character', 'place'] as const;
export const claimKinds = ['researched', 'loadout', 'thoughtRecommendation', 'taskAdvice'] as const;
export const sourceKinds = ['save', 'primary', 'credibleSecondary', 'other'] as const;
export const spoilerClasses = ['safe', 'unsafe'] as const;
export const confidences = ['high', 'medium', 'low'] as const;

export type SubjectKind = typeof subjectKinds[number];
export type ReferenceKind = typeof referenceKinds[number];
export type MentionableKind = typeof mentionableKinds[number];
export type ClaimKind = typeof claimKinds[number];
export type DerivedKind = Exclude<ClaimKind, 'researched'>;
export type Confidence = typeof confidences[number];

export interface Reference<K extends ReferenceKind = ReferenceKind> { readonly kind: K; readonly id: string }
export interface ClaimSource { readonly kind: typeof sourceKinds[number]; readonly reference: string }

export interface ClaimContent {
  readonly kind: ClaimKind;
  readonly subject: Reference<SubjectKind>;
  /** The one question that a researched claim answers, and the short answer. Both are null on a derived claim. */
  readonly aspect: string | null;
  readonly value: string | null;
  readonly statement: string;
  readonly conditions: string | null;
  /** Everything that the claim names besides its subject. */
  readonly mentions: readonly Reference[];
  readonly sources: readonly ClaimSource[];
  readonly spoiler: typeof spoilerClasses[number];
}

export interface Claim extends ClaimContent {
  readonly claimId: string;
  readonly researchedAt: string;
  readonly confidence: Confidence;
  readonly adapterVersion: number;
  /** The state that a derived claim used, as one hash for each part; null on a researched claim. */
  readonly derivedFrom: { readonly generatedAt: string; readonly inputs: Partial<Readonly<Record<StateInput | 'check', string>>> } | null;
}

export interface Preference { readonly preferenceId: string; readonly text: string; readonly savedAt: string }
export interface MentionRecord extends Reference<MentionableKind> { readonly recordedAt: string }
export interface CheckNote { readonly id: string; readonly owner: string | null; readonly notedAt: string }
export interface PlaceNote { readonly id: string; readonly notedAt: string }

export interface GuidanceDocument {
  readonly guidanceVersion: 1;
  readonly claims: readonly Claim[];
  readonly preferences: readonly Preference[];
  readonly mentions: readonly MentionRecord[];
  readonly checks: readonly CheckNote[];
  readonly places: readonly PlaceNote[];
}

export const emptyGuidance: GuidanceDocument = Object.freeze({ guidanceVersion: 1, claims: [], preferences: [], mentions: [], checks: [], places: [] });

/**
 * The kind of subject that each derived claim is about, and every part of the state that such a claim can use. Only the parts
 * that decide the outcome of a check matter for a loadout. Advice about a thought or a task can rest on any part.
 */
export const derivedRules: Readonly<Record<DerivedKind, { readonly subject: SubjectKind; readonly inputs: readonly (StateInput | 'check')[] }>> = {
  loadout: { subject: 'check', inputs: ['skills', 'inventory', 'thoughts', 'party', 'check'] },
  thoughtRecommendation: { subject: 'thought', inputs: stateInputs },
  taskAdvice: { subject: 'task', inputs: stateInputs },
};

const nonempty = (value: JsonValue | undefined): string => { requireControl(typeof value === 'string' && value.length > 0); return value; };

function parseReference<const K extends readonly ReferenceKind[]>(value: JsonValue | undefined, kinds: K): Reference<K[number]> {
  const item = controlFields(value, ['kind', 'id']);

  return { kind: controlChoice(item['kind'], kinds), id: nonempty(item['id']) };
}

function parseDerivedFrom(value: JsonValue): NonNullable<Claim['derivedFrom']> {
  const item = controlFields(value, ['generatedAt', 'inputs']);
  const inputs = item['inputs'];
  requireControl(inputs !== null && typeof inputs === 'object' && !Array.isArray(inputs));

  return { generatedAt: nonempty(item['generatedAt']),
    inputs: Object.fromEntries(Object.entries(inputs).map(([name, hash]) => [controlChoice(name, [...stateInputs, 'check'] as const), controlHash(hash)])) };
}

function parseClaim(value: JsonValue): Claim {
  const item = controlFields(value, ['claimId', 'kind', 'subject', 'aspect', 'value', 'statement', 'conditions', 'mentions', 'sources', 'spoiler', 'researchedAt', 'confidence',
    'adapterVersion', 'derivedFrom']);
  const claim: Claim = {
    claimId: controlHash(item['claimId'], 32), kind: controlChoice(item['kind'], claimKinds), subject: parseReference(item['subject'], subjectKinds),
    aspect: controlNullable(item['aspect'], nonempty), value: controlNullable(item['value'], nonempty), statement: nonempty(item['statement']),
    conditions: controlNullable(item['conditions'], nonempty), mentions: controlList(item['mentions'], mention => parseReference(mention, referenceKinds)),
    sources: controlList(item['sources'], source => {
      const fields = controlFields(source, ['kind', 'reference']);

      return { kind: controlChoice(fields['kind'], sourceKinds), reference: nonempty(fields['reference']) };
    }),
    spoiler: controlChoice(item['spoiler'], spoilerClasses), researchedAt: controlUtc(item['researchedAt']), confidence: controlChoice(item['confidence'], confidences),
    adapterVersion: controlInteger(item['adapterVersion']), derivedFrom: controlNullable(item['derivedFrom'], parseDerivedFrom),
  };
  const derived = claim.kind !== 'researched';
  requireControl((claim.derivedFrom !== null) === derived && (claim.aspect === null) === derived && (claim.value === null) === derived);

  return claim;
}

export function parseGuidance(value: JsonValue): GuidanceDocument {
  const item = controlFields(value, ['guidanceVersion', 'claims', 'preferences', 'mentions', 'checks', 'places']);
  requireControl(controlInteger(item['guidanceVersion']) === 1);
  const document: GuidanceDocument = {
    guidanceVersion: 1,
    claims: controlList(item['claims'], parseClaim),
    preferences: controlList(item['preferences'], entry => {
      const fields = controlFields(entry, ['preferenceId', 'text', 'savedAt']);

      return { preferenceId: controlHash(fields['preferenceId'], 32), text: nonempty(fields['text']), savedAt: controlUtc(fields['savedAt']) };
    }),
    mentions: controlList(item['mentions'], entry => {
      const fields = controlFields(entry, ['kind', 'id', 'recordedAt']);

      return { kind: controlChoice(fields['kind'], mentionableKinds), id: nonempty(fields['id']), recordedAt: controlUtc(fields['recordedAt']) };
    }),
    checks: controlList(item['checks'], entry => {
      const fields = controlFields(entry, ['id', 'owner', 'notedAt']);

      return { id: nonempty(fields['id']), owner: controlNullable(fields['owner'], nonempty), notedAt: controlUtc(fields['notedAt']) };
    }),
    places: controlList(item['places'], entry => {
      const fields = controlFields(entry, ['id', 'notedAt']);

      return { id: nonempty(fields['id']), notedAt: controlUtc(fields['notedAt']) };
    }),
  };
  const ids = [...document.claims.map(claim => claim.claimId), ...document.preferences.map(preference => preference.preferenceId)];
  requireControl(new Set(ids).size === ids.length);

  return document;
}
