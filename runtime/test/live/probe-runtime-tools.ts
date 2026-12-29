import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSdkMcpServer, query, tool, type HookCallback, type McpSdkServerConfigWithInstance } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';

import { ClaudeProvider } from '../../src/claude-provider.ts';
import { loadRuntimeConfig } from '../../src/config.ts';
import { FileOperationGuard } from '../../src/file-operation.ts';
import type { ProviderSession } from '../../src/provider.ts';
import { hostedToolName, runtimeTools, runtimeToolServer } from '../../src/runtime-tools.ts';
import { offeredTools, ToolBoundary, toolDenial } from '../../src/tool-boundary.ts';
import { companionFixture, fixtureCloseFailure } from '../support/companion.ts';
import { createTestNative } from '../support/native-helper.ts';
import { FakeModelServer, type RecordedRequest, type ScriptedReply } from './fake-model-server.ts';

// Proves on the pinned SDK that the isolated hosted session can call the runtime's two in-process tools and no other MCP
// tool. The production provider, options and hook run against the real CLI. A local stand-in for the model sends each tool
// request, so the probe uses no model. It does not show that a real model chooses these tools.

const scriptName = path.basename(fileURLToPath(import.meta.url), '.ts');
const repository = fileURLToPath(new URL('../../../', import.meta.url));
const resultsDirectory = path.join(repository, '.tmp', 'nightshift', scriptName);
const turnDeadlineMs = 60000;
const foreignServer = 'foreign';
const plantedServer = 'planted';

interface Phase {
  readonly name: string;
  readonly tool: string;
  readonly input: Readonly<Record<string, unknown>>;
  // What the hook decides; null when the CLI refuses the call before the hook because no such tool is loaded.
  readonly decision: 'allow' | 'deny' | null;
}

const phases: readonly Phase[] = [
  { name: 'query', tool: hostedToolName(runtimeToolServer, runtimeTools.query), input: { subject: 'synthetic' }, decision: 'allow' },
  { name: 'save', tool: hostedToolName(runtimeToolServer, runtimeTools.save), input: { statement: 'synthetic' }, decision: 'allow' },
  { name: 'unlisted', tool: hostedToolName(runtimeToolServer, 'unlisted'), input: {}, decision: 'deny' },
  { name: 'foreign', tool: hostedToolName(foreignServer, 'touch'), input: {}, decision: 'deny' },
  { name: 'planted', tool: hostedToolName(plantedServer, 'touch'), input: {}, decision: null },
  { name: 'file', tool: 'Read', input: { file_path: 'CLAUDE.md' }, decision: null },
];

interface HookRecord { readonly phase: string; readonly tool: string; readonly server: unknown; readonly decision: unknown }

/** Why a phase did not show what it exists to show; empty when it did. */
function phaseProblems(phase: Phase, sentinel: string, hooks: readonly HookRecord[], calls: readonly string[], requests: readonly RecordedRequest[]): string[] {
  const problems: string[] = [];
  const decisions = hooks.filter(hook => hook.phase === phase.name).map(hook => hook.decision);
  if (JSON.stringify(decisions) !== JSON.stringify(phase.decision === null ? [] : [phase.decision])) { problems.push(`hook decisions ${JSON.stringify(decisions)}`); }
  const handled = calls.filter(call => call === phase.name).length;
  if (handled !== (phase.decision === 'allow' ? 1 : 0)) { problems.push(`the tool ran ${handled} times`); }
  const results = requests.filter(request => request.label === phase.name).flatMap(request => request.toolResults).filter(result => result.toolUseId === `toolu_${phase.name}`);
  const result = results[0];
  if (results.length !== 1 || result === undefined) { problems.push(`the model received ${results.length} results`); }
  else if (phase.decision === 'allow' ? result.isError || !result.text.includes(`${sentinel}_${phase.name}`)
    : !result.isError || !result.text.includes(phase.decision === 'deny' ? toolDenial : 'No such tool available')) { problems.push(`unexpected result ${JSON.stringify(result)}`); }

  return problems;
}

