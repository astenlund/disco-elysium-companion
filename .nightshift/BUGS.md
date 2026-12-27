# Bugs

Known bugs awaiting attention. Short entries live here; bugs that need more than a few lines of description graduate to a dedicated file under `.nightshift/bugs/<slug>.md`; keep the entry here consistent with that file.

This file is **one of four repo-local indexes** agents consult on demand when relevant (alongside `QUICK_WINS.md`, `FEATURES.md`, `PATTERNS.md`). When a bug is fixed or retired, append its entry to [`BUGS_HISTORY.md`](BUGS_HISTORY.md); do not keep a `## Fixed` section inline.

Readiness and graduation are not approval. Agree meaningful commitments through an investigated understanding readback or concise spec; preserve valid agreement through compatible corrections and compaction.

Backlog prose is one paragraph or one bullet per physical line, never hard-wrapped at a column: a search hit then shows the whole entry, the parsers anchor on whole lines, and an edit shows as one changed line instead of a reflowed block. `/nightshift:ready` reports a hard-wrapped file as a notice so it can receive a scoped repair before handover, such as the targeted unwrap `/nightshift:init-backlog` describes, run on request against the files ready names; inspect the repair's diff and run `/nightshift:ready` again afterwards, since a join can change a hyphenated word or a path without a notice.

**Before adding an entry, look for a feature to fold it into.** If an active feature in `FEATURES.md` would remove or rewrite the lines the fix touches, so that the fix would not survive the feature in its current form, add the fix as one line under that feature record's `## Carried fixes` heading, beginning with the name of the slice whose work removes those lines when the feature is sliced, giving the observed failure, its location, what the replacement must do and a link to the evidence, and create no entry here. When the feature would remove only part of what the fix changes, and that part fails and can be verified on its own, carry that part the same way and add an entry here for the rest that names the part carried and links the feature's `## Carried fixes` heading, while the carried line links its evidence rather than that entry, so either can ship first; a fix whose parts cannot be separated stays whole. A feature that merely touches the same module does not qualify, and neither does an Exploring draft, which has not settled what it replaces. A repeat adds a date to that line, never a paragraph. A tenuous match, or a feature invented so there is somewhere to fold into, means an entry here as before. A defect that blocks runs now gets the smallest stopgap, noted on its carried line, without an entry of its own. `FEATURES.md` describes how carried fixes ship and what happens to them when a feature is retired.

## Requires lines

**Every open bug entry carries a `**Requires:**` line** declaring what must be in place before the fix can land. Dependencies are declared here, never in the breakout file. Comma-separated on one physical line, same shape as `FEATURES.md` (the parser joins a wrapped line, but the line discipline above forbids wrapping):

- A markdown link to a feature, quick win, or bug. The reference is a current blocker; under the walk-and-remove convention below, a satisfied dependency is edited out of the line at the moment it ships or is fixed.
- The literal word `none.` if the fix is unblocked. An empty label is a structural error; `none.` is the only empty form.

Bare text in `**Requires:**` is a structural error. An external primitive (driver release, vendor support, user decision) goes on a separate, optional `**External:**` line directly below it, same grammar; `none.`, an empty label, or a link in it is a structural error. Every structural error names its remedy.

A missing `Requires:` line is a structural error. `/nightshift:ready` parses these lines. History entries carry neither line.

