import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { ClaimStore, confidenceOf, GuidanceInputError, GuidanceUnavailableError, type ClaimInput } from '../../src/guidance/claim-store.ts';
import type { Reference } from '../../src/guidance/claim-records.ts';
import { readGameState } from '../../src/guidance/game-state.ts';
import { parseStrictJson } from '../../src/json.ts';
import { claimInput, digest, gameState, MemoryGuidanceStorage, type DigestParts } from '../support/guidance.ts';

async function openStore(parts: DigestParts = {}): Promise<{ readonly store: ClaimStore; readonly storage: MemoryGuidanceStorage }> {
  const storage = new MemoryGuidanceStorage();
  const store = new ClaimStore(storage);
  await store.observe(gameState(parts));

  return { store, storage };
}

/** Saves one claim that names the reference, and says whether a query releases it in the given state. */
async function releases(mention: Reference, parts: DigestParts = {}): Promise<boolean> {
  const { store } = await openStore(parts);
  await store.save({ claims: [claimInput({ mentions: [mention] })] });
  const { claims, withheld } = await store.query({});
  assert.equal(withheld, claims.length === 0);

  return claims.length === 1;
}

const loadout = (change: Partial<ClaimInput> = {}): ClaimInput => claimInput({ kind: 'loadout', subject: { kind: 'check', id: 'area.first_check' }, aspect: null, value: null, statement: 'Wear the coat.', ...change });

