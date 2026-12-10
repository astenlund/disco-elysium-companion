import { spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

// Attributes every file operation in an xperf kernel trace (PROC_THREAD, FILE_IO, FILE_IO_INIT, FILENAME) to one
// process tree, split into intervals by marker files the tree's root creates. Reads, opens and enumerations count as
// well as writes, so a trace shows what a tool touched, not only what it changed.

const scriptName = path.basename(fileURLToPath(import.meta.url), '.ts');
const backslash = String.fromCharCode(92);
const processProvider = '{3d6fa8d0-fe05-11d0-9dda-00c04fd7ba7c}';
const fileProvider = '{90cbdc39-4a3e-11d1-84f4-0000f80464e3}';
// Set-information classes that change a file (basic, rename, link, disposition, allocation, end of file, and their Ex
// forms), by number or by the name this xperf prints.
const writeInfoClasses = new Set([4, 10, 11, 13, 19, 20, 64, 65, 72, 73]);
const writeInfoClassNames = /^File(Basic|Rename|Link|Disposition|Allocation|EndOfFile)Information/;
// Create dispositions that can create or overwrite: supersede, create, open-if, overwrite, overwrite-if.
const writeDispositions = new Set([0, 2, 3, 4, 5]);
const directoryFileOption = 0x1;
const openReparsePointOption = 0x200000;
const entryLimit = 50000;

export interface AreaRule { readonly name: string; readonly prefix: string }
// A footprint category (target, staging, transcript, ...): the first matching rule wins, an exact rule matches only its own
// path, a subtree rule matches its directory and the paths below it, any other rule matches every path starting with its
// prefix, a rule naming a phase matches only in that phase's intervals, and an unmatched path is 'other'.
export interface CategoryRule { readonly name: string; readonly prefix: string; readonly exact?: boolean; readonly subtree?: boolean; readonly phase?: string }
// Files the root creates under markerPrefix open a new interval; files under annotationPrefix are recorded where they occur
// without changing it, so an event that belongs to an earlier interval cannot relabel the current one.
// The provider is a process of providerImage under the root, with its descendants; the root's other descendants are harnessChild.
export interface FootprintOptions {
  readonly rootPid: number;
  readonly providerImage: string;
  readonly markerPrefix: string;
  readonly annotationPrefix?: string;
  readonly areas: readonly AreaRule[];
  readonly categories?: readonly CategoryRule[];
  // Marker names the capture must contain to order its accesses against each phase's hook; a missing one fails the analysis.
  readonly expectedMarkers?: readonly string[];
}
// lazyWriter: a System event on a file object remembered from a tree process; see the attribution note in feed.
export type Role = 'harness' | 'harnessChild' | 'provider' | 'lazyWriter';
export type Kind = 'open' | 'create' | 'read' | 'write' | 'setInfo' | 'delete' | 'rename' | 'renameTarget' | 'setSecurity' | 'setEA' | 'enumerate' | 'watch' | 'flush'
  | 'queryInfo' | 'querySecurity' | 'queryEA' | 'fsControl' | 'cleanup' | 'close';

export interface FootprintEntry {
  readonly interval: string;
  readonly role: Role;
  readonly image: string;
  readonly area: string;
  readonly category: string;
  readonly kind: Kind;
  readonly path: string;
  readonly detail: string;
  count: number;
  readonly firstSequence: number;
  readonly statuses: string[];
  // The distinct issuing process ids, at most four.
  readonly pids: number[];
}

export interface Marker { readonly name: string; readonly sequence: number; readonly timestamp: string }
export interface Annotation extends Marker { readonly interval: string }

/** A process in the traced tree with its parent and the interval and event sequence at which the trace saw it start. */
export interface TreeProcess { readonly pid: number; readonly parent: number; readonly image: string; readonly startInterval: string; readonly startSequence: number }

export interface FootprintResult {
  readonly rootPid: number;
  // Every process of the traced tree; absent from analyses made before process ancestry was recorded.
  readonly processes?: readonly TreeProcess[];
  readonly rootSeen: boolean;
  readonly counters: Readonly<Record<string, number>>;
  readonly markers: readonly Marker[];
  readonly missingMarkers: readonly string[];
  readonly annotations: readonly Annotation[];
  readonly images: Readonly<Record<string, number>>;
  readonly truncated: boolean;
  readonly entries: readonly FootprintEntry[];
}

interface ProcessRecord { readonly image: string; readonly parent: number; readonly startInterval: string; readonly startSequence: number }
interface PendingCreate {
  readonly role: Role;
  readonly pid: number;
  readonly path: string;
  readonly detail: string;
  readonly interval: string;
  readonly sequence: number;
  readonly fileObject: string | undefined;
}

// The create outcomes a completion's ExtraInfo carries, by value; only the first, third and fourth change the file system.
const createOutcomes: readonly string[] = ['superseded', 'opened', 'created', 'overwritten', 'exists', 'doesNotExist'];
const mutatingOutcomes = new Set(['superseded', 'created', 'overwritten']);

function normalize(value: string): string { return value.replaceAll('/', backslash).toLowerCase(); }

function withoutTrailingSeparators(value: string): string {
  let end = value.length;
  while (end > 0 && value[end - 1] === backslash) { end -= 1; }

  return value.slice(0, end);
}

function pidOf(field: string | undefined): number | null {
  const match = /\(\s*(\d+)\)\s*$/.exec(field ?? '');
  return match === null ? null : Number(match[1]);
}

function imageOf(field: string | undefined): string { return (field ?? '').trim().replace(/\s*\(\s*\d+\)\s*$/, ''); }

function quoted(line: string): string[] { return [...line.matchAll(/"([^"]*)"/g)].map(match => match[1]!); }

export class FootprintAnalyzer {
  private readonly rootPid: number;
  private readonly providerImage: string;
  private readonly markerPrefix: string;
  private readonly annotationPrefix: string | null;
  private readonly areas: readonly AreaRule[];
  private readonly categories: readonly CategoryRule[];
  private readonly expectedMarkers: readonly string[];
  private readonly layouts = new Map<string, string[]>();
  private readonly processes = new Map<number, ProcessRecord>();
  private readonly fileObjects = new Map<string, string>();
  private readonly pendingIrps = new Map<string, FootprintEntry>();
  private readonly entries = new Map<string, FootprintEntry>();
  private readonly images = new Map<string, number>();
  private readonly counters: Record<string, number> = { lines: 0, events: 0, treeFileEvents: 0, recorded: 0, dropped: 0 };
  private readonly markers: Marker[] = [];
  private readonly annotations: Annotation[] = [];
  private readonly pendingCreates = new Map<string, PendingCreate>();
  private readonly pendingRenames = new Map<string, { readonly role: Role; readonly pid: number }>();
  private readonly renameIrps = new Map<string, string>();
  private readonly renameKeys = new Map<string, { readonly role: Role; readonly pid: number; readonly source: string }>();
  private header = true;
  private interval = 'beforeFirstMarker';
  private rootSeen = false;
  private truncated = false;

  constructor(options: FootprintOptions) {
    this.rootPid = options.rootPid;
    this.providerImage = options.providerImage.toLowerCase();
    this.markerPrefix = normalize(options.markerPrefix).replace(/[\\]*$/, backslash);
    this.annotationPrefix = options.annotationPrefix === undefined ? null : normalize(options.annotationPrefix).replace(/[\\]*$/, backslash);
    this.areas = options.areas.map(area => ({ name: area.name, prefix: normalize(area.prefix) }));
    this.categories = (options.categories ?? []).map(rule => ({ name: rule.name, prefix: rule.subtree === true ? withoutTrailingSeparators(normalize(rule.prefix)) : normalize(rule.prefix),
      exact: rule.exact === true, subtree: rule.subtree === true, ...(rule.phase === undefined ? {} : { phase: rule.phase }) }));
    this.expectedMarkers = (options.expectedMarkers ?? []).map(name => name.toLowerCase());
  }

  /** Categorizes a path seen in an interval, named `<phase>.<edge>`; an interval of no phase matches only rules naming none. */
  categorize(value: string, interval = ''): string {
    const lower = normalize(value);
    const phase = interval.split('.')[0];
    const rule = this.categories.find(candidate => (candidate.phase === undefined || candidate.phase === phase)
      && (candidate.exact ? lower === candidate.prefix
        : candidate.subtree ? lower === candidate.prefix || lower.startsWith(candidate.prefix + backslash) : lower.startsWith(candidate.prefix)));

    return rule?.name ?? 'other';
  }

  private role(pid: number | null): Role | null {
    if (pid === null) { return null; }
    if (pid === this.rootPid) { return 'harness'; }
    const seen = new Set<number>([pid]);
    let provider = false;
    let current = this.processes.get(pid);
    while (current !== undefined) {
      provider ||= current.image.toLowerCase() === this.providerImage;
      if (current.parent === this.rootPid) { return provider ? 'provider' : 'harnessChild'; }
      if (seen.has(current.parent)) { return null; }
      seen.add(current.parent);
      current = this.processes.get(current.parent);
    }

    return null;
  }

  classify(value: string): string {
    const lower = normalize(value);
    for (const area of this.areas) {
      if (lower === area.prefix || lower.startsWith(area.prefix.endsWith(backslash) ? area.prefix : area.prefix + backslash)) { return area.name; }
    }
    if (/^[a-z]:\\\$/.test(lower)) { return 'filesystemMetadata'; }
    if (/^[a-z]:/.test(lower)) { return 'otherFile'; }

    return 'nonFile';
  }

  private record(role: Role, pid: number, kind: Kind, filePath: string, detail: string, irp: string | undefined, interval = this.interval,
    sequence = this.counters.events!): FootprintEntry | undefined {
    this.counters.recorded! += 1;
    const image = this.processes.get(pid)?.image ?? (pid === this.rootPid ? 'node.exe' : `pid ${pid}`);
    const area = this.classify(filePath);
    const key = [interval, role, image, area, kind, filePath.toLowerCase(), detail].join('|');
    let entry = this.entries.get(key);
    if (entry === undefined) {
      if (this.entries.size >= entryLimit) { this.truncated = true; this.counters.dropped! += 1; return undefined; }
      entry = { interval, role, image, area, category: this.categorize(filePath, interval), kind, path: filePath, detail, count: 0, firstSequence: sequence, statuses: [], pids: [] };
      this.entries.set(key, entry);
    }
    entry.count += 1;
    if (entry.pids.length < 4 && !entry.pids.includes(pid)) { entry.pids.push(pid); }
    if (irp !== undefined) { this.pendingIrps.set(irp, entry); }

    return entry;
  }

  // A create-capable request is classified by its completion, whose ExtraInfo carries the create outcome (checked against this
  // machine's raw dumper output on 2026-11-21): superseded, opened, created, overwritten, exists or does not exist.
  private completeCreate(pending: PendingCreate, status: string, information: number): void {
    const failed = Number(status) !== 0;
    const outcome = failed ? 'failed' : createOutcomes[information] ?? `information=${information}`;
    const kind: Kind = !failed && mutatingOutcomes.has(outcome) ? 'create' : 'open';
    const entry = this.record(pending.role, pending.pid, kind, pending.path, `${pending.detail} outcome=${outcome}`, undefined, pending.interval, pending.sequence);
    if (entry !== undefined && entry.statuses.length < 4 && !entry.statuses.includes(status)) { entry.statuses.push(status); }
  }

  // A rename event names only its source. The file-name records that follow it delete that name and create the destination under
  // the same file key, so a tree rename's destination is recorded from them.
  private fileName(name: string, key: string, filePath: string): void {
    const lower = normalize(filePath);
    if (name === 'FileNameDelete') {
      const rename = this.pendingRenames.get(lower);
      if (rename !== undefined) { this.pendingRenames.delete(lower); this.renameKeys.set(key, { ...rename, source: filePath }); }
      return;
    }
    const rename = this.renameKeys.get(key);
    if (rename === undefined) { return; }
    this.renameKeys.delete(key);
    this.record(rename.role, rename.pid, 'renameTarget', filePath, `from=${rename.source}`, undefined);
  }

  feed(line: string): void {
    this.counters.lines! += 1;
    if (this.header) {
      if (line.trim() === 'EndHeader') { this.header = false; return; }
      const columns = line.split(',').map(column => column.trim());
      if (columns.length > 1) { this.layouts.set(columns[0]!, columns); }
      return;
    }
    const comma = line.indexOf(',');
    if (comma < 0) { return; }
    const name = line.slice(0, comma).trim();
    const layout = this.layouts.get(name);
    if (layout === undefined) { return; }
    this.counters.events! += 1;
    const fields = line.split(',');
    if (name === 'P-Start' || name === 'P-DCStart') {
      const pid = pidOf(fields[2]);
      if (pid === null) { return; }
      const image = imageOf(fields[2]);
      this.processes.set(pid, { image, parent: Number(fields[3]), startInterval: this.interval, startSequence: this.counters.events! });
      if (pid === this.rootPid) { this.rootSeen = true; }
      if (this.role(pid) !== null) { this.images.set(image, (this.images.get(image) ?? 0) + 1); }
      return;
    }
    if (name === 'FileNameDelete' || name === 'FileNameCreate') { this.fileName(name, fields[2]?.trim() ?? '', quoted(line)[0] ?? ''); return; }
    if (!name.startsWith('FileIo')) { return; }
    const column = (title: string): string | undefined => fields[layout.indexOf(title)]?.trim();
    const pid = pidOf(fields[2]);
    const fileObject = column('FileObject');
    const irp = column('IrpPtr');
    if (name === 'FileIoOpEnd') {
      // A completion resolves a pending create only when it is that create's own (a create completion on the same file object);
      // any other completes its own operation.
      const candidate = irp === undefined ? undefined : this.pendingCreates.get(irp);
      const pendingCreate = candidate !== undefined && column('Type') === 'FileIoCreate' && column('FileObject') === candidate.fileObject ? candidate : undefined;
      if (pendingCreate !== undefined && irp !== undefined) {
        this.pendingCreates.delete(irp);
        this.completeCreate(pendingCreate, column('Status') ?? '', Number(column('ExtraInfo')));
        return;
      }
      // A rename that failed has no destination, so its pending source must not wait for file-name records another process emits.
      const renameSource = irp === undefined ? undefined : this.renameIrps.get(irp);
      if (renameSource !== undefined && irp !== undefined) {
        this.renameIrps.delete(irp);
        if (Number(column('Status')) !== 0) { this.pendingRenames.delete(renameSource); }
      }
      const entry = irp === undefined ? undefined : this.pendingIrps.get(irp);
      if (entry !== undefined && irp !== undefined) {
        this.pendingIrps.delete(irp);
        const status = column('Status') ?? '';
        if (entry.statuses.length < 4 && !entry.statuses.includes(status)) { entry.statuses.push(status); }
      }
      return;
    }
    const strings = quoted(line);
    const named = strings.at(-1) ?? '';
    const treeRole = this.role(pid);
    if (name === 'FileIoCreate') {
      // A new request on an IRP means a create still pending there lost its completion: it stays a possible change, unresolved.
      if (irp !== undefined) { this.retireCreate(irp); }
      // A create from a process outside the traced tree, or without a process id, reuses the address: forget the remembered object
      // so that later System events on it are no longer attributed to the lazy writer.
      if (treeRole === null || pid === null) { if (fileObject !== undefined) { this.fileObjects.delete(fileObject); } return; }
      this.counters.treeFileEvents! += 1;
      if (fileObject !== undefined) { this.fileObjects.set(fileObject, named); }
      const options = Number.parseInt(column('Options') ?? '', 16);
      const disposition = Number.isNaN(options) ? -1 : (options >>> 24) & 0xff;
      const createOptions = Number.isNaN(options) ? 0 : options & 0xffffff;
      const detail = `disposition=${disposition}${createOptions & directoryFileOption ? ' directory' : ''}${createOptions & openReparsePointOption ? ' openReparsePoint' : ''}`;
      const lower = normalize(named);
      if (treeRole === 'harness' && lower.startsWith(this.markerPrefix) && writeDispositions.has(disposition)) {
        this.interval = lower.slice(this.markerPrefix.length);
        this.markers.push({ name: this.interval, sequence: this.counters.events!, timestamp: column('TimeStamp') ?? '' });
      } else if (treeRole === 'harness' && this.annotationPrefix !== null && lower.startsWith(this.annotationPrefix) && writeDispositions.has(disposition)) {
        this.annotations.push({ name: lower.slice(this.annotationPrefix.length), sequence: this.counters.events!, timestamp: column('TimeStamp') ?? '', interval: this.interval });
      }
      if (writeDispositions.has(disposition) && irp !== undefined) {
        this.pendingCreates.set(irp, { role: treeRole, pid, path: named, detail, interval: this.interval, sequence: this.counters.events!, fileObject });
      } else { this.record(treeRole, pid, writeDispositions.has(disposition) ? 'create' : 'open', named, detail, irp); }
      return;
    }
    // Kernel file-object addresses are reused, so a System (pid 4) event is attributed as the lazy writer only through a file object
    // the analyzer remembers from the latest create or open of that address by a tree process, until a close, or a create there from a process outside the
    // tree or without a process id, forgets it, and only when the event names the remembered path (or none). That establishes a remembered object and path, not that a tree process still held it open or that
    // the provider originated the write.
    const remembered = fileObject === undefined ? undefined : this.fileObjects.get(fileObject);
    const lazy = pid === 4 && remembered !== undefined && (named === '' || normalize(named) === normalize(remembered));
    const role: Role | null = treeRole ?? (lazy ? 'lazyWriter' : null);
    if (role === null || pid === null) { if (name === 'FileIoClose' && fileObject !== undefined) { this.fileObjects.delete(fileObject); } return; }
    this.counters.treeFileEvents! += 1;
    const filePath = named !== '' ? named : (fileObject === undefined ? '' : this.fileObjects.get(fileObject) ?? '');
    if (name === 'FileIoClose') {
      this.record(role, pid, 'close', filePath, '', irp);
      if (fileObject !== undefined) { this.fileObjects.delete(fileObject); }
    } else if (name === 'FileIoCleanup') { this.record(role, pid, 'cleanup', filePath, '', irp); }
    else if (name === 'FileIoRead') { this.record(role, pid, 'read', filePath, '', irp); }
    else if (name === 'FileIoWrite') { this.record(role, pid, 'write', filePath, '', irp); }
    else if (name === 'FileIoDelete') { this.record(role, pid, 'delete', filePath, '', irp); }
    else if (name === 'FileIoRename') {
      this.record(role, pid, 'rename', filePath, '', irp);
      this.pendingRenames.set(normalize(filePath), { role, pid });
      if (irp !== undefined) { this.renameIrps.set(irp, normalize(filePath)); }
    } else if (name === 'FileIoQuerySecurity') { this.record(role, pid, 'querySecurity', filePath, `class=${column('InfoClass') ?? ''}`, irp); }
    else if (name === 'FileIoQueryEA') { this.record(role, pid, 'queryEA', filePath, '', irp); }
    else if (name === 'FileIoSetSecurity') { this.record(role, pid, 'setSecurity', filePath, '', irp); }
    else if (name === 'FileIoSetEA') { this.record(role, pid, 'setEA', filePath, '', irp); }
    else if (name === 'FileIoDirEnum') {
      const directory = fileObject === undefined ? '' : this.fileObjects.get(fileObject) ?? named;
      this.record(role, pid, 'enumerate', directory, `pattern=${strings[0] ?? ''}`, irp);
    } else if (name === 'FileIoDirNotify') {
      this.record(role, pid, 'watch', fileObject === undefined ? named : this.fileObjects.get(fileObject) ?? named, '', irp);
    } else if (name === 'FileIoSetInfo') {
      const rawClass = column('InfoClass') ?? '';
      if (writeInfoClasses.has(Number(rawClass)) || writeInfoClassNames.test(rawClass)) { this.record(role, pid, 'setInfo', filePath, `class=${rawClass}`, irp); }
    } else if (name === 'FileIoFlush') { this.record(role, pid, 'flush', filePath, '', irp); }
    else if (name === 'FileIoQueryInfo') { this.record(role, pid, 'queryInfo', filePath, `class=${column('InfoClass') ?? ''}`, irp); }
    else if (name === 'FileIoFSCTL') { this.record(role, pid, 'fsControl', filePath, `class=${column('InfoClass') ?? ''}`, irp); }
  }

  // A create-capable request whose completion the trace never showed may have changed the file system, so it counts as a create.
  private retireCreate(irp: string): void {
    const pending = this.pendingCreates.get(irp);
    if (pending === undefined) { return; }
    this.pendingCreates.delete(irp);
    this.record(pending.role, pending.pid, 'create', pending.path, `${pending.detail} outcome=unresolved`, undefined, pending.interval, pending.sequence);
  }

  result(): FootprintResult {
    for (const irp of [...this.pendingCreates.keys()]) { this.retireCreate(irp); }

    const seen = new Set(this.markers.map(marker => marker.name));

    const processes = [...this.processes.entries()].filter(([pid]) => this.role(pid) !== null)
      .map(([pid, process]) => ({ pid, parent: process.parent, image: process.image, startInterval: process.startInterval, startSequence: process.startSequence }));

    return { rootPid: this.rootPid, rootSeen: this.rootSeen, processes, counters: { ...this.counters }, markers: [...this.markers],
      missingMarkers: this.expectedMarkers.filter(name => !seen.has(name)), annotations: [...this.annotations],
      images: Object.fromEntries(this.images), truncated: this.truncated,
      entries: [...this.entries.values()].sort((a, b) => a.firstSequence - b.firstSequence) };
  }
}

export interface TraceStats { readonly lostBuffers: number; readonly lostEvents: number }
export interface TraceLoss { readonly exit: number | null; readonly stats: TraceStats | null }

/**
 * An analysis is unusable when xperf failed, the root process never appeared, entries were dropped at the entry limit, the
 * capture missed an expected marker or held no provider entry, which is missing instrumentation rather than an empty footprint,
 * or the trace lost buffers or events or its loss totals could not be read. The command line always supplies a non-empty
 * expected-marker list, so a capture without markers fails as missing markers.
 */
export function analysisFailed(result: Pick<FootprintResult, 'rootSeen' | 'truncated' | 'missingMarkers' | 'entries'>, xperfExit: number | null, loss: TraceLoss): boolean {
  return xperfExit !== 0 || !result.rootSeen || result.truncated || result.missingMarkers.length > 0 || !result.entries.some(entry => entry.role === 'provider')
    || traceLossFailed(loss.stats, loss.exit);
}

/** Reads the trace-wide lost-buffer and lost-event totals from `xperf -a tracestats` output, or null when either is absent. */
export function parseTraceStats(text: string): TraceStats | null {
  const total = (label: string): number | null => {
    const line = text.split(String.fromCharCode(10)).map(item => item.trim()).find(item => item.startsWith(`Total # Lost ${label}`));
    const value = line?.slice(line.indexOf(':') + 1).trim();
    return line === undefined || !line.includes(':') || value === undefined || !/^[0-9]+$/.test(value) ? null : Number(value);
  };
  const lostBuffers = total('Buffers');
  const lostEvents = total('Events');
  return lostBuffers === null || lostEvents === null ? null : { lostBuffers, lostEvents };
}

// A capture that lost buffers or events can omit any access, so it fails, as do unreadable or failed statistics.
function traceLossFailed(stats: TraceStats | null, statsExit: number | null): boolean {
  return statsExit !== 0 || stats === null || stats.lostBuffers > 0 || stats.lostEvents > 0;
}

async function traceStats(trace: string): Promise<TraceLoss> {
  const xperf = spawn('xperf', ['-i', trace, '-a', 'tracestats'], { windowsHide: true });
  xperf.stderr.resume();
  const exit = new Promise<number | null>(resolve => xperf.once('close', resolve));
  let text = '';
  for await (const chunk of xperf.stdout) { text += String(chunk); }

  return { exit: await exit, stats: parseTraceStats(text) };
}

/** The command line analyzes a probe capture only with a non-empty list of the markers that capture must hold. */
export function cliOptionsUsable(options: { readonly expectedMarkers?: unknown }): boolean {
  return Array.isArray(options.expectedMarkers) && options.expectedMarkers.length > 0 && options.expectedMarkers.every(name => typeof name === 'string' && name !== '');
}

async function main(): Promise<void> {
  const [trace, rootPid, optionsPath, reportPath] = process.argv.slice(2);
  if (trace === undefined || rootPid === undefined || optionsPath === undefined || reportPath === undefined || process.argv.length !== 6) {
    throw new Error(`${scriptName}: usage: ${scriptName}.ts <trace.etl> <rootPid> <options.json> <report.json>`);
  }
  const options = JSON.parse(await fs.readFile(optionsPath, 'utf8')) as Omit<FootprintOptions, 'rootPid'>;
  // Without the markers a capture must hold, a partial capture would pass as complete.
  if (!cliOptionsUsable(options)) { throw new Error(`${scriptName}: ${optionsPath} names no expectedMarkers.`); }
  const analyzer = new FootprintAnalyzer({ ...options, rootPid: Number(rootPid) });
  const xperf = spawn('xperf', ['-i', trace, '-a', 'dumper', '-provider', processProvider, fileProvider], { windowsHide: true });
  xperf.stderr.resume();
  const exit = new Promise<number | null>(resolve => xperf.once('close', resolve));
  for await (const line of readline.createInterface({ input: xperf.stdout, crlfDelay: Infinity })) { analyzer.feed(line); }
  const xperfExit = await exit;
  const statistics = await traceStats(trace);
  const loss = { exit: statistics.exit, lostBuffers: statistics.stats?.lostBuffers ?? null, lostEvents: statistics.stats?.lostEvents ?? null };
  const result = { trace, xperfExit, loss, ...analyzer.result() };
  await fs.writeFile(reportPath, JSON.stringify(result, null, 2) + '\n', { flag: 'wx' });
  process.stdout.write(JSON.stringify({ report: reportPath, xperfExit, loss, rootSeen: result.rootSeen, counters: result.counters,
    markers: result.markers.length, annotations: result.annotations.length, entries: result.entries.length, truncated: result.truncated, images: result.images }) + '\n');
  if (analysisFailed(result, xperfExit, statistics)) { process.exitCode = 1; }
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) { await main(); }
