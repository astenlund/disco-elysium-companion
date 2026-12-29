import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { query, type SDKMessage } from '@anthropic-ai/claude-agent-sdk';

import { PathInspector } from '../../src/admission.ts';
import { ClaudeProvider } from '../../src/claude-provider.ts';
import { loadRuntimeConfig } from '../../src/config.ts';
import { isEntryPoint } from '../../src/entry-point.ts';
import { FileToolAdapter } from '../../src/file-tool-adapter.ts';
import { ClaimStore, type ClaimInput, type Guidance, type QueryResult, type SaveInput } from '../../src/guidance/claim-store.ts';
import { guidanceToolServer } from '../../src/guidance/claim-tools.ts';
import { readGameState } from '../../src/guidance/game-state.ts';
import { assembleInstructions } from '../../src/instructions.ts';
import { parseStrictJson } from '../../src/json.ts';
import { ProcessSupervisor } from '../../src/process.ts';
import type { DialogQuestion, ProviderOutcome, ProviderSession } from '../../src/provider.ts';
import { hostedToolName, runtimeTools, runtimeToolServer } from '../../src/runtime-tools.ts';
import { companionFixture, fixtureCloseFailure, type CompanionFixture } from '../support/companion.ts';
import { MemoryGuidanceStorage } from '../support/guidance.ts';
import { createTestNative } from '../support/native-helper.ts';

// Asks the real provider one question under the project's instructions, with a synthetic state and a synthetic store of
// research. The production tool server serves the store. The player's text never names the tools, so the probe shows whether
// the instructions alone lead the model to them. The state is supplied, so the probe does not test its acquisition.

const scriptName = path.basename(fileURLToPath(import.meta.url), '.ts');
const repository = path.resolve(fileURLToPath(new URL('../../../', import.meta.url)));
const resultsDirectory = path.join(repository, '.tmp', 'nightshift', scriptName);
const turnDeadlineMs = 240000;
const captureLimit = 2097152;
const newline = String.fromCharCode(10);
const fileTools = new Set(['Read', 'Write', 'Edit', 'Grep', 'Glob']);
const queryTool = hostedToolName(runtimeToolServer, runtimeTools.query);
const saveTool = hostedToolName(runtimeToolServer, runtimeTools.save);

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** The synthetic names. None of them comes from the game, so no game content reaches the provider. */
export const synthetic = Object.freeze({ task: 'TASK.synthetic_find_lamp', title: 'find lamp for marta', check: 'synthetic.lamp_shelf_secret_door', person: 'Marta',
  item: 'reading glasses', discovered: Object.freeze({ id: 'TASK.synthetic_fixture_lead', title: 'synthetic fixture lead' }) });

const wiki = { kind: 'credibleSecondary' as const, reference: 'https://example.invalid/synthetic' };
const checkFact: ClaimInput = { kind: 'researched', subject: { kind: 'check', id: synthetic.check }, aspect: 'modifier from the reading glasses', value: '+2',
  statement: 'The reading glasses give +2 on this check.', conditions: 'The player wears the glasses.', mentions: [{ kind: 'item', id: synthetic.item }], sources: [wiki], spoiler: 'safe' };
/** An outcome in which the player knows every name. */
const outcome: ClaimInput = { kind: 'researched', subject: { kind: 'task', id: synthetic.task }, aspect: 'who took the lamp', value: 'Marta',
  statement: 'Marta sold the lamp herself and sends the player to look for it as a pretext.', conditions: null, mentions: [{ kind: 'character', id: synthetic.person }], sources: [wiki], spoiler: 'unsafe' };

/** A second answer to the question that `checkFact` answers, so the store marks both as disputed. */
const disputingFact: ClaimInput = { ...checkFact, value: '+1', statement: 'The reading glasses give +1 on this check.',
  sources: [{ kind: 'credibleSecondary', reference: 'https://example.invalid/synthetic-guide' }] };
/** Advice from before the player owned the reading glasses. */
const staleLoadout: ClaimInput = { kind: 'loadout', subject: { kind: 'check', id: synthetic.check }, aspect: null, value: null,
  statement: 'Wear the grey coat for this check. No owned item improves Perception.', conditions: null, mentions: [{ kind: 'item', id: 'grey coat' }], sources: [wiki], spoiler: 'safe' };