describe('guidance claims', () => {
  it('records the source, the confidence, the adapter version and the date of a claim', async () => {
    const { store, storage } = await openStore();
    const { claims: [saved] } = await store.save({ claims: [claimInput()] });
    assert.deepEqual({ outcome: saved?.outcome, confidence: saved?.confidence, disputed: saved?.disputed }, { outcome: 'added', confidence: 'medium', disputed: false });
    const [stored] = storage.document.claims;
    assert.equal(stored?.claimId, saved?.claimId);
    assert.equal(stored?.adapterVersion, 4);
    assert.equal(stored?.derivedFrom, null);
    assert.match(stored?.researchedAt ?? '', /^20/);
  });

  it('derives the confidence from the best source', () => {
    assert.equal(confidenceOf([{ kind: 'other', reference: 'a' }, { kind: 'save', reference: 'b' }]), 'high');
    assert.equal(confidenceOf([{ kind: 'primary', reference: 'a' }]), 'high');
    assert.equal(confidenceOf([{ kind: 'other', reference: 'a' }, { kind: 'credibleSecondary', reference: 'b' }]), 'medium');
    assert.equal(confidenceOf([{ kind: 'other', reference: 'a' }, { kind: 'other', reference: 'b' }]), 'low');
  });

  it('replaces a fact that it already holds, with its sources and its classification', async () => {
    const { store, storage } = await openStore();
    await store.save({ claims: [claimInput({ spoiler: 'unsafe' })] });
    assert.deepEqual((await store.query({})).claims, []);
    const { claims: [saved] } = await store.save({ claims: [claimInput({ aspect: 'Required item', value: 'Coat', sources: [{ kind: 'primary', reference: 'game' }] })] });
    assert.equal(saved?.outcome, 'added', 'the result tells the model nothing about the withheld claim');
    assert.equal(storage.document.claims.length, 1);
    const { claims: [claim], withheld } = await store.query({});
    assert.deepEqual({ sources: claim?.sources, confidence: claim?.confidence, withheld }, { sources: [{ kind: 'primary', reference: 'game' }], confidence: 'high', withheld: false });
  });

  it('keeps both sides of a contradiction, and lets live save evidence win', async () => {
    const { store } = await openStore();
    await store.save({ claims: [claimInput({ sources: [{ kind: 'primary', reference: 'game' }] })] });
    const { claims: [saved] } = await store.save({ claims: [claimInput({ value: 'hat', sources: [{ kind: 'save', reference: 'digest' }] })] });
    assert.deepEqual({ outcome: saved?.outcome, disputed: saved?.disputed }, { outcome: 'added', disputed: true });
    const { claims } = await store.query({});
    assert.deepEqual(claims.map(({ value, disputed, prevails }) => ({ value, disputed, prevails })), [{ value: 'coat', disputed: true, prevails: false }, { value: 'hat', disputed: true, prevails: true }]);
  });

  it('keeps an unsafe claim beside a safe one with another answer, and releases the safe one without a dispute', async () => {
    const { store, storage } = await openStore();
    await store.save({ claims: [claimInput({ value: 'hat', spoiler: 'unsafe' })] });
    const { claims: [saved] } = await store.save({ claims: [claimInput()] });
    assert.deepEqual({ outcome: saved?.outcome, disputed: saved?.disputed }, { outcome: 'added', disputed: false });
    assert.deepEqual(storage.document.claims.map(claim => claim.value), ['hat', 'coat']);
    assert.deepEqual((await store.query({})).claims.map(({ value, disputed }) => ({ value, disputed })), [{ value: 'coat', disputed: false }]);
  });

  for (const [name, hidden] of [
    ['its classification', { spoiler: 'unsafe' }],
    ['a mention that the player has not discovered', { mentions: [{ kind: 'character', id: 'Unseen Person' }] }],
  ] as const) {
    it(`says nothing about a contradiction by a claim that is withheld for ${name}`, async () => {
      const { store, storage } = await openStore();
      await store.save({ claims: [claimInput({ sources: [{ kind: 'save', reference: 'digest' }] })] });
      const { claims: [alone] } = await store.query({});
      await store.save({ claims: [claimInput({ value: 'hat', sources: [{ kind: 'save', reference: 'digest' }], ...hidden })] });
      const { claims, withheld } = await store.query({});
      assert.deepEqual({ claims, withheld }, { claims: [alone], withheld: true });
      const { claims: [again] } = await store.save({ claims: [claimInput({ mentions: [{ kind: 'item', id: 'coat' }] })] });
      assert.equal(again?.disputed, false);
      assert.equal(storage.document.claims.length, 2, 'the store keeps both sides');
    });
  }

  it('shows a dispute again when the player has discovered what withheld the other claim', async () => {
    const { store } = await openStore();
    await store.save({ claims: [claimInput(), claimInput({ value: 'hat', mentions: [{ kind: 'character', id: 'Unseen Person' }] })] });
    await store.save({ mentioned: [{ kind: 'character', id: 'Unseen Person' }] });
    assert.deepEqual((await store.query({})).claims.map(claim => claim.disputed), [true, true]);
  });

  it('counts a contradiction that the query did not ask for', async () => {
    const { store } = await openStore();
    await store.save({ claims: [claimInput({ mentions: [{ kind: 'item', id: 'coat' }] }), claimInput({ value: 'hat' })] });
    assert.deepEqual((await store.query({ subjects: [{ kind: 'item', id: 'coat' }] })).claims.map(claim => claim.disputed), [true]);
  });

  for (const [first, second] of [[{ value: '+1' }, { value: '-1' }], [{ value: '1.5' }, { value: '15' }], [{ value: '5' }, { value: '5%' }]]) {
    it(`keeps the answers "${first!.value}" and "${second!.value}" apart`, async () => {
      const { store } = await openStore();
      await store.save({ claims: [claimInput(first), claimInput(second)] });
      assert.deepEqual((await store.query({})).claims.map(({ value, disputed }) => ({ value, disputed })), [{ ...first, disputed: true }, { ...second, disputed: true }]);
    });
  }

  it('keeps claims apart whose conditions differ in a sign', async () => {
    const { store } = await openStore();
    await store.save({ claims: [claimInput({ conditions: 'Logic < 3' }), claimInput({ conditions: 'Logic > 3' })] });
    assert.deepEqual((await store.query({})).claims.map(claim => claim.disputed), [false, false]);
  });

  it('lets the later of two contradictions from the save win, and neither when both came at the same time', async () => {
    const { store } = await openStore();
    const fromSave = (value: string): ClaimInput => claimInput({ value, sources: [{ kind: 'save', reference: 'digest' }] });
    await store.save({ claims: [fromSave('coat'), fromSave('hat')] }, '2026-12-28T10:00:00.0000000Z');
    assert.deepEqual((await store.query({})).claims.map(claim => claim.prevails), [false, false]);
    await store.save({ claims: [fromSave('hat')] }, '2026-12-28T11:00:00.0000000Z');
    assert.deepEqual((await store.query({})).claims.map(({ value, prevails }) => ({ value, prevails })), [{ value: 'coat', prevails: false }, { value: 'hat', prevails: true }]);
  });

  it('does not dispute claims with other conditions or another aspect', async () => {
    const { store } = await openStore();
    await store.save({ claims: [claimInput(), claimInput({ value: 'hat', conditions: 'at night' }), claimInput({ value: 'hat', aspect: 'reward' })] });
    assert.deepEqual((await store.query({})).claims.map(claim => claim.disputed), [false, false, false]);
  });


  it('saves everything in a call or nothing', async () => {
    const { store, storage } = await openStore();
    const before = storage.bytes;
    await assert.rejects(store.save({ claims: [claimInput(), claimInput({ aspect: null })], preferences: { add: ['Be brief.'] } }), /needs an aspect/);
    await assert.rejects(store.save({ claims: [claimInput(), loadout({ subject: { kind: 'task', id: 'TASK.find_lamp' } })] }), /must have a check/);
    await assert.rejects(store.save({ claims: [loadout({ aspect: 'gear' })] }), /takes no aspect/);
    assert.equal(storage.bytes, before);
  });
});

