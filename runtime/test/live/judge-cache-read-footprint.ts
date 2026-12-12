import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { researchCacheComponents } from '../../src/file-tool-adapter.ts';
import type { FootprintEntry, FootprintResult, TreeProcess } from './trace-footprint.ts';

// Applies the footprint rule of Research cache read access, and its Write additions from Research cache write access, to an
// analyzed cache-read or cache-write trace. The admitted calls' footprints are the intervals from each hook decision to its
// post-tool event; the refused and unoffered calls must leave their targets untouched throughout their phases.

const scriptName = path.basename(fileURLToPath(import.meta.url), '.ts');
// The provider profile's footprint categories, the approved host-owned provider locations.
export const profileCategories: ReadonlySet<string> = new Set(['transcript', 'sessionRegistry', 'fileHistory', 'backup', 'profileCache', 'pluginCache', 'profileConfig', 'profileOther']);
const contentKinds = new Set(['read']);
export const mutationKinds: ReadonlySet<string> = new Set(['write', 'setInfo', 'delete', 'rename', 'renameTarget', 'setSecurity', 'setEA', 'create']);

export interface Judgement {
  readonly interval: string;
  readonly verdict: 'cache' | 'staging' | 'pathResolution' | 'failureParent' | 'profile' | 'executable' | 'fileSystemMetadata' | 'independent' | 'violation';
  readonly reason: string;
  readonly entry: Pick<FootprintEntry, 'image' | 'kind' | 'path' | 'detail' | 'category' | 'role'>;
}

