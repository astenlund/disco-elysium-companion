// One chat session of the turn-latency harness, on a copied companion root that run-turn-latency.ts prepared. Usage:
//   node latency-main.ts <root> <synthetic|claude> <turns> <signal folder>
// `turns` is a comma-separated list of `none` and `new`, one per turn. Before a `new` turn it emits `awaiting-save` and waits for
// the file it names, so the driver can stage a save immediately before the question. It times each turn by wrapping the
// methods of its own runtime objects, so the runtime's source carries no timing code. With `claude`, the runtime builds its real
// provider. Before each question it waits until the whole machine is nearly idle, and it records the machine's load during the turn.
// The first turn that does not complete with an acknowledgement ends the session, so a fault never spends further turns.
// Emits JSON lines on stdout: `attached`, `awaiting-save`, `turn`, then one final `result`.
import { existsSync } from 'node:fs';
import { cpus } from 'node:os';
import path from 'node:path';

import type { RuntimeBackend } from '../../../src/backend/api.ts';
import { ensureNativeImages } from '../../../src/native-image.ts';
import type { ProcessSupervisor } from '../../../src/process.ts';
import { createChatRuntime, privateRuntimeStartup } from '../../../src/runtime.ts';
import type { SessionHost } from '../../../src/session-host.ts';
import type { HostEvent } from '../../../src/session-host-contract.ts';
import { SyntheticProvider } from '../../support/synthetic-provider.ts';
import { spanNames, type Span } from './turn-phases.ts';

type AsyncMethod = (...args: never[]) => Promise<unknown>;
type Receipt = { readonly success?: boolean; readonly value?: { readonly outcome?: string; readonly targetIdentitySha256?: string | null } };
interface TimedKernel { publish: AsyncMethod; drain: AsyncMethod }
interface HostInternals { readonly options: { readonly backend: RuntimeBackend & { readonly kernel: TimedKernel } }; readonly active: { readonly work: Promise<void> } | null }

const question = 'How much money do I have right now, and what are the in-game day and time? State only those facts. I want no recommendation.';
const turnLimitMs = 240000;
// A question waits for one sample of this length in which the machine's processors were at most this busy.
const quietSampleMs = 2000;
const quietPercent = 15;
const quietLimitMs = 1200000;
const newline = String.fromCharCode(10);
const emit = (value: Record<string, unknown>): void => { process.stdout.write(JSON.stringify(value) + newline); };
const pause = (milliseconds: number): Promise<void> => new Promise(resolve => { setTimeout(resolve, milliseconds); });

interface ProcessorTime { readonly idle: number; readonly total: number }
function processorTime(): ProcessorTime {
  const times = cpus().map(cpu => cpu.times);

  return { idle: times.reduce((sum, item) => sum + item.idle, 0), total: times.reduce((sum, item) => sum + item.user + item.nice + item.sys + item.idle + item.irq, 0) };
}
/** How busy the processors of the whole machine have been since an earlier reading, in percent. */
function busySince(since: ProcessorTime): number {
  const now = processorTime();

  return now.total === since.total ? 0 : 100 * (1 - (now.idle - since.idle) / (now.total - since.total));
}
/** Waits for a quiet machine. Work that the last turn or the watcher left behind settles meanwhile, as it does while a player reads. */
async function waitForQuiet(): Promise<void> {
  const deadline = performance.now() + quietLimitMs;
  for (;;) {
    const before = processorTime();
    await pause(quietSampleMs);
    if (busySince(before) <= quietPercent) { return; }
    if (performance.now() > deadline) { throw new Error('The machine stayed too busy to measure a turn.'); }
  }
}

const spans: Span[] = [];
const receipts: Receipt[] = [];

/** Replaces one method of one object with a version that records how long each call took. */
function time<T extends object>(target: T, method: keyof T & string, name: string | ((args: readonly unknown[]) => string), observe?: (result: unknown) => void): void {
  const original = target[method] as unknown as (...args: unknown[]) => Promise<unknown>;
  const timed = async (...args: unknown[]): Promise<unknown> => {
    const startMs = performance.now();
    try {
      const result = await original.apply(target, args);
      observe?.(result);

      return result;
    } finally { spans.push({ name: typeof name === 'string' ? name : name(args), startMs, endMs: performance.now() }); }
  };
  Object.defineProperty(target, method, { value: timed, configurable: true, writable: true });
}

function instrument(backend: HostInternals['options']['backend'], onAcknowledged: () => void): void {
  for (const method of [spanNames.acquire, spanNames.preview, spanNames.prepare, spanNames.markSent, spanNames.copyForSend] as const) { time(backend, method, method); }
  // A refused acknowledgement returns null, so only a returned binding counts.
  time(backend, 'acknowledge', 'acknowledge', result => { if (result !== null) { onAcknowledged(); } });
  time(backend.kernel, 'publish', spanNames.publish, result => { receipts.push(result as Receipt); });
  time(backend.kernel, 'drain', spanNames.drain);
  time(backend.supervisor as ProcessSupervisor, 'run', args => `core:${String((args[1] as { args?: readonly string[] }).args?.[0])}`);
  // The native helper serves nearly every file operation, so its requests show where within a phase a turn waited.
  time(backend.supervisor.nativeHelper, 'request', args => `helper:${String(args[0])}`);
}