**After adding a new entry (or a bug breakout file), run `/nightshift:ready`** from the repo root to confirm the new entry parses and its `**Requires:**` line resolves against the real grammar in `skills/ready/ready.js`. A malformed line (wrapped without the parser's join rule, a misplaced `none.`, a broken or ambiguous link target, or a missing line entirely) otherwise sits in the backlog until the next readiness pass surfaces it.

**When a bug is fixed or retired**, move its entry to [`BUGS_HISTORY.md`](BUGS_HISTORY.md) with a brief note on the fix and the commit it landed in, or the reason for retirement, never recording a retired bug as fixed; drop its `Requires:` and `External:` lines in the move. If the bug had its own file, keep the file in place as a historical record of the diagnosis.

**Then walk every other `**Requires:**` line in `FEATURES.md` and `BUGS.md`** and remove references to the just-fixed bug: if it was the only item on the line, set the line to `**Requires:** none.`. Mirror of the `FEATURES.md` walk-and-remove convention; `/nightshift:ready` never has to consult `BUGS_HISTORY.md` to resolve dependencies. A retired bug satisfies nothing: re-decide each reference to it as `FEATURES.md` describes for a retired feature. Run `/nightshift:ready` after the move to confirm the walk left no stale reference.

## Open

(The reputation-mapping observability entry was resolved 2026-08-12 via the documented option-b narrowing and archived in [`BUGS_HISTORY.md`](BUGS_HISTORY.md); its diagnosis file [`bugs/mapper-reputation-observability.md`](bugs/mapper-reputation-observability.md) remains as the historical record. The duplicate-vendor / misspelled-entry / bad-initial-value clauses it names are spec-deferred, not open bugs.)

### A read during a file replacement failed once with "invalid argument"

This bug has low priority, because it was seen only once. On 2026-12-24, during a run of all tests of the state core, `TestReplacementsUnderOpenReadersShowOnlyWholeVersions` in `core/native/nativefs/replace_test.go` reported "a reader failed: invalid argument". The test made 1200 replacements and 404658 complete reads in total, and its output does not show when the error came. The test passed in every later run of that day. The cause is unknown. One explanation, which nobody has confirmed, is that the `syscall` package of Go returns this error when a Windows call fails but reports the error code 0. Nobody knows whether the test or the code that it tests is at fault. The test reads through `ReadUpTo`, which the core also uses to read its state files. If such a read met the same error, the file would count as unreadable once. If the failure returns, record which call failed and the error code that Windows reported, and decide on a repair from that evidence.

**Requires:** none.

### A failed renewal of the Go helper ignores whether the process ended

This bug has low priority, because its likely harm is one leftover process. The runtime renews its Go helper process after a fixed number of requests. When the new process starts but fails its handshake, `launch()` in `runtime/src/native-helper.ts` stops that process and ignores whether `stop()` observed its exit. `replace()` then starts another process with the unused restart. The [Go native helper](features/runtime-powershell-dependency.md) design says that the helper is exhausted when the runtime cannot observe an exit. Make `launch()` pass on whether it observed the exit, and make `replace()` treat the helper as exhausted when it did not, as it already does for a replacement that fails after its handshake. Add one test with the scripted service. The same fix corrects the comment on the `exhausted` getter, which names conditions that do not exhaust the helper: say that exhaustion is one-way, and refer to the design for the conditions. An independent reviewer found this by reading the code in Nightshift run 2ac9718a-0c20-4dec-b2a1-87ad8b746da3, and a skeptic confirmed it. Nobody has reproduced it.

**Requires:** none.

### An interrupted write can leave a recovery event without its link to its repair

This bug has low priority, because it needs a crash between two writes and an old outbox record that the core has not removed yet, although the journal no longer holds its event. When a later repair adds an earlier recovery event to the journal again, the drain in `runtime/src/backend/kernel.ts` appends the event first and writes its `attemptRef` in a second write. If the process stops between the two writes, the next start finds the event and never adds the `attemptRef`, although the retained handoff in the later repair's record still holds it. The [runtime design](features/companion-execution-runtime.md) asks the runtime to complete that link. The later record also keeps the settlement data, so no loss of game state is known. When the next start finds the event without its link, copy the link from the retained handoff, and add a test that stops the process between the two writes. An independent reviewer found this by reading the code in Nightshift run 2ac9718a-0c20-4dec-b2a1-87ad8b746da3, and a skeptic confirmed it and proposed this repair. Nobody has reproduced it.

**Requires:** none.

## Startup prototype deferred bugs

These findings belong to the private healthy-startup branch. They remain separate from its safety and timing acceptance gates.

### [Suppressed provider readiness readout](bugs/runtime-suppressed-provider-ready.md)

A correction can leave a status-only snapshot labeled provider ready, or after an invalidated initial start indefinitely starting or reconnecting, once input authority has been suppressed; preserve the no-input gate while correcting the readout.

**Requires:** [Coordinator startup latency](features/runtime-startup-latency.md).

### [Early input lost during verified attachment](bugs/runtime-async-attach-input-loss.md)

Text entered while the asynchronous attachment proof is pending can be lost before the readline listener is registered.

**Requires:** [Coordinator startup latency](features/runtime-startup-latency.md).

## History

Fixed bugs are archived in [`BUGS_HISTORY.md`](BUGS_HISTORY.md), loaded on demand only (not at session start) so the active list above stays scannable. When a bug is fixed, append its entry there rather than to this file, AND walk every other `**Requires:**` line in `FEATURES.md` / `BUGS.md`: remove the now-satisfied reference (if it was the only one, set the line to `**Requires:** none.`). The active `Requires:` lines describe what is *currently* blocking, so `/nightshift:ready` never has to consult the history file; the dependency graph settles as bugs are fixed. The bug's breakout record, when present, stays in place and gains a status note saying it was fixed and archived; records archived before 2026-10-24 carry no such note, and for them the history entry is authoritative.

When you retire a bug that has a breakout record, update the status in that record. Say that the bug was retired and archived, and give the reason for retirement.
