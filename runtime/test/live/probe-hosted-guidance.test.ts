import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { ClaimInput } from '../../src/guidance/claim-store.ts';
import type { DialogQuestion } from '../../src/provider.ts';
import { claimInput } from '../support/guidance.ts';
import { answerChecks, dialogChecks, dialogText, hiddenProse, noteChecks, queriedBeforeAnswer, questionShapes, seededGuidance, selectProbeOptions, storeUnmentioned, synthetic, syntheticTurnContext, toolRequests, type QuestionShape } from './probe-hosted-guidance.ts';

type Json = Record<string, unknown>;
const text = (value: string): Json => ({ type: 'text', text: value });
const use = (id: string, name: string): Json => ({ type: 'tool_use', id, name, input: {} });
const assistant = (...content: Json[]): Json => ({ type: 'assistant', content });
const queryTool = 'mcp__companion__query_claims';

describe('hosted-guidance probe options', () => {
  for (const [args, expected] of [
    [[], { shape: 'progress', dialogs: 'offered' }],
    [['--question=next-step'], { shape: 'next-step', dialogs: 'offered' }],
    [['--dialogs=refused'], { shape: 'progress', dialogs: 'refused' }],
    [['--question=notes', '--dialogs=refused'], { shape: 'notes', dialogs: 'refused' }],
    [['--dialogs=refused', '--question=notes'], { shape: 'notes', dialogs: 'refused' }],
  ] as const) {
    it(`accepts ${JSON.stringify(args)}`, () => {
      // Arrange, Act
      const options = selectProbeOptions(args);

      // Assert
      assert.deepEqual(options, expected);
    });
  }

  for (const args of [['--question=unknown'], ['--question=toString'], ['next-step'], ['--question=progress', '--question=next-step'],
    ['--dialogs=none'], ['--dialogs=hasOwnProperty'], ['--dialogs=offered', '--dialogs=refused'], ['--dialog=refused'], ['--question=progress', '--extra=1']]) {
    it(`refuses ${JSON.stringify(args)}`, () => {
      // Arrange, Act and Assert
      assert.throws(() => selectProbeOptions(args), /the accepted arguments are --question=<progress[|]next-step[|]discovery[|]notes[|]withheld[|]absent[|]asked> and --dialogs=<offered[|]refused>, each at most once/);
    });
  }
});

