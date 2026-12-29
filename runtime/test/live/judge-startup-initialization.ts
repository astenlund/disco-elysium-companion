import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { isEntryPoint } from '../../src/entry-point.ts';
import type { FootprintEntry, FootprintResult } from './trace-footprint.ts';
import { initializationMarkers, type InitializationRecord } from './traced-chat.ts';

// Judges the initialization proof of one traced chat start: provider initialization sends no model input, calls no tool and
// writes only within the approved host-owned provider footprint, the profile locations the analyzer's category rules name.
// Its inputs are the record traced-chat.ts wrote, the analysis trace-footprint.ts made of the kernel trace taken around it,
// and the provider transcript the record names.

const scriptName = path.basename(fileURLToPath(import.meta.url), '.ts');
// The provider profile's footprint categories, the approved host-owned provider locations.
const profileCategories: ReadonlySet<string> = new Set(['transcript', 'sessionRegistry', 'fileHistory', 'backup', 'profileCache', 'pluginCache', 'profileConfig', 'profileOther']);
const mutationKinds: ReadonlySet<string> = new Set(['write', 'setInfo', 'delete', 'rename', 'renameTarget', 'setSecurity', 'setEA', 'create']);

const sep = path.win32.sep;
const trimSeparators = (value: string): string => {
  let trimmed = value;
  while (trimmed.endsWith(sep)) { trimmed = trimmed.slice(0, -1); }

  return trimmed;
};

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
// What a passed verdict does not establish, printed with every verdict so that it never reads as complete coverage.
export const proofLimits: readonly string[] = [
  'The kernel logger configuration (PROC_THREAD, LOADER, FILE_IO, FILE_IO_INIT, FILENAME) does not report hard-link creation, so a hard link that initialization created is not judged.',
  'The trace sees file-system requests, not memory-mapped page reads or network traffic.',
  'Writes that Windows flushes from a mapped section reach the trace as System lazy-writer entries, which are listed but not attributed to the provider, so a mapped-file write outside the footprint is not judged.',
  "The transcripts are the provider's own record of the messages it exchanged; the provider's network requests are not observed directly.",
];
const modelEntryTypes = new Set(['user', 'assistant']);

type Entry = Pick<FootprintEntry, 'interval' | 'role' | 'image' | 'kind' | 'path' | 'detail' | 'category'>;
export interface Finding { readonly reason: string; readonly entry?: Entry; readonly line?: number }
export interface FootprintJudgement {
  readonly usable: boolean;
  readonly unusable: readonly string[];
  readonly violations: readonly Finding[];
  readonly allowed: number;
  readonly volumeMetadata: readonly Entry[];
  // System lazy-writer entries: a remembered file object, not proof that the provider originated the write, so never counted.
  readonly unattributed: readonly Entry[];
}
export interface TranscriptJudgement { readonly usable: boolean; readonly present: boolean; readonly entriesSinceLaunch: number; readonly violations: readonly Finding[]; readonly unusable: readonly string[] }

export type AnalysisInput = Pick<FootprintResult, 'rootSeen' | 'truncated' | 'missingMarkers' | 'entries'> & {
  readonly xperfExit: number | null; readonly loss?: { readonly exit: number | null; readonly lostBuffers: number | null; readonly lostEvents: number | null };
};

const startInterval = initializationMarkers.start.toLowerCase();
const endInterval = initializationMarkers.end.toLowerCase();
const shape = (entry: FootprintEntry): Entry => ({ interval: entry.interval, role: entry.role, image: entry.image, kind: entry.kind, path: entry.path, detail: entry.detail, category: entry.category });

/**
 * The provider's file activity must all lie between the start marker, written before the chat began, and the end marker,
 * written after the chat returned. Each provider change must land in a profile category, apart from volume metadata; anything
 * else, a provider event after the end marker included, is a violation. An analysis that is incomplete is unusable.
 */
export function judgeFootprint(analysis: AnalysisInput): FootprintJudgement {
  const unusable: string[] = [];
  if (analysis.xperfExit !== 0) { unusable.push(`xperf exited ${String(analysis.xperfExit)}`); }
  // An analysis written before the analyzer recorded trace loss has no loss totals, so it cannot show a complete capture.
  if (analysis.loss?.exit !== 0 || analysis.loss.lostBuffers !== 0 || analysis.loss.lostEvents !== 0) { unusable.push('the trace lost buffers or events, or its loss totals are unknown'); }
  if (!analysis.rootSeen) { unusable.push('the root process never appeared'); }
  if (analysis.truncated) { unusable.push('entries were dropped at the entry limit'); }
  if (analysis.missingMarkers.length > 0) { unusable.push(`missing markers: ${analysis.missingMarkers.join(', ')}`); }
  const provider = analysis.entries.filter(entry => entry.role === 'provider');
  if (provider.length === 0) { unusable.push('the capture holds no provider entry'); }
  const violations: Finding[] = [];
  const metadata: Entry[] = [];
  let allowed = 0;
  for (const entry of provider) {
    const interval = entry.interval.toLowerCase();
    if (interval !== startInterval) {
      violations.push({ reason: interval === endInterval ? 'the provider was active after the chat returned' : 'the provider was active before the chat began', entry: shape(entry) });
      continue;
    }
    if (!mutationKinds.has(entry.kind)) { continue; }
    if (profileCategories.has(entry.category)) { allowed += 1; }
    // An NTFS metadata file, such as $LogFile, records the file system's bookkeeping for the provider's own changes.
    else if (isFileSystemMetadata(entry.path)) { metadata.push(shape(entry)); }
    else { violations.push({ reason: `a provider ${entry.kind} outside the approved profile footprint (${entry.category})`, entry: shape(entry) }); }
  }
  const unattributed = analysis.entries.filter(entry => entry.role === 'lazyWriter' && mutationKinds.has(entry.kind)).map(shape);

  return { usable: unusable.length === 0, unusable, violations, allowed, volumeMetadata: metadata, unattributed };
}

