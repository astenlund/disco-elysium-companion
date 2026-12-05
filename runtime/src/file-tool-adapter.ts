import path from 'node:path';

import type { PathInspector } from './admission.ts';
import { FileOperationGuard, type FileAdmission } from './file-operation.ts';
import { fileToolRequest } from './file-tool-input.ts';
import { takeInstanceGuard, type InstanceGuard } from './guard.ts';
import type { ProviderProcessOwner } from './claude-provider.ts';
import { ToolBoundary, type FileTool } from './tool-boundary.ts';

/** The playthrough research cache, the only file Read admits, relative to the companion root. */
export const researchCacheComponents = Object.freeze(['memory', 'projects', 'playthrough-guidance-research.md']);
// Two admissions share one batch; the guard's own five-second preflight deadline still bounds the whole call.
const cacheAdmissionTimeoutMs = 4000;

export interface FileToolAdapterOptions {
  readonly companionRoot: string;
  readonly inspector: PathInspector;
  readonly supervisor: ProviderProcessOwner;
  readonly isActive: (instance: string, session: string) => boolean;
  readonly dialogsAvailable: () => boolean;
}

// Read is admitted for the research cache only, after its traced footprint verification; every other file
// operation, and a Read of any other file, stays refused until its own verification passes. Web tools and client
// dialogs retain their own decisions.
export class FileToolAdapter {
  private readonly options: FileToolAdapterOptions;
  private readonly namespace: InstanceGuard | null;
  private readonly operations: FileOperationGuard;

  private constructor(options: FileToolAdapterOptions, namespace: InstanceGuard | null) {
    this.options = options;
    this.namespace = namespace;
    this.operations = new FileOperationGuard(namespace ?? { held: false });
  }

  static async create(options: FileToolAdapterOptions): Promise<FileToolAdapter> {
    let adapter: FileToolAdapter | null = null;
    let namespace: InstanceGuard | null = null;
    try {
      const root = await options.inspector.inspect(options.companionRoot, options.companionRoot);
      if (root.kind === 'directory') { namespace = await takeInstanceGuard(root.path, () => adapter?.operations.namespaceLost(), 'file-tools'); }
    } catch { /* Unavailable ownership denies file tools without disabling chat. */ }
    adapter = new FileToolAdapter(options, namespace);
    if (namespace !== null) {
      try { await options.supervisor.verifyQuiescent('provider'); adapter.operations.admitQuiescentNamespace(); }
      catch { adapter.operations.namespaceLost(); }
    }
    return adapter;
  }

  boundary(providerInstance: string): ToolBoundary {
    return new ToolBoundary({ providerInstance, fileOperations: this.operations, isActive: this.options.isActive,
      dialogsAvailable: this.options.dialogsAvailable,
      admitFile: (tool, input, signal) => this.admitFile(tool, input, signal),
      verifyFileCompletion: async (tool, admission, observedInput) => FileToolAdapter.readCompleted(tool, admission, observedInput) });
  }

  /**
   * Admits a Read only when the requested file and the research cache are, after fresh object admission, the same ordinary
   * file with one link. The canonical input names the cache's admitted path and keeps offset and limit; pages is refused.
   */
  private async admitFile(tool: FileTool, input: unknown, signal: AbortSignal): Promise<FileAdmission | null> {
    if (tool !== 'Read') { return null; }
    const request = fileToolRequest(this.options.companionRoot, 'Read', input);
    if (request === null || Object.hasOwn(request.input, 'pages')) { return null; }
    const cachePath = path.win32.join(this.options.companionRoot, ...researchCacheComponents);
    const [cache, target] = await this.options.inspector.inspectMany(this.options.companionRoot, [cachePath, request.target], false, cacheAdmissionTimeoutMs);
    if (signal.aborted || cache === undefined || target === undefined) { return null; }
    if (cache.kind !== 'file' || cache.links !== 1 || target.kind !== 'file' || target.links !== 1 || cache.volume === null || cache.identity === null
      || cache.volume !== target.volume || cache.identity !== target.identity) { return null; }
    const canonicalInput: Record<string, unknown> = { file_path: cache.path };
    for (const field of ['offset', 'limit']) { if (Object.hasOwn(request.input, field)) { canonicalInput[field] = request.input[field]; } }

    return { canonicalInput: Object.freeze(canonicalInput), evidence: Object.freeze({ tool: 'Read', path: cache.path, volume: cache.volume, identity: cache.identity }) };
  }

  /** A Read stages nothing, so its correlated success or failure finishes its footprint when it ran the admitted input. */
  private static readCompleted(tool: FileTool, admission: FileAdmission, observedInput: unknown): boolean {
    if (tool !== 'Read' || admission.evidence['tool'] !== 'Read' || observedInput === null || typeof observedInput !== 'object') { return false; }

    return (observedInput as Record<string, unknown>)['file_path'] === admission.canonicalInput['file_path'];
  }

  async providerTerminated(instance: string): Promise<void> {
    await this.options.supervisor.verifyQuiescent('provider');
    this.operations.providerTerminated(instance);
  }

  async verifyQuiescent(): Promise<void> {
    await this.options.supervisor.verifyQuiescent('provider');
    await this.options.inspector.idle();
    if (this.operations.identity !== null) { throw new Error('File-operation completion is unverified.'); }
  }

  async close(): Promise<void> {
    await this.verifyQuiescent();
    await this.release();
  }

  /**
   * Releases the namespace without another proof. Graceful shutdown calls it last, after the host verified tool quiescence
   * and the backend proved every role quiescent and observed the helper service's exit, so no helper remains to repeat it.
   */
  async release(): Promise<void> {
    this.operations.namespaceLost();
    await this.namespace?.release();
  }
}
