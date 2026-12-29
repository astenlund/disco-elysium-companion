import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

import { ClaimStore, type Guidance } from '../../src/guidance/claim-store.ts';
import { guidanceToolServer } from '../../src/guidance/claim-tools.ts';
import { runtimeTools } from '../../src/runtime-tools.ts';
import { claimInput, gameState, MemoryGuidanceStorage } from '../support/guidance.ts';

interface ToolAnswer { readonly text: string; readonly failed: boolean }

/** Connects a real client to the tool server over the store, and closes both after the action. */
async function withTools(guidance: Guidance, action: (call: (tool: string, input: Record<string, unknown>) => Promise<ToolAnswer>, client: Client) => Promise<void>): Promise<void> {
  const { instance } = guidanceToolServer(guidance);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test', version: '1' });
  await Promise.all([instance.connect(serverSide), client.connect(clientSide)]);
  try {
    await action(async (name, input) => {
      const result = await client.callTool({ name, arguments: input });
      const [content] = result.content as readonly { readonly type: string; readonly text: string }[];

      return { text: content?.text ?? '', failed: result.isError === true };
    }, client);
  } finally { await client.close(); }
}

async function openStore(): Promise<{ readonly store: ClaimStore; readonly storage: MemoryGuidanceStorage }> {
  const storage = new MemoryGuidanceStorage();
  const store = new ClaimStore(storage);
  await store.observe(gameState());

  return { store, storage };
}

describe('guidance tools', () => {
  it('offers exactly the two tools that the hook admits', async () => {
    const { store } = await openStore();
    await withTools(store, async (_, client) => {
      assert.deepEqual((await client.listTools()).tools.map(tool => tool.name).sort(), Object.values(runtimeTools).sort());
    });
  });

  it('saves a claim and returns it to a query', async () => {
    const { store } = await openStore();
    await withTools(store, async call => {
      const saved = await call(runtimeTools.save, { claims: [claimInput()], preferences: { add: ['  Be brief.  '] } });
      assert.equal(saved.failed, false, saved.text);
      const { claims, preferences } = JSON.parse((await call(runtimeTools.query, { subjects: [{ kind: 'task', id: 'TASK.find_lamp' }] })).text);
      assert.deepEqual([claims.length, claims[0].statement, preferences[0].text], [1, 'The task needs the coat.', 'Be brief.']);
    });
  });

  it('offers for a claim exactly the fields that the store keeps', async () => {
    const { store } = await openStore();
    await withTools(store, async (_, client) => {
      const save = (await client.listTools()).tools.find(tool => tool.name === runtimeTools.save);
      const { claims } = save?.inputSchema.properties as { readonly claims: { readonly items: { readonly properties: object } } };
      assert.deepEqual(Object.keys(claims.items.properties).sort(), Object.keys(claimInput()).sort());
    });
  });

  it('says that a claim was withheld, and nothing about it', async () => {
    const { store } = await openStore();
    await withTools(store, async call => {
      await call(runtimeTools.save, { claims: [claimInput({ spoiler: 'unsafe', statement: 'Secret ending.' })] });
      const { text } = await call(runtimeTools.query, {});
      assert.deepEqual(JSON.parse(text), { claims: [], withheld: true, next: null, preferences: [] });
    });
  });

  it('refuses a claim without a classification, without a source or with an unknown field, and saves nothing', async () => {
    const { store, storage } = await openStore();
    const { spoiler: _, ...unclassified } = claimInput();
    const writes = storage.writes;
    await withTools(store, async call => {
      assert.match((await call(runtimeTools.save, { claims: [{ ...claimInput(), replaces: 'f'.repeat(32) }] })).text, /unrecognized.*replaces/is);
      for (const claim of [unclassified, claimInput({ sources: [] }), { ...claimInput(), confidence: 'high' }, claimInput({ statement: '   ' })]) {
        assert.equal((await call(runtimeTools.save, { claims: [claim] })).failed, true, JSON.stringify(claim));
      }
      assert.equal((await call(runtimeTools.query, {})).failed, false);
    });
    assert.equal(storage.writes, writes);
  });

  it('tells the model how to correct a call, and hides the cause of an unexpected failure', async () => {
    const { store, storage } = await openStore();
    await withTools(store, async call => {
      const refused = await call(runtimeTools.save, { claims: [claimInput({ aspect: null })] });
      assert.equal(refused.failed, true);
      assert.match(refused.text, /needs an aspect and a value.*Correct the call/);
      storage.failure = new Error('C:/private/path');
      const failed = await call(runtimeTools.save, { claims: [claimInput()] });
      assert.deepEqual(failed, { text: 'The store of research could not be used, and nothing was saved.', failed: true });
      storage.bytes = Buffer.from('damaged');
      const damaged = await call(runtimeTools.query, {});
      assert.equal(damaged.failed, true);
      assert.match(damaged.text, /damaged/);
    });
  });
});