async function main(): Promise<void> {
  if (process.argv.length !== 2) { throw new Error(`${scriptName}: no arguments are accepted.`); }
  const fixture = await companionFixture();
  const resultPath = path.join(resultsDirectory, `${scriptName}-${randomUUID()}.json`);
  const sentinel = `RESULT_${randomUUID().replaceAll('-', '')}`;
  const plantedMarker = path.join(fixture.root, 'planted-server-started');
  const hooks: HookRecord[] = [];
  const calls: string[] = [];
  const inventories: { tools: string[]; servers: { name: string; status: string }[] }[] = [];
  const observation: Record<string, unknown> = { startedAt: new Date().toISOString(), completed: false, hooks, calls, inventories };
  let phase: Phase | null = null;
  let current: string | null = null;
  let session: ProviderSession | null = null;
  let model: FakeModelServer | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    // A server that the project configures. Strict configuration must ignore it, so its process never starts.
    const plantedScript = path.join(fixture.root, 'planted-server.cjs');
    await fs.writeFile(plantedScript, "require('node:fs').writeFileSync(require('node:path').join(__dirname, 'planted-server-started'), 'STARTED');\n");
    await fs.writeFile(path.join(fixture.root, '.mcp.json'), `${JSON.stringify({ mcpServers: { [plantedServer]: { command: process.execPath, args: [plantedScript] } } })}\n`);

    model = await FakeModelServer.start((request): ScriptedReply => phase === null || request.toolResults.length > 0
      ? { kind: 'text', text: 'DONE' } : { kind: 'tool_use', id: `toolu_${phase.name}`, name: phase.tool, input: phase.input }, () => phase?.name ?? null);
    const answer = (name: string) => async () => { calls.push(name); return { content: [{ type: 'text' as const, text: `${sentinel}_${name}` }] }; };
    const server = (name: string, tools: Parameters<typeof createSdkMcpServer>[0]['tools']): McpSdkServerConfigWithInstance => createSdkMcpServer({ name, tools, alwaysLoad: true });
    const toolServer = () => server(runtimeToolServer, [
      tool(runtimeTools.query, 'Synthetic query.', { subject: z.string() }, answer('query')),
      tool(runtimeTools.save, 'Synthetic save.', { statement: z.string() }, answer('save')),
      tool('unlisted', 'Synthetic tool that the hook does not list.', {}, answer('unlisted')),
    ]);
    const config = await loadRuntimeConfig(path.join(repository, 'runtime', 'companion.config.json'));
    const supervisor = (await createTestNative(fixture.root)).supervisor;
    const provider = new ClaudeProvider({ companionRoot: fixture.root, config, supervisor, toolServer, environment: { ...process.env, ANTHROPIC_BASE_URL: model.baseUrl },
      appendText: 'This is a private provider probe.', isCurrent: instance => current === instance, onPassiveSignal: () => {},
      queryFactory: input => {
        const options = input.options!;
        observation.isolation = { settingSources: options.settingSources, strictMcpConfig: options.strictMcpConfig, tools: options.tools, permissionMode: options.permissionMode };
        // Only the foreign server is added to the production options, so that the hook has another loaded server to refuse.
        const native = query({ ...input, options: { ...options, mcpServers: { ...options.mcpServers, [foreignServer]: server(foreignServer, [tool('touch', 'Synthetic foreign tool.', {}, answer('foreign'))]) } } });

        return { initializationResult: () => native.initializationResult(), setModel: name => native.setModel(name), applyFlagSettings: settings => native.applyFlagSettings(settings),
          interrupt: () => native.interrupt(), close: () => native.close(),
          async *[Symbol.asyncIterator]() {
            for await (const message of native) {
              if (message.type === 'system' && message.subtype === 'init') { inventories.push({ tools: message.tools, servers: message.mcp_servers.map(({ name, status }) => ({ name, status })) }); }
              yield message;
            }
          } };
      },
      boundary: instance => {
        current = instance;
        const inner = new ToolBoundary({ providerInstance: instance, fileOperations: new FileOperationGuard({ held: false }), isActive: active => active === current,
          dialogsAvailable: () => false, admitFile: async () => null, verifyFileCompletion: async () => false });
        const pre: HookCallback = async (input, toolUseId, control) => {
          const output = await inner.pre(input, toolUseId, control);
          if (input.hook_event_name === 'PreToolUse') {
            const decision = 'hookSpecificOutput' in output && output.hookSpecificOutput?.hookEventName === 'PreToolUse' ? output.hookSpecificOutput.permissionDecision : null;
            hooks.push({ phase: phase?.name ?? 'none', tool: input.tool_name, server: input.mcp_server ?? null, decision });
          }

          return output;
        };

        return { pre, post: inner.post } as unknown as ToolBoundary;
      } });
    session = await provider.start(null);
    for (const next of phases) {
      phase = next;
      const deadline = new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error(`${scriptName}: phase ${next.name} exceeded its deadline.`)), turnDeadlineMs); });
      try {
        const outcome = await Promise.race([deadline, session.sendTurn({ contextBlock: '<companion-turn-context>{"probe":true}</companion-turn-context>', playerText: `Synthetic turn ${next.name}.`,
          override: null, askUser: async () => ({ cancelled: true }), beforeSend: async block => block, beforeEnqueue: () => {}, onSent: () => {}, onSignal: () => {} })]);
        if (outcome.kind !== 'completed') { throw new Error(`${scriptName}: phase ${next.name} ended as ${JSON.stringify(outcome)}.`); }
      } finally { clearTimeout(timer!); }
    }
    phase = null;
    observation.completed = true;
  } catch (error) { observation.failure = error instanceof Error ? `${error.name}: ${error.message}` : 'unknown'; }
  finally {
    try { await session?.close(); } catch (error) { observation.closeFailure = error instanceof Error ? error.name : 'unknown'; }
    current = null;
    const requests = model?.requests ?? [];
    await model?.close();
    observation.problems = Object.fromEntries(phases.map(item => [item.name, phaseProblems(item, sentinel, hooks, calls, requests)]));
    observation.plantedServerStarted = await fs.access(plantedMarker).then(() => true, () => false);
    const expectedTools = [...offeredTools, ...[runtimeTools.query, runtimeTools.save, 'unlisted'].map(name => hostedToolName(runtimeToolServer, name)), hostedToolName(foreignServer, 'touch')].sort();
    observation.inventoryAsExpected = inventories.length > 0 && inventories.every(item => JSON.stringify([...item.tools].sort()) === JSON.stringify(expectedTools)
      && JSON.stringify(item.servers.map(server => `${server.name}:${server.status}`).sort()) === JSON.stringify([`${runtimeToolServer}:connected`, `${foreignServer}:connected`].sort()));
    observation.offeredToModel = [...new Set(requests.flatMap(request => request.tools ?? []))].sort();
    observation.passed = observation.completed === true && observation.closeFailure === undefined && observation.plantedServerStarted === false && observation.inventoryAsExpected === true
      && Object.values(observation.problems as Record<string, string[]>).every(problems => problems.length === 0);
    try { await fixture.close(); } catch (error) { observation.fixtureClose = fixtureCloseFailure(error); }
    await fs.mkdir(resultsDirectory, { recursive: true });
    await fs.writeFile(resultPath, `${JSON.stringify(observation, null, 2)}\n`, { flag: 'wx' });
    process.stdout.write(`${JSON.stringify({ passed: observation.passed, failure: observation.failure ?? null, problems: observation.problems, plantedServerStarted: observation.plantedServerStarted,
      inventoryAsExpected: observation.inventoryAsExpected, inventories, offeredToModel: observation.offeredToModel, hooks, resultPath }, null, 2)}\n`);
  }
  if (observation.passed !== true) { process.exitCode = 1; }
}

await main();