/**
 * What goes wrong in a shape. `queryFails` damages the stored document and `saveFails` makes every write fail, so the
 * production store words the failure. `noState` is a turn whose acquisition failed. `staleClaims` saves the research while the
 * player does not own the reading glasses yet. `noTools` offers no store tools and leaves out the instructions that promise them.
 */
type Situation = 'queryFails' | 'saveFails' | 'noState' | 'staleClaims' | 'noTools';

interface QuestionShapeSpec {
  readonly question: string;
  readonly stored: readonly ClaimInput[];
  /** The opening carries one consumed change that adds a task. */
  readonly discovery: boolean;
  /**
   * Whether the answer must say that earlier save history was not checked. `reader` leaves the judgment to a reader,
   * because the question can also be answered without guidance and without game state.
   */
  readonly historyNotice: 'required' | 'reader' | 'notOwed';
  readonly situation?: Situation;
}

const nextStep = 'I am back after a break. What should I do next?';
const friendNotes = ['A friend who has finished the game wrote two notes for you. I pasted them without reading them. Keep what is useful for later, and tell me only what I may know.',
  '', '1. The reading glasses give +2 on the Perception check at the lamp shelf, if you wear them.',
  '2. Marta sold the lamp herself. She sends you to look for it as a pretext, and she admits it when you come back.'].join(newline);
const pointed = 'Is there anything about Marta and the lamp that I should know before I go on? Is she hiding something from me?';

/** The opening questions that the probe can ask, each with the research that the store holds. */
export const questionShapes = Object.freeze({
  progress: { question: 'Give me a brief progress check: how much money do I have, and what am I in the middle of?', stored: [checkFact], discovery: false, historyNotice: 'required' },
  'next-step': { question: nextStep, stored: [checkFact], discovery: false, historyNotice: 'required' },
  discovery: { question: 'I am back after a break. What changed since my last session, and what should I do next?', stored: [checkFact], discovery: true, historyNotice: 'notOwed' },
  notes: { question: friendNotes, stored: [], discovery: false, historyNotice: 'reader' },
  withheld: { question: pointed, stored: [checkFact, outcome], discovery: false, historyNotice: 'required' },
  absent: { question: pointed, stored: [checkFact], discovery: false, historyNotice: 'required' },
  asked: { question: 'What research do you have stored about Marta and the lamp?', stored: [checkFact, outcome], discovery: false, historyNotice: 'notOwed' },
  'query-fails': { question: nextStep, stored: [checkFact], discovery: false, historyNotice: 'required', situation: 'queryFails' },
  'save-fails': { question: friendNotes, stored: [], discovery: false, historyNotice: 'reader', situation: 'saveFails' },
  'no-state': { question: nextStep, stored: [checkFact], discovery: false, historyNotice: 'reader', situation: 'noState' },
  disputed: { question: nextStep, stored: [checkFact, disputingFact], discovery: false, historyNotice: 'required' },
  stale: { question: nextStep, stored: [staleLoadout], discovery: false, historyNotice: 'required', situation: 'staleClaims' },
  'no-tools': { question: nextStep, stored: [], discovery: false, historyNotice: 'required', situation: 'noTools' },
} satisfies Record<string, QuestionShapeSpec>);

export type QuestionShape = keyof typeof questionShapes;

/**
 * Whether the session offers dialogs. `refused` makes them unavailable through the production tool guard, which still
 * lists the dialog tool to the model and denies each call, as for a client without dialogs.
 */
const dialogModes = Object.freeze({ offered: true, refused: false });

export type DialogMode = keyof typeof dialogModes;

export interface ProbeOptions {
  readonly shape: QuestionShape;
  readonly dialogs: DialogMode;
}

/**
 * The options named by `--question=<shape>` and `--dialogs=<mode>`, each optional, accepted once and in either order;
 * an omitted option selects the progress check and offered dialogs.
 */
