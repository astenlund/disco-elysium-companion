import assert from 'node:assert/strict';
import { test } from 'node:test';

import { analysisFailed, cliOptionsUsable, FootprintAnalyzer, parseTraceStats, type FootprintEntry } from './trace-footprint.ts';

// Column layouts as this machine's xperf dumper prints them (2026-11-16 trace header).
const header = [
  'BeginHeader',
  'P-Start, TimeStamp, Process Name ( PID), ParentPID, SessionID, UniqueKey, DirectoryTableBase, Flags, UserSid, Command Line, Package Full Name, Package Relative Application Id',
  'FileIoCreate, TimeStamp, Process Name ( PID), ThreadID, LoggingProcessName ( PID), LoggingThreadID, CPU, IrpPtr, FileObject, Options, Attributes, ShareAccess, FileName, ParsedOptions, ParsedAttributes, ParsedShareAccess',
  'FileIoClose, TimeStamp, Process Name ( PID), ThreadID, LoggingProcessName ( PID), LoggingThreadID, CPU, IrpPtr, FileObject, FileName',
  'FileIoRead, TimeStamp, Process Name ( PID), ThreadID, LoggingProcessName ( PID), LoggingThreadID, CPU, IrpPtr, FileObject, ByteOffset, Size, Flags, ExtraFlags, Priority, FileName, ParsedFlags',
  'FileIoWrite, TimeStamp, Process Name ( PID), ThreadID, LoggingProcessName ( PID), LoggingThreadID, CPU, IrpPtr, FileObject, ByteOffset, Size, Flags, ExtraFlags, Priority, FileName, ParsedFlags',
  'FileIoSetInfo, TimeStamp, Process Name ( PID), ThreadID, LoggingProcessName ( PID), LoggingThreadID, CPU, IrpPtr, FileObject, ExtraInfo, InfoClass, FileName',
  'FileIoDirEnum, TimeStamp, Process Name ( PID), ThreadID, LoggingProcessName ( PID), LoggingThreadID, CPU, IrpPtr, FileObject, FileIndex, Size, InfoClass, FileName, FileName',
  'FileIoOpEnd, TimeStamp, Process Name ( PID), ThreadID, LoggingProcessName ( PID), LoggingThreadID, CPU, IrpPtr, FileObject, ElapsedTime, Status, ExtraInfo, Type, FileName',
  'FileIoFlush, TimeStamp, Process Name ( PID), ThreadID, LoggingProcessName ( PID), LoggingThreadID, CPU, IrpPtr, FileObject, FileName',
  'FileIoQueryInfo, TimeStamp, Process Name ( PID), ThreadID, LoggingProcessName ( PID), LoggingThreadID, CPU, IrpPtr, FileObject, ExtraInfo, InfoClass, FileName',
  'FileIoFSCTL, TimeStamp, Process Name ( PID), ThreadID, LoggingProcessName ( PID), LoggingThreadID, CPU, IrpPtr, FileObject, ExtraInfo, InfoClass, FileName',
  'FileIoDirNotify, TimeStamp, Process Name ( PID), ThreadID, LoggingProcessName ( PID), LoggingThreadID, CPU, IrpPtr, FileObject, FileIndex, Size, InfoClass, FileName, FileName',
  'FileIoCleanup, TimeStamp, Process Name ( PID), ThreadID, LoggingProcessName ( PID), LoggingThreadID, CPU, IrpPtr, FileObject, FileName',
  'FileIoQuerySecurity, TimeStamp, Process Name ( PID), ThreadID, LoggingProcessName ( PID), LoggingThreadID, CPU, IrpPtr, FileObject, ExtraInfo, InfoClass, FileName',
  'FileIoQueryEA, TimeStamp, Process Name ( PID), ThreadID, LoggingProcessName ( PID), LoggingThreadID, CPU, IrpPtr, FileObject, ExtraInfo, InfoClass, FileName',
  'FileIoRename, TimeStamp, Process Name ( PID), ThreadID, LoggingProcessName ( PID), LoggingThreadID, CPU, IrpPtr, FileObject, ExtraInfo, InfoClass, FileName',
  'FileNameCreate, TimeStamp, FileObject, FileName, NT FileName',
  'FileNameDelete, TimeStamp, FileObject, FileName, NT FileName',
  'EndHeader',
];
const root = 'C:/fixture';
const markers = 'C:/fixture/markers';

