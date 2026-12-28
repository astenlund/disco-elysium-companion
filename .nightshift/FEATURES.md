# Features

Product-level feature ideas captured during brainstorming. Each entry points at a standalone file under `.nightshift/features/<slug>.md` with the full design sketch. Check this index before proposing new feature directions in the same territory.

This file is **one of four repo-local indexes** agents consult on demand when relevant (alongside `QUICK_WINS.md`, `BUGS.md`, `PATTERNS.md`). Each entry here is a short paragraph summary plus a `**Requires:**` line, an optional `**External:**` line, and optionally a `**Slices:**` block (formal MVP plus continuations; see `## Slicing` below). For features that are partially done without a formal slice breakdown, describe the partial progress in the entry's own prose: there is no separate marker convention for "partially shipped". The detailed design lives in the linked file; keep the summary here consistent with it. When sibling feature files start duplicating a shared concern, promote an umbrella feature record that hosts it and trim the siblings to what differs; a concern that spans feature families belongs in `PATTERNS.md` instead. When a feature (or a slice of a sliced feature) ships, or a feature is retired, append its entry to [`FEATURES_HISTORY.md`](FEATURES_HISTORY.md); do not keep an `## Implemented` section inline.

Readiness and graduation are not approval. Agree meaningful commitments through an investigated understanding readback or concise spec; preserve valid agreement through compatible corrections and compaction.

Backlog prose is one paragraph or one bullet per physical line, never hard-wrapped at a column: a search hit then shows the whole entry, the parsers anchor on whole lines, and an edit shows as one changed line instead of a reflowed block. `/nightshift:ready` reports a hard-wrapped file as a notice so it can receive a scoped repair before handover, such as the targeted unwrap `/nightshift:init-backlog` describes, run on request against the files ready names; inspect the repair's diff and run `/nightshift:ready` again afterwards, since a join can change a hyphenated word or a path without a notice.

## Requires lines

**Every feature index entry carries a `**Requires:**` line** declaring the upstream gates that block the feature. Dependencies are declared here, never in the breakout file. The line is comma-separated and stays on one physical line (the parser joins a wrapped line, but the line discipline above forbids wrapping). Each item is one of two forms:

- A markdown link to a feature, quick win, or bug entry tracked in one of the four indexes. The reference is a current blocker; under the walk-and-remove convention below, a satisfied dependency is edited out of the line at the moment it ships, so `/nightshift:ready` treats every in-backlog reference as actively blocking.
- The literal word `none.` if there are no upstream gates. An empty label is a structural error; `none.` is the only empty form.

Bare text in `**Requires:**` is a structural error. External primitives (an SDK feature, infrastructure capability, library, hardware, a user decision) go on a separate, optional `**External:**` line directly below it, with the same comma-separated grammar: `**External:** vendor SDK 3.0, hardware enclosure.` Absence is its only empty form, so `none.`, an empty label, or a markdown link in it is a structural error (a link parked there would be invisible to the walk-and-remove convention). A link means an item that is entirely a markdown link; prose that merely contains a link is bare text. `/nightshift:ready` classifies a work unit with at least one in-backlog blocker as Blocked with its externals noted parenthetically, and a work unit with externals and no blocker as External. Every structural error names its remedy.

A missing `Requires:` line is a structural error: every entry must say something. Silence is not the same as `none.`; it indicates the dependency review hasn't been done. The `/nightshift:ready` skill parses these lines to compute the unblocked work set.

**After adding a new entry (or a feature breakout file), and after graduating a draft from `## Exploring`, run `/nightshift:ready`** from the repo root so the bundled `skills/ready/ready.js` validates the post-edit backlog. A new entry must parse and its `**Requires:**` line must resolve. A graduation is incomplete until the selected entry is absent from `exploring`, the selected entry or its unshipped slice work units appear in `ready`, `blocked`, or `external`, the selected entry has no structural error or notice, and the transition introduced no new structural error or notice. Surface pre-existing unrelated problems again, but they do not alone block that graduation. A failed parser invocation, missing work index, missing active classification, selected-entry problem, or newly introduced problem stops graduation until corrected and rechecked.

