import assert from 'node:assert/strict';
import test from 'node:test';

import { formatStartupProgress, quietStartupProgress, reportStartupPhase, startupHeartbeatMs, StartupProgressReporter, type StartupProgress,
  type StartupProgressKind, type StartupPhase } from '../../src/startup-progress.ts';

function progressEvent(kind: StartupProgressKind, phase: StartupPhase | null, elapsedMs: number): StartupProgress {
  return { kind, phase, at: '2026-12-23T18:40:45.000Z', elapsedMs };
}

function renderQuietly(events: readonly StartupProgress[]): string[] {
  const lines: string[] = [];
  const sink = quietStartupProgress(text => { lines.push(text); });
  for (const event of events) { sink(event); }

  return lines;
}

test('quiet startup progress keeps a routine start silent', () => {
  // Arrange
  const events = [progressEvent('phase', 'configuration', 0), progressEvent('phase', 'providerStart', 2000), progressEvent('ready', null, 3000)];

  // Act
  const lines = renderQuietly(events);

  // Assert
  assert.deepEqual(lines, []);
});

test('quiet startup progress shows a slow start from its heartbeat or its elapsed time on, through the ready line', () => {
  // Arrange
  const heartbeat = [progressEvent('phase', 'streamRecovery', 0), progressEvent('heartbeat', 'streamRecovery', 15000), progressEvent('phase', 'outboxDrain', 16000),
    progressEvent('ready', null, 17000)];
  const elapsed = [progressEvent('phase', 'streamRecovery', 0), progressEvent('phase', 'outboxDrain', 14999), progressEvent('phase', 'startupAcquisition', 15000),
    progressEvent('ready', null, 15100)];

  // Act
  const fromHeartbeat = renderQuietly(heartbeat);
  const fromElapsed = renderQuietly(elapsed);

  // Assert
  assert.deepEqual(fromHeartbeat, heartbeat.slice(1).map(formatStartupProgress));
  assert.deepEqual(fromElapsed, elapsed.slice(2).map(formatStartupProgress));
});

test('quiet startup progress shows the ready line of a start that turns slow only at attachment', () => {
  // Arrange: attachment safety starts at 10 seconds, so no heartbeat fires before the ready event at 16 seconds.
  const events = [progressEvent('phase', 'configuration', 0), progressEvent('phase', 'attachmentSafety', 10000), progressEvent('ready', null, 16000)];

  // Act
  const lines = renderQuietly(events);

  // Assert
  assert.deepEqual(lines, [formatStartupProgress(events[2]!)]);
});

test('quiet startup progress shows the first-launch build and every unsuccessful end of a fast start', () => {
  // Arrange
  const build = [progressEvent('phase', 'nativeBuild', 0), progressEvent('nativeHelperBuilt', null, 4000)];
  const ends = (['failed', 'notOwner', 'providerUnavailable'] as const).map(kind => [progressEvent('phase', 'configuration', 0), progressEvent(kind, null, 1000)]);

  // Act
  const built = renderQuietly(build);
  const ended = ends.map(renderQuietly);

  // Assert
  assert.deepEqual(built, build.map(formatStartupProgress));
  assert.deepEqual(ended, ends.map(events => [formatStartupProgress(events[1]!)]));
});