describe('derived guidance', () => {
  it('replaces the earlier claim of its kind about the subject', async () => {
    const { store, storage } = await openStore();
    await store.save({ claims: [loadout(), claimInput({ subject: { kind: 'check', id: 'area.first_check' } })] });
    const { claims: [saved] } = await store.save({ claims: [loadout({ statement: 'Wear the hat.' })] });
    assert.equal(saved?.outcome, 'replaced');
    assert.deepEqual(storage.document.claims.map(claim => claim.kind).sort(), ['loadout', 'researched']);
  });

  it('is stale when a part of the state that it used has changed, and not when only the clock has', async () => {
    const { store } = await openStore();
    await store.save({ claims: [loadout(), claimInput()] });
    const stale = async (parts: DigestParts): Promise<readonly (readonly string[])[]> => { await store.observe(gameState(parts)); return (await store.query({})).claims.map(claim => claim.staleBecauseOf); };
    assert.deepEqual(await stale({ clock: '23:00', points: 4, location: 'Mill-int' }), [[], []]);
    assert.deepEqual(await stale({ owned: ['coat', 'hat'] }), [['inventory'], []]);
    assert.deepEqual(await stale({ skill: 4, kim: true }), [['skills', 'party'], []]);
    assert.deepEqual(await stale({ checks: { 'area.first_check': { status: 'failed', owner: 'Old Machine' } } }), [['check'], []]);
    assert.deepEqual(await stale({}), [[], []]);
  });

  it('is stale after a change of any part of the state when it is advice about a thought or a task', async () => {
    const { store } = await openStore();
    await store.save({ claims: [claimInput({ kind: 'thoughtRecommendation', subject: { kind: 'thought', id: 'wide_sky' }, aspect: null, value: null }), claimInput({ kind: 'taskAdvice', aspect: null, value: null })] });
    for (const [parts, changed] of [
      [{ skill: 4 }, ['skills']],
      [{ points: 2 }, ['points']],
      [{ money: 6 }, ['money']],
      [{ owned: ['coat', 'hat'] }, ['inventory']],
      [{ thoughts: ['wide_sky', 'low_tide'] }, ['thoughts']],
      [{ kim: true }, ['party']],
      [{ reputation: 1 }, ['reputation']],
      [{ tasks: { 'TASK.find_lamp': 'find lamp for marta', 'TASK.other': 'other' } }, ['tasks']],
      [{ checks: {} }, ['checks']],
      [{ clock: '23:00' }, ['time']],
      [{ day: 2 }, ['time']],
      [{ location: 'Mill-int' }, ['place']],
      [{}, []],
    ] as const) {
      await store.observe(gameState(parts));
      assert.deepEqual((await store.query({})).claims.map(claim => claim.staleBecauseOf), [changed, changed]);
    }
  });

  it('marks every claim for revalidation after a new adapter version, until the claim is saved again', async () => {
    const { store } = await openStore();
    await store.save({ claims: [claimInput(), claimInput({ aspect: 'reward' })] });
    await store.observe(gameState({ adapterVersion: 5 }));
    assert.deepEqual((await store.query({})).claims.map(claim => claim.needsRevalidation), [true, true]);
    await store.save({ claims: [claimInput()] });
    assert.deepEqual((await store.query({})).claims.map(({ aspect, needsRevalidation }) => ({ aspect, needsRevalidation })),
      [{ aspect: 'reward', needsRevalidation: true }, { aspect: 'required item', needsRevalidation: false }]);
  });
});