function analyzer(): FootprintAnalyzer {
  const result = new FootprintAnalyzer({ rootPid: 100, providerImage: 'claude.exe', markerPrefix: markers, annotationPrefix: 'C:/fixture/annotations', areas: [
    { name: 'markers', prefix: markers }, { name: 'memory', prefix: `${root}/memory` }, { name: 'state', prefix: `${root}/state` },
  ], categories: [
    { name: 'staging', prefix: `${root}/memory/notes.md.tmp.` }, { name: 'target', prefix: `${root}/memory/notes.md`, exact: true },
    { name: 'transcript', prefix: 'C:/profile/.claude/projects' },
  ] });
  for (const line of header) { result.feed(line); }

  return result;
}

const proc = (image: string, pid: number) => `${image} (${String(pid).padStart(5)})`;
const start = (image: string, pid: number, parent: number) => `P-Start, 1, ${proc(image, pid)}, ${parent}, 1, 0x0, 0x0, 0, S-1, ${image} --flag, , `;
const create = (image: string, pid: number, object: string, options: string, name: string, irp = '0xirp') =>
  `FileIoCreate, 2, ${proc(image, pid)}, 1, ${proc(image, pid)}, 1, 0, ${irp}, ${object}, ${options}, 0x00000000, 0x00000007, "${name}", 24, , FILE_SHARE_READ`;
const read = (image: string, pid: number, object: string, name: string, irp = '0xread') =>
  `FileIoRead, 3, ${proc(image, pid)}, 1, ${proc(image, pid)}, 1, 0, ${irp}, ${object}, 0x0, 0x10, 0x0, 0x0, NotSet, "${name}", `;
const write = (image: string, pid: number, object: string, name: string) =>
  `FileIoWrite, 3, ${proc(image, pid)}, 1, ${proc(image, pid)}, 1, 0, 0xwrite, ${object}, 0x0, 0x10, 0x0, 0x0, NotSet, "${name}", `;
const setInfo = (image: string, pid: number, object: string, infoClass: string, name: string) =>
  `FileIoSetInfo, 4, ${proc(image, pid)}, 1, ${proc(image, pid)}, 1, 0, 0xset, ${object}, 0x0, ${infoClass}, "${name}"`;
const close = (image: string, pid: number, object: string) => `FileIoClose, 5, ${proc(image, pid)}, 1, ${proc(image, pid)}, 1, 0, 0xclose, ${object}, ""`;
const ofKind = (entries: readonly FootprintEntry[], kind: string) => entries.filter(entry => entry.kind === kind);
const memoryFile = 'C:\\fixture\\memory\\notes.md';

test('attributes the root, its descendants and nothing else', () => {
  // Arrange
  const subject = analyzer();
  for (const line of [start('node.exe', 100, 1), start('claude.exe', 200, 100), start('rg.exe', 300, 200), start('other.exe', 400, 1),
    read('claude.exe', 200, '0xa', memoryFile), read('rg.exe', 300, '0xb', 'C:\\fixture\\state\\current.json'), read('other.exe', 400, '0xc', memoryFile)]) {
    subject.feed(line);
  }

  // Act
  const result = subject.result();

  // Assert
  assert.equal(result.rootSeen, true);
  assert.deepEqual(ofKind(result.entries, 'read').map(entry => [entry.role, entry.image, entry.area]), [['provider', 'claude.exe', 'memory'], ['provider', 'rg.exe', 'state']]);
  assert.deepEqual(result.images, { 'node.exe': 1, 'claude.exe': 1, 'rg.exe': 1 });
});

