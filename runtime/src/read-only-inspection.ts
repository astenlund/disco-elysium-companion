import path from 'node:path';

import { DataRootUnavailableError, PathInspector } from './admission.ts';
import { newIdentity } from './identity.ts';
import type { JsonValue } from './json.ts';
import type { HelperOperation, NativeHelper } from './native-helper.ts';
import { ProcessSupervisor, type ProcessIdentity } from './process.ts';

class CommandInspector extends PathInspector {
  private accepting = true;

  override native(op: HelperOperation, fields: Record<string, unknown>, timeoutMs = 30000): Promise<JsonValue> {
    if (!this.accepting) { return Promise.reject(new DataRootUnavailableError('Read-only inspection has closed.')); }
    return super.native(op, fields, timeoutMs);
  }

  stop(): void { this.accepting = false; }
}

export interface ReadOnlyInspection {
  readonly inspector: PathInspector;
  readonly parentIdentity: ProcessIdentity;
  supervisorFor(canonicalScope: string): ProcessSupervisor;
  close(): Promise<void>;
}

// Status and pre-identity admission get a per-command supervisor namespace apart from
// the live writer's scope. It is only a name; no directory or scope is created.
// The helper belongs to the caller, which closes it.
export async function createReadOnlyInspection(companionRoot: string, helper: NativeHelper, childEnvironment?: NodeJS.ProcessEnv): Promise<ReadOnlyInspection> {
  const namespace = path.join(companionRoot, '.tmp', `inspection-${process.pid}-${newIdentity()}`);
  const supervisor = await ProcessSupervisor.create(namespace, helper, undefined, childEnvironment);
  const inspector = new CommandInspector(supervisor);
  // The inspection launches no process, so closing it only stops new requests.
  return Object.freeze({ inspector, parentIdentity: supervisor.parentIdentity(), supervisorFor: (canonicalScope: string) => supervisor.forScope(canonicalScope),
    close: () => { inspector.stop(); return Promise.resolve(); } });
}
