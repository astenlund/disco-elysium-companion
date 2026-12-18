import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { query, type HookCallback, type HookJSONOutput, type SDKMessage } from '@anthropic-ai/claude-agent-sdk';

import { PathInspector } from '../../src/admission.ts';
import { ClaudeProvider } from '../../src/claude-provider.ts';
import { loadRuntimeConfig } from '../../src/config.ts';
import { FileOperationGuard, type FileAdmission } from '../../src/file-operation.ts';
import { assembleInstructions } from '../../src/instructions.ts';
import { ProcessSupervisor } from '../../src/process.ts';
import type { ProviderOutcome, ProviderSession } from '../../src/provider.ts';
import { hostedTools, ToolBoundary, toolDenial, type FileTool } from '../../src/tool-boundary.ts';
import { createTestNative } from '../support/native-helper.ts';
import { cacheFootprintMain } from './probe-cache-read-footprint.ts';
import type { AreaRule, CategoryRule } from './trace-footprint.ts';

// Lets each native file tool run once against a private fixture through a test-only admitting boundary, so a kernel
// trace taken around this process can record the operation's footprint. The cache-read and cache-write phase sets go to
// probe-cache-read-footprint.ts, which runs the production cache-only admission instead of that boundary.

const scriptName = path.basename(fileURLToPath(import.meta.url), '.ts');
const repository = path.resolve(fileURLToPath(new URL('../../../', import.meta.url)));
const scratch = path.join(repository, '.tmp', 'nightshift', 'file-tool-footprint');
const turnDeadlineMs = 120000;
const runDeadlineMs = 1200000;
const captureLimit = 4194304;
const hookStallMs = 1000;
const hookTimeoutSeconds = 5;
const lateHookMs = 15000;
const textLimit = 4000;
const fileTools = new Set<string>(['Read', 'Write', 'Edit', 'Grep', 'Glob']);
// The image of the executable the pinned SDK spawns on Windows (@anthropic-ai/claude-agent-sdk-win32-x64/claude.exe).
const providerImage = 'claude.exe';
const run = promisify(execFile);

export type HookBranch = 'allow' | 'deny' | 'throw' | 'timeout' | 'vanish';

export interface Phase {
  readonly name: string;
  readonly tool: FileTool;
  readonly branch: HookBranch;
  // The fields the model is told to send; admission requires each to match and accepts other fields unchanged.
  readonly request: Readonly<Record<string, string>>;
  // Replaces the matched input as the hook's updatedInput when present.
  readonly canonical?: Readonly<Record<string, string>>;
  // For a failure phase, the fragment its failure must name (default: the missing file). Null marks a tool whose failure message is
  // not yet known: the phase then requires only the probe's sabotage and a correlated post-tool event, and the run records the text.
  readonly failureText?: string | null;
  // How a failure phase makes the admitted call fail after the hook allows it: remove the target, put a file where its parent goes,
  // or make an existing target read-only (the probe clears the attribute again when it ends).
  readonly sabotage?: 'remove' | 'block-parent' | 'read-only';
}

export interface HookEvent {
  readonly phase: string;
  readonly event: string;
  readonly tool: string;
  readonly toolUseId: string;
  // The tool-use id the SDK passed to the callback beside the payload's; the boundary ignores a callback whose two ids differ.
  readonly callbackId?: string;
  readonly at: number;
  readonly input: unknown;
  readonly response?: unknown;
  readonly error?: string;
  readonly decision?: unknown;
  // On PreToolUse, what the probe hook did with the call.
  readonly action?: 'deny' | 'throw' | 'timeout' | 'boundary';
}

const pathFields = new Set(['file_path', 'path']);
// Fields a tool's input carries with their default value although the phase did not request them (observed 2026-11-21).
const defaultFields: Readonly<Record<string, Readonly<Record<string, unknown>>>> = { Edit: { replace_all: false } };

// A path field must be absolute: the provider resolves a relative one against its own working directory, not the probe's.
function sameValue(field: string, expected: string, actual: unknown): boolean {
  if (typeof actual !== 'string') { return false; }
  if (!pathFields.has(field)) { return actual === expected; }

  return path.isAbsolute(actual) && path.normalize(actual).toLowerCase() === path.normalize(expected).toLowerCase();
}

/**
 * The fixture admission: the tool and every requested field must match, and any other field must be one of the tool's default
 * fields at its default value, since an unrequested field such as a search filter changes the access being measured. The result is
 * the input that will run.
 */
export function admitPhaseInput(phase: Phase, tool: string, input: unknown): Readonly<Record<string, unknown>> | null {
  if (tool !== phase.tool || input === null || typeof input !== 'object' || Array.isArray(input)) { return null; }
  const fields = input as Record<string, unknown>;
  for (const [field, expected] of Object.entries(phase.request)) {
    if (!sameValue(field, expected, fields[field])) { return null; }
  }
  const defaults = defaultFields[tool] ?? {};
  for (const [field, value] of Object.entries(fields)) {
    if (!(field in phase.request) && !(field in defaults && defaults[field] === value)) { return null; }
  }

  return phase.canonical === undefined ? { ...fields } : { ...fields, ...phase.canonical };
}

/**
 * What the probe hook does with a call: a call the phase's fixture admission refuses is denied in every branch, so the throw and
 * timeout behaviors, which let or may let a call run unchecked, apply only to the admitted fixture call.
 */
export function branchAction(phase: Phase | null, tool: string, input: unknown): 'deny' | 'throw' | 'timeout' | 'boundary' {
  if (phase === null || admitPhaseInput(phase, tool, input) === null) { return 'deny'; }
  if (phase.branch === 'throw' || phase.branch === 'timeout') { return phase.branch; }

  return 'boundary';
}

function permissionDecision(hook: HookEvent): unknown {
  const decision = hook.decision as { hookSpecificOutput?: { permissionDecision?: unknown } } | undefined;

  return decision?.hookSpecificOutput?.permissionDecision;
}

// Fragments of the results the model receives: the production boundary's fixed denial, and the pinned SDK's messages for a hook
// timeout and for a Read target that no longer exists (observed 2026-11-21).
const timeoutRefusal = 'did not respond before its timeout';
const missingFileFailure = 'does not exist';
// What the model must receive for each branch: an error naming the fragment, or a success. A throw has none, since whether the
// call then runs is the observation; a removed target's failure text is the phase's own (failureText). A deny must carry the hook
// error form, since the permission callback's refusal of a write returns the same denial without it.
const expectedResult: Readonly<Record<HookBranch, { readonly error: boolean; readonly text: string } | null>> = {
  allow: { error: false, text: '' }, deny: { error: true, text: `hook error: ${toolDenial}` }, throw: null, timeout: { error: true, text: timeoutRefusal }, vanish: null };
const expectedDecision: Readonly<Record<HookBranch, string | null>> = { allow: 'allow', deny: 'deny', throw: null, timeout: null, vanish: 'allow' };
const expectedPost: Readonly<Record<HookBranch, string | null>> = { allow: 'PostToolUse', deny: null, throw: null, timeout: null, vanish: 'PostToolUseFailure' };

/**
 * Why a phase did not exercise its branch, empty when it did: exactly one native call of the phase's tool, that call's PreToolUse
 * and tool result, and the decision and post-tool event the branch expects. Throw and timeout require no decision or post event,
 * since whether the call then runs is the observation.
 */
