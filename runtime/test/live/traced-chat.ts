import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { runCli, verboseFlag } from '../../src/cli.ts';
import { assertRealContainment, profileFootprintRules } from './probe-file-tool-footprint.ts';
import type { AreaRule, CategoryRule } from './trace-footprint.ts';

// Runs the product chat CLI in this process as the root of a kernel-traced initialization proof. It writes a start marker
// before the chat begins and an end marker after the chat returns, so trace-footprint.ts can place every provider operation
// inside or outside the chat's lifetime, then records the provider session the chat bound and that session's transcript for
// judge-startup-initialization.ts. The chat is the ordinary interactive client: the tester quits it without asking anything.
//
// Usage: node runtime/test/live/traced-chat.ts [companion root]   (default: this repository)
// Writes under <repository>/.tmp/initialization-proof/<id>/: markers/, analyzer-options.json and record.json.

const scriptName = path.basename(fileURLToPath(import.meta.url), '.ts');
const newline = String.fromCharCode(10);
const repository = path.win32.resolve(fileURLToPath(new URL('../../../', import.meta.url)));
const providerImage = 'claude.exe';

export const initializationMarkers = { start: 'chat.start', end: 'chat.end' } as const;

export interface InitializationRecord {
  readonly id: string;
  readonly pid: number;
  readonly companionRoot: string;
  readonly launchedAt: string;
  readonly endedAt: string;
  readonly exitCode: number | null;
  readonly error: string | null;
  // The provider session the chat's durable binding names after it returned, or null when none or several bindings were found.
  readonly providerSessionId: string | null;
  readonly bindingNote: string | null;
  // The provider's transcript of that session, or null when the provider wrote none.
  readonly transcript: string | null;
}

export interface InitializationLayout { readonly companionRoot: string; readonly saveDirectory: string; readonly markers: string }

/**
 * Footprint categories for an initialization proof, first match wins: the markers, the game's save folder, the provider's
 * profile locations, the temporary folder and the companion root. Only the profile categories are approved provider changes.
 */
export function initializationCategories(layout: InitializationLayout, profile = path.join(os.homedir(), '.claude'), temp = os.tmpdir()): CategoryRule[] {
  return [
    { name: 'marker', prefix: layout.markers, subtree: true },
    { name: 'saves', prefix: layout.saveDirectory, subtree: true },
    ...profileFootprintRules(profile, temp),
    { name: 'companionRoot', prefix: layout.companionRoot, subtree: true },
  ];
}

export function initializationAreas(layout: InitializationLayout): AreaRule[] {
  return [
    { name: 'markers', prefix: layout.markers }, { name: 'saves', prefix: layout.saveDirectory },
    { name: 'runtime-data', prefix: path.join(layout.companionRoot, 'runtime-data') }, { name: 'state', prefix: path.join(layout.companionRoot, 'state') },
    { name: 'companionRoot', prefix: layout.companionRoot }, { name: 'profile.claude', prefix: path.join(os.homedir(), '.claude') }, { name: 'temp', prefix: os.tmpdir() },
    { name: 'localAppData', prefix: process.env['LOCALAPPDATA'] ?? path.join(os.homedir(), 'AppData', 'Local') },
    { name: 'roamingAppData', prefix: process.env['APPDATA'] ?? path.join(os.homedir(), 'AppData', 'Roaming') }, { name: 'userProfile', prefix: os.homedir() },
  ];
}

