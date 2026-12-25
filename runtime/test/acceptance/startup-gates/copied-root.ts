// The private companion root that the acceptance harnesses in this folder run on: a fresh copy under the repository's .tmp whose
// adapter reads a folder of staged save copies, with consumption handed to the runtime.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { openBackend } from '../../../src/backend/index.ts';
import { testChildEnvironment } from '../../support/contained-environment.ts';
import { testNativeImages } from '../../support/native-helper.ts';
import { runCore } from '../../support/stub-adapter.ts';

const execute = promisify(execFile);
const newline = String.fromCharCode(10);
export const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');

export interface StagedSave { readonly name: string; readonly sha256: string; readonly mtimeMs: number }
export interface WatcherConfig { readonly watcher: { readonly enabled: boolean } }
export interface CopiedRootOptions {
  /** The first part of the output folder's name under .tmp. */
  readonly prefix: string;
  /** The absolute folder of `.ntwtf.zip` save copies, which are only read. The live save folder is refused. */
  readonly saves: string;
  /** How many of the newest save copies the harness stages. */
  readonly saveCount: number;
  /** Project files, by path relative to the root, that the root holds beside the runtime's own; CLAUDE.md is required. */
  readonly projectFiles: Readonly<Record<string, string>>;
}
export interface CopiedRoot {
  readonly output: string;
  readonly root: string;
  readonly saveSource: string;
  readonly configPath: string;
  readonly config: WatcherConfig;
  readonly safetyRecord: string;
  readonly stagedSaves: readonly StagedSave[];
  /** Copies the supplied save at `index` (newest first) into the root, keeping its time or stamping it now so it is newest. */
  stage(index: number, now: boolean): Promise<void>;
  /** Whether each staged copy, and every source save the harness could stage, still has its original content. */
  unchanged(): Promise<{ readonly stagedUnchanged: readonly boolean[]; readonly sourcesUnchanged: boolean }>;
}

const hash = async (location: string): Promise<string> => createHash('sha256').update(await fs.readFile(location)).digest('hex');
const within = (parent: string, child: string): boolean => { const relative = path.relative(parent, child); return relative === '' || !relative.startsWith('..') && !path.isAbsolute(relative); };

export const killTree = (pid: number | undefined): Promise<unknown> => pid === undefined ? Promise.resolve() : execute('taskkill', ['/PID', String(pid), '/T', '/F']).catch(() => undefined);

/** Prepares the root, hands consumption to the runtime and stages the newest supplied save with its own time. */
export async function prepareCopiedRoot(options: CopiedRootOptions): Promise<CopiedRoot> {
  if (!path.isAbsolute(options.saves)) { throw new Error('The folder of save copies must be an absolute path.'); }
  const saveSource = await fs.realpath(options.saves);
  const liveSaves = (JSON.parse(await fs.readFile(path.join(repository, 'adapters', 'disco_elysium', 'adapter.json'), 'utf8')) as { saveDirectory: string }).saveDirectory;
  const liveSavesReal = await fs.realpath(liveSaves).catch(() => path.resolve(liveSaves));
  if (within(liveSavesReal.toLowerCase(), saveSource.toLowerCase())) { throw new Error('The live save folder is refused; supply a folder of copies.'); }
  // Only files the adapter would read as saves are candidates, so a stray newer file in the folder is never staged.
  const candidates = (await Promise.all((await fs.readdir(saveSource, { withFileTypes: true })).filter(entry => entry.isFile() && entry.name.toLowerCase().endsWith('.ntwtf.zip'))
    .map(async entry => ({ name: entry.name, info: await fs.stat(path.join(saveSource, entry.name)) }))))
    .sort((left, right) => right.info.mtimeMs - left.info.mtimeMs).slice(0, options.saveCount);
  if (candidates.length < options.saveCount) { throw new Error(`The save folder needs at least ${options.saveCount} .ntwtf.zip save copies.`); }
  const sourceHashes = await Promise.all(candidates.map(async item => hash(path.join(saveSource, item.name))));

  const output = path.join(repository, '.tmp', `${options.prefix}-${randomBytes(4).toString('hex')}`);
  const root = path.join(output, 'root');
  await fs.mkdir(path.join(root, 'adapters', 'disco_elysium'), { recursive: true });
  const adapterPath = path.join(root, 'adapters', 'disco_elysium', 'adapter.json');
  await fs.copyFile(path.join(repository, 'adapters', 'disco_elysium', 'adapter.json'), adapterPath);
  await execute('go', ['run', '-C', path.join(repository, 'adapters', 'disco_elysium', 'native'), './install', '-CompanionRoot', root], { windowsHide: true });
  const saveDirectory = path.join(root, 'copied-saves');
  await fs.mkdir(saveDirectory);
  const adapter = JSON.parse(await fs.readFile(adapterPath, 'utf8')) as Record<string, unknown>;
  adapter['saveDirectory'] = saveDirectory;
  await fs.writeFile(adapterPath, JSON.stringify(adapter) + newline);
  await fs.mkdir(path.join(root, 'runtime', 'instructions'), { recursive: true });
  const configPath = path.join(root, 'runtime', 'companion.config.json');
  const config = JSON.parse(await fs.readFile(path.join(repository, 'runtime', 'companion.config.json'), 'utf8')) as WatcherConfig;
  assert.equal(config.watcher.enabled, true);
  await fs.writeFile(configPath, JSON.stringify(config) + newline, { flag: 'wx' });
  await fs.copyFile(path.join(repository, 'runtime', 'instructions', 'runtime-mode.md'), path.join(root, 'runtime', 'instructions', 'runtime-mode.md'));
  for (const [name, content] of Object.entries(options.projectFiles)) {
    const target = path.join(root, name);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, content, { flag: 'wx' });
  }
  await runCore(root, 'consumer', '-Owner', 'runtime');
  await runCore(root, 'consumer', '-Owner', 'bridge', '-DeliveryConfirmed');
  const backend = await openBackend({ childEnvironment: testChildEnvironment(), companionRoot: root, nativeImages: await testNativeImages() });
  const handover = await backend.startup({ kind: 'consumer', owner: 'runtime', abandonUndelivered: false });
  assert.equal(handover.consumerResult?.success, true);
  const safetyRecord = path.join(backend.scope.dataRoot, 'state-safety.json');
  await backend.shutdown(true);

  const stagedSaves: StagedSave[] = [];
  const stage = async (index: number, now: boolean): Promise<void> => {
    const source = candidates[index]!;
    const target = path.join(saveDirectory, source.name);
    await fs.copyFile(path.join(saveSource, source.name), target, fs.constants.COPYFILE_EXCL);
    const when = now ? new Date() : source.info.mtime;
    await fs.utimes(target, when, when);
    stagedSaves.push({ name: source.name, sha256: await hash(target), mtimeMs: (await fs.stat(target)).mtimeMs });
  };
  await stage(0, false);

  return { output, root, saveSource, configPath, config, safetyRecord, stagedSaves, stage,
    unchanged: async () => ({
      stagedUnchanged: await Promise.all(stagedSaves.map(async save => {
        const location = path.join(saveDirectory, save.name);
        return (await hash(location)) === save.sha256 && (await fs.stat(location)).mtimeMs === save.mtimeMs;
      })),
      sourcesUnchanged: (await Promise.all(candidates.map(async (item, index) => (await hash(path.join(saveSource, item.name))) === sourceHashes[index]))).every(Boolean),
    }) };
}