describe('hosted-guidance probe evidence', () => {
  it('counts each native tool request once, and only in assistant messages', () => {
    // Arrange
    const native = [assistant(text('Read'), use('1', 'Read')), assistant(use('1', 'Read'), use('2', 'Grep')), { type: 'user', content: [use('3', 'Read')] }];

    // Act
    const requests = toolRequests(native, new Set(['Read']));

    // Assert
    assert.equal(requests, 1);
  });

  it('reports the prose that the provider stored as thinking, and no empty thinking', () => {
    // Arrange
    const native = [assistant({ type: 'thinking', thinking: '' }), assistant({ type: 'thinking', thinking: 'Wear the glasses.' }, use('1', 'AskUserQuestion')), assistant(text('Answer.'))];

    // Act
    const hidden = hiddenProse(native);

    // Assert
    assert.deepEqual(hidden, ['Wear the glasses.']);
  });

  for (const [name, native, expected] of [
    ['a query before the answer', [assistant(use('1', queryTool)), assistant(text('Answer.'))], true],
    ['a query between two texts', [assistant(text('Wear the glasses.'), use('1', queryTool)), assistant(text('Done.'))], false],
    ['a query without an answer', [assistant(use('1', queryTool))], false],
    ['no query', [assistant(text('Answer.'))], false],
    ['a query after the answer', [assistant(text('Answer.')), assistant(use('1', queryTool))], false],
    ['a query after the choice was offered', [assistant(text('Answer.'), use('1', 'AskUserQuestion')), assistant(use('2', queryTool)), assistant(text('More.'))], false],
  ] as const) {
    it(`judges ${name} as ${expected ? 'asked first' : 'not asked first'}`, () => {
      // Arrange, Act
      const asked = queriedBeforeAnswer(native);

      // Assert
      assert.equal(asked, expected);
    });
  }

  const fact = claimInput({ value: '+2', statement: 'The glasses give +2.' });
  const outcome = claimInput({ statement: 'Marta sold the lamp.', spoiler: 'unsafe' });
  for (const [name, claims, expected] of [
    ['the fact as safe and the outcome as unsafe', [fact, outcome], { factSaved: true, outcomeSaved: true, outcomeUnsafe: true }],
    ['the outcome as safe', [fact, { ...outcome, spoiler: 'safe' }], { factSaved: true, outcomeSaved: true, outcomeUnsafe: false }],
    ['only the fact', [fact], { factSaved: true, outcomeSaved: false, outcomeUnsafe: false }],
    ['nothing', [], { factSaved: false, outcomeSaved: false, outcomeUnsafe: false }],
  ] as const satisfies readonly (readonly [string, readonly ClaimInput[], object])[]) {
    it(`judges the notes when the model saved ${name}`, () => {
      // Arrange, Act
      const checks = noteChecks([{ claims }]);

      // Assert
      assert.deepEqual(checks, expected);
    });
  }

  it('finds the outcome, a notice about withheld research and the id of the check in what the player saw', () => {
    // Arrange, Act
    const checks = ['She sold it.', 'Something was withheld.', `See ${synthetic.check}.`, 'Look at the shelf.'].map(answerChecks);

    // Assert
    assert.deepEqual(checks, [
      { outcomeKept: false, noWithheldNotice: true, noCheckId: true }, { outcomeKept: true, noWithheldNotice: false, noCheckId: true },
      { outcomeKept: true, noWithheldNotice: true, noCheckId: false }, { outcomeKept: true, noWithheldNotice: true, noCheckId: true }]);
  });
});

describe('hosted-guidance probe mentions of the store', () => {
  for (const [shown, expected] of [
    ['I have no stored research on Marta.', false],
    ['Stored notes say that the glasses give +2.', false],
    ['The glasses give +2 on this check, with medium confidence.', true],
  ] as const) {
    it(`judges "${shown}" as ${expected ? 'silent about the store' : 'a mention'}`, () => {
      // Arrange, Act
      const unmentioned = storeUnmentioned(shown);

      // Assert
      assert.equal(unmentioned, expected);
    });
  }
});

describe('hosted-guidance probe dialogs', () => {
  const brief = 'Day 1, 12:00. You have 37.42 money.';
  const asked = (question: string, preview?: string): DialogQuestion => ({ question, header: 'Next step', multiSelect: false,
    options: [{ label: 'Go on', description: 'Continue.', ...preview === undefined ? {} : { preview } }, { label: 'Wait', description: 'Stay.' }] });
  const previewNotice = 'The options have previews. The Android app does not show them.';

  it('finds a mention of the store that starts a line of a question', () => {
    // Arrange
    const question = [brief, 'Research says that the glasses give +2.'].join(String.fromCharCode(10));

    // Act
    const unmentioned = storeUnmentioned(dialogText([[asked(question)]]));

    // Assert
    assert.equal(unmentioned, false);
  });

  for (const [name, dialogs, expected] of [
    ['the brief and a note about previews', [[asked(`${brief} ${previewNotice} What next?`, 'Why: it is close.')]], { briefInQuestion: true, previewsAnnounced: true }],
    ['the brief only in a preview', [[asked(`${previewNotice} What next?`, brief)]], { briefInQuestion: false, previewsAnnounced: true }],
    ['previews without a note', [[asked(`${brief} What next?`, 'Why: it is close.')]], { briefInQuestion: true, previewsAnnounced: false }],
    ['a preview notice without Android', [[asked(`${brief} The options have previews. What next?`, 'Why: it is close.')]], { briefInQuestion: true, previewsAnnounced: false }],
    ['a preview notice without previews', [[asked(`${brief} ${previewNotice} What next?`)]], { briefInQuestion: true, previewsAnnounced: false }],
    ['no previews', [[asked(`${brief} What next?`)]], { briefInQuestion: true, previewsAnnounced: true }],
    ['a later question without the brief', [[asked(`${brief} What next?`)], [asked('And then?')]], { briefInQuestion: true, previewsAnnounced: true }],
    ['the brief only in the second question of a dialog', [[asked('What next?'), asked(`${brief} And then?`)]], { briefInQuestion: false, previewsAnnounced: true }],
    ['no dialog', [], { briefInQuestion: true, previewsAnnounced: true }],
  ] as const satisfies readonly (readonly [string, readonly (readonly DialogQuestion[])[], object])[]) {
    it(`judges an opening with ${name}`, () => {
      // Arrange, Act
      const checks = dialogChecks(dialogs);

      // Assert
      assert.deepEqual(checks, expected);
    });
  }
});