async function main(root: string, provider: 'synthetic' | 'claude', turns: readonly string[], signals: string): Promise<number> {
  const images = await ensureNativeImages({ build: true });
  let host: SessionHost | null = null;
  let stage = 'startup';
  try {
    const opened = await createChatRuntime(root, undefined, provider === 'claude' ? {}
      : { [privateRuntimeStartup]: { providerFactory: (_text, _tools, backend) => new SyntheticProvider(backend.supervisor, root) } }, images);
    if (opened.result !== 'ready') { throw new Error(`Chat startup returned ${opened.result}.`); }
    const current = opened.host;
    host = current;
    const internals = current as unknown as HostInternals;
    let acknowledged = false;
    instrument(internals.options.backend, () => { acknowledged = true; });
    let listen: (event: HostEvent) => void = () => {};
    stage = 'attachment';
    const attached = await current.attachVerified(event => listen(event));
    if (attached.result !== 'attached' || current.status.provider.state !== 'ready') { throw new Error(`Attachment returned ${attached.result} with provider ${current.status.provider.state}.`); }
    emit({ event: 'attached', watcher: internals.options.backend.status.watcher, freshness: internals.options.backend.status.freshness.state });
    let previousTarget: string | null = null;
    for (const [index, kind] of turns.entries()) {
      stage = `turn ${index + 1}`;
      await waitForQuiet();
      if (kind === 'new') {
        const staged = path.join(signals, `staged-${index + 1}`);
        emit({ event: 'awaiting-save', staged });
        while (!existsSync(staged)) { await pause(10); }
      }
      spans.length = 0;
      receipts.length = 0;
      acknowledged = false;
      let firstTextMs: number | null = null;
      let completedMs: number | null = null;
      let outcome = 'pending';
      let answerCharacters = 0;
      let dialogs = 0;
      listen = event => {
        if (event.type === 'turn.delta') { firstTextMs ??= performance.now(); }
        if (event.type === 'turn.completed') { completedMs = performance.now(); outcome = 'completed'; answerCharacters = event.text.length; }
        if (event.type === 'turn.failed') { outcome = `failed:${event.code}`; }
        // Nobody can answer a dialog here, so it is cancelled at once and counted.
        if (event.type === 'dialog.requested') { dialogs += 1; const { dialogId } = event; queueMicrotask(() => { current.answerDialog({ dialogId, cancelled: true }); }); }
      };
      const loadBefore = processorTime();
      const submittedMs = performance.now();
      const admission = current.submitChat({ text: question, questionOverride: false }).result;
      const work = internals.active?.work;
      if (admission !== 'admitted' || work === undefined) { throw new Error(`The turn was not admitted: ${admission}.`); }
      let timer: ReturnType<typeof setTimeout> | undefined;
      const ended = await Promise.race([work.then(() => true), new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), turnLimitMs); })]);
      clearTimeout(timer);
      const finishedMs = performance.now();
      const loadPercent = Math.round(busySince(loadBefore));
      const target = receipts.at(-1)?.value?.targetIdentitySha256 ?? null;
      emit({ event: 'turn', ordinal: index + 1, kind, outcome: ended ? outcome : 'expired', acknowledged, submittedAt: new Date(Date.now() - (finishedMs - submittedMs)).toISOString(),
        submittedMs, firstTextMs, completedMs, finishedMs, spans: [...spans], loadPercent, answerCharacters, dialogs, freshness: internals.options.backend.status.freshness.state,
        coreOutcomes: receipts.map(receipt => receipt.value?.outcome ?? 'failed'), targetChanged: previousTarget === null ? null : target !== previousTarget });
      if (!ended || outcome !== 'completed' || !acknowledged) { throw new Error(`Turn ${index + 1} ended as ${ended ? outcome : 'expired'} with acknowledged=${acknowledged}.`); }
      previousTarget = target;
    }
    stage = 'shutdown';
    const index = await internals.options.backend.sessions.readIndex();
    await current.shutdown();
    host = null;
    emit({ event: 'result', status: 'completed', providerSessionId: index.status === 'valid' ? index.value.sessions.at(-1)?.providerSessionId ?? null : null });

    return 0;
  } catch (error) {
    if (host !== null) { try { await host.shutdown(); } catch { /* The driver reports the failure below. */ } }
    emit({ event: 'result', status: 'failed', stage, message: error instanceof Error ? error.message : String(error) });

    return 1;
  }
}

const [root, provider, turns, signals] = process.argv.slice(2);
if (root === undefined || !existsSync(path.join(root, 'runtime', 'companion.config.json')) || provider !== 'synthetic' && provider !== 'claude' || turns === undefined || signals === undefined) {
  emit({ event: 'result', status: 'failed', stage: 'arguments', message: 'A prepared copied root, a provider, the turns and a signal folder are required.' });
  process.exitCode = 2;
} else {
  process.exitCode = await main(root, provider, turns.split(','), signals);
}