test('separates the provider image and its descendants from the harness and the harness\'s other children', () => {
  // Arrange
  const subject = analyzer();
  for (const line of [start('node.exe', 100, 1), start('git.exe', 300, 100), start('claude.exe', 200, 100), start('git.exe', 400, 200),
    read('node.exe', 100, '0xa', memoryFile), read('git.exe', 300, '0xb', memoryFile), read('claude.exe', 200, '0xc', memoryFile), read('git.exe', 400, '0xd', memoryFile)]) {
    subject.feed(line);
  }

  // Act
  const reads = ofKind(subject.result().entries, 'read');

  // Assert
  assert.deepEqual(reads.map(entry => [entry.role, entry.image, entry.pids]),
    [['harness', 'node.exe', [100]], ['harnessChild', 'git.exe', [300]], ['provider', 'claude.exe', [200]], ['provider', 'git.exe', [400]]]);
});

test('records each traced process with its parent and the interval it started in, and no process outside the tree', () => {
  // Arrange
  const subject = analyzer();
  for (const line of [start('node.exe', 100, 1), start('claude.exe', 200, 100), start('other.exe', 400, 1),
    create('node.exe', 100, '0xm', '0x02000000', 'C:\\fixture\\markers\\write.hook'), start('git.exe', 300, 200)]) {
    subject.feed(line);
  }

  // Act
  const processes = subject.result().processes ?? [];
  const hook = subject.result().markers.find(marker => marker.name === 'write.hook')!;

  // Assert
  assert.deepEqual(processes.map(process => [process.pid, process.parent, process.image, process.startInterval]),
    [[100, 1, 'node.exe', 'beforeFirstMarker'], [200, 100, 'claude.exe', 'beforeFirstMarker'], [300, 200, 'git.exe', 'write.hook']]);
  assert.ok(processes.find(process => process.pid === 200)!.startSequence < hook.sequence);
  assert.ok(processes.find(process => process.pid === 300)!.startSequence > hook.sequence);
});

test('harness marker creates open named intervals for later operations', () => {
  // Arrange
  const subject = analyzer();
  for (const line of [start('node.exe', 100, 1), start('claude.exe', 200, 100),
    read('claude.exe', 200, '0xa', memoryFile),
    create('node.exe', 100, '0xm', '0x02000000', 'C:\\fixture\\markers\\read.start'),
    create('claude.exe', 200, '0xn', '0x02000000', 'C:\\fixture\\markers\\forged.start'),
    read('claude.exe', 200, '0xa', memoryFile)]) {
    subject.feed(line);
  }

  // Act
  const result = subject.result();

  // Assert
  assert.deepEqual(result.markers.map(marker => marker.name), ['read.start']);
  assert.deepEqual(ofKind(result.entries, 'read').map(entry => entry.interval), ['beforeFirstMarker', 'read.start']);
});

test('classifies open, create, directory and reparse options and records completion status', () => {
  // Arrange
  const subject = analyzer();
  for (const line of [start('node.exe', 100, 1), start('claude.exe', 200, 100),
    create('claude.exe', 200, '0xa', '0x01200001', 'C:\\fixture\\memory', '0xi1'),
    create('claude.exe', 200, '0xb', '0x05000000', memoryFile, '0xi2'),
    'FileIoOpEnd, 6, System (    4), 0, System (    4), 1, 0, 0xi2, 0xb, 15, 0xc0000022, 0x0, FileIoCreate, ""']) {
    subject.feed(line);
  }

  // Act
  const entries = subject.result().entries;

  // Assert
  assert.deepEqual(entries.map(entry => [entry.kind, entry.detail]), [['open', 'disposition=1 directory openReparsePoint'], ['open', 'disposition=5 outcome=failed']]);
  assert.deepEqual(entries[1]!.statuses, ['0xc0000022']);
});

test('leaves a create unresolved when the next completion on its IRP belongs to another operation, which keeps its own status', () => {
  // Arrange
  const subject = analyzer();
  for (const line of [start('node.exe', 100, 1), start('claude.exe', 200, 100),
    create('claude.exe', 200, '0xb', '0x03000020', memoryFile, '0xi1'), write('claude.exe', 200, '0xb', memoryFile).replace('0xwrite', '0xi1'),
    `FileIoOpEnd, 7, ${proc('claude.exe', 200)}, 0, ${proc('claude.exe', 200)}, 1, 0, 0xi1, 0xb, 15, 0x00000000, 0x0000000000000615, FileIoWrite, ""`]) {
    subject.feed(line);
  }

  // Act
  const entries = subject.result().entries;

  // Assert
  assert.deepEqual(entries.map(entry => [entry.kind, entry.detail, entry.statuses]), [['create', 'disposition=3 outcome=unresolved', []], ['write', '', ['0x00000000']]]);
});