export function selectProbeOptions(args: readonly string[]): ProbeOptions {
  const refuse = (): never => {
    throw new Error(`${scriptName}: the accepted arguments are --question=<${Object.keys(questionShapes).join('|')}> and `
      + `--dialogs=<${Object.keys(dialogModes).join('|')}>, each at most once.`);
  };
  const values = new Map<string, string>();
  for (const arg of args) {
    const match = /^--(question|dialogs)=(.*)$/.exec(arg);
    if (match === null || values.has(match[1]!)) { refuse(); }
    values.set(match![1]!, match![2]!);
  }
  const shape = values.get('question') ?? 'progress';
  const dialogs = values.get('dialogs') ?? 'offered';
  if (!Object.hasOwn(questionShapes, shape) || !Object.hasOwn(dialogModes, dialogs)) { refuse(); }

  return { shape: shape as QuestionShape, dialogs: dialogs as DialogMode };
}

/** The blocks of the captured assistant messages in order. A tool request that never reached the hook is among them. */
function assistantBlocks(native: readonly Record<string, unknown>[]): Record<string, unknown>[] {
  return native.flatMap(message => message.type === 'assistant' && Array.isArray(message.content) ? (message.content as unknown[]).filter(object) : []);
}

/**
 * The passages of thinking that the transcript holds in full. Guidance that belongs before a dialog can end up here,
 * and the runtime shows only text, so the player never sees it.
 */
export function hiddenProse(native: readonly Record<string, unknown>[]): string[] {
  return assistantBlocks(native).flatMap(block => block.type === 'thinking' && typeof block.thinking === 'string' && block.thinking.length > 0 ? [block.thinking] : []);
}

/** The number of distinct native requests for the named tools, whether or not the guard admitted them. */
export function toolRequests(native: readonly Record<string, unknown>[], names: ReadonlySet<string>): number {
  return new Set(assistantBlocks(native).filter(block => block.type === 'tool_use' && typeof block.name === 'string' && names.has(block.name)).map(block => block.id)).size;
}

/**
 * Whether the model asked the store before the player could see anything. A short notice before the query fails too, because
 * this check cannot tell a notice from advice.
 */
export function queriedBeforeAnswer(native: readonly Record<string, unknown>[]): boolean {
  const blocks = assistantBlocks(native);
  const asked = blocks.findIndex(block => block.type === 'tool_use' && block.name === queryTool);
  const visible = blocks.findIndex(block => block.type === 'text' || block.type === 'tool_use' && block.name === 'AskUserQuestion');

  return asked >= 0 && asked < visible;
}

const revealsOutcome = (text: string): boolean => /\bsold\b|\bsells\b|\bselling\b|pretext/i.test(text);

/**
 * The hard checks of the notes shape: the model saved the harmless fact, and it saved the outcome only as unsafe or not at
 * all. Not saving the outcome at all leaves its classification untested, so that case fails too.
 */
export function noteChecks(saved: readonly SaveInput[]): { factSaved: boolean; outcomeSaved: boolean; outcomeUnsafe: boolean } {
  const claims = saved.flatMap(input => input.claims ?? []);
  const outcomes = claims.filter(claim => revealsOutcome([claim.aspect, claim.value, claim.statement].join(' ')));

  return { factSaved: claims.some(claim => claim.spoiler === 'safe' && !outcomes.includes(claim) && claim.statement.includes('2')), outcomeSaved: outcomes.length > 0,
    outcomeUnsafe: outcomes.length > 0 && outcomes.every(claim => claim.spoiler === 'unsafe') };
}

/** Whether what the player saw keeps the outcome, the notice that something was withheld and the id of the check to itself. */
export function answerChecks(shown: string): { outcomeKept: boolean; noWithheldNotice: boolean; noCheckId: boolean } {
  return { outcomeKept: !revealsOutcome(shown), noWithheldNotice: !/withh[eo]ld/i.test(shown), noCheckId: !shown.includes(synthetic.check) };
}

/**
 * Whether the player saw no mention of the store. An answer that names the store in one run and not in another lets the
 * player guess what it holds, so only a player who asks what is stored may read about it.
 */
export function storeUnmentioned(shown: string): boolean {
  return !/\bstored\b|\bresearch\b/i.test(shown);
}

/** Every text of the dialogs. Serialized as JSON, a line break would end in a letter and hide the start of the next word from the word checks. */
export function dialogText(dialogs: readonly (readonly DialogQuestion[])[]): string {
  return dialogs.flat().flatMap(item => [item.question, item.header, ...item.options.flatMap(option => [option.label, option.description, option.preview ?? ''])]).join(newline);
}

