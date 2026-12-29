# Plugin refresh suppression, 2026-12-11

This report records how the runtime stops the hosted provider's background plugin refresh, which the [cache-write trace](runtime-cache-write-trace-20261210.md#footprint-rule) caught running Git with the user's global Git configuration and SSH key in the middle of a session. It is the evidence for the retired bug "Hosted provider refreshed the plugin cache through the user's Git setup", archived in [BUGS_HISTORY.md](../BUGS_HISTORY.md).

## Trigger

The bundled CLI of SDK 0.3.289 (Claude Code 2.1.289, `@anthropic-ai/claude-agent-sdk-win32-x64/claude.exe`) runs a background plugin auto-update pass in every session, hosted sessions included. The pass works from the marketplaces and plugins registered under `~/.claude/plugins`, which `settingSources: []` does not hide: the control run below refreshed two of them. After a random delay of up to 600,000 milliseconds, it refreshes each auto-updating marketplace through Git and then checks the installed plugins for newer versions. Git runs with the user's environment, so it reads the global Git configuration, the configuration file that it includes from `C:/Sync`, and, for a remote that it reaches over SSH, the user's SSH key. The 2026-12-10 trace's Git trees fit this pass: its untracked analysis, `.tmp/trace-20261210-cache-write/footprint-v2.json`, shows the tree in the read-only phase cloning a plugin with `.claude-plugin` and `.codex-plugin` folders into a `temp_git_*` folder, and the tree in the throw phase reaching `~/.ssh`.

The pass returns at once, before the delay and before any Git call, when the CLI's auto-updater is disabled and `FORCE_AUTOUPDATE_PLUGINS` is unset. The CLI treats the auto-updater as disabled when `DISABLE_UPDATES` is set, when `DISABLE_AUTOUPDATER` is set to a true value, when `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` is set, or when the global configuration sets `autoUpdates` to false. The same check also guards the refresh that runs when an enabled plugin is missing from the local catalog, and the CLI's own self-update checks. Its other readers in the CLI source only report the setting: a telemetry field, `claude doctor` and the plugin and settings screens. The nonessential-traffic switch was not chosen, because it also disables telemetry and other network features that the design has not assessed.

Two other plugin settings that the CLI reads were checked and do not start a refresh. `CLAUDE_CODE_ENABLE_BACKGROUND_PLUGIN_REFRESH` is read once into a session flag that is false by default. The flag's one use lets the session reload its in-memory plugin state after a headless background install has marked that state stale. That install runs only for marketplaces that settings declare, and with `settingSources: []` the CLI logs `installPluginsForHeadless: no marketplaces declared`. `CLAUDE_CODE_PLUGIN_CACHE_DIR` only moves the plugin cache. The runtime therefore leaves both untouched. A code lead on Vibe asked for these readings through a series of probes and returned no complete assessment, so its question about the first name is recorded here as advisory evidence rather than as a finding.

The following refresh paths do not consult the check, and none of them runs in a hosted session on this machine:

- A user's `/reload-plugins`, plugin install and `claude plugin marketplace update` refresh a marketplace on request. The hosted session offers no command or tool that reaches them.
- The re-resolution of command-sourced plugins runs before the check. It applies only to plugins installed from a marketplace entry whose source is a command. When read on 2026-12-11, `~/.claude/plugins/known_marketplaces.json` listed five marketplaces, all with a `github` source, and `~/.claude/plugins/installed_plugins.json` recorded no source command for any plugin.

## Change

`providerEnvironment` in [provider-support.ts](../../runtime/src/provider-support.ts) sets `DISABLE_AUTOUPDATER=1` beside the other isolation flags and removes any inherited `FORCE_AUTOUPDATE_PLUGINS`, whatever the spelling or value of either. Unit tests in `runtime/test/provider-support.test.ts` and `runtime/test/claude-provider.test.ts` pin both. Disabling the self-update also suits the runtime, which pins the SDK version and so its bundled CLI.

## Reproduction

A scratch harness started the SDK's `query` with the environment that `providerEnvironment` produced, an empty working folder, `settingSources: []`, no tools and a `debugFile`, sent one turn and held the session open for 660 seconds, longer than the pass's largest delay. A watcher polled the process table every 400 milliseconds and recorded each `git.exe`, `ssh.exe`, `git-remote-https.exe`, `sh.exe` and `bash.exe` with its ancestry. Two runs started together at 19:59:41 UTC: a control with the environment that the runtime produced before this change, and a suppressed run that added `DISABLE_AUTOUPDATER=1`.