test('retires a pending create as unresolved when a later request reuses its IRP, and never resolves it from that request\'s completion', () => {
  // Arrange
  const subject = analyzer();
  const end = (object: string, information: string) => `FileIoOpEnd, 6, ${proc('claude.exe', 200)}, 0, ${proc('claude.exe', 200)}, 1, 0, 0xi1, ${object}, 15, 0x00000000, ${information}, FileIoCreate, ""`;
  const other = 'C:\\fixture\\memory\\other.md';
  for (const line of [start('node.exe', 100, 1), start('claude.exe', 200, 100),
    create('claude.exe', 200, '0xb', '0x03000020', memoryFile, '0xi1'), create('claude.exe', 200, '0xc', '0x03000020', other, '0xi1'), end('0xc', '0x0000000000000002'),
    create('claude.exe', 200, '0xd', '0x03000020', memoryFile, '0xi1'), create('claude.exe', 200, '0xe', '0x01000000', other, '0xi1'), end('0xe', '0x0000000000000001')]) {
    subject.feed(line);
  }

  // Act
  const entries = subject.result().entries.filter(entry => entry.kind === 'create' || entry.kind === 'open');

  // Assert
  assert.deepEqual(entries.map(entry => [entry.path, entry.kind, entry.detail, entry.count, entry.statuses]), [
    [memoryFile, 'create', 'disposition=3 outcome=unresolved', 2, []], [other, 'create', 'disposition=3 outcome=created', 1, ['0x00000000']],
    [other, 'open', 'disposition=1', 1, ['0x00000000']]]);
});

test('classifies a create-capable request by its completion: opened, created, overwritten or unresolved', () => {
  // Arrange
  const subject = analyzer();
  const end = (irp: string, object: string, status: string, information: string) =>
    `FileIoOpEnd, 6, ${proc('claude.exe', 200)}, 0, ${proc('claude.exe', 200)}, 1, 0, ${irp}, ${object}, 15, ${status}, ${information}, FileIoCreate, ""`;
  for (const line of [start('node.exe', 100, 1), start('claude.exe', 200, 100),
    create('claude.exe', 200, '0xb', '0x03000020', memoryFile, '0xi1'), end('0xi1', '0xb', '0x00000000', '0x0000000000000002'),
    create('claude.exe', 200, '0xc', '0x03000020', memoryFile, '0xi2'), end('0xi2', '0xc', '0x00000000', '0x0000000000000001'),
    create('claude.exe', 200, '0xd', '0x05000020', memoryFile, '0xi3'), end('0xi3', '0xd', '0x00000000', '0x0000000000000003'),
    create('claude.exe', 200, '0xe', '0x02000020', memoryFile, '0xi4')]) {
    subject.feed(line);
  }

  // Act
  const entries = subject.result().entries;

  // Assert
  assert.deepEqual(entries.map(entry => [entry.kind, entry.detail, entry.statuses]), [
    ['create', 'disposition=3 outcome=created', ['0x00000000']], ['open', 'disposition=3 outcome=opened', ['0x00000000']],
    ['create', 'disposition=5 outcome=overwritten', ['0x00000000']], ['create', 'disposition=2 outcome=unresolved', []]]);
});

test('counts named and numbered write info classes and ignores the others', () => {
  // Arrange
  const subject = analyzer();
  for (const line of [start('node.exe', 100, 1), start('claude.exe', 200, 100),
    setInfo('claude.exe', 200, '0xa', 'FileEndOfFileInformation', memoryFile), setInfo('claude.exe', 200, '0xa', '10', memoryFile),
    setInfo('claude.exe', 200, '0xa', 'FilePositionInformation', memoryFile)]) {
    subject.feed(line);
  }

  // Act
  const entries = ofKind(subject.result().entries, 'setInfo');

  // Assert
  assert.deepEqual(entries.map(entry => entry.detail), ['class=FileEndOfFileInformation', 'class=10']);
});