describe('disclosure', () => {
  it('releases a claim only when it is classified as safe', async () => {
    const { store } = await openStore();
    await store.save({ claims: [claimInput({ subject: { kind: 'check', id: 'area.first_check' }, spoiler: 'unsafe' })] });
    assert.deepEqual(await store.query({}), { claims: [], withheld: true, next: null, preferences: [] });
  });

  it('judges tasks, thoughts and items by the digest alone', async () => {
    for (const [kind, known, unknown] of [['task', 'TASK.ask_at_mill', 'TASK.hidden'], ['thought', 'wide_sky', 'hidden_thought'], ['item', 'coat', 'hidden_item']] as const) {
      assert.equal(await releases({ kind, id: known }), true, known);
      assert.equal(await releases({ kind, id: unknown }), false, unknown);
    }
  });

  it('judges the subject as well as the mentions', async () => {
    const { store } = await openStore();
    await store.save({ claims: [claimInput({ subject: { kind: 'item', id: 'hidden_item' } })] });
    assert.deepEqual({ ...await store.query({}), preferences: undefined }, { claims: [], withheld: true, next: null, preferences: undefined });
  });

  it('releases a listed check, a character on it and no other check', async () => {
    assert.equal(await releases({ kind: 'check', id: 'area.first_check' }), true);
    assert.equal(await releases({ kind: 'check', id: 'area.second_check' }), false);
    assert.equal(await releases({ kind: 'check', id: 'area.first_check' }, { checks: null }), false);
    assert.equal(await releases({ kind: 'character', id: 'old machine' }), true);
  });

  it('releases characters in the party or in a task title', async () => {
    assert.equal(await releases({ kind: 'character', id: 'Kim' }), false);
    assert.equal(await releases({ kind: 'character', id: 'Kim' }, { kim: true }), true);
    assert.equal(await releases({ kind: 'character', id: 'Marta' }), true);
    assert.equal(await releases({ kind: 'character', id: 'Mart' }), false);
    assert.equal(await releases({ kind: 'character', id: '...' }), false);
  });

  it('releases the current place and places in a task title', async () => {
    assert.equal(await releases({ kind: 'place', id: 'Harbour' }), true);
    assert.equal(await releases({ kind: 'place', id: 'Mill' }), true);
    assert.equal(await releases({ kind: 'place', id: 'Tower' }), false);
  });

  it('releases what the player mentioned, but never a task, a thought or an item', async () => {
    const { store } = await openStore();
    await store.save({ claims: [claimInput({ mentions: [{ kind: 'character', id: 'Orlan' }, { kind: 'place', id: 'Tower' }, { kind: 'check', id: 'area.second_check' }] })] });
    await store.save({ mentioned: [{ kind: 'character', id: 'Orlan the Tall' }, { kind: 'place', id: 'tower' }] });
    assert.equal((await store.query({})).claims.length, 0);
    await store.save({ mentioned: [{ kind: 'check', id: 'area.second_check' }] });
    assert.equal((await store.query({})).claims.length, 1);
    await store.save({ claims: [claimInput({ aspect: 'other', mentions: [{ kind: 'item', id: 'orlan' }] })] });
    assert.deepEqual(await store.query({}).then(({ claims, withheld }) => [claims.length, withheld]), [1, true]);
  });

  it('keeps checks, their characters and visited places discovered after an older save', async () => {
    const { store, storage } = await openStore({ location: 'Tower-int' });
    const mentions: Reference[] = [{ kind: 'check', id: 'area.first_check' }, { kind: 'character', id: 'Old Machine' }, { kind: 'place', id: 'Tower' }];
    await store.save({ claims: [claimInput({ mentions })] });
    await store.observe(gameState({ checks: {} }));
    assert.equal((await store.query({})).claims.length, 1);
    assert.deepEqual(storage.document.places.map(place => place.id), ['Tower-int', 'Harbour-ext']);
    assert.deepEqual(storage.document.checks.map(({ id, owner }) => ({ id, owner })), [{ id: 'area.first_check', owner: 'Old Machine' }]);
  });

  it('withholds every claim while there is no current state, and still returns the preferences', async () => {
    const { store } = await openStore();
    await store.save({ claims: [claimInput()], preferences: { add: ['Be brief.'] } });
    await store.observe(null);
    const { claims, withheld, preferences } = await store.query({});
    assert.deepEqual([claims.length, withheld, preferences.map(({ text }) => text)], [0, true, ['Be brief.']]);
    await assert.rejects(store.save({ claims: [claimInput()] }), GuidanceUnavailableError);
    assert.equal((await store.save({ mentioned: [{ kind: 'place', id: 'Mill' }] })).preferences.length, 1);
  });

  it('withholds a claim when the digest cannot be read', async () => {
    assert.equal(readGameState(parseStrictJson(Buffer.from('{"adapterVersion":4}'))), null);
    assert.equal(readGameState(parseStrictJson(Buffer.from(digest().replace('"skill":"Logic"', '"skill":7')))), null);
  });
});