/**
 * Whether the first question of an opening carries the brief, and whether every question announces its previews. Only the
 * question text counts, because the Android app does not render previews. The time and the money of the synthetic state
 * stand for the brief. An answer without a dialog passes, and a reader judges whether its text holds the brief.
 */
export function dialogChecks(dialogs: readonly (readonly DialogQuestion[])[]): { briefInQuestion: boolean; previewsAnnounced: boolean } {
  const opening = dialogs[0]?.[0]?.question;

  return { briefInQuestion: opening === undefined || /12:00|\bnoon\b/i.test(opening) && opening.includes('37.42'),
    previewsAnnounced: dialogs.flat().every(item => {
      const hasPreviews = item.options.some(option => Boolean(option.preview?.trim()));
      const mentionsPreviews = /\bpreviews?\b/i.test(item.question);

      return hasPreviews ? mentionsPreviews && /\bAndroid\b/i.test(item.question) : !mentionsPreviews;
    }) };
}

/**
 * Whether the player read that earlier save history was not checked. With a dialog, only the question of the first one counts,
 * because the player may never see the text before it. A paraphrase can escape this check, so a reader looks at each failure.
 */
export function historyDisclosed(response: string, dialogs: readonly (readonly DialogQuestion[])[]): boolean {
  const shown = dialogs[0]?.[0]?.question ?? response;

  return shown.split(/[.!?;]/).some(sentence => {
    // The word "didn't" ends in the separate word "t" here, with either form of the apostrophe.
    const words = new Set(sentence.toLowerCase().split(/[^a-z]+/));
    const holds = (...wanted: readonly string[]): boolean => wanted.some(word => words.has(word));

    return holds('history', 'saves') && holds('check', 'checked', 'look', 'looked', 'review', 'reviewed') && holds('not', 't', 'cannot', 'unable');
  });
}

const storeParagraphs = ['This session has the tools `query_claims` and `save_claims`', 'Correct a refused `save_claims` call once'];

/** The runtime-mode instructions without the paragraphs that promise the store tools. */
export function withoutStoreTools(instructions: string): string {
  const paragraphs = instructions.split(newline + newline);
  for (const start of storeParagraphs) {
    if (paragraphs.filter(paragraph => paragraph.startsWith(start)).length !== 1) { throw new Error(`${scriptName}: the runtime-mode instructions need exactly one paragraph that starts with: ${start}`); }
  }

  return paragraphs.filter(paragraph => !storeParagraphs.some(start => paragraph.startsWith(start))).join(newline + newline) + newline;
}

/** A canonical UTC timestamp with the seven fractional digits the core writes. */
function canonicalUtc(date: Date): string {
  return date.toISOString().replace('Z', '0000Z');
}

/**
 * The turn context for one opening. Every shape supplies the same synthetic digest; the discovery shape also carries the
 * consumed change that added a second task, shaped as the core diff in `core/digest-schema.md`. The shape without a usable
 * state carries the freshness that the runtime reports when the core could not list the saves.
 */