Downstream relationships (this feature **enables** what) are not encoded structurally. They can be derived by walking the upstream graph in reverse, and over-codifying them creates a second source of truth that drifts. Mention downstream relationships in design prose where they aid understanding.

**Carve-outs:** sections like `## Working hypotheses`, `## Staging`, `## Future directions (not yet designed)`, `## Author tooling`, and `## Exploring` describe pre-feature material (orienting prose, shipping order, shallow placeholders, workflow notes, exploratory brainstorms) rather than ready-to-implement entries. Items in those sections do not carry `Requires:` lines (or, in `## Exploring`'s case, may carry them as historical artifacts only). `/nightshift:ready` ignores the bulleted sections entirely and keeps `## Exploring` out of the readiness set, reporting every draft in a separate list with a linked title and brief context; `/nightshift:exploring` renders them in full. Working hypotheses / Staging / Future directions (not yet designed) / Author tooling are bulleted rather than `###` headings, so the `###`-only candidate filter handles them naturally; `## Exploring` holds `###` entries, collected as drafts and never classified.

Concrete entry shape inside the index. The example shows a feature link, a quick-win link, and an External line to show both lines; a real entry only includes whatever it actually depends on:

```markdown
### [<Feature name>](features/slug.md)

<Short paragraph summary.>

**Requires:** [other-feature](features/other-feature.md), [shared helper extraction](QUICK_WINS.md#shared-helper-extraction).
**External:** some external primitive.
```

**When a feature is implemented or retired**, move its index entry to [`FEATURES_HISTORY.md`](FEATURES_HISTORY.md), marking a retired feature as retired, never as shipped, with the reason; drop its `Requires:` and `External:` lines in the move (history entries don't need them). The feature file stays in place as a historical design record.

**Then walk every other `**Requires:**` line in `FEATURES.md` and `BUGS.md`** and remove references to the just-shipped feature: if it was the only item on the line, set the line to `**Requires:** none.`. This keeps `Requires:` lines as a literal record of what is *currently* blocking and means `/nightshift:ready` never needs to consult the history file. A retired feature satisfies nothing: for each entry that references it, decide whether that entry still needs the work, then point the reference at the entry that now carries it, move the need to an `**External:**` line, or remove the reference with a sentence in the entry's prose saying why it no longer applies. Run `/nightshift:ready` after the move to confirm the walk left no stale reference.

**Partially-implemented features** have two routes. If the shipped and remaining work is scoped clearly enough to name a named MVP plus named continuations, use the formal `**Slices:**` block described in `## Slicing` below; `/nightshift:ready` then expands per-slice work units and downstream features can reference specific slices via the `[Feature: slice-name]` link suffix. If the shipped work is real but not yet sliceable (e.g., one layer landed, remaining layers are a wishlist not a planned breakdown), describe the partial progress in the entry's own prose without any special markers. `/nightshift:ready` treats such entries as the `**Requires:**` line dictates; partial progress is editorial context for the reader, not a machine-readable signal.

## Slicing

Features that bundle multiple shippable layers under one design split into a named **MVP** plus one or more **continuations**. The MVP is the smallest surface that unblocks downstream features whose `Requires:` line points at this feature; continuations layer extensions on top.

A sliced feature entry carries a `**Slices:**` block listing each slice (MVP first, then continuations) with one or two sentences on what each delivers. The entry's `**Requires:**` line reflects the *next-to-ship* slice (initially MVP).

After MVP ships, the MVP entry moves to [`FEATURES_HISTORY.md`](FEATURES_HISTORY.md); the MVP bullet in the parent's `**Slices:**` block is struck through with a pointer to the history file; the parent entry stays in its themed section; the top-level `**Requires:**` and `**External:**` lines advance to the next-to-ship slice's gates; and every other `**Requires:**` line in `FEATURES.md` / `BUGS.md` that referenced the just-shipped slice (bare-link defaults to MVP) is edited to drop the now-satisfied reference. When later continuations have independent gates (they can ship in any order rather than sequentially), each slice bullet may carry inline `**Requires:**` and `**External:**` annotations for documentation. Example shape post-MVP:

````
**Slices:**

- ~~MVP - floating-reference core.~~ (Shipped; see FEATURES_HISTORY.md.)
- **Re-anchor events.** Manual UI re-anchor + `AnchorEvent` plumbing.
- **Late-join replay.** `GetSessionHistory` pull endpoint.
- **`RepertoireChordSource`.** Drop-in replacement consuming chart repertoire.
  **Requires:** [chart-repertoire](features/chart-repertoire.md).

**Requires:** none.
````

Downstream features that need a specific continuation (not just the MVP) encode the slice name in the link's display text:

```
[feature-title: continuation name](features/slug.md)
```

A link without a `: slice-name` suffix resolves to the MVP: the default unblock point.

As each slice ships, append a line to `FEATURES_HISTORY.md`:

```
- [Feature title: slice name](features/slug.md): brief note.
```

The parent entry stays in its themed section until the **last** slice ships, at which point it graduates with the final history line.

Slices are not retired one at a time, since a struck bullet reads as shipped. Dropping an unshipped slice changes the feature's design, so re-slice the entry as a whole, as this section defines a slicing from scratch, with a first bullet the others build on that depends on no other slice of the feature and no cycle among the rest, and review everything that depends on its slices before removing the dropped bullet: the gates of every remaining unshipped slice, which must name anything the dropped slice would have supplied, since the implicit MVP gate carries nothing over, with the top-level `**Requires:**` and `**External:**` lines advanced to the new first unshipped slice's gates as when a slice ships, since they are the only gates `/nightshift:ready` reads for it; the carried fixes that name a slice, each reassigned to a remaining slice or triaged again as when a feature is retired; and every `**Requires:**` line elsewhere that links the feature, since a bare link resolves to whichever bullet is first, or one of its slices, each re-decided as a retired feature's references are under `## Requires lines`. Record in the entry's prose why the slice was dropped. When no unshipped slice remains, the parent moves to the history file with an entry naming the slices that shipped and those dropped, and each carried fix still in its record, named or not, is triaged again as when a feature is retired; a feature retired with slices still unshipped moves there as a retired feature. Run `/nightshift:ready` once the edit, and any move to the history file, is done.

`/nightshift:ready` reads the top-level `**Requires:**` and `**External:**` lines and any inline `**Requires:**` and `**External:**` annotations on slice bullets, then reports each unshipped slice as a separate work unit (`[Feature title: slice name]`). A slice is "unshipped" when its bullet in the `**Slices:**` block is *not* struck through; the strikethrough is the live slice-status indicator that `/nightshift:ready` reads. The **first unshipped slice** (top-most non-struck bullet) uses the top-level lines as its gates; other unshipped slices use their inline annotations if present, or have no extra gates if no annotation. All non-MVP slices **implicitly depend on MVP being struck through**, regardless of top-level or inline gates; a continuation is never reported as Ready while MVP is unshipped. A slice may declare an inline `**Requires:**` pointing at another slice of the same feature via the suffixed-link form, useful when one continuation builds directly on another; resolve the reference by checking whether the target slice's bullet is struck through. Keep a feature's slice dependencies acyclic, counting the top-level lines, inline annotations and the implicit MVP gate together: `/nightshift:ready` does not detect a cycle among the slices of one feature, so slices that wait on each other stay Blocked while its check passes. As each slice ships, append its entry to `FEATURES_HISTORY.md`, strike through its bullet in the parent's `**Slices:**` block, advance the top-level `**Requires:**` and `**External:**` lines to the new next-to-ship slice's gates (dropping `**External:**` when that slice declares none), and walk every other `**Requires:**` line in `FEATURES.md` / `BUGS.md` to drop now-satisfied references.

## Folding fixes into features

A fix that an active feature would make obsolete is carried by that feature instead of becoming a quick win or bug entry; `QUICK_WINS.md` and `BUGS.md` give the rule for when a fix qualifies. The feature's breakout record lists each such fix as one top-level `- ` bullet under a `## Carried fixes` heading, giving the observed failure, its location, what the replacement must do and a link to the evidence; on a sliced feature the bullet begins with the name of the slice whose work removes the fix's lines, as its `**Slices:**` bullet names it, and a colon. A repeat adds a date to that line, never a paragraph. `/nightshift:ready` counts the bullets at column 0 under each level-two ATX `## Carried fixes` heading, up to the next level-one or level-two heading and outside fences and raw HTML, and shows the count beside the feature when it is ready, so carried fixes become a signal for what to build next; on a sliced feature the count covers the whole record and appears beside each ready slice. An Exploring draft carries no fixes, since it has not settled which code it replaces, and ready reports a notice for a draft whose record has any.

A feature's readback or spec covers every carried fix, its acceptance covers every carried fix, and its history entry lists them when it ships. On a sliced feature each slice does this instead for the carried lines that name it, and those lines leave the record when that slice ships; the next slice's readback assigns a slice to any line that names none. A fix can also be split when the feature would remove only part of what it changes: the carried line holds that part and links its evidence rather than the entry that keeps the rest, so either can ship first, and when the feature, or the slice the line names, ships, that entry's pointer to the carried part is removed. When a feature is retired, deferred indefinitely or marked won't fix, each carried fix is triaged again on its own merits: if it still describes a live defect, it rejoins the entry it was split from while that entry is active, or otherwise becomes a quick win or bug entry; if not, it is dropped with a one-line reason in the feature's history entry.

## Companion runtime

### [Companion execution runtime](features/companion-execution-runtime.md)

Host the persistent agent session, supervise the existing state core, own the single consuming diff reader and durable state-event handoff, and execute background work configured by domain features. The runtime owns stable play-session identity, interaction IDs, capability-pending and projection-pending recovery, typed adapter handoff ordering, and the resumable adapter-handoff identity and gate. The already-shipped turn-context acquisition bridge (now `core/companion-core.exe turn-context`, state-extraction spec section 7.5) carried live consumption at dark MVP delivery; an explicit real-root handover to the runtime followed on 2026-10-13. An absent consumer-ownership marker (state-extraction spec section 7.6) defaults to the bridge, a valid marker selects exactly one owner, and the bridge remains available for explicit release until the user directs its retirement. The bridge is not part of the slice breakdown below. Declared design seams are settled and specified in the [runtime-work-projection-persistence-boundaries pattern](patterns/runtime-work-projection-persistence-boundaries.md): durable domain outbox and runtime journal ownership, play-session lifecycle, playthrough identity (signed-in Windows principal), process recovery, and the session-host seam.

**Slices:**

- ~~Single-session state coordinator (MVP).~~ (Locally delivered dark; see [FEATURES_HISTORY.md](FEATURES_HISTORY.md).) A user-directed real-root runtime handover and live chat restart smoke test followed on 2026-10-13; the save-change, crash-redelivery and bridge-release live claims in the governing design remain unprobed.
- **Play-session lifecycle.** Watch the adapter's game process, mint one `playSessionId` per sitting, accept the sign-off command, emit durable session-end events bound to a runtime-owned `sessionCloseId`, keep the close tombstone, reconcile process identity at startup, and start a fresh agent session per sitting.
- **Domain command and projection host.** Admit interactions in order, route domain commands, schedule domain deadlines, signal runtime start, drain registered domain outboxes with `outboxSettlement`, keep the session-end reaction ledger, rebind and acquire projections, and run the journal-repair and maintenance handshakes that domain features such as Session focus consume.
  **Requires:** [Companion execution runtime: Play-session lifecycle](features/companion-execution-runtime.md).
- **Background work broker.** Execute domain-supplied work with bounded concurrency, priority, cancellation, retry, offline handling, and coordinated shutdown. The broker knows how to run and persist attempts, never what is useful, player-visible, or spoiler-safe.
- **Adapter catalog and session isolation.** Enumerate installed adapters and isolate agent sessions, state-event journals, domain persistence, and user preferences by (adapter, signed-in principal). A single-adapter runtime can ship before this generalization.
- **Proactive notice delivery.** Deliver domain-produced, spoiler-projected notices between questions; preserve ordering with pending state events and ordinary responses; retain notices until acknowledged by a presentation client.
- ~~Research cache read access.~~ (Shipped; see FEATURES_HISTORY.md.)
- ~~Research cache write access.~~ (Shipped; see FEATURES_HISTORY.md.)
- **Native file-tool enablement.** Extend the admission design to address the remaining design inputs the 2026-11-21 footprint traces recorded, pass the file-tool isolation live claim against the pinned SDK for the operations and widened boundaries this slice admits (a cache-only pass from the earlier steps does not cover them), then, after the research cache read and write steps admit `Read` and `Write` for the cache only, admit `Glob`, `Grep` and `Edit`, which the write step kept in file-tool scope, under the designed object-admission contract and widen `Read` and `Write` to their full tool-table boundaries, and rewrite the runtime-mode instructions for admitted and still-refused operations; each operation stays refused until its own verification passes, and a failed widening leaves the cache-only admission in place while the research cache exists.

**Requires:** none.

### [Coordinator startup latency](features/runtime-startup-latency.md)

Reduce `chat` startup latency. The [Go native helper](features/runtime-powershell-dependency.md) MVP replaced the startup metadata and mutation workers of the [three-worker execution slice](features/runtime-startup-execution-30.md), its compiled selector and its selected images with one long-lived helper service, and its core-reply slice replaced the warm core-reply worker with the service's `validateCore` request. The target is healthy client attachment within 30 seconds for routine clean starts, including a newly detected save requiring publication and settlement, and acknowledged-binding restarts; healthy recovery retains 180 seconds. Degraded and status-only attachments are measured separately, and safety checks are never skipped to meet a clock. The last live measurement, a timestamped launch the user supplied before the helper MVP, reached a fresh, ready chat prompt in 54.721 seconds. On 2026-11-16 private copied-root runs with a synthetic provider and no provider prestart, first through scratch harnesses and then through the committed gate harness, attached healthy new-save starts in 12.8 to 19.5 seconds with one attempt at 26.3 seconds, and acknowledged restarts in 5.2 to 7.0 seconds; the gate harness passed the private gates for enabled-watcher recovery (healthy in 5.4 to 8.0 seconds), the not-owner exit, provider-start refusal, a real warm core-reply worker failure before its first reply, and both branches of the 120-second interaction gate, and the worker failure exposed a supervisor stop race fixed in `b0cfbcc` ([gate evidence](reports/runtime-startup-gate-evidence-20261116.md)). Two recovery paths, after a worker kill during acquisition and after a turn fails at the interaction gate, left a correction that only an acknowledged turn clears; by the user's decision they counted their first acknowledged turn toward the 180-second recovery bound, and since the bug "Recovery needs extra starts or a turn before it is healthy" was fixed on 2026-11-16, two filtered gate runs met it for both on the first restart. The core-reply slice of the Go native helper removed the worker, and with it the worker-kill recovery path and its two gate cases. Since 2026-12-21 the gate harness kills the publisher core call during startup acquisition in their place, and by the user's decision of that day the recovery after it also counts its first acknowledged turn; a filtered gate run met it. The design's direct source and pre-guard write proof was discharged by the user on 2026-11-16 after kernel traces of the CLI's `runCli` chat function found no pre-guard write outside the repository issued by the start's processes, apart from file-system journaling ([pre-guard write proof](reports/runtime-pre-guard-write-proof-20261116.md)). The open gate is the user-coordinated live measurement with the real provider and client, including the CLI's normal exit, status-only controls, which procedure case 4 restored on 2026-12-12 by holding the safety record so the start attaches status-only (a private gate run met it and its restart), and the provider initialization footprint proof ([live-run procedure](reports/runtime-startup-live-run-procedure-20261116.md)). That proof has already failed on a private fixture: the 2026-11-21 [file-tool footprint](reports/runtime-file-tool-footprint-20261121.md) traces observed initialization writing a `%TEMP%` probe directory outside the approved footprint, so no timing result closes the gate. The fix that the user chose for that write on 2026-11-27 shipped on 2026-12-03, and a [traced run](reports/runtime-fswatch-redirect-trace-20261203.md) on a private fixture verified it the same day. Since 2026-12-12 the procedure's kernel-traced initialization proof collects the real-root evidence, but its first complete run, which needs an elevated prompt and a real provider start, is pending with the user; the proof works within its stated limits (it cannot see hard-link creation or tell which process made writes flushed from a mapped section, and it reads model exchanges from the provider's transcript), and the user accepted the hard-link limit for the gate on 2026-12-12; only those user-coordinated runs remain. Earlier private and live figures are history in the feature record. Progress feedback is active, and presentation changes are deferred. Whole-turn latency was a separate topic, which the user [retired](features/runtime-interaction-latency.md) on 2026-12-26.

**Requires:** none.

## Guidance

### [Session focus](features/session-focus.md)

Declare what kind of progress the player wants now through a runtime-scoped focus that starts balanced and honors six adapter-seeded presets. Canonical selection is ID-only after conversational resolution and requires the runtime's current stable play-session identity. Continuations connect the projection to recommendation and enrichment priority without weakening spoiler, evidence, or classification boundaries, add adaptive ad hoc vocabulary, pair the TUI integration contract, and provide deferred Seeded focus management and Promoted focus management continuations. ComparatorV1 and adapter-handoff contracts are inert compatibility groundwork in the MVP; their live adaptive comparison and handoff behavior remains deferred to the named slices.

**Slices:**

- **Preset focus domain (MVP).** Own the durable finite-capacity canonical catalog and finite serialized wire and comparator representations with typed fail-closed overflow outcomes, plus runtime-transient active selection; support balanced and canonical-ID selection through explicit conversation and runtime commands when a current play-session ID is available; apply startup, session-end, and eight-hour inactivity resets; and expose the provider-neutral focus projection, including typed chat keepalive events.

While the Adaptive guidance slices that Session focus needs and the TUI's focus slices remain deferred, all non-MVP Session focus slices remain deferred, including guidance integration, ad hoc activation, semantic comparison, promotion domain, Promotion delivery and restart rebind, TUI integration, Seeded focus management, and Promoted focus management. Their directional designs and dependency order remain in [Session focus](features/session-focus.md); deferred continuations, including management controls, are not parser-visible work units until graduation.

**Requires:** [Companion execution runtime: Domain command and projection host](features/companion-execution-runtime.md).

### [Adaptive guidance knowledge](features/adaptive-guidance-knowledge.md)

Build a game-specific, evidence-backed knowledge layer for spoiler-safe guidance. Later slices reconstruct the player's current horizon on first launch, enrich newly discovered tasks in the background, and adapt research priorities to the user's questions. Only explicitly requested deferred work appears in the TUI task inbox; ordinary warm-start and save-triggered research remains hidden.

**Slices:**

- **Evidence core and safe query (MVP).** Replace the temporary Markdown research cache with a store of typed claims that the runtime owns, and give the hosted model one tool to query claims and one tool to save them. A query withholds claims about content that the player has not discovered.
- **Visited places from the save.** Let the digest list the places that the save marks as visited, so that the companion also knows the places that the player entered and left between two reads. The section "Visited places" of the record states the proof that the list needs and the candidate that remains.
  **External:** a save that the game writes after the player has entered a new place.

The other slices remain deferred: the focus activation and classification contracts, horizon reconstruction, the check loadout resolver, thought-discovery notices, hidden enrichment, deferred research, the interest profile and the research contract for other games. Their designs remain in the feature record, and they are not parser-visible work units until this block lists them.

**Requires:** none.

### [Psychologist persona](features/psychologist-persona.md)

Add an in-character therapist who treats Harry Du Bois as a patient and comments on his psychological well-being. The evidence is vitals and morale, thoughts and build, and choice patterns. The persona speaks only from observed state.

**Slices:**

- **On-demand report (MVP).** When the player types `health` or asks in ordinary words, write a report in the clinician's voice from the current state and the changes known in the session. The report states the limits of its evidence and gives no prognosis and no advice.

The other persona slices remain deferred: asides in ordinary answers and the report at the end of a play session. Their designs remain in the feature record, and they are not parser-visible work units until this block lists them.

**Requires:** none.

## Presentation

### [TUI companion app](features/tui-companion-app.md)

Wrap the companion runtime in a terminal interface that replaces the plain text chat. The runtime runs inside the TUI's process, so closing the TUI also ends the runtime (decided by the user on 2026-12-25). The runtime therefore keeps no state fresh and queues no notices while the TUI is closed.

**Slices:**

- **Terminal shell (MVP).** Provide streaming chat, live freshness and classified error status, a header with the current state, a landing brief and basic native single-select dialogs, for one adapter with a neutral theme. `SessionHostV1` does not yet carry the game state that the header shows, so this slice also extends the runtime to supply it. Spikes choose between Ink and OpenTUI when the work starts. The landing brief does not include the walk-back to the last eventful save (decided by the user on 2026-12-25).

The other TUI slices remain deferred: the idle-aware recap (which adds that walk-back), advanced dialogs and the session-plan pane, the deferred research inbox, theming for each adapter, the model-effort control for one question, and the Session focus controls. Their designs remain in the feature record, and they are not parser-visible work units until this block lists them.

**Requires:** none.

## Exploring

Pre-dependency-analysis brainstorms live here. An entry is a draft feature whose breakout file carries `status: exploring` in its frontmatter; the design is being firmed up and a `**Requires:**` line isn't expected yet. `/nightshift:ready` lists every draft separately with a linked title and brief context in an Exploring section, never in the readiness set, and `/nightshift:exploring` renders the full draft list. When the user agrees to graduate a draft, its meaningful commitments settled and its upstream gates ready to declare, move it out of `## Exploring` into the appropriate themed `##` section, add the `**Requires:**` line, and an `**External:**` line for any external gate, unless it graduates as a quick win, which carries neither, and drop the `status: exploring` frontmatter on the breakout file. The post-edit `/nightshift:ready` gate in `## Requires lines` is part of graduation, not a later cleanup.

### [Long-lived runtime history](features/runtime-long-lived-history-preservation.md)

Design safe continuation beyond the fixed handoff reserve while preserving compact evidence and recovery authority.

### [Streaming speech playback](features/streaming-speech-playback.md)

Add optional, low-latency speech playback to the TUI through a configured Speaches service. Single-message and continuous modes share a protected playback queue, streamed responses carry speak-first prose alternatives for visual blocks, and the runtime persists repairs, validates alternatives in the background, and adapts model concurrency to local or cloud providers. The feature remains a draft until the TUI and runtime background-work boundaries graduate.

### [Baldur's Gate 3 adapter](features/baldurs-gate-3-adapter.md)

Add BG3 as the second game: a full save-reading adapter over Larian's LSV/LSF save format (LSLib as the likely foundation) plus a new rules-knowledge layer with embeddings of the D&D 5e (2014) ruleset, defaulting to the CC-BY-4.0 SRD 5.1 with an optional strictly-local owned-rulebook overlay. The concrete second-adapter test case for the runtime's adapter-catalog isolation and adaptive guidance's generic research-adapter contract.

### [Death Stranding Director's Cut adapter](features/death-stranding-directors-cut-adapter.md)

Add the PC Director's Cut as a state-aware logistics companion centered on a porter brief: current orders, cargo and equipment, preparation gaps, useful order batching, and recent progress. Product fit is strong, but implementation is gated on a read-only feasibility spike proving that binary `checkpoint.dat` saves expose enough stable semantic state; automatic map routing and live online structure tracking are outside the initial scope.

## (add sections as features emerge)

Nothing captured yet.

## History

Implemented features are archived in [`FEATURES_HISTORY.md`](FEATURES_HISTORY.md), loaded on demand so the active backlog above stays scannable. When a feature (or slice) ships, or a feature is retired, append its entry there rather than to this file, AND walk every other `**Requires:**` line in `FEATURES.md` / `BUGS.md`: remove a shipped entry's now-satisfied reference (if it was the only one, set the line to `**Requires:** none.`) and re-decide each reference to a retired one as `## Requires lines` describes. The active `Requires:` lines describe what is *currently* blocking, so `/nightshift:ready` never has to consult the history file; the dependency graph settles as features ship.
