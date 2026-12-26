# Blocking-limit window policy

Status: delivered on 2026-12-26 as the quick win "Blocking limit as a full context", which is archived in [QUICK_WINS_HISTORY.md](../QUICK_WINS_HISTORY.md). The paragraph "Provider-window recovery" of the [runtime design](companion-execution-runtime.md) holds the current rule. The section below records the user's decisions and the evidence for them.

## Decisions, 2026-12-26

- **The trigger is known.** The CLI that the pinned Agent SDK 0.3.289 ships returns `blocking_limit` in exactly one place. There, the CLI's own estimate puts the conversation too close to the limit of the context window or beyond it, and no compaction has just made room. Compaction may have failed, or it may not have run at all, for example because it is switched off. The CLI then stops before it sends the request, so the model itself has not refused anything. The report therefore always has a capacity cause, but it rests on an estimate. This comes from a search of the program text of `claude.exe`, not from a live run. How often the report occurs in real play is unknown.
- **The runtime treats `blocking_limit` as it treats `prompt_too_long`.** The turn fails with `contextExhausted`, and the failure advances the window recovery that the [runtime design](companion-execution-runtime.md) describes, within its existing limit of four failures and one revalidation. The user preferred this to a clearer message alone.
- **`rapid_refill_breaker` stays a `providerError`.** The CLI returns it when the conversation fills up again within three turns of a compaction, three times in a row. The CLI names a large file or a large tool output as the likely cause, and a smaller state context does not fix that.
- **The existing limits stay.** The runtime infers no size threshold, adds no input cap, never shortens the player's text and never resends a question on its own.

## Origin

The topic began as a deferred design question from Nightshift run cffcf94d-49be-4cab-afcb-3fad1dabfd95. The user chose to track it after the dark coordinator MVP.

The evidence below is the original finding. Time-dependent wording refers to its review snapshot and must be checked against current files before design work.

## Recorded evidence and uncertainty

Fresh whole-spec Fable reviewer aee5467b and independent Astra skeptic f34d450d confirm a minor, required:false classification/UX limitation. The pinned provider maps prompt_too_long to the bounded contextExhausted 4+1 episode, but blocking_limit without a mapped assistant error to generic providerError with retryable:true. A dated probe separately observed a 12,000,077-byte message return blocking_limit/providerError and a 2,000,093-byte message return prompt_too_long/contextExhausted under different compaction settings. No threshold between them or repeated unchanged retry was measured; the 4,194,304-byte context-block cap excludes player text, which the user chose to keep verbatim and unbounded. The current policy makes no automatic resend and remains fail-closed, but a player-initiated unchanged retry may receive the same generic error without an episode explanation.

## Direction to investigate

This section is the original proposal. The decisions above supersede it.

Track an explicit classification/UX decision after a bounded source or live trigger probe. If blocking_limit is ever admitted into window recovery, require a correlated capacity cause and retain the existing 4+1 ceiling, verbatim text, player control and safety gates; do not infer a size threshold or add an input cap.

This draft does not authorize implementation, publication, a real consumer switch, or changes under SaveGames.