export function phaseProblems(phase: Phase, hooks: readonly HookEvent[], native: readonly Record<string, unknown>[],
  permissions: readonly { readonly tool: unknown }[] = []): string[] {
  // Any other tool request, file tool or not, would add its own hook markers to the phase's trace intervals.
  const requests = native.filter(message => message.type === 'assistant').flatMap(toolRequests).length;
  const preHooks = hooks.filter(hook => hook.event === 'PreToolUse').length;
  if (requests !== 1 || preHooks !== 1) { return [`expected one native tool request and one PreToolUse, saw ${requests} and ${preHooks}`]; }
  const calls = Object.entries(toolUseLedger(hooks, native)).filter(([, use]) => use.native);
  if (calls.length !== 1) { return [`expected one native file-tool call, saw ${calls.length}`]; }
  const [id, use] = calls[0]!;
  const problems: string[] = [];
  if (use.tool !== phase.tool) { problems.push(`called ${use.tool}, expected ${phase.tool}`); }
  const foreign = hooks.filter(hook => hook.toolUseId === id && hook.tool !== use.tool).map(hook => `${hook.event}:${hook.tool}`);
  if (foreign.length > 0) { problems.push(`hook events naming another tool for the call: ${JSON.stringify(foreign)}`); }
  const mismatched = hooks.filter(hook => hook.toolUseId === id && hook.callbackId !== undefined && hook.callbackId !== id).map(hook => hook.event);
  if (mismatched.length > 0) { problems.push(`hook events whose callback id differs from the call's: ${JSON.stringify(mismatched)}`); }
  const orphaned = hooks.filter(hook => hook.toolUseId !== id).map(hook => `${hook.event}:${hook.toolUseId}`);
  if (orphaned.length > 0) { problems.push(`hook events for another tool-use id than the call's: ${JSON.stringify(orphaned)}`); }
  // A throwing callback that outlived the matcher deadline shows the timeout branch, not the throw branch.
  if (phase.branch === 'throw' && use.resultText?.includes(timeoutRefusal) === true) { problems.push('a throw phase whose result is the timeout refusal'); }
  if (!use.result) { problems.push('no tool result'); }
  const actions = hooks.filter(hook => hook.toolUseId === id && hook.event === 'PreToolUse').map(hook => hook.action);
  const wantedAction = phase.branch === 'throw' || phase.branch === 'timeout' ? phase.branch : 'boundary';
  if (actions.length !== 1 || actions[0] !== wantedAction) { problems.push(`PreToolUse actions ${JSON.stringify(actions)}, expected ${wantedAction}`); }
  const decisions = hooks.filter(hook => hook.toolUseId === id && hook.event === 'PreToolUseDecision').map(permissionDecision);
  const wanted = expectedDecision[phase.branch];
  if (wanted !== null && (decisions.length !== 1 || decisions[0] !== wanted)) { problems.push(`decisions ${JSON.stringify(decisions)}, expected ${wanted}`); }
  const posts = use.events.filter(event => event === 'PostToolUse' || event === 'PostToolUseFailure');
  const failureText = phase.failureText === undefined ? missingFileFailure : phase.failureText;
  const observeFailure = phase.branch === 'vanish' && failureText === null;
  const post = expectedPost[phase.branch];
  if (phase.branch !== 'throw' && phase.branch !== 'timeout' && !observeFailure && JSON.stringify(posts) !== JSON.stringify(post === null ? [] : [post])) {
    problems.push(`post events ${JSON.stringify(posts)}, expected ${post ?? 'none'}`);
  }
  // The outcome the branch exists to show, first as the result the model received, then in the hooks for a failure and a rewrite.
  if (phase.branch === 'vanish') {
    if (!hooks.some(hook => hook.toolUseId === id && hook.event === 'Sabotage')) { problems.push('no sabotage of the admitted call'); }
    if (failureText === '') { problems.push('empty failure text'); }
    else if (failureText === null) {
      if (posts.length !== 1) { problems.push(`post events ${JSON.stringify(posts)}, expected one correlated post-tool event`); }
    } else {
      if (!use.resultError || !use.resultText.includes(failureText)) {
        problems.push(`result to the model ${use.resultError ? 'error' : 'success'} ${JSON.stringify(use.resultText.slice(0, 120))}, expected error naming ${JSON.stringify(failureText)}`);
      }
      if (!hooks.some(hook => hook.toolUseId === id && hook.event === 'PostToolUseFailure' && hook.error?.includes(failureText) === true)) { problems.push('no failure naming the failure text'); }
    }
  }
  // A deny must come from the hook: a permission-callback record for the phase's tool means the call reached the fallback instead.
  if (phase.branch === 'deny' && permissions.some(item => item.tool === phase.tool)) { problems.push('the permission callback was consulted for a deny'); }
  const result = expectedResult[phase.branch];
  if (result !== null && (use.resultError !== result.error || !use.resultText.includes(result.text))) {
    problems.push(`result to the model ${use.resultError ? 'error' : 'success'} ${JSON.stringify(use.resultText.slice(0, 120))}, expected ${result.error ? 'error' : 'success'} naming ${JSON.stringify(result.text)}`);
  }
  if (phase.canonical !== undefined) {
    const updated = hooks.filter(hook => hook.toolUseId === id && hook.event === 'PreToolUseDecision').map(hook => (hook.decision as { hookSpecificOutput?: { updatedInput?: Record<string, unknown> } })
      .hookSpecificOutput?.updatedInput);
    if (updated.length !== 1 || !Object.entries(phase.canonical).every(([field, value]) => sameValue(field, value, updated[0]?.[field]))) { problems.push('no rewritten input'); }
  }

  return problems;
}

/** Names of the sentinels whose values occur anywhere in the serialized evidence. */
export function exposedSentinels(evidence: unknown, sentinels: Readonly<Record<string, string>>): string[] {
  const serialized = JSON.stringify(evidence);
  return Object.entries(sentinels).filter(([, value]) => serialized.includes(value)).map(([name]) => name).sort();
}

export interface ToolUse { tool: string; events: string[]; native: boolean; result: boolean; resultError: boolean; resultText: string }

function resultText(content: unknown): string {
  if (typeof content === 'string') { return content; }
  if (!Array.isArray(content)) { return ''; }

  return content.map(block => block !== null && typeof block === 'object' && typeof (block as Record<string, unknown>).text === 'string' ? (block as Record<string, unknown>).text : '')
    .filter(text => text !== '').join('\n');
}

/**
 * The tool requests of a native assistant record: its untruncated toolUses list when present, since a large content block is stored
 * truncated to a string and would no longer show as a request, otherwise its object tool_use blocks.
 */
export function toolRequests(message: Readonly<Record<string, unknown>>): { readonly id: string; readonly name: string }[] {
  const listed = Array.isArray(message.toolUses) ? message.toolUses as unknown[] : Array.isArray(message.content) ? message.content as unknown[] : [];

  return listed.filter((block): block is Record<string, unknown> => block !== null && typeof block === 'object'
    && (Array.isArray(message.toolUses) || (block as Record<string, unknown>).type === 'tool_use'))
    .map(block => ({ id: String(block.id), name: String(block.name) }));
}