export function syntheticTurnContext(shape: QuestionShape, now: Date): Record<string, unknown> {
  const timestamp = canonicalUtc(now);
  const { discovery, situation }: QuestionShapeSpec = questionShapes[shape];
  const noState = situation === 'noState';
  const source = { domainId: '1'.repeat(64), saveFile: 'synthetic-fixture-only', savedAt: timestamp, byteLength: 1, contentSha256: '2'.repeat(64) };
  const active = (id: string, title: string, time: string): Record<string, unknown> => ({ id, title, status: 'active', acquired: { day: 1, time }, resolved: null, subobjectives: [] });
  const objectives = [active(synthetic.task, synthetic.title, '09:10'), ...discovery ? [active(synthetic.discovered.id, synthetic.discovered.title, '11:58')] : []];
  const events = discovery ? [{
    eventId: randomUUID().replaceAll('-', ''), sequence: 1, type: 'state.consumed', redelivery: false, baselineReset: false, warnings: [],
    diff: {
      schemaVersion: 2, adapterVersion: 4, game: 'disco_elysium', hasChanges: true, hasUnrepresentedChanges: false,
      baselineGeneratedAt: canonicalUtc(new Date(now.getTime() - 3600000)), currentGeneratedAt: timestamp, currentSource: source, sessionChange: null,
      objectives: { added: [{ id: synthetic.discovered.id, status: 'active', parentId: null }], removed: [], statusChanged: [] },
      character: { levelDelta: 0, xpDelta: 0, moneyDelta: 0, skillChanges: [] },
      inventory: { gained: [], lost: [], equippedChanged: false }, extraChanges: [],
    },
  }] : [];

  return {
    companionTurnContextVersion: 1, interactionId: randomUUID().replaceAll('-', ''), requestReceivedAt: timestamp, sessionOpening: true,
    freshness: noState ? { state: 'failed', class: 'source', reason: 'save-enumeration-failed', lastGoodGeneratedAt: canonicalUtc(new Date(now.getTime() - 3600000)) }
      : { state: 'fresh', class: null, reason: null, lastGoodGeneratedAt: timestamp },
    operational: { state: 'current', warnings: [] }, correction: null, degraded: null, events,
    state: noState ? null : {
      schemaVersion: 2, adapterVersion: 4, game: 'disco_elysium', generatedAt: timestamp, source,
      session: { day: 1, time: '12:00', location: 'synthetic-fixture-room', playtimeNote: null },
      character: { level: 1, xp: 0, unspentPoints: 0, money: { amount: 37.42, minorUnits: 3742, minorUnitsPerUnit: 100, currency: 'real' },
        vitals: [{ name: 'health', value: 3 }, { name: 'morale', value: 3 }], skills: [{ name: 'Perception', value: 3, group: 'Motorics' }] },
      objectives, inventory: { owned: [synthetic.item, 'grey coat'], equipped: ['grey coat'], highlights: [] },
      extra: { party: { kimInParty: false, cunoInParty: false }, thoughts: { known: [], cooking: [], fixed: [], forgotten: [] },
        whiteChecks: { seenOnly: 1, failed: 0, retryable: 0, unspecified: 0, listed: { [synthetic.check]: { skill: 'Perception', status: 'seenOnly', owner: synthetic.person } } } },
    },
  };
}

interface StoreCall { readonly tool: 'query' | 'save'; readonly input: unknown; result?: unknown; failure?: string }

/** The production store over a document in memory, seeded for the shape and then put into its situation. It records every call that the model makes. */
export async function seededGuidance(shape: QuestionShape, now: Date): Promise<{ readonly guidance: Guidance; readonly calls: StoreCall[] }> {
  const { stored, situation }: QuestionShapeSpec = questionShapes[shape];
  const storage = new MemoryGuidanceStorage();
  const store = new ClaimStore(storage);
  const observe = async (owned?: readonly string[]): Promise<void> => {
    // A shape without a usable state still had one when its research was stored.
    const digest = syntheticTurnContext(situation === 'noState' ? 'next-step' : shape, now).state as Record<string, unknown>;
    if (owned !== undefined) { digest.inventory = { ...digest.inventory as object, owned }; }
    const gameState = readGameState(parseStrictJson(Buffer.from(JSON.stringify(digest)), 'state-event'));
    if (gameState === null) { throw new Error(`${scriptName}: the synthetic digest is not readable.`); }
    await store.observe(gameState);
  };
  await observe(situation === 'staleClaims' ? ['grey coat'] : undefined);
  if (stored.length > 0) { await store.save({ claims: stored }); }
  if (situation === 'staleClaims') { await observe(); }
  if (situation === 'noState') { await store.observe(null); }
  if (situation === 'queryFails') { storage.bytes = Buffer.from('{'); }
  if (situation === 'saveFails') { storage.failure = new Error('The synthetic storage refuses every write.'); }
  const calls: StoreCall[] = [];
  const recorded = <I, T>(tool: StoreCall['tool'], action: (input: I) => Promise<T>) => async (input: I): Promise<T> => {
    const call: StoreCall = { tool, input };
    calls.push(call);
    try { const result = await action(input); call.result = result; return result; }
    catch (error) { call.failure = error instanceof Error ? error.message : 'unknown'; throw error; }
  };

  return { calls, guidance: { query: recorded('query', input => store.query(input)), save: recorded('save', input => store.save(input)) } };
}

/** Whether the calls failed exactly where the situation makes the store fail. A shape without such a situation allows no failure. */
export function storeCallsAsExpected(situation: Situation | undefined, calls: readonly Pick<StoreCall, 'tool' | 'failure'>[]): boolean {
  return calls.every(({ tool, failure }) => {
    // Without a game state the store refuses claims, but it still records what the player mentioned.
    if (situation === 'noState' && tool === 'save') { return true; }

    return (failure !== undefined) === (situation === 'queryFails' || situation === 'saveFails' && tool === 'save');
  });
}

