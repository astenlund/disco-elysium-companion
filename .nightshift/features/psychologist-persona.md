# Psychologist persona

An in-character therapist who treats Harry Du Bois as their patient and comments on changes in his psychological well-being over the playthrough. The persona plays it straight as a clinician, with the game's tragicomic tone available, and speaks only from observed state under the standing spoiler discipline.

Captured 2026-08-15 from a user idea. The user confirmed the delivery modes and the evidence groups in that conversation. On 2026-12-27 the user agreed to the commitments of the first slice and graduated it.

## Delivery slices

The three delivery modes complement each other. Only the on-demand report is active work. The other two slices remain deferred, and they are not parser-visible work units until the `**Slices:**` block in `FEATURES.md` lists them.

### On-demand report (MVP)

The player asks for a psychological report on Harry, and the companion writes one. This slice depends on no other feature.

- **Request.** The player types `health` or asks in ordinary words. A `/health` command waits for the TUI, because the text client passes a line that it does not recognize as a command to the model as an ordinary question.
- **Voice.** The whole report is in the clinician's voice. Ordinary answers keep the companion's normal voice.
- **Content.** The report has four parts: the presenting condition, the observed changes, a clinical impression and the limits of the evidence. It cites a few values, such as morale, in clinical language.
- **No prognosis and no advice.** A prognosis could hint at content that the player has not seen. `AGENTS.md` also treats a request for a status as a request for state without advice, so the report recommends nothing.
- **Evidence.** Every statement traces to the current state or to a change that the same agent session has already received. Where the evidence is ambiguous, the clinician hedges in character and does not guess.
- **No stored history.** The report says that it covers only the current state and the changes known in the session. The digest supplies current health and morale, but the diff omits their changes. The report may therefore describe a change in either value only when the session has received both values.
- **State failures.** The rules in `AGENTS.md` and in the runtime-mode instructions for failed, stale or missing state apply unchanged. When those rules forbid an answer that depends on state, the companion gives the disclosure and no report.
- **Location.** The rules for the report belong in the project's instructions, which the runtime already passes to the hosted model. The slice is expected to need no runtime code. If the live probes show otherwise, the user decides about the wider scope.

Live probes on private fixtures are the acceptance evidence. They cover a request by the word `health`, a request in ordinary words, a session without changes, a session with changes, and state that the runtime reports as failed. In each answer, check that every statement traces to the supplied state, that the limits are stated, and that the report contains no prognosis and no advice.

### Woven-in observations

Add a short clinical aside to an ordinary guidance answer when the consumed diff shows a significant psychological change. The aside is a response notice, like the existing thought notice, and never a queued task.

The triggers are changes that the diff shows: a thought that Harry finished internalizing or forgot, a shift in a reputation axis, and a drug that left the inventory. A drug can also leave the inventory without being used, so the clinician must hedge that inference. Changes in morale and health are not triggers, because the diff omits them. An answer carries at most one aside, in a labeled block that keeps the clinician's voice apart from the rest of the answer.

How large a reputation shift must be to trigger an aside remains open until this slice graduates.

### End-of-session report

Write a fuller assessment when a play session ends. The runtime saves an end when the game process exits or the player signs off. From the Domain command and projection host on, it also emits a durable session-end event for each end, and the persona queues its report on either cause, as [the play-session lifecycle](../patterns/runtime-work-projection-persistence-boundaries.md#play-session-lifecycle) settles. This slice requires the [companion execution runtime](companion-execution-runtime.md)'s Play-session lifecycle, Domain command and projection host, and Proactive notice delivery slices. The second of these keeps track of whether the persona has reacted to a session end, so that a restart does not lose the report.

## Evidence groups

The user confirmed all three groups as in scope for the feature. The first slice uses each group only as far as current state and the changes known in the session support it.

- **Vitals and morale.** Health and morale values and their changes, plus substance use inferred from drugs that leave the inventory.
- **Thoughts and build.** Internalized thoughts, skill point allocation and drift between cop styles as expressions of Harry's self-concept.
- **Choice patterns.** Trends in the reputation axes: self-destructive or stabilizing trajectories, and political and interpersonal leanings.

The persona diagnoses from evidence, not foreknowledge. It may characterize the trajectory that the data shows, and it never predicts or reveals upcoming content, tasks or outcomes.

## Family relationships

- The evidence core of [adaptive guidance knowledge](adaptive-guidance-knowledge.md) is the natural home for a stored psychological history, such as morale over time, substance use and a timeline of thoughts. No slice of either feature stores that history yet. Whether the persona stores it there or keeps its own timeline remains open until a slice needs trends.
- The [companion execution runtime](companion-execution-runtime.md) owns diff consumption and proactive delivery, so the deferred slices use its state events and notices.
- The [TUI companion app](tui-companion-app.md) would present a `/health` command and render reports. Per [Runtime work, projection, and persistence boundaries](../patterns/runtime-work-projection-persistence-boundaries.md), it invokes domain commands without owning their state.
