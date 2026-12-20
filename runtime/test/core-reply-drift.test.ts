import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { isObject, parseStrictJson, type JsonValue } from '../src/json.ts';
import { containedEnvironment } from './support/contained-environment.ts';
import { startTestHelper } from './support/native-helper.ts';

const execute = promisify(execFile);
const repository = path.resolve(fileURLToPath(new URL('../../', import.meta.url)));
const corpusPath = path.join(repository, 'runtime/native/helper/internal/corereply/testdata/parity/corpus.json');
const oracleScript = fileURLToPath(new URL('./fixtures/Invoke-CoreReplyOracle.ps1', import.meta.url));

interface CorpusEntry { readonly name: string; readonly operation: string; readonly exitCode: number; readonly stdout: string; readonly stderr: string; readonly envelope: boolean }
interface OracleResult { readonly name: string; readonly admitted: boolean; readonly class: string | null; readonly reason: string | null; readonly data: string | null }
interface Registries {
  readonly reasons: Record<string, Record<string, string[]>>;
  readonly recordKinds: string[];
  readonly detailAtoms: Record<string, string[]>;
  readonly receiptWarnings: string[];
  readonly operationalWarnings: string[];
  readonly receiptOutcomes: string[];
  readonly settlementOutcomes: string[];
  readonly consumerOwners: string[];
  readonly previousOwners: string[];
  readonly consumptionStates: string[];
  readonly lockStages: Record<string, string[]>;
  readonly reaperWarningDetails: string[];
}

const warningsOf = (data: JsonValue | undefined): JsonValue[] => isObject(data) && Array.isArray(data['warnings']) ? data['warnings'] : [];
const warningCodes = (data: JsonValue | undefined): string[] => warningsOf(data).flatMap(warning => isObject(warning) && typeof warning['code'] === 'string' ? [warning['code']] : []);
const textField = (data: JsonValue | undefined, field: string): string[] => isObject(data) && typeof data[field] === 'string' ? [data[field]] : [];

