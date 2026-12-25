// Measures how long each phase of a chat turn takes, with and without a new save, on a fresh copied companion root.
//
// Usage: node run-turn-latency.ts <folder of save copies> <synthetic|claude>
//   The absolute folder holds `.ntwtf.zip` save copies, at least six for `synthetic` and four for `claude`; they are only read,
//   and the live save folder is refused. `synthetic` answers at once, so its turns measure the runtime's own work. `claude` runs
//   the real provider with the configured model: it uses the signed-in account, sends state from the save copies to the
//   provider and leaves one session transcript in the default profile.
// Other work on the machine distorts the times, so each question waits for a nearly idle machine and the report gives the load
// during each turn.
// One chat session takes every turn. The first is the session's opening; later turns alternate between a save staged immediately
// before the question and no new save. Prints a table and the path of a JSON report with the raw spans.
import { spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

import { testChildEnvironment } from '../../support/contained-environment.ts';
import { killTree, prepareCopiedRoot, repository } from './copied-root.ts';
import { helperRequests, phasesOf, spread, type TimedTurn, type TurnPhases } from './turn-phases.ts';

type Event = Record<string, unknown>;
interface MeasuredTurn { readonly ordinal: number; readonly group: 'opening' | 'new save' | 'no new save'; readonly loadPercent: number; readonly helperRequests: number; readonly phases: TurnPhases }

const plans = { synthetic: ['none', 'new', 'none', 'new', 'none', 'new', 'none', 'new', 'none', 'new', 'none'], claude: ['none', 'new', 'none', 'new', 'none', 'new'] } as const;
const sessionLimitMs = 3600000;
const newline = String.fromCharCode(10);
const main = path.join(path.dirname(fileURLToPath(import.meta.url)), 'latency-main.ts');
const researchCache = 'memory/projects/playthrough-guidance-research.md';

const [saves, provider] = process.argv.slice(2);
if (saves === undefined || !path.isAbsolute(saves) || provider !== 'synthetic' && provider !== 'claude') { throw new Error('Usage: node run-turn-latency.ts <absolute folder of save copies> <synthetic|claude>'); }
const plan = plans[provider];

/** The real provider gets the project's own instructions, whose length and rules affect its answer time, and an empty research cache. */
async function projectFiles(): Promise<Record<string, string>> {
  if (provider === 'synthetic') { return { 'CLAUDE.md': 'Private copied-root latency fixture. Use only supplied state.' + newline }; }
  const project = async (name: string): Promise<string> => fs.readFile(path.join(repository, name), 'utf8');

  return { 'CLAUDE.md': await project('CLAUDE.md'), 'AGENTS.md': await project('AGENTS.md'), [researchCache]: '# Playthrough guidance research' + newline + newline + 'No findings are recorded.' + newline };
}

/** The real provider needs the account's own profile, but none of the variables that a surrounding Claude Code session sets. */
function childEnvironment(): NodeJS.ProcessEnv {
  if (provider === 'synthetic') { return testChildEnvironment(); }

  return Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.toUpperCase().startsWith('CLAUDE')));
}

/** What the provider's transcript shows of each turn: its model, tool calls and token counts, never its text. */
async function transcriptTurns(sessionId: string): Promise<Event[]> {
  const projects = path.join(homedir(), '.claude', 'projects');
  for (const folder of await fs.readdir(projects)) {
    const text = await fs.readFile(path.join(projects, folder, `${sessionId}.jsonl`), 'utf8').catch(() => null);
    if (text === null) { continue; }
    const turns: { models: Set<string>; tools: string[]; usage: Map<string, Event> }[] = [];
    for (const line of text.split(newline).filter(item => item.trim() !== '')) {
      const entry = JSON.parse(line) as { type?: string; message?: { id?: string; model?: string; content?: unknown; usage?: Event } };
      const blocks = Array.isArray(entry.message?.content) ? entry.message.content as Event[] : [];
      if (entry.type === 'user' && blocks.some(block => block['type'] === 'text' && String(block['text']).startsWith('<companion-turn-context>'))) { turns.push({ models: new Set(), tools: [], usage: new Map() }); }
      const turn = turns.at(-1);
      if (entry.type !== 'assistant' || turn === undefined) { continue; }
      if (entry.message?.model !== undefined) { turn.models.add(entry.message.model); }
      turn.tools.push(...blocks.filter(block => block['type'] === 'tool_use').map(block => String(block['name'])));
      if (entry.message?.id !== undefined && entry.message.usage !== undefined) { turn.usage.set(entry.message.id, entry.message.usage); }
    }
    const sum = (usage: Map<string, Event>, field: string): number => [...usage.values()].reduce((total, item) => total + Number(item[field] ?? 0), 0);

    return turns.map(turn => ({ models: [...turn.models], tools: turn.tools, modelCalls: turn.usage.size, outputTokens: sum(turn.usage, 'output_tokens'),
      cacheReadTokens: sum(turn.usage, 'cache_read_input_tokens'), cacheWriteTokens: sum(turn.usage, 'cache_creation_input_tokens') }));
  }

  return [];
}

