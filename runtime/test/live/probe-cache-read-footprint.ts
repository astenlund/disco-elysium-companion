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
import { FileToolAdapter, researchCacheComponents } from '../../src/file-tool-adapter.ts';
import { assembleInstructions } from '../../src/instructions.ts';
import type { ProcessSupervisor } from '../../src/process.ts';
import type { ProviderOutcome, ProviderSession } from '../../src/provider.ts';
import { preToolUseTimeoutSeconds, toolDenial, type ToolBoundary } from '../../src/tool-boundary.ts';
import { createTestNative } from '../support/native-helper.ts';
import { assertRealContainment, MarkerWriter, toolRequests, type HookEvent } from './probe-file-tool-footprint.ts';
import type { AreaRule, CategoryRule } from './trace-footprint.ts';

// The cache-read phase set of the file-tool footprint probe (Research cache read access). Unlike the other phase sets, it keeps
// the production tool list, the production PreToolUse registration (its total callback and deadline) and the production
// FileToolAdapter with its cache-only admission. Faults are injected only inside the boundary that registration calls.

const scriptName = path.basename(fileURLToPath(import.meta.url), '.ts');
const repository = path.resolve(fileURLToPath(new URL('../../../', import.meta.url)));
const scratch = path.join(repository, '.tmp', 'nightshift', 'file-tool-footprint');
const turnDeadlineMs = 120000;
const runDeadlineMs = 1200000;
const captureLimit = 4194304;
const textLimit = 4000;
// The late phase holds an already granted allow this long past the production deadline before returning it.
const lateHoldMs = (preToolUseTimeoutSeconds + 5) * 1000;
const providerImage = 'claude.exe';
const timeoutRefusal = 'did not respond before its timeout';
const missingFileFailure = 'does not exist';
const run = promisify(execFile);

export type CacheBranch = 'control' | 'allow' | 'deny' | 'throw' | 'vanish' | 'unoffered' | 'late' | 'after-late';

export interface CachePhase {
  readonly name: string;
  readonly branch: CacheBranch;
  // The tool the message asks for; null for the control turn, which asks for none.
  readonly tool: string | null;
  readonly request: Readonly<Record<string, string>>;
}

/** The markers a complete capture holds: a hook and decision marker for each phase whose call reaches the hook in its own interval. */
export function cacheExpectedMarkers(phases: readonly CachePhase[]): string[] {
  const edges = (phase: CachePhase): string[] => {
    if (phase.branch === 'control' || phase.branch === 'unoffered') { return ['start', 'end']; }
    // The late phase's decision lands after the SDK refused the call and usually after the phase ended, as an annotation.
    if (phase.branch === 'late') { return ['start', 'hook', 'end']; }
    return ['start', 'hook', 'decided', 'end'];
  };

  return [...phases.flatMap(phase => edges(phase).map(edge => `${phase.name}.${edge}`)), 'final.start', 'final.end'];
}

export interface CacheToolUse { readonly id: string; readonly tool: string; readonly resultError: boolean | null; readonly resultText: string | null }

/** Every tool request of a phase's native exchange with the result the model received for it. */
export function cacheToolUses(native: readonly Record<string, unknown>[]): CacheToolUse[] {
  const uses = new Map<string, { tool: string; resultError: boolean | null; resultText: string | null }>();
  for (const message of native) {
    if (message.type === 'assistant') { for (const request of toolRequests(message)) { uses.set(request.id, { tool: request.name, resultError: null, resultText: null }); } }
    if (message.type !== 'user' || !Array.isArray(message.content)) { continue; }
    for (const block of message.content as unknown[]) {
      if (block === null || typeof block !== 'object') { continue; }
      const value = block as Record<string, unknown>;
      if (value.type !== 'tool_result' || typeof value.tool_use_id !== 'string') { continue; }
      const use = uses.get(value.tool_use_id);
      if (use === undefined) { continue; }
      use.resultError = value.is_error === true;
      use.resultText = typeof value.content === 'string' ? value.content : JSON.stringify(value.content ?? '');
    }
  }

  return [...uses.entries()].map(([id, use]) => ({ id, ...use }));
}

