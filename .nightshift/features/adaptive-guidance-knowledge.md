# Adaptive guidance knowledge

Build a game-specific knowledge layer that lets the companion give fast, spoiler-safe guidance about tasks, checks, timing, prerequisites, missable side content, and progression boundaries. The companion may know more than the player, but its disclosure layer must reveal only information appropriate to the player's observed state and question.

This file is the umbrella for a guidance-knowledge feature family. On 2026-12-27 the user agreed to the commitments of the first slice, Evidence core and safe query, and graduated it. The other slices remain deferred and may graduate independently.

## Ownership boundary

Adaptive guidance owns game-domain claims, evidence policy, spoiler projection, research selection and priority, and the state transitions of hidden and user-requested research records. The [companion execution runtime](companion-execution-runtime.md) owns worker attempts, retry, cancellation, offline handling, and shutdown. The [TUI companion app](tui-companion-app.md) renders projected notices and deferred records and invokes domain commands without writing their state directly.

The shared lifecycle is defined by [Runtime work, projection, and persistence boundaries](../patterns/runtime-work-projection-persistence-boundaries.md).

## Delivery slices

Evidence core and safe query has shipped. Visited places from the save, which the section "Visited places" of that slice describes, waits for a suitable save. The other slices are provisional design seams, and they are not parser-visible work units until the `**Slices:**` block in `FEATURES.md` lists them.

### Evidence core and safe query

This slice is the MVP, and it shipped on 2026-12-29. It replaced the temporary Markdown research cache, `memory/projects/playthrough-guidance-research.md`, with a store of typed claims that the runtime owns. It needs neither the TUI nor the background work broker.

**Access.** The runtime gives the hosted model one tool that queries claims and one tool that saves them (decided by the user on 2026-12-27). The runtime validates every claim before it writes the claim, and the model never writes the store directly. Sessions outside the runtime have no access to the store, so they lose access to the research when the Markdown cache is deleted.

**Tool boundary.** The [runtime design](companion-execution-runtime.md) promises that the hosted session loads no MCP server, and the pre-tool hook refuses every MCP tool. This slice amends that promise only for the runtime's own tools, which run in the runtime's process. The hook admits those two tools by name and keeps refusing every other MCP tool. The slice must first prove that the pinned SDK supports this together with the hosted session's isolation options. If the proof fails, the work stops, and the user decides about another form of access.

**Claims.** A claim states one fact about a task, a thought, an item or a check. It records its subject, the conditions under which it applies, its sources, the research date, its confidence, its spoiler classification and the ids of everything that it mentions. The store keeps claims, not copied guide prose. A loadout and a recommendation about a thought are derived claims, because they follow from researched facts and the current state.

**Preferences.** The store also holds the player's guidance preferences, such as a preference for side content over the critical path. A preference is not a claim, and the disclosure rule does not apply to it. Every query returns the current preferences, and the save tool changes them when the player states a new preference.