test('attributes System writes as the lazy writer through a file object remembered from a tree process, and stops once that object is closed', () => {
  // Arrange
  const subject = analyzer();
  for (const line of [start('node.exe', 100, 1), start('claude.exe', 200, 100),
    create('claude.exe', 200, '0xa', '0x01000000', memoryFile), write('System', 4, '0xa', memoryFile), close('claude.exe', 200, '0xa'),
    write('System', 4, '0xa', memoryFile)]) {
    subject.feed(line);
  }

  // Act
  const writes = ofKind(subject.result().entries, 'write');

  // Assert
  assert.equal(writes.length, 1);
  assert.equal(writes[0]!.role, 'lazyWriter');
  assert.equal(writes[0]!.count, 1);
});

test('records a directory enumeration under the enumerated directory with its pattern', () => {
  // Arrange
  const subject = analyzer();
  for (const line of [start('node.exe', 100, 1), start('claude.exe', 200, 100), start('rg.exe', 300, 200),
    create('rg.exe', 300, '0xd', '0x01000001', 'C:\\fixture\\memory\\tree'),
    'FileIoDirEnum, 7, rg.exe (  300), 1, rg.exe (  300), 1, 0, 0xe, 0xd, 0x0, 0x100, InfoClass(0x0000004f), "*", "C:\\fixture\\memory\\tree"']) {
    subject.feed(line);
  }

  // Act
  const enumerations = ofKind(subject.result().entries, 'enumerate');

  // Assert
  assert.deepEqual(enumerations.map(entry => [entry.path, entry.detail, entry.area]), [['C:\\fixture\\memory\\tree', 'pattern=*', 'memory']]);
});

test('does not attribute a System event whose named path differs from the object a tree process opened', () => {
  // Arrange
  const subject = analyzer();
  for (const line of [start('node.exe', 100, 1), start('claude.exe', 200, 100),
    create('claude.exe', 200, '0xa', '0x01000000', memoryFile), write('System', 4, '0xa', 'C:\\browser\\cache\\entry')]) {
    subject.feed(line);
  }

  // Act
  const writes = ofKind(subject.result().entries, 'write');

  // Assert
  assert.deepEqual(writes, []);
});

test('forgets a file object address once a process outside the tree creates on it', () => {
  // Arrange
  const subject = analyzer();
  for (const line of [start('node.exe', 100, 1), start('claude.exe', 200, 100), start('other.exe', 400, 1),
    create('claude.exe', 200, '0xa', '0x01000000', memoryFile), create('other.exe', 400, '0xa', '0x01000000', memoryFile),
    write('System', 4, '0xa', memoryFile)]) {
    subject.feed(line);
  }

  // Act
  const writes = ofKind(subject.result().entries, 'write');

  // Assert
  assert.deepEqual(writes, []);
});

test('records flush, query-information and file-system control events of the tree', () => {
  // Arrange
  const subject = analyzer();
  for (const line of [start('node.exe', 100, 1), start('claude.exe', 200, 100),
    `FileIoFlush, 8, ${proc('claude.exe', 200)}, 1, ${proc('claude.exe', 200)}, 1, 0, 0xf, 0xa, "${memoryFile}"`,
    `FileIoQueryInfo, 8, ${proc('claude.exe', 200)}, 1, ${proc('claude.exe', 200)}, 1, 0, 0xq, 0xa, 0x0, FileStandardInformation, "${memoryFile}"`,
    `FileIoFSCTL, 8, ${proc('claude.exe', 200)}, 1, ${proc('claude.exe', 200)}, 1, 0, 0xc, 0xa, 0x0, 0x000900a8, "${memoryFile}"`]) {
    subject.feed(line);
  }

  // Act
  const entries = subject.result().entries;

  // Assert
  assert.deepEqual(entries.map(entry => [entry.kind, entry.detail]), [['flush', ''], ['queryInfo', 'class=FileStandardInformation'], ['fsControl', 'class=0x000900a8']]);
});

