/**
 * Runs named tests and proves that each of them ran. `node --test` alone passes when a named file does not exist beside
 * one that does, and when a name pattern matches no test.
 *
 *   node runtime/test/support/run-named-tests.ts <test file> <test name> [<test file> <test name> ...]
 *
 * A name is the full name of one test, without the names of its suites. Name a subtest that another test registers while it
 * runs together with that test. Node then runs every subtest of that test, and the run fails when any of them fails. The exit
 * code is 0 when every named test ran and passed, 1 when they all ran and a run failed, 2 for wrong arguments, and 3 when a
 * file does not exist or nothing shows that a named test ran in its own file. The runner's readable output goes to stderr, and
 * the result of each named test to stdout.
 */
import { spawn } from 'node:child_process';
import { realpathSync, statSync } from 'node:fs';
import path from 'node:path';

import { childEnd } from './child-end.ts';
import type { FinishedTest } from './test-event-reporter.ts';

const exitCodes = { passed: 0, failed: 1, usage: 2, notRun: 3 } as const;
const unproven = 'was cancelled or failed in its setup, so nothing shows that it ran';
const reporter = new URL('./test-event-reporter.ts', import.meta.url).href;

/**
 * Groups the names by the real path of their file, so that two spellings of a path give one run and Node gets the spelling of
 * the disk. A file that does not exist keeps the given path. Returns null when the arguments are not pairs of a file and a name.
 */
function namesByFile(args: readonly string[]): ReadonlyMap<string, readonly string[]> | null {
  if (args.length === 0 || args.length % 2 !== 0 || args.includes('')) { return null; }
  const files = new Map<string, string[]>();
  for (let index = 0; index < args.length; index += 2) {
    const file = realPathOf(args[index]!) ?? path.resolve(args[index]!);
    files.set(file, [...files.get(file) ?? [], args[index + 1]!]);
  }
  return files;
}

/** The path by which Windows and Node name a file, or null when there is no such file. */
function realPathOf(location: string): string | null {
  try {
    const realPath = realpathSync.native(location);

    return statSync(realPath).isFile() ? realPath : null;
  }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') { return null; }
    throw error;
  }
}

/** A pattern that matches exactly the name. Its anchors also keep Node from reading a name that starts with a slash as /.../. */
function patternFor(name: string): string {
  return `^${name.replace(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`)}$`;
}

interface FileRun { readonly succeeded: boolean; readonly finished: readonly FinishedTest[] }

/**
 * Runs one file by itself and returns the tests that it declares. Node also reports the tests that an imported file declares,
 * and they cannot stand in for a named one. A file can disappear while an earlier one runs, and it then declares no test.
 */
async function runFile(file: string, names: readonly string[]): Promise<FileRun> {
  if (realPathOf(file) === null) { return { succeeded: false, finished: [] }; }
  // Node refuses to run tests from within a test run that this variable announces.
  const { NODE_TEST_CONTEXT: _, ...environment } = process.env;
  const child = spawn(process.execPath, ['--test', '--test-reporter=spec', '--test-reporter-destination=stderr',
    `--test-reporter=${reporter}`, '--test-reporter-destination=stdout', ...names.map(name => `--test-name-pattern=${patternFor(name)}`), literalPath(file)],
  { env: environment, stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true });
  const ended = childEnd(child);
  let output = '';
  child.stdout.setEncoding('utf8');
  for await (const chunk of child.stdout) { output += chunk; }
  const end = await ended;
  if ('launchFailure' in end) { throw end.launchFailure; }

  const finished = output.split('\n').filter(line => line !== '').map(line => JSON.parse(line) as FinishedTest);

  return { succeeded: end.code === 0, finished: finished.filter(test => test.file !== undefined && path.relative(file, test.file) === '') };
}

/**
 * Node takes a path for a pattern, so each character that can open a special part of a pattern becomes a set that holds it. Node
 * expands braces before it reads sets, so the set for an opening brace cannot contain one and spans the characters around it.
 */
function literalPath(file: string): string {
  return file.replace(/[[({]/g, character => character === '{' ? '[z-|]' : `[${character}]`);
}

/** What the run proves about one name. Every test of that name in the file has to have run. */
function resultOf(name: string, run: FileRun): 'passed' | 'failed' | 'did not run' | 'is marked as skipped or to do' | typeof unproven {
  const matches = run.finished.filter(test => test.name === name);
  if (matches.length === 0) { return 'did not run'; }
  if (matches.some(test => test.outcome === 'marked')) { return 'is marked as skipped or to do'; }
  if (matches.some(test => test.outcome === 'blocked')) { return unproven; }

  return matches.every(test => test.outcome === 'passed') ? 'passed' : 'failed';
}

async function main(args: readonly string[]): Promise<number> {
  const files = namesByFile(args);
  if (files === null) {
    console.error('usage: node run-named-tests.ts <test file> <test name> [<test file> <test name> ...]');
    return exitCodes.usage;
  }
  const missing = [...files.keys()].filter(file => realPathOf(file) === null);
  if (missing.length > 0) {
    for (const file of missing) { console.log(`NOT RUN: the test file ${file} does not exist, so no test was started`); }
    return exitCodes.notRun;
  }
  let code: number = exitCodes.passed;
  for (const [file, names] of files) {
    const run = await runFile(file, names);
    if (!run.succeeded) { code = Math.max(code, exitCodes.failed); }
    for (const name of names) {
      const result = resultOf(name, run);
      const proven = result === 'passed' || result === 'failed';
      console.log(`${proven ? result.toUpperCase() : 'NOT RUN'}: ${JSON.stringify(name)} in ${file}${proven ? '' : ` ${result}`}`);
      if (result !== 'passed') { code = Math.max(code, proven ? exitCodes.failed : exitCodes.notRun); }
    }
  }
  return code;
}

process.exitCode = await main(process.argv.slice(2));