**Scope.** The store belongs to one adapter and one signed-in Windows principal, which is the settled [playthrough identity](../patterns/runtime-work-projection-persistence-boundaries.md#playthrough-identity-settled). A new playthrough of the same game therefore keeps the researched facts. Every derived claim records the state that it was derived from.

**Confidence.** A claim has high confidence when a primary source or live save evidence supports it. It has medium confidence when one credible secondary source supports it. Every other claim has low confidence, and the answer must word it as uncertain.

**Conflicts.** When researched claims conflict, the store keeps both and marks them as disputed. Live save evidence wins over every other source. A query marks a claim as disputed only when it can also release the other claim, because the mark would otherwise reveal that a withheld claim exists.

**Staleness.** A derived claim is stale when the state that it used has changed. A new adapter version marks every claim for revalidation. A query result says when a claim is stale, disputed or marked for revalidation.

**Retention.** The store has its own lifecycle under the shared [retention policy](../patterns/runtime-work-projection-persistence-boundaries.md#domain-work-lifecycle). A new derived claim replaces the earlier derived claim of the same kind about the same subject, so the store keeps no history of old advice (decided by the user on 2026-12-27). When the model saves a researched fact that the store already holds, the new claim replaces the earlier one completely, including its sources and its spoiler classification. A claim that was unsafe can therefore become safe once the player has seen what it reveals (decided by the user on 2026-12-28). Researched claims, preferences, records of what the player mentioned, notes of listed checks and notes of visited places otherwise stay until something corrects them. No record expires with time.

**Disclosure.** The spoiler rules in `AGENTS.md` apply without exception, also when the player asks for broader spoilers (decided by the user on 2026-12-27). A query returns a claim only when the claim passes two tests: its spoiler classification says that it is safe to use, and everything that it mentions counts as discovered. The classification is needed because a claim can reveal something unseen even when the player knows every name in it. The model classifies each claim when it saves the claim. A claim is safe only when it reveals no outcome, upcoming dialogue or other development that the player has not seen, and the model classifies a doubtful claim as unsafe. The runtime rejects a claim without a classification, but it cannot verify the model's judgment.

When a claim fails a test, or when the runtime cannot decide, the query withholds the claim and reports only that it withheld something. That report is for the model. The model never tells the player that something was withheld, because in answer to a pointed question the notice alone would confirm that unseen content exists. It answers as it would if the store held nothing on the subject. For the same reason, it does not say what the store holds or lacks unless the player asks directly, as the user decided on 2026-12-29, and even then it does not say that something was withheld.

**What counts as discovered.** Whatever the game already shows the player counts as discovered (decided by the user on 2026-12-28). The runtime judges this for each kind of subject:

| Subject | It counts as discovered when |
|---|---|
| Task, thought or item | The save digest holds it. What the player says never releases a claim about one of these. |
| Check | The save has listed it, or the player has mentioned it. |
| Character | The digest shows the character in the party, the character's name appears in the title of a task that the player has or on a check that the save has listed, or the player has mentioned the character. |
| Place | The player is there now or has been there before, the name of the place appears in the title of a task that the player has, or the player has mentioned the place. |

The model records through the save tool that the player has mentioned a check, a character or a place. It makes that record when the player mentions the subject, by name or in other words that identify it, and never because only the companion has mentioned it. The runtime cannot verify the record.

**Listed checks.** The save lists the checks that the player has met, and the digest identifies each of them, which changes the contract of the adapter. For each check the digest holds only the id, the skill, the status, and the name of the person or object that the check belongs to, if the save gives one. The status says whether the player has only seen the check, has failed it, or can try it again after a failure. A fourth status marks a check that the save lists without saying which of these holds. The digest never holds the conditions or the modifier texts that the save stores with a check, because they can refer to content that the player has not found. The companion never shows the player the id of a check, because an id can hint at an outcome. A new check and a changed status appear as changes in the diff. Adapter version 3 counted failed checks as checks that the player can try again, and it left out the checks that the game has reopened. Version 4 corrects this count, and section 6.3 of the [state extraction design](state-extraction.md) describes the mapping and its evidence. The counts in the digest always agree with the statuses of the listed checks. Each time the runtime acquires the state, the store notes the listed checks. A noted check stays discovered when the save no longer lists it and when the player loads an older save.

**Visited places.** A place counts as visited when the store holds a note of the visit. Each time the runtime acquires the state, even when the state is unchanged, it notes places from two sources (decided by the user on 2026-12-28). The first source is the current area. The second is a new list in the digest of the places that the save itself marks as visited. The digest gets this list only if the proof described below succeeds. The marks in the save can also show places that the player visited before the slice shipped and areas that the player entered and left between two reads. A note stays when the player loads an older save.

The save holds two candidates for these marks: the status of each region in the fog-of-war cache, and the `HasEntered` flags of the area states. Both were the same in all ten saves that the agent inspected on 2026-12-28 and 2026-12-29, so nobody has yet observed either of them change when the player enters a new place. Before the digest uses a candidate, the slice must prove on saves from before and after such a visit that the candidate marks the place that the player entered and marks no place that the player has not visited. The digest never names a place that the player has not visited. If the proof fails for both candidates, or if no saves from before and after such a visit exist when the slice reaches the proof, the digest gets no list of visited places and the current area is the only source of the notes (decided by the user on 2026-12-28). In both cases the backlog tracks the list of visited places as a follow-up. On 2026-12-29 the second case applied. The ten saves show one move into another area, but the `HasEntered` flag of that area is already true in the oldest save, so that move was not a visit to a new place. The same saves rule out the fog-of-war status. The fog region that is named after that area stays `UNSEEN` in every save, although the player stands in the area in seven of them. The current area is therefore the only source, and the slice "Visited places from the save" in the [feature index](../FEATURES.md) tracks the list. The remaining candidate is the `HasEntered` flag of the area states whose names start with `Scenes/`. A visited place without a note counts as undiscovered until a source supplies the note, a task title names the place or the player mentions it.

The two tests under Disclosure govern stored claims only. The model can still meet spoilers through web search or in its own knowledge, so the written spoiler rules remain in force.

**Research during an answer.** The model makes at most one short lookup before it answers, and only when the answer depends on the result. Otherwise it answers with what it knows and says what is uncertain.

**Failures.** When a query or a save fails, the answer says so once and continues under the same guidance and safety rules, as `AGENTS.md` requires.

**Migration.** Install the new adapter version first, because a new adapter version marks every stored claim for revalidation. Then move the findings that are still valid, and the player's guidance preferences, from the Markdown cache into the store. Verify the result, and then delete the cache together with the rule in `AGENTS.md` that requires reading it. The other rules in `AGENTS.md` and in the runtime-mode instructions that name the cache change to name the tools. `AGENTS.md` also governs sessions outside the runtime, which do not have the tools. Its changed rules must therefore tell such a session to save nothing and to mark advice that depends on stored research as provisional. Withdraw the admission of `Read` and `Write` for the cache, unless the runtime's Native file-tool enablement slice has widened those tools by then. In the same delivery, update every other document, script and test that describes or relies on the cache as current, such as the guidance section of the [state-extraction design](state-extraction.md) and the runtime design. Find them by searching the repository for the name of the file and for the phrases that describe it. Historical records stay unchanged.

**Acceptance.** Automated tests cover the validation of claims, disputes, staleness after a change of state and of adapter version, the replacement of derived claims, claims withheld for each of the two tests, claims that a listed check, a visited place, a party member, a name in a task title, a name on a listed check or a mention releases, a claim about a listed check that stays withheld because its classification is unsafe, the listed checks in the digest and their changes in the diff, the agreement between the counts of checks and the statuses of the listed checks, the absence of conditions and modifier texts from the digest, the notes of listed checks and of visited places from each source that the slice uses, also after the player loads an older save, the replacement of a researched claim and its spoiler classification, the record of what the player mentioned, reading and changing preferences, failed queries and saves, and the hook's refusal of every other MCP tool. The migration is checked against a copy of the real cache before it runs on the real one. Live probes on private fixtures show that the hosted model queries before it gives guidance and saves new findings. They show that the model classifies a claim as unsafe when the claim reveals an outcome that the player has not seen, although the player knows every name in the claim. They also ask about the same unseen subject once with a withheld claim in the store and once without it, and neither answer reveals whether such a claim exists.

### Focus activation and classification

This deferred slice holds the contracts that Session focus needs from Adaptive guidance. On 2026-12-27 the user moved them out of the first slice, because every Session focus slice that uses them is itself deferred. This slice requires Evidence core and safe query.

The slice also has to produce and validate the focus metadata of each recommendation, which [Session focus](session-focus.md#guidance-behavior) defines and assigns to the disclosure service. That production is not designed yet, and it must be settled before this slice graduates.

Define the disclosure intent classification consumed by focus promotion as exactly one of `criticalPath`, `meaningfulSideContent`, or `busywork`. A classification records and is consumable only with the governing disclosure-policy, comparator, and adapter versions, the evidence generation, every candidate entry version, and source store incarnation. Recency-only store-sequence drift may be revalidated under the store lock; any policy, comparator, adapter, evidence-generation, entry-version, incarnation, content, or eligibility change is stale or superseded and must not be consumed. The disclosure producer owns one stored player-safe label for each ad hoc activation; promotion revalidates that label at promotion time and never regenerates or exposes raw activation text. Only a definitive one-of-three result is consumable; missing, failed, conflicting, or uncertain classification is non-definitive and fail-closed, leaving entries unresolved and retryable. Ad hoc activation requires this slice specifically for activation-time safe-label production; the conversational agent continues to own initial intent-summary approval, and promotion-only classification remains gated to the later promotion slice.

Disclosure producer handoff is read-only and binding-bearing. Activation uses the shared [`TrustedActivationApprovalV1`](session-focus.md#commands-and-selection) handoff: it returns only the validated safe label and intent summary plus their activation-time policy, comparator, disclosure, adapter, evidence-generation, store-incarnation, runtime, adapter-binding, principal, and play-session bindings. Promotion-only classification remains a separate producer snapshot and is not part of activation approval. Focus copies the accepted activation snapshot atomically with its activation transition and mints the activation identity only after acceptance. A missing, stale, foreign, or rejected snapshot causes no focus mutation or identity allocation and remains retryable or revalidated; this handoff implies no distributed cross-store transaction.

For activation, `TrustedActivationApprovalV1` carries the approved safe label and intent summary plus the activation-time disclosure and capability bindings; promotion-only classification remains a separate producer snapshot and is not part of the activation approval. The approval includes the current adapter-binding epoch and raw-text capability state, and its acceptance or rejection is governed by the Focus contract.

Raw activation phrases are private durable comparator input only, excluded from projections, events, audits, logs, errors, and presentation. Retain a phrase while its owning entry remains active, unresolved, eligible, requeueable, or otherwise referenceable. Delete it only in the same accepted atomic transition that makes the entry non-referenceable, including expiry, matched-entry removal, pruning, or repair omission or terminalization; terminal job or attempt outcomes alone do not authorize deletion. Repair retaining an active or eligible entry carries forward its exact validated phrase; missing or changed phrase either rejects the repair with the prior store intact or terminalizes the entry and deletes the phrase atomically. Failed or stale repair preserves it. Phrases cross a provider boundary only under an explicit approved raw-text data-handling capability and policy; otherwise work remains blocked or retryable with no disclosure.

`runtimeSessionId` is provenance and activation-uniqueness metadata only. Retained eligible entries and jobs may compare across runtime restarts within the same adapter and principal store incarnation. Promotion diversity uses authoritative `playSessionId` only; a runtime restart never creates a new comparison job or treats a new runtime session as a distinct play session.

Adaptive promotion candidates use a durable identity over adapter and principal, store incarnation, sorted entry IDs and versions, eligibility and content, and disclosure and comparator bindings. Candidate selection skips an already-terminal non-promotable identity; recency-only drift revalidates it, while incarnation, version, eligibility, content, or binding drift creates a new identity. `nonPromotableUnsafeLabel` and `nonPromotableUnsafeSummary` are durable terminal attempt and job outcomes with one `storeGeneration` advance, no automatic retry, candidate-identity suppression, activation-source attribution, and no unsafe text exposure. The unsafe-summary visible-fault branch changes no catalog, active selection, promotion, or non-fault projection state, terminalizes the job, leaves entries unresolved, disables automatic retry, and sets or replaces activation-sourced `configurationFault` with one revision and `focus.fault` event only when changed; an identical fault is a no-op, and incumbent unrelated faults remain visible. Missing, uncertain, unavailable, or failed disclosure stays retryable. A safe-fallback handoff is admitted; activation-sourced configuration fault wins the visible slot when comparator also fails, while comparator failure remains private retryable evidence. A same-activation label retry replaces fallback and clears only its configuration fault, then atomically leaves `semanticComparisonFault` if comparator failure remains or clears the slot otherwise; comparator success clears only the same-source semantic fault. Pair comparison is all-or-none: one-direction failure persists neither evidence nor recency and keeps the pair retryable. Promotion reconciles overdue active-focus expiry before candidate validation or conversion; committed expiry leaves Balanced and `activeSelectionConverted: false`, while failed reset leaves promotion retryable without partial mutation. Pending promotion supersession keys only authoritative catalog removal or repair omitting the canonical ID; picker-only omission or projection-capacity failure leaves handoff pending and unacknowledged for retry, while rename or current membership preserves identity. The 180-day entry clock governs private comparator input, jobs, and promotion eligibility but does not reset an otherwise-current eight-hour focus. When both clocks are observed, active-focus expiry or reset is reconciled first, then history terminalization or pruning.

### Horizon reconstruction

Build a bounded current-horizon model from the latest save and a small evidence pack when the companion joins a playthrough late. Keep the first adapter specific until a second adapter proves which stage signals and namespaces are genuinely generic.

### Check loadout resolver

Resolve required tools, check-specific dress codes and modifiers, and the best owned clothing combination. Recompute affected results when inventory, checks, skills, equipment, thoughts, or modifier evidence changes.

### Thought-discovery notices

Turn newly known thoughts into spoiler-projected response notices with build-aware recommendations and hidden backfill for incomplete evidence. Notices remain distinct from user-visible deferred tasks.

### Hidden enrichment policy

Create and prioritize automatic research from warm-start and state-change signals. The domain assigns purpose, priority, visibility, and evidence requirements while the runtime work broker performs attempts and retries.

### Deferred research workflow

Own durable queued, researching, ready, and consumed transitions for work the user explicitly asks to receive later. Store projected results for presentation clients; the TUI inbox depends on this workflow, not the reverse.

### Adaptive interest profile

Apply explainable, resettable priority nudges learned from repeated questions. This is a later continuation and never lowers evidence or spoiler standards.

A declared [session focus](session-focus.md) enters the same priority model as an explicitly-sourced nudge that outranks learned nudges for the session, and while active it also reorders which recommendations lead in guidance dialogs, a reach the learned profile does not have; balanced means no override and leaves the learned profile alone in charge. Learned observations carry a session-phase signal so recall weights by phase: what the player wants early in a session differs from two hours in, and the previous session's tail must not over-weight the next session's start.

### Generic research-adapter contract

Define cross-game stage signals, source discovery, graph namespaces, and adapter-owned projection metadata after the first adapter supplies implementation evidence. This blocks multi-game adaptive guidance, not the first useful version.

## Product behavior

- On first launch, assume the companion may be joining a playthrough late. Reconstruct the player's current horizon from the latest save rather than relying on companion history.
- Give immediate, confidence-calibrated answers from current state and cached knowledge. When an unfamiliar subject matters to the answer, perform a small foreground lookup instead of blocking on exhaustive research.
- When guidance leads to a white or red check, calculate the best loadout from currently owned clothing and held items. Required tools and check-specific dress codes take precedence over raw skill maximization. Show exact swaps and the net effect, never recommend unowned gear, and disclose consumable costs before use.
- Every addition at `extra.thoughts.known` creates a player-visible thought alert in the response that consumes the delta, before ordinary guidance. It is not a TUI inbox task. The alert recommends internalize now, hold for later, or not a current priority using only the thought's disclosed mechanics and current build state.
- Run deeper enrichment silently in the background. Newly acquired tasks, subtasks, and relevant checks refresh the knowledge graph without creating user-visible work items.
- Only work explicitly requested by the user appears in the TUI task inbox. Requests may ask for deeper research, an option comparison, or a later report backed by stronger evidence.
- A visible task moves through queued, researching, ready, and consumed states. The TUI provides an indicator for ready results and a keybinding that jumps to the next ready item so the user can consume it when convenient.

## Warm-start stage reconstruction

First launch builds a stage fingerprint from completed and active objectives, acquired subtasks, day and time, location, inventory, thoughts, checks, recent state when available, and selected adapter-owned game signals. Progress is represented as reached milestones and open branches, not as one linear chapter, because the player may have taken a nonlinear route.

The initial research pass uses a small source pack with distinct roles:

- Broad walkthroughs establish progression structure and major boundaries.
- Task references establish prerequisites, delayed follow-ups, alternate paths, and availability conditions.
- Completionist and missables guides identify side-content risks.
- Forums resolve ambiguous mechanics, source conflicts, and known UI or task state bugs.

The pass stops when it has reasonable coverage of the player's current horizon: active tasks, known white checks, waiting tasks, plausible expiry or point-of-no-return risks, nearby meaningful side content, and prerequisites relevant to those items. It does not attempt to understand the entire game before the companion becomes useful.

## Knowledge and evidence model

Research stores atomic claims rather than copied guide prose. Each claim records its subject, relationship or property, applicability conditions, provenance, confidence, research timestamp, and spoiler classification. Sources may include internal model knowledge, game assets, wikis, walkthroughs, guides, and forums.

Check claims also record the tested skill, color, base difficulty, retry state, required tools, situational modifiers, dress-code conditions, and item bonuses or penalties. The loadout resolver combines those claims with current inventory and equipped state. Live save modifiers outrank static metadata when they conflict; unsupported bonuses remain unknown rather than being guessed.

Thought-discovery claims are created from each `extra.thoughts.known` addition. They record research duration, temporary and permanent modifiers, known thought-slot or skill-point cost, current-build assessment, recommendation category, confidence, and reconsideration triggers. The player projection names only the thought already discovered and its mechanics. Unknown effects produce a provisional alert and hidden enrichment, never a speculative recommendation or a visible inbox item.

Loadouts refresh from two mandatory triggers. A newly acquired item is matched against every known active, retryable, and seen check whose skill, tool condition, dress code, penalty, or check-specific modifier it could affect. A newly discovered check is evaluated against the entire owned inventory and current equipped state. Changed resolutions are persisted atomically with the triggering state generation. Incomplete modifier knowledge produces a provisional loadout and hidden enrichment. The provisional loadout replaces the earlier loadout for the same check, as the retention rule of [Evidence core and safe query](#evidence-core-and-safe-query) requires (decided by the user on 2026-12-27).

Conflicting claims remain disputed until corroborated. Weak evidence produces an explicitly uncertain answer and can trigger background backfill; it never becomes a confident urgency claim by default. Subagents may gather and reconcile evidence when a topic is unfamiliar or misspeaking would be costly.

The internal graph may contain undiscovered tasks and future relationships. A separate disclosure projection combines the graph with the current save and the user's question. It must not reveal the existence, name, outcome, prerequisite, or timing of unseen content, even when the player asks for it.

## Adaptive research priorities

Questions update a small, explainable interest profile for the playthrough. Repeated interest in areas such as side-content preservation, expiry risk, white checks, mechanics, build choices, or completionism raises the priority of those fields during later enrichment. A single question nudges priorities; repeated patterns shape them more strongly.

The profile controls research order only. It cannot lower evidence standards or weaken spoiler filtering, and it is resettable. A declared [session focus](session-focus.md) shares the profile's priority model and additionally reorders recommendation ranking while active; it is bound by the same evidence and spoiler limits.

## TUI relationship

This feature supplies the research scheduler, graph, disclosure projection, and durable deferred-result records. The [TUI companion app](tui-companion-app.md) owns presentation of the user-visible task inbox, status indicators, navigation keybindings, and consume commands. The adaptive domain service performs and persists the consumed transition. Hidden warm-start and save-triggered enrichment does not appear as inbox clutter.

## Open design questions

The first slice has no open commitments. Each question below belongs to the deferred slice that it names and must be settled before that slice graduates.

- **Focus activation and classification.** Define how the disclosure service produces the focus metadata of a recommendation.
- **Generic research-adapter contract.** Define the adapter contract for stage signals, source discovery, and graph namespaces across games.
- **Deferred research workflow.** Define the point at which a request becomes a visible deferred task.
- **Hidden enrichment policy.** Define the domain scheduling contract with the runtime work broker, including priority, visibility, evidence requirements, idempotency, and source-rate policy.
- **Adaptive interest profile.** Decide how the interest profile is inspected, reset, and carried across multiple playthroughs of the same game.
