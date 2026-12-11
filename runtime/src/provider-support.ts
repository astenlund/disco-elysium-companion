import path from 'node:path';

import type { SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import type { RuntimeConfig } from './config.ts';
import type { ProviderCapabilities } from './provider.ts';

export const pinnedSdkVersion = '0.3.289';
export const minimumVerbatimCli = [2, 1, 248] as const;

export class ProviderUnavailableError extends Error { override readonly name = 'ProviderUnavailableError'; }

export function assertDefaultProviderProfile(source: NodeJS.ProcessEnv): void {
  if (Object.keys(source).some(key => key.toUpperCase() === 'CLAUDE_CONFIG_DIR' && source[key] !== undefined)) {
    throw new ProviderUnavailableError('Inherited CLAUDE_CONFIG_DIR profile redirection is unsupported; the provider requires its default profile.');
  }
}

export function supportsVerbatim(version: unknown): boolean {
  if (typeof version !== 'string') { return false; }
  const match = /^([0-9]+)\.([0-9]+)\.([0-9]+)$/.exec(version);
  if (match === null || match[0] !== version) { return false; }
  const parts = match.slice(1).map(Number);
  if (!parts.every(Number.isSafeInteger)) { return false; }
  for (let index = 0; index < 3; index++) {
    if (parts[index]! !== minimumVerbatimCli[index]!) { return parts[index]! > minimumVerbatimCli[index]!; }
  }
  return true;
}

export function providerCapabilities(config: RuntimeConfig): ProviderCapabilities {
  return Object.freeze({ streamingText: true, dialogs: true, resume: true, interrupt: true, questionOverride: config.provider.questionOverride !== null && config.provider.model !== null && config.provider.effort !== null, compactionBoundaries: true });
}

// The CLI keeps its temporary root, including the settings watcher's fswatch
// probe, under CLAUDE_CODE_TMPDIR. The runtime sets that variable to this
// folder inside the .claude directory under the inherited USERPROFILE, and the
// CLI creates the folder itself. Whether that .claude directory is the CLI's
// own configuration directory is the premise described at
// providerTemporaryRoot below.
export const providerTemporaryFolder = 'companion-provider-tmp';

// The bundled CLI skips its background plugin and marketplace auto-update, which
// runs Git with the user's own configuration and SSH keys, when updates are
// disabled and FORCE_AUTOUPDATE_PLUGINS is unset. DISABLE_AUTOUPDATER also stops
// the CLI's self-update, which the pinned SDK version makes unwanted anyway.
const isolationFlags = ['CLAUDE_CODE_DISABLE_AUTO_MEMORY', 'CLAUDE_CODE_DISABLE_BUNDLED_SKILLS', 'DISABLE_AUTOUPDATER'] as const;

// Preserve opaque values after rejecting profile redirection, except that the
// host-session markers and the plugin auto-update override below are removed
// and the isolation flags and CLAUDE_CODE_TMPDIR replace any inherited value.
// Credentials remain provider-resolved.
export function providerEnvironment(source: NodeJS.ProcessEnv): Record<string, string> {
  assertDefaultProviderProfile(source);
  const folded = new Map<string, { key: string; value: string }>();
  for (const [key, value] of Object.entries(source)) {
    const canonical = key.toUpperCase();
    if (value !== undefined && !folded.has(canonical)) { folded.set(canonical, { key, value }); }
  }
  folded.delete('CLAUDECODE');
  folded.delete('CLAUDE_CODE_ENTRYPOINT');
  // SDK result declarations document automatic interrupted-turn replay under these
  // host flags. Only a fresh player submission can send work in this runtime.
  folded.delete('CLAUDE_CODE_RESUME_INTERRUPTED_TURN');
  folded.delete('CLAUDE_CODE_RESUME_REASON');
  folded.delete('FORCE_AUTOUPDATE_PLUGINS');
  for (const key of isolationFlags) { folded.set(key, { key, value: '1' }); }
  folded.set('CLAUDE_CODE_TMPDIR', { key: 'CLAUDE_CODE_TMPDIR', value: providerTemporaryRoot(folded.get('USERPROFILE')?.value) });
  return Object.fromEntries([...folded.values()].map(({ key, value }) => [key, value]));
}

// The temporary root follows the USERPROFILE that the child inherits, not this
// process's home. It falls inside the child's default profile if the bundled
// CLI resolves its home folder from that variable. A traced footprint run on
// 2026-12-03 saw the CLI use that profile, but there USERPROFILE named the
// account's own profile, so the run did not show which source the CLI reads
// (see .nightshift/reports/runtime-fswatch-redirect-trace-20261203.md).
function providerTemporaryRoot(userProfile: string | undefined): string {
  if (userProfile === undefined || !isFullyQualified(userProfile)) {
    throw new ProviderUnavailableError('The provider requires a USERPROFILE with a drive letter or UNC share to place its temporary folder in the default profile.');
  }

  return path.win32.join(userProfile, '.claude', providerTemporaryFolder);
}

// path.win32.isAbsolute also accepts a rooted path without a drive, such as
// \Users\name, which Windows resolves against the current drive. Only a drive
// root or a UNC share names one location regardless of the working directory.
function isFullyQualified(candidate: string): boolean {
  const root = path.win32.parse(candidate).root;

  return /^[A-Za-z]:[\\/]$/.test(root) || /^[\\/]{2}[^\\/]/.test(root);
}

// Only current SDK observations supply this label. Init metadata outranks its
// earlier initialization reply, even if asynchronous observation arrives later.
export class ProviderSource {
  private instance: string | null = null;
  private reported: string | null = null;
  private systemReported = false;

  get value(): string | null { return this.reported; }

  bind(instance: string | null): void { this.instance = instance; this.reported = null; this.systemReported = false; }

  observe(instance: string, source: unknown, origin: 'initialize' | 'system'): boolean {
    if (this.instance !== instance || typeof source !== 'string' || origin === 'initialize' && this.systemReported) { return false; }
    if (origin === 'system') { this.systemReported = true; }
    const changed = this.reported !== source;
    this.reported = source;
    return changed;
  }
}

export class PromptQueue implements AsyncIterable<SDKUserMessage> {
  private pending: SDKUserMessage | null = null;
  private waiter: ((result: IteratorResult<SDKUserMessage>) => void) | null = null;
  private ended = false;
  private iterating = false;

  push(message: SDKUserMessage): void {
    if (this.ended || this.pending !== null) { throw new Error('Provider prompt queue is not available for another message.'); }
    if (this.waiter !== null) {
      const resolve = this.waiter;
      this.waiter = null;
      resolve({ value: message, done: false });
    } else { this.pending = message; }
  }

  end(): void {
    this.ended = true;
    if (this.waiter !== null) {
      const resolve = this.waiter;
      this.waiter = null;
      resolve({ value: undefined, done: true });
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
    if (this.iterating) { throw new Error('Provider prompt queue already has its one consumer.'); }
    this.iterating = true;
    return {
      next: (): Promise<IteratorResult<SDKUserMessage>> => {
        if (this.waiter !== null) { return Promise.reject(new Error('Concurrent prompt reads are invalid.')); }
        if (this.pending !== null) {
          const message = this.pending;
          this.pending = null;
          return Promise.resolve({ value: message, done: false });
        }
        if (this.ended) { return Promise.resolve({ value: undefined, done: true }); }
        return new Promise(resolve => { this.waiter = resolve; });
      },
    };
  }
}
