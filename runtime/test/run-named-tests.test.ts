import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { childEnd } from './support/child-end.ts';
import { containedEnvironment } from './support/contained-environment.ts';

const script = fileURLToPath(new URL('./support/run-named-tests.ts', import.meta.url));
const repository = fileURLToPath(new URL('../../', import.meta.url));

const sources = {
  first: `import { describe, it, test } from 'node:test';
    test('/quit (now) ends', () => {});
    test('/quit (now) ends twice', () => { throw new Error('nobody asked for this test'); });
    test('breaks', () => { throw new Error('broken on purpose'); });
    test('waits', { skip: 'not here' }, () => {});
    test('comes later', { todo: true }, () => {});
    describe('a suite', () => { it('is nested', () => {}); });
    describe('one', () => { it('is repeated', () => {}); });
    describe('two', () => { it('is repeated', { skip: true }, () => {}); });`,
  second: `import { test } from 'node:test';
    test('only in the second file', () => {});`,
  importing: `import './second.test.mjs';`,
  '[s]econd': `import { test } from 'node:test';
    test('only in the file with brackets', () => {});`,
  'second{,s}': `import { test } from 'node:test';
    test('only in the file with braces', () => {});`,
  '@(second)': `import { test } from 'node:test';
    test('only in the file with a group', () => {});`,
  hooked: `import { afterEach, before, beforeEach, describe, it } from 'node:test';
    const broken = () => { throw new Error('the hook is broken on purpose'); };
    describe('one', () => { before(broken); it('waits for its suite', () => {}); });
    describe('two', () => { beforeEach(broken); it('waits for its own setup', () => {}); });
    describe('three', () => { afterEach(broken); it('is cleaned up', () => {}); });
    it('cleans up after itself', context => { context.after(broken); });
    it('is aborted', { signal: AbortSignal.abort() }, () => {});
    it('is aborted for a reason', { signal: AbortSignal.abort(new Error('the reason')) }, () => {});`,
  registering: `import { test } from 'node:test';
    test('registers a subtest', async context => { await context.test('is a subtest', () => {}); });`,
  removing: `import { rmSync } from 'node:fs';
    import { test } from 'node:test';
    test('removes the second file', () => { rmSync(new URL('./second.test.mjs', import.meta.url)); });`,
  unloadable: `import { test } from 'node:test';
    test('never declared', () => {});
    throw new Error('does not load');`,
};

/** A name that becomes the path of the file before it. */
const ownPath = Symbol('the path of the file');

interface Result { readonly code: number | null; readonly lines: readonly string[] }