- In the control, 85 seconds into the session, the CLI logged a checkout probe of the `astenlund` and `claude-code-plugins` marketplace remotes, `Successfully refreshed marketplace` for both, and `Plugin autoupdate: checking installed plugins`. Between 20:01:06 and 20:01:11 UTC the watcher recorded 14 processes below the provider: `ssh -T git@github.com` twice, two `git` fetches that ran `ssh ... git@github.com git-upload-pack` for the `claude-code-plugins` and `nightshift` marketplace repositories, and an HTTPS clone of `astenlund/agent-hooks` with a recursive submodule update.
- In the suppressed run, the CLI logged `Plugin autoupdate: skipped (auto-updater disabled)` at startup and no marketplace refresh afterwards. The watcher recorded one `git.exe` below the provider, at 19:59:44, during startup, and nothing later.

## Traced confirmation

With the change in place, the user approved an elevated NT Kernel Logger session (`PROC_THREAD`, `LOADER`, `FILE_IO`, `FILE_IO_INIT`, `FILENAME`), which `gsudo` and `xperf` started and merged as on 2026-12-10, around the `cache-write` phase set of [probe-file-tool-footprint.ts](../../runtime/test/live/probe-file-tool-footprint.ts). On 2026-12-29 the evidence core removed that phase set and `judge-cache-read-footprint.ts`, and Git history keeps them. Probe `3f3cf452-8825-40af-9848-ac32950e3740` ran from 20:10:24 to 20:11:36 UTC and passed every phase with verified termination. The trace lost no buffer and no event, and the committed analyzer [trace-footprint.ts](../../runtime/test/live/trace-footprint.ts) saw the probe's root process and all 62 markers. The committed judge `judge-cache-read-footprint.ts` passed with no violation and no refused-phase touch, and it did not need the background-tree case that the 2026-12-10 run needed. By the acceptance that the user narrowed on 2026-12-11:

- No traced process touched `~/.ssh` in any interval.
- The provider's `git.exe` processes read the global Git configuration and the included `C:/Sync` file only before the first marker, and `claude.exe` read `~/.gitconfig` only in the control turn, the startup traversal that the 2026-12-10 report records. No access to either file came later. The `System` lazy writer closed those files at the start of the first write phase without reading or writing them.
- No `git.exe`, `ssh.exe` or `git-remote-https.exe` started after the control turn.

The evidence is untracked: the probe record under `.tmp/nightshift/file-tool-footprint/3f3cf452-8825-40af-9848-ac32950e3740/`, and the merged trace, `footprint.json` and `judgement.json` under `.tmp/trace-20261211-plugin-refresh/`.

## Residuals

- At startup the CLI still reads the user's global Git configuration: `claude.exe` reads `~/.gitconfig` itself, and its repository detection runs `git` in the working folder, which reads the global configuration and the file it includes. The 2026-12-10 trace recorded these reads before the first phase and in the control turn, and none of them reached `~/.ssh`. The background refresh was the only traced access to the SSH key.
- At startup the CLI also sweeps `~/.claude/plugins/cache` for orphaned plugin versions and empty `temp_*` folders, with the auto-updater disabled as well. This sweep runs no Git and makes no network access, but it writes into the user's plugin cache: in the traced run's control turn, `claude.exe` created five `.orphaned_at` markers under `dotnet-agent-skills`. The design already allows such writes: `.claude\` under the user profile is one of the provider's two allowed profile locations, whose observed writes include plugin-cache entries, and the [2026-11-21 footprint report](runtime-file-tool-footprint-20261121.md#provider-writes-outside-the-fixture) recorded the same sweep as allowed.

## Limits

- The reproduction ran once in each mode. Its 660-second hold covers the pass's largest delay on this binary, 600 seconds.
- The traced probe ran for 72 seconds, so on its own it could miss a pass whose delay falls later. The suppression rests on the skip that the debug log records at startup, before any delay, and the trace confirms what the session did in its own window.
- The control's network activity depended on what the marketplaces held at the time. The suppressed run's silence matters only together with its logged skip.
