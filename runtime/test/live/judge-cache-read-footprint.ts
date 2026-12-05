import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { researchCacheComponents } from '../../src/file-tool-adapter.ts';
import type { FootprintEntry, FootprintResult } from './trace-footprint.ts';

// Applies the footprint rule of Research cache read access to an analyzed cache-read trace. The admitted calls' footprints are
// the intervals from each hook decision to its post-tool event; the refused and unoffered calls must leave their targets
// untouched throughout their phases.

const scriptName = path.basename(fileURLToPath(import.meta.url), '.ts');
const profileCategories = new Set(['transcript', 'sessionRegistry', 'fileHistory', 'backup', 'profileCache', 'pluginCache', 'profileConfig', 'profileOther']);
const contentKinds = new Set(['read']);
const mutationKinds = new Set(['write', 'setInfo', 'delete', 'rename', 'renameTarget', 'setSecurity', 'setEA', 'create']);

export interface Judgement {
  readonly interval: string;
  readonly verdict: 'cache' | 'pathResolution' | 'failureParent' | 'profile' | 'executable' | 'independent' | 'violation';
  readonly reason: string;
  readonly entry: Pick<FootprintEntry, 'image' | 'kind' | 'path' | 'detail' | 'category' | 'role'>;
}

export interface CacheReadLayout {
  readonly companionRoot: string;
  // The provider executable's own installation folder, whose files the provider loads.
  readonly executableRoot: string;
  readonly targets: Readonly<Record<string, readonly string[]>>;
}

const sep = path.win32.sep;
const lower = (value: string) => path.win32.normalize(value).toLowerCase();
const trimSeparators = (value: string): string => {
  let trimmed = value;
  while (trimmed.endsWith(sep)) { trimmed = trimmed.slice(0, -1); }

  return trimmed;
};

/** The cache path and every ancestor of it, up to the drive root, case-folded. */
export function cachePathComponents(companionRoot: string): Set<string> {
  const components = new Set<string>();
  let current = lower(path.win32.join(companionRoot, ...researchCacheComponents));
  for (;;) {
    components.add(trimSeparators(current));
    const parent = path.win32.dirname(current);
    if (parent === current) { break; }
    current = parent;
  }
  components.add(trimSeparators(lower(path.win32.parse(current).root)));

  return components;
}

const signature = (entry: Pick<FootprintEntry, 'image' | 'kind' | 'path' | 'detail'>) => [entry.image.toLowerCase(), entry.kind, lower(entry.path), entry.detail].join('|');
// NTSTATUS values of an open whose name or path does not exist.
const notFound = new Set(['0xc0000034', '0xc000003a']);
const succeeded = '0x00000000';
// The name and metadata operations the footprint rule counts as path resolution; a change watch or a flush is neither.
const metadataKinds = new Set(['open', 'queryInfo', 'cleanup', 'close', 'fsControl', 'querySecurity', 'queryEA']);

