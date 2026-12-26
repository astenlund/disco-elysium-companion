import type { CoreResult, CoreWarning, PublishReceipt } from './core-client.ts';

export interface OperationalStatus { readonly state: 'unknown' | 'current'; readonly warnings: readonly CoreWarning[] }
const reaperCode = 'pipeline-reaper-discovery-limit-exceeded';
const cleanupCode = 'pipeline-cleanup-degraded';

export class OperationalObservation {
  private retainedRoots = new Set<'tmp' | 'state'>();
  private value: OperationalStatus = Object.freeze({ state: 'unknown', warnings: Object.freeze([]) });
  private observedResults = 0;

  get current(): OperationalStatus { return this.value; }
  /** Counts Publish results this observation validated and recorded, so a caller can tell a failure after its result was observed. */
  get observations(): number { return this.observedResults; }

  unavailable(): boolean { return this.replace('unknown', this.value.warnings); }

  observe(result: CoreResult<PublishReceipt>): boolean {
    const warnings = result.success ? result.value.warnings : result.warnings;
    // A cleanup warning concerns only the core's leftover files, so it does not cast doubt on the published state. It can hide
    // a discovery that did not finish, so such a receipt cannot clear a retained root.
    const discoveryVerified = result.success && !warnings.some(warning => warning.code === cleanupCode);
    const roots = new Set<'tmp' | 'state'>();
    for (const warning of warnings) {
      if (warning.code === reaperCode) {
        if (warning.detail !== 'tmp' && warning.detail !== 'state') { throw new Error('Operational warning contains an invalid reaper root.'); }
        roots.add(warning.detail);
      }
    }
    this.observedResults++;
    if (discoveryVerified) { this.retainedRoots = roots; }
    else { for (const root of roots) { this.retainedRoots.add(root); } }
    const merged = [...warnings];
    for (const root of this.retainedRoots) {
      if (!merged.some(warning => warning.code === reaperCode && warning.detail === root)) { merged.push({ code: reaperCode, detail: root }); }
    }
    return this.replace(result.success ? 'current' : 'unknown', merged);
  }

  private replace(state: OperationalStatus['state'], warnings: readonly CoreWarning[]): boolean {
    const seen = new Set<string>();
    const frozen = warnings.filter(warning => {
      const key = JSON.stringify([warning.code, warning.detail]);
      if (seen.has(key)) { return false; }
      seen.add(key);
      return true;
    }).map(warning => Object.freeze({ ...warning }));
    if (state === this.value.state && JSON.stringify(frozen) === JSON.stringify(this.value.warnings)) { return false; }
    this.value = Object.freeze({ state, warnings: Object.freeze(frozen) });
    return true;
  }
}

export function operationallyCurrent(value: OperationalStatus): boolean {
  return value.state === 'current' && !value.warnings.some(warning => warning.code === reaperCode);
}