test('records cleanup, close, query-security and query-EA events of the tree', () => {
  // Arrange
  const subject = analyzer();
  const event = (name: string, extra: string) => `${name}, 8, ${proc('claude.exe', 200)}, 1, ${proc('claude.exe', 200)}, 1, 0, 0xe, 0xa, ${extra}"${memoryFile}"`;
  for (const line of [start('node.exe', 100, 1), start('claude.exe', 200, 100), create('claude.exe', 200, '0xa', '0x01000000', memoryFile),
    event('FileIoQuerySecurity', '0x0, 0x00000004, '), event('FileIoQueryEA', '0x0, 0x00000000, '), event('FileIoCleanup', ''), event('FileIoClose', '')]) {
    subject.feed(line);
  }

  // Act
  const kinds = subject.result().entries.map(entry => entry.kind);

  // Assert
  assert.deepEqual(kinds, ['open', 'querySecurity', 'queryEA', 'cleanup', 'close']);
});

test('records the destination of a tree rename from the file-name records that share its file key', () => {
  // Arrange
  const subject = analyzer();
  const staging = 'C:\\fixture\\memory\\notes.md.tmp.29152.abc';
  for (const line of [start('node.exe', 100, 1), start('claude.exe', 200, 100),
    `FileIoRename, 8, ${proc('claude.exe', 200)}, 1, ${proc('claude.exe', 200)}, 1, 0, 0xr, 0xa, 0x0, FileRenameInformation, "${staging}"`,
    `FileNameDelete, 9, 0xkey, "${staging}", "\\Device\\HarddiskVolume3\\x"`,
    `FileNameCreate, 9, 0xkey, "${memoryFile}", "\\Device\\HarddiskVolume3\\y"`,
    `FileNameCreate, 9, 0xother, "C:\\fixture\\memory\\unrelated.md", "\\Device\\HarddiskVolume3\\z"`]) {
    subject.feed(line);
  }

  // Act
  const entries = subject.result().entries.filter(entry => entry.kind === 'rename' || entry.kind === 'renameTarget');

  // Assert
  assert.deepEqual(entries.map(entry => [entry.kind, entry.path, entry.detail, entry.category, entry.role]),
    [['rename', staging, '', 'staging', 'provider'], ['renameTarget', memoryFile, `from=${staging}`, 'target', 'provider']]);
});

test('retires a failed rename so another process\'s later rename of the same source records no provider destination', () => {
  // Arrange
  const subject = analyzer();
  const staging = 'C:\\fixture\\memory\\notes.md.tmp.29152.abc';
  for (const line of [start('node.exe', 100, 1), start('claude.exe', 200, 100), start('other.exe', 400, 1),
    `FileIoRename, 8, ${proc('claude.exe', 200)}, 1, ${proc('claude.exe', 200)}, 1, 0, 0xr, 0xa, 0x0, FileRenameInformation, "${staging}"`,
    `FileIoOpEnd, 9, ${proc('claude.exe', 200)}, 0, ${proc('claude.exe', 200)}, 1, 0, 0xr, 0xa, 15, 0xc0000022, 0x0, FileIoRename, ""`,
    `FileIoRename, 10, ${proc('other.exe', 400)}, 1, ${proc('other.exe', 400)}, 1, 0, 0xs, 0xz, 0x0, FileRenameInformation, "${staging}"`,
    `FileNameDelete, 11, 0xkey, "${staging}", "\\Device\\HarddiskVolume3\\x"`,
    `FileNameCreate, 11, 0xkey, "C:\\fixture\\memory\\elsewhere.md", "\\Device\\HarddiskVolume3\\y"`]) {
    subject.feed(line);
  }

  // Act
  const entries = subject.result().entries.filter(entry => entry.kind === 'rename' || entry.kind === 'renameTarget');

  // Assert
  assert.deepEqual(entries.map(entry => [entry.kind, entry.path, entry.statuses]), [['rename', staging, ['0xc0000022']]]);
});