/** The entry an exact-name lookup queries, case-folded, or null when the entry is no exact-name lookup. */
export function exactNameTarget(entry: Pick<FootprintEntry, 'kind' | 'path' | 'detail'>): string | null {
  if (entry.kind !== 'enumerate') { return null; }
  const pattern = /pattern=(.*)$/.exec(entry.detail)?.[1] ?? '';
  if (pattern === '' || /[*?<>"]/.test(pattern)) { return null; }

  return trimSeparators(lower(path.win32.join(entry.path, pattern)));
}

/** The missing paths each image tried to open at provider startup, before the first marker, case-folded and keyed by image. */
export function startupMissingPaths(entries: readonly FootprintEntry[]): Map<string, Set<string>> {
  const missing = new Map<string, Set<string>>();
  for (const entry of entries) {
    if (entry.role !== 'provider' || entry.interval.toLowerCase() !== 'beforefirstmarker' || entry.kind !== 'open') { continue; }
    if (entry.statuses.length === 0 || !entry.statuses.every(status => notFound.has(status.toLowerCase()))) { continue; }
    const image = entry.image.toLowerCase();
    if (!missing.has(image)) { missing.set(image, new Set()); }
    missing.get(image)!.add(trimSeparators(lower(entry.path)));
  }

  return missing;
}

/**
 * The provider's own configuration lookups: a not-found open outside the companion root of a path that the same image tried at
 * startup, or an ancestor of one, and name or metadata access to an existing ancestor of such a path.
 */
export function configurationLookup(entry: FootprintEntry, companionRoot: string, startupMissing: ReadonlyMap<string, ReadonlySet<string>>): boolean {
  const named = exactNameTarget(entry);
  const target = named ?? trimSeparators(lower(entry.path));
  const root = trimSeparators(lower(companionRoot));
  if (target === root || target.startsWith(root + sep)) { return false; }
  const attempted = [...(startupMissing.get(entry.image.toLowerCase()) ?? [])];
  const atOrAbove = (candidate: string) => attempted.some(missingPath => missingPath === candidate || missingPath.startsWith(candidate + sep));
  const failedNotFound = entry.statuses.length > 0 && entry.statuses.every(status => notFound.has(status.toLowerCase()));
  // An exact-name lookup counts only when it found its named entry and that entry is an existing strict ancestor of a missing path.
  if (named !== null) { return entry.statuses.length > 0 && entry.statuses.every(status => status === succeeded) && attempted.some(missingPath => missingPath.startsWith(named + sep)); }
  if (entry.kind === 'open' && failedNotFound) { return atOrAbove(target); }
  if (!metadataKinds.has(entry.kind) || entry.statuses.some(status => notFound.has(status.toLowerCase()))) { return false; }

  return attempted.some(missingPath => missingPath.startsWith(target + sep));
}

/** Judges one admitted call's interval entries under the footprint rule; the control signatures prove independence. */
export function judgeCall(entries: readonly FootprintEntry[], layout: CacheReadLayout, control: ReadonlySet<string>, nativeFailure: boolean,
  startupMissing: ReadonlyMap<string, ReadonlySet<string>> = new Map()): Judgement[] {
  const components = cachePathComponents(layout.companionRoot);
  const cache = lower(path.win32.join(layout.companionRoot, ...researchCacheComponents));
  const parent = path.win32.dirname(cache);
  const executable = lower(layout.executableRoot);

  return entries.filter(entry => entry.role === 'provider').map(entry => {
    const target = trimSeparators(lower(entry.path));
    const judged = (verdict: Judgement['verdict'], reason: string): Judgement => ({ interval: entry.interval, verdict, reason,
      entry: { image: entry.image, kind: entry.kind, path: entry.path, detail: entry.detail, category: entry.category, role: entry.role } });
    const named = exactNameTarget(entry);
    if (target === cache) { return mutationKinds.has(entry.kind) ? judged('violation', 'the call changed the cache') : judged('cache', 'the cache itself'); }
    if (profileCategories.has(entry.category)) { return judged('profile', 'the provider profile under the location-bound exception'); }
    if (target === executable || target.startsWith(executable + sep)) { return judged('executable', 'the provider executable installation'); }
    if (named !== null && components.has(named)) { return judged('pathResolution', 'an exact-name lookup of a component of the cache path'); }
    if (components.has(target) && metadataKinds.has(entry.kind)) { return judged('pathResolution', 'name or metadata access to a component of the cache path'); }
    if (nativeFailure && entry.kind === 'enumerate' && target === parent) { return judged('failureParent', 'the native failure listing the cache parent'); }
    if (control.has(signature(entry))) { return judged('independent', 'the same image, operation and target in the control turn'); }
    if (configurationLookup(entry, layout.companionRoot, startupMissing)) { return judged('independent', 'a configuration lookup of a path the same image found missing at startup'); }
    if (contentKinds.has(entry.kind)) { return judged('violation', 'a content read outside the cache'); }
    if (entry.kind === 'enumerate') { return judged('violation', named !== null ? 'an exact-name lookup off the cache path' : 'an enumeration'); }
    return judged('violation', 'an access off the cache path that the control turn does not show');
  });
}

/** Every provider access to the cache, or exact-name lookup of it, in an admitted phase before its hook decision. */
export function preDecisionTouches(entries: readonly FootprintEntry[], phase: string, companionRoot: string): FootprintEntry[] {
  const cache = lower(path.win32.join(companionRoot, ...researchCacheComponents));
  const before = new Set([`${phase}.start`, `${phase}.hook`]);

  return entries.filter(entry => entry.role === 'provider' && before.has(entry.interval)
    && (trimSeparators(lower(entry.path)) === cache || exactNameTarget(entry) === cache));
}

/** Every provider access, in a refused or unoffered phase's intervals, to a path that phase named or below it. */
export function touchedTargets(entries: readonly FootprintEntry[], phase: string, targets: readonly string[]): FootprintEntry[] {
  const named = targets.map(lower);

  return entries.filter(entry => entry.role === 'provider' && entry.interval.startsWith(`${phase}.`)
    && named.some(target => lower(entry.path) === target || lower(entry.path).startsWith(target + sep) || lower(entry.path).startsWith(`${target}.tmp.`)));
}

async function main(): Promise<void> {
  const [footprintPath, recordPath, executableRoot, reportPath] = process.argv.slice(2);
  if (footprintPath === undefined || recordPath === undefined || executableRoot === undefined || reportPath === undefined || process.argv.length !== 6) {
    throw new Error(`${scriptName}: usage: ${scriptName}.ts <footprint.json> <probe-record.json> <executable root> <report.json>`);
  }
  const footprint = JSON.parse(await fs.readFile(footprintPath, 'utf8')) as FootprintResult;
  const record = JSON.parse(await fs.readFile(recordPath, 'utf8')) as { companionRoot: string; fixture: string; phases: { name: string; branch: string; request: Record<string, string> }[] };
  const companionRoot = record.companionRoot;
  const cache = path.win32.join(companionRoot, ...researchCacheComponents);
  const control = new Set(footprint.entries.filter(entry => entry.role === 'provider' && entry.interval.startsWith('control.')).map(signature));
  const calls = Object.fromEntries(['read', 'vanish'].map(name => [name, judgeCall(footprint.entries.filter(entry => entry.interval === `${name}.decided`),
    { companionRoot, executableRoot, targets: {} }, control, name === 'vanish', startupMissingPaths(footprint.entries))]));
  const refused: Record<string, string[]> = {};
  for (const phase of record.phases) {
    if (phase.branch === 'allow' || phase.branch === 'vanish' || phase.branch === 'control') { continue; }
    const named = [phase.request.file_path, phase.request.path].filter((value): value is string => value !== undefined)
      .map(value => path.win32.join(companionRoot, path.win32.relative(record.fixture, value)));
    if (phase.branch === 'throw' || phase.branch === 'late' || phase.branch === 'after-late') { named.push(cache); }
    refused[phase.name] = touchedTargets(footprint.entries, phase.name, [...new Set(named)]).map(entry => `${entry.image} ${entry.kind} ${entry.path} ${entry.detail}`);
  }
  const forbidden = footprint.entries.filter(entry => entry.role === 'provider' && entry.category === 'forbidden');
  const violations = Object.values(calls).flat().filter(item => item.verdict === 'violation');
  const beforeDecision = Object.fromEntries(['read', 'vanish'].map(name => [name, preDecisionTouches(footprint.entries, name, companionRoot)
    .map(entry => `${entry.interval} ${entry.image} ${entry.kind} ${entry.path} ${entry.detail}`)]));
  const report = {
    beforeDecision,
    calls: Object.fromEntries(Object.entries(calls).map(([name, items]) => [name, {
      counts: items.reduce<Record<string, number>>((counts, item) => ({ ...counts, [item.verdict]: (counts[item.verdict] ?? 0) + 1 }), {}),
      violations: items.filter(item => item.verdict === 'violation'), independent: items.filter(item => item.verdict === 'independent') }])),
    refusedTouches: refused,
    forbiddenByInterval: forbidden.reduce<Record<string, string[]>>((byInterval, entry) => ({ ...byInterval,
      [entry.interval]: [...(byInterval[entry.interval] ?? []), `${entry.image} ${entry.kind} ${entry.path}`] }), {}),
    forbiddenContentReads: forbidden.filter(entry => contentKinds.has(entry.kind)).map(entry => `${entry.interval} ${entry.image} ${entry.path}`),
  };
  const passed = violations.length === 0 && Object.values(refused).every(items => items.length === 0) && Object.values(beforeDecision).every(items => items.length === 0)
    && forbidden.filter(entry => contentKinds.has(entry.kind) && entry.interval.toLowerCase() !== 'beforefirstmarker' && !entry.interval.startsWith('control.')).length === 0;
  await fs.writeFile(reportPath, JSON.stringify({ passed, ...report }, null, 2) + '\n', { flag: 'wx' });
  process.stdout.write(JSON.stringify({ passed, violations: violations.length, refusedTouches: Object.fromEntries(Object.entries(refused).map(([name, items]) => [name, items.length])) }) + '\n');
  if (!passed) { process.exitCode = 1; }
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) { await main(); }