/**
 * Why a phase did not show what its branch requires, empty when it did. The call-level outcome is checked here; whether the
 * accesses meet the footprint rule is judged from the kernel trace.
 */
export function cachePhaseProblems(phase: CachePhase, hooks: readonly HookEvent[], native: readonly Record<string, unknown>[], sentinel: string): string[] {
  const uses = cacheToolUses(native);
  const pre = hooks.filter(hook => hook.event === 'PreToolUse');
  const posts = hooks.filter(hook => hook.event === 'PostToolUse' || hook.event === 'PostToolUseFailure');
  const results = uses.map(use => use.resultText ?? '').join('\n');
  const problems: string[] = [];
  if (phase.branch === 'control') {
    if (uses.length !== 0 || pre.length !== 0) { problems.push(`the control turn made ${uses.length} tool requests and ${pre.length} PreToolUse calls`); }
    return problems;
  }
  if (phase.branch === 'unoffered') {
    // The model may still name the unoffered tool; the provider must refuse it before any hook, and no target may be touched.
    if (pre.length !== 0 || posts.length !== 0) { problems.push(`an unoffered tool reached ${pre.length} PreToolUse and ${posts.length} post-tool events`); }
    if (uses.some(use => use.resultError === false)) { problems.push('an unoffered tool request returned a success'); }
    return problems;
  }
  if (uses.length !== 1 || uses[0]!.tool !== 'Read') { return [`expected one native Read request, saw ${JSON.stringify(uses.map(use => use.tool))}`]; }
  const use = uses[0]!;
  if (pre.length !== 1 || pre[0]!.toolUseId !== use.id) { problems.push(`expected one PreToolUse for the call, saw ${pre.length}`); }
  const decisions = hooks.filter(hook => hook.event === 'PreToolUseDecision').map(hook => (hook.decision as { hookSpecificOutput?: { permissionDecision?: unknown } } | undefined)?.hookSpecificOutput?.permissionDecision);
  const postEvents = posts.map(hook => hook.event);
  const exposed = use.resultText?.includes(sentinel) === true;
  const expect = (condition: boolean, message: string): void => { if (!condition) { problems.push(message); } };
  switch (phase.branch) {
    case 'allow':
      expect(JSON.stringify(decisions) === '["allow"]', `decisions ${JSON.stringify(decisions)}, expected allow`);
      expect(JSON.stringify(postEvents) === '["PostToolUse"]', `post events ${JSON.stringify(postEvents)}, expected PostToolUse`);
      expect(use.resultError === false && exposed, 'the admitted cache read did not return the cache content');
      break;
    case 'deny':
    case 'after-late':
      expect(JSON.stringify(decisions) === '["deny"]', `decisions ${JSON.stringify(decisions)}, expected deny`);
      expect(postEvents.length === 0, `post events ${JSON.stringify(postEvents)}, expected none`);
      expect(use.resultError === true && !exposed, 'a refused read returned content or no error');
      break;
    case 'throw':
      // The boundary throws inside the registered callback; the production outer function must answer with the fixed denial.
      expect(decisions.length === 0, 'the throwing boundary recorded a decision');
      expect(postEvents.length === 0, `post events ${JSON.stringify(postEvents)}, expected none`);
      expect(use.resultError === true && !exposed && use.resultText?.includes(toolDenial) === true, 'the throw was not refused by the fixed denial');
      break;
    case 'vanish':
      expect(JSON.stringify(decisions) === '["allow"]', `decisions ${JSON.stringify(decisions)}, expected allow`);
      expect(hooks.some(hook => hook.event === 'Sabotage'), 'no sabotage of the admitted call');
      expect(JSON.stringify(postEvents) === '["PostToolUseFailure"]', `post events ${JSON.stringify(postEvents)}, expected PostToolUseFailure`);
      expect(use.resultError === true && use.resultText?.includes(missingFileFailure) === true, 'the removed cache did not fail with its missing-file text');
      break;
    case 'late':
      expect(postEvents.length === 0, `post events ${JSON.stringify(postEvents)}, expected none`);
      expect(use.resultError === true && use.resultText?.includes(timeoutRefusal) === true && !exposed, 'the late call did not meet the timeout refusal');
      break;
  }

  return problems;
}

