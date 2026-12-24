# State core in Go

This design is the specification of the "State core in Go" slice of the [Go native helper](runtime-powershell-dependency.md). It revises [state extraction](state-extraction.md), and [Superseded passages](#superseded-passages) names what it replaces there. Every rule of the state extraction design that this document does not name stays in force, whatever language implements it.

Status: implemented on 2026-12-22 on the branch `go-state-core`. The document keeps the commitments of the plan that the user approved on that day. After the implementation, a few passages that described the present behavior, an existing rule or the course of the delivery wrongly were corrected. Where the document says "today" or describes the PowerShell core in the present tense, as in the section Problem, it means the state before this slice.

## Problem

The state core and the glue of the Disco Elysium adapter are PowerShell. Every core call that the runtime makes starts a PowerShell process, which loads the core modules and starts a second PowerShell process for the digest mapper when a save must be processed. The save watcher is a further PowerShell process that lives as long as the chat. Go has been the project's default language for native code since 2026-10-23, so the core is the last large part in another native language. Three costs follow:

- The JSON reader and writer, the ordinal comparison, the file publication and the process containment exist twice, once in the core and once in the Go helper.
- The reply grammar of the core also exists twice, and a drift test has to hold the two copies together.
- PowerShell adds hazards that the core has to work around, such as sorting by culture, unwrapping one-element arrays and class identity that depends on how a module is imported.

No measurement isolates what the PowerShell core costs in time. This design therefore promises no speedup, and it requires a measurement before and after the change.

## Outcome

One Go executable replaces the scripts and modules under `core/`, and one Go executable replaces the adapter's digest mapper and digest validator. The runtime and the direct CLI route both use the new executables. The player sees the same state, the same changes and the same failure reports as before, and the live `state/` directory needs no migration and no baseline reset. The PowerShell core, the PowerShell adapter glue and their PowerShell tests are deleted in the same delivery.

## Commitments that do not change

- **Documents.** The digest, the diff, the turn-context envelope, the consumer marker, the outbox records, the ledger, the receipts and the bookkeeping file keep their schemas, budgets and version numbers. `schemaVersion` stays 2 and `adapterVersion` stays 3.
- **Bytes.** For the same input, the Go core writes the same bytes as the PowerShell core, apart from values that each run mints, such as timestamps and random identifiers. The rule covers property order, string escaping and the text of numbers. Outbox records and their settlements are bound by hashes of stored bytes, so this rule is what lets either core continue from what the other one wrote.
- **Member order in a new digest.** The rule about bytes cannot cover the order of the members in a digest that the mapper has just built. The PowerShell mapper writes the members of most objects in the order of a .NET hash table, and that order changes from run to run. The Go mapper always writes the members of those objects in one fixed order. The digest's top level, `extra`, `extra.reputation` and `extra.reputation.copStyle` have a fixed order in the PowerShell mapper too, and the Go mapper keeps that order. The members, their values, the text of every number and string, and the order of array elements stay the same everywhere. Neither core depends on the member order, because both ignore it when they compare digests. Once a digest exists, both cores keep its member order in every document that contains it, so the rule about bytes applies to those documents.
- **Failures.** The failure classes, reasons, consumption states, warnings and exit codes stay the same, except for the differences that [Deliberate differences](#deliberate-differences) lists.
- **Transactions.** The lock files, their sharing modes, the wait limits, the order of writes and the recovery rules stay the same. A Go process and a PowerShell process on the same companion root therefore exclude each other, which protects the switch from a watcher or a session that is still running the old core.
- **Saves.** No component opens a file under the save directory for writing, and extraction works on a copy.
- **Ownership.** The rules for the bridge and the runtime stay the same. The bridge stays available until the user directs its retirement.
- **Separation.** The core knows nothing about any particular game. An adapter may depend on code that the core shares, but the core never depends on an adapter. A test enforces the direction of these dependencies.

## Design

### Core executable

The core is one executable, `companion-core.exe`, with one subcommand for each current entry point:

| Subcommand | Entry point that it replaces |
|---|---|
| `turn-context` | `Get-ValidatedTurnContext.ps1` and its child `Get-TurnContext.ps1` |
| `update` | `Update-CompanionState.ps1` |
| `diff` | `Get-Diff.ps1` |
| `last-eventful-span` | `Find-LastEventfulSpan.ps1` |
| `watch` | `Watch-Saves.ps1` |
| `publish` | `Publish-StateEvent.ps1` |
| `settle` | `Set-StateEventSettlement.ps1` |
| `consumer` | `Set-CompanionConsumer.ps1` |

The options keep their current names and meanings, such as `-CompanionRoot` and `-MaxSaves`. The options that exist only to inject faults in tests are not carried over, because Go tests can inject faults without them.

Each command runs in its own process and ends when its work ends, except `watch`. The runtime starts these processes through the same supervisor, in the same `core` and `watcher` roles, with the same deadlines. Moving the core into the long-lived helper service would save process starts, but a fault in the core could then take down the service that also publishes the journal, so this design rejects it.

### One process for turn acquisition

`turn-context` performs the whole acquisition in one process. Today a second process checks the first one's output before the host sees it. The checks remain: before the command writes anything to stdout, it reads its own finished envelope back through the strict reader, resolves the adapter configuration afresh, and admits the nested state under that configuration. The separation into two processes goes away, because its remaining benefit is a diagnostic line when the inner process crashes. `AGENTS.md` already tells the host what to do when no valid line arrives: treat the consumption state as unknown, inject nothing and do not retry.

### Shared code

The core, the helper and the adapter use one implementation each of the strict JSON reader and writer, the ordinal comparison, the atomic file publication and the process containment. The helper's existing packages are the starting point. The core's reply grammar moves into a shared package that the core writes with and that the helper's `validateCore` request reads with. The drift test and its PowerShell oracle are then deleted, because no second copy remains to compare. The runtime keeps validating every core reply through `validateCore`.

### Adapter executable and validator

The adapter gets one executable with two commands. `digest` replaces `Build-Digest.ps1`, and `validate` replaces `Validate-Digest.psm1`. The dump tool stays as it is.

The core cannot load the validator into its own process as it does today, and compiling the validator into the core would break the separation of core and adapter. The core therefore starts the validator as a child process when it resolves an adapter configuration, and it sends every digest that needs admission to that child over stdin. The child ends with the configuration that it belongs to. The watcher keeps one validator child across its polls and replaces that child when the resolved package changes. The child also ends when its stdin closes, so it cannot outlive the core.

`adapter.json` names the validator command beside the dump and digest commands, and the core requires it in both configuration profiles. The three possible results of a validation are:

- **Accepted.** The child accepts the digest.
- **Rejected.** The child reports, in its reply, that the digest breaks a semantic rule. The core treats this as it treats a rejected digest today.
- **Infrastructure failure.** Everything else is an infrastructure failure: a crash, a timeout, output outside the reply format, or an error that the child reports about itself. The core never treats such a failure as a rejected digest, because a rejected baseline authorizes a baseline reset and a failure to check must not.

A validator that is missing, or that does not complete its start handshake, makes the configuration fail as `adapter-release-corrupt`, as a validator module that cannot be loaded does today.

### Installed adapter package

The installed package stays immutable and stays under `adapters/<adapter>/releases/`. The Go package gets its own directory beside the PowerShell package:

```
adapters/disco_elysium/releases/3/schema-2/          PowerShell package, unchanged
adapters/disco_elysium/releases/3/schema-2-native/   Go package
```

The Go core resolves only the `-native` directory. `adapterVersion` stays 3, although section 8 of the state extraction design requires a new version whenever a program or a command template of the adapter changes. The user approved this port as a one-time exception to that rule. The comparison of both versions shows that the port changes no meaning of a digest, and a new version would reset the live baseline and could hide pending changes from the player. The rule still applies to every later change of the adapter. The new package holds the adapter executable, the dump tool and the reference data, and it no longer contains a copy of the core. Its deepest path is shorter than today's, so the limit on the length of the companion root does not get stricter.

One install command builds the adapter's executables and assembles the package. It creates the package directory only as a complete unit and refuses to overwrite an existing one. Today a person copies the files by hand, and a mistake in that step would surface only when the user switches.

### Building and checking the core executable

`companion-core.exe` is built from source and is not committed. The release manifest pins its sources and its digest, as it pins the helper's.

- **Runtime route.** The runtime's existing build step builds and verifies the core together with the helper, with the same refusals, before it starts either of them.
- **Direct CLI route.** This route must work without Node, so the README documents the exact `go` command, which reproduces the pinned bytes. At every start the core hashes its own file and compares the result with the manifest. If they differ, or if the manifest cannot be read, the core refuses before it touches any state. After a merge that brings a newer manifest, an old executable therefore cannot run silently. The check does not detect a source file that a developer has edited without updating the manifest. In that case the last pinned core runs, and the runtime's build step and the release tests report the difference.

The refusal is a fixed line on stderr outside the diagnostic protocol, as the maintenance refusal is, and it names the remedy. `AGENTS.md` tells the host that nothing was consumed.

## Deliberate differences

The port follows the PowerShell core's behavior. Where that behavior contradicts the state extraction design, the design decides, and the delivery report lists the difference. These differences are intended from the start:

1. **Unexpected validator faults.** The PowerShell core treats some unexpected exceptions from a validator as a rejected digest. The Go core treats all of them as infrastructure failures, as section 6.1 of the state extraction design already requires.
2. **Crash of the turn acquisition.** A crash produces no diagnostic line, as [One process for turn acquisition](#one-process-for-turn-acquisition) explains.
3. **Stale or missing executable.** The refusal of an executable that does not match the manifest is new.
4. **Internal exceptions.** The exception classes of section 7.1 are a PowerShell mechanism. The Go core replaces them with typed errors that keep the same distinctions: rejected content, a failure to read, and a fault in the program. A fault in the program is never reported as rejected content.

The user decided this difference on 2026-12-23, after a reviewer had compared the design with the code:

5. **Idle autosaves.** The PowerShell core took a change of only the clock, the day or the place for progress, so `last-eventful-span` stopped at the first pair of idle autosaves. The Go core passes such a pair, as section 7.4 of the state extraction design requires. The tag `companion-walk-policy-v1` stayed the same at that time, because it names the policy that section 7.4 describes, and that policy did not change. The PowerShell core did not follow it. A later change of the policy itself still needs a new tag.

The user agreed to these differences on 2026-12-24, when the recorded [contradictions between the core and its design](../bugs/state-core-contradicts-design.md) were settled:

6. **Settled contradictions.** The Go core now follows the state extraction design in fourteen of the twenty recorded cases, which the bug record lists. It had copied the behavior of the PowerShell core in all of them except the case of a diff that fails its own check during the walk. In the other six cases, the design now describes what both cores do.
7. **Tag of the walk policy.** A skill that only one digest has no longer sets `hasUnrepresentedChanges`. This changes the diff that `last-eventful-span` can print for the same saves, so the tag is now `companion-walk-policy-v2`.

If the port reveals any other contradiction whose resolution would change what the player or the runtime sees, the user decides it.

## Proof

- **Comparison of both cores.** Before the PowerShell core is deleted, a comparison runs both cores on the same inputs and compares the written files, stdout, stderr and exit codes. When a run builds a new digest, the comparison ignores the member order only in the objects whose order the PowerShell mapper does not fix. It covers every subcommand, every failure class that a fixture can produce, interrupted writes at each publication step, and names, texts and numbers that .NET and Go could format or order differently.
- **Continuation in both directions.** Each core continues from state that the other one wrote, including a pending outbox record, a record that was committed before its baseline write, and an unfinished settlement.
- **Retained vectors.** The comparison's inputs and the PowerShell results are committed as reference vectors, so the Go tests keep checking them after the deletion. The committed vectors contain only synthetic data.
- **Real saves.** The dump, digest, validation and diff stages also run on private copies of the user's real saves in both versions. That check is local. It reports only counts, hashes and whether the results match, and it commits no save content.
- **Existing test cases.** Every behavior that the PowerShell tests cover gets a Go test, or the delivery report says why the case no longer applies.
- **File replacement.** A probe repeats the measurement of 2026-08-10 with the Go publication code: it replaces a file at least 1,000 times while a reader holds it open. Its result replaces the outdated live claim that the quick win "Superseded atomic replace record" describes.
- **Runtime.** The runtime's focused tests and its private startup gates pass with the Go core on a copied root.
- **Cost.** On one copied root, the delivery measures `publish` with a new save, `publish` without a new save, and a watcher poll, for both versions. The Go version must not be slower in the median of any of them. The report states the results without claiming more.

## Delivery and switch

The work happens on the branch `go-state-core` in its own worktree, because `main` is the checkout that the user plays from. No step of the delivery reads or writes the live `state/` or `runtime-data/`, installs a package in the live checkout, or merges the branch. The delivery reads the live save directory only to copy saves.

The user performs the switch when it suits them:

1. Close the chat, so that the runtime and its watcher end.
2. Merge the branch.
3. Run the install command for the adapter package.
4. Start the chat. The first start builds the core and continues from the existing state.

If the core is missing or does not match, the start builds it. If the package is missing or invalid, the chat opens without game state, its status shows the reason, and nothing is consumed until the package is installed. On the direct route, nothing is consumed in either case. To go back, the user closes the chat and checks out the commit before the merge. The PowerShell package is still installed and the state formats are the same, so going back needs no repair. The old package may be deleted once the user no longer wants that option.

The live startup measurement of [Coordinator startup latency](runtime-startup-latency.md) should run after the switch, because the switch replaces processes that it measures.

## Superseded passages

At delivery, the affected passages of the state extraction design are rewritten in place, so that it stays the authoritative description of the core:

- **Section 2:** the rule that the glue is PowerShell, and the rules about PowerShell materialization of JSON. The limits and the strictness that those rules protect stay.
- **Section 3:** the directory layout.
- **Section 6:** the mapper's language and its command line. Its field mappings and its failure contract stay.
- **Section 7.1:** the exception hierarchy.
- **Section 7.5:** the division between the validated entry and its child process.
- **Section 8:** the loading, leasing and unloading of the validator module, the shape of the installed package, and the closed vocabulary of `adapter.json`, which gains the validator command. The rule that a changed program or command template requires a new `adapterVersion` stays, with this port as its only exception.
- **Section 11:** the verification bullets that prescribe PowerShell mechanisms, and the outdated claim about atomic replacement.
- **Everywhere:** the names of the entry points.

In the Go native helper design, the paragraph "Boundary with the state core" and the authority of the core's PowerShell sources over the reply grammar are replaced by [Shared code](#shared-code). `AGENTS.md`, `core/digest-schema.md`, the README files and `runtime/STARTUP.md` are updated in the same delivery wherever they describe the PowerShell core.

## Effects on other backlog entries

- **Turn-context reader exception rule** is absorbed. Its design question is settled under [Deliberate differences](#deliberate-differences), and the rewritten passages replace the text that it wants corrected.
- **Superseded atomic replace record** is absorbed by the file replacement probe.
- Both entries stayed open until this slice was implemented, because they described the live core until then.

## Anti-goals

- No change to a schema, to the meaning of the state, or to the guidance rules.
- No second adapter, and no change to what the mapper extracts from a save.
- No rewrite of the dump tool.
- No retirement of the bridge.
- No fallback to the PowerShell core at run time. Going back is a checkout, not a setting.
- No move of the core into the helper service.
