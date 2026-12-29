import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { compiledImageGeneration } from '../../src/compiled-image-release.ts';
import { testChildEnvironment } from './contained-environment.ts';
import { compileTestProgram, testNativeImages } from './native-helper.ts';

const repository = path.resolve(fileURLToPath(new URL('../../../', import.meta.url)));
const cache = path.join(repository, '.tmp', 'stub-adapter');
const programFile = 'fake.exe';

let program: Promise<string> | null = null;

/**
 * The program of the core's stub adapter. It is built from the core module, so the release generation, which covers every
 * source of that module, names the cached copy. A build removes the copies of other generations.
 */
function stubAdapterProgram(): Promise<string> {
  program ??= (async () => {
    const cached = path.join(cache, `${compiledImageGeneration}.exe`);
    if (existsSync(cached)) { return cached; }
    const build = path.join(cache, `build-${process.pid}-${randomBytes(16).toString('hex')}`);
    await fs.mkdir(build, { recursive: true });
    try {
      const output = await compileTestProgram(path.join(repository, 'core', 'native', 'stubadapter', 'program'), build, 'stub-adapter');
      try { await fs.link(output, cached); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') { throw error; } }
    } finally { await fs.rm(build, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
    for (const name of await fs.readdir(cache)) {
      // A copy that another test run still uses stays until a later build.
      if (name.endsWith('.exe') && name !== path.basename(cached)) { await fs.rm(path.join(cache, name), { force: true }).catch(() => undefined); }
    }

    return cached;
  })();

  return program;
}

/** What a save of the stub adapter holds: a digest, whose source the adapter fills in. */
const saveContent = {
  schemaVersion: 2, adapterVersion: 0, game: 'stubgame', generatedAt: '2020-02-01T00:00:00.0000000Z', source: null,
  session: { day: 1, time: '08:00', location: 'harbor', playtimeNote: null },
  character: { level: 1, xp: 5, unspentPoints: 0, money: { amount: 1.25, minorUnits: 125, minorUnitsPerUnit: 100, currency: 'coin' },
    vitals: [{ name: 'health', value: 1 }], skills: [{ name: 'Logic', value: 1, group: 'Mind' }] },
  objectives: [{ id: 'TASK.one', title: 'one', status: 'active', acquired: { day: 1, time: '08:00' }, resolved: null, subobjectives: [] }],
  inventory: { owned: ['coat', 'hat'], equipped: ['hat'], highlights: [] }, extra: { clock: { slept: false }, case: { clues: 1 } },
};

/** Writes one save of the stub adapter. Its age orders it among the saves, and its clue count is what a diff can show. `extra` adds members to the game's own part. */
export async function writeStubSave(root: string, name: string, minutesAgo: number, clues: number, extra: object = {}): Promise<void> {
  const save = path.join(root, 'saves', `s-${name}.zip`);
  const written = new Date(Date.now() - minutesAgo * 60_000);
  await fs.writeFile(save, JSON.stringify({ ...saveContent, extra: { ...saveContent.extra, ...extra, case: { clues } } }));
  await fs.utimes(save, written, written);
}

/** Installs the stub adapter in a companion root, with one save that the game wrote five minutes ago. */
export async function installStubAdapter(root: string): Promise<void> {
  const adapter = path.join(root, 'adapters', 'stub');
  const release = path.join(adapter, 'releases', '2', 'schema-2-native');
  const saves = path.join(root, 'saves');
  await fs.mkdir(release, { recursive: true });
  await fs.mkdir(saves);
  await fs.copyFile(await stubAdapterProgram(), path.join(release, programFile));
  const executable = `{artifactRoot}/${programFile}`;
  await fs.writeFile(path.join(adapter, 'adapter.json'), JSON.stringify({
    game: 'stubgame', adapterVersion: 2, saveDirectory: saves, saveGlob: 's-*.zip', maxSourceBytes: 1_048_576,
    diffExcludePaths: [], ambientExtraPaths: ['/extra/clock'],
    dumpCommand: [executable, 'fake-dump', '{save}', '{dump}'], dumpEntrypointIndex: 0,
    digestCommand: [executable, 'fake-digest', '-DumpPath', '{dump}', '-OutPath', '{digest}', '-AdapterVersion', '{adapterVersion}', '-SourceDomainId', '{sourceDomainId}',
      '-SaveName', '{saveName}', '-SavedAt', '{savedAt}', '-SourceLength', '{sourceLength}', '-SourceSha256', '{sourceSha256}'], digestEntrypointIndex: 0,
    validatorCommand: [executable, 'fake-validate'], validatorEntrypointIndex: 0,
  }));
  await writeStubSave(root, 'a', 5, saveContent.extra.case.clues);
}

/** Runs one command of the core on a companion root, for the arrangement of a test. */
export async function runCore(root: string, command: string, ...args: readonly string[]): Promise<void> {
  const { core } = await testNativeImages();
  try { await promisify(execFile)(core.path, [command, '-CompanionRoot', root, ...args], { cwd: root, env: testChildEnvironment(), windowsHide: true, timeout: 120_000 }); }
  catch (error) { throw new Error(`The core command ${command} failed: ${(error as { stderr?: string }).stderr ?? ''}`, { cause: error }); }
}

/** The security identifier of the user that runs the tests, which is the principal of a runtime on this machine. */
export async function ownPrincipal(): Promise<string> {
  // Git for Windows brings a whoami of its own that knows none of these options.
  const whoami = path.join(process.env['SystemRoot']!, 'System32', 'whoami.exe');
  const { stdout } = await promisify(execFile)(whoami, ['/user', '/fo', 'csv', '/nh'], { windowsHide: true });
  const sid = /S-1-[0-9-]+/.exec(stdout)?.[0];
  if (sid === undefined) { throw new Error('The security identifier of the current user could not be read.'); }

  return sid;
}