/**
 * The provider's transcript is its own record of the messages it exchanged. A user entry is model input and an assistant entry
 * is model output, which is where any tool call appears, so the start passes only with none of either stamped at or after the
 * launch. A line that is not a JSON object with a string type, or a model entry without a readable timestamp, makes the
 * transcript unusable rather than clean.
 */
export function judgeTranscript(text: string, launchedAt: string): TranscriptJudgement {
  const launched = Date.parse(launchedAt);
  const unusable: string[] = [];
  const violations: Finding[] = [];
  let entriesSinceLaunch = 0;
  if (Number.isNaN(launched)) { unusable.push('the launch time is unreadable'); }
  const lines = text.split(String.fromCharCode(10));
  lines.forEach((raw, index) => {
    const line = raw.trim();
    if (line === '') { return; }
    let item: unknown;
    try { item = JSON.parse(line); } catch { unusable.push(`line ${index + 1} is not JSON`); return; }
    if (item === null || typeof item !== 'object' || Array.isArray(item) || typeof (item as Record<string, unknown>)['type'] !== 'string') {
      unusable.push(`line ${index + 1} is not an entry with a type`);
      return;
    }
    const entry = item as Record<string, unknown>;
    const type = entry['type'] as string;
    const stamp = typeof entry['timestamp'] === 'string' ? Date.parse(entry['timestamp']) : Number.NaN;
    if (!modelEntryTypes.has(type)) { return; }
    if (Number.isNaN(stamp)) { unusable.push(`line ${index + 1} is an entry of type ${type} without a readable timestamp`); return; }
    if (stamp < launched) { return; }
    entriesSinceLaunch += 1;
    violations.push({ reason: type === 'user' ? 'model input was recorded after the launch' : 'model output, where any tool call appears, was recorded after the launch', line: index + 1 });
  });

  return { usable: unusable.length === 0, present: true, entriesSinceLaunch, violations, unusable };
}

async function main(): Promise<void> {
  const [recordPath, analysisPath] = process.argv.slice(2);
  if (recordPath === undefined || analysisPath === undefined || process.argv.length !== 4) {
    throw new Error(`${scriptName}: usage: ${scriptName}.ts <record.json> <footprint.json>`);
  }
  const record = JSON.parse(await fs.readFile(recordPath, 'utf8')) as InitializationRecord;
  const analysis = JSON.parse(await fs.readFile(analysisPath, 'utf8')) as AnalysisInput & { readonly rootPid: number };
  const problems: string[] = [];
  if (analysis.rootPid !== record.pid) { problems.push(`the analysis is rooted at ${String(analysis.rootPid)}, not at the traced chat ${String(record.pid)}`); }
  if (record.exitCode !== 0) { problems.push(`the chat exited ${String(record.exitCode)}`); }
  // The binding can be older than this chat, as after a start that bound nothing; the trace's provider entries show that a
  // provider ran, and the transcript check covers only entries stamped since the launch.
  if (record.providerSessionId === null) { problems.push(`the durable binding names no provider session (${record.bindingNote ?? 'no note'})`); }
  const footprint = judgeFootprint(analysis);
  const transcripts = await Promise.all(transcriptPaths(analysis.entries, record.transcript).map(async location => ({ path: location, ...await judgeTranscriptFile(location, record.launchedAt) })));
  const passed = problems.length === 0 && footprint.usable && footprint.violations.length === 0 && transcripts.every(item => item.usable && item.violations.length === 0);
  process.stdout.write(JSON.stringify({ passed, problems, limits: proofLimits, footprint, transcripts }, null, 2) + String.fromCharCode(10));
  if (!passed) { process.exitCode = 1; }
}

/**
 * Every transcript the start could have used: each `.jsonl` file under the profile's transcript folder that the trace shows the
 * provider changing during the chat by any mutation kind, deletions and metadata changes included, which covers a resumed session that failed and the fresh one that replaced
 * it, and the transcript of the final binding. Paths compare without regard to case.
 */
export function transcriptPaths(entries: readonly FootprintEntry[], bound: string | null): string[] {
  const written = entries.filter(entry => entry.role === 'provider' && entry.interval.toLowerCase() === startInterval && entry.category === 'transcript'
    && mutationKinds.has(entry.kind) && entry.path.toLowerCase().endsWith('.jsonl')).map(entry => entry.path);
  const unique = new Map<string, string>();
  for (const location of [...(bound === null ? [] : [bound]), ...written]) {
    if (!unique.has(location.toLowerCase())) { unique.set(location.toLowerCase(), location); }
  }

  return [...unique.values()];
}

/** Judges one transcript by path; a transcript that the trace shows the provider wrote but that cannot be read is unusable. */
async function judgeTranscriptFile(location: string, launchedAt: string): Promise<TranscriptJudgement> {
  let text: string;
  try { text = await fs.readFile(location, 'utf8'); }
  catch (error) {
    return { usable: false, present: false, entriesSinceLaunch: 0, violations: [], unusable: [`the transcript cannot be read (${(error as NodeJS.ErrnoException).code ?? 'unknown error'})`] };
  }

  return judgeTranscript(text, launchedAt);
}

if (isEntryPoint(import.meta.url)) { await main(); }
