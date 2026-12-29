import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { it } from 'node:test';

import { openBackend } from '../../src/backend/index.ts';
import type { RuntimeBackend } from '../../src/backend/api.ts';
import { guidanceFile } from '../../src/guidance/claim-store.ts';
import { utcNow } from '../../src/json.ts';
import { companionFixture } from '../support/companion.ts';
import { withChat } from '../support/chat.ts';
import { testChildEnvironment } from '../support/contained-environment.ts';
import { claimInput } from '../support/guidance.ts';
import { testNativeImages } from '../support/native-helper.ts';
import { writeStubSave } from '../support/stub-adapter.ts';

/** What the Disco Elysium adapter adds to a digest and the store reads. */
const gameExtra = (checks: readonly string[]) => ({ party: { kimInParty: false, cunoInParty: false }, thoughts: { known: [], cooking: [], fixed: [], forgotten: [] },
  whiteChecks: { seenOnly: checks.length, failed: 0, retryable: 0, listed: Object.fromEntries(checks.map(id => [id, { skill: 'Logic', status: 'seenOnly', owner: null }])) } });

it('a turn whose acquisition writes notes is delivered and acknowledged', { timeout: 600000 }, async () => {
  const fixture = await companionFixture('runtime-owned-empty');
  try {
    // Arrange
    await writeStubSave(fixture.root, 'b', 4, 2, gameExtra(['first']));

    // Act
    const [first, second] = await withChat(fixture.root, async chat => {
      const outcome = { kind: 'completed', text: 'Answer.' } as const;

      return [await chat.turn(outcome), await chat.turn(outcome)] as const;
    });

    // Assert: the second turn delivers no event again, so the first was acknowledged.
    assert.equal(first.state?.extra.case.clues, 2);
    assert.ok(first.events.length > 0);
    assert.deepEqual(second.events, []);
    const data = path.join(fixture.root, 'runtime-data');
    const document = (await fs.readdir(data, { recursive: true })).find(name => path.basename(name) === guidanceFile);
    assert.ok(document);
    assert.deepEqual(JSON.parse(await fs.readFile(path.join(data, document), 'utf8')).checks.map((check: { id: string }) => check.id), ['first']);
  } finally { await fixture.close(); }
});

it('the real backend judges stored claims by the state of the latest acquisition, also after a restart', { timeout: 600000 }, async () => {
  const fixture = await companionFixture('runtime-owned-empty');
  const diagnostics: string[] = [];
  let backend: RuntimeBackend | null = null;
  const open = async (): Promise<RuntimeBackend> => {
    const opened = await openBackend({ childEnvironment: testChildEnvironment(), nativeImages: await testNativeImages(), companionRoot: fixture.root,
      onDiagnostic: (phase, error) => { if (phase.startsWith('guidance')) { diagnostics.push(`${phase}: ${String(error)}`); } } });
    backend = opened;
    assert.equal((await opened.startup({ kind: 'chat' })).requiredWorkCompleted, true);

    return opened;
  };
  const acquire = (opened: RuntimeBackend, interactionId: string) => opened.acquire({ interactionId, requestReceivedAt: utcNow() });
  try {
    // Arrange: a save that lists one check, and a claim that also names a check of a later save.
    await writeStubSave(fixture.root, 'b', 4, 1, gameExtra(['first']));
    const first = await open();
    await assert.rejects(first.guidance.save({ claims: [claimInput()] }), /state is unavailable/, 'No turn has acquired a state yet.');
    await acquire(first, 'e'.repeat(32));
    const subject = { kind: 'task', id: 'TASK.one' } as const;
    await first.guidance.save({ claims: [claimInput({ subject, mentions: [{ kind: 'check', id: 'first' }] }),
      claimInput({ subject, aspect: 'later', mentions: [{ kind: 'check', id: 'second' }] })], preferences: { add: ['Be brief.'] } });

    // Act and assert: only what the save has shown is released.
    const before = await first.guidance.query({});
    assert.deepEqual([before.claims.map(claim => claim.aspect), before.withheld], [['required item'], true]);
    await writeStubSave(fixture.root, 'c', 3, 1, gameExtra(['second']));
    await acquire(first, 'a'.repeat(32));
    assert.deepEqual((await first.guidance.query({})).claims.map(claim => claim.aspect), ['required item', 'later']);
    const document = path.join(first.scope.dataRoot, guidanceFile);
    const stored = await fs.readFile(document);
    await first.shutdown(true); backend = null;

    // A restart admits the document into the data folder and still knows the check that the newest save no longer lists.
    const second = await open();
    await acquire(second, 'f'.repeat(32));
    const after = await second.guidance.query({});
    assert.deepEqual([after.claims.length, after.withheld, after.preferences.map(({ text }) => text)], [2, false, ['Be brief.']]);
    assert.deepEqual(await fs.readFile(document), stored, 'An acquisition without news leaves the document alone.');

    // A digest without the parts that the store reads leaves the turn intact and withholds every claim.
    await writeStubSave(fixture.root, 'd', 2, 1);
    assert.equal((await acquire(second, 'b'.repeat(32))).freshness.state, 'fresh');
    assert.deepEqual(await second.guidance.query({}).then(({ claims, withheld }) => [claims.length, withheld]), [0, true]);
    assert.deepEqual(diagnostics, []);

    // A damaged document costs the claims, and neither the turn nor the document.
    await fs.writeFile(document, 'damaged');
    await writeStubSave(fixture.root, 'e', 1, 1, gameExtra(['third']));
    assert.equal((await acquire(second, 'c'.repeat(32))).disclosureOnly, false);
    await assert.rejects(second.guidance.query({}), /damaged/);
    assert.equal(await fs.readFile(document, 'utf8'), 'damaged');
    assert.equal(diagnostics.length, 1);
  } finally {
    await (backend as RuntimeBackend | null)?.shutdown(true);
    await fixture.close();
  }
});