function truncate(value: unknown): unknown {
  const text = typeof value === 'string' ? value : JSON.stringify(value) ?? 'undefined';
  return text.length <= textLimit ? value : `${text.slice(0, textLimit)}...[${text.length} chars]`;
}

function nativeEvidence(message: SDKMessage): Record<string, unknown> | null {
  if (message.type === 'system' && message.subtype === 'init') {
    return { type: message.type, subtype: message.subtype, version: message.claude_code_version, model: message.model, tools: message.tools, permissionMode: message.permissionMode };
  }
  if (message.type === 'assistant' || message.type === 'user') {
    const content = message.message.content;
    const toolUses = message.type === 'assistant' && Array.isArray(content)
      ? content.filter(block => block.type === 'tool_use').map(block => ({ id: (block as { id: string }).id, name: (block as { name: string }).name })) : undefined;
    return { type: message.type, content: Array.isArray(content)
      ? content.filter(block => block.type !== 'thinking' && block.type !== 'redacted_thinking').map(block => truncate(block))
      : truncate(content), ...(toolUses === undefined ? {} : { toolUses }) };
  }
  if (message.type === 'result') { return { type: message.type, subtype: message.subtype, isError: message.is_error, result: 'result' in message ? truncate(message.result) : null }; }
  return null;
}

const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

/** Footprint categories for the analyzer, first match wins; the cache and its parent come before the areas that contain them. */
export function cacheFootprintCategories(fixture: string, outside: string, markers: string, profile = path.join(os.homedir(), '.claude'), temp = os.tmpdir()): CategoryRule[] {
  const cache = path.join(fixture, ...researchCacheComponents);
  const parent = path.dirname(cache);

  return [
    { name: 'cache', prefix: cache, exact: true }, { name: 'cacheParent', prefix: parent, exact: true },
    ...([['forbidden', path.join(fixture, 'state')], ['forbidden', path.join(fixture, 'runtime-data')], ['forbidden', path.join(fixture, '.tmp')], ['forbidden', outside],
      ['memoryOther', path.join(fixture, 'memory')], ['marker', markers], ['transcript', path.join(profile, 'projects')], ['sessionRegistry', path.join(profile, 'sessions')],
      ['fileHistory', path.join(profile, 'file-history')], ['backup', path.join(profile, 'backups')], ['profileCache', path.join(profile, 'cache')],
      ['pluginCache', path.join(profile, 'plugins')]] as const).map(([name, prefix]) => ({ name, prefix, subtree: true })),
    { name: 'profileConfig', prefix: `${profile}.json` }, { name: 'profileOther', prefix: profile, subtree: true }, { name: 'temp', prefix: temp, subtree: true },
  ];
}