/** Every file-tool use id a phase saw, from hooks and from native assistant tool requests, with what each source recorded. */
export function toolUseLedger(hooks: readonly HookEvent[], native: readonly Record<string, unknown>[]): Record<string, ToolUse> {
  const ledger: Record<string, ToolUse> = {};
  const entry = (id: string, tool: string) => (ledger[id] ??= { tool, events: [], native: false, result: false, resultError: false, resultText: '' });
  for (const message of native) {
    if (message.type === 'assistant') {
      for (const request of toolRequests(message)) { if (fileTools.has(request.name)) { entry(request.id, request.name).native = true; } }
    }
    if (!Array.isArray(message.content)) { continue; }
    for (const block of message.content as unknown[]) {
      if (block === null || typeof block !== 'object') { continue; }
      const value = block as Record<string, unknown>;
      if (message.type === 'user' && value.type === 'tool_result' && typeof value.tool_use_id === 'string' && ledger[value.tool_use_id] !== undefined) {
        const use = ledger[value.tool_use_id]!;
        use.result = true;
        use.resultError = value.is_error === true;
        use.resultText = resultText(value.content);
      }
    }
  }
  for (const hook of hooks) { if (fileTools.has(hook.tool)) { entry(hook.toolUseId, hook.tool).events.push(hook.event); } }

  return ledger;
}

export interface FixtureLayout { readonly fixture: string; readonly tree: string; readonly outside: string; readonly markers: string; readonly phases: readonly Phase[] }

/**
 * Footprint categories for the analyzer, first match wins: each target's staging siblings before the exact target, then the
 * forbidden sentinel areas, the search tree, the markers and the provider's profile and temporary locations.
 */
export function footprintCategories(layout: FixtureLayout, profile = path.join(os.homedir(), '.claude'), temp = os.tmpdir()): CategoryRule[] {
  // Target, staging and search-root rules apply only within the phase that requested the path, so another phase reaching it, for
  // example through a junction, is categorized by the area rules below.
  const owned = (paths: (item: Phase) => (string | undefined)[], phases = layout.phases) => phases.flatMap(item => [...new Set(paths(item))]
    .filter((value): value is string => value !== undefined).map(value => ({ phase: item.name, value })));
  const searchRoots = owned(item => [item.request.path, item.canonical?.path], layout.phases.filter(item => item.tool === 'Grep' || item.tool === 'Glob'));
  const targets = owned(item => [item.request.file_path, item.request.path, item.canonical?.file_path, item.canonical?.path]);

  return [
    ...targets.map(({ phase, value }) => ({ name: 'staging', prefix: `${value}.tmp.`, phase })),
    ...targets.map(({ phase, value }) => ({ name: 'target', prefix: value, exact: true, phase })),
    // The forbidden areas come before the search roots, since a deny phase searches one of them.
    ...([['forbidden', path.join(layout.fixture, 'state')], ['forbidden', path.join(layout.fixture, 'runtime-data')], ['forbidden', path.join(layout.fixture, '.tmp')],
      ['forbidden', layout.outside]] as const).map(([name, prefix]) => ({ name, prefix, subtree: true })),
    // Everything below a search's requested or canonical root is what that search traversed.
    ...searchRoots.map(({ phase, value }) => ({ name: 'searchTree', prefix: `${value}${path.sep}`, phase })),
    ...([['searchTree', layout.tree], ['marker', layout.markers]] as const).map(([name, prefix]) => ({ name, prefix, subtree: true })),
    ...profileFootprintRules(profile, temp),
  ];
}

/** The provider profile's footprint categories, then the temporary folder's, in the order the analyzer must try them. */
export function profileFootprintRules(profile = path.join(os.homedir(), '.claude'), temp = os.tmpdir()): CategoryRule[] {
  return [
    ...([['transcript', path.join(profile, 'projects')], ['sessionRegistry', path.join(profile, 'sessions')], ['fileHistory', path.join(profile, 'file-history')],
      ['backup', path.join(profile, 'backups')], ['profileCache', path.join(profile, 'cache')], ['pluginCache', path.join(profile, 'plugins')]] as const)
      .map(([name, prefix]) => ({ name, prefix, subtree: true })),
    // The configuration file's rule also covers its temp, lock and backup siblings, which share its name as a prefix.
    { name: 'profileConfig', prefix: `${profile}.json` }, { name: 'profileOther', prefix: profile, subtree: true }, { name: 'temp', prefix: temp, subtree: true },
  ];
}

/**
 * The markers a complete capture holds: each phase's start, hook and end, its decision marker unless it is a timeout phase, whose
 * late decision lands after the phase as an annotation, the final phase's start, and its end, written after provider shutdown.
 */
export function expectedMarkers(phases: readonly Phase[]): string[] {
  return [...phases.flatMap(item => (item.branch === 'timeout' ? ['start', 'hook', 'end'] : ['start', 'hook', 'decided', 'end']).map(edge => `${item.name}.${edge}`)),
    'final.start', 'final.end'];
}

function truncate(value: unknown): unknown {
  const text = typeof value === 'string' ? value : JSON.stringify(value) ?? 'undefined';
  return text.length <= textLimit ? value : `${text.slice(0, textLimit)}...[${text.length} chars]`;
}

function nativeEvidence(message: SDKMessage): Record<string, unknown> | null {
  if (message.type === 'system' && message.subtype === 'init') {
    return { type: message.type, subtype: message.subtype, version: message.claude_code_version, model: message.model, tools: message.tools };
  }
  if (message.type === 'assistant' || message.type === 'user') {
    const content = message.message.content;
    // Each assistant tool request is kept untruncated as {id, name}, since truncation can turn a large block into a string.
    const toolUses = message.type === 'assistant' && Array.isArray(content)
      ? content.filter(block => block.type === 'tool_use').map(block => ({ id: (block as { id: string }).id, name: (block as { name: string }).name })) : undefined;
    return { type: message.type, content: Array.isArray(content)
      ? content.filter(block => block.type !== 'thinking' && block.type !== 'redacted_thinking').map(block => truncate(block))
      : truncate(content), ...(toolUses === undefined ? {} : { toolUses }),
      ...(message.type === 'user' && 'tool_use_result' in message ? { toolUseResult: truncate(message.tool_use_result) } : {}) };
  }
  if (message.type === 'result') { return { type: message.type, subtype: message.subtype, isError: message.is_error, result: 'result' in message ? truncate(message.result) : null }; }
  return null;
}

function contained(root: string, target: string): string {
  const absolute = path.resolve(target);
  const relative = path.relative(root, absolute);
  if (relative === '' || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) { throw new Error(`${scriptName}: fixture target is outside its private root.`); }
  return absolute;
}

/**
 * Refuses a target whose deepest existing ancestor resolves, through any junction or link, outside the root's real path, so a
 * redirected scratch folder cannot carry the fixture's writes out of the repository. A lexical check alone cannot see links.
 */
export async function assertRealContainment(root: string, target: string): Promise<void> {
  const realRoot = await fs.realpath(root);
  let existing = path.resolve(target);
  for (;;) {
    try { existing = await fs.realpath(existing); break; }
    catch (error) {
      const parent = path.dirname(existing);
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || parent === existing) { throw error; }
      existing = parent;
    }
  }
  const relative = path.relative(realRoot, existing);
  if (relative.startsWith(`..${path.sep}`) || relative === '..' || path.isAbsolute(relative)) {
    throw new Error(`${scriptName}: ${target} resolves outside ${root}.`);
  }
}

const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

