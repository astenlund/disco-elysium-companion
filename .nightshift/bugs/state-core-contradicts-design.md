# State core contradicts its design

Reviewers and a separate agent found these contradictions on 2026-12-22 and 2026-12-23, during Nightshift run 38b74d11-e3c4-49b0-a1cc-e14ea069dce0, which replaced the PowerShell state core with the Go core. The [state extraction design](../features/state-extraction.md) asks for one behavior, and the Go core does something else. The PowerShell core did the same in every case except case 19, because the port copied its behavior. No case loses state.

## Decision

The user decided on 2026-12-23 that the core shall follow the design in the first eight cases. For each of the other twelve cases, the work on this entry first decides whether the code or the design text changes. For several of them the text is probably the one to change.

## The core shall follow the design

Skeptics confirmed cases 1 to 5. The controller of the run checked cases 6 to 8 in the design and in both cores.

1. `diff` prints `[freshness]` for a damaged, rejected or unreadable `current.json`. The design asks for `[missing-current]`, whose line tells the reader to run the update. Nothing is consumed in either case.
2. A turn that finds `current.json` unreadable and then replaces it gives no `pipeline-current-self-healed` warning.
3. A skill that only one of two digests has sets `hasUnrepresentedChanges`. The design counts it only as an added or removed skill. Nobody has found an ordinary save that causes this.
4. `saveGlob` distinguishes upper and lower case. The design asks for a comparison that ignores case.
5. When `current.json` cannot be read during the cache refresh after a consumption, the refresh fails with `cache-target-invalid`. `diff` then exits 1, although it printed and consumed the change. The design asks for the warning `consume-cache-fallback` and exit 0.
6. `update` and `watch` compare the new digest with a baseline of another adapter version, game or save folder. The design asks for an empty cached diff and the warning `pipeline-baseline-content-invalid`. The cached diff is only for diagnosis, and a consuming read refuses such a baseline.
7. `watch` keeps running when its configuration is invalid at the start, and it reports the failure at every poll. The design asks for exit 1.
8. `diff -Peek` prints an empty diff without a note when there is no usable baseline. It also compares with a baseline that a consuming read would refuse. The design asks for a note about the reset.

## Decide between the code and the text

The controller checked case 19 in the design and in both cores. Nobody checked the other eleven after the agent had reported them, so confirm each one first.

9. The members of `last-processed.json` are named `saveFile` and `savedAt`, where the design says `name` and `lastWriteTimeUtc`.
10. A digest of another schema, adapter version, game, folder or save gives `document-invalid`, where the design lists five separate reasons.
11. A failed command is reported without its exit code, and a timeout without its limit. The design allows both details.
12. A turn does not look again after a cycle that failed after its commit, although the design allows another pass for a save that arrived meanwhile.
13. `diff` prints `[freshness]` when `current.json` disappears or becomes stale while the command waits for the lock.
14. A `current.json` of another schema counts as invalid and not as stale, so `diff` does not name the update as the remedy.
15. The watcher gives no note about damaged bookkeeping.
16. `watch` and `last-eventful-span` accept a relative root. For a root that does not exist, they and `diff` print the line about maintenance.
17. An object below `extra` that only one digest has is reported as a whole, and not member by member. The Disco Elysium adapter has a fixed set of members there.
18. The core refuses a configured path that contains a token of digits only.
19. A diff that fails its own check during the walk is a fault of the core. The Go core gives the class `protocol` for contradictory values and `compare` for a wrong form, and the PowerShell core gave the opposite. The design contradicts itself here. Section 7.2, which `core/digest-schema.md` repeats word for word, asks for `compare` in both cases. Section 7.4 asks for `protocol` when a diff does not follow from its pair of digests, as the Go core does. Decide which section is right, and correct the other one and its copy.
20. A save that grows beyond the size limit after the second pass over the source, but before the last look at its metadata, is reported as changed. Only the next attempt gives the size as the reason. Growth during the copy or during one of the hashes gives the size at once. The design asks for the size as the reason in every case.

## Places where the design is unclear

The agent also reported 13 places where the design is unclear, or where its text and its list of reasons differ. The most visible one concerns the first `update` in a new folder, which gives no `pipeline-current-self-healed` warning for an absent `current.json`. One passage of the design asks for that warning, and another passage does not. The other 12 are not recorded here.

## Status

Settled on 2026-12-24 and archived in [`BUGS_HISTORY.md`](../BUGS_HISTORY.md). The sections above describe the state before that.

- **The design text changed** for six contradictions, so that it describes what the core does: the member names of `last-processed.json`, the single reason `document-invalid`, the missing exit code and time limit in the report of a failed command, the silence of the watcher about damaged bookkeeping, an object below `extra` that is reported as a whole, and the refusal of a configured path with a token of digits only.
- **The code changed** for all other contradictions. A diff that fails its own check during the walk now always gets the class `compare`, and section 7.4 of the design no longer says otherwise.

The places where the design is unclear were not part of this work.