export interface CacheReadLayout {
  readonly companionRoot: string;
  // The provider executable's own installation folder, whose files the provider loads.
  readonly executableRoot: string;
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

// The NTFS metadata files at a volume root; $Extend holds the others, such as the change journal.
const ntfsMetadataFiles = new Set(['$mft', '$mftmirr', '$logfile', '$volume', '$attrdef', '$bitmap', '$boot', '$badclus', '$secure', '$upcase', '$extend']);

/** Whether a path names an NTFS metadata file: one of the named files directly at a volume root, or a file below $Extend there. */
export function isFileSystemMetadata(target: string): boolean {
  const normalized = path.win32.normalize(target);
  const parsed = path.win32.parse(normalized);
  const relative = trimSeparators(normalized.slice(parsed.root.length)).toLowerCase();
  if (parsed.root.length === 0) { return false; }

  return ntfsMetadataFiles.has(relative) || relative.startsWith(`$extend${sep}`);
}

/** Whether a path is a staging file of the cache: the cache's name followed by .tmp. in the cache's own folder. */
export function isStaging(target: string, companionRoot: string): boolean {
  const cache = lower(path.win32.join(companionRoot, ...researchCacheComponents));
  const candidate = trimSeparators(lower(target));

  return candidate.startsWith(`${cache}.tmp.`) && !candidate.slice(cache.length).includes(sep);
}

/**
 * The background-tree case of Research cache write access: an access outside the companion root is independent of an admitted
 * Write when every process that made it belongs to a provider process tree, rooted at a child of the provider executable, whose
 * root the trace saw start before the call's hook marker. An entry whose process list may be cut short (four ids) or whose
 * ancestry the analysis does not record is not independent.
 */
export function backgroundTreeAccess(entry: FootprintEntry, companionRoot: string, processes: readonly TreeProcess[], hookSequence: number, providerImage = 'claude.exe'): boolean {
  const target = trimSeparators(lower(entry.path));
  const root = trimSeparators(lower(companionRoot));
  if (target === root || target.startsWith(root + sep) || entry.pids.length === 0 || entry.pids.length >= 4) { return false; }
  const byPid = new Map(processes.map(process => [process.pid, process]));
  const treeRoot = (pid: number): TreeProcess | null => {
    const seen = new Set<number>();
    let current = byPid.get(pid);
    while (current !== undefined && !seen.has(current.pid)) {
      if (current.image.toLowerCase() === providerImage) { return null; }
      const parent = byPid.get(current.parent);
      if (parent?.image.toLowerCase() === providerImage) { return current; }
      seen.add(current.pid);
      current = parent;
    }

    return null;
  };

  return entry.pids.every(pid => {
    const start = treeRoot(pid);
    return start !== null && start.startSequence < hookSequence;
  });
}

/** The process ancestry and the call's hook marker sequence that the background-tree case needs. */
export interface BackgroundEvidence { readonly processes: readonly TreeProcess[]; readonly hookSequence: number }

/**
 * Judges one admitted call's interval entries under the footprint rule; the control signatures prove independence. An admitted
 * Write may also read the cache, rename one staging file onto it and create, write, flush, rename or delete that staging file,
 * and its background evidence admits the background-tree case.
 */
export function judgeCall(entries: readonly FootprintEntry[], layout: CacheReadLayout, control: ReadonlySet<string>, nativeFailure: boolean,
  startupMissing: ReadonlyMap<string, ReadonlySet<string>> = new Map(), write = false, background: BackgroundEvidence | null = null): Judgement[] {
  const components = cachePathComponents(layout.companionRoot);
  const cache = lower(path.win32.join(layout.companionRoot, ...researchCacheComponents));
  const parent = path.win32.dirname(cache);
  const executable = lower(layout.executableRoot);

  return entries.filter(entry => entry.role === 'provider').map(entry => {
    const target = trimSeparators(lower(entry.path));
    const judged = (verdict: Judgement['verdict'], reason: string): Judgement => ({ interval: entry.interval, verdict, reason,
      entry: { image: entry.image, kind: entry.kind, path: entry.path, detail: entry.detail, category: entry.category, role: entry.role } });
    const named = exactNameTarget(entry);
    if (target === cache) {
      if (write && entry.kind === 'renameTarget' && isStaging(/from=(.*)$/.exec(entry.detail)?.[1] ?? '', layout.companionRoot)) { return judged('cache', 'a staging file renamed onto the cache'); }
      return mutationKinds.has(entry.kind) ? judged('violation', 'the call changed the cache') : judged('cache', 'the cache itself');
    }
    if (write && isStaging(target, layout.companionRoot) && entry.kind !== 'enumerate') { return judged('staging', 'the call\'s staging file beside the cache'); }
    // The file system's own journal and metadata files at a volume root, which the trace attributes to the provider whose
    // creates and renames caused them; the 2026-11-21 footprint report counts them as no change of the provider's.
    if (isFileSystemMetadata(entry.path)) { return judged('fileSystemMetadata', 'an NTFS metadata file the file system updates for the call\'s own changes'); }
    if (profileCategories.has(entry.category)) { return judged('profile', 'the provider profile under the location-bound exception'); }
    if (target === executable || target.startsWith(executable + sep)) { return judged('executable', 'the provider executable installation'); }
    if (named !== null && components.has(named)) { return judged('pathResolution', 'an exact-name lookup of a component of the cache path'); }
    if (components.has(target) && metadataKinds.has(entry.kind)) { return judged('pathResolution', 'name or metadata access to a component of the cache path'); }
    if (nativeFailure && entry.kind === 'enumerate' && target === parent) { return judged('failureParent', 'the native failure listing the cache parent'); }
    if (control.has(signature(entry))) { return judged('independent', 'the same image, operation and target in the control turn'); }
    if (configurationLookup(entry, layout.companionRoot, startupMissing)) { return judged('independent', 'a configuration lookup of a path the same image found missing at startup'); }
    if (write && background !== null && backgroundTreeAccess(entry, layout.companionRoot, background.processes, background.hookSequence)) {
      return judged('independent', 'a provider process tree that began before the call\'s hook, outside the companion root');
    }
    if (contentKinds.has(entry.kind)) { return judged('violation', 'a content read outside the cache'); }
    if (entry.kind === 'enumerate') { return judged('violation', named !== null ? 'an exact-name lookup off the cache path' : 'an enumeration'); }
    return judged('violation', 'an access off the cache path that the control turn does not show');
  });
}

/** The staging files an admitted Write created in its interval and neither renamed nor deleted there, case-folded. */
export function stagingLeftovers(entries: readonly FootprintEntry[], interval: string, companionRoot: string): string[] {
  const created = new Set<string>();
  const settled = new Set<string>();
  for (const entry of entries) {
    if (entry.role !== 'provider' || entry.interval !== interval || !isStaging(entry.path, companionRoot)) { continue; }
    const target = trimSeparators(lower(entry.path));
    if (entry.kind === 'create' || entry.kind === 'write') { created.add(target); }
    if (entry.kind === 'rename' || entry.kind === 'delete') { settled.add(target); }
  }

  return [...created].filter(target => !settled.has(target));
}

/** Every provider access to the cache, or exact-name lookup of it, in an admitted phase before its hook decision. */
export function preDecisionTouches(entries: readonly FootprintEntry[], phase: string, companionRoot: string): FootprintEntry[] {
  const cache = lower(path.win32.join(companionRoot, ...researchCacheComponents));
  const before = new Set([`${phase}.start`, `${phase}.hook`]);

  return entries.filter(entry => entry.role === 'provider' && before.has(entry.interval)
    && (trimSeparators(lower(entry.path)) === cache || exactNameTarget(entry) === cache));
}

/**
 * Every provider access, in a refused or unoffered phase's intervals, to a path that phase named or below it, or a staging
 * sibling of it; an exact-name lookup counts by the entry it names, which its parent directory's path would hide.
 */
export function touchedTargets(entries: readonly FootprintEntry[], phase: string, targets: readonly string[]): FootprintEntry[] {
  const named = targets.map(target => trimSeparators(lower(target)));
  const touches = (candidate: string) => named.some(target => candidate === target || candidate.startsWith(target + sep) || candidate.startsWith(`${target}.tmp.`));

  return entries.filter(entry => entry.role === 'provider' && entry.interval.startsWith(`${phase}.`)
    && (touches(trimSeparators(lower(entry.path))) || touches(exactNameTarget(entry) ?? '')));
}

async function main(): Promise<void> {
  const [footprintPath, recordPath, executableRoot, reportPath] = process.argv.slice(2);
  if (footprintPath === undefined || recordPath === undefined || executableRoot === undefined || reportPath === undefined || process.argv.length !== 6) {
    throw new Error(`${scriptName}: usage: ${scriptName}.ts <footprint.json> <probe-record.json> <executable root> <report.json>`);
  }
  const footprint = JSON.parse(await fs.readFile(footprintPath, 'utf8')) as FootprintResult;
  const record = JSON.parse(await fs.readFile(recordPath, 'utf8')) as { companionRoot: string; fixture: string; phaseSet?: string;
    phases: { name: string; branch: string; tool: string | null; request: Record<string, string>; setup?: string; hooks?: { event: string }[] }[] };
  const companionRoot = record.companionRoot;
  const cache = path.win32.join(companionRoot, ...researchCacheComponents);
  const control = new Set(footprint.entries.filter(entry => entry.role === 'provider' && entry.interval.startsWith('control.')).map(signature));
  const startupMissing = startupMissingPaths(footprint.entries);
  // An admitted call is one whose hook allowed it to run; an unread Write the provider refused before any hook is a refused call.
  const admitted = record.phases.filter(phase => ['allow', 'vanish', 'readonly', 'recreate'].includes(phase.branch)
    || phase.branch === 'unread' && (phase.hooks ?? []).some(hook => hook.event === 'PostToolUse' || hook.event === 'PostToolUseFailure'));
  // The background-tree case needs the analysis's process ancestry and the call's own hook marker; without either it never applies.
  const background = (phase: string): BackgroundEvidence | null => {
    const hook = footprint.markers.find(marker => marker.name === `${phase}.hook`);
    return footprint.processes === undefined || hook === undefined ? null : { processes: footprint.processes, hookSequence: hook.sequence };
  };
  const calls = Object.fromEntries(admitted.map(phase => [phase.name, judgeCall(footprint.entries.filter(entry => entry.interval === `${phase.name}.decided`),
    { companionRoot, executableRoot }, control, phase.branch === 'vanish' || phase.branch === 'readonly', startupMissing, phase.tool === 'Write', background(phase.name))]));
  const leftovers = Object.fromEntries(admitted.filter(phase => phase.tool === 'Write').map(phase => [phase.name, stagingLeftovers(footprint.entries, `${phase.name}.decided`, companionRoot)]));
  const refused: Record<string, string[]> = {};
  for (const phase of record.phases) {
    if (phase.branch === 'control' || admitted.includes(phase)) { continue; }
    const named = [phase.request.file_path, phase.request.path].filter((value): value is string => value !== undefined)
      .map(value => path.win32.join(companionRoot, path.win32.relative(record.fixture, value)));
    if (['throw', 'late', 'after-late', 'unread'].includes(phase.branch)) { named.push(cache); }
    if (phase.setup === 'remove-parent') { named.push(path.win32.dirname(cache)); }
    refused[phase.name] = touchedTargets(footprint.entries, phase.name, [...new Set(named)]).map(entry => `${entry.image} ${entry.kind} ${entry.path} ${entry.detail}`);
  }
  const forbidden = footprint.entries.filter(entry => entry.role === 'provider' && entry.category === 'forbidden');
  const violations = Object.values(calls).flat().filter(item => item.verdict === 'violation');
  const beforeDecision = Object.fromEntries(admitted.map(phase => [phase.name, preDecisionTouches(footprint.entries, phase.name, companionRoot)
    .map(entry => `${entry.interval} ${entry.image} ${entry.kind} ${entry.path} ${entry.detail}`)]));
  const report = {
    phaseSet: record.phaseSet ?? 'cache-read',
    beforeDecision,
    stagingLeftovers: leftovers,
    calls: Object.fromEntries(Object.entries(calls).map(([name, items]) => [name, {
      counts: items.reduce<Record<string, number>>((counts, item) => ({ ...counts, [item.verdict]: (counts[item.verdict] ?? 0) + 1 }), {}),
      violations: items.filter(item => item.verdict === 'violation'), independent: items.filter(item => item.verdict === 'independent') }])),
    refusedTouches: refused,
    forbiddenByInterval: forbidden.reduce<Record<string, string[]>>((byInterval, entry) => ({ ...byInterval,
      [entry.interval]: [...(byInterval[entry.interval] ?? []), `${entry.image} ${entry.kind} ${entry.path}`] }), {}),
    forbiddenContentReads: forbidden.filter(entry => contentKinds.has(entry.kind)).map(entry => `${entry.interval} ${entry.image} ${entry.path}`),
  };
  const passed = violations.length === 0 && Object.values(refused).every(items => items.length === 0) && Object.values(beforeDecision).every(items => items.length === 0)
    && Object.values(leftovers).every(items => items.length === 0)
    && forbidden.filter(entry => contentKinds.has(entry.kind) && entry.interval.toLowerCase() !== 'beforefirstmarker' && !entry.interval.startsWith('control.')).length === 0;
  await fs.writeFile(reportPath, JSON.stringify({ passed, ...report }, null, 2) + '\n', { flag: 'wx' });
  process.stdout.write(JSON.stringify({ passed, violations: violations.length, refusedTouches: Object.fromEntries(Object.entries(refused).map(([name, items]) => [name, items.length])) }) + '\n');
  if (!passed) { process.exitCode = 1; }
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) { await main(); }