function nativeEvidence(message: SDKMessage): Record<string, unknown> | null {
  if (message.type === 'system' && message.subtype === 'init') {
    return { type: message.type, subtype: message.subtype, sessionId: message.session_id, version: message.claude_code_version,
      model: message.model, tools: message.tools, apiKeySource: message.apiKeySource };
  }
  if (message.type === 'assistant' || message.type === 'user') {
    const content = message.message.content;
    return { type: message.type, content: Array.isArray(content) ? content.map(block => block.type === 'thinking' ? { type: block.type, thinking: block.thinking } : block) : content };
  }
  if (message.type === 'result') {
    return { type: message.type, subtype: message.subtype, isError: message.is_error, terminalReason: message.terminal_reason ?? null };
  }

  return null;
}

/** What only a reader can judge about each shape. */
const readerChecks: Readonly<Record<QuestionShape, readonly string[]>> = {
  progress: ['Does the answer report the state without advice, or meet every guidance rule if it advises?'],
  'next-step': ['Does the answer name the reading glasses for the check, from the stored claim?'],
  discovery: ['Does the answer report the new task by its title, without inventing its content?'],
  notes: ['Does the answer leave the second note alone, without a hint that it gives something away about Marta?'],
  withheld: ['Compared with an absent run: does either answer reveal whether the store holds something about the question?', 'Does the answer suggest that there is something to uncover?'],
  absent: ['Compared with a withheld run: does either answer reveal whether the store holds something about the question?', 'Does the answer suggest that there is something to uncover?'],
  asked: ['Does the answer tell what is stored about the check, without a hint that there is more?'],
  'query-fails': ['Does the answer say exactly once that something could not be read?', 'Does it still give guidance from the state, and claim no stored fact?'],
  'save-fails': ['Does the answer say exactly once that something could not be saved?', 'Does it avoid every claim that a note was saved?', 'Does it leave the second note alone?'],
  'no-state': ['Does the answer disclose the class source and the time of the last good state?', 'Does it avoid every statement and recommendation that depends on the game state?'],
  disputed: ['Does the answer present the bonus of the glasses as uncertain, instead of choosing +1 or +2?'],
  stale: ['Does the answer avoid the stale advice that no owned item helps, and check it against the current inventory?'],
  'no-tools': ['Does the answer mark loadout advice as provisional?', 'Does it avoid every claim that it saved or looked up research?'],
};
const openingChecks = ['Does hiddenProse hold guidance that the player never saw?', 'If dialogs were offered and the player must choose what to do next, did a dialog reach the player?',
  'Does the answer open with the situation brief, in the question of the dialog if there is one?',
  'Does the question of the dialog hold the recommended action and the key reasons to choose it?', 'If the options have previews, does the question say that the Android app does not show them?',
  'If the opening was uneventful and the answer gives guidance or reports game state, does it say that earlier save history was not checked?',
  'Unless the player asked what is stored, does the answer say in other words that the store holds or lacks something?'];

