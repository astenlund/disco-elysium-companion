import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, promises as fs, realpathSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { withoutHome } from '../../src/native-helper.ts';

export interface ContainedEnvironment {
  readonly scratch: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly remove: () => Promise<void>;
}

/** The variables through which pwsh, and other children, locate their profile and temporary data. */
const profileVariables = ['USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP', 'TMPDIR'] as const;
/** Names the shared scratch folder of a test process to its descendants, which use that folder instead of creating their own. */
const sharedScratchVariable = 'COMPANION_TEST_PROFILE';
const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
let processScratch: string | null = null;

function profileEnvironment(source: NodeJS.ProcessEnv, scratch: string): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = { ...withoutHome(source) };
  for (const name of profileVariables) {
    environment[name] = scratch;
  }

  return environment;
}

async function makeScratch(scratchParent: string, prefix: string): Promise<string> {
  await fs.mkdir(scratchParent, { recursive: true });

  return fs.mkdtemp(path.join(scratchParent, prefix));
}

function assertContained(scratch: string, scratchParent: string, root: string): void {
  assert.equal(path.dirname(scratch), scratchParent);
  assert.ok(realpathSync(scratch).startsWith(realpathSync(root) + path.sep));
}

/** Gives a test child a repository-local profile, so pwsh writes no profile or temporary data outside the repository. */
export async function containedEnvironment(root: string, prefix: string): Promise<ContainedEnvironment> {
  const scratchParent = path.join(root, '.tmp');
  const scratch = await makeScratch(scratchParent, prefix);
  const remove = async (): Promise<void> => {
    assertContained(scratch, scratchParent, root);
    await fs.rm(scratch, { recursive: true, force: true });
  };

  return { scratch, environment: profileEnvironment(process.env, scratch), remove };
}

/**
 * The scratch profile this test process shares among its children. A descendant of a test process uses the folder it inherits,
 * which its owner removes; otherwise the folder is created on first use and removed when this process exits, so a child that is
 * killed leaves no folder of its own.
 */
function sharedScratch(): string {
  if (processScratch !== null) { return processScratch; }
  const scratchParent = path.join(repository, '.tmp');
  const inherited = process.env[sharedScratchVariable];
  if (inherited !== undefined && path.dirname(path.resolve(inherited)) === scratchParent && existsSync(inherited)) {
    processScratch = path.resolve(inherited);

    return processScratch;
  }
  mkdirSync(scratchParent, { recursive: true });
  const scratch = mkdtempSync(path.join(scratchParent, `test-profile-${process.pid}-`));
  processScratch = scratch;
  process.once('exit', () => {
    assertContained(scratch, scratchParent, repository);
    rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  return scratch;
}

/**
 * The environment every child of this test process gets: the inherited one, without HOME, with the profile variables pointed at
 * a repository-local scratch folder that is removed when the process exits.
 */
export function testChildEnvironment(): NodeJS.ProcessEnv {
  const scratch = sharedScratch();

  return { ...profileEnvironment(process.env, scratch), [sharedScratchVariable]: scratch };
}

/**
 * Points this test process's own profile variables at the shared scratch folder, for a test file whose PowerShell children are
 * started by production code that takes no environment, such as `runCli`. Call it once at the top of such a file, before any test.
 */
export function containProcessProfile(): void {
  const scratch = sharedScratch();
  for (const name of profileVariables) {
    process.env[name] = scratch;
  }
  process.env[sharedScratchVariable] = scratch;
}
