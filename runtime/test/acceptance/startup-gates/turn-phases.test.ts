import assert from 'node:assert/strict';
import test from 'node:test';

import { helperRequests, phasesOf, spread, type Span, type TimedTurn } from './turn-phases.ts';

const span = (name: string, startMs: number, endMs: number): Span => ({ name, startMs, endMs });
const spans: readonly Span[] = [
  span('acquire', 110, 1110), span('publish', 160, 760), span('core:publish', 260, 660), span('drain', 760, 1060), span('core:settle', 860, 960),
  span('preview', 1110, 1210), span('prepare', 1210, 1260), span('markSent', 1260, 1300), span('copyForSend', 1310, 1400),
  span('helper:hash', 1120, 1180), span('helper:admit', 1150, 1200), span('helper:hash', 1160, 1170), span('helper:publish', 3500, 3540),
];
const turn: TimedTurn = { submittedMs: 100, firstTextMs: 2400, completedMs: 3400, finishedMs: 3900, spans };

test('the phases up to the answer do not overlap and add up to the wait', () => {
  const phases = phasesOf(turn);

  assert.deepEqual(phases, { readSave: 600, settleJournal: 300, otherAcquisition: 100, prepareContext: 150, send: 130, model: 2000, otherWork: 20,
    untilAnswer: 3300, bookkeeping: 500, coreProcess: 500, untilFirstText: 2300, helperWait: 120 });
  assert.equal(helperRequests(turn), 4);
  assert.equal(phases.readSave + phases.settleJournal + phases.otherAcquisition + phases.prepareContext + phases.send + phases.model + phases.otherWork, phases.untilAnswer);
});

test('work outside the wait for the answer is not counted in its phases', () => {
  const outside = [span('core:publish', 10, 90), span('publish', 5, 95), span('core:settle', 3500, 3600), span('drain', 3450, 3650), span('helper:hash', 20, 60), span('helper:hash', 3950, 3990)];

  assert.deepEqual(phasesOf({ ...turn, spans: [...outside, ...spans] }), phasesOf(turn));
});

test('a turn without streamed text has no first-text time, and a turn that never sent has no phases', () => {
  assert.equal(phasesOf({ ...turn, firstTextMs: null }).untilFirstText, null);
  assert.throws(() => phasesOf({ ...turn, spans: spans.filter(item => item.name !== 'copyForSend') }), /records no send/);
});

test('the spread ignores missing values and averages the middle pair of an even count', () => {
  assert.deepEqual(spread([5, null, 1, 3]), { count: 3, min: 1, median: 3, max: 5 });
  assert.deepEqual(spread([4, 1, 2, 10]), { count: 4, min: 1, median: 3, max: 10 });
  assert.equal(spread([null]), null);
});