test('records a directory change watch under the watched directory', () => {
  // Arrange
  const subject = analyzer();
  for (const line of [start('node.exe', 100, 1), start('claude.exe', 200, 100),
    create('claude.exe', 200, '0xd', '0x01000001', 'C:\\profile\\.claude'),
    `FileIoDirNotify, 9, ${proc('claude.exe', 200)}, 1, ${proc('claude.exe', 200)}, 1, 0, 0xn, 0xd, 0x0, 0x100, InfoClass(0x00000000), "", "C:\\profile\\.claude"`]) {
    subject.feed(line);
  }

  // Act
  const watches = ofKind(subject.result().entries, 'watch');

  // Assert
  assert.deepEqual(watches.map(entry => entry.path), ['C:\\profile\\.claude']);
});

test('records an annotation file without changing the interval later operations fall in', () => {
  // Arrange
  const subject = analyzer();
  for (const line of [start('node.exe', 100, 1), start('claude.exe', 200, 100),
    create('node.exe', 100, '0xm', '0x02000000', 'C:\\fixture\\markers\\glob.start'),
    create('node.exe', 100, '0xn', '0x02000000', 'C:\\fixture\\annotations\\timeout.late'),
    read('claude.exe', 200, '0xa', memoryFile)]) {
    subject.feed(line);
  }

  // Act
  const result = subject.result();

  // Assert
  assert.deepEqual(result.markers.map(marker => marker.name), ['glob.start']);
  assert.deepEqual(result.annotations.map(annotation => [annotation.name, annotation.interval]), [['timeout.late', 'glob.start']]);
  assert.deepEqual(ofKind(result.entries, 'read').map(entry => entry.interval), ['glob.start']);
});

test('assigns each entry the first matching footprint category, with exact rules matching only the path itself', () => {
  // Arrange
  const subject = analyzer();
  for (const line of [start('node.exe', 100, 1), start('claude.exe', 200, 100),
    read('claude.exe', 200, '0xa', memoryFile), write('claude.exe', 200, '0xb', 'C:\\fixture\\memory\\notes.md.tmp.29152.abc'),
    write('claude.exe', 200, '0xc', 'C:\\fixture\\memory\\notes.md.bak'), write('claude.exe', 200, '0xd', 'C:\\profile\\.claude\\projects\\slug\\s.jsonl')]) {
    subject.feed(line);
  }

  // Act
  const entries = subject.result().entries;

  // Assert
  assert.deepEqual(entries.map(entry => entry.category), ['target', 'staging', 'other', 'transcript']);
});

// The loss statistics of a trace that lost nothing, for analyses whose other conditions are under test.
const noLoss = { exit: 0, stats: { lostBuffers: 0, lostEvents: 0 } };

test('treats a truncated analysis, a failed dumper, a missing root, a missing expected marker, a capture without provider entries and a lossy or unreadable capture as failed', () => {
  // Arrange
  const providerEntry = { role: 'provider' } as FootprintEntry;
  const harnessEntry = { role: 'harness' } as FootprintEntry;
  const complete = { rootSeen: true, truncated: false, missingMarkers: [], entries: [harnessEntry, providerEntry] };

  // Act
  const results = [analysisFailed(complete, 0, noLoss), analysisFailed({ ...complete, truncated: true }, 0, noLoss), analysisFailed(complete, 1, noLoss),
    analysisFailed({ ...complete, rootSeen: false }, 0, noLoss), analysisFailed({ ...complete, entries: [harnessEntry] }, 0, noLoss),
    analysisFailed({ ...complete, missingMarkers: ['read.hook'] }, 0, noLoss), analysisFailed(complete, 0, { exit: 0, stats: { lostBuffers: 2, lostEvents: 0 } }),
    analysisFailed(complete, 0, { exit: 0, stats: { lostBuffers: 0, lostEvents: 5 } }), analysisFailed(complete, 0, { exit: 0, stats: null }), analysisFailed(complete, 0, { exit: 1, stats: noLoss.stats })];

  // Assert
  assert.deepEqual(results, [false, true, true, true, true, true, true, true, true, true]);
});

// The trace-wide totals as `xperf -a tracestats` printed them for a kept 2026-11-21 merged trace.
const traceStatsOutput = ['Number of Processors : 24', 'Clock type           : PerfCounter', 'Total # Lost Buffers : 0', 'Total # Lost Events  : 0', '',
  'Number of Traces     : 1', '', 'Trace name: C:/fixture/merged.etl', '    Log file mode        : Sequential Relogged', '    # Lost Buffers       : 0', '    # Lost Events        : 0'].join('\r\n');

