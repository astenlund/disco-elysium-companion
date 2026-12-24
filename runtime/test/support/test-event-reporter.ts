import type { TestEvent } from 'node:test/reporters';

/** What a finished test shows about the code. A marked test is skipped or still to do, and nothing shows that the body of a blocked one ran. */
export type TestOutcome = 'passed' | 'failed' | 'marked' | 'blocked';

/** One finished test as the runner reported it, without the suites and with everything a caller needs to trust the result. */
export interface FinishedTest {
  readonly name: string;
  /** The file that declares the test, which can be one that the file under test imports. */
  readonly file: string | undefined;
  readonly outcome: TestOutcome;
}

/** A reporter for `node --test` that writes each finished test as one line of JSON. */
export default async function* reportFinishedTests(source: AsyncIterable<TestEvent>): AsyncGenerator<string> {
  for await (const event of source) {
    if (event.type !== 'test:pass' && event.type !== 'test:fail') { continue; }
    const { name, file, details, skip, todo } = event.data;
    // Node reports a file without a matching test, or one that does not load, as a test that has the path of the file as its name.
    if (details.type === 'suite' || name === file) { continue; }
    const failure = event.type === 'test:fail' ? event.data.details.error : null;
    const finished: FinishedTest = { name, file, outcome: isMarked(skip) || isMarked(todo) ? 'marked' : outcomeOf(failure) };
    yield `${JSON.stringify(finished)}\n`;
  }
}

/** A mark is either true or the reason given for it, which can be empty. */
function isMarked(mark: string | boolean | undefined): boolean {
  return mark !== undefined && mark !== false;
}

/**
 * The types of the failures that do not show whether the test had started. Node gives every failure a type, but the type of an
 * aborted test is lost when the reason for the abort is the default one.
 */
const unprovenTypes: readonly (string | undefined)[] = ['cancelledByParent', 'testAborted', undefined];

/**
 * Node cancels the tests of a suite whose setup failed, and also a running test whose suite or parent times out. An aborted
 * test looks the same whether or not it had started. A test that Node cancelled or aborted therefore counts as blocked. A
 * failed hook of the test itself has one type for setup and cleanup, and only the message tells which of them failed.
 */
function outcomeOf(failure: Error & { readonly failureType?: string } | null): TestOutcome {
  if (failure === null) { return 'passed'; }
  const failedInSetup = failure.failureType === 'hookFailed' && failure.message.includes('before');

  return failedInSetup || unprovenTypes.includes(failure.failureType) ? 'blocked' : 'failed';
}