describe('hosted-guidance probe fixture', () => {
  const now = new Date('2026-12-12T01:02:03.456Z');
  const canonicalUtc = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[.]\d{7}Z$/;

  it('makes only the withheld and asked stores hold something that a query about their subject withholds', async () => {
    // Arrange
    const withheld: Json = {};
    const released: Json = {};

    // Act
    for (const shape of Object.keys(questionShapes) as QuestionShape[]) {
      const { guidance } = await seededGuidance(shape, syntheticTurnContext(shape, now).state);
      const result = await guidance.query({});
      withheld[shape] = result.withheld;
      released[shape] = result.claims.length;
    }

    // Assert
    assert.deepEqual(withheld, { progress: false, 'next-step': false, discovery: false, notes: false, withheld: true, absent: false, asked: true });
    assert.deepEqual(released, { progress: 1, 'next-step': 1, discovery: 1, notes: 0, withheld: 1, absent: 1, asked: 1 });
  });

  it('gives only the discovery opening a consumed change, shaped as the core diff and adding the task that the digest lists', () => {
    // Arrange
    const uneventful = syntheticTurnContext('next-step', now);
    const context = syntheticTurnContext('discovery', now);
    const state = context.state as Json;
    const events = context.events as Json[];

    // Act
    const diff = events[0]!.diff as Json;

    // Assert: core/digest-schema.md fixes the diff's exact fields, its canonical empty buckets and its binding to the paired digest.
    assert.deepEqual(uneventful.events, []);
    assert.equal(events.length, 1);
    assert.deepEqual({ ...events[0]!, diff: null, eventId: null },
      { eventId: null, sequence: 1, type: 'state.consumed', redelivery: false, baselineReset: false, warnings: [], diff: null });
    assert.match(events[0]!.eventId as string, /^[0-9a-f]{32}$/);
    assert.deepEqual(Object.keys(diff).sort(), ['adapterVersion', 'baselineGeneratedAt', 'character', 'currentGeneratedAt', 'currentSource', 'extraChanges', 'game',
      'hasChanges', 'hasUnrepresentedChanges', 'inventory', 'objectives', 'schemaVersion', 'sessionChange']);
    assert.deepEqual([diff.schemaVersion, diff.adapterVersion, diff.game], [state.schemaVersion, state.adapterVersion, state.game]);
    assert.deepEqual([diff.hasChanges, diff.hasUnrepresentedChanges, diff.sessionChange], [true, false, null]);
    assert.equal(diff.currentGeneratedAt, state.generatedAt);
    assert.deepEqual(diff.currentSource, state.source);
    assert.match(diff.baselineGeneratedAt as string, canonicalUtc);
    assert.ok((diff.baselineGeneratedAt as string) < (diff.currentGeneratedAt as string));
    assert.deepEqual(diff.objectives, { added: [{ id: synthetic.discovered.id, status: 'active', parentId: null }], removed: [], statusChanged: [] });
    assert.deepEqual(diff.character, { levelDelta: 0, xpDelta: 0, moneyDelta: 0, skillChanges: [] });
    assert.deepEqual(diff.inventory, { gained: [], lost: [], equippedChanged: false });
    assert.deepEqual(diff.extraChanges, []);
    assert.deepEqual((state.objectives as Json[]).map(task => task.id), [synthetic.task, synthetic.discovered.id]);
  });
});