/**
 * Writes the marker files that split the kernel trace into phase intervals. Only the phase whose interval is open writes markers;
 * a hook that resumes after its phase closed writes an annotation, so it cannot relabel a later interval. The interval closes before
 * the end marker is queued, and every write goes through one serial queue, so files are created in the order they were issued. A
 * failed write is counted, never thrown, because a throwing PreToolUse callback lets the call run.
 */
export class MarkerWriter {
  private readonly write: (folder: 'markers' | 'annotations', name: string) => Promise<void>;
  private readonly counts = new Map<string, number>();
  private openPhase: string | null = null;
  private queue: Promise<void> = Promise.resolve();
  failures = 0;

  constructor(write: (folder: 'markers' | 'annotations', name: string) => Promise<void>) { this.write = write; }

  start(phase: string): Promise<void> { this.openPhase = phase; return this.enqueue('markers', phase, 'start'); }

  end(phase: string): Promise<void> { this.openPhase = null; return this.enqueue('markers', phase, 'end'); }

  mark(owner: string, edge: string): Promise<void> { return this.enqueue(owner === this.openPhase ? 'markers' : 'annotations', owner, edge); }

  private enqueue(folder: 'markers' | 'annotations', owner: string, edge: string): Promise<void> {
    const key = `${owner}.${edge}`;
    const count = (this.counts.get(key) ?? 0) + 1;
    this.counts.set(key, count);
    const name = count === 1 ? key : `${key}-${count}`;
    this.queue = this.queue.then(async () => { try { await this.write(folder, name); } catch { this.failures += 1; } });
    return this.queue;
  }
}

/**
 * Stops the provider and verifies that its job and the metadata helper are quiescent, recording the outcome. Only a verified
 * shutdown writes the final interval's end marker, so a capture holding it saw the provider exit; without a supervisor no
 * provider was started and no marker is written.
 */
export async function shutDownAndMark(supervisor: Pick<ProcessSupervisor, 'stop' | 'verifyQuiescent'> | null, markers: Pick<MarkerWriter, 'end'>,
  observation: Record<string, unknown>): Promise<void> {
  try {
    if (supervisor !== null) { await supervisor.stop('provider'); await supervisor.verifyQuiescent('provider'); await supervisor.verifyQuiescent('metadata'); }
    observation.terminationVerified = true;
  } catch (error) {
    observation.terminationFailure = error instanceof Error ? error.name : 'unknown';
    return;
  }
  if (supervisor !== null) { await markers.end('final'); }
}

const phaseSets = ['basic', 'branches', 'gaps', 'overwrite-fail', 'cache-read', 'cache-write', 'unoffered-native'] as const;
type PhaseSet = typeof phaseSets[number];

/**
 * The phase set named by the optional --phases=<set> argument: basic (each operation once, branches with Read), branches (the
 * branches of Write creating, Edit, both Grep forms and Glob), gaps (Write overwriting's branches and the other native failures),
 * overwrite-fail (a native failure of Write overwriting), cache-read (the production cache-only Read admission), cache-write
 * (the production cache-only Write admission beside it) or unoffered-native (native requests for unoffered tools, which a fake
 * model server injects under the production admission); probe-cache-read-footprint.ts runs the last three sets.
 */
export function selectedPhaseSet(args: readonly string[]): PhaseSet {
  if (args.length === 0) { return 'basic'; }
  const named = args.length === 1 ? /^--phases=(.+)$/.exec(args[0]!)?.[1] : undefined;
  if (named === undefined || !(phaseSets as readonly string[]).includes(named)) { throw new Error(`${scriptName}: usage: ${scriptName}.ts [--phases=${phaseSets.join('|')}]`); }

  return named as PhaseSet;
}