test('startup progress reports timestamped phases, bounded heartbeats and one terminal result', async () => {
  assert.equal(startupHeartbeatMs, 15000);
  const events: StartupProgress[] = [];
  let elapsedMs = 0;
  const reporter = new StartupProgressReporter(event => events.push(event), 10, () => elapsedMs, () => new Date('2026-10-13T13:00:00.000Z'));
  reporter.phase('providerPrestart');
  reporter.phase('streamRecovery');
  elapsedMs = 31000;
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.ok(events.some(event => event.kind === 'heartbeat' && event.phase === 'streamRecovery'));
  reporter.phase('providerSelection');
  reporter.phase('providerStart');
  reporter.phase('providerFallback');
  reporter.phase('providerStart');
  reporter.phase('providerRetry');
  reporter.phase('providerStart');
  reporter.phase('providerBinding');
  reporter.phase('attachmentSafety');
  reporter.finish('ready');
  reporter.finish('failed');
  const count = events.length;
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(events.length, count);
  assert.deepEqual(events.filter(event => event.kind === 'ready' || event.kind === 'failed').map(event => event.kind), ['ready']);
  assert.deepEqual(events.filter(event => event.kind === 'phase').map(event => event.phase),
    ['providerPrestart', 'streamRecovery', 'providerSelection', 'providerStart', 'providerFallback', 'providerStart', 'providerRetry', 'providerStart', 'providerBinding', 'attachmentSafety']);
  assert.equal(formatStartupProgress(events[0]!), '[2026-10-13T13:00:00.000Z] startup: checking guarded unbound provider startup; elapsed 0s');
  assert.equal(formatStartupProgress(events.find(event => event.kind === 'heartbeat')!), '[2026-10-13T13:00:00.000Z] startup: reconciling recovery; elapsed 31s; still working');
  assert.equal(formatStartupProgress(events.find(event => event.phase === 'providerSelection')!), '[2026-10-13T13:00:00.000Z] startup: checking provider safety and session binding; elapsed 31s');
  assert.equal(formatStartupProgress(events.find(event => event.phase === 'providerFallback')!), '[2026-10-13T13:00:00.000Z] startup: switching to a fresh provider session; elapsed 31s');
  assert.equal(formatStartupProgress(events.find(event => event.phase === 'providerRetry')!), '[2026-10-13T13:00:00.000Z] startup: waiting to retry provider startup; elapsed 31s');
  assert.equal(formatStartupProgress(events.find(event => event.phase === 'providerBinding')!), '[2026-10-13T13:00:00.000Z] startup: binding the provider session durably; elapsed 31s');
  assert.equal(formatStartupProgress(events.find(event => event.phase === 'attachmentSafety')!), '[2026-10-13T13:00:00.000Z] startup: checking final attachment safety; elapsed 31s');
  assert.equal(formatStartupProgress(events.at(-1)!), '[2026-10-13T13:00:00.000Z] startup: chat client ready; elapsed 31s');
});

test('progress sink failure does not change startup outcome', () => {
  const reporter = new StartupProgressReporter(() => { throw new Error('sink failed'); });
  assert.doesNotThrow(() => { reporter.phase('configuration'); reporter.finish('failed'); });
  assert.doesNotThrow(() => reportStartupPhase(() => { throw new Error('callback failed'); }, 'providerStart'));
});

test('terminal progress distinguishes ownership and provider refusal from startup failure', () => {
  const at = '2026-10-13T13:00:00.000Z';
  const terminal = (kind: 'notOwner' | 'providerUnavailable' | 'failed'): string => formatStartupProgress({ kind, phase: null, at, elapsedMs: 1250 });
  assert.equal(terminal('notOwner'), `[${at}] startup: stopped: runtime is not the consumer; elapsed 1s`);
  assert.equal(terminal('providerUnavailable'), `[${at}] startup: stopped: provider unavailable; elapsed 1s`);
  assert.equal(terminal('failed'), `[${at}] startup: failed; elapsed 1s`);
});

test('the build reporter reports nativeBuild with its own terminal and stays silent when no build runs', () => {
  // Arrange
  const events: StartupProgress[] = [];
  let elapsed = 0;
  const reporter = (): StartupProgressReporter => new StartupProgressReporter(event => events.push(event), 15000,
    () => elapsed, () => new Date('2026-10-13T13:00:00.000Z'));
  const built = reporter();
  const unused = reporter();

  // Act
  built.phase('nativeBuild');
  elapsed = 4200;
  built.finish('nativeHelperBuilt');
  unused.cancel();
  unused.finish('ready');

  // Assert
  assert.deepEqual(events.map(event => formatStartupProgress(event)), [
    '[2026-10-13T13:00:00.000Z] startup: building the native programs (first launch); elapsed 0s',
    '[2026-10-13T13:00:00.000Z] startup: native programs built; elapsed 4s',
  ]);
});
