# Cleanup warning guidance policy

Status: delivered on 2026-12-26 as the quick win "Guidance despite a cleanup warning", which is archived in [QUICK_WINS_HISTORY.md](../QUICK_WINS_HISTORY.md). In the [runtime design](companion-execution-runtime.md), the paragraph "Operational warnings" holds the current rule for the operational status, and the principles under "Instructions" hold the rule for the companion's answers. The section below records the user's decisions, and its descriptions of the behavior "today" refer to the time before the delivery.

## Decisions, 2026-12-26

- **A cleanup warning alone no longer withholds guidance.** When `companion-core publish` succeeds and its only operational warning is `pipeline-cleanup-degraded`, the runtime delivers events and state as usual. The core raises this warning when it cannot delete, move or check one of its own leftover files, or cannot list their folder. It checks the game state separately, so the state can be fresh and valid at the same time. Today a file that is locked for a moment costs one turn, and a file that can never be deleted blocks guidance in every turn.
- **The other reasons to withhold stay.** A failed, skipped or unreadable publish still makes the operational status `unknown`. A known `pipeline-reaper-discovery-limit-exceeded` warning still withholds state, and a receipt with a cleanup warning still cannot clear it.
- **An unfinished check after a restart is accepted.** If the core cannot list the folder, it cannot tell whether too many leftovers have piled up, and a restarted runtime no longer remembers an earlier pile-up. The runtime then answers anyway, because a pile-up does not make the game state wrong. The user preferred this to a second warning code that separates failed deletions from incomplete checks.
- **The client shows the warning, and the companion does not bring it up.** The chat client prints its status line when the warning appears, and `/status` repeats it. The companion does not mention the warning in its answers, with one exception that the user approved the same day: it may explain the warning if the player asks about it. The model still receives the warning in the turn's context, and the hosted instructions say nothing about it today, so they need a rule.
- **The warning does not hold back the opening duties.** A turn with the cleanup warning uses up the opening brief, or discharges a pending correction, under the same conditions as a turn without it. Those conditions stay as they are. For example, a turn that had to leave out the state settles neither duty.

## Origin

The topic began as a deferred design question from Nightshift run cffcf94d-49be-4cab-afcb-3fad1dabfd95. The user chose to track it after the dark coordinator MVP.

The evidence below is the original finding. Time-dependent wording refers to its review snapshot and must be checked against current files before design work.

## Recorded evidence and uncertainty

Fresh whole-spec Fable review df6198f2 identified a conditional availability cost: a successful core publish carrying pipeline-cleanup-degraded causes the runtime to withhold state-dependent guidance. A private probe 18a569d4 held one aged reaper candidate, observed a bridge envelope with state and the warning, two successful runtime publish receipts that made delivery disclosure-only, and normal runtime selection after the obstruction cleared. Fresh Astra skepticism 98ee8e60 confirmed this behavior but found it conforms to the accepted conservative operational-status contract. The warning can also mean enumeration failure, and retained reaper-root tokens alone cannot establish a clean check after restart. No loss of core state authority or actual provider answer was demonstrated.

## Direction to investigate

This section is the original proposal. The decisions above supersede it.

Triage whether to design a more discriminating operational observation for completed deletion-only cleanup failures while preserving incomplete-check uncertainty, warning disclosure, retained roots, acceptance gates and opening/correction duties. Keep the current fail-closed behavior unless a policy change is agreed.

This draft does not authorize implementation, publication, a real consumer switch, or changes under SaveGames.
