# Play-session lifecycle

This is the design of the [Play-session lifecycle slice](companion-execution-runtime.md#play-session-lifecycle) of the companion runtime. The shared rules that several features depend on stay in the pattern's [play-session lifecycle](../patterns/runtime-work-projection-persistence-boundaries.md#play-session-lifecycle) and [process recovery](../patterns/runtime-work-projection-persistence-boundaries.md#process-recovery-settled) sections. This record says what the slice delivers and narrows some of those rules, as [Changes to earlier rules](#changes-to-earlier-rules) lists.

## Purpose

A play session is one period in which the player plays the game. The runtime decides when a play session starts and ends, and it saves each end. Later features, such as [Session focus](session-focus.md) and the [psychologist persona](psychologist-persona.md), need these boundaries. The slice itself adds one visible effect: when a new play session starts, the player can get a fresh conversation.

Three things in this record are easy to confuse:

- A **play session** follows the game process.
- A **conversation** is one session of the model provider, which `/new` replaces and `/resume` reopens. The code calls it an agent session.
- A **chat** is one run of the runtime. Each chat opens a new conversation when it starts.

## Commitments

The user agreed to these commitments on 2026-12-29.

1. The adapter names its game process in a manifest beside `adapter.json`. The runtime identifies the process so that a reused process number cannot be mistaken for the same game.
2. A play session starts when the game runs, and it ends when the game exits or when the player signs off. Each play session has one ID and ends exactly once, also after a crash.
3. When the runtime restarts, the play session continues if the same game process still runs. Otherwise the runtime ends the old play session, and it starts a new one only if a new game process runs.
4. If the runtime cannot check the process, it starts and ends nothing because of that check. The chat still works, and the status shows the fault. The user accepted one exception: while the native helper of the runtime can no longer serve at all, the chat cannot answer questions. [Limits](#limits) describes that case.
5. The runtime saves each end durably for later features. The model never sees these records, and nothing reacts to them yet.

The user also made four choices:

- A question that the player asks while the game is closed belongs to no play session. The player can still ask about the last play session in the same conversation.
- `/end` ends the play session but not the chat. If the game still runs, the next question starts a new play session.
- A new play session opens a fresh conversation when the open conversation already belonged to an earlier play session. A conversation that began before the game started continues into the play session.
- The runtime changes the conversation as soon as no answer is being written, and it says so in one line in the chat. `/resume` still reaches the earlier conversation.

## The game process

The file `adapters/<adapter>/runtime-manifest.json` is exactly `{ "runtimeManifestVersion": 1, "gameProcessName": "<name>" }`. The name is the name of the program file without `.exe`, so it is `disco` for Disco Elysium. The runtime reads the file when a chat starts. The state core does not read it, and `adapter.json` does not change.

The runtime asks its native helper for all running processes whose program file has that name, without regard to case. The helper answers with the process number and the creation time of each. Windows records the creation time in units of 100 nanoseconds, so the name, the number and the creation time together identify one process, also when Windows reuses the number.

A check has one of three results:

- **Running**, with the identity of the one process that has the name. If several processes have the name and the saved state names one of them, that process is the result.
- **Not running**, when the helper could list the processes and none of them has the name.
- **Failed**, in every other case. This includes a helper that does not answer, a matching process whose creation time cannot be read although the process still runs, and several matching processes of which the saved state names none.

A process that ends while the helper reads it counts as not running.

The runtime checks when the chat starts, every five seconds after that, and once more at the start of each question. The check at a question makes sure that a question belongs to the play session that is active when the player asks it. If that check fails, the runtime decides later, as [Conversations](#conversations) describes. Checks run one at a time, and the runtime applies each result before it starts the next check. An older result can therefore never change the state after a newer one. The five seconds are counted from the end of a check, so interval checks never pile up.

A check waits at most five seconds for the helper's answer, and then it has failed. The request itself may run much longer, because the helper restarts only once after a missed deadline, and the runtime can answer no question without its helper. A slow list of processes must therefore not count as a missed deadline too early. The runtime drops the late answer, and it sends the next request only after the slow one has finished.

## When a play session starts and ends

The saved record is in one of three states: a play session is active, a play session was signed off while its game process still runs, or neither. The runtime applies each check to the saved state.

| Saved state | The check finds | The runtime |
|---|---|---|
| Active | The same process | Changes nothing. |
| Active | No process | Ends the play session with the cause `processExit`. |
| Active | Another process | Ends the play session with the cause `processExit` and starts a new one for the other process. Both happen in one write. |
| Signed off | The same process, at an interval, a chat start or `/end` | Changes nothing. |
| Signed off | The same process, at a question | Starts a new play session for the process. |
| Signed off | No process | Forgets the process. It saves no second end. |
| Signed off | Another process | Starts a new play session for the other process. |
| Neither | A process | Starts a new play session. |
| Neither | No process | Changes nothing. |
| Any | The check failed | Changes nothing, and shows the fault in the status. |

If the check at a question fails, or if the runtime cannot save its result, the question waits. The next check that succeeds and whose result is saved then counts as the check at that question. A question after a sign-off can therefore still start a new play session. If the player uses `/end` before that, the question no longer waits, and it starts nothing.

`/end` first runs a check and applies it. If a play session is then active, the runtime ends it with the cause `signOff`. A failed check does not prevent this, because the player's command is itself the reason for the end. If no play session is active, the runtime says so and changes nothing. The player can use `/end` while an answer is being written, and the answer continues.

A restart needs no rules of its own, because the first check of a chat applies to the state that the previous chat saved. The same holds after a crash. When the runtime stops, whether normally or not, it does not end the play session.

## What the runtime saves

All of this is in one document, `play-session.json`, in the runtime's data folder for the adapter and the signed-in user. The document holds:

- the time at which the runtime created the document
- the state above, with the ID, the process and the start time of an active play session, or with the process of a play session that was signed off
- the ends of earlier play sessions
- the play session to which each recent conversation last belonged, or that it belongs to none

Each end records its own ID, `sessionCloseId`, the ID of the play session, the cause, the process, the start time, the end time and the time at which the same chat last saw the process run. The last time is missing if that chat never saw the process. The folder already belongs to one adapter and one user, so an end does not repeat those identities.

The times are the times at which the runtime noticed the start or the end. While a chat is open, they are normally at most about five seconds late. They are later if checks or writes fail or take long, because the runtime records a start or an end only after a check and a write have succeeded. When a play session starts or ends while no chat is open, the runtime notices it at the next chat start, which can be much later. The same happens when the computer sleeps while a chat is open. If the cause is that the game exited, it did so between the time at which the chat last saw it and the end time, so the two times tell a later feature how accurate the end time is. If the cause is `/end`, the end time is the time of the sign-off, and the game may have run on after it. A later feature can compare the start time with the creation time of the process.

The runtime replaces the whole document in one atomic write. An end, the state after it and the start that follows from the same check are therefore saved together or not at all. This is what makes an end happen exactly once: a crash before the write leaves the play session active, so the next check ends it, and a crash after the write leaves nothing to end. The runtime changes its own view of the state only after the write has succeeded, or after it has read the document again.

The runtime keeps every end in this slice. No feature reads the ends yet, so the runtime cannot know whether an old end is still needed. The slice that adds the first reader must decide when an end may be dropped. The document has room for tens of thousands of ends, and if it ever became full, the next write would fail as any other write can. The runtime keeps only the latest 32 conversations, because that is the number of conversations that it can offer in `/resume`.

If the document is damaged, the runtime leaves it as it is, starts and ends nothing, and shows the fault. The startup guide tells the operator what to do. If a write fails, the document is still whole, but the runtime cannot tell from the failure whether the write replaced it. The runtime therefore reads the document again. If the document holds the change, the write counts as successful. Otherwise the runtime continues from what the document holds, and the next check tries the change again. If the runtime cannot read the document either, it shows the fault and tries again at the next check. The storage refuses a write that starts from outdated content, so the runtime can never save an end twice.

## Conversations

A conversation belongs to a play session from the moment when the player asks a question in it during that play session. A conversation in which the player has asked nothing during a play session belongs to none. The runtime saves both facts, and it does so before it sends the question. A question that the player asks while no play session is active does not change the play session to which the conversation already belongs.

The result of the check at the question decides, also when the runtime cannot save the change that follows from it. If the check finds no process, the question belongs to no play session, even if the end of the old one is not saved yet.

In two cases the runtime cannot name the play session at once: the check fails while a play session is active or signed off, or the check finds a process but the start of its play session cannot be saved. The runtime then sends the question and waits for the next check that succeeds and whose result is saved. If that check finds the same process as before the question or at the question, the game ran all the time, so the question belongs to the play session of that process, if one is active or starts at that check. If it finds anything else, nobody can tell whether the game still ran when the player asked, and the question belongs to no play session. There is one exception: if a new play session starts at that check and the conversation belongs to an earlier one, the conversation keeps the earlier one. The runtime then opens a fresh conversation, as the next paragraph describes, and the question stays in the earlier conversation.

When a play session starts, the runtime looks at the open conversation. If the conversation belongs to an earlier play session, the runtime opens a fresh one. If it belongs to none, it stays open. The runtime makes this decision only when a play session starts. A player who then uses `/resume` to return to the earlier conversation can therefore stay in it, and the conversation belongs to the new play session from the next question on.

When a play session starts at an interval check, the runtime changes the conversation at once if it is idle, and otherwise after the current answer has finished. An open dialog is part of an answer. When a play session starts because of a question, the runtime changes the conversation before it sends that question, so the fresh conversation answers it. The client prints one line that says why the conversation is new and that `/resume` reaches the earlier one.

If the runtime cannot open the fresh conversation, the result is the same as when `/new` fails. If the runtime cannot save that a conversation belongs to a play session, it sends the question anyway and shows the fault. It remembers the unsaved fact, uses it when a later play session starts, and saves it as soon as a later write succeeds. If the runtime stops before that write, or before it could decide, the fact is lost. The runtime therefore treats a conversation that the player reopened with `/resume`, and about which nothing is saved, as if it belonged to an earlier play session. `/resume` never offers a conversation in which the player asked nothing. A conversation that is older than the document is the exception. It belongs to no play session, because the runtime had saved none when the conversation began. This covers every conversation from before this slice.

## What the player sees

- `/end` prints that the play session ended, that no play session is active, or that the end could not be saved.
- `/status` shows whether a play session is active, since when, and any fault. The short status line that the client shows without being asked mentions play sessions only when there is a fault.
- The snapshot that a client receives when it attaches carries the ID of the active play session, or null.

A fault says which of these happened: the manifest is missing or invalid, the process check failed, several processes have the name, the saved document is damaged, or the document could not be read or written. None of these faults by itself stops a question from being sent, and each stays in the status until its own cause is gone. The exception in commitment 4 is the only case in which the player cannot ask. A fault of the process check disappears when a later check succeeds. A fault of the document disappears when the runtime can read the document and has saved everything that it has to save. A fault of the manifest or a damaged document lasts for the whole chat, because the operator must repair the file and start a new chat. If a check and the document both have a fault, the status shows the fault of the check first, and the fault of the document after the check succeeds again.

The records never enter the state-event journal, the context that the runtime sends with a question or the instructions. The model therefore cannot see them.

## Limits

- The runtime notices nothing while no chat is open. If the player starts and quits the game in that time, no play session exists. If the player quits the game and starts it again, the runtime records one end and one start at the next chat start.
- The check looks at all processes on the computer. If another signed-in user runs the game, the runtime cannot tell that from the player's own game, or the check fails.
- A failed check at a question can delay the question by up to five seconds.
- The process check uses the same native helper as the rest of the runtime. If the helper can no longer serve at all, the process check fails, and the runtime can answer no question until the player restarts the runtime. The [design of the Go native helper](runtime-powershell-dependency.md) sets that limit, and this slice does not change it. The backlog tracks a [follow-up](../BUGS.md#repeated-helper-failures-stop-the-chat) about it. Every other failure of a check leaves the chat working.

## Changes to earlier rules

The implementation updates the pattern and the runtime design so that they agree with this record:

- The earlier rule that every new sitting starts a fresh conversation now holds only when the open conversation belonged to an earlier play session.
- The earlier rule that the first question after a sign-off starts a play session now holds only while the game runs.
- The earlier text calls the end an event with an outbox and a tombstone. In this slice, the list of saved ends is that durable record, and no event is emitted. The [Domain command and projection host](companion-execution-runtime.md#domain-command-and-projection-host) adds the delivery to later features, the ledger of their reactions, and `InteractionContextV1` with the ID of the play session.

The documents use the older word "sitting" for a play session.

## Outside this slice

The slice does not include the Domain command and projection host, Session focus, the end-of-session reports or any other reaction to an end. The runtime never derives an end from save activity or from the time since the last question.

## Acceptance

Automated tests use a stand-in for the game: a small program with a unique name that the test starts and stops. They cover the following cases:

- the helper's list: a match without regard to case, no match, several matches, a process that ends during the read, and a creation time that cannot be read
- every row of the table above
- `/end` with and without an active play session, with a failed check, and while an answer is being written
- a restart with the same process, with another process and with no process
- a crash before and after the write that saves an end, after which exactly one end exists
- failed checks, a check whose answer takes too long, a failed write, a write that fails after it replaced the document, a damaged document, and a missing or invalid manifest, with a chat that still answers questions
- a question whose check fails, or whose start or end cannot be saved, followed by a check that finds the same process, another process or no process, also after a sign-off
- the fresh conversation: at an interval check, after a running answer, at a question after `/end`, not for a conversation without an earlier play session, and not again after `/resume`
- the context that the provider receives, which contains no play-session data

After the automated tests, the user can verify the slice with the real game by a short procedure in the runtime's documentation. The procedure starts the game, asks a question, uses `/end`, asks again, quits the game, and starts it again, and it says what `/status` and the chat show at each step.
