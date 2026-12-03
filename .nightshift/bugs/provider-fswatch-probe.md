# Provider fswatch probe written outside the allowed locations

Found in each of the four 2026-11-21 [file-tool footprint](../reports/runtime-file-tool-footprint-20261121.md) traces. Investigated 2026-11-27 in Nightshift run 7d13da3f, by the user's 2026-11-22 decision to investigate before deciding. In that run's triage the user chose option 1 below.

## Symptom

During provider initialization, before the first turn, Claude Code created `%TEMP%\claude\fswatch-probe-<random>\` and wrote one file in it; it deleted both during the first turn. The storage design allows provider writes outside the repository only in `.claude.json` with its siblings and `.claude\`, so this fails the initialization and tool-turn cases of the profile-write isolation claim and blocks cutover and the startup latency gate.

## What writes it

Static reading of the Claude Code executable bundled with the pinned SDK (`@anthropic-ai/claude-agent-sdk-win32-x64` 0.3.289, Claude Code 2.1.289) places the probe in the CLI's settings-file watcher. The watcher starts watching the settings files natively and then checks whether `fs.watch` delivers events on this host, switching to polling the settings files when the check reports the watch as silent or refused. The check:

- creates its folder with `mkdtemp` as `fswatch-probe-<random>` under the CLI's temporary root, `join(CLAUDE_CODE_TMPDIR, "claude")` when `CLAUDE_CODE_TMPDIR` is set to a nonempty value and otherwise `join(os.tmpdir(), "claude")`, which on Windows follows `TEMP` and `TMP`;
- creates a file `probe` in it, watches it, and rewrites it every 100 milliseconds until a change event fires or 1.5 seconds pass;
- then tries to remove the folder recursively, whatever the result; the removal is best effort, without a retry, and its errors are ignored unreported, so the folder stays behind whenever Windows refuses the removal, as when another process holds the file open.

The watcher runs even though the runtime starts the provider with `settingSources` empty and `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`. The headless startup initializes the settings watcher in a prewarm step, and two switches skip that step, both found by static reading only and neither run:

- **Bare mode**, `CLAUDE_CODE_SIMPLE` set to a true value (`1`, `true`, `yes` or `on`) or `--bare` passed. It does not fit the runtime: the CLI's own help says bare mode never reads OAuth or the keychain, while the runtime authenticates through the default profile's subscription login.
- **`CLAUDE_CODE_EXIT_AFTER_FIRST_RENDER`**, a separate flag checked by the same prewarm guard. Skipping the prewarm also skips its other steps, among them user-data initialization and the system-context and settings prefetch, so its side effects on a hosted session and whether the subscription login still works are unknown.

No other setting, flag or environment variable that skips the watcher or the probe was found.

## Live redirect runs

On 2026-11-27 two untraced runs of a scratch probe started the production `ClaudeProvider` on a private fixture, sent one turn that asked the model to reply without using tools, and watched both a redirect folder in the fixture and `%TEMP%\claude`. Their results are kept, untracked, in `.tmp/ns-38379e96/fswatch-redirect-probe-codetmp-1795735559263.json` and `.tmp/ns-38379e96/fswatch-redirect-probe-temp-1795735570647.json` until the chosen option is verified:

- With `CLAUDE_CODE_TMPDIR` set to the redirect folder in the provider's environment, the CLI created `claude\` there, then `claude\fswatch-probe-<random>\probe`, and removed the probe folder about 0.4 seconds later. The empty `claude\` folder remained.
- With `TEMP` and `TMP` set to the redirect folder instead, the same sequence happened in the redirect folder.

Neither run recorded an `fswatch-probe` entry under `%TEMP%\claude`. The `CLAUDE_CODE_TMPDIR` run recorded five events there, all task-output changes under one session-scoped folder after the turn had ended; the `TEMP` and `TMP` run recorded none. The watch records carry no process identity, and the probe recorded no tool requests, only the turn's completed reply, so those five events are unattributed: another Claude Code session may have written them, or the provider may have. These runs show where the probe folder goes. They do not show that provider initialization makes no other write outside its fixture other than in the allowed profile locations: that needs a traced run, which the hardened footprint analyzer now supports.

## Options

1. **Point `CLAUDE_CODE_TMPDIR` into the provider profile's `.claude\` folder**, at a fixed path that the CLI creates itself: its temporary-root helper creates that path and its `claude\` child recursively. The probe then writes inside an already allowed location, and the runtime still neither reads nor writes there, so the storage design stays as it is; if the runtime instead created or cleaned that folder, that would amend its rule that the host-owned profile locations are not the runtime's. The provider environment contract gains one variable, with its tests. Other CLI files under its temporary root move with the probe, but some CLI writers call `os.tmpdir()` directly and keep following `TEMP` and `TMP`, so besides showing the probe in the allowed location, the traced run must show that the provider made no write outside its fixture other than in the allowed profile locations; it decides that from file events, since it cannot see which code path wrote. In the two runs an empty `claude\` folder stayed behind; a refused removal can also leave a probe folder there, still inside the allowed location.
2. **Point `CLAUDE_CODE_TMPDIR` at a runtime-owned folder in the companion root**, such as one under `runtime-data\`. This keeps the provider's scratch with the runtime's data and under its cleanup, but it amends the storage design to allow provider writes there, and that folder joins what the provider's startup traversal already reads. The same limit as option 1 applies to writers that call `os.tmpdir()` directly.
3. **Redirect `TEMP` and `TMP` for the provider process.** This also moves the probe, but it changes the temporary folder of every process the provider starts, git and the shell included, which reaches well beyond the probe.
4. **Accept the probe as a documented exception** to the isolation claim: a short-lived folder under the per-user temporary root that the CLI tries to remove itself. This needs no code change, but the claim then no longer holds as written, and the folder stays behind when the removal is refused or the provider is killed during the probe.

5. **Set `CLAUDE_CODE_EXIT_AFTER_FIRST_RENDER` for the provider**, which statically skips the prewarm that starts the watcher. Before it could be chosen, a live check would have to show that a hosted session still authenticates and behaves correctly without the rest of that prewarm, and a traced run that no probe folder appears.

Bare mode, which would also skip the probe, is left out of the options because it does not read the subscription login the runtime relies on.

Whichever option is chosen, the next traced footprint run checks it, since the redirect runs were untraced.

## Status

Fixed and verified on 2026-12-03, and archived in [`BUGS_HISTORY.md`](../BUGS_HISTORY.md). The [traced verification](../reports/runtime-fswatch-redirect-trace-20261203.md) showed the probe folder under `.claude\companion-provider-tmp\claude\`, showed the provider using the profile under the inherited `USERPROFILE`, and found no provider write outside its fixture other than in the allowed profile locations, apart from NTFS journal writes. The rest of this section records the state before that run.

On 2026-11-27 the user chose option 1 in triage: point `CLAUDE_CODE_TMPDIR` for the provider at a fixed path in the provider profile's `.claude` folder, which the CLI creates itself. The fix shipped on 2026-12-03: `providerEnvironment` in `runtime/src/provider-support.ts` sets `CLAUDE_CODE_TMPDIR` to `.claude\companion-provider-tmp` under the `USERPROFILE` that the provider child inherits, replacing any inherited value, and refuses a start whose `USERPROFILE` is absent, empty or not fully qualified with a drive letter or UNC share. The runtime derives the temporary path from the child's `USERPROFILE`. The path falls under the provider's default profile if the bundled Bun executable uses that variable to resolve its home folder on Windows. The next traced footprint run must show that the provider uses that profile, that the probe folder appears under `.claude\companion-provider-tmp\claude\`, and that every provider write outside its fixture stays within the allowed profile locations. Requires: none.