/** Runs the script on test files staged in a folder of this run's own. A first argument of a pair names a staged file and becomes its path. */
async function runNamed(...args: readonly (string | typeof ownPath)[]): Promise<Result> {
  const { scratch, environment, remove } = await containedEnvironment(repository, 'named-tests-');
  try {
    // The script prints real paths, and the checkout can have been named in another way.
    const folder = await fs.realpath(scratch);
    const locate = (name: string): string => path.join(folder, `${name}.test.mjs`);
    for (const [name, source] of Object.entries(sources)) { await fs.writeFile(locate(name), source); }
    const staged = args.map((arg, index) => {
      if (arg === ownPath) { return locate(args[index - 1] as string); }

      return index % 2 === 0 ? locate(arg) : arg;
    });
    const child = spawn(process.execPath, [script, ...staged], { env: environment, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    const ended = childEnd(child);
    let output = '';
    for await (const chunk of child.stdout.setEncoding('utf8')) { output += chunk; }
    const end = await ended;
    if ('launchFailure' in end) { throw end.launchFailure; }

    return { code: end.code, lines: output.split('\n').filter(line => line !== '').map(line => line.replaceAll(folder + path.sep, '')) };
  }
  finally { await remove(); }
}

describe('the named-test runner', () => {
  it('passes when every named test ran and passed, also when a name would mean something else as a pattern', async () => {
    // Act
    const result = await runNamed('first', '/quit (now) ends', 'first', 'is nested', 'second', 'only in the second file');

    // Assert
    assert.deepEqual(result, { code: 0, lines: ['PASSED: "/quit (now) ends" in first.test.mjs', 'PASSED: "is nested" in first.test.mjs',
      'PASSED: "only in the second file" in second.test.mjs'] });
  });

  it('runs a file whose name matches another file as a pattern', async () => {
    // Act
    const result = await runNamed('[s]econd', 'only in the file with brackets', 'second{,s}', 'only in the file with braces', '@(second)', 'only in the file with a group');

    // Assert
    assert.deepEqual(result, { code: 0, lines: ['PASSED: "only in the file with brackets" in [s]econd.test.mjs',
      'PASSED: "only in the file with braces" in second{,s}.test.mjs', 'PASSED: "only in the file with a group" in @(second).test.mjs'] });
  });

  it('fails when a named test failed', async () => {
    // Act
    const result = await runNamed('first', 'breaks', 'first', 'is nested');

    // Assert
    assert.deepEqual(result, { code: 1, lines: ['FAILED: "breaks" in first.test.mjs', 'PASSED: "is nested" in first.test.mjs'] });
  });

  for (const [title, args, line] of [
    ['whose name no test has', ['first', 'quit'], 'NOT RUN: "quit" in first.test.mjs did not run'],
    ['that only another named file has', ['second', 'only in the second file', 'first', 'only in the second file'], 'NOT RUN: "only in the second file" in first.test.mjs did not run'],
    ['that only an imported file has', ['importing', 'only in the second file'], 'NOT RUN: "only in the second file" in importing.test.mjs did not run'],
    ['that only a file has whose name the given one matches as a pattern', ['[s]econd', 'only in the second file'], 'NOT RUN: "only in the second file" in [s]econd.test.mjs did not run'],
    ['whose suite failed to set up', ['hooked', 'waits for its suite'], 'NOT RUN: "waits for its suite" in hooked.test.mjs was cancelled or failed in its setup, so nothing shows that it ran'],
    ['whose own setup failed', ['hooked', 'waits for its own setup'], 'NOT RUN: "waits for its own setup" in hooked.test.mjs was cancelled or failed in its setup, so nothing shows that it ran'],
    ['that is aborted before it starts', ['hooked', 'is aborted'], 'NOT RUN: "is aborted" in hooked.test.mjs was cancelled or failed in its setup, so nothing shows that it ran'],
    ['that is aborted with a reason of its own', ['hooked', 'is aborted for a reason'], 'NOT RUN: "is aborted for a reason" in hooked.test.mjs was cancelled or failed in its setup, so nothing shows that it ran'],
    ['that is skipped', ['first', 'waits'], 'NOT RUN: "waits" in first.test.mjs is marked as skipped or to do'],
    ['that is still to do', ['first', 'comes later'], 'NOT RUN: "comes later" in first.test.mjs is marked as skipped or to do'],
    ['whose namesake in the same file is skipped', ['first', 'is repeated'], 'NOT RUN: "is repeated" in first.test.mjs is marked as skipped or to do'],
    ['that is a suite', ['first', 'a suite'], 'NOT RUN: "a suite" in first.test.mjs did not run'],
  ] as const) {
    it(`gives its own exit code for a name ${title}`, async () => {
      // Act
      const result = await runNamed(...args);

      // Assert
      assert.equal(result.code, 3);
      assert.equal(result.lines.at(-1), line);
    });
  }

  it('does not take the result that Node reports for a file for a test of that name', async () => {
    // Act
    const result = await runNamed('second', ownPath);

    // Assert
    assert.equal(result.code, 3);
    assert.match(result.lines.join(' '), /^NOT RUN: .* did not run$/);
  });

  it('runs a subtest that is named together with the test that registers it', async () => {
    // Act
    const results = [await runNamed('registering', 'is a subtest'), await runNamed('registering', 'registers a subtest', 'registering', 'is a subtest')];

    // Assert
    assert.deepEqual(results.map(result => result.code), [3, 0]);
  });

  it('takes two spellings of a path for the same file', async () => {
    // Act
    const result = await runNamed('registering', 'registers a subtest', 'REGISTERING', 'is a subtest');

    // Assert
    assert.deepEqual(result, { code: 0, lines: ['PASSED: "registers a subtest" in registering.test.mjs', 'PASSED: "is a subtest" in registering.test.mjs'] });
  });

  it('counts a test whose cleanup failed as one that ran', async () => {
    // Act
    const result = await runNamed('hooked', 'is cleaned up', 'hooked', 'cleans up after itself');

    // Assert
    assert.deepEqual(result, { code: 1, lines: ['FAILED: "is cleaned up" in hooked.test.mjs', 'FAILED: "cleans up after itself" in hooked.test.mjs'] });
  });

  it('gives a test that did not run precedence over one that failed', async () => {
    // Act
    const result = await runNamed('first', 'breaks', 'second', 'unknown');

    // Assert
    assert.equal(result.code, 3);
    assert.deepEqual(result.lines, ['FAILED: "breaks" in first.test.mjs', 'NOT RUN: "unknown" in second.test.mjs did not run']);
  });

  it('names a file that does not exist and starts no test', async () => {
    // Act
    const result = await runNamed('second', 'only in the second file', 'absent', 'anything');

    // Assert
    assert.deepEqual(result, { code: 3, lines: ['NOT RUN: the test file absent.test.mjs does not exist, so no test was started'] });
  });

  it('gives a file that disappears during the run its own exit code and goes on with the next one', async () => {
    // Act
    const result = await runNamed('removing', 'removes the second file', 'second', 'only in the second file', 'first', 'is nested');

    // Assert
    assert.deepEqual(result, { code: 3, lines: ['PASSED: "removes the second file" in removing.test.mjs',
      'NOT RUN: "only in the second file" in second.test.mjs did not run', 'PASSED: "is nested" in first.test.mjs'] });
  });

  it('does not pass a named test whose file fails to load', async () => {
    // Act
    const result = await runNamed('unloadable', 'never declared');

    // Assert
    assert.deepEqual(result, { code: 3, lines: ['NOT RUN: "never declared" in unloadable.test.mjs did not run'] });
  });

  it('refuses arguments that are not pairs', async () => {
    // Act
    const results = [await runNamed(), await runNamed('first'), await runNamed('first', '')];

    // Assert
    assert.deepEqual(results, Array.from({ length: 3 }, () => ({ code: 2, lines: [] })));
  });
});
