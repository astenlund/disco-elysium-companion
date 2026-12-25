# Turn latency measurement, 2026-12-25

This report says how long a chat turn takes on the current code and which phases take the time. It answers the quick win "Whole-turn latency measurement", which came from [Coordinator whole-turn latency](../features/runtime-interaction-latency.md). The report proposes no target and no optimization, because the user chooses whether to set a target or to retire the topic.

## Result

- On a nearly idle machine, the runtime's own work before the complete answer took about 0.75 seconds without a new save and about 3.5 seconds with one. Both figures are medians of five turns with a synthetic provider that answers at once.
- After the first turn of the session, the real model added 1.0 to 1.8 seconds to a short status question. It added 3.2 seconds in the first turn. The player had the complete answer after 4.5 to 4.8 seconds with a new save, and after 1.8 to 4.0 seconds without one.
- When the save is new, the slowest phase is reading it, at about 2.5 seconds. Two of those seconds are a deliberate pause: the state core looks at the save twice, `StabilityDelay` (2 seconds) apart, to make sure that the game has finished writing it.
- The bookkeeping after the answer took 0.2 to 0.4 seconds. The player can already read the answer then, but cannot send the next question until the bookkeeping ends.
- Turns of two minutes or more, as recorded in October 2026, did not occur.

## Method

`runtime/test/acceptance/startup-gates/run-turn-latency.ts` prepares a private copy of the companion under `.tmp` and stages copies of real saves there. One chat session then takes all turns. The first turn is the opening, without a new save. The later turns alternate between a new save and no new save. The harness stages a new save immediately before it asks the question, so the turn itself has to process the save.

The harness times the runtime from test code, by wrapping methods of the runtime's own objects. The runtime's source is unchanged. The harness waits before each question until the processors of the whole machine have been at most 15 percent busy for two seconds. It also records how busy they were during the turn, and that figure includes the turn's own work.

The measured code is the runtime and the state core at commit `008c9bbe`. The processor is an Intel Core i9-12900K. The real provider ran the configured model, `claude-sonnet-5-5` at medium effort. Every turn asked the same question: how much money the player has, and what the in-game day and time are.

The phases are:

- **Read save**: the state core's publication, from the runtime's call until the runtime has checked the reply.
- **Settle journal**: the runtime records what the core published in its own journal.
- **Other acquisition**: the remaining checks while the runtime acquires state.
- **Prepare context**: the runtime builds the state and the changes that the model receives.
- **Send**: the runtime marks the turn as sent and makes its send-time copy.
- **Model**: from the end of the send phase until the runtime reports the complete answer.
- **Bookkeeping**: from the complete answer until the runtime accepts the next question.

## Turns with the synthetic provider

The times are in seconds, as median and range. The first two columns have five turns each. The opening is one turn.

| Phase | No new save | New save | Opening |
| --- | --- | --- | --- |
| Read save | 0.23 (0.23 to 0.51) | 2.52 (2.50 to 2.52) | 0.24 |
| Settle journal | 0.03 (0.02 to 0.03) | 0.42 (0.40 to 0.61) | 0.02 |
| Other acquisition | 0.08 (0.08 to 0.10) | 0.08 (0.07 to 0.09) | 0.08 |
| Prepare context | 0.23 (0.21 to 0.27) | 0.26 (0.23 to 0.27) | 0.28 |
| Send | 0.13 (0.12 to 0.15) | 0.20 (0.18 to 0.24) | 0.17 |
| **Until the complete answer** | **0.75 (0.67 to 0.97)** | **3.46 (3.40 to 3.70)** | **0.80** |
| Bookkeeping | 0.23 (0.22 to 0.30) | 0.32 (0.30 to 0.32) | 0.30 |

The machine was 11 to 21 percent busy during these turns.

A new save adds about 2.7 seconds, and nearly all of that lies in two phases. Reading the save takes 2.3 seconds longer, of which the pause accounts for 2 seconds. Settling the journal takes 0.4 seconds longer.

Without a new save, no single phase dominates. The runtime sends 154 requests to its native helper in such a turn, and 210 in a turn with a new save. At least one of these requests was in progress for 0.66 to 0.78 seconds of a turn without a new save, bookkeeping included, which is most of that turn. With a new save the figure was 0.97 to 1.08 seconds.

## Turns with the real provider

The agreed limit was six turns, so the groups are small and each turn is listed. The times are in seconds. "First text" and "complete answer" count from the moment when the question was submitted.

| Turn | New save | Runtime before the model | Model | First text | Complete answer | Bookkeeping | Machine load |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1, opening | no | 0.84 | 3.18 | 2.97 | 4.02 | 0.28 | 13% |
| 2 | yes | 3.34 | 1.19 | 4.04 | 4.53 | 0.27 | 11% |
| 3 | no | 1.37 | 1.76 | 2.71 | 3.13 | 0.40 | 74% |
| 4 | yes | 3.63 | 1.17 | 4.33 | 4.80 | 0.31 | 16% |
| 5 | no | 0.77 | 1.01 | 1.32 | 1.78 | 0.24 | 16% |
| 6 | yes | 3.38 | 1.24 | 4.17 | 4.62 | 0.29 | 11% |

Turn 3 ran while other programs kept the machine busy, so its times are not representative. In each turn the model answered with one request, used no tools and opened no dialog. It wrote 67 to 265 tokens, and the two turns with more than 100 tokens, turns 1 and 3, were also the two in which its transcript shows thinking. In the opening the provider had nothing cached. In every later turn it read most of the context from its cache.

In the three turns with a new save, the runtime's own work was therefore most of the wait: 3.3 to 3.6 of 4.5 to 4.8 seconds.

## Limits

- **The question was short.** A guidance answer is longer and may use tools or a dialog, so the model will take longer than it did here. The harness did not measure such an answer.
- **The research cache was empty.** The copied companion held the project's real instructions but a placeholder in place of the playthrough research cache. The model did not read the placeholder.
- **A new save was always the worst case.** Each save was staged immediately before the question. The runtime's watcher looks for new saves every 30 seconds by default, and it can process a save before the player asks. The harness did not measure a turn after the watcher had done so.
- **The history was short.** Each copied companion was new, so its journal held only the records of a few turns. The harness did not measure a companion with a long history.
- **Load matters.** Two trial runs of the synthetic sequence, made without the wait for an idle machine, took much longer. The median until the complete answer was 9.2 and 7.5 seconds with a new save, and 1.9 and 2.4 seconds without one. The processors were fully busy just before the second trial, and other projects' test suites were running after it. The harness did not yet record the load, so this report cannot say how much of the difference the load explains.
- **Recovery was not measured.** All turns ran in a healthy session. A turn that follows a crash can have more to settle.

## Comparison with earlier figures

The fixture runs of October 2026 took at least two minutes per turn. The startup gate runs took 14.4 to 21.1 seconds for a turn with a new save on 2026-11-16, and 14.4 and 17.2 seconds on 2026-12-12. Those runs used other harnesses or older code, and they did not time the phases, so this report cannot say which change made the turns faster.

## Data

The raw spans are in `.tmp/turn-latency-17785efa/report.json` for the synthetic provider and `.tmp/turn-latency-e5d65378/report.json` for the real one. The two trial runs are in `.tmp/turn-latency-1d2664f2/report.json` and `.tmp/turn-latency-ce5153b8/report.json`. Git ignores these folders, so they exist only on the development machine. In all four runs, the hashes showed that the staged saves and the source copies were unchanged afterwards.