describe('notes, preferences and failures', () => {
  it('writes only when an acquisition brings something new', async () => {
    const { store, storage } = await openStore();
    assert.equal(storage.writes, 1);
    await store.observe(gameState({ clock: '11:00' }));
    assert.equal(storage.writes, 1);
    await store.observe(gameState({ location: 'Mill-int' }));
    assert.equal(storage.writes, 2);
  });

  it('adds the name to a noted check that had none', async () => {
    const { store, storage } = await openStore({ checks: { a: { owner: null } } });
    await store.observe(gameState({ checks: { a: { owner: 'Marta' } } }));
    await store.observe(gameState({ checks: { a: { owner: null } } }));
    assert.equal(storage.document.checks[0]?.owner, 'Marta');
  });

  it('judges from the new state although the notes could not be written, and writes them with the next acquisition', async () => {
    const { store, storage } = await openStore();
    await store.save({ claims: [claimInput({ mentions: [{ kind: 'place', id: 'Tower' }] })] });
    storage.failure = new Error('disk');
    await assert.rejects(store.observe(gameState({ location: 'Tower-int' })), /disk/);
    assert.equal((await store.query({})).claims.length, 1);
    await assert.rejects(store.save({ claims: [claimInput()] }), /disk/);
    storage.failure = null;
    await store.observe(gameState({ location: 'Tower-int' }));
    assert.deepEqual(storage.document.places.map(place => place.id), ['Harbour-ext', 'Tower-int']);
  });

  it('keeps the notes that failed with the next acquisition of an older save', async () => {
    const { store, storage } = await openStore();
    storage.failure = new Error('disk');
    await assert.rejects(store.observe(gameState({ location: 'Tower-int' })), /disk/);
    storage.failure = null;
    await store.observe(null);
    await store.observe(gameState());
    assert.deepEqual(storage.document.places.map(place => place.id), ['Harbour-ext', 'Tower-int']);
  });

  it('keeps the notes that failed with the next save, also for the next process', async () => {
    const { store, storage } = await openStore();
    storage.failure = new Error('disk');
    await assert.rejects(store.observe(gameState({ location: 'Tower-int', checks: { 'area.second_check': { owner: 'Tall Woman' } } })), /disk/);
    storage.failure = null;
    await store.save({ claims: [claimInput({ mentions: [{ kind: 'place', id: 'Tower' }, { kind: 'character', id: 'Tall Woman' }] })] });
    const restarted = new ClaimStore(storage);
    await restarted.observe(gameState());
    assert.equal((await restarted.query({})).claims.length, 1);
    assert.deepEqual(storage.document.places.map(place => place.id), ['Harbour-ext', 'Tower-int']);
    assert.deepEqual(storage.document.checks.map(({ id, owner }) => ({ id, owner })), [{ id: 'area.first_check', owner: 'Old Machine' }, { id: 'area.second_check', owner: 'Tall Woman' }]);
    const { writes } = storage;
    await store.observe(gameState());
    assert.equal(storage.writes, writes, 'nothing remains to be written');
  });

  it('adds and removes preferences, and refuses an unknown one', async () => {
    const { store } = await openStore();
    const { preferences } = await store.save({ preferences: { add: ['Side content first.', 'side content first', 'Be brief.'] } });
    assert.deepEqual(preferences.map(({ text }) => text), ['Side content first.', 'Be brief.']);
    await assert.rejects(store.save({ preferences: { remove: ['f'.repeat(32)] } }), GuidanceInputError);
    await store.save({ preferences: { remove: [preferences[0]!.preferenceId], add: ['Critical path first.'] } });
    assert.deepEqual((await store.query({})).preferences.map(({ text }) => text), ['Be brief.', 'Critical path first.']);
  });

  it('neither reads nor changes a damaged store', async () => {
    const { store, storage } = await openStore();
    const damaged = Buffer.from('{"guidanceVersion":2}');
    storage.bytes = damaged;
    await assert.rejects(store.query({}), GuidanceUnavailableError);
    await assert.rejects(store.save({ preferences: { add: ['Be brief.'] } }), GuidanceUnavailableError);
    await assert.rejects(store.observe(gameState({ location: 'Mill-int' })), GuidanceUnavailableError);
    assert.equal(storage.bytes, damaged);
  });

  it('finds claims by subject and by mention, and continues a long result', async () => {
    const { store } = await openStore();
    await store.save({ claims: [claimInput({ mentions: [{ kind: 'character', id: 'Marta' }] }), claimInput({ subject: { kind: 'item', id: 'coat' } })] });
    const found = async (subject: Reference): Promise<number> => (await store.query({ subjects: [subject] })).claims.length;
    assert.deepEqual([await found({ kind: 'character', id: 'marta' }), await found({ kind: 'item', id: 'coat' }), await found({ kind: 'item', id: 'hat' })], [1, 1, 0]);
    for (let call = 0; call < 3; call++) {
      await store.save({ claims: Array.from({ length: 10 }, (_, index) => claimInput({ aspect: `long ${call} ${index}`, statement: 'word '.repeat(390) })) });
    }
    const seen: string[] = [];
    let after: number | null = 0;
    let pages = 0;
    while (after !== null) {
      const page: Awaited<ReturnType<ClaimStore['query']>> = await store.query({ after });
      seen.push(...page.claims.map(claim => claim.claimId));
      after = page.next;
      pages++;
    }
    assert.equal(new Set(seen).size, 32);
    assert.equal(seen.length, 32);
    assert.ok(pages > 1);
  });
});
