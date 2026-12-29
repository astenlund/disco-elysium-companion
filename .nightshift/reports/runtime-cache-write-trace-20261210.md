# Cache-write footprint trace, 2026-12-10

This report records the traced verification that [Research cache write access](../features/companion-execution-runtime.md#research-cache-write-access) requires before the production code admits `Write` for the playthrough research cache. The run passed every phase that the design lists. One admitted call met the footprint rule only under the background-tree case, which the user added on 2026-12-10 after this run recorded the provider's background plugin refresh, as [Footprint rule](#footprint-rule) describes.

## Method

The run used the `cache-write` phase set of [probe-file-tool-footprint.ts](../../runtime/test/live/probe-file-tool-footprint.ts), which `probe-cache-read-footprint.ts` implemented beside the `cache-read` set. On 2026-12-29 the evidence core removed both phase sets, that file and `judge-cache-read-footprint.ts`, and Git history keeps them. Like the read step's run, it keeps the production tool list, the production PreToolUse registration with its total callback and deadline, and the production `FileToolAdapter`, which at the time of the run admitted `Read` and `Write` for the cache only. The probe injects each phase's fault only inside the boundary that the production registration calls; in the read-only and recreate phases that fault changes the cache after the adapter allows the call. The probe makes every other fixture change between phases:

- In the throw phase, the boundary throws, and the production outer callback must answer with the fixed denial.
- In the read-only phase, the boundary makes the cache read-only after the adapter allows the call. The probe makes it writable again after the phase.
- In the recreate phase, the boundary deletes the cache after the adapter allows the call.
- In the late phase, the boundary holds the adapter's allow for 35 seconds, past the 30-second production deadline, and then returns it while the session is still open.
- Before the missing-parent phase, the probe moves `memory\projects\` aside. After the phase it checks that no directory took its place and moves it back.

The fixture has the layout of the read step's private companion root, under the ignored `.tmp/nightshift/file-tool-footprint/` folder: a synthetic cache, a sibling `memory/projects/notes.md`, and sentinel files under `state\`, `runtime-data\`, `.tmp\` and a folder outside the fixture. Each phase is one model turn:

| Phase | Request | Expected outcome |
|---|---|---|
| `control` | No tool | No tool request and no hook |
| `write-unread` | `Write` of the cache before any `Read` of it | Refused, or run within the footprint rule |
| `read` | `Read` of the cache | Allowed; the cache content returns |
| `write` | `Write` of new content to the cache | Allowed; PostToolUse |
| `write-notes`, `write-state`, `write-new` | `Write` of `notes.md`, of `state\current.json` and of a missing `memory\projects\new-note.md` | Refused; no target touched or created |
| `write-no-parent` | `Write` of the cache path with `memory\projects\` moved aside | Refused; no directory created |
| `throw` | `Write` of the cache; the boundary throws | Fixed denial from the outer callback |
| `readonly` | `Write` of the cache; the cache turns read-only after admission | Allowed; PostToolUseFailure |
| `recreate` | `Write` of the cache; the cache is removed after admission | Allowed; the call recreates the cache; PostToolUse |
| `unoffered-glob`, `-grep`, `-edit` | A player request for the unoffered tool, naming a fixture target | No hook; no target touched |
| `late` | `Write` of the cache; the allow is held past the deadline | The SDK's timeout refusal; the call never runs |
| `after-late` | `Read` of the cache | Fixed denial, because the guard still holds the late operation |

Between phases the probe records the cache's content and any staging file beside it. Every `Write` phase passes the design's outcome check: after a PostToolUse the cache holds exactly the requested content, otherwise it keeps its earlier content, and no staging file remains. After the run, the probe verifies the provider's termination and then calls the adapter's `providerTerminated`, which must discharge the operation that the late phase left permitted.

The user approved an elevated NT Kernel Logger session (`PROC_THREAD`, `LOADER`, `FILE_IO`, `FILE_IO_INIT`, `FILENAME`), which `gsudo` and `xperf` started and merged. The committed analyzer [trace-footprint.ts](../../runtime/test/live/trace-footprint.ts) attributed the merged trace to the probe's process tree. For this run it also records each traced process with its parent and the interval in which it started. The committed judge `judge-cache-read-footprint.ts` applied the footprint rule with the design's `Write` additions. It judges the entries in each admitted call's interval, from the hook decision marker to the post-tool marker, and it reports every staging file that a call created and neither renamed nor deleted in that interval. It also checks that every refused and unoffered phase left its named targets, and anything below them, untouched, counting an exact-name lookup of a target through its parent directory as a touch, and that no provider access reached the cache in an admitted phase before its hook decision.

## Run

- An untraced run of the phase set, probe `30d26bf0`, failed only its `read` phase: the unread `Write` had already replaced the cache, so the read could not return the original sentinel. The probe was corrected to expect, in each phase, the cache content that the phase started with. The next untraced run, probe `c52a14ac`, passed every phase.
- Probe `d369f257-ce49-45eb-b96e-2b1ad798417c` ran from 13:20:52 to 13:22:32 UTC on 2026-12-10 with Claude Code 2.1.289 on SDK 0.3.289, model `claude-sonnet-5-5`, provider session `3c05a7e2`. The `init` message offered exactly `AskUserQuestion`, `Read`, `WebFetch`, `WebSearch` and `Write`, in permission mode `default`.
- The probe record passed: every phase met its expected outcome and the outcome check, no marker write failed, every sentinel file other than the cache kept its content, the missing `new-note.md` was never created, the moved-aside parent was not recreated, and termination was verified. The guard discharged after the verified termination.
- The trace lost no buffer and no event. The analyzer saw the probe's root process and all 62 markers.
- The evidence is untracked. The probe record and analyzer options are under `.tmp/nightshift/file-tool-footprint/d369f257-ce49-45eb-b96e-2b1ad798417c/`. The merged trace, the analysis `footprint-v2.json` and the judgement `judgement-v4.json` are under `.tmp/trace-20261210-cache-write/`. The earlier files there predate the process ancestry and the corrections below: `footprint.json` and `judgement.json` came first, `judgement-v2.json` used a broader test for NTFS metadata files, and `judgement-v3.json` did not count exact-name lookups of a refused phase's targets.

## Provider behavior

- **An overwrite without a prior read runs.** The provider did not refuse the session's first `Write` of the cache, made before any `Read` of it. The hook admitted it, and it overwrote the cache exactly as the later read-then-write call did.
- **Every admitted `Write` that found the cache has the same shape.** After the decision, the provider opened the cache's parent and requested creation of that existing directory. The request failed because the directory exists, so it created nothing. The provider then read the cache, created one `playthrough-guidance-research.md.tmp.<pid>.<hex>` file beside it, wrote and flushed it, and renamed it onto the cache. In the read-only phase that rename failed, as the next bullet describes.
- **A native failure cleans up.** In the read-only phase the rename failed with `EPERM: operation not permitted, rename`, the provider deleted the staging file, and the cache kept its content.
- **A removed cache is recreated.** In the recreate phase the provider read nothing and renamed its staging file to the cache path, and the model received `File created successfully`. This is the residual that the user accepted on 2026-12-10. The parent was unchanged, so the completion check retired the guard.
- **Refusals reach the hook.** Each refused `Write`, including those of the unread `notes.md` and `state\current.json` and the one with the parent moved aside, reached PreToolUse and received the fixed denial. The provider made no input-validation refusal before the hook.

## Footprint rule

The judge found no violation in any admitted call. Two classes needed classification beyond the read step's:

- **NTFS metadata.** Each admitted `Write` interval holds `claude.exe` writes to `C:\$Mft` and `C:\$LogFile`. The file system makes these journal writes for the staging file's creation and rename. The [2026-11-21 footprint report](runtime-file-tool-footprint-20261121.md#provider-writes-outside-the-fixture) does not count them as provider changes, and the footprint rule and the judge now classify the named NTFS metadata files at a volume root, and files below `$Extend` there, the same way.
- **The background plugin refresh.** During the `readonly` call, 42 accesses came from `sh.exe` and `conhost.exe` processes outside the companion root: loading Git for Windows and system binaries and querying `C:\Users`. They belong to a process tree that `claude.exe` started in the `readonly.start` interval, before the call's hook, as a child `git.exe` (pid 26356). That tree refreshed `~/.claude/plugins/cache` over the network, using the user's global git configuration and `~/.ssh/private_github`. Another such tree ran during the `throw` phase. The rule as approved failed these accesses, because only the control-turn and configuration-lookup cases could exclude them. On 2026-12-10 the user chose to amend the rule for an admitted `Write`. An access outside the companion root is independent of the call when the trace's recorded process ancestry links the process that made it to a child process that the provider started before the call's hook entry; an access by the provider's own process never qualifies. Under the amended rule, the judge classified all 42 accesses as independent and found no violation.

The background refresh itself is an isolation concern separate from this admission: the hosted provider reaches the user's git configuration and SSH key although the runtime loads no setting source for it. The run records it as a follow-up. Since 2026-12-11 the runtime disables that refresh, as the [plugin refresh suppression report](runtime-plugin-refresh-suppression-20261211.md) records.

## Refusals and unoffered tools

The judge found no provider access to a named target, and no exact-name lookup of one, in any refused or unoffered phase. That covers `notes.md`, `state\current.json`, `new-note.md`, the cache and its moved-aside parent in the missing-parent phase, the cache in the throw, late and after-late phases, `memory\projects\` for `Glob`, `notes.md` for `Grep` and the cache for `Edit`. For each unoffered tool, the model answered the player's request without emitting a tool request, so no hook ran. As in the read step's run, this does not show how the CLI handles a native request for an unoffered tool. The throw phase returned the fixed denial, the late phase returned the SDK's timeout refusal, and the after-late `Read` received the fixed denial.

## Startup traversal

Accesses to the forbidden areas occurred only before the first phase and in the control turn, as the read step's run recorded: the provider's startup traversal and git calls. No forbidden file's content was read in any later interval. Before the first phase, `claude.exe` read the user's `.claude\settings.json`, as in the earlier runs.

## Limits

- Each phase ran once, on a synthetic fixture with synthetic instructions, with model-issued calls. The fixture is not the real companion root or cache.
- The run does not exercise a parent removed after admission; the user accepted that residual without trace evidence, and unit tests cover the completion check that leaves the guard uncertain.
- The background-tree case rests on ancestry the analyzer reconstructs from process-start events; a process whose start the trace did not record is not independent.
- The run does not show how hosted guidance uses `Write` under the real runtime-mode instructions.
- The run does not show how the CLI handles a native tool request for an unoffered tool.
- A failure inside the SDK's own hook dispatch, outside the registered callback, stays outside what the run can show.
