# Quick wins

Refactors ready to land when time allows. A quick win is always ready for its own pickup, but features and bugs may still list it as a prerequisite.

This file is **one of four repo-local indexes** agents consult on demand when relevant (alongside `FEATURES.md`, `BUGS.md`, `PATTERNS.md`). Active entries are kept inline, organized under thematic `##` sections you invent as work emerges. When a quick win lands or is retired, append its entry to [`QUICK_WINS_HISTORY.md`](QUICK_WINS_HISTORY.md), marking a retirement as such, then walk the `**Requires:**` lines in `FEATURES.md` and `BUGS.md` that reference it as `FEATURES.md` describes for a shipped or retired feature and run `/nightshift:ready`; do not move it within this file. Negative-knowledge findings (approaches attempted and reverted) are first-class promotion candidates from the history to the relevant `.nightshift/patterns/<slug>.md` Cautionary tales sections.

Readiness and graduation are not approval. Agree meaningful commitments through an investigated understanding readback or concise spec; preserve valid agreement through compatible corrections and compaction.

Capture shorthand: name the refactor, describe the current smell in a sentence or two, sketch the preferred shape. A reader should be able to start work from the entry alone. Anchor entries on identifiers that survive refactors -- symbol names, entry titles, commit hashes, config keys -- never on line numbers, plan-phase ordinals, bullet positions, or temporal qualifiers ("new", "recent"): a precise locator that rots misleads harder than a coarse one that holds.

**After adding a new entry, run `/nightshift:ready`** from the repo root to confirm it parses as a quick-wins work item against the real grammar in `skills/ready/ready.js`. Quick wins carry neither a `**Requires:**` nor an `**External:**` line, and ready reports one written on a quick win as a notice; the other failure mode to catch is an entry that doesn't parse as a `- ` bullet or `###` heading (ready reports it as a prose-only-section notice) while you can still fix it in the same session.

Backlog prose is one paragraph or one bullet per physical line, never hard-wrapped at a column: a search hit then shows the whole entry, the parsers anchor on whole lines, and an edit shows as one changed line instead of a reflowed block. `/nightshift:ready` reports a hard-wrapped file as a notice so it can receive a scoped repair before handover, such as the targeted unwrap `/nightshift:init-backlog` describes, run on request against the files ready names; inspect the repair's diff and run `/nightshift:ready` again afterwards, since a join can change a hyphenated word or a path without a notice.

**Before adding an entry, look for a feature to fold it into.** If an active feature in `FEATURES.md` would remove or rewrite the lines the fix touches, so that the fix would not survive the feature in its current form, add the fix as one line under that feature record's `## Carried fixes` heading, beginning with the name of the slice whose work removes those lines when the feature is sliced, giving the observed failure, its location, what the replacement must do and a link to the evidence, and create no entry here. When the feature would remove only part of what the fix changes, and that part fails and can be verified on its own, carry that part the same way and add an entry here for the rest that names the part carried and links the feature's `## Carried fixes` heading, while the carried line links its evidence rather than that entry, so either can ship first; a fix whose parts cannot be separated stays whole. A feature that merely touches the same module does not qualify, and neither does an Exploring draft, which has not settled what it replaces. A repeat adds a date to that line, never a paragraph. A tenuous match, or a feature invented so there is somewhere to fold into, means an entry here as before. A defect that blocks runs now gets the smallest stopgap, noted on its carried line, without an entry of its own. `FEATURES.md` describes how carried fixes ship and what happens to them when a feature is retired.

## Coordinator MVP follow-ups

These user-tracked cleanups came from Nightshift run cffcf94d-49be-4cab-afcb-3fad1dabfd95. The summaries name deferred work; the run retains the original findings and evidence. None was fixed by this tracking edit.

- **Tool-boundary fixture attribution.** Credit direct native admission tests for path containment and keep hook-to-native integration marked unverified.
- **Coordinator documentation accuracy sweep.** Recheck recorded minor documentation gaps against current code and correct only the claims that remain stale.
- **Private verification provenance.** State attempt selection criteria, cite supporting artifacts, and preserve attempt-specific results before reruns.
- **Generated client fixture evidence.** Modernize or retire the ignored full-session fixture before using it as acceptance evidence.

## Dialog-free guidance follow-ups

This follow-up came from Nightshift run ac748dd8-30e7-4b9f-ad2a-5208d747b801, which probed opening guidance with dialogs refused. It waits on the user's decision below.

- **Guidance answers without dialogs.** When a session's client offers no dialogs, the runtime's tool guard (`runtime/src/tool-boundary.ts`) still lists `AskUserQuestion` to the model and denies each call. In four runs of the earlier cache-fallback probe with `--dialogs=refused` on 2026-12-08, recorded in the [provider verification record](reports/runtime-provider-verification.md), two of the three next-step openings called the refused tool before writing any prose. Each then answered with text options alone, without the situation brief that `runtime/instructions/runtime-mode.md` requires on a session opening, the requested receipts or the notice that earlier save history was not checked. The two runs that made no dialog call kept all three. No current client lacks dialogs, because `runtime/src/provider-support.ts` always reports them, so the case arises only once such a client exists. The user decides the shape first: say in the runtime-mode instructions how to answer when dialogs are unavailable, stop offering the dialog tool to a session without dialogs, or both. Then make the change and run `runtime/test/live/probe-hosted-guidance.ts --dialogs=refused` to confirm that the brief holds.

## Plugin refresh follow-ups

This user-tracked follow-up came from Nightshift run 2ef16061-a411-46c5-a31d-674903d5f507, which switched off the hosted CLI's plugin auto-update. The tracking edit did not fix it.

- **Provider Git configuration isolation.** At startup the hosted CLI still reads the user's global Git configuration, `~/.gitconfig` and the file it includes from `C:/Sync`: `claude.exe` reads `~/.gitconfig` itself, and its repository-detection `git` calls read the global configuration. The [plugin refresh suppression report](reports/runtime-plugin-refresh-suppression-20261211.md) shows that these reads happen only at startup and never reach `~/.ssh`, and the user accepted them as a residual on 2026-12-11. Assess whether `providerEnvironment` in `runtime/src/provider-support.ts` can give the provider an isolated Git configuration, for example through `GIT_CONFIG_GLOBAL` and `GIT_CONFIG_NOSYSTEM`, without changing the Git status context that the CLI shows the model, and check whether `claude.exe`'s own read honors those variables. Then make the change with a test and a traced confirmation, or record why the runtime cannot.

## History

Implemented quick wins are archived in [`QUICK_WINS_HISTORY.md`](QUICK_WINS_HISTORY.md), consulted only on demand so the active backlog above stays scannable. When a quick win lands or is retired, append its entry there rather than to this file.
