import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';

import { NativeOperationError } from '../src/admission.ts';
import { openBackend } from '../src/backend/index.ts';
import { resolvePrincipal } from '../src/core-client.ts';
import { asInteger, isObject, type JsonValue } from '../src/json.ts';
import { companionFixture } from './support/companion.ts';
import { testHelperImage } from './support/native-helper.ts';
import { testChildEnvironment } from './support/contained-environment.ts';

type CoreOperation = 'Publish' | 'Settlement' | 'Consumer';
interface CoreOutput { readonly exitCode: number | null; readonly stdout: string; readonly stderr: string }

test('the helper validates real consumer, publication and settlement replies, success and failure, through validateCore', { timeout: 180000 }, async () => {
  // Arrange
  const fixture = await companionFixture('runtime-owned-empty');
  let backend: Awaited<ReturnType<typeof openBackend>> | null = null;
  try {
    backend = await openBackend({ childEnvironment: testChildEnvironment(), nativeImage: await testHelperImage(), companionRoot: fixture.root });
    const opened = backend;
    const runCore = async (script: string, args: readonly string[]): Promise<CoreOutput> => {
      const result = await opened.supervisor.run('core', { command: 'pwsh', args: ['-NoProfile', '-File', path.join(fixture.root, 'core', script),
        '-CompanionRoot', fixture.root, ...args], cwd: fixture.root }, 60000);
      await opened.supervisor.verifyQuiescent('core');
      return { exitCode: result.exitCode, stdout: result.stdout.toString('utf8'), stderr: result.stderr.toString('utf8') };
    };
    const validate = (operation: CoreOperation, core: CoreOutput): Promise<JsonValue> => opened.inspector.native('validateCore', { operation, ...core });
    const succeeded = async (operation: CoreOperation, core: CoreOutput): Promise<Record<string, JsonValue>> => {
      const reply = await validate(operation, core);
      assert.ok(isObject(reply) && reply['success'] === true && reply['class'] === null && reply['reason'] === null, `${operation} did not validate as a success.`);
      assert.ok(isObject(reply['data']));
      return reply;
    };

    // Act
    const consumer = await runCore('Set-CompanionConsumer.ps1', ['-Owner', 'runtime']);
    const consumerReply = await succeeded('Consumer', consumer);
    const refusal = await validate('Consumer', { ...consumer, stdout: 'invalid receipt' }).then(() => null, (error: unknown) => error);
    const published = await runCore('Publish-StateEvent.ps1', ['-Adapter', 'stub', '-Principal', await resolvePrincipal(opened.inspector), '-RequireRecord']);
    const publication = await succeeded('Publish', published);
    const data = publication['data'] as Record<string, JsonValue>;
    const sequence = asInteger(data['sequence']);
    assert.ok(typeof data['logicalOutboxId'] === 'string' && sequence !== undefined && sequence > 0);
    const record = path.join(fixture.root, 'state', 'outbox', `event-${String(sequence).padStart(16, '0')}.json`);
    const observed = await opened.inspector.native('eventMetadata', { root: fixture.root, requestsJson: JSON.stringify([{ path: record, sequence }]), source: true });
    assert.ok(isObject(observed) && Array.isArray(observed['documents']) && isObject(observed['documents'][0]));
    const recordSha256 = observed['documents'][0]['sha256'];
    assert.ok(typeof recordSha256 === 'string');
    const settled = await runCore('Set-StateEventSettlement.ps1', ['-LogicalOutboxId', data['logicalOutboxId'], '-RecordSha256', recordSha256, '-JournalId', 'journal', '-EventId', 'event']);
    const settlement = await succeeded('Settlement', settled);
    const conflicting = await runCore('Set-StateEventSettlement.ps1', ['-LogicalOutboxId', data['logicalOutboxId'], '-RecordSha256', 'f'.repeat(64), '-JournalId', 'journal', '-EventId', 'event']);
    const failure = await validate('Settlement', conflicting);

    // Assert
    assert.equal((consumerReply['data'] as Record<string, JsonValue>)['owner'], 'runtime');
    assert.ok(refusal instanceof NativeOperationError && refusal.code === 'coreReplyInvalid', 'A reply the grammar refuses was not refused with coreReplyInvalid alone.');
    assert.ok(typeof publication['targetIdentitySha256'] === 'string' && /^[0-9a-f]{64}$/.test(publication['targetIdentitySha256']));
    assert.equal((settlement['data'] as Record<string, JsonValue>)['outcome'], 'settled');
    assert.equal(conflicting.exitCode, 1);
    assert.ok(isObject(failure) && failure['success'] === false && typeof failure['class'] === 'string' && typeof failure['reason'] === 'string',
      'A core failure line did not validate as a failure with its class and reason.');
    assert.ok(isObject(failure['data']) && failure['data']['outcomeClass'] === failure['class']);
  } finally {
    if (backend !== null) { await backend.shutdown(true); }
    await fixture.close();
  }
});

test('chat startup validates its own core calls through validateCore', { timeout: 180000 }, async () => {
  // Arrange
  const fixture = await companionFixture('runtime-owned-empty');
  let backend: Awaited<ReturnType<typeof openBackend>> | null = null;
  try {
    backend = await openBackend({ childEnvironment: testChildEnvironment(), nativeImage: await testHelperImage(), companionRoot: fixture.root });
    const helper = backend.supervisor.nativeHelper;
    const request = helper.request.bind(helper);
    const validations: string[] = [];
    helper.request = async (op, fields, budgetMs) => {
      const reply = await request(op, fields, budgetMs);
      if (op === 'validateCore') { validations.push(`${String(fields['operation'])}:${reply.status}`); }
      return reply;
    };

    // Act
    const startup = await backend.startup({ kind: 'chat' });

    // Assert
    assert.equal(startup.notOwner, false);
    assert.equal(startup.requiredWorkCompleted, true, 'Chat startup did not complete its required core work.');
    assert.ok(validations.length > 0 && validations.every(entry => entry.endsWith(':ok')), `Startup core calls were not all validated through validateCore: ${validations.join(', ')}`);
  } finally {
    if (backend !== null) { await backend.shutdown(true); }
    await fixture.close();
  }
});
