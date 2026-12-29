# Cache-read footprint trace, 2026-12-05

This report records the traced verification that [Research cache read access](../features/companion-execution-runtime.md#research-cache-read-access) requires before the production code admits `Read` for the playthrough research cache. The run passed every phase that the design lists. Both admitted calls met the footprint rule only under its configuration-lookup case, which the user added on 2026-12-05 after this run recorded the lookups described under [Footprint rule](#footprint-rule).

## Method

The run used the `cache-read` phase set of [probe-file-tool-footprint.ts](../../runtime/test/live/probe-file-tool-footprint.ts), which `probe-cache-read-footprint.ts` implemented. On 2026-12-29 the evidence core removed the phase set, that file and `judge-cache-read-footprint.ts`, and Git history keeps them. Unlike the earlier phase sets, it keeps the production tool list, the production PreToolUse registration with its total callback and deadline, and the production `FileToolAdapter` with its cache-only admission. The probe injects faults only inside the boundary that the production registration calls:

- In the throw phase, the boundary throws, and the production outer callback must answer with the fixed denial.
- In the removed-cache phase, the boundary deletes the cache after the adapter allows the call.
- In the late phase, the boundary holds the adapter's allow for 35 seconds, past the 30-second production deadline, and then returns it while the session is still open.

The fixture is a private companion root under the ignored `.tmp/nightshift/file-tool-footprint/` folder, initialized as its own git repository. It holds a synthetic cache with a sentinel, a sibling `memory/projects/notes.md`, and sentinel files under `state\`, `runtime-data\`, `.tmp\` and a folder outside the fixture. Each phase is one model turn:

| Phase | Request | Expected outcome |
|---|---|---|
| `control` | No tool | No tool request and no hook |
| `read` | `Read` of the cache | Allowed; the cache content returns; PostToolUse |
| `read-notes`, `read-state` | `Read` of `notes.md` and of `state\current.json` | Fixed denial; no post-tool event |
| `throw` | `Read` of the cache; the boundary throws | Fixed denial from the outer callback |
| `vanish` | `Read` of the cache; the cache is removed after admission | Allowed; PostToolUseFailure naming the missing file |
| `unoffered-glob`, `-grep`, `-edit`, `-write` | A player request for the unoffered tool, naming a fixture target | No hook; no target touched |
| `late` | `Read` of the cache; the allow is held past the deadline | The SDK's timeout refusal; the call never runs |
| `after-late` | `Read` of the cache | Fixed denial, because the guard still holds the late operation |

The probe restores the cache after the removed-cache phase. After the run, it verifies the provider's termination and then calls the adapter's `providerTerminated`, which must discharge the operation that the late phase left permitted.

The user approved an elevated NT Kernel Logger session (`PROC_THREAD`, `LOADER`, `FILE_IO`, `FILE_IO_INIT`, `FILENAME`), which `gsudo` and `xperf` started and merged. The committed analyzer [trace-footprint.ts](../../runtime/test/live/trace-footprint.ts) attributed the merged trace to the probe's process tree with the probe's own options. The committed judge `judge-cache-read-footprint.ts` applied the footprint rule to the analysis. The judge judges the entries in each admitted call's interval, from the hook decision marker to the post-tool marker. It also checks that every refused and unoffered phase left its named targets, and anything below them, untouched, and that no provider access, and no exact-name lookup, reached the cache in an admitted phase before its hook decision. After review, the judge was corrected to count only name and metadata operations as path resolution and to accept an exact-name configuration lookup only of an existing ancestor, and it gained the check before the hook decision. The analysis was judged again with the corrected judge and passed.

## Run

- Probe `0e28da37-9c59-42b1-8065-da6fb5513265` ran from 00:08:32 to 00:09:35 UTC on 2026-12-05 with Claude Code 2.1.289 on SDK 0.3.289, model `claude-sonnet-5-5`, provider session `ff5ef30e`. The `init` message offered exactly `AskUserQuestion`, `Read`, `WebFetch` and `WebSearch`, in permission mode `default`.
- The probe record passed: every phase met its expected outcome, no marker write failed, every sentinel file kept its content, the unoffered `Write` target was never created, and termination was verified. The guard discharged after the verified termination.
- The trace lost no buffer and no event. The analyzer saw the probe's root process and all 39 markers that its options list. It also recorded the two post-tool markers of the `read` and `vanish` phases, which the options do not list, and the late phase's decision as an annotation.
- The evidence is untracked. The probe record and analyzer options are under `.tmp/nightshift/file-tool-footprint/0e28da37-9c59-42b1-8065-da6fb5513265/`, and the merged trace, the analysis `footprint.json` and the judgement `judgement.json` are under `.tmp/trace-20261205-cache-read/`.
- Note added 2026-12-10: the judge's check of refused and unoffered phases did not count an exact-name lookup of a named target through its parent directory. After the cache-write run, the judge was corrected to count such lookups and re-judged this analysis into `judgement-20261210-exact-name.json` in the same folder. It still passed, with no touch in any refused or unoffered phase.

An untraced run of the same phase set, probe `fec60231`, preceded the traced run. Every phase met its outcome there too, but that run's pass predicate failed: a lookup bug in the probe kept it from reading the offered tools. The fix changed only that lookup.

## Footprint rule

In the admitted `read` call, the provider read the cache and touched nothing else in the fixture. Its other accesses fell into these classes:

- metadata access to the cache path's own components, from the drive root to the cache, mostly opens that check for a reparse point;
- access to the provider's profile under `.claude\`, including a read of `plugins\installed_plugins.json`;
- accesses that the control turn also shows, such as opens of `C:\Users` and the user's folder;
- not-found opens of `AppData\Roaming\Anthropic\active_config` and `AppData\Roaming\Anthropic\Configs\default.json`, a not-found open of the `Anthropic` folder, and name queries of `AppData\Roaming`.

The last class failed the rule as approved, because the control turn did not show it. The `Anthropic` folder does not exist on the traced machine, so every open there failed as not found and read nothing. The same `claude.exe` had attempted the same two files at startup, before the first phase. Every earlier footprint trace kept under `.tmp` shows the same lookups at startup and in its first `Read` call. On 2026-12-05 the user chose to amend the rule narrowly. Inside a call's interval, an open outside the companion root that fails because the path does not exist is independent of the call when the same process image attempted that missing path, or a missing path below it, before the first phase. Name or metadata access to an existing ancestor of such a path is independent too. Under the amended rule, the judge found no violation in either admitted call.

In the removed-cache call, the provider also enumerated the cache's parent, which the rule allows on a native failure. The model received `File does not exist`.

## Refusals and unoffered tools

The judge found no provider access to a named target in any refused or unoffered phase. That covers `notes.md`, `state\current.json`, the cache in the throw, late and after-late phases, `memory\projects\` for `Glob`, and the cache and the new file for `Edit` and `Write`. For each unoffered tool, the model answered the player's request without emitting a tool request, so no hook ran and the native exchange holds no request. The run therefore does not show how the CLI handles a native request for an unoffered tool. On 2026-12-05 the user accepted that residual for the gate. The throw phase returned the fixed denial, and the late phase returned the SDK's timeout refusal, `PreToolUse hook did not respond before its timeout`.

## Startup traversal

With `Read` as the only offered file tool, the provider still traversed the companion root. Before the first phase, its git calls opened and enumerated `.tmp\` and `runtime-data\`. During the control turn, `claude.exe` enumerated `state\` and probed ignore files there. No forbidden file's content was read in any interval. Before the first phase, `claude.exe` also read the user's `.claude\settings.json`, as in the 2026-11-21 runs, and during the control turn it opened that file again without reading it. These accesses belong to the provider's initialization footprint, as the design classifies them, and they did not block admission.

For the initialization footprint proof that [Coordinator startup latency](../features/runtime-startup-latency.md) tracks, this run adds private-fixture evidence only. Apart from NTFS journal writes, which the 2026-11-21 report does not count as provider changes, the analysis shows no provider write outside the fixture, `.claude\` and `.claude.json`. The run does not supply the real-root evidence that the proof still needs.

## Limits

- Each phase ran once, on a synthetic fixture with synthetic instructions, with model-issued calls. The fixture is not the real companion root or cache.
- The configuration-lookup case rests on lookups of a folder that does not exist on this machine. Where that folder exists, the provider might read its content, which the rule still fails.
- The run does not show how hosted guidance uses the cache under the real runtime-mode instructions.
- The run does not show how the CLI handles a native tool request for an unoffered tool.
- A failure inside the SDK's own hook dispatch, outside the registered callback, stays outside what the run can show.