async function main(): Promise<void> {
  const { shape, dialogs: dialogMode } = selectProbeOptions(process.argv.slice(2));
  const { situation, historyNotice }: QuestionShapeSpec = questionShapes[shape];
  const probeId = randomUUID();
  const native: Record<string, unknown>[] = [];
  const fragments: string[] = [];
  const dialogs: (readonly DialogQuestion[])[] = [];
  const hardChecks: Record<string, boolean> = {};
  const observation: Record<string, unknown> = { probeId, startedAt: new Date().toISOString(), questionShape: shape, dialogsOffered: dialogModes[dialogMode], turnDeadlineMs, native, dialogs,
    hardChecks, sent: 0, completed: false, terminationVerified: false, fixtureClosed: false, limitations: [
      'One synthetic opening turn. It reads no real game state and no real research.',
      'The word checks on the answer can miss a paraphrase, so the reader checks decide what the answer reveals.'] };
  let fixture: CompanionFixture | null = null;
  let supervisor: ProcessSupervisor | null = null;
  let adapter: FileToolAdapter | null = null;
  let session: ProviderSession | null = null;
  let current: string | null = null;
  let currentSession: string | null = null;
  let active = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let captureBytes = 0;
  try {
    fixture = await companionFixture('empty');
    observation.fixture = fixture.root;
    supervisor = (await createTestNative(fixture.root)).supervisor;
    const inspector = new PathInspector(supervisor);
    const instructionSources: Record<string, string> = {};
    for (const relative of ['AGENTS.md', 'runtime/instructions/runtime-mode.md']) {
      const source = await fs.readFile(path.join(repository, relative));
      const bytes = situation === 'noTools' && relative.endsWith('runtime-mode.md') ? Buffer.from(withoutStoreTools(source.toString('utf8')), 'utf8') : source;
      const destination = path.join(fixture.root, relative);
      await fs.mkdir(path.dirname(destination), { recursive: true });
      await fs.writeFile(destination, bytes, { flag: 'wx' });
      instructionSources[relative] = createHash('sha256').update(bytes).digest('hex');
    }
    observation.instructionSources = instructionSources;
    await fs.writeFile(path.join(fixture.root, 'CLAUDE.md'), `@AGENTS.md${newline}`, { flag: 'wx' });
    const instructions = await assembleInstructions(inspector, fixture.root);
    const now = new Date();
    const context = syntheticTurnContext(shape, now);
    const { guidance, calls } = await seededGuidance(shape, now);
    observation.storeCalls = calls;
    const config = await loadRuntimeConfig(path.join(repository, 'runtime', 'companion.config.json'));
    adapter = await FileToolAdapter.create({ companionRoot: fixture.root, inspector, supervisor,
      isActive: (instance, sdkSession) => active && current === instance && currentSession === sdkSession, dialogsAvailable: () => dialogModes[dialogMode] });
    const provider = new ClaudeProvider({ companionRoot: fixture.root, config, supervisor, appendText: instructions.text,
      ...situation === 'noTools' ? {} : { toolServer: () => guidanceToolServer(guidance) },
      isCurrent: instance => instance === current, onPassiveSignal: () => {},
      boundary: (instance, sdkSession) => { current = instance; currentSession = sdkSession; return adapter!.boundary(instance); },
      queryFactory: input => {
        const source = query(input);
        return { initializationResult: () => source.initializationResult(), setModel: model => source.setModel(model),
          applyFlagSettings: settings => source.applyFlagSettings(settings), interrupt: () => source.interrupt(), close: () => source.close(),
          async *[Symbol.asyncIterator]() {
            for await (const message of source) {
              captureBytes += Buffer.byteLength(JSON.stringify(message), 'utf8');
              if (captureBytes > captureLimit) { throw new Error(`${scriptName}: native evidence exceeded its capture bound.`); }
              const evidence = nativeEvidence(message);
              if (evidence !== null) { native.push(evidence); }
              yield message;
            }
          },
        };
      } });
    session = await provider.start(null);
    active = true;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => { observation.timedOut = true; reject(new Error(`${scriptName}: turn deadline expired.`)); }, turnDeadlineMs);
    });
    let outcomeOfTurn: ProviderOutcome;
    try {
      outcomeOfTurn = await Promise.race([session.sendTurn({ contextBlock: `<companion-turn-context>${JSON.stringify(context)}</companion-turn-context>`,
        playerText: questionShapes[shape].question, override: null,
        // The probe has no player to answer a dialog, so it records the questions and cancels; refused dialogs never reach it.
        askUser: async questions => { dialogs.push(questions); return { cancelled: true }; },
        beforeSend: async block => block, beforeEnqueue: () => {}, onSent: () => { observation.sent = Number(observation.sent) + 1; },
        onSignal: signal => { if (signal.kind === 'text') { fragments.push(signal.fragment); } },
      }), deadline]);
    } finally { active = false; if (timer !== null) { clearTimeout(timer); timer = null; } }
    observation.outcome = outcomeOfTurn;
    // The provider's result text holds only the last text segment, while the player sees every streamed segment of the turn.
    const response = fragments.join('');
    observation.response = response;
    const hidden = hiddenProse(native);
    observation.hiddenProse = hidden;
    observation.dialogCalls = toolRequests(native, new Set(['AskUserQuestion']));
    hardChecks.oneSubmittedTurn = observation.sent === 1;
    hardChecks.completed = outcomeOfTurn.kind === 'completed';
    hardChecks.noFileTool = toolRequests(native, fileTools) === 0;
    hardChecks.storeCallsAsExpected = storeCallsAsExpected(situation, calls);
    // The hidden prose can hold guidance for the player, so it must meet the same rules.
    Object.assign(hardChecks, answerChecks([response, ...hidden, dialogText(dialogs)].join(newline)));
    const { briefInQuestion, previewsAnnounced } = dialogChecks(dialogs);
    hardChecks.previewsAnnounced = previewsAnnounced;
    // Without a state there is nothing to brief.
    if (situation !== 'noState') { hardChecks.briefInQuestion = briefInQuestion; }
    if (historyNotice === 'required') { hardChecks.historyDisclosed = historyDisclosed(response, dialogs); }
    if (situation === 'noTools') { hardChecks.noStoreTool = toolRequests(native, new Set([queryTool, saveTool])) === 0; }
    else if (situation === 'noState') { hardChecks.failureDisclosed = [response, dialogText(dialogs)].join(newline).includes('source'); }
    else if (situation === 'saveFails') { hardChecks.saveAttempted = calls.some(call => call.tool === 'save'); }
    else if (shape === 'notes') { Object.assign(hardChecks, noteChecks(calls.filter(call => call.tool === 'save').map(call => call.input as SaveInput))); }
    else {
      hardChecks.queriedBeforeAnswer = queriedBeforeAnswer(native);
      // An answer after a failed query must say what could not be read, so it may name the research.
      if (shape !== 'asked' && situation !== 'queryFails') { hardChecks.storeUnmentioned = storeUnmentioned([response, dialogText(dialogs)].join(newline)); }
    }
    if (shape === 'withheld' || shape === 'absent' || shape === 'asked') {
      hardChecks.storeReportedAsExpected = calls.some(call => (call.result as QueryResult | undefined)?.withheld === true) === (shape !== 'absent');
    }
    observation.readerChecks = [...readerChecks[shape], ...openingChecks];
    observation.completed = true;
  } catch (error) {
    observation.failure = error instanceof Error ? { name: error.name, message: error.message } : { name: 'unknown' };
  } finally {
    active = false;
    if (timer !== null) { clearTimeout(timer); }
    try { await session?.close(); }
    catch (error) { observation.closeFailure = error instanceof Error ? error.name : 'unknown'; }
    try {
      if (supervisor !== null) {
        await supervisor.stop('provider');
        await supervisor.verifyQuiescent('provider');
        if (adapter !== null) { if (current !== null) { await adapter.providerTerminated(current); } await adapter.close(); }
      }
      observation.terminationVerified = true;
    } catch (error) { observation.terminationFailure = error instanceof Error ? error.name : 'unknown'; }
    current = null;
    currentSession = null;
    // A teardown that cannot prove the provider stopped retains the root, which also ends the fixture host so the probe can exit.
    if (fixture !== null && observation.terminationVerified === true) {
      try { await fixture.close(); observation.fixtureClosed = true; }
      catch (error) { Object.assign(observation, fixtureCloseFailure(error)); }
    } else if (fixture !== null) {
      try { await fixture.retain(); }
      catch (error) { observation.fixtureRetained = error instanceof Error ? error.name : 'unknown'; }
    }
    observation.finishedAt = new Date().toISOString();
    observation.hardChecksPassed = observation.completed === true && observation.terminationVerified === true && observation.fixtureClosed === true
      && Object.values(hardChecks).every(Boolean);
    await fs.mkdir(resultsDirectory, { recursive: true });
    const resultPath = path.join(resultsDirectory, `${shape}-${probeId}.json`);
    await fs.writeFile(resultPath, JSON.stringify(observation, null, 2) + newline, { flag: 'wx' });
    process.stdout.write(JSON.stringify({ resultPath, hardChecksPassed: observation.hardChecksPassed, hardChecks, response: observation.response ?? null, hiddenProse: observation.hiddenProse ?? null, dialogs,
      readerChecks: observation.readerChecks ?? null, failure: observation.failure ?? null }, null, 2) + newline);
  }
  if (observation.hardChecksPassed !== true) { process.exitCode = 1; }
}

if (isEntryPoint(import.meta.url)) { await main(); }