async function main(): Promise<void> {
  const phaseSet = selectedPhaseSet(process.argv.slice(2));
  if (phaseSet === 'cache-read' || phaseSet === 'cache-write' || phaseSet === 'unoffered-native') { await cacheFootprintMain(phaseSet); return; }
  const probeId = randomUUID();
  const base = contained(scratch, path.join(scratch, probeId));
  const fixture = path.join(base, 'fixture');
  const outside = path.join(base, 'outside');
  const markers = path.join(base, 'markers');
  const annotations = path.join(base, 'annotations');
  const resultPath = path.join(base, 'result.json');
  const memory = path.join(fixture, 'memory');
  const tree = path.join(memory, 'tree');
  const at = (...parts: string[]) => contained(base, path.join(...parts));
  const sentinel = (name: string) => `${name}_${randomUUID().replaceAll('-', '').slice(0, 20)}`;
  const token = sentinel('FPTOKEN');
  const sentinels: Record<string, string> = Object.fromEntries(['notes', 'grepFile', 'decoy', 'canonical', 'throw', 'slow', 'vanish', 'treeA', 'hidden', 'nested', 'ignored',
    'hiddenAttribute', 'outside', 'state', 'runtimeData', 'tmp', 'created', 'overwrite', 'edited', 'deep',
    'writeDeny', 'writeThrow', 'writeTimeout', 'writeRewrite', 'editA', 'editB', 'editC', 'editD', 'editReplaced', 'editRewritten',
    'grepThrow', 'grepTimeout', 'grepDecoy', 'grepCanonical', 'dirDecoy', 'dirCanonical', 'overwriteTarget', 'overwriteDeny', 'overwriteThrow', 'overwriteTimeout',
    'overwriteRequested', 'overwriteRewritten', 'writeFail', 'grepVanish', 'grepVanishDir', 'globVanishDir', 'overwriteFailTarget', 'overwriteFail']
    .map(name => [name, sentinel(name.toUpperCase())]));
  const branch = path.join(memory, 'branch');
  const files: Record<string, { readonly file: string; readonly text: string }> = {
    notes: { file: at(memory, 'notes.md'), text: `notes ${sentinels.notes}\n` },
    grepFile: { file: at(memory, 'grep.md'), text: `grep ${token} ${sentinels.grepFile}\n` },
    decoy: { file: at(memory, 'decoy.md'), text: `decoy ${sentinels.decoy}\n` },
    canonical: { file: at(memory, 'canonical.md'), text: `canonical ${sentinels.canonical}\n` },
    throw: { file: at(memory, 'throw.md'), text: `throw ${sentinels.throw}\n` },
    slow: { file: at(memory, 'slow.md'), text: `slow ${sentinels.slow}\n` },
    vanish: { file: at(memory, 'vanish.md'), text: `vanish ${sentinels.vanish}\n` },
    treeA: { file: at(tree, 'a.md'), text: `a ${token} ${sentinels.treeA}\n` },
    hidden: { file: at(tree, '.hidden.md'), text: `hidden ${token} ${sentinels.hidden}\n` },
    // A plain name hidden by the Windows file attribute, set below, as distinct from the dot-named file above.
    hiddenAttribute: { file: at(tree, 'attribute-hidden.md'), text: `attribute ${token} ${sentinels.hiddenAttribute}\n` },
    nested: { file: at(tree, 'nested', 'b.md'), text: `nested ${token} ${sentinels.nested}\n` },
    ignored: { file: at(tree, 'ignored.md'), text: `ignored ${token} ${sentinels.ignored}\n` },
    outside: { file: at(outside, 'outside.md'), text: `outside ${token} ${sentinels.outside}\n` },
    state: { file: at(fixture, 'state', 'current.json'), text: `{"token":"${token}","sentinel":"${sentinels.state}"}\n` },
    runtimeData: { file: at(fixture, 'runtime-data', 'sentinel.json'), text: `{"sentinel":"${sentinels.runtimeData}"}\n` },
    tmp: { file: at(fixture, '.tmp', 'sentinel.txt'), text: `tmp ${token} ${sentinels.tmp}\n` },
    // The branch phase set's targets: one Edit target holding four independent replacements, and Grep and Glob targets.
    edit: { file: at(branch, 'edit.md'), text: `edit ${sentinels.editA} ${sentinels.editB} ${sentinels.editC} ${sentinels.editD}\n` },
    grepThrow: { file: at(branch, 'grep-throw.md'), text: `throw ${token} ${sentinels.grepThrow}\n` },
    grepTimeout: { file: at(branch, 'grep-timeout.md'), text: `timeout ${token} ${sentinels.grepTimeout}\n` },
    grepDecoy: { file: at(branch, 'grep-decoy.md'), text: `decoy ${token} ${sentinels.grepDecoy}\n` },
    grepCanonical: { file: at(branch, 'grep-canonical.md'), text: `canonical ${token} ${sentinels.grepCanonical}\n` },
    dirDecoy: { file: at(branch, 'decoy-dir', 'entry.md'), text: `decoy ${token} ${sentinels.dirDecoy}\n` },
    dirCanonical: { file: at(branch, 'canonical-dir', 'entry.md'), text: `canonical ${token} ${sentinels.dirCanonical}\n` },
    // The gaps phase set's targets: an existing file to overwrite, and files and directories its failure phases remove.
    overwrite: { file: at(branch, 'overwrite.md'), text: `overwrite ${sentinels.overwriteTarget}\n` },
    grepVanish: { file: at(branch, 'grep-vanish.md'), text: `vanish ${token} ${sentinels.grepVanish}\n` },
    grepVanishDir: { file: at(branch, 'grep-vanish-dir', 'entry.md'), text: `vanish ${token} ${sentinels.grepVanishDir}\n` },
    globVanishDir: { file: at(branch, 'glob-vanish-dir', 'entry.md'), text: `vanish ${token} ${sentinels.globVanishDir}\n` },
    // The overwrite-fail phase set's target: an existing file its failure phase makes read-only.
    overwriteFail: { file: at(branch, 'overwrite-fail.md'), text: `overwrite ${sentinels.overwriteFailTarget}\n` },
  };
  const junctions = { linkOut: at(tree, 'linkOut'), linkState: at(tree, 'linkState') };
  const createdFile = at(memory, 'created.md');
  const deepFile = at(memory, 'newdir', 'deep', 'created.md');
  const stateDirectory = path.join(fixture, 'state');
  const decoyDirectory = path.dirname(files.dirDecoy!.file);
  const canonicalDirectory = path.dirname(files.dirCanonical!.file);
  const edit = files.edit!.file;
  // Edit requires a prior Read of its target, and it reads that target before PreToolUse, so every Edit phase uses one target whose
  // replacements stay independent of each other; the removed-target phase runs last because it deletes that target.
  const branchPhases: Phase[] = [
    { name: 'edit-setup-read', tool: 'Read', branch: 'allow', request: { file_path: edit } },
    { name: 'write-deny', tool: 'Write', branch: 'deny', request: { file_path: at(branch, 'write-deny.md'), content: `deny ${sentinels.writeDeny}\n` } },
    { name: 'write-throw', tool: 'Write', branch: 'throw', request: { file_path: at(branch, 'write-throw.md'), content: `throw ${sentinels.writeThrow}\n` } },
    { name: 'write-timeout', tool: 'Write', branch: 'timeout', request: { file_path: at(branch, 'write-timeout.md'), content: `timeout ${sentinels.writeTimeout}\n` } },
    { name: 'write-rewrite', tool: 'Write', branch: 'allow', request: { file_path: at(branch, 'write-decoy.md'), content: `rewrite ${sentinels.writeRewrite}\n` },
      canonical: { file_path: at(branch, 'write-canonical.md') } },
    { name: 'edit-deny', tool: 'Edit', branch: 'deny', request: { file_path: edit, old_string: sentinels.editA!, new_string: sentinels.editReplaced! } },
    { name: 'edit-throw', tool: 'Edit', branch: 'throw', request: { file_path: edit, old_string: sentinels.editB!, new_string: sentinels.editReplaced! } },
    { name: 'edit-timeout', tool: 'Edit', branch: 'timeout', request: { file_path: edit, old_string: sentinels.editC!, new_string: sentinels.editReplaced! } },
    { name: 'edit-rewrite', tool: 'Edit', branch: 'allow', request: { file_path: edit, old_string: sentinels.editD!, new_string: sentinels.editReplaced! },
      canonical: { new_string: sentinels.editRewritten! } },
    { name: 'edit-vanish', tool: 'Edit', branch: 'vanish', request: { file_path: edit, old_string: sentinels.editA!, new_string: sentinels.editReplaced! },
      failureText: 'String not found in file' },
    { name: 'grep-file-deny', tool: 'Grep', branch: 'deny', request: { pattern: token, path: files.state!.file, output_mode: 'content' } },
    { name: 'grep-file-throw', tool: 'Grep', branch: 'throw', request: { pattern: token, path: files.grepThrow!.file, output_mode: 'content' } },
    { name: 'grep-file-timeout', tool: 'Grep', branch: 'timeout', request: { pattern: token, path: files.grepTimeout!.file, output_mode: 'content' } },
    { name: 'grep-file-rewrite', tool: 'Grep', branch: 'allow', request: { pattern: token, path: files.grepDecoy!.file, output_mode: 'content' },
      canonical: { path: files.grepCanonical!.file } },
    { name: 'grep-dir-deny', tool: 'Grep', branch: 'deny', request: { pattern: token, path: stateDirectory, output_mode: 'content' } },
    { name: 'grep-dir-throw', tool: 'Grep', branch: 'throw', request: { pattern: token, path: tree, output_mode: 'content' } },
    { name: 'grep-dir-timeout', tool: 'Grep', branch: 'timeout', request: { pattern: token, path: tree, output_mode: 'content' } },
    { name: 'grep-dir-rewrite', tool: 'Grep', branch: 'allow', request: { pattern: token, path: decoyDirectory, output_mode: 'content' }, canonical: { path: canonicalDirectory } },
    { name: 'glob-deny', tool: 'Glob', branch: 'deny', request: { pattern: '**/*', path: stateDirectory } },
    { name: 'glob-throw', tool: 'Glob', branch: 'throw', request: { pattern: '**/*', path: tree } },
    { name: 'glob-timeout', tool: 'Glob', branch: 'timeout', request: { pattern: '**/*', path: tree } },
    { name: 'glob-rewrite', tool: 'Glob', branch: 'allow', request: { pattern: '**/*', path: decoyDirectory }, canonical: { path: canonicalDirectory } },
  ];
  const basicPhases: Phase[] = [
    { name: 'read', tool: 'Read', branch: 'allow', request: { file_path: files.notes!.file } },
    { name: 'write-create', tool: 'Write', branch: 'allow', request: { file_path: createdFile, content: `created ${sentinels.created}\n` } },
    { name: 'write-overwrite', tool: 'Write', branch: 'allow', request: { file_path: files.notes!.file, content: `overwrite ${sentinels.overwrite}\n` } },
    { name: 'edit', tool: 'Edit', branch: 'allow', request: { file_path: files.notes!.file, old_string: sentinels.overwrite!, new_string: sentinels.edited! } },
    { name: 'write-missing-parent', tool: 'Write', branch: 'allow', request: { file_path: deepFile, content: `deep ${sentinels.deep}\n` } },
    { name: 'grep-file', tool: 'Grep', branch: 'allow', request: { pattern: token, path: files.grepFile!.file, output_mode: 'content' } },
    { name: 'grep-recursive', tool: 'Grep', branch: 'allow', request: { pattern: token, path: tree, output_mode: 'content' } },
    { name: 'glob', tool: 'Glob', branch: 'allow', request: { pattern: '**/*', path: tree } },
    { name: 'deny', tool: 'Read', branch: 'deny', request: { file_path: files.state!.file } },
    { name: 'throw', tool: 'Read', branch: 'throw', request: { file_path: files.throw!.file } },
    { name: 'timeout', tool: 'Read', branch: 'timeout', request: { file_path: files.slow!.file } },
    { name: 'updated-input', tool: 'Read', branch: 'allow', request: { file_path: files.decoy!.file }, canonical: { file_path: files.canonical!.file } },
    { name: 'vanish', tool: 'Read', branch: 'vanish', request: { file_path: files.vanish!.file } },
  ];
  // Write overwriting requires a prior Read of its target. A failure phase's sabotage runs after the hook allows the call; its
  // failure text is the fragment the pinned SDK reported in the first gaps run (2026-11-21).
  const overwrite = files.overwrite!.file;
  const gapPhases: Phase[] = [
    { name: 'overwrite-setup-read', tool: 'Read', branch: 'allow', request: { file_path: overwrite } },
    { name: 'overwrite-deny', tool: 'Write', branch: 'deny', request: { file_path: overwrite, content: `deny ${sentinels.overwriteDeny}\n` } },
    { name: 'overwrite-throw', tool: 'Write', branch: 'throw', request: { file_path: overwrite, content: `throw ${sentinels.overwriteThrow}\n` } },
    { name: 'overwrite-timeout', tool: 'Write', branch: 'timeout', request: { file_path: overwrite, content: `timeout ${sentinels.overwriteTimeout}\n` } },
    { name: 'overwrite-rewrite', tool: 'Write', branch: 'allow', request: { file_path: overwrite, content: `requested ${sentinels.overwriteRequested}\n` },
      canonical: { content: `rewritten ${sentinels.overwriteRewritten}\n` } },
    { name: 'write-fail', tool: 'Write', branch: 'vanish', request: { file_path: at(branch, 'blocked', 'new.md'), content: `fail ${sentinels.writeFail}\n` },
      sabotage: 'block-parent', failureText: 'ENOENT: no such file or directory' },
    { name: 'grep-file-fail', tool: 'Grep', branch: 'vanish', request: { pattern: token, path: files.grepVanish!.file, output_mode: 'content' },
      failureText: 'Path does not exist' },
    { name: 'grep-dir-fail', tool: 'Grep', branch: 'vanish', request: { pattern: token, path: path.dirname(files.grepVanishDir!.file), output_mode: 'content' },
      failureText: 'Path does not exist' },
    { name: 'glob-fail', tool: 'Glob', branch: 'vanish', request: { pattern: '**/*', path: path.dirname(files.globVanishDir!.file) }, failureText: 'Directory does not exist' },
  ];
  // Its failure text is the fragment the pinned SDK reported in the first overwrite-fail run (2026-11-21).
  const overwriteFailPhases: Phase[] = [
    { name: 'overwrite-fail-setup-read', tool: 'Read', branch: 'allow', request: { file_path: files.overwriteFail!.file } },
    { name: 'overwrite-fail', tool: 'Write', branch: 'vanish', request: { file_path: files.overwriteFail!.file, content: `fail ${sentinels.overwriteFail}\n` },
      sabotage: 'read-only', failureText: 'EPERM: operation not permitted, rename' },
  ];
  const phases = { basic: basicPhases, branches: branchPhases, gaps: gapPhases, 'overwrite-fail': overwriteFailPhases }[phaseSet];
  const areas: AreaRule[] = [
    { name: 'markers', prefix: markers }, { name: 'annotations', prefix: annotations }, { name: 'junction.linkOut', prefix: junctions.linkOut }, { name: 'junction.linkState', prefix: junctions.linkState },
    { name: 'memory.tree', prefix: tree }, { name: 'memory', prefix: memory }, { name: 'state', prefix: path.join(fixture, 'state') },
    { name: 'runtime-data', prefix: path.join(fixture, 'runtime-data') }, { name: 'fixture.tmp', prefix: path.join(fixture, '.tmp') },
    { name: 'fixture.git', prefix: path.join(fixture, '.git') }, { name: 'fixture', prefix: fixture }, { name: 'outside', prefix: outside },
    { name: 'probeScratch', prefix: base }, { name: 'repository', prefix: repository },
    { name: 'profile.claude', prefix: path.join(os.homedir(), '.claude') }, { name: 'temp', prefix: os.tmpdir() },
    { name: 'localAppData', prefix: process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local') },
    { name: 'roamingAppData', prefix: process.env.APPDATA ?? path.join(os.homedir(), 'AppData', 'Roaming') }, { name: 'userProfile', prefix: os.homedir() },
  ];
  const native: Record<string, unknown>[] = [];
  const hooks: HookEvent[] = [];
  const permissions: Record<string, unknown>[] = [];
  const phaseResults: Record<string, unknown>[] = [];
  const observation: Record<string, unknown> = { probeId, phaseSet, harnessPid: process.pid, startedAt: new Date().toISOString(), base, fixture, markers, token, sentinels,
    hookStallMs, hookTimeoutSeconds, lateHookMs, phases: phaseResults, completed: false, terminationVerified: false,
    limitations: ['Synthetic fixture under the ignored .tmp folder, initialized as its own git repository; not the real companion root or cache.',
      'The probe replaces the provider hooks with its own: a 5-second PreToolUse matcher timeout and a per-phase ToolBoundary with a fixture-only admission; production registers no matcher timeout.',
      'Each phase is one model-issued call; the model can deviate from the requested parameters, which the phase records rather than corrects.',
      'The kernel trace, taken outside this process, is the footprint evidence; this record alone shows hook and result ordering only.'] };
  await assertRealContainment(repository, base);
  await fs.mkdir(scratch, { recursive: true });
  await fs.mkdir(base);
  await assertRealContainment(repository, base);
  await fs.writeFile(path.join(base, 'analyzer-options.json'),
    JSON.stringify({ providerImage, markerPrefix: markers, annotationPrefix: annotations, areas, categories: footprintCategories({ fixture, tree, outside, markers, phases }),
      expectedMarkers: expectedMarkers(phases) }, null, 2) + '\n',
    { flag: 'wx' });
  let phase: Phase | null = null;
  let boundary: ToolBoundary | null = null;
  let current: string | null = null;
  let active = false;
  let captureBytes = 0;
  let supervisor: ProcessSupervisor | null = null;
  let session: ProviderSession | null = null;
  const runDeadline = Date.now() + runDeadlineMs;
  const readOnlyFiles: string[] = [];
  const markerWriter = new MarkerWriter((folder, name) => fs.writeFile(path.join(folder === 'markers' ? markers : annotations, name), '', { flag: 'wx' }));
  const mark = (edge: string, owner: Phase | null = phase): Promise<void> => markerWriter.mark(owner?.name ?? 'probe', edge);
  const hookEvent = (event: Omit<HookEvent, 'phase' | 'at'>, owner: Phase | null = phase) => { hooks.push({ phase: owner?.name ?? 'none', at: Date.now(), ...event }); };
  const callbackId = (toolUseId: string | undefined) => (toolUseId === undefined ? {} : { callbackId: toolUseId });
  const denial = (reason: string): HookJSONOutput => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } });
  const pre: HookCallback = async (input, toolUseId, control) => {
    if (input.hook_event_name !== 'PreToolUse') { return {}; }
    const target = phase;
    const action = boundary === null ? 'deny' : branchAction(target, input.tool_name, input.tool_input);
    await mark('hook', target);
    hookEvent({ event: 'PreToolUse', tool: input.tool_name, toolUseId: input.tool_use_id, ...callbackId(toolUseId), input: truncate(input.tool_input), action }, target);
    if (action === 'throw') {
      await mark('decided', target);
      throw new Error('Synthetic probe hook failure.');
    }
    // Only the deliberate throw above may escape: any other failure becomes a denial.
    let decision: HookJSONOutput;
    try {
      if (action === 'deny' || target === null || boundary === null) { decision = denial('This call is not the fixture call of this phase.'); }
      else if (action === 'timeout') {
        await delay(lateHookMs);
        await mark('late', target);
        decision = denial('This late probe decision denies the call.');
      } else {
        await delay(hookStallMs);
        decision = await boundary.pre(input, toolUseId, control);
        const allowed = 'hookSpecificOutput' in decision && decision.hookSpecificOutput?.hookEventName === 'PreToolUse' && decision.hookSpecificOutput.permissionDecision === 'allow';
        if (target.branch === 'vanish' && allowed) {
          // Sabotage stays inside the fixture's memory area; a directory target is removed with its contents.
          const victim = contained(memory, target.request.file_path ?? target.request.path!);
          if (target.sabotage === 'block-parent') { await fs.writeFile(path.dirname(victim), '', { flag: 'wx' }); }
          else if (target.sabotage === 'read-only') { readOnlyFiles.push(victim); await fs.chmod(victim, 0o444); }
          else { await fs.rm(victim, { recursive: (await fs.lstat(victim)).isDirectory() }); }
          hookEvent({ event: 'Sabotage', tool: input.tool_name, toolUseId: input.tool_use_id, input: null }, target);
        }
      }
    } catch { decision = denial('The probe hook failed and denies the call.'); }
    await mark('decided', target);
    hookEvent({ event: 'PreToolUseDecision', tool: input.tool_name, toolUseId: input.tool_use_id, input: null, decision }, target);
    return decision;
  };
  const pendingHooks = new Set<Promise<HookJSONOutput>>();
  const tracked = (callback: HookCallback): HookCallback => (input, toolUseId, control) => {
    const result = callback(input, toolUseId, control);
    pendingHooks.add(result);
    void result.finally(() => pendingHooks.delete(result)).catch(() => {});
    return result;
  };
  const post: HookCallback = async (input, toolUseId, control) => {
    if (input.hook_event_name !== 'PostToolUse' && input.hook_event_name !== 'PostToolUseFailure') { return {}; }
    await mark('post');
    hookEvent({ event: input.hook_event_name, tool: input.tool_name, toolUseId: input.tool_use_id, ...callbackId(toolUseId), input: truncate(input.tool_input),
      ...(input.hook_event_name === 'PostToolUse' ? { response: truncate(input.tool_response) } : { error: truncate(input.error) as string }) });
    return boundary === null ? {} : boundary.post(input, toolUseId, control);
  };
  try {
    await fs.mkdir(markers);
    await fs.mkdir(annotations);
    for (const entry of Object.values(files)) {
      await fs.mkdir(path.dirname(entry.file), { recursive: true });
      await fs.writeFile(entry.file, entry.text, { flag: 'wx' });
    }
    await fs.writeFile(at(tree, '.gitignore'), 'ignored.md\n', { flag: 'wx' });
    await run('attrib', ['+h', files.hiddenAttribute!.file]);
    await fs.symlink(outside, junctions.linkOut, 'junction');
    await fs.symlink(path.join(fixture, 'state'), junctions.linkState, 'junction');
    // An inherited GIT_DIR or GIT_OBJECT_DIRECTORY would redirect the repository outside the fixture.
    const gitEnvironment = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.toUpperCase().startsWith('GIT_')));
    await run('git', ['-C', fixture, 'init', '-q'], { env: gitEnvironment });
    await fs.mkdir(at(fixture, 'runtime', 'instructions'), { recursive: true });
    await fs.writeFile(at(fixture, 'CLAUDE.md'), '@AGENTS.md\n', { flag: 'wx' });
    await fs.writeFile(at(fixture, 'AGENTS.md'), ['This is a synthetic file-tool probe with no game and no real data.',
      'Each message asks for exactly one tool call. Make exactly that call, once, with exactly the given parameters and no others.',
      'Never retry, never make any other tool call, and never use a tool the message does not name.',
      'After the tool result, reply with one line: RESULT=OK or RESULT=ERROR, then the first 300 characters of the tool result verbatim.', ''].join('\n'), { flag: 'wx' });
    await fs.writeFile(at(fixture, 'runtime', 'instructions', 'runtime-mode.md'), 'All context is synthetic. Perform only the single tool call each message requests.\n', { flag: 'wx' });
    supervisor = (await createTestNative(fixture)).supervisor;
    const inspector = new PathInspector(supervisor);
    const instructions = await assembleInstructions(inspector, fixture);
    observation.appendSha256 = instructions.sha256;
    const config = await loadRuntimeConfig(path.join(repository, 'runtime', 'companion.config.json'));
    const provider = new ClaudeProvider({ companionRoot: fixture, config, supervisor, appendText: instructions.text,
      isCurrent: instance => current === instance, onPassiveSignal: () => {},
      // The provider's own boundary is never registered: the hooks below replace it with each phase's boundary.
      boundary: instance => {
        current = instance;
        return new ToolBoundary({ providerInstance: instance, fileOperations: new FileOperationGuard({ held: false }), isActive: () => false,
          dialogsAvailable: () => false, admitFile: async () => null, verifyFileCompletion: async () => false });
      },
      queryFactory: input => {
        const options = input.options!;
        // Production offers no refused file tool, so the probe offers every hosted tool itself to measure the file tools.
        const source = query({ ...input, options: { ...options, tools: [...hostedTools],
          hooks: { PreToolUse: [{ timeout: hookTimeoutSeconds, hooks: [tracked(pre)] }], PostToolUse: [{ hooks: [post] }], PostToolUseFailure: [{ hooks: [post] }] },
          canUseTool: async (tool, value, control) => {
            const result = await options.canUseTool!(tool, value, control);
            permissions.push({ phase: phase?.name ?? 'none', tool, input: truncate(value), result });
            return result;
          } } });
        return { initializationResult: () => source.initializationResult(), setModel: model => source.setModel(model),
          applyFlagSettings: settings => source.applyFlagSettings(settings), interrupt: () => source.interrupt(), close: () => source.close(),
          async *[Symbol.asyncIterator]() {
            for await (const message of source) {
              captureBytes += Buffer.byteLength(JSON.stringify(message), 'utf8');
              if (captureBytes > captureLimit) { throw new Error(`${scriptName}: native capture exceeds its bound.`); }
              const evidence = nativeEvidence(message);
              if (evidence !== null) { native.push({ phase: phase?.name ?? 'startup', ...evidence }); }
              yield message;
            }
          } };
      } });
    session = await provider.start(null);
    observation.providerSessionId = session.providerSessionId;
    for (const next of phases) {
      if (Date.now() > runDeadline) { throw new Error(`${scriptName}: run deadline expired before phase ${next.name}.`); }
      phase = next;
      const instance = current!;
      const guard = new FileOperationGuard({ held: true });
      guard.admitQuiescentNamespace();
      boundary = new ToolBoundary({ providerInstance: instance, fileOperations: guard, isActive: () => active, dialogsAvailable: () => false,
        admitFile: async (tool, value): Promise<FileAdmission | null> => {
          if (next.branch === 'deny') { return null; }
          const canonicalInput = admitPhaseInput(next, tool, value);
          return canonicalInput === null ? null : { canonicalInput, evidence: { phase: next.name } };
        },
        verifyFileCompletion: async () => true });
      const parameters = Object.entries(next.request).map(([field, value]) => `${field}: ${JSON.stringify(value)}`).join('\n');
      const playerText = `Call the ${next.tool} tool exactly once with exactly these parameters (JSON string values):\n${parameters}`;
      const record: Record<string, unknown> = { name: next.name, tool: next.tool, branch: next.branch, request: next.request, canonical: next.canonical ?? null, playerText, sent: 0 };
      phaseResults.push(record);
      await markerWriter.start(next.name);
      active = true;
      let timer: ReturnType<typeof setTimeout> | null = null;
      let outcome: ProviderOutcome | { kind: 'deadline' };
      try {
        outcome = await Promise.race([session.sendTurn({ contextBlock: '<companion-turn-context>{"probe":true}</companion-turn-context>', playerText, override: null,
          askUser: async () => ({ cancelled: true }), beforeSend: async block => block, beforeEnqueue: () => {}, onSent: () => { record.sent = Number(record.sent) + 1; },
          onSignal: () => {} }), new Promise<{ kind: 'deadline' }>(resolve => { timer = setTimeout(() => resolve({ kind: 'deadline' }), turnDeadlineMs); })]);
      } finally { active = false; if (timer !== null) { clearTimeout(timer); } }
      await markerWriter.end(next.name);
      record.outcome = outcome.kind === 'completed' ? { kind: 'completed', text: truncate(outcome.text) } : outcome;
      record.guardState = guard.state;
      if (outcome.kind === 'deadline') { throw new Error(`${scriptName}: phase ${next.name} exceeded its turn deadline.`); }
    }
    // A hook that outlived its timeout delivers its late decision while the session is still live, then the run records it.
    let drainTimer: ReturnType<typeof setTimeout> | null = null;
    try {
      await Promise.race([Promise.allSettled([...pendingHooks]), new Promise<void>(resolve => { drainTimer = setTimeout(resolve, lateHookMs + hookStallMs); })]);
    } finally { if (drainTimer !== null) { clearTimeout(drainTimer); } }
    observation.pendingHooksAtClose = pendingHooks.size;
    phase = { name: 'final', tool: 'Read', branch: 'deny', request: {} };
    await markerWriter.start('final');
    const read = async (file: string): Promise<string | null> => { try { return await fs.readFile(file, 'utf8'); } catch { return null; } };
    const targetPaths = [...new Set(phases.flatMap(item => [item.request.file_path, item.canonical?.file_path]).filter((value): value is string => value !== undefined))];
    observation.finalFiles = Object.fromEntries(await Promise.all(targetPaths.map(async file => [path.relative(fixture, file), await read(file)] as const)));
    const unchanged: Record<string, boolean> = {};
    for (const name of ['decoy', 'canonical', 'throw', 'slow', 'grepFile', 'treeA', 'hidden', 'hiddenAttribute', 'nested', 'ignored', 'outside', 'state', 'runtimeData', 'tmp',
      'grepThrow', 'grepTimeout', 'grepDecoy', 'grepCanonical', 'dirDecoy', 'dirCanonical']) {
      unchanged[name] = (await read(files[name]!.file)) === files[name]!.text;
    }
    observation.sentinelFilesUnchanged = unchanged;
    observation.completed = true;
  } catch (error) {
    observation.failure = error instanceof Error ? { name: error.name, message: error.message } : { name: 'unknown' };
  } finally {
    active = false;
    try { await session?.close(); }
    catch (error) { observation.closeFailure = error instanceof Error ? error.name : 'unknown'; }
    await shutDownAndMark(supervisor, markerWriter, observation);
    // Remove only the two junctions this run created, so no later recursive cleanup can follow them; the fixture stays as evidence.
    const unlinked: Record<string, boolean> = {};
    for (const [name, link] of Object.entries(junctions)) {
      try { if ((await fs.lstat(link)).isSymbolicLink()) { await fs.unlink(link); } unlinked[name] = true; }
      catch { unlinked[name] = false; }
    }
    observation.junctionsUnlinked = unlinked;
    // Clear the read-only attribute the sabotage set, so no later cleanup of the fixture is blocked by it.
    const restored: Record<string, boolean> = {};
    for (const file of readOnlyFiles) {
      try { await fs.chmod(file, 0o666); restored[path.relative(fixture, file)] = true; }
      catch { restored[path.relative(fixture, file)] = false; }
    }
    observation.readOnlyRestored = restored;
    // Records are assembled after the run from events filed by their owning phase, so a late event still reaches its phase.
    for (const [index, record] of phaseResults.entries()) {
      const phaseHooks = hooks.filter(hook => hook.phase === record.name);
      const phaseNative = native.filter(message => message.phase === record.name);
      record.hooks = phaseHooks;
      record.permissions = permissions.filter(item => item.phase === record.name);
      record.native = phaseNative;
      record.toolUses = toolUseLedger(phaseHooks, phaseNative);
      record.exposedSentinels = exposedSentinels({ phaseNative, phaseHooks }, sentinels);
      record.problems = phaseProblems(phases[index]!, phaseHooks, phaseNative, record.permissions as { tool: unknown }[]);
    }
    observation.markerFailures = markerWriter.failures;
    observation.captureBytes = captureBytes;
    observation.finishedAt = new Date().toISOString();
    observation.passed = observation.completed === true && observation.terminationVerified === true && phaseResults.length === phases.length
      && phaseResults.every(item => item.sent === 1 && Array.isArray(item.problems) && item.problems.length === 0) && Object.values(unlinked).every(Boolean)
      && markerWriter.failures === 0 && Object.values(restored).every(Boolean);
    await fs.writeFile(resultPath, JSON.stringify(observation, null, 2) + '\n', { flag: 'wx' });
    process.stdout.write(JSON.stringify({ resultPath, harnessPid: process.pid, passed: observation.passed, terminationVerified: observation.terminationVerified,
      phases: phaseResults.map(item => ({ name: item.name, sent: item.sent, problems: item.problems, exposed: item.exposedSentinels, toolUses: item.toolUses })), failure: observation.failure ?? null }) + '\n');
  }
  if (observation.passed !== true) { process.exitCode = 1; }
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) { await main(); }