async function listFiles(directory: string, name: string): Promise<string[]> {
  const found: string[] = [];
  let entries;
  try { entries = await fs.readdir(directory, { withFileTypes: true }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') { return found; } throw error; }
  for (const entry of entries) {
    const location = path.join(directory, entry.name);
    if (entry.isDirectory()) { found.push(...await listFiles(location, name)); }
    else if (entry.isFile() && entry.name === name) { found.push(location); }
  }

  return found;
}

/** The provider session id of the one durable binding under the root's runtime data, or why none could be named. */
export async function boundProviderSession(companionRoot: string): Promise<{ readonly id: string | null; readonly note: string | null }> {
  const bindings = await listFiles(path.join(companionRoot, 'runtime-data'), 'agent-session.json');
  if (bindings.length !== 1) { return { id: null, note: `found ${bindings.length} bindings` }; }
  const value = JSON.parse(await fs.readFile(bindings[0]!, 'utf8')) as unknown;
  const id = value !== null && typeof value === 'object' ? (value as Record<string, unknown>)['providerSessionId'] : undefined;

  return typeof id === 'string' && /^[0-9a-zA-Z-]+$/.test(id) ? { id, note: null } : { id: null, note: 'the binding names no usable provider session id' };
}

/** The provider's transcript of a session: the one `<id>.jsonl` under any project folder of the profile, or null when none exists. */
export async function sessionTranscript(sessionId: string, profile = path.join(os.homedir(), '.claude')): Promise<string | null> {
  const projects = path.join(profile, 'projects');
  let folders;
  try { folders = await fs.readdir(projects, { withFileTypes: true }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') { return null; } throw error; }
  const matches: string[] = [];
  for (const folder of folders.filter(entry => entry.isDirectory())) {
    const candidate = path.join(projects, folder.name, `${sessionId}.jsonl`);
    try { if ((await fs.stat(candidate)).isFile()) { matches.push(candidate); } }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') { throw error; } }
  }
  if (matches.length > 1) { throw new Error(`${scriptName}: several transcripts name session ${sessionId}.`); }

  return matches[0] ?? null;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.length > 1) { throw new Error(`${scriptName}: usage: ${scriptName}.ts [companion root]`); }
  const companionRoot = path.win32.resolve(args[0] ?? repository);
  // The chat writes runtime state under its companion root, so a root outside the repository, reached directly or through a
  // link, is refused before anything starts.
  await assertRealContainment(repository, companionRoot);
  const adapter = JSON.parse(await fs.readFile(path.join(companionRoot, 'adapters', 'disco_elysium', 'adapter.json'), 'utf8')) as Record<string, unknown>;
  if (typeof adapter['saveDirectory'] !== 'string') { throw new Error(`${scriptName}: the adapter names no save directory.`); }
  const id = randomUUID();
  const base = path.join(repository, '.tmp', 'initialization-proof', id);
  await assertRealContainment(repository, base);
  const markers = path.join(base, 'markers');
  await fs.mkdir(markers, { recursive: true });
  await assertRealContainment(repository, base);
  const layout = { companionRoot, saveDirectory: path.win32.resolve(adapter['saveDirectory']), markers };
  await fs.writeFile(path.join(base, 'analyzer-options.json'), JSON.stringify({ providerImage, markerPrefix: markers, areas: initializationAreas(layout),
    categories: initializationCategories(layout), expectedMarkers: [initializationMarkers.start, initializationMarkers.end] }, null, 2) + newline, { flag: 'wx' });
  process.stderr.write(`${scriptName}: pid ${process.pid}; evidence in ${base}${newline}`);
  const launchedAt = new Date().toISOString();
  await fs.writeFile(path.join(markers, initializationMarkers.start), '', { flag: 'wx' });
  let exitCode: number | null = null;
  let error: string | null = null;
  // The procedure reads every progress line, which a routine start shows only with the verbose flag.
  try { exitCode = await runCli(['chat', verboseFlag], companionRoot); }
  catch (failure) { error = failure instanceof Error ? failure.message : String(failure); }
  await fs.writeFile(path.join(markers, initializationMarkers.end), '', { flag: 'wx' });
  const endedAt = new Date().toISOString();
  const binding = await boundProviderSession(companionRoot);
  const record: InitializationRecord = { id, pid: process.pid, companionRoot, launchedAt, endedAt, exitCode, error, providerSessionId: binding.id, bindingNote: binding.note,
    transcript: binding.id === null ? null : await sessionTranscript(binding.id) };
  await fs.writeFile(path.join(base, 'record.json'), JSON.stringify(record, null, 2) + newline, { flag: 'wx' });
  process.stderr.write(`${scriptName}: pid ${process.pid}; chat exit ${String(exitCode)}; record ${path.join(base, 'record.json')}${newline}`);
  process.exitCode = exitCode ?? 1;
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) { await main(); }