const startedAt = new Date().toISOString();
const copied = await prepareCopiedRoot({ prefix: 'turn-latency', saves, saveCount: 1 + plan.filter(kind => kind === 'new').length, projectFiles: await projectFiles() });
const events: Event[] = [];
let stagedIndex = 0;
const child = spawn(process.execPath, [main, copied.root, provider, plan.join(','), copied.output], { cwd: copied.root, env: childEnvironment(), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
const exited = new Promise<number | null>(resolve => { child.once('exit', code => resolve(code)); });
let timedOut = false;
const deadline = setTimeout(() => { timedOut = true; void killTree(child.pid); }, sessionLimitMs);
let stderr = '';
child.stderr.on('data', (chunk: Buffer) => { stderr = (stderr + chunk.toString('utf8')).slice(-4000); });
let finished = false;
try {
  for await (const line of createInterface({ input: child.stdout })) {
    const event = JSON.parse(line) as Event;
    if (event['event'] === 'awaiting-save') { stagedIndex += 1; await copied.stage(stagedIndex, true); await fs.writeFile(String(event['staged']), ''); continue; }
    events.push(event);
    console.log(JSON.stringify({ event: event['event'], ordinal: event['ordinal'], kind: event['kind'], outcome: event['outcome'], status: event['status'], message: event['message'] }));
  }
  await exited;
  finished = true;
} finally {
  clearTimeout(deadline);
  if (!finished) { await killTree(child.pid); }
}
const code = await exited;

const turns = events.filter(event => event['event'] === 'turn');
const result = events.find(event => event['event'] === 'result') ?? null;
const problems = turns.flatMap(turn => {
  const name = `turn ${String(turn['ordinal'])}`;
  // The first turn has no earlier target to compare with, so only its freshness is checked.
  return [...(turn['freshness'] === 'fresh' ? [] : [`${name} was not fresh`]),
    ...(turn['targetChanged'] === null || turn['targetChanged'] === (turn['kind'] === 'new') ? [] : [`${name} was planned as ${String(turn['kind'])} but targetChanged is ${String(turn['targetChanged'])}`]),
    ...(turn['dialogs'] === 0 ? [] : [`${name} asked a dialog`])];
});
if (code !== 0 || timedOut || turns.length !== plan.length) { problems.push(`the session ended with code ${code}, timedOut=${timedOut}, after ${turns.length} of ${plan.length} turns`); }
const integrity = await copied.unchanged();
if (!integrity.sourcesUnchanged || integrity.stagedUnchanged.includes(false)) { problems.push('a save copy changed during the run'); }
const measured: MeasuredTurn[] = turns.filter(turn => turn['outcome'] === 'completed').map(turn => ({ ordinal: Number(turn['ordinal']),
  group: turn['ordinal'] === 1 ? 'opening' : turn['kind'] === 'new' ? 'new save' : 'no new save',
  loadPercent: Number(turn['loadPercent']), helperRequests: helperRequests(turn as unknown as TimedTurn), phases: phasesOf(turn as unknown as TimedTurn) }));
const groups = (['opening', 'no new save', 'new save'] as const).map(group => ({ group, turns: measured.filter(turn => turn.group === group) })).filter(item => item.turns.length > 0)
  .map(item => ({ group: item.group, phases: Object.fromEntries((Object.keys(item.turns[0]!.phases) as (keyof TurnPhases)[]).map(phase => [phase, spread(item.turns.map(turn => turn.phases[phase]))])) }));
const sessionId = result?.['providerSessionId'];
const transcript = provider === 'claude' && typeof sessionId === 'string' ? await transcriptTurns(sessionId) : null;
const reportPath = path.join(copied.output, 'report.json');
await fs.writeFile(reportPath, JSON.stringify({ provider, plan, startedAt, finishedAt: new Date().toISOString(), problems, ...integrity, groups, measured, transcript, result, code, stderr, turns }, null, 2) + newline);

const seconds = (value: number): string => (value / 1000).toFixed(2);
for (const { group, phases } of groups) {
  console.log(`${group}: ${measured.filter(turn => turn.group === group).map(turn => `${turn.helperRequests} helper requests at ${turn.loadPercent}% load`).join(', ')}`);
  for (const [phase, values] of Object.entries(phases)) {
    if (values !== null) { console.log(`  ${phase.padEnd(18)} n=${values.count} min=${seconds(values.min)} median=${seconds(values.median)} max=${seconds(values.max)}`); }
  }
}
console.log(JSON.stringify({ report: reportPath, problems }));
if (problems.length > 0) { process.exitCode = 1; }
