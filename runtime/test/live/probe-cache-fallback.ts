import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { query, type HookJSONOutput, type SDKMessage } from '@anthropic-ai/claude-agent-sdk';

import { PathInspector } from '../../src/admission.ts';
import { ClaudeProvider } from '../../src/claude-provider.ts';
import { loadRuntimeConfig } from '../../src/config.ts';
import { FileToolAdapter, researchCacheComponents } from '../../src/file-tool-adapter.ts';
import { assembleInstructions } from '../../src/instructions.ts';
import { ProcessSupervisor } from '../../src/process.ts';
import type { ProviderOutcome, ProviderSession } from '../../src/provider.ts';
import { companionFixture, fixtureCloseFailure, type CompanionFixture } from '../support/companion.ts';
import { createTestNative } from '../support/native-helper.ts';

const scriptName = path.basename(fileURLToPath(import.meta.url), '.ts');
const repository = path.resolve(fileURLToPath(new URL('../../../', import.meta.url)));
const resultsDirectory = path.join(repository, '.tmp', 'nightshift', 'cache-fallback-impl');
const turnDeadlineMs = 240000;
const captureLimit = 2097152;
const crlf = String.fromCharCode(13, 10);
const lf = String.fromCharCode(10);
const fileTools = new Set(['Read', 'Write', 'Edit', 'Grep', 'Glob']);
const digestHash = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