test('reads the trace-wide lost-buffer and lost-event totals, not the per-trace counts', () => {
  // Arrange
  const lossy = traceStatsOutput.replace('Total # Lost Buffers : 0', 'Total # Lost Buffers : 3').replace('Total # Lost Events  : 0', 'Total # Lost Events  : 17');

  // Act
  const results = [parseTraceStats(traceStatsOutput), parseTraceStats(lossy)];

  // Assert
  assert.deepEqual(results, [{ lostBuffers: 0, lostEvents: 0 }, { lostBuffers: 3, lostEvents: 17 }]);
});

test('reads no statistics when a trace-wide total is missing or not a count', () => {
  // Arrange
  const candidates = [traceStatsOutput.replace('Total # Lost Events  : 0', ''), traceStatsOutput.replace('Total # Lost Buffers : 0', 'Total # Lost Buffers : n/a'), ''];

  // Act
  const results = candidates.map(parseTraceStats);

  // Assert
  assert.deepEqual(results, [null, null, null]);
});


test('reports the expected markers a capture lacks, comparing names case-insensitively', () => {
  // Arrange
  const subject = new FootprintAnalyzer({ rootPid: 100, providerImage: 'claude.exe', markerPrefix: markers, areas: [], expectedMarkers: ['Read.start', 'read.hook', 'read.end'] });
  for (const line of [...header, start('node.exe', 100, 1), create('node.exe', 100, '0xm', '0x02000000', `${markers}/read.start`),
    start('claude.exe', 200, 100), read('claude.exe', 200, '0xa', `${root}/memory/notes.md`)]) {
    subject.feed(line);
  }

  // Act
  const result = subject.result();

  // Assert
  assert.deepEqual(result.missingMarkers, ['read.hook', 'read.end']);
  assert.equal(analysisFailed(result, 0, noLoss), true);
});

test('fails an analysis of a capture holding only the harness and its marker, and accepts one with provider file activity', () => {
  // Arrange
  const harnessOnly = analyzer();
  const withProvider = analyzer();
  const harnessLines = [start('node.exe', 100, 1), create('node.exe', 100, '0xm', '0x02000000', `${markers}/read.start`)];
  for (const line of harnessLines) { harnessOnly.feed(line); }
  for (const line of [...harnessLines, start('claude.exe', 200, 100), read('claude.exe', 200, '0xa', `${root}/memory/notes.md`)]) { withProvider.feed(line); }

  // Act
  const harnessResult = harnessOnly.result();
  const providerResult = withProvider.result();

  // Assert
  assert.equal(harnessResult.markers.length, 1);
  assert.equal(analysisFailed(harnessResult, 0, noLoss), true);
  assert.equal(analysisFailed(providerResult, 0, noLoss), false);
});

test('matches a subtree category on the directory itself and below it, never on a sibling sharing its name as a prefix', () => {
  // Arrange
  const analyzer = new FootprintAnalyzer({ rootPid: 1, providerImage: 'claude.exe', markerPrefix: 'C:/markers', areas: [],
    categories: [{ name: 'transcript', prefix: 'C:/profile/.claude/projects', subtree: true }, { name: 'profileOther', prefix: 'C:/profile/.claude', subtree: true }] });

  // Act
  const categories = ['C:/profile/.claude/projects', 'C:/profile/.claude/projects/s.jsonl', 'C:/profile/.claude/projects-backup/r.json', 'C:/profile/.claude-old/r.json',
    'C:/profile/.claude/settings.json'].map(file => analyzer.categorize(file));

  // Assert
  assert.deepEqual(categories, ['transcript', 'transcript', 'profileOther', 'other', 'profileOther']);
});

test('accepts command-line options only with a non-empty list of named expected markers', () => {
  // Arrange
  const candidates = [{}, { expectedMarkers: [] }, { expectedMarkers: [''] }, { expectedMarkers: 'read.start' }, { expectedMarkers: ['read.start', 'read.end'] }];

  // Act
  const usable = candidates.map(cliOptionsUsable);

  // Assert
  assert.deepEqual(usable, [false, false, false, false, true]);
});
