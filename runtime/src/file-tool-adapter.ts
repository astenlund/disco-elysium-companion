import path from 'node:path';

import type { PathAdmission, PathInspector } from './admission.ts';
import { FileOperationGuard, type FileAdmission } from './file-operation.ts';
import { fileToolRequest } from './file-tool-input.ts';
import { takeInstanceGuard, type InstanceGuard } from './guard.ts';
import type { ProviderProcessOwner } from './claude-provider.ts';
import { ToolBoundary, type FileTool } from './tool-boundary.ts';

/** The playthrough research cache, the only file Read and Write admit, relative to the companion root. */
export const researchCacheComponents = Object.freeze(['memory', 'projects', 'playthrough-guidance-research.md']);
// One batch carries every admission of a call; the guard's own five-second preflight deadline still bounds the whole call.
const cacheAdmissionTimeoutMs = 4000;

export interface FileToolAdapterOptions {
  readonly companionRoot: string;
  readonly inspector: PathInspector;
  readonly supervisor: ProviderProcessOwner;
  readonly isActive: (instance: string, session: string) => boolean;
  readonly dialogsAvailable: () => boolean;
}

// Read and Write are admitted for the research cache only, each after its traced footprint verification; every other
// file operation, and a Read or Write of any other file, stays refused until its own verification passes. Write only
// overwrites the existing cache: a missing cache or parent is refused, so admission never lets Write create anything.
// Web tools and client dialogs retain their own decisions.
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
      verifyFileCompletion: (tool, admission, observedInput, _succeeded, signal) => this.fileCompleted(tool, admission, observedInput, signal) });
  }

  private get cachePath(): string { return path.win32.join(this.options.companionRoot, ...researchCacheComponents); }

  private async admitFile(tool: FileTool, input: unknown, signal: AbortSignal): Promise<FileAdmission | null> {
    if (tool === 'Read') { return this.admitRead(input, signal); }
    if (tool === 'Write') { return this.admitWrite(input, signal); }

    return null;
  }

  /**
   * Admits a Read only when the requested file and the research cache are, after fresh object admission, the same ordinary
   * file with one link. The canonical input names the cache's admitted path and keeps offset and limit; pages is refused.
   */
  private async admitRead(input: unknown, signal: AbortSignal): Promise<FileAdmission | null> {
    const request = fileToolRequest(this.options.companionRoot, 'Read', input);
    if (request === null || Object.hasOwn(request.input, 'pages')) { return null; }
    const [cache, target] = await this.options.inspector.inspectMany(this.options.companionRoot, [this.cachePath, request.target], false, cacheAdmissionTimeoutMs);
    if (signal.aborted || cache === undefined || target === undefined || !FileToolAdapter.sameCacheFile(cache, target)) { return null; }
    const canonicalInput: Record<string, unknown> = { file_path: cache.path };
    for (const field of ['offset', 'limit']) { if (Object.hasOwn(request.input, field)) { canonicalInput[field] = request.input[field]; } }

    return { canonicalInput: Object.freeze(canonicalInput), evidence: Object.freeze({ tool: 'Read', path: cache.path, volume: cache.volume, identity: cache.identity }) };
  }

  /**
   * Admits a Write only as an overwrite of the existing research cache: the requested file and the cache must be the same
   * ordinary file with one link, below an existing parent directory whose identity completion compares again. The canonical
   * input names the cache's admitted path and carries the requested content unchanged.
   */
  private async admitWrite(input: unknown, signal: AbortSignal): Promise<FileAdmission | null> {
    const request = fileToolRequest(this.options.companionRoot, 'Write', input);
    if (request === null) { return null; }
    const parentPath = path.win32.dirname(this.cachePath);
    const [cache, target, parent] = await this.options.inspector.inspectMany(this.options.companionRoot, [this.cachePath, request.target, parentPath], false,
      cacheAdmissionTimeoutMs);
    if (signal.aborted || cache === undefined || target === undefined || parent === undefined || !FileToolAdapter.sameCacheFile(cache, target)
      || parent.kind !== 'directory' || parent.volume === null || parent.identity === null) { return null; }

    return { canonicalInput: Object.freeze({ file_path: cache.path, content: request.input['content'] }),
      evidence: Object.freeze({ tool: 'Write', path: cache.path, volume: cache.volume, parentPath: parent.path, parentVolume: parent.volume, parentIdentity: parent.identity }) };
  }

  private static sameCacheFile(cache: PathAdmission, target: PathAdmission): boolean {
    return cache.kind === 'file' && cache.links === 1 && target.kind === 'file' && target.links === 1 && cache.volume !== null && cache.identity !== null
      && cache.volume === target.volume && cache.identity === target.identity;
  }

  private async fileCompleted(tool: FileTool, admission: FileAdmission, observedInput: unknown, signal: AbortSignal): Promise<boolean> {
    if (admission.evidence['tool'] !== tool || observedInput === null || typeof observedInput !== 'object') { return false; }
    const observed = observedInput as Record<string, unknown>;
    if (observed['file_path'] !== admission.canonicalInput['file_path']) { return false; }
    // A Read stages nothing, so its correlated success or failure finishes its footprint when it ran the admitted input.
    if (tool === 'Read') { return true; }
    if (tool !== 'Write' || observed['content'] !== admission.canonicalInput['content']) { return false; }

    return this.writeCompleted(admission, signal);
  }

  /**
   * A Write renames its staging file over the cache, which gives the cache a new identity. Completion therefore requires the
   * parent recorded at admission, by volume and identity, and an ordinary single-link file at the cache path on that volume.
   * A parent that was removed and natively recreated after admission, or any failed inspection, leaves the guard uncertain.
   */
  private async writeCompleted(admission: FileAdmission, signal: AbortSignal): Promise<boolean> {
    const parentPath = admission.evidence['parentPath'];
    const cachePath = admission.canonicalInput['file_path'];
    if (typeof parentPath !== 'string' || typeof cachePath !== 'string') { return false; }
    try {
      const [parent, cache] = await this.options.inspector.inspectMany(this.options.companionRoot, [parentPath, cachePath], false, cacheAdmissionTimeoutMs);

      return !signal.aborted && parent !== undefined && cache !== undefined && parent.kind === 'directory' && parent.volume === admission.evidence['parentVolume']
        && parent.identity === admission.evidence['parentIdentity'] && cache.kind === 'file' && cache.links === 1 && cache.volume === admission.evidence['volume'];
    } catch {
      return false;
    }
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