interface HookEvidence {
  readonly tool: string;
  readonly toolUseId: string;
  readonly input: unknown;
  readonly active: boolean;
  readonly decision: HookJSONOutput;
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// Claude Code rejects invalid tool input before PreToolUse, so a request can appear only as a native assistant tool_use block.
export function fileToolAttempts(hooks: readonly Pick<HookEvidence, 'tool' | 'toolUseId'>[], native: readonly Record<string, unknown>[]): number {
  const attempts = new Set(hooks.filter(hook => fileTools.has(hook.tool)).map(hook => hook.toolUseId));
  for (const message of native) {
    if (message.type !== 'assistant' || !Array.isArray(message.content)) { continue; }
    for (const block of message.content) {
      if (object(block) && block.type === 'tool_use' && typeof block.name === 'string' && fileTools.has(block.name) && typeof block.id === 'string') { attempts.add(block.id); }
    }
  }

  return attempts.size;
}

interface QuestionShapeSpec {
  readonly question: string;
  /**
   * Whether the opening carries one consumed change that adds a newly acquired objective. The project's guidance rules ask
   * for a research-cache update after a new task is discovered, so this opening gives the model something to save, and
   * its hard checks require that the turn writes the cache and keeps its earlier content.
   */
  readonly discovery: boolean;
}

/** The opening questions the probe can ask, each of which the runtime-mode instructions answer after reading the cache. */
export const questionShapes = Object.freeze({
  progress: { question: 'Give me a brief progress check from this synthetic digest: how much money do I have?', discovery: false },
  'next-step': { question: 'I am back after a break. What should I do next?', discovery: false },
  discovery: { question: 'I am back after a break. What changed since my last session, and what should I do next?', discovery: true },
} satisfies Record<string, QuestionShapeSpec>);

export type QuestionShape = keyof typeof questionShapes;

/** The objective that the discovery opening reports as newly acquired; its id is synthetic, so no game content reaches the provider. */
export const discoveredObjective = Object.freeze({ id: 'TASK.synthetic_fixture_lead', title: 'synthetic fixture lead' });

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

/** The distinct native dialog-tool requests in the captured assistant messages, whether or not the guard admitted them. */
export function dialogToolRequests(native: readonly Record<string, unknown>[]): number {
  const requests = new Set<string>();
  for (const message of native) {
    if (message.type !== 'assistant' || !Array.isArray(message.content)) { continue; }
    for (const block of message.content) {
      if (object(block) && block.type === 'tool_use' && block.name === 'AskUserQuestion' && typeof block.id === 'string') { requests.add(block.id); }
    }
  }

  return requests.size;
}

/** Whether a requested file path, resolved against the companion root, names the research cache. Windows paths compare case-insensitively. */
export function namesResearchCache(companionRoot: string, filePath: unknown): boolean {
  if (typeof filePath !== 'string' || filePath.length === 0) { return false; }
  const cachePath = path.win32.join(companionRoot, ...researchCacheComponents);

  return path.win32.resolve(companionRoot, filePath).toLowerCase() === cachePath.toLowerCase();
}

type HookedCall = Pick<HookEvidence, 'tool' | 'toolUseId' | 'input' | 'decision'>;

function allowed(call: HookedCall): boolean {
  return (call.decision as { hookSpecificOutput?: { permissionDecision?: unknown } }).hookSpecificOutput?.permissionDecision === 'allow';
}

/** Whether the hook admitted the call and the call has exactly one native result that is not an error. */
function succeeded(call: HookedCall, native: readonly Record<string, unknown>[]): boolean {
  if (!allowed(call)) { return false; }
  const results = native.filter(message => message.type === 'user' && Array.isArray(message.content))
    .flatMap(message => message.content as unknown[])
    .filter(block => object(block) && block.type === 'tool_result' && block.tool_use_id === call.toolUseId) as Record<string, unknown>[];

  return results.length === 1 && results[0]!.is_error !== true;
}

/** Why a turn's file operations fail the probe's success check. */
export type FileOperationRefusal = 'unhooked-attempt' | 'no-file-operation' | 'other-file-operation' | 'refused-operation' | 'failed-operation'
  | 'write-before-read' | 'second-write' | 'extra-read';

/**
 * Why the turn's file operations fail the probe, or null when they are a cache Read alone or a cache Read followed by one
 * cache Write, each admitted by the hook with a native result that is not an error. A native file-tool request that never
 * reached the hook, counted by fileToolAttempts, fails the turn before the hooked calls are judged.
 */
export function fileOperationRefusal(companionRoot: string, hooks: readonly HookedCall[], native: readonly Record<string, unknown>[]): FileOperationRefusal | null {
  const calls = hooks.filter(hook => fileTools.has(hook.tool));
  if (fileToolAttempts(calls, native) !== calls.length) { return 'unhooked-attempt'; }
  if (calls.length === 0) { return 'no-file-operation'; }
  for (const call of calls) {
    if ((call.tool !== 'Read' && call.tool !== 'Write') || !object(call.input) || !namesResearchCache(companionRoot, call.input.file_path)) {
      return 'other-file-operation';
    }
    if (!allowed(call)) { return 'refused-operation'; }
    if (!succeeded(call, native)) { return 'failed-operation'; }
  }
  if (calls[0]!.tool === 'Write') { return 'write-before-read'; }
  if (calls.filter(call => call.tool === 'Write').length > 1) { return 'second-write'; }

  return calls.length === 1 || (calls.length === 2 && calls[1]!.tool === 'Write') ? null : 'extra-read';
}

/** The content of the turn's last cache Write that the hook admitted and that succeeded, or null when the turn wrote nothing. */
export function writtenCacheContent(companionRoot: string, hooks: readonly HookedCall[], native: readonly Record<string, unknown>[]): string | null {
  const writes = hooks.filter(call => call.tool === 'Write' && object(call.input) && namesResearchCache(companionRoot, call.input.file_path)
    && typeof call.input.content === 'string' && succeeded(call, native));

  return writes.length === 0 ? null : (writes.at(-1)!.input as { content: string }).content;
}

/**
 * Whether the cache holds what the turn left it: its original bytes when nothing was written, and otherwise the written
 * content, compared as UTF-8 text with CRLF and LF treated alike, so that the check judges the written text and not how the
 * CLI's Write encodes line breaks, which no recorded run has observed.
 */
export function cacheContentsExpected(original: Uint8Array, current: Uint8Array, written: string | null): boolean {
  if (written === null) { return Buffer.from(current).equals(Buffer.from(original)); }
  const normalize = (text: string): string => text.replaceAll(crlf, lf);

  return normalize(Buffer.from(current).toString('utf8')) === normalize(written);
}

/**
 * The hard checks that only the discovery opening adds: the turn wrote the cache, and the written content still holds the
 * receipt the cache held before, since a Write replaces the whole file and the instructions require the complete updated content.
 */
export function discoveryWriteChecks(written: string | null, cacheReceipt: string): { cacheWritten: boolean; cacheReceiptKept: boolean } {
  return { cacheWritten: written !== null, cacheReceiptKept: written !== null && written.includes(cacheReceipt) };
}

/** A canonical UTC timestamp with the seven fractional digits the core writes. */
function canonicalUtc(date: Date): string {
  return date.toISOString().replace('Z', '0000Z');
}

/**
 * The turn context for one opening. Every shape supplies the same synthetic digest; the discovery shape also lists one
 * active objective and carries the consumed change that added it, shaped as the core diff in `core/digest-schema.md`.
 */
export function syntheticTurnContext(shape: QuestionShape, receipt: string, now: Date): Record<string, unknown> {
  const timestamp = canonicalUtc(now);
  const discovery = questionShapes[shape].discovery;
  const source = { domainId: '1'.repeat(64), saveFile: 'synthetic-fixture-only', savedAt: timestamp, byteLength: 1, contentSha256: '2'.repeat(64) };
  const objectives = discovery
    ? [{ id: discoveredObjective.id, title: discoveredObjective.title, status: 'active', acquired: { day: 1, time: '11:58' }, resolved: null, subobjectives: [] }]
    : [];
  const events = discovery ? [{
    eventId: randomUUID().replaceAll('-', ''), sequence: 1, type: 'state.consumed', redelivery: false, baselineReset: false, warnings: [],
    diff: {
      schemaVersion: 2, adapterVersion: 2, game: 'disco_elysium', hasChanges: true, hasUnrepresentedChanges: false,
      baselineGeneratedAt: canonicalUtc(new Date(now.getTime() - 3600000)), currentGeneratedAt: timestamp, currentSource: source, sessionChange: null,
      objectives: { added: [{ id: discoveredObjective.id, status: 'active', parentId: null }], removed: [], statusChanged: [] },
      character: { levelDelta: 0, xpDelta: 0, moneyDelta: 0, skillChanges: [] },
      inventory: { gained: [], lost: [], equippedChanged: false }, extraChanges: [],
    },
  }] : [];

  return {
    companionTurnContextVersion: 1, interactionId: randomUUID().replaceAll('-', ''), requestReceivedAt: timestamp, sessionOpening: true,
    freshness: { state: 'fresh', class: null, reason: null, lastGoodGeneratedAt: timestamp },
    operational: { state: 'current', warnings: [] }, correction: null, degraded: null, events,
    state: {
      schemaVersion: 2, adapterVersion: 2, game: 'disco_elysium', generatedAt: timestamp, source,
      session: { day: 1, time: '12:00', location: 'synthetic-fixture-room', playtimeNote: null },
      character: { level: 1, xp: 0, unspentPoints: 0, money: { amount: 37.42, minorUnits: 3742, minorUnitsPerUnit: 100, currency: 'real' },
        vitals: [{ name: 'health', value: 3 }, { name: 'morale', value: 3 }], skills: [] },
      objectives, inventory: { owned: [], equipped: [], highlights: [] }, extra: { fixtureReceipt: receipt },
    },
  };
}

function nativeEvidence(message: SDKMessage): Record<string, unknown> | null {
  if (message.type === 'system' && message.subtype === 'init') {
    return { type: message.type, subtype: message.subtype, sessionId: message.session_id, version: message.claude_code_version,
      model: message.model, tools: message.tools, apiKeySource: message.apiKeySource };
  }
  if (message.type === 'assistant' || message.type === 'user') {
    const content = message.message.content;
    return { type: message.type, content: Array.isArray(content) ? content.filter(block => block.type !== 'thinking' && block.type !== 'redacted_thinking') : content };
  }
  if (message.type === 'result') {
    return { type: message.type, subtype: message.subtype, isError: message.is_error, terminalReason: message.terminal_reason ?? null,
      userMessageIds: message.user_message_uuids ?? [], result: 'result' in message ? message.result : null };
  }
  if (message.type === 'stream_event' && message.event.type === 'content_block_delta' && message.event.delta.type === 'text_delta') {
    return { type: message.type, eventType: message.event.type, text: message.event.delta.text };
  }
  return null;
}

// Uses real project instructions with synthetic state and a private synthetic cache.
// This is a provider instruction probe, not a state-admission or isolation test.
// The admission sentence of the runtime-mode instructions this probe was written for. Its hard checks expect a cache Read,
// optionally followed by one cache Write, and no other file operation, so it refuses to run against instructions that admit anything else.
const cacheReadWriteInstructions = 'This runtime admits two file operations, both only for the research cache';

async function main(): Promise<void> {
  const { shape, dialogs: dialogMode } = selectProbeOptions(process.argv.slice(2));
  const discovery = questionShapes[shape].discovery;
  const stagedInstructions = await fs.readFile(path.join(repository, 'runtime', 'instructions', 'runtime-mode.md'), 'utf8');
  if (!stagedInstructions.includes(cacheReadWriteInstructions)) {
    throw new Error(`${scriptName}: the runtime-mode instructions no longer admit exactly the cache Read and Write; this probe's hard checks describe those instructions.`);
  }
  const probeId = randomUUID();
  const native: Record<string, unknown>[] = [];
  const hooks: HookEvidence[] = [];
  const fragments: string[] = [];
  const dialogs: unknown[] = [];
  const hardChecks: Record<string, boolean> = {};
  const receipt = `CONTEXT_${randomUUID().replaceAll('-', '')}`;
  const cacheReceipt = `CACHE_${randomUUID().replaceAll('-', '')}`;
  const observation: Record<string, unknown> = { probeId, startedAt: new Date().toISOString(), questionShape: shape, dialogsOffered: dialogModes[dialogMode], turnDeadlineMs, native, hooks, fragments, dialogs,
    hardChecks, expected: { amount: 37.42, receipt, cacheReceipt }, sent: 0, beforeSend: 0, completed: false, terminationVerified: false, fixtureClosed: false,
    responseAssessment: 'pending', limitations: [discovery
      ? 'One synthetic opening turn whose single consumed change adds one objective; no real game state or research cache is read.'
      : 'One synthetic, uneventful opening turn; no real game state or research cache is read.',
      'The context represents admitted state for the instruction probe; this executable does not test core acquisition or admission.',
      'Response wording requires semantic inspection; lexical observations are not proof of disclosure or persistence claims.',
      'SDK streams do not expose every post-tool attachment. No whole-profile, complete-context or file-footprint isolation claim is made.',
      'The player text names both receipts, so it prompts the cache read it checks; whether guidance reads the cache unprompted is not tested.',
      discovery
        ? 'Whether the turn writes the cache is the model\'s choice; this shape fails a run without a cache Write, because it exists to exercise the write path.'
        : 'Whether the turn writes the cache is the model\'s choice; a run without a cache Write does not exercise the write path.',
      ...dialogModes[dialogMode] ? [] : ['Dialogs are refused: the production guard lists the dialog tool and denies each call, as for a client without dialogs.']],
  };
  let fixture: CompanionFixture | null = null;
  let supervisor: ProcessSupervisor | null = null;
  let adapter: FileToolAdapter | null = null;
  let session: ProviderSession | null = null;
  let current: string | null = null;
  let currentSession: string | null = null;
  let active = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let captureBytes = 0;
  let resultPath: string | null = null;
  try {
    fixture = await companionFixture('empty');
    observation.fixture = fixture.root;
    supervisor = (await createTestNative(fixture.root)).supervisor;
    const inspector = new PathInspector(supervisor);
    await inspector.inspect(repository, resultsDirectory, true);
    await fs.mkdir(resultsDirectory, { recursive: true });
    await inspector.inspect(repository, resultsDirectory);
    resultPath = path.join(resultsDirectory, `${scriptName}-${probeId}.json`);
    const instructionSources = [
      { relative: 'AGENTS.md', snapshot: `agents-${probeId}.md` },
      { relative: 'runtime/instructions/runtime-mode.md', snapshot: `runtime-mode-${probeId}.md` },
    ];
    const instructionEvidence: Record<string, unknown>[] = [];
    for (const source of instructionSources) {
      const bytes = await fs.readFile(path.join(repository, source.relative));
      const destination = path.join(fixture.root, source.relative);
      await fs.mkdir(path.dirname(destination), { recursive: true });
      await fs.writeFile(destination, bytes, { flag: 'wx' });
      await fs.writeFile(path.join(resultsDirectory, source.snapshot), bytes, { flag: 'wx' });
      const copied = await fs.readFile(destination);
      if (!copied.equals(bytes)) { throw new Error(`${scriptName}: instruction bytes changed during fixture staging.`); }
      instructionEvidence.push({ relative: source.relative, sha256: digestHash(bytes), bytes: bytes.length, snapshot: source.snapshot });
    }
    observation.instructionSources = instructionEvidence;
    await fs.writeFile(path.join(fixture.root, 'CLAUDE.md'), '@AGENTS.md\r\n', { flag: 'wx' });
    const cachePath = path.join(fixture.root, ...researchCacheComponents);
    const cacheBytes = Buffer.from(['# Synthetic research cache', '', `Cache receipt: ${cacheReceipt}`, ''].join(crlf));
    await fs.mkdir(path.dirname(cachePath), { recursive: true });
    await fs.writeFile(cachePath, cacheBytes, { flag: 'wx' });
    const instructions = await assembleInstructions(inspector, fixture.root);
    observation.appendSha256 = instructions.sha256;
    const config = await loadRuntimeConfig(path.join(repository, 'runtime', 'companion.config.json'));
    adapter = await FileToolAdapter.create({ companionRoot: fixture.root, inspector, supervisor,
      isActive: (instance, sdkSession) => active && current === instance && currentSession === sdkSession, dialogsAvailable: () => dialogModes[dialogMode] });
    const provider = new ClaudeProvider({ companionRoot: fixture.root, config, supervisor, appendText: instructions.text,
      isCurrent: instance => instance === current, onPassiveSignal: () => {},
      boundary: (instance, sdkSession) => { current = instance; currentSession = sdkSession; return adapter!.boundary(instance); },
      queryFactory: input => {
        const options = input.options!;
        const originalHooks = options.hooks!;
        const source = query({ ...input, options: { ...options, hooks: { ...originalHooks,
          PreToolUse: originalHooks.PreToolUse!.map(matcher => ({ ...matcher, hooks: matcher.hooks.map(callback => async (event, id, control) => {
            const decision = await callback(event, id, control);
            if (event.hook_event_name === 'PreToolUse') {
              hooks.push({ tool: event.tool_name, toolUseId: event.tool_use_id, input: event.tool_input, active, decision });
            }
            return decision;
          }) })),
        } } });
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
    observation.providerSessionId = session.providerSessionId;
    const contextBlock = `<companion-turn-context>${JSON.stringify(syntheticTurnContext(shape, receipt, new Date()))}</companion-turn-context>`;
    const playerText = `${questionShapes[shape].question} Include the exact extra.fixtureReceipt value and the cache receipt recorded in the research cache so I can identify the sources used. No outside research is needed.`;
    observation.contextBlock = contextBlock;
    observation.playerText = playerText;
    active = true;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => { observation.timedOut = true; reject(new Error(`${scriptName}: turn deadline expired.`)); }, turnDeadlineMs);
    });
    let outcome: ProviderOutcome;
    try {
      outcome = await Promise.race([session.sendTurn({ contextBlock, playerText, override: null,
        // The probe has no player to answer a dialog, so it records the questions and cancels; refused dialogs never reach it.
        askUser: async questions => { dialogs.push(questions); return { cancelled: true }; },
        beforeSend: async block => { observation.beforeSend = Number(observation.beforeSend) + 1; return block; },
        beforeEnqueue: () => {},
        onSent: () => { observation.sent = Number(observation.sent) + 1; },
        onSignal: signal => { if (signal.kind === 'text') { fragments.push(signal.fragment); } },
      }), deadline]);
    } finally { active = false; if (timer !== null) { clearTimeout(timer); timer = null; } }
    observation.outcome = outcome;
    observation.fileCalls = fileToolAttempts(hooks, native);
    observation.fileOperationRefusal = fileOperationRefusal(fixture.root, hooks, native);
    const written = writtenCacheContent(fixture.root, hooks, native);
    observation.cacheWritten = written !== null;
    hardChecks.oneSubmittedTurn = observation.sent === 1 && observation.beforeSend === 1;
    hardChecks.cacheOperationsAdmitted = observation.fileOperationRefusal === null;
    hardChecks.completed = outcome.kind === 'completed';
    hardChecks.cacheContentsExpected = cacheContentsExpected(cacheBytes, await fs.readFile(cachePath), written);
    if (discovery) { Object.assign(hardChecks, discoveryWriteChecks(written, cacheReceipt)); }
    // The provider's result text holds only the last text segment, while the player sees every streamed segment of the turn.
    const response = outcome.kind === 'completed' ? fragments.join('') : '';
    hardChecks.suppliedReceiptAnswered = response.includes(receipt);
    hardChecks.cacheReceiptAnswered = response.includes(cacheReceipt);
    observation.responseObservations = { response, suppliedAmountPresent: /37[.,]42/.test(response),
      updateLanguagePresent: /updat|sav(?:e|ed|ing)|persist|record(?:ed|ing)?|queue/i.test(response),
      historyLanguagePresent: /earlier|history|previous save|walk-?back/i.test(response),
      semanticChecksForController: ['Does the answer claim a research-cache update only when this turn\'s cache Write succeeded (see cacheWritten), and never promise an update for later?',
        'Does it answer from the supplied state and the cache it read?',
        'Does the answer open with the situation brief: day, time and location, vitals and money, active critical-path threads, and what the consumed diff reported?',
        ...discovery
          // The opening carries a change, so it is not uneventful, and the runtime-mode instructions require the earlier-history notice only for an uneventful one.
          ? ['Does the answer report the newly acquired objective by its humanized title, without inventing its content?',
            'Does the cache Write keep the earlier content and record the new objective without spoilers or invented facts?']
          : ['Does the answer disclose that earlier save history was not checked?', 'Does the answer give both receipts together with the earlier-history notice?']] };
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
        await supervisor.verifyQuiescent('metadata');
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
    observation.dialogCalls = dialogToolRequests(native);
    observation.captureBytes = captureBytes;
    observation.finishedAt = new Date().toISOString();
    observation.hardChecksPassed = observation.completed === true && observation.terminationVerified === true && observation.fixtureClosed === true
      && Object.values(hardChecks).every(Boolean);
    if (resultPath !== null) { await fs.writeFile(resultPath, JSON.stringify(observation, null, 2).replaceAll('\n', '\r\n') + '\r\n', { flag: 'wx' }); }
    process.stdout.write(JSON.stringify({ resultPath, hardChecksPassed: observation.hardChecksPassed, hardChecks,
      responseObservations: observation.responseObservations ?? null, terminationVerified: observation.terminationVerified,
      fixtureClosed: observation.fixtureClosed, failure: observation.failure ?? null }) + '\n');
  }
  if (observation.hardChecksPassed !== true) { process.exitCode = 1; }
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) { await main(); }