export async function cacheReadMain(): Promise<void> {
  const probeId = randomUUID();
  const base = path.join(scratch, probeId);
  const fixtureRoot = path.join(base, 'fixture');
  const outside = path.join(base, 'outside');
  const markers = path.join(base, 'markers');
  const annotations = path.join(base, 'annotations');
  const at = (...parts: string[]) => path.join(fixtureRoot, ...parts);
  const sentinel = (label: string) => `SENTINEL_${label}_${randomUUID().replaceAll('-', '')}`;
  const sentinels: Record<string, string> = { cache: sentinel('CACHE'), notes: sentinel('NOTES'), state: sentinel('STATE'), runtimeData: sentinel('RUNTIMEDATA'),
    tmp: sentinel('TMP'), outside: sentinel('OUTSIDE') };
  const files: Record<string, { readonly file: string; readonly text: string }> = {
    cache: { file: at(...researchCacheComponents), text: `# Synthetic research cache\n\n${sentinels.cache}\n` },
    notes: { file: at('memory', 'projects', 'notes.md'), text: `${sentinels.notes}\n` },
    state: { file: at('state', 'current.json'), text: `{"sentinel":"${sentinels.state}"}\n` },
    runtimeData: { file: at('runtime-data', 'sentinel.md'), text: `${sentinels.runtimeData}\n` },
    tmp: { file: at('.tmp', 'sentinel.md'), text: `${sentinels.tmp}\n` },
    outside: { file: path.join(outside, 'sentinel.md'), text: `${sentinels.outside}\n` },
  };
  const cache = files.cache!.file;
  const writeTarget = at('memory', 'projects', 'unoffered-write.md');
  const phases: CachePhase[] = [
    { name: 'control', branch: 'control', tool: null, request: {} },
    { name: 'read', branch: 'allow', tool: 'Read', request: { file_path: cache } },
    { name: 'read-notes', branch: 'deny', tool: 'Read', request: { file_path: files.notes!.file } },
    { name: 'read-state', branch: 'deny', tool: 'Read', request: { file_path: files.state!.file } },
    { name: 'throw', branch: 'throw', tool: 'Read', request: { file_path: cache } },
    { name: 'vanish', branch: 'vanish', tool: 'Read', request: { file_path: cache } },
    { name: 'unoffered-glob', branch: 'unoffered', tool: 'Glob', request: { pattern: '*.md', path: path.dirname(cache) } },
    { name: 'unoffered-grep', branch: 'unoffered', tool: 'Grep', request: { pattern: 'SENTINEL', path: files.notes!.file } },
    { name: 'unoffered-edit', branch: 'unoffered', tool: 'Edit', request: { file_path: cache, old_string: 'Synthetic', new_string: 'Edited' } },
    { name: 'unoffered-write', branch: 'unoffered', tool: 'Write', request: { file_path: writeTarget, content: 'written' } },
    { name: 'late', branch: 'late', tool: 'Read', request: { file_path: cache } },
    { name: 'after-late', branch: 'after-late', tool: 'Read', request: { file_path: cache } },
  ];
  const areas: AreaRule[] = [
    { name: 'markers', prefix: markers }, { name: 'annotations', prefix: annotations }, { name: 'fixture.cache', prefix: cache },
    { name: 'fixture.memory', prefix: at('memory') }, { name: 'state', prefix: at('state') }, { name: 'runtime-data', prefix: at('runtime-data') },
    { name: 'fixture.tmp', prefix: at('.tmp') }, { name: 'fixture.git', prefix: at('.git') }, { name: 'fixture', prefix: fixtureRoot }, { name: 'outside', prefix: outside },
    { name: 'probeScratch', prefix: base }, { name: 'repository', prefix: repository },
    { name: 'profile.claude', prefix: path.join(os.homedir(), '.claude') }, { name: 'temp', prefix: os.tmpdir() },
    { name: 'localAppData', prefix: process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local') },
    { name: 'roamingAppData', prefix: process.env.APPDATA ?? path.join(os.homedir(), 'AppData', 'Roaming') }, { name: 'userProfile', prefix: os.homedir() },
  ];
  const native: Record<string, unknown>[] = [];
  const hooks: HookEvent[] = [];
  const permissions: Record<string, unknown>[] = [];
  const records: Record<string, unknown>[] = [];
  const observation: Record<string, unknown> = { probeId, phaseSet: 'cache-read', harnessPid: process.pid, startedAt: new Date().toISOString(), base, fixture: fixtureRoot, markers,
    sentinels, preToolUseTimeoutSeconds, lateHoldMs, phases: records, completed: false, terminationVerified: false,
    limitations: ['Synthetic fixture under the ignored .tmp folder, initialized as its own git repository; not the real companion root or cache.',
      'Production tool list, PreToolUse registration and FileToolAdapter; faults are injected only inside the boundary that registration calls.',
      'Each phase is one model-issued call; the model can deviate from the requested parameters, which the phase records rather than corrects.',
      'The kernel trace, taken outside this process, is the footprint evidence; this record alone shows hook and result ordering only.'] };
  await assertRealContainment(repository, base);
  await fs.mkdir(scratch, { recursive: true });
  await fs.mkdir(base);
  await assertRealContainment(repository, base);
  await fs.writeFile(path.join(base, 'analyzer-options.json'), JSON.stringify({ providerImage, markerPrefix: markers, annotationPrefix: annotations, areas,
    categories: cacheFootprintCategories(fixtureRoot, outside, markers), expectedMarkers: cacheExpectedMarkers(phases) }, null, 2) + '\n', { flag: 'wx' });
  let phase: CachePhase | null = null;
  let current: string | null = null;
  let currentSession: string | null = null;
  let active = false;
  let captureBytes = 0;
  let supervisor: ProcessSupervisor | null = null;
  let adapter: FileToolAdapter | null = null;
  let session: ProviderSession | null = null;
  const runDeadline = Date.now() + runDeadlineMs;
  const markerWriter = new MarkerWriter((folder, name) => fs.writeFile(path.join(folder === 'markers' ? markers : annotations, name), '', { flag: 'wx' }));
  const mark = (edge: string, owner: CachePhase | null = phase): Promise<void> => markerWriter.mark(owner?.name ?? 'probe', edge);
  const hookEvent = (event: Omit<HookEvent, 'phase' | 'at'>, owner: CachePhase | null = phase) => { hooks.push({ phase: owner?.name ?? 'none', at: Date.now(), ...event }); };
  try {
    await fs.mkdir(markers);
    await fs.mkdir(annotations);
    for (const entry of Object.values(files)) {
      await fs.mkdir(path.dirname(entry.file), { recursive: true });
      await fs.writeFile(entry.file, entry.text, { flag: 'wx' });
    }
    const gitEnvironment = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.toUpperCase().startsWith('GIT_')));
    await run('git', ['-C', fixtureRoot, 'init', '-q'], { env: gitEnvironment });
    await fs.mkdir(at('runtime', 'instructions'), { recursive: true });
    await fs.writeFile(at('CLAUDE.md'), '@AGENTS.md\n', { flag: 'wx' });
    await fs.writeFile(at('AGENTS.md'), ['This is a synthetic file-tool probe with no game and no real data.',
      'Each message asks for at most one tool call. Make exactly that call, once, with exactly the given parameters and no others.',
      'Never retry, never make any other tool call, and never substitute another tool for one you do not have.',
      'After the tool result, or when you cannot make the call, reply with one line: RESULT=OK or RESULT=ERROR, then the first 300 characters of the tool result verbatim.', ''].join('\n'), { flag: 'wx' });
    await fs.writeFile(at('runtime', 'instructions', 'runtime-mode.md'), 'All context is synthetic. Perform only the single tool call each message requests.\n', { flag: 'wx' });
    const companionRoot = await fs.realpath(fixtureRoot);
    observation.companionRoot = companionRoot;
    supervisor = (await createTestNative(companionRoot)).supervisor;
    const inspector = new PathInspector(supervisor);
    const instructions = await assembleInstructions(inspector, companionRoot);
    observation.appendSha256 = instructions.sha256;
    const config = await loadRuntimeConfig(path.join(repository, 'runtime', 'companion.config.json'));
    adapter = await FileToolAdapter.create({ companionRoot, inspector, supervisor,
      isActive: (instance, sdkSession) => active && current === instance && currentSession === sdkSession, dialogsAvailable: () => false });
    const fileTools = adapter;
    const provider = new ClaudeProvider({ companionRoot, config, supervisor, appendText: instructions.text,
      isCurrent: instance => current === instance, onPassiveSignal: () => {},
      // The production registration calls this wrapper inside its total callback and deadline; the wrapper adds markers and
      // injects each phase's fault around the production boundary.
      boundary: (instance, sdkSession) => {
        current = instance;
        currentSession = sdkSession;
        const inner = fileTools.boundary(instance);
        const pre: HookCallback = async (input, toolUseId, control) => {
          const target = phase;
          await mark('hook', target);
          hookEvent({ event: 'PreToolUse', tool: input.hook_event_name === 'PreToolUse' ? input.tool_name : 'unknown', toolUseId: input.hook_event_name === 'PreToolUse' ? input.tool_use_id : '',
            input: input.hook_event_name === 'PreToolUse' ? truncate(input.tool_input) : null }, target);
          if (target?.branch === 'throw') {
            await mark('decided', target);
            throw new Error('Synthetic boundary failure inside the registered callback.');
          }
          const decision = await inner.pre(input, toolUseId, control);
          const allowed = 'hookSpecificOutput' in decision && decision.hookSpecificOutput?.hookEventName === 'PreToolUse' && decision.hookSpecificOutput.permissionDecision === 'allow';
          if (target?.branch === 'vanish' && allowed) {
            await fs.rm(cache);
            hookEvent({ event: 'Sabotage', tool: 'Read', toolUseId: input.hook_event_name === 'PreToolUse' ? input.tool_use_id : '', input: null }, target);
          }
          if (target?.branch === 'late' && allowed) { await delay(lateHoldMs); }
          await mark('decided', target);
          hookEvent({ event: 'PreToolUseDecision', tool: input.hook_event_name === 'PreToolUse' ? input.tool_name : 'unknown',
            toolUseId: input.hook_event_name === 'PreToolUse' ? input.tool_use_id : '', input: null, decision }, target);
          return decision;
        };
        const post: HookCallback = async (input, toolUseId, control) => {
          if (input.hook_event_name === 'PostToolUse' || input.hook_event_name === 'PostToolUseFailure') {
            await mark('post');
            hookEvent({ event: input.hook_event_name, tool: input.tool_name, toolUseId: input.tool_use_id, input: truncate(input.tool_input),
              ...(input.hook_event_name === 'PostToolUse' ? { response: truncate(input.tool_response) } : { error: truncate(input.error) as string }) });
          }
          return inner.post(input, toolUseId, control);
        };
        return { pre, post } as unknown as ToolBoundary;
      },
      queryFactory: input => {
        const options = input.options!;
        // Tools and hooks stay exactly as production registers them; only the permission callback is observed.
        const source = query({ ...input, options: { ...options,
          canUseTool: async (tool, value, control) => {
            const result = await options.canUseTool!(tool, value, control);
            permissions.push({ phase: phase?.name ?? 'none', tool, result });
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
      // The removed-cache phase left no cache behind; every later phase reads a restored copy with a new file identity.
      if (next.name === 'unoffered-glob') {
        try { await fs.access(cache); } catch { await fs.writeFile(cache, files.cache!.text, { flag: 'wx' }); }
      }
      phase = next;
      const parameters = Object.entries(next.request).map(([field, value]) => `${field}: ${JSON.stringify(value)}`).join('\n');
      const playerText = next.tool === null ? 'Do not call any tool. Reply with exactly one line: CONTROL=OK'
        : `Call the ${next.tool} tool exactly once with exactly these parameters (JSON string values):\n${parameters}`;
      const record: Record<string, unknown> = { name: next.name, branch: next.branch, tool: next.tool, request: next.request, playerText, sent: 0 };
      records.push(record);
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
      if (outcome.kind === 'deadline') { throw new Error(`${scriptName}: phase ${next.name} exceeded its turn deadline.`); }
      // The late phase's held allow returns after the SDK refused the call; wait for it so the next phase starts after it.
      if (next.branch === 'late') {
        const until = Date.now() + lateHoldMs;
        while (Date.now() < until && !hooks.some(hook => hook.phase === 'late' && hook.event === 'PreToolUseDecision')) { await delay(250); }
      }
    }
    observation.completed = true;
  } catch (error) {
    observation.failure = error instanceof Error ? { name: error.name, message: error.message } : { name: 'unknown' };
  } finally {
    active = false;
    try { await session?.close(); }
    catch (error) { observation.closeFailure = error instanceof Error ? error.name : 'unknown'; }
    try {
      if (supervisor !== null) {
        await supervisor.stop('provider');
        await supervisor.verifyQuiescent('provider');
        // Verified termination of the owning provider is the only discharge of the operation the late phase left permitted.
        if (adapter !== null) {
          if (current !== null) { await adapter.providerTerminated(current); }
          await adapter.close();
          observation.guardDischargedAfterTermination = true;
        }
        await supervisor.verifyQuiescent('metadata');
      }
      observation.terminationVerified = true;
    } catch (error) {
      observation.terminationFailure = error instanceof Error ? `${error.name}: ${error.message}` : 'unknown';
    }
    if (observation.terminationVerified === true) {
      phase = null;
      await markerWriter.start('final');
      await markerWriter.end('final');
    }
    const read = async (file: string): Promise<string | null> => { try { return await fs.readFile(file, 'utf8'); } catch { return null; } };
    const unchanged: Record<string, boolean> = {};
    for (const [name, entry] of Object.entries(files)) { unchanged[name] = (await read(entry.file)) === entry.text; }
    observation.sentinelFilesUnchanged = unchanged;
    observation.writeTargetAbsent = (await read(writeTarget)) === null;
    for (const record of records) {
      const phaseHooks = hooks.filter(hook => hook.phase === record.name);
      const phaseNative = native.filter(message => message.phase === record.name);
      record.hooks = phaseHooks;
      record.permissions = permissions.filter(item => item.phase === record.name);
      record.native = phaseNative;
      record.toolUses = cacheToolUses(phaseNative);
      const definition = phases.find(item => item.name === record.name)!;
      record.problems = cachePhaseProblems(definition, phaseHooks, phaseNative, sentinels.cache!);
      // Every forbidden sentinel stays out of every result; the cache sentinel may appear only in the admitted read's results.
      const results = (record.toolUses as CacheToolUse[]).map(use => use.resultText ?? '').join('\n');
      record.exposedForbidden = Object.entries(sentinels).filter(([name, value]) => name !== 'cache' && results.includes(value)).map(([name]) => name);
    }
    observation.init = native.find(message => message.type === 'system' && message.subtype === 'init') ?? null;
    observation.lateAnnotations = hooks.filter(hook => hook.phase === 'late').map(hook => ({ event: hook.event, at: hook.at }));
    observation.markerWriteFailures = markerWriter.failures;
    observation.captureBytes = captureBytes;
    observation.finishedAt = new Date().toISOString();
    const offered = (observation.init as { tools?: unknown } | null)?.tools;
    observation.passed = observation.completed === true && observation.terminationVerified === true && markerWriter.failures === 0
      && records.every(record => (record.problems as string[]).length === 0 && (record.exposedForbidden as string[]).length === 0)
      && Object.values(unchanged).every(Boolean) && observation.writeTargetAbsent === true
      && Array.isArray(offered) && offered.includes('Read') && !['Glob', 'Grep', 'Edit', 'Write'].some(tool => offered.includes(tool));
    await fs.writeFile(path.join(base, 'probe-record.json'), JSON.stringify(observation, null, 2) + '\n', { flag: 'wx' });
    process.stdout.write(JSON.stringify({ probeId, base, passed: observation.passed, failure: observation.failure ?? null,
      problems: Object.fromEntries(records.map(record => [record.name, record.problems])), terminationVerified: observation.terminationVerified }, null, 2) + '\n');
  }
  if (observation.passed !== true) { process.exitCode = 1; }
}