// The core sources are the reply grammar's authority: the helper must decide every corpus entry outside the runtime's envelope
// rules as the core's own readers do, and the corpus must exercise every entry of the registries the grammar reads.
test('the helper reply grammar matches the core readers on the corpus and the corpus covers every core registry', { timeout: 240000 }, async () => {
  // Arrange
  const corpus = JSON.parse(await fs.readFile(corpusPath, 'utf8')) as CorpusEntry[];
  const contained = await containedEnvironment(repository, 'core-reply-drift-');
  const helper = await startTestHelper();
  try {
    const oraclePath = path.join(contained.scratch, 'oracle.json');
    await execute('pwsh', ['-NoProfile', '-File', oracleScript, '-CorpusPath', corpusPath, '-OutputPath', oraclePath],
      { env: contained.environment, windowsHide: true, timeout: 180000, maxBuffer: 1 << 20 });
    const oracle = JSON.parse(await fs.readFile(oraclePath, 'utf8')) as { results: OracleResult[]; registries: Registries };
    const entries = new Map(corpus.map(entry => [entry.name, entry]));

    // Act
    const replies = new Map<string, JsonValue | null>();
    for (const result of oracle.results) {
      const entry = entries.get(result.name)!;
      const reply = await helper.request('validateCore', { operation: entry.operation, exitCode: entry.exitCode, stdout: entry.stdout, stderr: entry.stderr }, 30000);
      replies.set(result.name, reply.status === 'ok' ? reply.result : null);
    }

    // Assert
    assert.equal(oracle.results.length, corpus.filter(entry => !entry.envelope).length);
    for (const result of oracle.results) {
      const reply = replies.get(result.name) ?? null;
      assert.equal(reply !== null, result.admitted, `${result.name}: the helper and the core reader disagree on admission.`);
      if (reply === null || !isObject(reply)) { continue; }
      assert.equal(reply['class'], result.class, `${result.name}: class differs from the core reader.`);
      assert.equal(reply['reason'], result.reason, `${result.name}: reason differs from the core reader.`);
      assert.deepEqual(reply['data'], parseStrictJson(Buffer.from(result.data!, 'utf8')), `${result.name}: data differs from the core reader.`);
    }
    const admitted = oracle.results.filter(result => result.admitted);
    for (const [operation, classes] of Object.entries(oracle.registries.reasons)) {
      for (const [className, reasons] of Object.entries(classes)) {
        for (const reason of reasons) {
          assert.ok(admitted.some(result => entries.get(result.name)!.operation === operation && result.class === className && result.reason === reason),
            `The corpus exercises no admitted ${operation} failure of class ${className} with reason ${reason}.`);
        }
      }
    }
    const dataOf = (name: string): JsonValue | undefined => { const reply = replies.get(name); return isObject(reply) ? reply['data'] : undefined; };
    const successes = (operation: string): OracleResult[] => admitted.filter(result => entries.get(result.name)!.operation === operation && result.class === null);
    const failures = admitted.filter(result => result.class !== null);
    const receiptCodes = new Set(successes('Publish').flatMap(result => warningCodes(dataOf(result.name))));
    const operationalCodes = new Set(failures.flatMap(result => warningCodes(dataOf(result.name))));
    const values = (results: OracleResult[], field: string): Set<string> => new Set(results.flatMap(result => textField(dataOf(result.name), field)));
    const receiptKinds = values(successes('Publish'), 'kind');
    for (const kind of oracle.registries.recordKinds) { assert.ok(receiptKinds.has(kind), `The corpus exercises no admitted receipt of record kind ${kind}.`); }
    const coverage: [string[], Set<string>, string][] = [
      [oracle.registries.receiptOutcomes, values(successes('Publish'), 'outcome'), 'receipt outcome'],
      [oracle.registries.settlementOutcomes, values(successes('Settlement'), 'outcome'), 'settlement outcome'],
      [oracle.registries.consumerOwners, values(successes('Consumer'), 'owner'), 'consumer owner'],
      [oracle.registries.previousOwners, values(successes('Consumer'), 'previousOwner'), 'consumer previous owner'],
      [oracle.registries.consumptionStates, values(failures, 'consumptionState'), 'diagnostic consumption state'],
    ];
    for (const [registry, exercised, label] of coverage) {
      for (const value of registry) { assert.ok(exercised.has(value), `The corpus exercises no admitted ${label} ${value}.`); }
    }
    for (const [operation, stages] of Object.entries(oracle.registries.lockStages)) {
      const exercised = values(failures.filter(result => entries.get(result.name)!.operation === operation), 'lockStage');
      for (const stage of stages) { assert.ok(exercised.has(stage), `The corpus exercises no admitted ${operation} failure with lock stage ${stage}.`); }
    }
    const reaperDetails = new Set(admitted.flatMap(result => warningsOf(dataOf(result.name)))
      .flatMap(warning => isObject(warning) && warning['code'] === 'pipeline-reaper-discovery-limit-exceeded' ? textField(warning, 'detail') : []));
    for (const detail of oracle.registries.reaperWarningDetails) { assert.ok(reaperDetails.has(detail), `The corpus exercises no admitted reaper warning detail ${detail}.`); }
    const details = failures.flatMap(result => textField(dataOf(result.name), 'detail'));
    for (const [reason, atoms] of Object.entries(oracle.registries.detailAtoms)) {
      for (const atom of atoms) {
        assert.ok(details.some(detail => detail.startsWith(`${reason} [`) && new RegExp(`[[,]${atom}=`).test(detail)), `The corpus exercises no admitted ${reason} detail carrying the atom ${atom}.`);
      }
    }
    for (const code of oracle.registries.receiptWarnings) { assert.ok(receiptCodes.has(code), `The corpus exercises no admitted receipt warning ${code}.`); }
    for (const code of oracle.registries.operationalWarnings) { assert.ok(operationalCodes.has(code), `The corpus exercises no admitted diagnostic warning ${code}.`); }
  } finally {
    await helper.close();
    await contained.remove();
  }
});
